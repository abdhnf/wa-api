/**
 * Konteks bersama: instance Fastify, hook lintas-rute, engine WhatsApp,
 * dan SessionManager. Modul lain mengimpor `app`, `engine`, dan `manager`
 * dari sini supaya hanya ada satu instance.
 */
import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import { config } from '../config.js';
import { SessionManager } from '../session-manager.js';
import { BaileysEngine } from '../engine/BaileysEngine.js';
import { rateLimitHook, getClientIp } from '../security.js';
import { insertApiLog, setStatusChangeListener, getSessionOwnerId, getUserById, listSessions } from '../db.js';
import { kirimEmailAntreanTertahan } from '../notifikasi-email.js';
import { saringParams } from '../audit-params.js';
import { prosesPesanMasuk, setPengirimBalasan, setPenyelesaiLid } from '../inbound-pipeline.js';
import { setPenandaBaca } from '../chatbot.js';
import { pancarkanEvent } from '../webhook.js';

/**
 * Tentukan sasaran sebuah permintaan dari parameter rutenya.
 *
 * Dipakai untuk mengisi kolom `target_type` / `target_id` di `api_logs`.
 *
 * Kenapa tidak mengekstrak dari `endpoint`: id sesi memang ada di dalam string
 * seperti `/api/v1/sessions/sess-abc/queue/pause`, tetapi mengambilnya dengan
 * pencocokan teks bergantung pada bentuk URL yang bisa berubah, dan hasilnya
 * tidak bisa dibedakan dari potongan URL lain yang kebetulan mirip. `req.params`
 * sudah diurai Fastify berdasarkan definisi rute, jadi lebih tepat.
 *
 * Urutan pemeriksaan mengikuti kekhususan: `batchId` lebih khusus daripada `id`,
 * karena rute seperti `/sessions/:id/contact-graph/batch/:batchId` punya
 * keduanya dan yang dimaksud aksi biasanya batch-nya.
 */
/**
 * Penyimpan sementara nilai-sebelum-aksi, per permintaan.
 *
 * Dipakai handler yang sudah membaca keadaan lama sebelum menulis:
 *
 *     catatNilaiSebelum(req, { preset: lama });
 *
 * Nilainya diambil lagi oleh hook `onResponse` dan disimpan ke `params_before`.
 * Tanpa jalur ini, `params` hanya bisa menjawab "diubah menjadi apa", bukan
 * "diubah dari apa" — dan untuk aksi yang bisa dibalik, pertanyaan kedua itulah
 * yang menentukan.
 *
 * Disimpan di objek `req`, bukan variabel modul, supaya tidak tertukar antar
 * permintaan yang berjalan bersamaan.
 */
const KUNCI_NILAI_SEBELUM = Symbol.for('wa.nilaiSebelum');

export function catatNilaiSebelum(req: unknown, nilai: Record<string, unknown>): void {
  try {
    const r = req as Record<symbol, unknown>;
    // Digabung, bukan ditimpa: satu handler boleh mencatat beberapa hal.
    r[KUNCI_NILAI_SEBELUM] = { ...((r[KUNCI_NILAI_SEBELUM] as object) || {}), ...nilai };
  } catch {
    /* pencatatan audit tidak boleh menggagalkan permintaan */
  }
}

function ambilNilaiSebelum(req: unknown): string | null {
  try {
    const nilai = (req as Record<symbol, unknown>)[KUNCI_NILAI_SEBELUM];
    if (!nilai || typeof nilai !== 'object' || Object.keys(nilai).length === 0) return null;
    return saringParams(nilai);
  } catch {
    return null;
  }
}

