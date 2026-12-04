import { mkdirSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  jidNormalizedUser,
  type WASocket,
  type AnyMessageContent,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import type { SessionInfo, OutboundMessage } from '../types.js';
import { upsertSession, listSessions, updateMessageStatus, updateMessageWaId, getMessageByWaId, getMessageById } from '../db.js';
import { resolveWaVersion } from './wa-version.js';

/**
 * BaileysEngine — integrasi WhatsApp asli via @whiskeysockets/baileys.
 * Memenuhi interface WhatsAppEngine (backend & frontend TIDAK berubah).
 *
 * - Satu WASocket per session (multi-session support)
 * - Credential persist per session di data/auth/<sessionId>/ (multi-file auth)
 * - QR pairing: buat socket dulu, tangkap event 'qr', balikin data URL QR
 * - Anti-ban: jitter delay dikelola SessionManager, di sini cuma kirim konten
 */
const SESSIONS_DIR = new URL('../../data/auth/', import.meta.url).pathname;
mkdirSync(SESSIONS_DIR, { recursive: true });

// MIME yang informatif untuk WhatsApp. Kalau server mengirim tipe generik
// (application/octet-stream), gambar akan ditolak di sisi penerima sementara
// pesan tetap tercatat 'sent' — kegagalan senyap tanpa error di log.
const GENERIC_MIMES = new Set(['application/octet-stream', 'binary/octet-stream', '']);

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg',
  png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  pdf: 'application/pdf',
  mp4: 'video/mp4', mov: 'video/quicktime',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', m4a: 'audio/mp4', webm: 'audio/webm',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** Kenali tipe berkas dari magic bytes — jaring pengaman terakhir. */
function sniffMime(buf: Buffer): string | null {
  if (buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  return null;
}

/**
 * Tentukan mimetype yang dikirim ke WhatsApp.
 *
 * Urutan: header server (kalau spesifik) -> ekstensi nama berkas -> ekstensi URL
 * -> magic bytes -> octet-stream. Dipakai bersama oleh jalur mediaUrl; jalur
 * base64 memakai mediaMimeType dari pemanggil.
 */
export function resolveOutboundMime(
  rawMime: string,
  url: string | undefined,
  fileName: string | undefined,
  buf: Buffer,
): string {
  const clean = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (clean && !GENERIC_MIMES.has(clean)) return clean;

  const candidates = [fileName, url ? url.split('?')[0] : ''];
  for (const c of candidates) {
    const ext = (c || '').split('.').pop()?.toLowerCase() || '';
    if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  }
  return sniffMime(buf) || clean || 'application/octet-stream';
}

interface ActiveSession {
  socket: WASocket;
  info: SessionInfo;
  qrResolve?: (v: string | null) => void;
  qrData?: string | null;
  qrTimer?: ReturnType<typeof setTimeout>;
  lastSeenAt: number;
  /**
   * Menandai socket ini dibuat oleh startPairing (scan ulang), bukan restore.
   *
   * Saat scan ulang, creds lama sengaja DIPERTAHANKAN di disk (kalau user batal,
   * sesi lama masih bisa restore). Akibatnya Baileys menganggap dirinya masih
   * terautentikasi dan TIDAK PERNAH memancarkan QR — koneksi langsung 'open'
   * dengan identitas lama, jadi user tidak pernah bisa mengganti nomor.
   *
   * Kalau flag ini true dan koneksi berhasil 'open', creds dianggap tidak sah
   * untuk keperluan pairing: socket diputus dan creds dihapus supaya Baileys
   * membuat socket baru yang memancarkan QR.
   */
  pairing?: boolean;
  /**
   * Berapa kali socket pairing sudah dibuat ulang. Dibatasi agar creds yang
   * ditolak WhatsApp berulang kali tidak memicu pembuatan socket tanpa henti.
   */
  pairingAttempts?: number;
  /** Alasan socket pairing ditutup sebelum QR terbit, untuk pesan error ke panel. */
  pairingGagal?: string;
}

/** Batas pembuatan ulang socket saat pairing sebelum menyerah dan melapor. */
const MAX_PAIRING_ATTEMPTS = 3;

/**
 * Backoff reconnect: 3s, 6s, 12s, ... maksimal 5 menit, ditambah jitter.
 *
 * Dulu jeda hanya dinaikkan kalau connectSession() melempar. Padahal saat
 * WhatsApp menolak koneksi (405/408/428), socket tetap berhasil DIBUAT lalu
 * ditutup oleh server — sehingga setiap penutupan menjadwalkan retry baru 3
 * detik kemudian, tanpa henti. Siklus konek-putus serapat itu justru pola yang
 * diduga memicu pembatasan dari WhatsApp (Baileys #2691).
 */
const RECONNECT_BASE_MS = 3_000;
const RECONNECT_MAX_MS = 5 * 60_000;

/**
 * 405 = WhatsApp menolak versi klien. Versi sudah diambil ulang setiap kali
 * terjadi; kalau tetap ditolak sebanyak ini berturut-turut, berhenti dan
 * serahkan ke operator (tombol Reconnect) daripada memukul server terus.
 */
const MAX_405_BERUNTUN = 5;

/** Sudah tertaut = creds berisi identitas akun (`me`). QR yang tak dipindai tidak punya. */
function sudahTertaut(creds: { me?: { id?: string } } | undefined): boolean {
  return Boolean(creds?.me?.id);
}

export class BaileysEngine {
  private active = new Map<string, ActiveSession>();
  /** Jumlah penutupan berturut-turut tanpa pernah 'open'. Direset saat 'open'. */
  private gagalBeruntun = new Map<string, { total: number; kode405: number }>();
  private reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Diset setelah 405: socket berikutnya wajib mengambil versi segar, bukan cache. */
  private versiDitolak = false;
  private versiTerakhir = '';

  constructor(private initialSessions: SessionInfo[]) {}

  private batalkanReconnect(sessionId: string): void {
    const t = this.reconnectTimers.get(sessionId);
    if (t) clearTimeout(t);
    this.reconnectTimers.delete(sessionId);
  }

  private jadwalkanReconnect(sessionId: string): void {
    this.batalkanReconnect(sessionId);
    const n = this.gagalBeruntun.get(sessionId)?.total ?? 1;
    const dasar = Math.min(RECONNECT_BASE_MS * 2 ** Math.max(0, n - 1), RECONNECT_MAX_MS);
    const jeda = Math.round(dasar * (1 + Math.random() * 0.2));
    console.log(`[BaileysEngine] ${sessionId}: reconnect dalam ${Math.round(jeda / 1000)}s (gagal beruntun ${n}).`);
    this.reconnectTimers.set(sessionId, setTimeout(() => {
      this.reconnectTimers.delete(sessionId);
      this.connectSession(sessionId).catch((err) => {
        console.error(`[BaileysEngine] ${sessionId}: reconnect gagal dibuat:`, err?.message || err);
        const g = this.gagalBeruntun.get(sessionId) ?? { total: 0, kode405: 0 };
        g.total += 1;
        this.gagalBeruntun.set(sessionId, g);
        this.jadwalkanReconnect(sessionId);
      });
    }, jeda));
  }

  /**
   * Restore semua session yang tersimpan di DB saat backend boot.
   * Supaya restart backend TIDAK bikin session yang sudah discan hilang!
   */
  async restoreSavedSessions(): Promise<void> {
    const saved = listSessions();
    for (const s of saved) {
      // Restore HANYA sesi yang creds-nya sudah tertaut ke akun. Status DB
      // tidak dipakai: sesi yang QR-nya tidak pernah dipindai juga berstatus
      // 'connecting', dan dulu ikut dihidupkan sehingga setiap restart
      // membuat QR baru tanpa ada yang memindai — terus berulang.
      let tertaut = false;
      try {
        const credsPath = join(SESSIONS_DIR, s.id, 'creds.json');
        tertaut = existsSync(credsPath) && sudahTertaut(JSON.parse(readFileSync(credsPath, 'utf8')));
      } catch { tertaut = false; }
      if (!tertaut) {
        if (s.status !== 'disconnected') {
          upsertSession({ ...s, status: 'disconnected' });
          console.log(`[BaileysEngine] ${s.id}: belum tertaut ke WhatsApp — tidak di-restore, status jadi disconnected.`);
        }
        continue;
      }
      try {
        await this.connectSession(s.id);
        const act = this.active.get(s.id);
        if (act) {
          // Hanya isi nama/phone yg kosong; JANGAN timpa status live
          if (!act.info.name || act.info.name === act.info.id) act.info.name = s.name;
          if (!act.info.phone) act.info.phone = s.phone;
        }
      } catch (err) {
        console.error(`[BaileysEngine] Gagal restore session ${s.id}:`, err);
      }
    }
  }

  // ---------- lifecycle socket ----------
  private async createSocket(sessionId: string): Promise<WASocket> {
    const authDir = join(SESSIONS_DIR, sessionId);
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const paksaSegar = this.versiDitolak;
    this.versiDitolak = false;
    const { version, source } = await resolveWaVersion(paksaSegar);
    const label = `${version.join('.')} (${source})`;
    if (label !== this.versiTerakhir) {
      this.versiTerakhir = label;
      console.log(`[BaileysEngine] Versi WA Web yang dipakai: ${label}`);
    }

    const socket = makeWASocket({
      version,
      auth: state,
      browser: ['Chrome (Linux)', 'Chrome', '125.0.0.0'],
      printQRInTerminal: false,
      logger: pino({ level: process.env.LOG_LEVEL || 'silent' }),
      syncFullHistory: false,
      // false: dengan true nomor selalu tampil "online" sepanjang socket hidup,
      // pola yang tidak dimiliki pengguna manusia (Baileys #2553). Presence
      // `available` dikirim SessionManager hanya saat sedang mengirim.
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: true,
    });

    socket.ev.on('creds.update', saveCreds);
    socket.ev.on('messages.update', (updates) => {
      for (const u of updates || []) {
        if (!u.key?.id) continue;
        const waId = u.key.id;
        const msg = getMessageByWaId(waId) || getMessageById(waId);
        if (!msg) continue;
        const updateObj = (u as any).update || {};
        const statusVal = updateObj.status;
        const stubParams = updateObj.messageStubParameters;
        console.log(`[messages.update] waId: ${waId}, statusVal:`, statusVal, 'stubs:', stubParams);

        // Cek apakah ada error penolakan server (misal 463 Reachout restriction atau ERROR status)
        // 463 = reachout timelock, 475 = kuota kontak baru habis ("capped").
        // Keduanya pembatasan kontak baru dari server, ditangani sama.
        const kodeSanksi = Array.isArray(stubParams) ? (['463', '475'].find((k) => stubParams.includes(k)) ?? null) : null;
        if (statusVal === 0 || statusVal === 'ERROR' || kodeSanksi) {
          const reason = Array.isArray(stubParams) ? stubParams.join(': ') : 'Gagal terkirim oleh server WhatsApp';
          updateMessageStatus(msg.id, 'failed', reason, undefined, updateObj.messageTimestamp);
          if (kodeSanksi) {
            this.on463Callback?.(msg.sessionId, kodeSanksi);
          }
          continue;
        }

        // WhatsApp Baileys status:
        // 2 = SERVER_ACK (centang satu / sampai server WA) -> status 'sent'
        // 3 = DELIVERY_ACK (centang dua abu / diterima di HP penerima) -> status 'delivered'
        // 4 = READ / PLAYED (centang dua biru) -> status 'read'
        //
        // `updateObj.messageTimestamp` adalah waktu kejadian dari WhatsApp
        // (epoch detik, berasal dari `attrs.t`). Dipakai apa adanya supaya yang
        // tampil di panel adalah waktu WhatsApp, bukan waktu server kita
        // memproses event — selisihnya bisa detik sampai menit saat antrean
        // event menumpuk. Bila WhatsApp tidak menyertakannya, `updateMessageStatus`
        // otomatis jatuh ke jam server.
        const waktu = updateObj.messageTimestamp;
        if (statusVal === 3 || statusVal === 'DELIVERY_ACK') {
          updateMessageStatus(msg.id, 'delivered', undefined, undefined, waktu);
        } else if (statusVal === 4 || statusVal === 5 || statusVal === 'READ' || statusVal === 'PLAYED') {
          updateMessageStatus(msg.id, 'read', undefined, undefined, waktu);
        } else if (statusVal === 2 || statusVal === 'SERVER_ACK') {
          updateMessageStatus(msg.id, 'sent', undefined, undefined, waktu);
        }
      }
    });
    // Read receipt datang lewat event TERPISAH dari messages.update.
    //
    // Catatan penting soal cakupan: di Baileys, event ini hanya di-emit untuk
    // JID grup dan status broadcast (`isJidGroup(remoteJid) ||
    // isJidStatusBroadcast(remoteJid)` — lib/Socket/messages-recv.js). Untuk
    // chat pribadi, delivered/read datang lewat `messages.update` di atas.
    // Karena itu listener ini BUKAN jalur utama untuk chat pribadi.
    socket.ev.on('message-receipt.update', (updates) => {
      for (const u of updates || []) {
        const waId = u?.key?.id;
        if (!waId) continue;
        const msg = getMessageByWaId(waId) || getMessageById(waId);
        if (!msg) continue;

        const receipt = (u as any).receipt || {};
        // readTimestamp = pesan dibaca; playedTimestamp = media diputar.
        // receiptTimestamp hanya menandai sampai di perangkat penerima.
        // Ketiganya epoch DETIK dan jadi waktu kejadian asli untuk status ini.
        const hasRead = Boolean(receipt.readTimestamp) || Boolean(receipt.playedTimestamp);
        const hasDelivered = Boolean(receipt.receiptTimestamp);

        if (hasRead) {
          updateMessageStatus(msg.id, 'read', undefined, undefined, receipt.readTimestamp || receipt.playedTimestamp);
        } else if (hasDelivered) {
          updateMessageStatus(msg.id, 'delivered', undefined, undefined, receipt.receiptTimestamp);
        }
      }
    });

    socket.ev.on('connection.update', async (u) => {
      const s = this.active.get(sessionId);

      // Abaikan event dari socket yang sudah DIGANTIKAN (mis. saat pairing
      // membuang creds lama lalu membuat socket baru). Tanpa penjagaan ini,
      // event 'close' dari socket lama akan menghapus sesi yang baru saja
      // dibuat, sehingga QR tidak pernah bisa diambil.
      if (s && s.socket !== socket) return;

      // Tangkap update reachout timelock dari server WA (error 463 / restriction updates)
      if ((u as any).reachoutTimeLock) {
        const rtl = (u as any).reachoutTimeLock;
        console.log(`[BaileysEngine] Reachout timelock update for ${sessionId}:`, rtl);
        this.onTimelockUpdateCallback?.(sessionId, {
          isActive: rtl.isActive,
          timeEnforcementEnds: rtl.timeEnforcementEnds || null,
          enforcementType: rtl.enforcementType,
        });
      }

      if (u.qr) {
        try {
          const qrDataUrl = await QRCode.toDataURL(u.qr);
          if (s) {
            s.qrData = qrDataUrl;
            // QR sudah terbit => socket ini memang TIDAK terautentikasi, jadi
            // mode pairing selesai di sini. Kalau flag ini tidak dimatikan,
            // 'open' setelah user scan akan disalahartikan sebagai "konek pakai
            // creds lama" -> creds baru dihapus dan QR terbit lagi tanpa henti.
            s.pairing = false;
            if (s.qrResolve) {
              s.qrResolve(qrDataUrl);
              s.qrResolve = undefined;
            }
          }
        } catch (e) {
          console.error('[BaileysEngine] Gagal render QR toDataURL:', e);
        }
      }
      if (!s) return;
      if (u.connection === 'open') {
        // Sesi ini sedang scan ulang (pairing). Kalau socket berhasil 'open',
        // berarti ia terautentikasi memakai creds LAMA — Baileys tidak akan
        // pernah memancarkan QR dan user tidak bisa mengganti nomor. Creds lama
        // sengaja dipertahankan oleh startPairing (supaya sesi lama bisa restore
        // kalau user batal), jadi di sini harus dibuang eksplisit.
        //
        // Socket DIGANTI pada objek sesi yang sama, bukan dihapus lalu dibuat
        // ulang: promise QR milik startPairing harus tetap hidup, kalau tidak
        // request HTTP-nya menggantung sampai timeout tanpa pernah dapat QR.
        if (s.pairing) {
          console.log(`[BaileysEngine] ${sessionId}: pairing terkoneksi dengan creds lama — buang creds & minta QR baru.`);
          try { s.socket.end(undefined); } catch {}
          try {
            const authDir = join(SESSIONS_DIR, sessionId);
            if (existsSync(authDir)) {
              const { rmSync } = await import('node:fs');
              rmSync(authDir, { recursive: true, force: true });
            }
          } catch (e) {
            console.error(`[BaileysEngine] Gagal hapus creds saat pairing ${sessionId}:`, e);
          }
          try {
            s.socket = await this.createSocket(sessionId);
            if (s.qrTimer) clearTimeout(s.qrTimer);
            s.qrTimer = setTimeout(() => { s.qrResolve?.(null); }, 60_000);
          } catch (e) {
            console.error(`[BaileysEngine] Gagal membuat socket pairing ${sessionId}:`, e);
            s.qrResolve?.(null);
          }
          return;
        }
        this.gagalBeruntun.delete(sessionId);
        this.batalkanReconnect(sessionId);
        s.info.status = 'connected';
        s.info.phone = this.normalizePhone(socket.user?.id || s.info.phone);
        s.info.metrics.disconnectCountToday = 0;
        upsertSession(s.info);
        this.onReconnectCallback?.(sessionId);
        try {
          this.onSessionStatusCallback?.(sessionId, 'connected');
        } catch {}
        if (s.qrTimer) clearTimeout(s.qrTimer);
        s.qrResolve?.(''); // Resolve QR promise if still pending

        // Cek status reachout timelock akun saat connected
        try {
          const lock = await (socket as any).fetchAccountReachoutTimelock?.();
          if (lock) {
            this.onTimelockUpdateCallback?.(sessionId, {
              isActive: lock.isActive,
              timeEnforcementEnds: lock.timeEnforcementEnds || null,
              enforcementType: lock.enforcementType,
            });
          }
        } catch {}

        // Cek jumlah kontak yang mem-block nomor ini saat connected
        try {
          const blocked = await (socket as any).fetchBlocklist?.();
          if (Array.isArray(blocked)) {
            this.onBlocklistCallback?.(sessionId, blocked.filter(Boolean).length);
          }
        } catch {}
      } else if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as any)?.output?.statusCode;
        const reason = code === DisconnectReason.loggedOut ? 'logged_out' : 'disconnected';
        // 405 = versi klien ditolak. Socket berikutnya (termasuk percobaan
        // pairing) wajib mengambil versi segar, bukan dari cache.
        if (code === 405) this.versiDitolak = true;

        // Saat scan ulang, socket pairing sering ditutup WhatsApp SEBELUM sempat
        // memancarkan QR — biasanya 401 (loggedOut) karena creds lama sudah
        // dibatalkan dari sisi WhatsApp. Sebelum ini, sesi langsung dihapus dari
        // this.active dan promise QR startPairing tidak pernah diselesaikan,
        // sehingga request POST /pair menggantung sampai timeout 120s lalu gagal
        // tanpa penjelasan — persis gejala "endpoint pair seolah tidak ada".
        //
        // Perbaikan: selama mode pairing, creds lama dibuang lalu socket dibuat
        // ulang tanpa creds, sehingga Baileys memancarkan QR. Dibatasi
        // MAX_PAIRING_ATTEMPTS agar tidak menjadi loop tanpa henti.
        if (s.pairing && reason === 'logged_out') {
          s.pairingAttempts = (s.pairingAttempts ?? 0) + 1;
          if (s.pairingAttempts > MAX_PAIRING_ATTEMPTS) {
            console.error(`[BaileysEngine] ${sessionId}: pairing gagal setelah ${MAX_PAIRING_ATTEMPTS} percobaan.`);
            s.pairing = false;
            this.active.delete(sessionId);
            if (s.qrTimer) clearTimeout(s.qrTimer);
            s.qrResolve?.(null);
            return;
          }
          console.log(`[BaileysEngine] ${sessionId}: creds lama ditolak WhatsApp (401) saat pairing — buang creds & minta QR (percobaan ${s.pairingAttempts}).`);
          try { s.socket.end(undefined); } catch {}
          try {
            const authDir = join(SESSIONS_DIR, sessionId);
            if (existsSync(authDir)) {
              const { rmSync } = await import('node:fs');
              rmSync(authDir, { recursive: true, force: true });
            }
          } catch (e) {
            console.error(`[BaileysEngine] Gagal hapus creds saat pairing ${sessionId}:`, e);
          }
          try {
            s.socket = await this.createSocket(sessionId);
            if (s.qrTimer) clearTimeout(s.qrTimer);
            s.qrTimer = setTimeout(() => { s.qrResolve?.(null); }, 60_000);
          } catch (e) {
            console.error(`[BaileysEngine] Gagal membuat socket pairing ${sessionId}:`, e);
            s.pairing = false;
            this.active.delete(sessionId);
            s.qrResolve?.(null);
          }
          return;
        }

        // Pairing gagal karena sebab lain: hentikan menunggu dan laporkan,
        // jangan biarkan request menggantung sampai timeout.
        if (s.pairing) {
          console.error(`[BaileysEngine] ${sessionId}: socket pairing tertutup (${reason}, kode ${code ?? '-'}) sebelum QR terbit.`);
          s.pairingGagal = code === 405
            ? 'WhatsApp menolak versi klien (405). Versi sudah diperbarui otomatis — coba lagi.'
            : `Koneksi pairing ditutup WhatsApp (kode ${code ?? 'tidak diketahui'}) sebelum QR terbit — coba lagi.`;
          s.pairing = false;
          this.active.delete(sessionId);
          if (s.qrTimer) clearTimeout(s.qrTimer);
          s.qrResolve?.(null);
          return;
        }

        s.info.status = reason === 'logged_out' ? 'disconnected' : 'connecting';
        s.info.metrics.disconnectCountToday += 1;
        upsertSession(s.info);
        // Health monitor butuh SEMUA penutupan koneksi, termasuk logged_out —
        // justru 401 itu sinyal paling berat. onDisconnectCallback di bawah
        // sengaja dilewati untuk logged_out karena itu memicu reconnect,
        // jadi jalurnya dipisah agar tidak mengubah perilaku reconnect.
        try {
          this.onConnectionCloseCallback?.(sessionId, code, reason);
        } catch {}
        try {
          // `logged_out` sengaja dibedakan dari `disconnected`: yang pertama
          // butuh scan ulang, yang kedua biasanya pulih sendiri. Penerima
          // webhook perlu tahu bedanya untuk memutuskan apakah memicu alert.
          this.onSessionStatusCallback?.(sessionId, reason === 'logged_out' ? 'logged_out' : 'disconnected', reason);
        } catch {}
        if (reason !== 'logged_out') {
          this.onDisconnectCallback?.(sessionId);
        }
        this.active.delete(sessionId);
        if (reason === 'logged_out') {
          this.gagalBeruntun.delete(sessionId);
          return;
        }

        // Socket yang belum pernah tertaut (QR tidak dipindai sampai habis,
        // biasanya 408 "QR refs attempts ended") TIDAK di-reconnect: reconnect
        // hanya membuat QR baru yang juga tidak dipindai, terus-menerus. Setelah
        // pair-success, Baileys menutup dengan 515 dan creds sudah berisi `me`,
        // jadi jalur pairing yang sukses tetap lanjut di bawah.
        if (!sudahTertaut(socket.authState?.creds)) {
          console.log(`[BaileysEngine] ${sessionId}: QR tidak dipindai (kode ${code ?? '-'}) — berhenti, tidak membuat QR baru.`);
          this.gagalBeruntun.delete(sessionId);
          s.info.status = 'disconnected';
          upsertSession(s.info);
          return;
        }

        const g = this.gagalBeruntun.get(sessionId) ?? { total: 0, kode405: 0 };
        g.total += 1;
        g.kode405 = code === 405 ? g.kode405 + 1 : 0;
        this.gagalBeruntun.set(sessionId, g);

        if (g.kode405 >= MAX_405_BERUNTUN) {
          console.error(`[BaileysEngine] ${sessionId}: WhatsApp menolak versi klien (405) ${g.kode405}x berturut-turut walau versi sudah diambil ulang — reconnect otomatis dihentikan. Gunakan Reconnect manual setelah Baileys diperbarui.`);
          s.info.status = 'disconnected';
          upsertSession(s.info);
          return;
        }
        console.warn(`[BaileysEngine] ${sessionId}: koneksi tertutup (kode ${code ?? '-'}).`);
        this.jadwalkanReconnect(sessionId);
      }
    });

    socket.ev.on('messages.upsert', (m) => {
      const upserted = m?.messages || [];
      for (const msg of upserted) {
        // Pelajari pasangan LID<->PN dari setiap key, termasuk pesan keluar:
        // key dari pesan kita sendiri juga membawa remoteJidAlt.
        if (msg.key) {
          try {
            this.onMessageKeyCallback?.(sessionId, msg.key);
          } catch {}
        }
        // Pesan masuk utuh diteruskan ke lapisan aplikasi (inbox, chatbot,
        // webhook). `m.type` ikut dikirim karena hanya `notify` yang berarti
        // pesan baru — `append` adalah riwayat hasil sinkronisasi.
        if (!msg.key?.fromMe) {
          try {
            this.onInboundMessageCallback?.(sessionId, msg, m?.type);
          } catch (err) {
            console.error(`[BaileysEngine] Gagal memproses pesan masuk ${sessionId}:`, err);
          }
        }
      }
    });

    // Sumber mapping LID<->PN paling kaya: metadata grup.
    // Baileys mengirim participants dengan bentuk campuran (id/phoneNumber/lid),
    // dan di sinilah WhatsApp paling konsisten menyertakan kedua bentuk.
    socket.ev.on('groups.upsert', (groups) => {
      for (const g of groups || []) {
        try {
          const participants = (g as any)?.participants;
          if (Array.isArray(participants) && participants.length > 0) {
            this.onGroupMetadataCallback?.(sessionId, participants);
          }
        } catch {}
      }
    });

    socket.ev.on('groups.update', (updates) => {
      for (const g of updates || []) {
        try {
          const participants = (g as any)?.participants;
          if (Array.isArray(participants) && participants.length > 0) {
            this.onGroupMetadataCallback?.(sessionId, participants);
          }
        } catch {}
      }
    });

    return socket;
  }

  private async connectSession(sessionId: string): Promise<void> {
    if (this.active.has(sessionId)) return;
    const socket = await this.createSocket(sessionId);
    this.active.set(sessionId, {
      socket,
      // Status dari DB bisa basi ('connected' dari sebelum restart). Socket
      // yang baru dibuat belum terbuka; event `open` yang menjadikannya
      // 'connected'. Tanpa ini antrean yang dipulihkan saat startup mengira
      // sesi sudah siap dan pesannya gagal terkirim.
      info: { ...this.infoFor(sessionId), status: 'connecting' },
      lastSeenAt: Date.now(),
    });
  }

  private infoFor(sessionId: string): SessionInfo {
    try {
      const dbList = listSessions();
      if (Array.isArray(dbList)) {
        const saved = dbList.find((s) => s && s.id === sessionId);
        if (saved) return { ...saved, metrics: { ...saved.metrics } };
      }
    } catch {}
    const initList = this.initialSessions || [];
    const found = initList.find((s) => s && s.id === sessionId);
    return found
      ? { ...found, metrics: { ...found.metrics } }
      : {
          id: sessionId,
          name: sessionId,
          phone: '',
          status: 'connecting',
          riskScore: 0,
          warmupDay: 1,
          messagesSentToday: 0,
          deliveryRate: 100,
          metrics: { totalSent: 0, totalDelivered: 0, totalFailed: 0, avgPacingDelaySec: 0, uptimeHours: 0, disconnectCountToday: 0, hourlyStats: [] },
        };
  }

  // ---------- rename ----------
  async renameSession(sessionId: string, newName: string): Promise<SessionInfo> {
    const s = this.active.get(sessionId);
    if (s) {
      s.info.name = newName;
      upsertSession(s.info);
      return s.info;
    }
    // Session tidak aktif: update via infoFor + persist
    const info = this.infoFor(sessionId);
    info.name = newName;
    upsertSession(info);
    return info;
  }

  private normalizePhone(id: string): string {
    const cleanId = jidNormalizedUser(id).split('@')[0] || id.split('@')[0].split(':')[0];
    return cleanId.replace(/[^0-9]/g, '').replace(/^0/, '62');
  }

  /**
   * Siap dipakai = sudah tertaut DAN socket sedang terbuka.
   *
   * `socket.user` saja tidak cukup: di Baileys nilainya diambil dari
   * `creds.me`, yang sudah terisi untuk sesi tertaut walau socket sedang
   * tertutup atau baru menyambung. Dulu kiriman selama reconnect tetap dicoba
   * ke socket tertutup dan pesannya dicatat gagal. `info.status` hanya menjadi
   * 'connected' di event `open`, dan kembali 'connecting'/'disconnected' saat
   * koneksi ditutup.
   */
  private isReady(s: ActiveSession): boolean {
    return s.socket.user !== undefined && s.info.status === 'connected';
  }

  // ---------- WhatsAppEngine impl ----------
  async sendMessage(msg: OutboundMessage): Promise<{ messageId: string }> {
    const s = this.active.get(msg.sessionId);
    if (!s) throw new Error(`Session ${msg.sessionId} tidak aktif. Pairing dulu.`);
    if (!this.isReady(s)) throw new Error(`Session ${msg.sessionId} belum connect.`);

    let content: AnyMessageContent;
    switch (msg.mode) {
      case 'text':
        content = { text: msg.text || '' };
        break;
      case 'media': {
        // Dukung mediaUrl (URL publik) ATAU mediaBase64 (upload file dari panel)
        let buf: Buffer;
        let fileName = msg.fileName;
        let mime: string;
        if (msg.mediaBase64) {
          const b64 = msg.mediaBase64.replace(/^data:[^;]+;base64,/, '');
          buf = Buffer.from(b64, 'base64');
          mime = msg.mediaMimeType || 'application/octet-stream';
        } else {
          // Timeout wajib: tanpa ini, URL yang menggantung menahan antrean
          // selamanya karena fetch tidak punya batas waktu bawaan.
          const res = await fetch(msg.mediaUrl!, { signal: AbortSignal.timeout(30000) });
          if (!res.ok) {
            throw new Error(`Gagal mengunduh media: HTTP ${res.status} ${res.statusText} dari ${msg.mediaUrl}`);
          }
          // Halaman error (HTML/JSON) BUKAN berkas media. Tanpa pemeriksaan ini,
          // body HTML ikut terkirim ke WhatsApp sebagai "gambar", ditolak di sisi
          // WhatsApp, dan pesan tercatat 'sent' tanpa error apa pun — kegagalan
          // senyap yang sulit dilacak. Lebih baik gagal di sini dengan pesan jelas.
          const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          if (ct === 'text/html' || ct === 'application/json') {
            throw new Error(`URL media mengembalikan ${ct}, bukan berkas media (HTTP ${res.status}): ${msg.mediaUrl}`);
          }
          buf = Buffer.from(await res.arrayBuffer());
          if (buf.length === 0) {
            throw new Error(`Media kosong (0 byte) dari ${msg.mediaUrl}`);
          }
          // MIME dari server bisa tidak informatif (application/octet-stream).
          // Baileys meneruskan mimetype apa adanya ke WhatsApp; gambar dengan
          // mimetype octet-stream ditolak di sisi penerima sementara pesan tetap
          // tercatat 'sent' — kegagalan senyap. Kalau server tidak menyebut tipe
          // yang jelas, tebak dari ekstensi URL, lalu dari magic bytes berkas.
          const rawMime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          mime = resolveOutboundMime(rawMime, msg.mediaUrl, fileName, buf);

          if (!fileName) {
            // Coba ambil nama file dari header Content-Disposition bila ada
            const disposition = res.headers.get('content-disposition') || '';
            const match = disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
            if (match && match[1]) {
              fileName = decodeURIComponent(match[1].trim());
            } else {
              // Coba ekstrak nama file dari URL path
              try {
                const urlObj = new URL(msg.mediaUrl!);
                const pathname = decodeURIComponent(urlObj.pathname);
                const baseName = pathname.split('/').pop() || '';
                // Abaikan jika nama file adalah UUID acak tanpa nama asli yang berarti
                if (baseName && !/^[a-f0-9]{16,32}\.[a-z0-9]{2,5}$/i.test(baseName)) {
                  fileName = baseName;
                }
              } catch {}
            }
          }
        }
        const ext = (fileName || '').split('.').pop() || mime.split('/')[1] || 'bin';
        const mediaField = msg.mediaType || 'image';
        const mediaObj: any = {
          [mediaField]: buf,
          mimetype: mime,
          caption: msg.caption || undefined,
        };
        if (mediaField === 'document') {
          mediaObj.fileName = fileName || `file.${ext}`;
        }
        content = mediaObj;
        break;
      }
      case 'location':
        content = {
          location: {
            degreesLatitude: msg.latitude || 0,
            degreesLongitude: msg.longitude || 0,
            name: msg.name,
            address: msg.address,
          },
        } as any;
        break;
      default:
        throw new Error(`Mode pesan tidak didukung: ${msg.mode}`);
    }

    const jid = `${msg.to}@s.whatsapp.net`;
    const res = await s.socket.sendMessage(jid, content);
    s.info.messagesSentToday += 1;
    s.info.metrics.totalSent += 1;
    upsertSession(s.info);
    // Simpan waMessageId untuk tracking delivery receipt
    if (res?.key?.id) {
      updateMessageWaId(msg.id, res.key.id);
    }
    return { messageId: res?.key?.id || `wa-${Date.now()}` };
  }

  async getSessionInfo(sessionId: string): Promise<SessionInfo> {
    const s = this.active.get(sessionId);
    const dbSession = listSessions().find((r) => r.id === sessionId);

    if (!s) {
      if (dbSession) return { ...dbSession, metrics: { ...dbSession.metrics } };
      return this.infoFor(sessionId);
    }

    const uptimeHours = Math.round(((Date.now() - s.lastSeenAt) / 3600000) * 10) / 10;
    const mergedMetrics = {
      ...(dbSession?.metrics || s.info.metrics),
      uptimeHours,
      disconnectCountToday: s.info.metrics?.disconnectCountToday || 0,
    };

    return {
      ...s.info,
      userId: dbSession?.userId ?? s.info.userId,
      owner: dbSession?.owner ?? s.info.owner,
      numberProfile: dbSession?.numberProfile ?? s.info.numberProfile,
      messagesSentToday: dbSession?.messagesSentToday ?? s.info.messagesSentToday,
      deliveryRate: dbSession?.deliveryRate ?? s.info.deliveryRate,
      metrics: mergedMetrics,
    };
  }

  async listSessions(): Promise<SessionInfo[]> {
    // Gabung DB (sumber kebenaran) + in-memory, supaya session tetap
    // terlihat di GET /sessions walau socket lagi reconnect.
    const ids = new Set<string>([
      ...this.initialSessions.map((s) => s.id),
      ...listSessions().map((s) => s.id),
      ...this.active.keys(),
    ]);
    return Promise.all([...ids].map((id) => this.getSessionInfo(id)));
  }

  async startPairing(sessionId: string, name: string, phone: string): Promise<{ qr: string }> {
    // Jika scan ulang, putuskan socket lama TAPI jangan hapus creds auth.
    // Hapus folder auth HANYA saat user eksplisit logout/delete via endpoint,
    // supaya session yang masih connected tidak hilang permanen.
    //
    // PENTING: socket lama TIDAK boleh di-logout di sini. logout() memberi tahu
    // WhatsApp untuk memutus perangkat, sehingga scan ulang yang cuma berniat
    // menyegarkan sesi justru membatalkan sesi lama di sisi WhatsApp. Cukup
    // end() socket lokalnya — creds tetap sah kalau user batal scan.
    this.batalkanReconnect(sessionId);
    this.gagalBeruntun.delete(sessionId);
    const existing = this.active.get(sessionId);
    if (existing) {
      try { existing.socket.end(undefined); } catch {}
      this.active.delete(sessionId);
    }
    // Perlu QR baru? Baileys auto-trigger QR jika creds korup/absent.
    // Biarkan creds lama di disk — session lama tetap bisa restore.

    // Siapkan promise SEBELUM socket dibuat agar event qr pertama tidak terlewat!
    let qrResolveFn: ((qr: string | null) => void) | undefined;
    const qrPromise = new Promise<string | null>((resolve) => {
      qrResolveFn = resolve;
    });

    const socket = await this.createSocket(sessionId);
    const activeSession: ActiveSession = {
      socket,
      info: this.infoFor(sessionId),
      lastSeenAt: Date.now(),
      qrResolve: qrResolveFn,
      // Tandai sebagai sesi pairing: kalau socket ini ternyata 'open' memakai
      // creds lama (berarti QR tidak akan pernah muncul), handler connection
      // akan membuang creds dan membuat socket baru supaya QR keluar.
      pairing: true,
    };
    activeSession.info.name = name || activeSession.info.name;
    activeSession.info.phone = phone || activeSession.info.phone;
    activeSession.info.status = 'connecting';
    // Beri waktu lebih dari 60s: satu putaran pairing bisa memerlukan
    // handshake + (kalau creds lama) buang creds + socket baru + QR.
    activeSession.qrTimer = setTimeout(() => {
      if (activeSession.qrResolve) {
        activeSession.qrResolve(null);
      }
    }, 120_000);

    this.active.set(sessionId, activeSession);

    // Jika sudah ada QR ter-generate saat inisialisasi socket
    if (activeSession.qrData) {
      return { qr: activeSession.qrData };
    }

    const qr = await qrPromise;
    if (!qr) {
      if (this.isReady(activeSession)) return { qr: '' };
      throw new Error(activeSession.pairingGagal || 'QR timeout — coba lagi');
    }
    return { qr };
  }

  /** QR polling helper untuk route GET /sessions/:id/qr */
  async getPendingQr(sessionId: string): Promise<string | null> {
    const s = this.active.get(sessionId);
    return s?.qrData ?? null;
  }

  async logout(sessionId: string): Promise<void> {
    this.batalkanReconnect(sessionId);
    this.gagalBeruntun.delete(sessionId);
    const s = this.active.get(sessionId);
    if (s) {
      try {
        await s.socket.logout();
      } catch {}
      this.active.delete(sessionId);
    }
    const info = await this.getSessionInfo(sessionId);
    info.status = 'disconnected';
    upsertSession(info);
  }

  async reconnectSession(sessionId: string): Promise<SessionInfo> {
    // Reconnect manual = operator mengambil alih: hentikan jadwal otomatis dan
    // mulai hitungan gagal dari nol (termasuk setelah berhenti karena 405).
    this.batalkanReconnect(sessionId);
    this.gagalBeruntun.delete(sessionId);
    const existing = this.active.get(sessionId);

    // Jika socket masih hidup dan sudah terautentikasi (connected),
    // jangan putus! Cukup refresh metrik dan laporkan status terkini.
    if (existing && existing.socket?.user && existing.info.status === 'connected') {
      return this.getSessionInfo(sessionId);
    }

    // Jika socket mati / terputus, bersihkan instance lama
    if (existing) {
      try {
        existing.socket.end(undefined);
      } catch {}
      this.active.delete(sessionId);
    }

    // Buat socket baru dan tunggu hingga event 'open' tercapai (maks 6 detik)
    await new Promise<void>((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; resolve(); }
      }, 6000);

      this.connectSession(sessionId).then(() => {
        const s = this.active.get(sessionId);
        if (!s) {
          if (!done) { done = true; clearTimeout(timer); resolve(); }
          return;
        }
        if (s.info.status === 'connected') {
          if (!done) { done = true; clearTimeout(timer); resolve(); }
          return;
        }
        s.socket.ev.on('connection.update', (u) => {
          if (u.connection === 'open' && !done) {
            done = true;
            clearTimeout(timer);
            resolve();
          }
        });
      }).catch(() => {
        if (!done) { done = true; clearTimeout(timer); resolve(); }
      });
    });

    return this.getSessionInfo(sessionId);
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.batalkanReconnect(sessionId);
    this.gagalBeruntun.delete(sessionId);
    const s = this.active.get(sessionId);
    if (s) {
      try {
        await s.socket.logout();
      } catch {}
      try {
        s.socket.end(undefined);
      } catch {}
      this.active.delete(sessionId);
    }
    const authDir = join(SESSIONS_DIR, sessionId);
    try {
      if (existsSync(authDir)) {
        const { rmSync } = await import('node:fs');
        rmSync(authDir, { recursive: true, force: true });
      }
    } catch (e) {
      console.error(`[BaileysEngine] Gagal hapus auth dir ${sessionId}:`, e);
    }
    const { deleteSession: dbDeleteSession } = await import('../db.js');
    dbDeleteSession(sessionId);
  }

  async checkOnWhatsApp(sessionId: string, phone: string): Promise<{ exists: boolean; jid?: string }> {
    const s = this.active.get(sessionId);
    if (!s || !this.isReady(s)) {
      throw new Error(`Session ${sessionId} tidak aktif atau belum tersambung ke WhatsApp.`);
    }
    try {
      const clean = phone.replace(/\D/g, '');
      const results = await s.socket.onWhatsApp(clean);
      if (Array.isArray(results) && results.length > 0 && results[0].exists) {
        return { exists: true, jid: results[0].jid };
      }
      return { exists: false };
    } catch (err: any) {
      // Dulu error dianggap "nomor ada" lalu pesan tetap dikirim. Sekarang
      // dilempar supaya pemanggil menahan pesan dan mencoba lagi.
      console.error(`[BaileysEngine] onWhatsApp error for ${phone}:`, err?.message || err);
      throw new Error(`Cek nomor gagal: ${err?.message || err}`);
    }
  }

  /**
   * Cek token kontak tepercaya (tctoken) untuk satu nomor, dari penyimpanan
   * kunci Baileys. Token diberikan server WhatsApp bila ada hubungan dengan
   * kontak itu (mis. pernah chat, termasuk di HP sebelum sesi ditautkan);
   * mengirim pesan ke orang asing tidak menghasilkan token.
   *
   * Mengembalikan kapan token berhenti berlaku (ms), null bila tidak punya
   * token aktif, atau undefined bila sesi tidak aktif (tidak diketahui).
   * Isi token tidak pernah keluar dari engine.
   *
   * Aturan berlaku meniru tc-token-utils Baileys (tidak diekspor paket):
   * token disimpan per LID bila pemetaannya diketahui, dan dianggap
   * kedaluwarsa bila lebih tua dari 4 ember × 7 hari.
   */
  async cekTokenKontak(sessionId: string, phone: string): Promise<number | null | undefined> {
    const s = this.active.get(sessionId);
    const socket: any = s?.socket;
    if (!socket?.authState?.keys) return undefined;
    const pnJid = `${phone.replace(/\D/g, '')}@s.whatsapp.net`;
    let lid: string | null = null;
    try {
      lid = (await socket.signalRepository?.lidMapping?.getLIDForPN?.(pnJid)) ?? null;
    } catch {
      lid = null;
    }
    const kandidat = [lid, pnJid].filter((j): j is string => Boolean(j));
    let data: Record<string, any> = {};
    try {
      data = (await socket.authState.keys.get('tctoken', kandidat)) ?? {};
    } catch {
      return undefined;
    }
    const EMBER_DETIK = 604_800;
    const JUMLAH_EMBER = 4;
    const sekarang = Math.floor(Date.now() / 1000);
    const batasBawah = (Math.floor(sekarang / EMBER_DETIK) - (JUMLAH_EMBER - 1)) * EMBER_DETIK;
    let berlakuSampai: number | null = null;
    for (const jid of kandidat) {
      const e = data[jid];
      const ts = Number(e?.timestamp);
      if (!e?.token?.length || !Number.isFinite(ts) || ts < batasBawah) continue;
      const sampai = (Math.floor(ts / EMBER_DETIK) + JUMLAH_EMBER) * EMBER_DETIK * 1000;
      if (berlakuSampai === null || sampai > berlakuSampai) berlakuSampai = sampai;
    }
    return berlakuSampai;
  }

  /**
   * Jumlah kontak yang punya tctoken aktif di penyimpanan auth sesi ini
   * (dibaca dari berkas `tctoken-*.json`, aturan kedaluwarsa sama dengan
   * `cekTokenKontak`). Untuk tampilan panel; tidak membaca isi token selain
   * panjang dan waktunya. undefined = folder auth tidak ada.
   */
  hitungTokenKontak(sessionId: string): number | undefined {
    const dir = join(SESSIONS_DIR, sessionId);
    if (!existsSync(dir)) return undefined;
    const EMBER_DETIK = 604_800;
    const batasBawah = (Math.floor(Date.now() / 1000 / EMBER_DETIK) - 3) * EMBER_DETIK;
    let n = 0;
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('tctoken-') || f.includes('__index')) continue;
      try {
        const e = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        const panjang = e?.token?.data?.length ?? (typeof e?.token === 'string' ? e.token.length : 0);
        if (panjang > 0 && Number(e?.timestamp) >= batasBawah) n++;
      } catch {
        // berkas rusak/sedang ditulis: lewati
      }
    }
    return n;
  }

  /** Callback saat server WA menandai reachout restricted (463) atau capped (475) */
  on463Callback: ((sessionId: string, kode?: string) => void) | null = null;
  /** Callback saat jumlah kontak ter-block diperbarui (sinyal reputasi nomor). */
  onBlocklistCallback: ((sessionId: string, blockedCount: number) => void) | null = null;
  /** Callback saat server WA mengirim update timelock 463 dengan durasi asli */
  onTimelockUpdateCallback: ((sessionId: string, data: { isActive?: boolean; timeEnforcementEnds?: Date | null; enforcementType?: string }) => void) | null = null;

  /** Callback untuk mempelajari pasangan LID<->PN dari key pesan */
  onMessageKeyCallback: ((sessionId: string, key: any) => void) | null = null;

  /** Callback untuk mempelajari pasangan LID<->PN dari participants grup */
  onGroupMetadataCallback: ((sessionId: string, participants: any[]) => void) | null = null;

  /**
   * Callback saat koneksi ditutup, TERMASUK logged_out.
   * Terpisah dari onDisconnectCallback karena callback itu sengaja tidak
   * dipanggil untuk logged_out (agar tidak memicu reconnect).
   */
  onConnectionCloseCallback: ((sessionId: string, statusCode?: number, reason?: string) => void) | null = null;

  /**
   * Perubahan status koneksi sesi, untuk event webhook `session.status`.
   *
   * Tanpa callback ini `session.status` terdaftar dan bisa dilanggan di panel,
   * tetapi tidak pernah dipancarkan — pelanggannya menunggu event yang tidak
   * akan datang, dan tidak ada cara mengetahui itu dari panel.
   */
  onSessionStatusCallback: ((sessionId: string, status: string, reason?: string) => void) | null = null;

  onDisconnectCallback: ((sessionId: string) => void) | null = null;
  onReconnectCallback: ((sessionId: string) => void) | null = null;

  /**
   * Pesan masuk utuh, untuk lapisan aplikasi (inbox, chatbot, webhook) dan
   * anti-ban. Dulu anti-ban punya callback sendiri yang hanya membawa
   * `remoteJid` mentah: sejak Baileys 7 itu umumnya `@lid`, sehingga balasan
   * tidak pernah cocok dengan JID nomor yang dipakai saat mengirim. Sekarang
   * anti-ban memakai nomor hasil normalisasi inbox (lihat routes/konteks.ts).
   */
  onInboundMessageCallback: ((sessionId: string, msg: any, upsertType?: string) => void) | null = null;

  /** Ambil daftar kontak yang mem-block nomor ini — sinyal reputasi paling langsung. */
  async fetchBlocklist(sessionId: string): Promise<string[] | null> {
    const s = this.active.get(sessionId);
    if (!s || !this.isReady(s)) return null;
    try {
      const list = await (s.socket as any).fetchBlocklist?.();
      return Array.isArray(list) ? list.filter(Boolean) : null;
    } catch (err: any) {
      console.error(`[BaileysEngine] Gagal fetch blocklist ${sessionId}:`, err?.message || err);
      return null;
    }
  }

  /** Query proaktif status timelock akun dari server WhatsApp via W-Mex */
  async fetchReachoutTimelock(sessionId: string): Promise<{ isActive?: boolean; timeEnforcementEnds?: Date | null; enforcementType?: string } | null> {
    const s = this.active.get(sessionId);
    if (!s || !this.isReady(s)) return null;
    try {
      const lock = await (s.socket as any).fetchAccountReachoutTimelock?.();
      if (lock) {
        return {
          isActive: lock.isActive,
          timeEnforcementEnds: lock.timeEnforcementEnds || null,
          enforcementType: lock.enforcementType,
        };
      }
      return null;
    } catch (err: any) {
      console.error(`[BaileysEngine] Gagal fetch reachout timelock ${sessionId}:`, err?.message || err);
      return null;
    }
  }

  /** Emulasi presence manusia: composing (sedang mengetik), paused, atau available */
  /** Presence global sesi: tampil online hanya saat sedang aktif mengirim. */
  async setOnline(sessionId: string, online: boolean): Promise<void> {
    const s = this.active.get(sessionId);
    if (!s || !this.isReady(s)) return;
    try {
      await s.socket.sendPresenceUpdate(online ? 'available' : 'unavailable');
    } catch {
      // Presence kosmetik; kegagalannya tidak boleh menahan pengiriman.
    }
  }

  /** Tandai satu pesan masuk sudah dibaca (centang biru di sisi pengirim). */
  async markRead(sessionId: string, remoteJid: string, waMessageId: string): Promise<void> {
    const s = this.active.get(sessionId);
    if (!s || !this.isReady(s)) return;
    try {
      await s.socket.readMessages([{ remoteJid, id: waMessageId, fromMe: false }]);
    } catch {}
  }

  async sendPresence(sessionId: string, jid: string, presence: 'composing' | 'paused' | 'available'): Promise<void> {
    const s = this.active.get(sessionId);
    if (!s || !this.isReady(s)) return;
    try {
      await s.socket.sendPresenceUpdate(presence, jid);
    } catch (err) {
      // Abaikan error presence jika socket sedang sibuk
    }
  }
}
