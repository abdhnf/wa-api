/**
 * Skema validasi zod untuk seluruh endpoint.
 * Dipisah dari rutenya supaya berkas rute hanya berisi alur, bukan bentuk data.
 */
import { z } from 'zod';

// ============ Schemas ============
export const sendTextSchema = z.object({
  sessionId: z.string().min(1),
  to: z.string().regex(/^\d+$/, 'Nomor harus numerik (format 628xxx)'),
  text: z.string().min(1),
  priority: z.enum(['high', 'normal']).optional(),
  batchId: z.string().optional(),
});

export const sendMediaSchema = z.object({
  sessionId: z.string().min(1),
  to: z.string().regex(/^\d+$/),
  mediaType: z.enum(['image', 'document', 'audio', 'video']),
  mediaUrl: z.string().url().optional(),
  mediaBase64: z.string().optional(),
  mediaMimeType: z.string().optional(),
  fileName: z.string().optional(),
  caption: z.string().optional(),
  priority: z.enum(['high', 'normal']).optional(),
  batchId: z.string().optional(),
}).refine((d) => d.mediaUrl || d.mediaBase64, { message: 'Butuh mediaUrl atau mediaBase64' });

export const sendLocationSchema = z.object({
  sessionId: z.string().min(1),
  to: z.string().regex(/^\d+$/),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  name: z.string().optional(),
  address: z.string().optional(),
  priority: z.enum(['high', 'normal']).optional(),
  batchId: z.string().optional(),
});

// Nomor tujuan format internasional tanpa simbol (628xxx)
export const phoneDigits = z.string().regex(/^\d+$/, 'Nomor harus numerik (format 628xxx)');

// Satu item pesan pada pengiriman bulk. `mode` menentukan bentuk payload yang wajib.
// Catatan: zod v3 tidak mengizinkan `.refine()` di dalam discriminatedUnion, sehingga
// validasi "butuh mediaUrl atau mediaBase64" dilakukan di superRefine pada array-nya.
export const bulkItemSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('text'),
    to: phoneDigits,
    text: z.string().min(1),
  }),
  z.object({
    mode: z.literal('media'),
    to: phoneDigits,
    mediaType: z.enum(['image', 'document', 'audio', 'video']),
    mediaUrl: z.string().url().optional(),
    mediaBase64: z.string().optional(),
    mediaMimeType: z.string().optional(),
    fileName: z.string().optional(),
    caption: z.string().optional(),
  }),
  z.object({
    mode: z.literal('location'),
    to: phoneDigits,
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    name: z.string().optional(),
    address: z.string().optional(),
  }),
]);

export const bulkItemsSchema = z.array(bulkItemSchema).min(1).max(500).superRefine((items, ctx) => {
  items.forEach((item, i) => {
    if (item.mode === 'media' && !item.mediaUrl && !item.mediaBase64) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i], message: 'Butuh mediaUrl atau mediaBase64' });
    }
  });
});

/**
 * Bulk v2 menerima `messages[]` berisi payload lengkap per penerima, sehingga
 * personalisasi (variabel kustom, spintax) dan pesan media/lokasi tetap utuh.
 * `batchId` boleh dipasok klien agar dashboard bisa mengendalikan kampanye
 * (pause / resume / clear) memakai ID yang stabil.
 *
 * Bentuk v1 (`recipients[]` + `text`) tetap diterima untuk kompatibilitas panel.
 */
export const sendBulkSchema = z.object({
  sessionId: z.string().min(1),
  batchId: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/, 'batchId hanya boleh huruf, angka, tanda hubung, dan garis bawah (3-64 karakter)').optional(),
  priority: z.enum(['high', 'normal']).optional(),
  // Daftar penerima sudah memberi izin. Tanpa ini preset broadcast memakai
  // anggaran kontak baru yang lebih kecil (lihat antiban/02-preset.ts).
  optIn: z.boolean().optional(),
  // Mode uji: validasi kontrak + kuota TANPA memasukkan pesan ke antrean.
  // Dipakai oleh uji otomatis supaya tidak ada pesan nyata yang terkirim
  // ke WhatsApp (enqueue = kirim; tidak ada undo setelah worker mengambilnya).
  dryRun: z.boolean().optional(),

  // v2
  messages: bulkItemsSchema.optional(),
  // v1 legacy
  recipients: z.array(phoneDigits).min(1).max(500).optional(),
  text: z.string().min(1).optional(),
}).refine((d) => Boolean(d.messages) || Boolean(d.recipients && d.text), {
  message: 'Butuh messages[] (v2) atau recipients[] + text (v1)',
});

/**
 * PATCH /sessions/:id/antiban/settings. Semua field opsional; minimal satu.
 * `config` (penyetelan angka mentah) hanya untuk admin dan selalu berarti
 * preset `custom`. `jamKirim` dan `kontakDitandai` boleh untuk pemilik sesi.
 */