function ambilSasaran(params: unknown): { targetType: string | null; targetId: string | null } {
  const p = (params || {}) as Record<string, unknown>;
  const ambil = (kunci: string): string | null => {
    const v = p[kunci];
    return typeof v === 'string' && v ? v.slice(0, 128) : null;
  };

  const batchId = ambil('batchId');
  if (batchId) return { targetType: 'batch', targetId: batchId };

  const sessionId = ambil('sessionId');
  if (sessionId) return { targetType: 'session', targetId: sessionId };

  const id = ambil('id');
  if (id) {
    // `id` dipakai untuk beberapa jenis sasaran, jadi tipenya ditebak dari
    // bentuk id — bukan dari URL. Awalan id di repo ini konsisten:
    // `sess-` sesi, `msg_`/`wamid` pesan, `usr_` user, `log_` log.
    if (id.startsWith('sess-')) return { targetType: 'session', targetId: id };
    if (id.startsWith('usr_')) return { targetType: 'user', targetId: id };
    if (id.startsWith('msg_') || id.startsWith('wamid')) return { targetType: 'message', targetId: id };
    return { targetType: null, targetId: id };
  }

  return { targetType: null, targetId: null };
}

export const app = Fastify({ logger: true, bodyLimit: 50 * 1024 * 1024 }); // 50MB body limit untuk upload media base64
await app.register(cors, { origin: true });
await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: config.jwtExpiresIn } });

// Proteksi Rate Limiting & Anti-DDoS Global
app.addHook('onRequest', rateLimitHook);

// Non-blocking Selective Logging untuk Audit Request & Troubleshooting API
//
// Perubahan penting: `api_logs` sekarang juga berfungsi sebagai bukti audit untuk
// permintaan yang datang dari agen (MCP), bukan hanya catatan galat.
//
// Dua penyesuaian yang menyertainya:
//
//   1. GET yang berhasil TIDAK lagi dibuang tanpa syarat. Sebelumnya baris
//      `if (method === 'GET' && statusCode < 400) return` membuat seluruh
//      operasi baca agen tidak berjejak — padahal tujuh dari dua belas tool MCP
//      adalah baca. Filternya tidak dihapus, karena panel melakukan polling GET
//      terus-menerus dan tanpa filter itu log akan penuh sampah. Yang diubah:
//      GET sukses tetap dilewati KECUALI permintaan itu membawa `X-MCP-Actor`.
//      Jadi jejak agen tercatat, kebisingan panel tetap tersaring.
//
//   2. Kolom `actor`, `target_type`, `target_id`, dan `params` diisi dari
//      permintaan yang sedang ditangani server — bukan dari laporan pemanggil.
//      Pelakunya (`user_id`) tetap dari kunci API yang sudah diverifikasi, jadi
//      yang bisa dipalsukan hanya label agennya, bukan identitas pelakunya.
app.addHook('onResponse', async (req, reply) => {
  try {
    const rawUrl = req.url || '';
    const url = rawUrl.split('?')[0];
    const method = req.method;
    const statusCode = reply.statusCode;

    // Penanda agen. Hanya label, bukan autentikasi: siapa pun yang punya API key
    // bisa mengirimnya. Nilainya dipakai untuk dua hal saja — memutuskan apakah
    // GET yang berhasil dicatat, dan mengisi kolom `actor`.
    const actorHeader = req.headers['x-mcp-actor'];
    const actor = typeof actorHeader === 'string' && actorHeader.trim() ? actorHeader.trim().slice(0, 64) : null;

    // Filter Noise: Lewati polling GET yang sukses dan healthcheck.
    // GET sukses dari agen tetap dicatat (lihat alasan di atas).
    if (method === 'OPTIONS') return;
    if (method === 'GET' && statusCode < 400 && !actor) return;
    if (url.startsWith('/api/v1/health') || url.startsWith('/api/v1/api-logs') || url.startsWith('/favicon.ico')) return;

    const user = (req as any).apiKeyUser;
    const userId = user?.id || 'anonymous';
    const durationMs = Math.round(reply.elapsedTime || 0);
    const ip = getClientIp(req);

    // Sasaran aksi, diambil dari parameter rute. Disimpan sebagai kolom supaya
    // tidak perlu mengekstraknya dari string `endpoint` saat membaca audit.
    const { targetType, targetId } = ambilSasaran(req.params);

    // Parameter hanya berguna untuk metode yang menulis. Body GET tidak
    // disimpan: isinya tidak ada, dan kalau ada pun bukan sesuatu yang mengubah
    // keadaan. Ini juga menghemat penyaringan yang tidak perlu.
    const menulis = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    const params = menulis ? saringParams((req as any).body) : null;

    // Nilai SEBELUM aksi. Server tidak bisa mengetahuinya sendiri — ia hanya
    // melihat permintaan yang sedang berjalan, bukan keadaan sebelum handler
    // mengubahnya. Yang mengisinya adalah handler yang memang sudah membaca nilai
    // lama (mis. `PUT /sessions/:id/antiban`), lewat `catatNilaiSebelum()`.
    // Menebaknya di sini akan berarti mencatat sesuatu yang belum terjadi.
    const paramsBefore = menulis ? ambilNilaiSebelum(req) : null;

    // Baris ini bukti audit bila datang dari agen ATAU membawa nilai sebelum
    // aksi. Konsekuensinya: baris audit tidak bisa dihapus non-admin, sedangkan
    // log galat biasa tetap bisa dibersihkan pemiliknya.
    const audit = Boolean(actor) || Boolean(paramsBefore);

    // Asynchronous non-blocking write ke SQLite agar thread HTTP tidak tertahan
    setImmediate(() => {
      insertApiLog({
        id: `log_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`,
        userId,
        method,
        endpoint: url,
        statusCode,
        ip,
        durationMs,
        actor,
        targetType,
        targetId,
        params,
        paramsBefore,
        audit,
      });
    });
  } catch (err) {
    // Fail-safe: error logging tidak boleh mengganggu respon API
    console.error('[onResponse:logger] Gagal memproses log:', err);
  }
});

