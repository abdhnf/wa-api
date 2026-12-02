import type { AntiBanConfig } from './01-tipe.js';
import type { ReplyRatioConfig } from './10-reply-ratio.js';
import type { ContactGraphConfig } from './11-contact-graph.js';
import type { KontakBaruConfig } from './12-kontak-baru.js';

export const DEFAULT_ANTIBAN_CONFIG: AntiBanConfig = {
  // Nilai di bawah dikalibrasi ulang (docs/rancangan-penguatan-antiban.md §4).
  // Jeda lama 1,5-5 detik memberi >700 pesan/jam secara teori; referensi
  // komunitas (WAHA) menyarankan 30-60 detik untuk klien tidak resmi.
  minDelayMs: 10_000,
  maxDelayMs: 30_000,
  maxPerMinute: 4,
  maxPerHour: 120,
  maxPerDay: 600,
  newChatDelayMs: 3000,
  maxIdenticalMessages: 2,
  // Burst = beberapa pesan pertama dikirim dengan setengah jeda: pola ledakan
  // yang justru disebut whitepaper WhatsApp sebagai sinyal otomasi.
  burstAllowance: 0,
  distraction: true,
  // Contact graph default: NONAKTIF dan tidak lagi dipakai di jalur kirim.
  // Perannya digantikan anggaran kontak baru (antiban/12-kontak-baru.ts).
  contactGraph: { enabled: false },
  warmupDays: 14,
  day1Limit: 20,
  growthFactor: 1.3,
  inactivityThresholdHours: 72,
  resumeBufferMs: 10_000,
  typingWPM: 45,
  typingWPMStdDev: 15,
  jamKirim: { mulai: 7, selesai: 21 },
};

export interface AntiBanPreset {
  id: 'strict' | 'balanced' | 'broadcast' | 'custom';
  name: string;
  description: string;
  rateLimiter: Partial<AntiBanConfig>;
  replyRatio: Partial<ReplyRatioConfig>;
  /** Konfigurasi contact graph per preset. Wajib dideklarasikan eksplisit. */
  contactGraph?: Partial<ContactGraphConfig>;
  /** Anggaran kontak baru (penerima yang belum pernah mengirim pesan ke kita). */
  kontakBaru: Partial<KontakBaruConfig>;
  /**
   * @deprecated Tidak dipakai preset bawaan lagi. Bila diisi, menjadi batas
   * dasar kontak baru (pengganti `kontakBaru.maxPerHari/maxPerJam`); batch
   * bertanda tetap diatur setelan sesi "kontak ditandai".
   */
  kontakBaruTanpaOptIn?: { maxPerHari: number; maxPerJam: number };
}

export const ANTIBAN_PRESETS: Record<string, AntiBanPreset> = {
  strict: {
    id: 'strict',
    name: 'Strict / High Security',
    description: 'Nomor baru atau nomor penting. Jeda 20-60 detik, 200 pesan & 20 kontak baru per hari, kirim 08.00-20.00.',
    rateLimiter: {
      minDelayMs: 20_000,
      maxDelayMs: 60_000,
      maxPerMinute: 2,
      maxPerHour: 40,
      maxPerDay: 200,
      maxIdenticalMessages: 2,
      burstAllowance: 0,
      distraction: false,
      jamKirim: { mulai: 8, selesai: 20 },
    },
    replyRatio: {
      enabled: true,
      minRatio: 0.1,
      minMessagesBeforeEnforce: 5,
      cooldownHoursOnViolation: 24,
    },
    contactGraph: { enabled: false },
    kontakBaru: { enabled: true, maxPerHari: 20, maxPerJam: 5, minRasioBalasan: 0.2, rasioMenahan: true, ambangBlokir: 3 },
  },
  balanced: {
    id: 'balanced',
    name: 'Balanced / Standard',
    description: 'CRM interaktif. Jeda 10-30 detik, 600 pesan & 80 kontak baru per hari, kirim 07.00-21.00.',
    rateLimiter: {
      minDelayMs: 10_000,
      maxDelayMs: 30_000,
      maxPerMinute: 4,
      maxPerHour: 120,
      maxPerDay: 600,
      maxIdenticalMessages: 2,
      burstAllowance: 0,
      distraction: true,
      jamKirim: { mulai: 7, selesai: 21 },
    },
    replyRatio: {
      enabled: true,
      minRatio: 0.1,
      minMessagesBeforeEnforce: 5,
      cooldownHoursOnViolation: 24,
    },
    contactGraph: { enabled: false },
    kontakBaru: { enabled: true, maxPerHari: 80, maxPerJam: 15, minRasioBalasan: 0.1, rasioMenahan: true, ambangBlokir: 5 },
  },
  broadcast: {
    id: 'broadcast',
    name: 'Broadcast / Notification',
    description: 'Pengumuman satu arah. Jeda 15-45 detik, 800 pesan & 80 kontak baru per hari (dilonggarkan untuk batch bertanda "penerima sudah mengenal"), kirim 07.00-21.00.',
    rateLimiter: {
      minDelayMs: 15_000,
      maxDelayMs: 45_000,
      maxPerMinute: 3,
      maxPerHour: 120,
      maxPerDay: 800,
      maxIdenticalMessages: 2,
      burstAllowance: 0,
      distraction: false,
      jamKirim: { mulai: 7, selesai: 21 },
    },
    replyRatio: {
      enabled: false,
      minRatio: 0.0,
      minMessagesBeforeEnforce: 999999,
      cooldownHoursOnViolation: 0,
    },
    contactGraph: { enabled: false },
    // Pengumuman satu arah wajar jarang dibalas: rasio rendah hanya diperingatkan.
    // Batas dasar 80/15. Batch bertanda "penerima sudah mengenal" diatur oleh
    // setelan sesi (×3 atau batas umum), menggantikan kontakBaruTanpaOptIn lama
    // (200/30 untuk opt-in, 80/15 tanpa) yang hanya berlaku di preset ini.
    kontakBaru: { enabled: true, maxPerHari: 80, maxPerJam: 15, minRasioBalasan: 0.05, rasioMenahan: false, ambangBlokir: 5 },
  },
};
