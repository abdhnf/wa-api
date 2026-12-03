/**
 * Chatbot rule-based: pencocokan aturan, alur bertingkat, dan pengiriman balasan.
 *
 * Keputusan desain yang menentukan perilakunya:
 *
 *   1. **Balasan masuk antrean prioritas.** Dikirim lewat `manager.enqueue()`
 *      dengan `priority: 'high'`, bukan lewat socket langsung. Dengan begitu
 *      balasan bot tetap tercatat di `messages`, tetap kena pacing, dan tetap
 *      terlihat di panel — sama seperti pesan lain.
 *   2. **Chat pribadi saja.** Grup sengaja dilewati: membalas setiap pesan grup
 *      adalah cara tercepat membuat nomor dilaporkan.
 *   3. **Human takeover.** Begitu operator membalas manual, bot berhenti untuk
 *      kontak itu selama 24 jam. Tanpa ini bot akan menabrak percakapan yang
 *      sedang dipegang manusia — kesalahan yang mahal dan sulit dijelaskan.
 *   4. **Opt-out dihormati lebih dulu dari apa pun.** Kontak yang menulis
 *      STOP/BERHENTI tidak dibalas dan tidak boleh dikirimi blast lagi.
 */
import {
  listApplicableFlows,
  getChatbotSession,
  saveChatbotSession,
  pauseBotForContact,
  addOptout,
  isOptedOut,
  markInboundBotHandled,
  getSessionOwnerId,
  type ChatbotFlow,
  type ChatbotStep,
  type BalasanBot,
} from './db.js';
import type { InboundMessage } from './db/inbox.js';
import { cocokTeks, regexValid } from './matcher.js';

/** Lama bot diam setelah operator membalas manual. */
export const HUMAN_TAKEOVER_MS = 24 * 60 * 60 * 1000;

/**
 * Posisi alur yang lebih tua dari ini dianggap selesai.
 *
 * Tanpa batas, kontak yang berhenti di tengah menu lalu kembali berhari-hari
 * kemudian dengan pertanyaan baru hanya akan menerima pertanyaan menu lama
 * yang diulang — pesannya tidak pernah dicocokkan dengan aturan lain.
 */
export const ALUR_KEDALUWARSA_MS = 2 * 60 * 60 * 1000;

/**
 * Berapa kali pertanyaan langkah diulang untuk jawaban yang tidak dikenali.
 * Setelah itu alur dilepas dan pesan berikutnya diperlakukan sebagai pesan baru.
 */
export const MAKS_ULANG_LANGKAH = 2;

/**
 * Kata kunci berhenti.
 *
 * Daftar pendek dan eksplisit. Mencocokkan "stop" sebagai substring akan
 * menangkap "stop kontak" dan mematikan bot untuk pertanyaan yang sah.
 */
// "batal" sengaja TIDAK termasuk: di percakapan bahasa Indonesia kata itu
// hampir selalu berarti membatalkan pesanan/permintaan, bukan berhenti
// berlangganan. Memasukkannya membuat pelanggan yang menjawab "batal" pada menu
// pesanan diam-diam tercatat opt-out permanen dan tidak pernah dibalas lagi.
const KATA_OPT_OUT = new Set([
  'stop', 'berhenti', 'unsub', 'unsubscribe', 'jangan kirim',
  'jangan hubungi', 'hapus nomor', 'remove me',
]);

/**
 * Periksa apakah teks adalah permintaan berhenti.
 *
 * Dicocokkan pada teks yang sudah dinormalisasi: huruf kecil, tanda baca
 * dibuang, spasi dirapikan. "STOP!" dan "  stop  " harus sama-sama dikenali.
 */
export function adalahOptOut(teks: string | null | undefined): boolean {
  if (!teks) return false;
  const normal = teks.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!normal) return false;
  return KATA_OPT_OUT.has(normal);
}

/**
 * Cocokkan teks dengan aturan.
 *
 * Logika pencocokannya ada di `matcher.ts` — dipakai bersama filter webhook
 * supaya kedua fitur tidak pernah punya arti "cocok" yang berbeda. Fungsi ini
 * hanya meneruskan, tetap diekspor karena sudah dipakai uji dan pemanggil lama.
 */
export function cocok(flow: ChatbotFlow, teks: string): boolean {
  return cocokTeks(flow.matchType, flow.matchValue, teks);
}