export const antiBanSettingsSchema = z.object({
  preset: z.enum(['strict', 'balanced', 'broadcast', 'custom']).optional(),
  config: z.record(z.unknown()).optional(),
  jamKirim: z.object({
    bypass: z.boolean().optional(),
    // null = kembali ikut jendela preset.
    jendela: z.object({
      mulai: z.number().int().min(0).max(23),
      selesai: z.number().int().min(0).max(24),
    }).nullable().optional(),
    pesanSatuanIkut: z.boolean().optional(),
    batasPesanSatuanPerJam: z.number().int().min(0).max(1000).optional(),
  }).strict().optional(),
  // Perlakuan batch bertanda "penerima sudah mengenal nomor ini" (optIn).
  kontakDitandai: z.enum(['longgar', 'batasUmum']).optional(),
}).strict().refine((d) => d.preset !== undefined || d.config !== undefined || d.jamKirim !== undefined || d.kontakDitandai !== undefined, {
  message: 'Isi minimal salah satu: preset, config, jamKirim, atau kontakDitandai',
});

/**
 * PUT /sessions/:id/antiban/kontak-baru-bypass. Bypass darurat kuota kontak
 * baru, selalu berbatas waktu (1-24 jam). `batchId` membatasinya ke satu
 * kampanye; kosong = semua pesan antrean normal sesi.
 */
export const bypassKontakBaruSchema = z.object({
  enabled: z.boolean(),
  jam: z.coerce.number().int().min(1).max(24).optional(),
  batchId: z.string().min(1).max(128).optional().nullable(),
  alasan: z.string().max(200).optional().nullable(),
}).strict().refine((d) => !d.enabled || d.jam !== undefined, {
  message: 'jam (1-24) wajib diisi saat menyalakan bypass',
});

/**
 * POST /sessions/:id/queue/move: pindahkan antrean blast ke sesi lain.
 * `targetSessionId: 'auto'` = disebar lewat aturan Auto-Rotate.
 */
export const pindahAntreanSchema = z.object({
  targetSessionId: z.string().min(1).max(128),
  batchId: z.string().min(1).max(128).optional().nullable(),
}).strict();

/** POST /sessions/:id/kontak-dikenal: cek status dikenal sejumlah nomor. */
export const kontakDikenalSchema = z.object({
  nomor: z.array(z.string().min(3).max(32)).min(1).max(1000),
}).strict();

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  turnstileToken: z.string().optional(),
});

export const registerSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(6),
  // Nomor WhatsApp opsional, sama seperti di panel admin. Diterima dalam bentuk
  // apa pun yang lazim ditulis (08xx, +62xxx, 62xxx) lalu dinormalisasi.
  phone: z.string().optional(),
});

export const webhookSchema = z.object({
  url: z.string().url(),
  events: z.array(z.string()).min(1),
  // Minimal 16 karakter. Secret yang terlalu pendek bisa ditebak dengan
  // brute-force, dan karena HMAC-nya atas isi yang diketahui penyerang, tebakan
  // yang benar langsung menghasilkan tanda tangan yang sah.
  secret: z.string().min(16).max(255).optional(),
  // Cakupan: sesi mana yang dikirim. Kosong/null = semua sesi.
  sessionId: z.string().optional().nullable(),
  // Jenis chat yang dikirim. Kosong = server memakai `['private']` (perilaku
  // yang paling jarang mengejutkan: penerima inbox hampir selalu hanya
  // menangani chat pribadi).
  chatTypes: z.array(z.enum(['private', 'group', 'broadcast'])).optional().nullable(),
  // Filter isi pesan. Kosong/null = semua pesan diteruskan.
  //
  // Arti `matchType` sengaja sama dengan aturan chatbot, bukan istilah baru:
  // operator yang sudah punya aturan terbukti bisa memindahkannya ke sini tanpa
  // menerjemahkan apa pun.
  matchType: z.enum(['exact', 'contains', 'keyword', 'regex']).optional().nullable(),
  matchValue: z.string().min(1).max(500).optional().nullable(),
}).refine(
  (d) => {
    // Setengah filter lebih berbahaya daripada tidak ada filter: `matchType`
    // tanpa nilai akan diam-diam meneruskan semua pesan, dan operator akan
    // mengira integrasinya sudah tersaring.
    const adaTipe = d.matchType !== undefined && d.matchType !== null;
    const adaNilai = d.matchValue !== undefined && d.matchValue !== null;
    return adaTipe === adaNilai;
  },
  { message: 'matchType dan matchValue harus diisi bersama, atau dikosongkan keduanya' },
);

// ---------- Chatbot ----------

const chatbotStepSchema = z.object({
  id: z.string().min(1),
  reply: z.string().min(1),
  next: z.record(z.string()).optional(),
  end: z.boolean().optional(),
});

/**
 * Isi balasan bot: teks, media, atau lokasi — tiga jenis template dashboard.
 * Field yang tidak relevan untuk jenisnya dibuang di rute (`rapikanBalasan`).
 */