export const engine = new BaileysEngine([]);
export const manager = new SessionManager(engine);
engine.on463Callback = (sessionId, kode) => manager.record463(sessionId, kode);
engine.onTimelockUpdateCallback = (sessionId, data) => manager.handleTimelockUpdate(sessionId, data);
engine.onBlocklistCallback = (sessionId, blockedCount) => {
  manager.metrics.setBlockedContacts(sessionId, blockedCount);
  // Umpan balik negatif langsung: lonjakan blokir menghentikan kontak baru.
  manager.catatJumlahBlokir(sessionId, blockedCount);
};
engine.onDisconnectCallback = (sessionId) => manager.onDisconnect(sessionId);
engine.onReconnectCallback = (sessionId) => manager.onReconnect(sessionId);
// Pesan masuk utuh: disimpan ke inbox lebih dulu, lalu diteruskan ke chatbot
// dan webhook. Didaftarkan di sini (bukan di engine) supaya urutan pemrosesan
// dipegang satu tempat — lihat `inbound-pipeline.ts`.
engine.onInboundMessageCallback = (sessionId, msg, upsertType) => {
  // Pelajari pasangan LID<->nomor dari key pesan SEBELUM normalisasi.
  //
  // `learnLidFromMessageKey()` sudah ada di session-manager tetapi tidak pernah
  // dipanggil, sehingga resolver hanya terisi dari metadata grup — dan pesan
  // dari nomor yang belum pernah terlihat di grup mana pun tidak bisa
  // diselesaikan. Di sini justru sumbernya paling sering: setiap pesan masuk
  // membawa `remoteJid` dan/atau `remoteJidAlt`.
  try {
    manager.learnLidFromMessageKey(msg?.key);
  } catch {}

  const hasil = prosesPesanMasuk(sessionId, msg, upsertType);

  // Anti-ban (reply ratio, kontak dikenal) memakai nomor hasil normalisasi
  // inbox, bukan `remoteJid` mentah yang umumnya `@lid`. Hanya chat pribadi
  // yang baru (`notify`, tersimpan) yang dihitung: grup, newsletter, dan
  // riwayat sinkronisasi bukan balasan atas pesan kita.
  if (hasil.pesan && hasil.pesan.chatType === 'private' && hasil.pesan.fromPhone) {
    try {
      manager.onIncoming(sessionId, hasil.pesan.fromPhone);
    } catch {}
  }
};