/** `true` bila pola regex aturan ini bisa dikompilasi. */
export function regexFlowValid(flow: Pick<ChatbotFlow, 'matchType' | 'matchValue'>): boolean {
  return flow.matchType !== 'regex' || regexValid(flow.matchValue);
}

/**
 * Isi balasan aturan dalam bentuk lengkap.
 *
 * Urutan: `replyMessage` (template/teks/media/lokasi) > `replyMediaUrl` lama
 * (media dengan `replyText` sebagai caption) > `replyText`. Kolom
 * `replyMediaUrl` sudah ada sejak awal tetapi sebelumnya tidak pernah ikut
 * terkirim — aturan yang mengisinya hanya mengirim teks.
 */
export function balasanAturan(flow: Pick<ChatbotFlow, 'replyMessage' | 'replyText' | 'replyMediaUrl'>): BalasanBot | null {
  if (flow.replyMessage) return flow.replyMessage;
  if (flow.replyMediaUrl) {
    return { type: 'media', mediaUrl: flow.replyMediaUrl, mediaType: 'image', text: flow.replyText ?? null };
  }
  if (flow.replyText && flow.replyText.trim()) return { type: 'text', text: flow.replyText };
  return null;
}

/**
 * Isi variabel dan spintax pada teks balasan, untuk satu pengirim.
 *
 * Template dashboard memakai `{{nama}}` dan `{Halo|Hai}` yang pada broadcast
 * di-render di browser per penerima. Bot tidak lewat browser, jadi tanpa
 * langkah ini pelanggan menerima teks `{{nama}}` mentah. Variabel yang dikenal
 * bot hanya yang ada di pesan masuk: `nama`/`name` (nama profil WhatsApp) dan
 * `phone`/`nomor`. Variabel lain (field kontak kustom di dashboard) tidak
 * tersedia di sini dan dihapus bersama spasi di depannya — "Halo {{nama}},"
 * tanpa nama menjadi "Halo," bukan "Halo ,".
 */
export function isiVariabel(
  teks: string,
  pengirim: { pushName?: string | null; fromPhone?: string | null },
  acak: () => number = Math.random,
): string {
  const nama = pengirim.pushName?.trim() || '';
  const nilai: Record<string, string> = {
    nama, name: nama,
    phone: pengirim.fromPhone || '', nomor: pengirim.fromPhone || '',
  };
  let out = teks.replace(/([ \t]*)\{\{\s*([\w.]+)\s*\}\}/g, (_m, spasi: string, kunci: string) => {
    const v = nilai[kunci.toLowerCase()] ?? '';
    return v ? spasi + v : '';
  });
  // Spintax, sama dengan `pickSpintax` di dashboard: opsi terdalam dulu.
  const pola = /\{([^{}]*\|[^{}]*)\}/;
  for (let i = 0; i < 50 && pola.test(out); i++) {
    out = out.replace(pola, (_m, opsi: string) => {
      const bagian = opsi.split('|');
      return bagian[Math.floor(acak() * bagian.length)] ?? bagian[0];
    });
  }
  return out;
}

/** Balasan dengan variabel & spintax sudah diisi untuk pengirim ini. */
export function balasanUntuk(b: BalasanBot, pengirim: { pushName?: string | null; fromPhone?: string | null }): BalasanBot {
  if ((b.type === 'text' || b.type === 'media') && b.text) {
    return { ...b, text: isiVariabel(b.text, pengirim) };
  }
  return b;
}

/** Ringkasan satu baris untuk log, panel, dan hasil uji. */
export function ringkasBalasan(b: BalasanBot): string {
  if (b.type === 'location') {
    const l = b.location;
    return `[lokasi] ${l?.name || ''}${l?.address ? ` · ${l.address}` : ''}`.trim();
  }
  if (b.type === 'media') {
    return `[${b.mediaType || 'media'}${b.fileName ? ` ${b.fileName}` : ''}]${b.text ? ` ${b.text}` : ''}`;
  }
  return b.text ?? '';
}

export interface RencanaBalasan {
  flowId: string;
  /** Ringkasan teks balasan (teks, caption, atau keterangan lokasi). */
  reply: string;
  /** Isi balasan lengkap yang akan dikirim. */
  pesan: BalasanBot;
  /** `true` bila balasan ini melanjutkan alur yang sedang berjalan. */
  lanjutan: boolean;
  /** `true` bila jawaban tidak dikenali dan pertanyaan langkah diulang. */
  ulang: boolean;
  /** Langkah berikutnya, atau `null` bila percakapan selesai. */
  nextStep: string | null;
  /** `true` bila state percakapan harus dibersihkan setelah balasan ini. */
  selesai: boolean;
}