export const balasanBotSchema = z.object({
  type: z.enum(['text', 'media', 'location']),
  text: z.string().max(4000).optional().nullable(),
  mediaUrl: z.string().max(2048).url().refine((u) => /^https?:\/\//i.test(u), 'mediaUrl harus http(s)').optional().nullable(),
  mediaType: z.enum(['image', 'video', 'audio', 'document']).optional().nullable(),
  fileName: z.string().max(255).optional().nullable(),
  location: z.object({
    latitude: z.coerce.number().min(-90).max(90),
    longitude: z.coerce.number().min(-180).max(180),
    name: z.string().max(200).optional().nullable(),
    address: z.string().max(500).optional().nullable(),
  }).optional().nullable(),
}).superRefine((b, ctx) => {
  if (b.type === 'text' && !b.text?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'Balasan teks wajib punya isi' });
  }
  if (b.type === 'media' && !b.mediaUrl) {
    ctx.addIssue({ code: 'custom', path: ['mediaUrl'], message: 'Balasan media wajib punya mediaUrl' });
  }
  if (b.type === 'media' && !b.mediaType) {
    ctx.addIssue({ code: 'custom', path: ['mediaType'], message: 'Balasan media wajib punya mediaType' });
  }
  if (b.type === 'location' && !b.location) {
    ctx.addIssue({ code: 'custom', path: ['location'], message: 'Balasan lokasi wajib punya koordinat' });
  }
});

const chatbotFlowDasar = z.object({
  name: z.string().min(1).max(120),
  // NULL/kosong = berlaku untuk semua sesi milik user.
  sessionId: z.string().optional().nullable(),
  enabled: z.boolean().optional(),
  priority: z.coerce.number().int().min(0).max(10000).optional(),
  matchType: z.enum(['exact', 'contains', 'regex', 'keyword']),
  matchValue: z.string().min(1).max(500),
  replyText: z.string().max(4000).optional().nullable(),
  replyMediaUrl: z.string().url().optional().nullable(),
  steps: z.array(chatbotStepSchema).optional().nullable(),
  cooldownSeconds: z.coerce.number().int().min(0).max(86400).optional(),
  // Balasan lengkap; bila ada, menggantikan replyText/replyMediaUrl.
  replyMessage: balasanBotSchema.optional().nullable(),
  // Template dashboard asal replyMessage. Dipakai untuk sinkronisasi.
  templateId: z.string().min(1).max(64).optional().nullable(),
  templateTitle: z.string().max(180).optional().nullable(),
});

export const chatbotFlowSchema = chatbotFlowDasar
  .refine(
    (d) => Boolean(d.replyText?.trim()) || Boolean(d.replyMessage) || Boolean(d.steps && d.steps.length > 0),
    { message: 'Butuh replyText, replyMessage, atau steps' },
  )
  .refine((d) => !d.templateId || Boolean(d.replyMessage), {
    message: 'templateId harus disertai replyMessage (isi template)',
  });

/**
 * PATCH aturan: semua field opsional, tapi tetap divalidasi.
 *
 * Sebelumnya PATCH meneruskan body mentah ke database: `enabled: "false"`
 * (string) tersimpan sebagai aktif, `priority: "abc"` menjadi NaN, dan
 * `cooldownSeconds` negatif lolos.
 */
export const chatbotFlowPatchSchema = chatbotFlowDasar.partial();

/** Sinkronisasi isi template dari dashboard ke aturan yang memakainya. */
export const chatbotTemplateSyncSchema = z.object({
  title: z.string().max(180).optional().nullable(),
  replyMessage: balasanBotSchema,
});

export const chatbotTestSchema = z.object({
  sessionId: z.string().min(1),
  text: z.string().min(1).max(4000),
  currentFlowId: z.string().optional().nullable(),
  currentStep: z.string().optional().nullable(),
});

export const createUserSchema = z.object({
  name: z.string().min(1),
  email: z.string().email(),
  password: z.string().min(6),
  role: z.enum(['admin', 'subscription', 'user']).default('user'),
  // quotaPerDay tetap number ketat; panel mengirim angka. Tapi terima juga
  // string numerik dari klien lain supaya tidak gagal validasi tanpa alasan.
  quotaPerDay: z.coerce.number().int().min(1).default(100),
  quotaPeriod: z.enum(['daily', 'weekly', 'monthly']).optional(),
  quotaLimit: z.coerce.number().int().min(1).optional(),
  assignedSessionId: z.string().optional(),
  // Nomor telepon opsional. Diterima dalam bentuk apa pun yang lazim ditulis
  // (08xx, +62xxx, 62xxx) lalu dinormalisasi ke bentuk kanonik 628xxx.
  phone: z.string().optional(),
});

// Skema reset password mandiri. Aturan panjang password disamakan dengan
// endpoint reset-password milik admin supaya tidak ada dua aturan berbeda.
export const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(16),
  password: z.string().min(6).max(200),
});

export function parseBody<T>(schema: z.ZodSchema<T>, body: unknown): { ok: true; data: T } | { ok: false; error: string } {
  const r = schema.safeParse(body);
  if (!r.success) {
    const msg = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ');
    return { ok: false, error: `Validasi gagal — ${msg}` };
  }
  return { ok: true, data: r.data };
}