// Jumlah kontak yang memblokir hanya diambil engine saat koneksi dibuka, jadi
// sesi yang tersambung berhari-hari tidak pernah memperbaruinya dan lonjakan
// blokir tidak terlihat. Diperbarui tiap 3 jam, satu sesi per kali dengan jeda.
const intervalBlokir = setInterval(async () => {
  try {
    for (const s of await engine.listSessions()) {
      if (s.status !== 'connected') continue;
      const daftar = await engine.fetchBlocklist(s.id);
      if (Array.isArray(daftar)) {
        const jumlah = daftar.filter(Boolean).length;
        manager.metrics.setBlockedContacts(s.id, jumlah);
        manager.catatJumlahBlokir(s.id, jumlah);
      }
      await new Promise((r) => setTimeout(r, 5_000 + Math.random() * 10_000));
    }
  } catch (err) {
    console.warn('[blocklist] Gagal memperbarui jumlah blokir:', err);
  }
}, 3 * 3_600_000);
intervalBlokir.unref();

// Penyelesai LID untuk jalur inbox: tanya resolver yang sama dengan pengiriman,
// supaya percakapan dari satu orang tidak terpecah jadi dua kontak.
setPenyelesaiLid((jid) => manager.getLidResolver().getPn(jid));

// Perubahan status koneksi sesi -> event webhook `session.status`.
//
// `session.status` sebelumnya terdaftar sebagai event yang bisa dilanggan
// tetapi tidak pernah dipancarkan. Pemilik sesi hanya tahu koneksinya putus
// dengan membuka panel; penerima webhook tidak diberi tahu sama sekali.
//
// Status TERAKHIR per sesi disimpan dan hanya dipancarkan bila berbeda, dengan
// jeda minimum. Sesinya sendiri bisa naik-turun beberapa detik sekali saat
// jaringan buruk, dan tanpa penjagaan ini setiap fluktuasi menjadi satu baris
// antrean — penerima dibanjiri ribuan event "disconnected/connected" yang
// tidak memberi informasi apa pun. Yang berguna bagi penerima adalah perubahan
// yang bertahan, bukan kedipan.
const statusTerakhir = new Map<string, { status: string; pada: number }>();
const JEDA_MINIMUM_STATUS_MS = 30_000;

engine.onSessionStatusCallback = (sessionId, status, reason) => {
  // Antrean mencatat SETIAP perubahan (tanpa penyaringan di bawah): banner
  // "tertahan karena sesi terputus" butuh waktu awal putus yang tepat.
  try {
    manager.catatStatusKoneksi(sessionId, status, reason ?? null);
  } catch {}
  const owner = getSessionOwnerId(sessionId);
  if (!owner) return;

  const sebelum = statusTerakhir.get(sessionId);
  const sekarang = Date.now();
  if (sebelum) {
    if (sebelum.status === status) return;
    if (sekarang - sebelum.pada < JEDA_MINIMUM_STATUS_MS) return;
  }
  statusTerakhir.set(sessionId, { status, pada: sekarang });

  pancarkanEvent(
    'session.status',
    owner,
    { sessionId, status, reason: reason ?? null, occurredAt: new Date(sekarang).toISOString() },
    { sessionId },
  );
};

// Antrean tertahan karena sesi terputus -> webhook `queue.stalled` + email ke
// pemilik sesi. Penjaga antrean memanggil ini sekali per kejadian putus:
// langsung bila sesi butuh tindakan, atau setelah 30 menit menyambung ulang.
manager.onAntreanTertahan = (info) => {
  const owner = getSessionOwnerId(info.sessionId, '');
  if (!owner) return;
  pancarkanEvent(
    'queue.stalled',
    owner,
    {
      sessionId: info.sessionId,
      status: info.koneksi.status,
      reason: info.koneksi.alasan,
      needsAction: info.koneksi.butuhTindakan,
      since: new Date(info.koneksi.sejak).toISOString(),
      pending: info.menunggu,
      pendingPriority: info.menungguPrioritas,
      batchIds: info.batchIds,
    },
    { sessionId: info.sessionId },
  );
  const user = getUserById(owner);
  if (!user?.email) return;
  const sesi = listSessions().find((s) => s.id === info.sessionId);
  void kirimEmailAntreanTertahan({
    email: user.email,
    namaPenerima: user.name,
    namaSesi: sesi?.name || info.sessionId,
    sessionId: info.sessionId,
    status: info.koneksi.status,
    butuhTindakan: info.koneksi.butuhTindakan,
    sejak: new Date(info.koneksi.sejak),
    menunggu: info.menunggu,
    jumlahBroadcast: info.batchIds.length,
  });
};