/**
 * Tentukan balasan untuk satu pesan masuk. Fungsi murni — tidak mengirim apa pun.
 *
 * Dipisah dari pengiriman supaya keputusannya bisa diuji tanpa WhatsApp, dan
 * supaya pemanggil bisa memilih menunda pengiriman tanpa mengubah logika.
 */
export function rencanakanBalasan(
  pesan: InboundMessage,
  state: { currentFlowId: string | null; currentStep: string | null } | null,
  flows: ChatbotFlow[],
): RencanaBalasan | null {
  const teks = pesan.text ?? pesan.mediaCaption ?? '';

  // 1. Lanjutkan alur yang sedang berjalan lebih dulu.
  //
  // Ini mendahului pencocokan aturan baru: kalau bot sedang menanyakan "1. Produk
  // 2. Harga", jawaban "1" harus dibaca sebagai langkah alur, bukan sebagai
  // pencocokan aturan yang kebetulan juga mengandung "1".
  if (state?.currentFlowId && state.currentStep) {
    // Alur yang sedang berjalan dicari di daftar aturan yang BERLAKU, bukan
    // langsung ke database. Kalau aturannya sudah dinonaktifkan atau dihapus
    // di tengah percakapan, percakapan harus berhenti — bukan melanjutkan
    // memakai aturan yang sudah tidak dipakai.
    const flow = flows.find((f) => f.id === state.currentFlowId);
    if (flow && flow.steps) {
      const langkah = cariLangkah(flow.steps, state.currentStep);
      if (langkah) {
        const kunci = pilihCabang(langkah, teks);
        if (kunci !== null) {
          const berikut = langkah.next?.[kunci];
          const langkahBerikut = berikut ? cariLangkah(flow.steps, berikut) : undefined;
          if (langkahBerikut) {
            return {
              flowId: flow.id,
              reply: langkahBerikut.reply,
              pesan: { type: 'text', text: langkahBerikut.reply },
              lanjutan: true,
              ulang: false,
              nextStep: langkahBerikut.id,
              selesai: Boolean(langkahBerikut.end) || !langkahBerikut.next,
            };
          }
        }
        // Jawaban tidak dikenali: ulangi pertanyaan langkah ini, jangan
        // memulai aturan lain. Operator biasanya ingin pengguna memilih ulang.
        // Batas pengulangannya dijaga `prosesChatbot` (MAKS_ULANG_LANGKAH).
        return {
          flowId: flow.id,
          reply: langkah.reply,
          pesan: { type: 'text', text: langkah.reply },
          lanjutan: true,
          ulang: true,
          nextStep: langkah.id,
          selesai: false,
        };
      }
    }
  }

  // 2. Cocokkan aturan, urut prioritas. Flow khusus sesi sudah didahulukan
  // oleh `listApplicableFlows`.
  if (!teks) return null;
  for (const flow of flows) {
    if (!cocok(flow, teks)) continue;

    // Aturan dengan `steps` memulai alur di langkah pertama.
    if (flow.steps && flow.steps.length > 0) {
      const pertama = flow.steps[0];
      return {
        flowId: flow.id,
        reply: pertama.reply,
        pesan: { type: 'text', text: pertama.reply },
        lanjutan: false,
        ulang: false,
        nextStep: pertama.id,
        selesai: Boolean(pertama.end) || !pertama.next,
      };
    }
    const balasan = balasanAturan(flow);
    if (balasan) {
      return { flowId: flow.id, reply: ringkasBalasan(balasan), pesan: balasan, lanjutan: false, ulang: false, nextStep: null, selesai: true };
    }
  }

  return null;
}

function cariLangkah(steps: ChatbotStep[], id: string): ChatbotStep | undefined {
  return steps.find((s) => s.id === id);
}

/**
 * Pilih cabang dari jawaban pengguna.
 *
 * Dicocokkan persis dulu, lalu sebagai awalan: "1. Produk" dan "1" sama-sama
 * menuju cabang "1". Awalan dipakai karena orang sering menjawab dengan
 * menyalin seluruh baris menu.
 */
