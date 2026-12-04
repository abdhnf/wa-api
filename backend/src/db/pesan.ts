import type { OutboundMessage, SessionInfo, UserRecord } from '../types.js';
import { db } from './client.js';
import { listSessions } from './sessions.js';
import { getUserById } from './users.js';

export function insertMessage(m: OutboundMessage, defaultUserId = 'usr_c26f74d6'): void {
  const uid = m.userId || defaultUserId;
  const priority = m.priority || 'normal';
  // Catat waktu status awal (biasanya 'queued') di titik pesan MASUK antrean.
  // `m.timestamp` diisi oleh pemanggil tepat sebelum ini, jadi waktunya sama
  // dengan created_at — konsisten, tidak ada dua sumber waktu yang berbeda.
  // Kalau pemanggil sudah mengisi statusTimes sendiri, itu yang dipakai.
  const statusTimes = m.statusTimes ?? { [m.status]: Date.parse(m.timestamp) || Date.now() };
  const payload = { ...m, statusTimes };
  db.prepare(
    `INSERT INTO messages (id, session_id, user_id, mode, recipient, payload, status, jitter_delay_ms, batch_id, created_at, priority)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(m.id, m.sessionId, uid, m.mode, m.to, JSON.stringify(payload), m.status, m.jitterDelayMs, m.batchId ?? null, m.timestamp, priority);
}

/**
 * Urutan kemajuan status pesan. Status TIDAK BOLEH mundur kecuali ke 'failed'.
 *
 * Kenapa ini perlu: event `messages.update` dan `message-receipt.update` datang
 * tidak berurutan, apalagi setelah socket reconnect. Tanpa proteksi ini, satu
 * event SERVER_ACK (status 2) yang datang terlambat akan menurunkan pesan yang
 * sudah 'read' kembali ke 'sent' — dan operator melihat pesan yang sebenarnya
 * sudah dibaca sebagai belum terkirim.
 *
 * Status terminal (failed / invalid_number / not_registered / cancelled) tidak
 * ada di sini karena bukan bagian dari rantai kemajuan normal.
 */
const STATUS_RANK: Record<string, number> = {
  pending: 0,
  queued: 0,
  pacing: 1,
  sending: 2,
  sent: 3,
  delivered: 4,
  read: 5,
};

/** Status yang selalu boleh ditulis, apa pun status sebelumnya. */
const FORCED_STATUSES = new Set(['failed', 'invalid_number', 'not_registered', 'cancelled']);

/**
 * Pendengar perubahan status pesan.
 *
 * Dipasang dari luar (lihat `routes/konteks.ts`) alih-alih memanggil
 * `pancarkanEvent()` langsung dari sini. Alasannya siklus impor: `db.ts`
 * mengekspor modul ini, sementara `webhook.ts` mengimpor `db.ts`. Memanggil
 * balik lewat satu fungsi yang didaftarkan memutus siklus itu tanpa
 * mengubah pemanggil `updateMessageStatus()` yang jumlahnya banyak.
 *
 * Dipanggil HANYA saat status benar-benar berubah — bukan setiap kali fungsi
 * ini dipanggil. `pacing` dipanggil berkali-kali untuk satu pesan, dan
 * memancarkan event untuk setiap panggilan akan membanjiri penerima webhook
 * dengan kabar yang isinya sama.
 */
type StatusChangeListener = (info: {
  messageId: string;
  sessionId: string;
  userId: string;
  status: string;
  previousStatus: string;
  waMessageId?: string | null;
  batchId?: string | null;
  recipient: string;
  occurredAt: number;
}) => void;

let statusChangeListener: StatusChangeListener | null = null;

export function setStatusChangeListener(fn: StatusChangeListener | null): void {
  statusChangeListener = fn;
}

/**
 * Normalisasi waktu kejadian dari WhatsApp menjadi epoch MILIDETIK.
 *
 * WhatsApp mengirim timestamp dalam DETIK (`attrs.t`), sedangkan yang disimpan
 * dan dipakai panel dalam milidetik. Konversi sengaja hanya ada di satu tempat
 * ini supaya tidak ada dua aturan berbeda.
 *
 * Nilai yang tidak masuk akal DITOLAK, bukan ditebak: `attrs.t` bernilai 0 atau
 * kosong saat WhatsApp tidak menyertakan waktu, dan `0 * 1000` akan tersimpan
 * sebagai 1 Januari 1970 — jauh lebih buruk daripada jatuh ke jam server.
 * Ambang bawah 2001 dipilih karena WhatsApp sendiri baru ada setelah itu.
 */
const AMBANG_WAKTU_MS = 1_000_000_000_000; // 2001-09-09, jauh sebelum WhatsApp dipakai

function normalisasiWaktu(mentah: unknown): number | undefined {
  if (typeof mentah !== 'number' || !Number.isFinite(mentah) || mentah <= 0) return undefined;
  // Nilai di bawah ambang berarti masih dalam detik, bukan milidetik.
  const ms = mentah < AMBANG_WAKTU_MS ? mentah * 1000 : mentah;
  return ms >= AMBANG_WAKTU_MS ? Math.round(ms) : undefined;
}

/**
 * Beri tahu pendengar bahwa status pesan berubah.
 *
 * Hanya dipanggil bila statusnya BERBEDA dari sebelumnya. Tanpa syarat ini,
 * `pacing` yang dipanggil berulang untuk satu pesan akan memancarkan event
 * berkali-kali dengan isi yang sama.
 *
 * Tidak pernah melempar: pencatatan status adalah jalur kritis pengiriman, dan
 * kegagalan notifikasi tidak boleh menggagalkannya.
 */
function beritahuPerubahanStatus(
  row: any,
  id: string,
  sebelumnya: string,
  sekarang: string,
  waktuKejadian?: number,
): void {
  if (!statusChangeListener) return;
  if (sebelumnya === sekarang) return;
  try {
    statusChangeListener({
      messageId: id,
      sessionId: row.session_id,
      userId: row.user_id,
      status: sekarang,
      previousStatus: sebelumnya,
      waMessageId: row.wa_message_id ?? null,
      batchId: row.batch_id ?? null,
      recipient: row.recipient,
      occurredAt: normalisasiWaktu(waktuKejadian) ?? Date.now(),
    });
  } catch (err) {
    console.warn('[db] Pendengar perubahan status gagal:', err);
  }
}

export function updateMessageStatus(
  id: string,
  status: OutboundMessage['status'],
  errorDetail?: string,
  jitterDelayMs?: number,
  /**
   * Waktu kejadian sebenarnya. Diisi HANYA oleh pemanggil yang punya timestamp
   * asli dari WhatsApp (`BaileysEngine`); pemanggil lain dibiarkan memakai jam
   * server. Diterima dalam detik maupun milidetik — dinormalisasi di sini.
   */
  waktuKejadian?: number,
): void {
  const row = db.prepare('SELECT status, payload, jitter_delay_ms, session_id, user_id, wa_message_id, batch_id, recipient FROM messages WHERE id = ?').get(id) as any;
  if (row) {
    // Tolak kemunduran status. 'failed' dan status terminal lain selalu lolos
    // supaya kegagalan tetap tercatat walau pesan sudah pernah 'read'.
    const currentRank = STATUS_RANK[row.status];
    const nextRank = STATUS_RANK[status];
    if (
      !FORCED_STATUSES.has(status) &&
      currentRank !== undefined &&
      nextRank !== undefined &&
      nextRank < currentRank
    ) {
      return;
    }
    const statusSebelumnya: string = row.status;
    try {
      const obj = JSON.parse(row.payload);
      obj.status = status;
      if (errorDetail !== undefined) {
        obj.errorDetail = errorDetail;
      }
      // Catat waktu kejadian. HANYA bila status ini belum pernah tercatat:
      // `pacing` dipanggil berkali-kali untuk satu pesan (tiga titik di
      // session-manager, plus saat pesan dikembalikan ke depan antrean), dan
      // tanpa aturan ini kemunculan terakhir akan menimpa yang pertama.
      // Yang ingin dijawab operator adalah "kapan pesan ini mulai menunggu",
      // bukan "kapan pemeriksaan terakhir dilakukan".
      if (!obj.statusTimes || typeof obj.statusTimes !== 'object') {
        obj.statusTimes = {};
      }
      if (obj.statusTimes[status] === undefined) {
        const waktu = normalisasiWaktu(waktuKejadian) ?? Date.now();
        obj.statusTimes[status] = waktu;
      }
      if (status === 'pacing' && jitterDelayMs !== undefined) {
        obj.pacingSince = Date.now();
      }
      if (jitterDelayMs !== undefined) {
        obj.jitterDelayMs = jitterDelayMs;
        db.prepare('UPDATE messages SET status = ?, jitter_delay_ms = ?, payload = ? WHERE id = ?').run(status, jitterDelayMs, JSON.stringify(obj), id);
      } else {
        db.prepare('UPDATE messages SET status = ?, payload = ? WHERE id = ?').run(status, JSON.stringify(obj), id);
      }
      beritahuPerubahanStatus(row, id, statusSebelumnya, status, waktuKejadian);
      return;
    } catch {}
  }
  if (jitterDelayMs !== undefined) {
    db.prepare('UPDATE messages SET status = ?, jitter_delay_ms = ? WHERE id = ?').run(status, jitterDelayMs, id);
  } else {
    db.prepare('UPDATE messages SET status = ? WHERE id = ?').run(status, id);
  }
}


/**
 * Kembalikan pesan `pacing`/`sending` ke `queued` karena pesan itu belum
 * pernah keluar ke WhatsApp: antrean dijeda tepat sebelum dikirim, atau sesi
 * putus dan engine menolak sebelum menyentuh jaringan.
 *
 * `updateMessageStatus` menolak langkah ini (peringkat pacing/sending >
 * queued). Di sini mundurnya disengaja. Hanya baris yang masih `pacing` atau
 * `sending` yang diubah, supaya status lain tidak ikut tertimpa. Pemanggil
 * WAJIB yakin pesan belum terkirim; kegagalan di tengah pengiriman tidak
 * boleh lewat sini.
 */
export function kembalikanKeAntrean(id: string): void {
  const row = db.prepare('SELECT status, payload, session_id, user_id, wa_message_id, batch_id, recipient FROM messages WHERE id = ?').get(id) as any;
  if (!row || (row.status !== 'pacing' && row.status !== 'sending')) return;
  let payload = row.payload;
  try {
    const obj = JSON.parse(row.payload);
    obj.status = 'queued';
    payload = JSON.stringify(obj);
  } catch {}
  db.prepare("UPDATE messages SET status = 'queued', payload = ? WHERE id = ? AND status IN ('pacing', 'sending')").run(payload, id);
  beritahuPerubahanStatus(row, id, row.status, 'queued');
}

/**
 * Pindahkan pesan yang masih menunggu (`queued`/`pending`) ke sesi lain dan
 * catat riwayatnya di payload. `session_id` di kolom DAN di payload diubah,
 * karena pemulihan antrean saat restart membaca payload.
 *
 * @returns true bila baris benar-benar dipindah (status masih menunggu).
 */
export function pindahkanPesanKeSesi(
  id: string,
  sesiBaru: string,
  catatan: { dari: string; waktu: number; sebab: 'auto' | 'manual' },
): boolean {
  const row = db.prepare("SELECT payload FROM messages WHERE id = ? AND status IN ('queued', 'pending')").get(id) as
    | { payload: string }
    | undefined;
  if (!row) return false;
  let payload = row.payload;
  try {
    const obj = JSON.parse(row.payload);
    obj.sessionId = sesiBaru;
    obj.riwayatPindah = [...(Array.isArray(obj.riwayatPindah) ? obj.riwayatPindah : []), { ...catatan, ke: sesiBaru }];
    payload = JSON.stringify(obj);
  } catch {}
  const res = db
    .prepare("UPDATE messages SET session_id = ?, payload = ? WHERE id = ? AND status IN ('queued', 'pending')")
    .run(sesiBaru, payload, id) as { changes?: number };
  return Boolean(res?.changes);
}

export function resetStuckMessages(): number {
  const res = db.prepare("UPDATE messages SET status = 'queued' WHERE status IN ('pacing', 'sending')").run() as any;
  return (res && res.changes) ? res.changes : 0;
}

export function getPendingMessages(sessionId?: string): OutboundMessage[] {
  // 'pending' tetap diterima untuk baris lama dari sebelum status 'queued' diperkenalkan.
  let query = "SELECT payload FROM messages WHERE status IN ('queued', 'pending')";
  const params: any[] = [];
  if (sessionId) {
    query += " AND session_id = ?";
    params.push(sessionId);
  }
  query += " ORDER BY CASE WHEN priority = 'high' THEN 0 ELSE 1 END, created_at ASC";
  const rows = db.prepare(query).all(...params) as any[];
  const list: OutboundMessage[] = [];
  for (const r of rows) {
    try {
      list.push(JSON.parse(r.payload));
    } catch {}
  }
  return list;
}


/** Production Database Maintenance (Jalankan berkala / idle) */
export function optimizeDatabase(): void {
  try {
    db.exec(`
      PRAGMA wal_checkpoint(PASSIVE);
      PRAGMA optimize;
    `);
  } catch (e) {
    console.warn('[db] optimizeDatabase warning:', e);
  }
}

export function updateMessageWaId(id: string, waMessageId: string): void {
  db.prepare('UPDATE messages SET wa_message_id = ? WHERE id = ?').run(waMessageId, id);
}

export function getMessageById(id: string): OutboundMessage | null {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as any;
  return row ? JSON.parse(row.payload) : null;
}

export function getMessageByWaId(waMessageId: string): OutboundMessage | null {
  const row = db.prepare('SELECT * FROM messages WHERE wa_message_id = ?').get(waMessageId) as any;
  return row ? JSON.parse(row.payload) : null;
}

export interface ListMessagesOptions {
  sessionId?: string;
  filterUserId?: string;
  batchId?: string;
  limit?: number;
  offset?: number;
  statuses?: string[];
  /** Daftar nomor tujuan; dipakai halaman antrean untuk mengambil status
   * hanya bagi baris yang sedang terlihat. */
  phones?: string[];
}

/**
 * Baca pesan dengan filter dan paginasi.
 * `limit`/`offset` dipakai halaman antrean dashboard; `batchId` memisahkan
 * kampanye supaya status satu kampanye tidak bocor ke kampanye lain.
 */
export function listMessages(options?: ListMessagesOptions | string, filterUserId?: string, limit = 50): OutboundMessage[] {
  const opts: ListMessagesOptions = (typeof options === 'string' || options === undefined)
    ? { sessionId: options as string | undefined, filterUserId, limit }
    : options;

  const { rows } = queryMessages(opts);
  return rows.map(mapMessageRow);
}

/** Baris pesan + total kecocokan filter, untuk paginasi halaman antrean. */
export function listMessagesPaged(options: ListMessagesOptions): { messages: OutboundMessage[]; total: number } {
  const { rows, total } = queryMessages(options);
  return { messages: rows.map(mapMessageRow), total };
}

/**
 * Jumlah pesan per status untuk satu sesi — SELURUH riwayat, bukan halaman aktif.
 *
 * Panel sebelumnya menghitung kartu statistik dari array baris yang sedang
 * tampil (`limit`/`offset`), sehingga "Masih Antrean / Delivery Sukses /
 * Pesan Gagal" berubah-ubah mengikuti halaman dan jumlah baris per halaman.
 * Agregasi ini dihitung di SQL supaya angkanya tetap benar walau riwayatnya
 * puluhan ribu pesan.
 *
 * Status yang tidak dikenal tetap dikembalikan apa adanya lewat `byStatus`,
 * sementara `total` adalah jumlah seluruh baris termasuk status tak dikenal
 * (sebelumnya baris `cancelled` hilang dari semua kartu).
 */
export function countMessagesByStatus(sessionId: string): {
  byStatus: Record<string, number>;
  total: number;
} {
  const rows = db
    .prepare('SELECT status, COUNT(*) as c FROM messages WHERE session_id = ? GROUP BY status')
    .all(sessionId) as any[];

  const byStatus: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    const n = Number(r.c) || 0;
    byStatus[String(r.status)] = n;
    total += n;
  }
  return { byStatus, total };
}

function queryMessages(options: ListMessagesOptions): { rows: any[]; total: number } {
  const where: string[] = [];
  const params: any[] = [];

  if (options.sessionId && options.sessionId !== 'all' && options.sessionId !== 'auto') {
    where.push('session_id = ?');
    params.push(options.sessionId);
  }
  if (options.filterUserId) {
    where.push('user_id = ?');
    params.push(options.filterUserId);
  }
  if (options.batchId) {
    where.push('batch_id = ?');
    params.push(options.batchId);
  }
  if (options.statuses && options.statuses.length > 0) {
    where.push(`status IN (${options.statuses.map(() => '?').join(', ')})`);
    params.push(...options.statuses);
  }
  if (options.phones && options.phones.length > 0) {
    where.push(`recipient IN (${options.phones.map(() => '?').join(', ')})`);
    params.push(...options.phones);
  }

  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM messages ${clause}`).get(...params) as any).c as number;

  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const offset = Math.max(options.offset ?? 0, 0);
  const rows = db
    .prepare(`SELECT * FROM messages ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);

  return { rows, total };
}

function mapMessageRow(r: any): OutboundMessage {
  try {
    const p = JSON.parse(r.payload);
    p.id = r.id || p.id;
    p.sessionId = r.session_id || p.sessionId;
    p.userId = r.user_id || p.userId || undefined;
    p.batchId = r.batch_id || p.batchId || undefined;
    p.to = r.recipient || p.to;
    p.mode = r.mode || p.mode;
    p.status = r.status || p.status;
    p.jitterDelayMs = typeof r.jitter_delay_ms === 'number' ? r.jitter_delay_ms : (p.jitterDelayMs || 0);
    p.timestamp = r.created_at || p.timestamp;
    return p;
  } catch {
    return {
      id: r.id,
      sessionId: r.session_id,
      userId: r.user_id,
      batchId: r.batch_id || undefined,
      mode: r.mode,
      to: r.recipient,
      text: r.payload,
      status: r.status,
      jitterDelayMs: typeof r.jitter_delay_ms === 'number' ? r.jitter_delay_ms : 0,
      timestamp: r.created_at,
    } as OutboundMessage;
  }
}

/** Ambil log aktivitas, sesi, dan pesan lengkap untuk admin melihat riwayat user */
export function getUserLogs(userId: string): { user: UserRecord | null; sessions: SessionInfo[]; messages: OutboundMessage[] } {
  const user = getUserById(userId);
  const sessions = listSessions(userId);
  const messages = listMessages(undefined, userId, 100);
  return { user, sessions, messages };
}

// ---------- Webhooks ----------
// Konfigurasi & antrean pengiriman webhook pindah ke `db/webhooks.ts`.
// Fungsi lama di sini hanya menyimpan konfigurasi dan tidak pernah mengirim
// apa pun; pemisahan itu yang membuat pengiriman bisa ditambahkan tanpa
// mengubah pemanggil lama. Lihat `db/webhooks.ts`.

export function getAntiBanState(sessionId: string): string | null {
  const row = db.prepare('SELECT antiban_state FROM sessions WHERE id = ?').get(sessionId) as any;
  return row?.antiban_state ?? null;
}

export function saveAntiBanState(sessionId: string, state: string): void {
  db.prepare('UPDATE sessions SET antiban_state = ? WHERE id = ?').run(state, sessionId);
}

/** Umur cache cek nomor WhatsApp. */
export const CEK_NOMOR_TTL_MS = 30 * 24 * 3600 * 1000;

/** Hasil cek nomor yang masih segar, atau null bila belum pernah / kedaluwarsa. */
/** Batas riwayat kirim yang dianggap "pernah berkomunikasi" oleh guard kontak baru. */
export const HARI_RIWAYAT_KIRIM = 90;

/** Ubah created_at (ISO, atau format lama `YYYY-MM-DD HH:MM:SS` UTC) menjadi ms. */
function waktuDb(t: string | null | undefined): number | null {
  if (!t) return null;
  const ms = Date.parse(t.includes('T') ? t : `${t.replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Kapan terakhir sesi ini mengirim pesan ke `nomor` yang berstatus delivered
 * atau read, dalam HARI_RIWAYAT_KIRIM hari terakhir. null = tidak ada.
 * `julianday` dipakai karena created_at punya dua format (lihat waktuDb).
 */
export function terakhirTerkirimKe(sessionId: string, nomor: string): number | null {
  const row = db.prepare(
    `SELECT MAX(created_at) AS t FROM messages
     WHERE session_id = ? AND recipient = ? AND status IN ('delivered', 'read')
       AND julianday(created_at) >= julianday('now', ?)`,
  ).get(sessionId, nomor, `-${HARI_RIWAYAT_KIRIM} days`) as { t: string | null } | undefined;
  return waktuDb(row?.t);
}

/** Jumlah penerima berbeda berstatus delivered/read dalam HARI_RIWAYAT_KIRIM hari (untuk panel). */
export function hitungPenerimaBerriwayat(sessionId: string): number {
  const row = db.prepare(
    `SELECT COUNT(DISTINCT recipient) AS n FROM messages
     WHERE session_id = ? AND status IN ('delivered', 'read')
       AND julianday(created_at) >= julianday('now', ?)`,
  ).get(sessionId, `-${HARI_RIWAYAT_KIRIM} days`) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

export function getCekNomor(nomor: string, now = Date.now()): boolean | null {
  const row = db.prepare('SELECT ada, dicek_pada FROM cek_nomor_wa WHERE nomor = ?').get(nomor) as any;
  if (!row || now - Number(row.dicek_pada) > CEK_NOMOR_TTL_MS) return null;
  return Number(row.ada) === 1;
}

export function simpanCekNomor(nomor: string, ada: boolean, now = Date.now()): void {
  db.prepare(
    'INSERT INTO cek_nomor_wa (nomor, ada, dicek_pada) VALUES (?, ?, ?) ON CONFLICT(nomor) DO UPDATE SET ada = excluded.ada, dicek_pada = excluded.dicek_pada',
  ).run(nomor, ada ? 1 : 0, now);
}

// ============ Bentuk respons ringan untuk klien (dashboard) ============

/** Status yang berarti pesan belum selesai diproses (masih bisa berubah). */
export const STATUS_BELUM_SELESAI = ['pending', 'queued', 'pacing', 'sending'];

/** Kunci byStatus yang selalu ada (bernilai 0 bila kosong) supaya klien tidak perlu menebak. */
const STATUS_DASAR = ['queued', 'pending', 'pacing', 'sending', 'sent', 'delivered', 'read', 'failed', 'invalid_number', 'not_registered', 'cancelled'];

function byStatusKosong(): Record<string, number> {
  return Object.fromEntries(STATUS_DASAR.map((s) => [s, 0]));
}

const PANJANG_TEKS_LITE = 200;

/**
 * Siapkan pesan untuk respons daftar.
 *
 * `mediaBase64` selalu dibuang dan diganti `hasMedia`: isinya bisa beberapa
 * megabyte per baris dan tidak ada klien yang membacanya dari daftar. Dengan
 * `lite`, hanya field yang dipakai tabel antrean yang dikirim dan teks dipotong.
 */
export function pesanUntukDaftar(m: OutboundMessage, lite = false): Record<string, unknown> {
  const { mediaBase64, ...sisa } = m;
  const hasMedia = Boolean(mediaBase64 || m.mediaUrl);
  if (!lite) return { ...sisa, hasMedia };
  const potong = (t?: string) => (t && t.length > PANJANG_TEKS_LITE ? `${t.slice(0, PANJANG_TEKS_LITE)}…` : t);
  return {
    id: m.id,
    sessionId: m.sessionId,
    batchId: m.batchId,
    to: m.to,
    mode: m.mode,
    status: m.status,
    priority: m.priority,
    errorDetail: m.errorDetail,
    timestamp: m.timestamp,
    statusTimes: m.statusTimes,
    jitterDelayMs: m.jitterDelayMs,
    pacingSince: m.pacingSince,
    text: potong(m.text),
    caption: potong(m.caption),
    name: m.name,
    fileName: m.fileName,
    mediaType: m.mediaType,
    hasMedia,
  };
}

/** Batas penerima yang dikembalikan `ringkasanBatch`. */
export const BATAS_PENERIMA_RINGKASAN = 5000;

/**
 * Ringkasan satu kampanye dalam satu query: hitungan per status atas SELURUH
 * pesan batch, plus daftar penerima tanpa payload (maks. 5.000 baris).
 *
 * `filterUserId` diisi untuk non-admin supaya baris milik pengguna lain yang
 * kebetulan memakai batchId yang sama tidak ikut terbaca.
 */
export function ringkasanBatch(batchId: string, filterUserId?: string): {
  batchId: string;
  total: number;
  byStatus: Record<string, number>;
  pending: number;
  done: boolean;
  truncated: boolean;
  recipients: Array<{ id: string; to: string; sessionId: string; status: string; errorDetail: string | null; createdAt: string; updatedAt: string }>;
} {
  const where = filterUserId ? 'batch_id = ? AND user_id = ?' : 'batch_id = ?';
  const params = filterUserId ? [batchId, filterUserId] : [batchId];

  const byStatus = byStatusKosong();
  let total = 0;
  for (const r of db.prepare(`SELECT status, COUNT(*) AS c FROM messages WHERE ${where} GROUP BY status`).all(...params) as any[]) {
    const n = Number(r.c) || 0;
    byStatus[String(r.status)] = n;
    total += n;
  }
  const pending = STATUS_BELUM_SELESAI.reduce((acc, s) => acc + (byStatus[s] || 0), 0);

  // json_extract supaya payload (termasuk mediaBase64) tidak ikut disalin ke JS.
  const rows = db.prepare(
    `SELECT id, recipient, session_id, status, created_at,
            json_extract(payload, '$.errorDetail') AS err,
            json_extract(payload, '$.statusTimes') AS st
       FROM messages WHERE ${where}
      ORDER BY created_at ASC, rowid ASC
      LIMIT ?`,
  ).all(...params, BATAS_PENERIMA_RINGKASAN) as any[];

  const recipients = rows.map((r) => {
    let terakhir = 0;
    try {
      const st = r.st ? JSON.parse(r.st) : null;
      if (st && typeof st === 'object') {
        for (const v of Object.values(st)) if (typeof v === 'number' && v > terakhir) terakhir = v;
      }
    } catch {}
    return {
      id: r.id as string,
      to: r.recipient as string,
      sessionId: r.session_id as string,
      status: r.status as string,
      errorDetail: (r.err as string | null) || null,
      createdAt: r.created_at as string,
      updatedAt: terakhir > 0 ? new Date(terakhir).toISOString() : (r.created_at as string),
    };
  });

  return { batchId, total, byStatus, pending, done: total > 0 && pending === 0, truncated: total > recipients.length, recipients };
}

export interface OpsiStatistikPesan {
  since: string;
  until: string;
  groupBy: 'hour' | 'day';
  sessionId?: string;
  /** Kosong = semua pengguna (khusus admin dengan scope=all). */
  filterUserId?: string;
}

/**
 * Statistik pesan dalam rentang waktu, dihitung di SQL.
 *
 * Bucket memakai `created_at` (waktu pesan masuk antrean, UTC) dan status
 * pesan SAAT INI. Jadi pesan yang masuk pukul 10 lalu terkirim pukul 11 tetap
 * terhitung `sent` di bucket pukul 10.
 */
export function statistikPesan(o: OpsiStatistikPesan): {
  total: number;
  byStatus: Record<string, number>;
  buckets: Array<Record<string, number | string>>;
  batches: Array<{ batchId: string; total: number; byStatus: Record<string, number>; lastAt: string }>;
} {
  const where = ['created_at >= ?', 'created_at < ?'];
  const params: any[] = [o.since, o.until];
  if (o.filterUserId) { where.push('user_id = ?'); params.push(o.filterUserId); }
  if (o.sessionId) { where.push('session_id = ?'); params.push(o.sessionId); }
  const clause = where.join(' AND ');

  const byStatus = byStatusKosong();
  let total = 0;
  for (const r of db.prepare(`SELECT status, COUNT(*) AS c FROM messages WHERE ${clause} GROUP BY status`).all(...params) as any[]) {
    const n = Number(r.c) || 0;
    byStatus[String(r.status)] = n;
    total += n;
  }

  // Baris lama ber-created_at `YYYY-MM-DD HH:MM:SS` (datetime('now')); spasi
  // diganti 'T' supaya masuk bucket yang sama dengan baris ISO.
  const panjang = o.groupBy === 'day' ? 10 : 13;
  const ekor = o.groupBy === 'day' ? 'T00:00:00.000Z' : ':00:00.000Z';
  const bucketMap = new Map<string, Record<string, number | string>>();
  for (const r of db.prepare(
    `SELECT replace(substr(created_at, 1, ${panjang}), ' ', 'T') AS b, status, COUNT(*) AS c
       FROM messages WHERE ${clause} GROUP BY b, status`,
  ).all(...params) as any[]) {
    const at = `${r.b}${ekor}`;
    let bucket = bucketMap.get(at);
    if (!bucket) {
      bucket = { at, total: 0, ...byStatusKosong() };
      bucketMap.set(at, bucket);
    }
    const n = Number(r.c) || 0;
    bucket[String(r.status)] = ((bucket[String(r.status)] as number) || 0) + n;
    bucket.total = (bucket.total as number) + n;
  }

  // Bucket kosong diisi supaya grafik tidak melompati jam tanpa pesan.
  const buckets: Array<Record<string, number | string>> = [];
  const langkah = o.groupBy === 'day' ? 86_400_000 : 3_600_000;
  const awal = new Date(o.since);
  if (o.groupBy === 'day') awal.setUTCHours(0, 0, 0, 0); else awal.setUTCMinutes(0, 0, 0);
  for (let t = awal.getTime(); t < Date.parse(o.until); t += langkah) {
    const at = new Date(t).toISOString();
    buckets.push(bucketMap.get(at) ?? { at, total: 0, ...byStatusKosong() });
  }

  const batchMap = new Map<string, { batchId: string; total: number; byStatus: Record<string, number>; lastAt: string }>();
  for (const r of db.prepare(
    `SELECT batch_id, status, COUNT(*) AS c, MAX(created_at) AS last_at
       FROM messages WHERE ${clause} AND batch_id IS NOT NULL GROUP BY batch_id, status`,
  ).all(...params) as any[]) {
    let b = batchMap.get(r.batch_id);
    if (!b) {
      b = { batchId: r.batch_id, total: 0, byStatus: byStatusKosong(), lastAt: r.last_at };
      batchMap.set(r.batch_id, b);
    }
    const n = Number(r.c) || 0;
    b.byStatus[String(r.status)] = n;
    b.total += n;
    if (r.last_at > b.lastAt) b.lastAt = r.last_at;
  }
  const batches = [...batchMap.values()].sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1)).slice(0, 200);

  return { total, byStatus, buckets, batches };
}