// Antrean dipindah ke sesi lain (otomatis lewat switch Auto-Rotate, atau
// manual lewat tombol darurat). Dikirim ke pemilik sesi asal.
manager.onAntreanDipindah = (hasil) => {
  const owner = getSessionOwnerId(hasil.dari, '');
  if (!owner) return;
  pancarkanEvent(
    'queue.moved',
    owner,
    {
      fromSessionId: hasil.dari,
      cause: hasil.sebab,
      moved: hasil.dipindah,
      byTarget: hasil.perTujuan,
      remaining: hasil.tetap,
      remainingPriority: hasil.tetapPrioritas,
      batchIds: hasil.batchIds,
      note: hasil.catatan,
      at: new Date().toISOString(),
    },
    { sessionId: hasil.dari },
  );
};

// Balasan chatbot dikirim lewat antrean yang sama dengan pesan lain, dengan
// prioritas tinggi. Dengan begitu balasan bot tetap tercatat di `messages`,
// tetap kena pacing anti-ban, dan tetap terlihat di panel.
// Sebelum bot membalas, pesan masuknya ditandai dibaca setelah jeda acak:
// urutan manusia adalah baca -> mengetik -> kirim (WAHA, "How to Avoid Blocking").
setPenandaBaca(async (pesan) => {
  if (!pesan.waMessageId) return;
  await new Promise((r) => setTimeout(r, 1000 + Math.random() * 3000));
  await engine.markRead(pesan.sessionId, pesan.fromJid, pesan.waMessageId);
});

// Balasan bot bisa berupa teks, media, atau lokasi (template dashboard). Satu
// pemetaan di sini supaya bentuknya sama persis dengan kiriman manual lewat
// /messages/send, /send-media, dan /send-location.
setPengirimBalasan(async ({ sessionId, to, balasan, priority }) => {
  const owner = getSessionOwnerId(sessionId);
  if (balasan.type === 'media' && balasan.mediaUrl) {
    return manager.enqueue({
      sessionId, userId: owner, mode: 'media', to, priority,
      mediaUrl: balasan.mediaUrl,
      mediaType: balasan.mediaType ?? 'image',
      fileName: balasan.fileName ?? undefined,
      caption: balasan.text ?? undefined,
    });
  }
  if (balasan.type === 'location' && balasan.location) {
    return manager.enqueue({
      sessionId, userId: owner, mode: 'location', to, priority,
      latitude: balasan.location.latitude,
      longitude: balasan.location.longitude,
      name: balasan.location.name ?? undefined,
      address: balasan.location.address ?? undefined,
    });
  }
  return manager.enqueue({ sessionId, userId: owner, mode: 'text', to, text: balasan.text ?? '', priority });
});

// Perubahan status pesan -> event webhook `message.status`.
//
// Didaftarkan di sini, bukan dipanggil langsung dari `db/pesan.ts`, untuk
// memutus siklus impor db <-> webhook. Listener hanya dipanggil saat status
// benar-benar berubah, jadi `pacing` yang berulang tidak membanjiri penerima.
setStatusChangeListener((info) => {
  pancarkanEvent('message.status', info.userId, {
    messageId: info.messageId,
    sessionId: info.sessionId,
    waMessageId: info.waMessageId,
    batchId: info.batchId,
    to: info.recipient,
    status: info.status,
    previousStatus: info.previousStatus,
    occurredAt: new Date(info.occurredAt).toISOString(),
  }, { sessionId: info.sessionId });
});
await engine.restoreSavedSessions();
app.addContentTypeParser(/^(image|video|audio)\//, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
for (const rawType of ['application/octet-stream', 'application/pdf']) {
  app.addContentTypeParser(rawType, { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
}