function pilihCabang(langkah: ChatbotStep, teks: string): string | null {
  if (!langkah.next) return null;
  const t = teks.trim().toLowerCase();
  if (!t) return null;

  const kunci = Object.keys(langkah.next);
  const persis = kunci.find((k) => k.toLowerCase() === t);
  if (persis) return persis;

  const awalan = kunci.find((k) => t.startsWith(k.toLowerCase()));
  return awalan ?? null;
}

/**
 * Kirim balasan bot.
 *
 * `enqueue` disuntikkan pemanggil, bukan diimpor langsung: modul ini tidak
 * perlu tahu soal `SessionManager`, dan pengujian bisa memeriksa apa yang akan
 * dikirim tanpa menyentuh antrean sungguhan.
 */
export type PengirimBalasanBot = (input: {
  sessionId: string;
  to: string;
  balasan: BalasanBot;
  priority: 'high';
}) => Promise<unknown>;

export async function kirimBalasan(params: {
  sessionId: string;
  to: string;
  balasan: BalasanBot;
  enqueue: PengirimBalasanBot;
}): Promise<void> {
  await params.enqueue({
    sessionId: params.sessionId,
    to: params.to,
    balasan: params.balasan,
    priority: 'high',
  });
}

/**
 * Catatan bot per kontak, disimpan di kolom `context`.
 *
 * `balas` = kapan tiap aturan terakhir membalas kontak ini (epoch ms), dasar
 * cooldown per aturan. `ulang` = berapa kali berturut-turut pertanyaan
 * langkah diulang karena jawabannya tidak dikenali.
 */
interface KonteksBot {
  balas?: Record<string, number>;
  ulang?: number;
  [k: string]: unknown;
}

function waktuSqlite(s: string | null | undefined): number {
  if (!s) return NaN;
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
}

/**
 * Penanda "sudah dibaca" untuk pesan yang akan dibalas bot. Disuntikkan dari
 * luar seperti `enqueue`, supaya modul ini tidak bergantung pada engine.
 */
let penandaBaca: ((pesan: InboundMessage) => Promise<void>) | null = null;
export function setPenandaBaca(fn: ((pesan: InboundMessage) => Promise<void>) | null): void {
  penandaBaca = fn;
}

export interface HasilChatbot {
  /** `true` bila bot menangani pesan ini (membalas atau menandai opt-out). */
  ditangani: boolean;
  alasan?: string;
  balasan?: string;
}

/**
 * Proses satu pesan masuk melalui chatbot.
 *
 * Dipanggil dari `inbound-pipeline.ts` setelah pesan tersimpan. Tidak pernah
 * melempar: kegagalan chatbot tidak boleh membuat pesan hilang dari inbox.
 */
export async function prosesChatbot(
  pesan: InboundMessage,
  enqueue: PengirimBalasanBot,
  sekarang: number = Date.now(),
): Promise<HasilChatbot> {
  try {
    // Grup dilewati. Membalas grup otomatis adalah cara tercepat dilaporkan.
    if (pesan.chatType !== 'private') return { ditangani: false, alasan: 'bukan chat pribadi' };
    if (!pesan.fromPhone) return { ditangani: false, alasan: 'nomor pengirim tidak dikenali' };

    // Opt-out diperiksa lebih dulu dari segala hal, termasuk takeover:
    // permintaan berhenti harus selalu dihormati.
    if (adalahOptOut(pesan.text)) {
      addOptout(pesan.sessionId, pesan.fromPhone, 'permintaan pengguna');
      markInboundBotHandled(pesan.id);
      return { ditangani: true, alasan: 'opt-out dicatat' };
    }

    if (isOptedOut(pesan.sessionId, pesan.fromPhone)) {
      return { ditangani: false, alasan: 'kontak sudah opt-out' };
    }

    const state = getChatbotSession(pesan.sessionId, pesan.fromPhone);
    if (state?.botPausedUntil && state.botPausedUntil > sekarang) {
      return { ditangani: false, alasan: 'bot dijeda (ambil alih operator)' };
    }

    const userId = pesan.userId || getSessionOwnerId(pesan.sessionId);
    const flows = listApplicableFlows(userId, pesan.sessionId);
    if (flows.length === 0) return { ditangani: false, alasan: 'belum ada aturan aktif' };

    const konteks: KonteksBot = { ...((state?.context as KonteksBot | null) ?? {}) };

    // Posisi alur yang sudah basi tidak dilanjutkan (lihat ALUR_KEDALUWARSA_MS).
    const terakhirAktif = waktuSqlite(state?.lastActivityAt);
    const alurBasi = Boolean(state?.currentFlowId) &&
      Number.isFinite(terakhirAktif) && sekarang - terakhirAktif > ALUR_KEDALUWARSA_MS;
    const stateBerlaku = state && !alurBasi ? state : null;

    let rencana = rencanakanBalasan(pesan, stateBerlaku, flows);

    // Jawaban tak dikenali yang terus berulang: lepas alurnya, lalu nilai pesan
    // ini sebagai pesan baru. Tanpa batas ini kontak terkunci di satu
    // pertanyaan yang diulang setiap kali ia menulis apa pun.
    if (rencana?.ulang && (konteks.ulang ?? 0) >= MAKS_ULANG_LANGKAH) {
      konteks.ulang = 0;
      rencana = rencanakanBalasan(pesan, null, flows);
      if (!rencana) {
        saveChatbotSession({
          sessionId: pesan.sessionId,
          contactPhone: pesan.fromPhone,
          currentFlowId: null,
          currentStep: null,
          context: konteks,
          botPausedUntil: null,
        });
        return { ditangani: false, alasan: 'alur dilepas: jawaban tidak dikenali berulang' };
      }
    }
    if (!rencana) return { ditangani: false, alasan: 'tidak ada aturan yang cocok' };

    // Cooldown per aturan, hanya saat aturan DIMULAI. Jawaban di tengah alur
    // (mis. "1" pada menu) tidak boleh tertahan cooldown — dulu cooldown
    // dihitung dari aktivitas terakhir kontak, sehingga jawaban menu yang cepat
    // justru diabaikan. Acuannya kini waktu balasan terakhir aturan yang sama.
    const flow = flows.find((f) => f.id === rencana.flowId);
    if (flow && !rencana.lanjutan && flow.cooldownSeconds > 0) {
      const terakhir = konteks.balas?.[flow.id];
      if (typeof terakhir === 'number' && sekarang - terakhir < flow.cooldownSeconds * 1000) {
        return { ditangani: false, alasan: 'masih dalam cooldown aturan' };
      }
    }

    if (penandaBaca) {
      try {
        await penandaBaca(pesan);
      } catch {}
    }

    await kirimBalasan({
      sessionId: pesan.sessionId,
      to: pesan.fromPhone,
      balasan: balasanUntuk(rencana.pesan, pesan),
      enqueue,
    });

    // Cooldown maksimum 24 jam (skema), jadi catatan yang lebih tua dibuang
    // supaya kolom context tidak tumbuh terus untuk kontak lama.
    const balas = Object.fromEntries(
      Object.entries(konteks.balas ?? {}).filter(([, t]) => typeof t === 'number' && sekarang - t < 86_400_000),
    );
    konteks.balas = { ...balas, [rencana.flowId]: sekarang };
    konteks.ulang = rencana.ulang ? (konteks.ulang ?? 0) + 1 : 0;
    saveChatbotSession({
      sessionId: pesan.sessionId,
      contactPhone: pesan.fromPhone,
      currentFlowId: rencana.selesai ? null : rencana.flowId,
      currentStep: rencana.selesai ? null : rencana.nextStep,
      context: konteks,
      botPausedUntil: null,
    });

    markInboundBotHandled(pesan.id);
    return { ditangani: true, balasan: rencana.reply };
  } catch (err: any) {
    console.error('[chatbot] Gagal memproses pesan masuk:', err?.message || err);
    return { ditangani: false, alasan: 'galat internal' };
  }
}

/**
 * Tandai bot dijeda karena operator membalas manual.
 *
 * Dipanggil dari jalur pengiriman manual. Tanpa ini, bot dan operator akan
 * membalas hal yang sama secara bergantian.
 */
export function tandaiTakeoverOperator(sessionId: string, to: string): void {
  try {
    const nomor = to.replace(/\D/g, '');
    if (!nomor) return;
    pauseBotForContact(sessionId, nomor, Date.now() + HUMAN_TAKEOVER_MS);
  } catch (err) {
    console.warn('[chatbot] Gagal menandai takeover:', err);
  }
}
