// Tipe shared untuk seluruh backend

export type SessionStatus = 'connected' | 'connecting' | 'disconnected';

export interface SessionMetrics {
  totalSent: number;
  totalDelivered: number;
  totalFailed: number;
  avgPacingDelaySec: number;
  uptimeHours: number;
  disconnectCountToday: number;
  hourlyStats: { hour: string; sent: number; failed: number }[];
}

export interface SessionInfo {
  id: string;
  name: string;
  phone: string;
  status: SessionStatus;
  riskScore: number;
  warmupDay: number;
  messagesSentToday: number;
  deliveryRate: number;
  numberProfile?: 'fresh' | 'mature';
  metrics: SessionMetrics;
  userId?: string;
  owner?: { id: string; name: string; email: string };
  queue?: {
    pendingCount: number;
    priorityPendingCount: number;
    isPaused: boolean;
    estimatedWaitSeconds: number;
  };
}

export type MessageMode = 'text' | 'media' | 'location';
export type MessageStatus = 'pending' | 'queued' | 'pacing' | 'sending' | 'sent' | 'delivered' | 'read' | 'failed' | 'invalid_number' | 'not_registered' | 'cancelled';

export interface OutboundMessage {
  id: string;
  sessionId: string;
  userId?: string;
  mode: MessageMode;
  to: string;
  batchId?: string;
  /**
   * Penerima batch ini sudah memberi izin (opt-in). Preset broadcast memberi
   * anggaran kontak baru penuh hanya untuk pesan opt-in.
   */
  optIn?: boolean;
  text?: string;
  mediaUrl?: string;
  mediaBase64?: string;
  mediaMimeType?: string;
  mediaType?: 'image' | 'document' | 'audio' | 'video';
  fileName?: string;
  caption?: string;
  latitude?: number;
  longitude?: number;
  name?: string;
  address?: string;
  status: MessageStatus;
  errorDetail?: string;
  jitterDelayMs: number;
  timestamp: string;
  waMessageId?: string;
  priority?: 'high' | 'normal';
  /**
   * Sesi yang diminta pemanggil saat pesan dibuat: `'auto'` (Auto-Rotate)
   * atau ID sesi tertentu. Menentukan apakah pesan boleh dipindah otomatis
   * ke sesi lain saat sesinya putus lama. Pesan lama tanpa field ini tidak
   * pernah dipindah otomatis.
   */
  sesiDiminta?: string;
  /** Riwayat pemindahan antar sesi karena sesi asal terputus. */
  riwayatPindah?: Array<{ dari: string; ke: string; waktu: number; sebab: 'auto' | 'manual' }>;
  /**
   * Waktu kejadian per status, epoch milidetik.
   *
   * Diisi saat status BENAR-BENAR berubah — bukan saat kampanye dibuat. Untuk
   * `sent`/`delivered`/`read`, nilainya berasal dari timestamp asli WhatsApp
   * (event `messages.update` / `message-receipt.update`), bukan jam server.
   *
   * Hanya ditulis sekali per status. Pesan yang dibuat sebelum fitur ini tidak
   * punya field ini — dan sengaja tidak diisi ulang, karena waktu aslinya tidak
   * pernah tersimpan sehingga nilai apa pun hanya akan jadi tebakan.
   */
  statusTimes?: Partial<Record<MessageStatus, number>>;
  /**
   * Awal jeda pacing yang SEDANG berjalan (epoch ms). Berbeda dengan
   * `statusTimes.pacing` yang hanya mencatat pacing pertama: pesan yang
   * ditahan lalu dipacing ulang mendapat nilai baru di sini. Dipakai panel
   * untuk hitung mundur: sisa = pacingSince + jitterDelayMs - sekarang.
   */
  pacingSince?: number;
}

export interface QueueSessionStatus {
  sessionId: string;
  isPaused: boolean;
  pauseReason?: string;
  /** true = jeda ikut menahan antrean prioritas (lihat PersistedPauseEntry.semua). */
  pauseAll?: boolean;
  /** Asal jeda: `manual` (operator) atau `guard` (anti-ban). null bila tidak dijeda. */
  pauseSource?: 'manual' | 'guard' | null;
  /** true = jeda hanya menahan pesan ber-batchId (jeda jam kirim); pesan satuan tetap jalan. */
  pauseBatchOnly?: boolean;
  pendingCount: number;
  priorityPendingCount: number;
  vipPendingCount?: number; // Deprecated alias untuk backward compatibility
  /** Sisa waktu (ms) sampai antrean dijeda otomatis dibuka kembali. null = tidak ada jadwal. */
  autoResumeInMs?: number | null;
  /**
   * Jumlah pesan per status untuk SELURUH riwayat sesi ini, bukan hanya
   * halaman yang sedang tampil di panel. Dipakai kartu statistik supaya
   * angkanya tidak berubah saat operator pindah halaman atau mengubah
   * jumlah baris per halaman.
   */
  byStatus?: Record<string, number>;
  /** Total seluruh pesan sesi ini, termasuk status yang tidak dikenal panel. */
  totalMessages?: number;
  /**
   * Catatan koneksi selama sesi tidak tersambung. null = tersambung, atau
   * putusnya belum tercatat. Sengaja terpisah dari jeda (`isPaused`): antrean
   * tidak dijeda, ia lanjut sendiri saat sesi tersambung lagi.
   */
  koneksi?: KoneksiAntrean | null;
  /** true = ada pesan menunggu dan sesi sedang tidak tersambung. */
  tertahanKoneksi?: boolean;
  /**
   * Pemindahan otomatis ke sesi lain (switch Auto-Rotate "pindahkan antrean
   * bila sesi putus lama", default mati). `pada` = perkiraan waktu pemindahan
   * (epoch ms), null bila switch mati atau sesi tersambung.
   */
  pindahOtomatis?: { aktif: boolean; pada: number | null };
  /** Pesan antrean blast (non-prioritas) yang bisa dipindah manual ke sesi lain. */
  bisaDipindah?: number;
}

/** Hasil pemindahan antrean dari satu sesi ke sesi lain. */
export interface HasilPindahAntrean {
  dari: string;
  sebab: 'auto' | 'manual';
  /** Jumlah pesan yang dipindah per sesi tujuan. */
  perTujuan: Record<string, number>;
  dipindah: number;
  /** Pesan blast yang tetap di sesi asal (tidak memenuhi syarat / tidak ada sesi sehat). */
  tetap: number;
  /** Pesan prioritas (balasan chatbot/operator) — tidak pernah dipindah. */
  tetapPrioritas: number;
  batchIds: string[];
  /** Penjelasan singkat bila ada pesan yang tidak dipindah. */
  catatan: string | null;
}

/** Status koneksi sesi dari sudut pandang antrean. */
export interface KoneksiAntrean {
  /** connecting = menyambung ulang otomatis; disconnected/logged_out = butuh tindakan operator. */
  status: 'connecting' | 'disconnected' | 'logged_out';
  /** Awal kejadian putus (epoch ms). */
  sejak: number;
  alasan: string | null;
  /** true = tidak akan pulih sendiri (logout, reconnect dihentikan): perlu Reconnect/scan ulang. */
  butuhTindakan: boolean;
}

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  role: 'admin' | 'subscription' | 'user';
  apiKey: string;
  quotaPerDay: number;
  usedToday: number;
  quotaPerWeek: number;
  usedThisWeek: number;
  quotaLimit?: number;
  usedInPeriod?: number;
  quotaPeriod?: 'daily' | 'weekly' | 'monthly';
  quotaResetAt?: string;
  assignedSessionId?: string;
  status: 'active' | 'suspended';
  googleId?: string;
  authProvider?: 'local' | 'google';
  avatarUrl?: string;
  blastPinHash?: string;
  blastAccessToken?: string;
  /**
   * Nomor telepon dalam bentuk kanonik: digit saja, awalan 628.
   * Opsional karena user lama belum punya nomor, dan unik parsial di DB —
   * jadi nomor tidak boleh dipakai dua akun, tapi banyak user boleh kosong.
   */
  phone?: string;
}

export interface WebhookRecord {
  id: string;
  userId: string;
  url: string;
  events: string[];
  secret: string;
  status: 'active' | 'disabled';
  /** Sesi yang dicakup. `null` = semua sesi milik akun. */
  sessionId?: string | null;
  /** Jenis chat yang dikirim. `null` = tidak dibatasi. */
  chatTypes?: string[] | null;
  /**
   * Filter isi pesan. `null` = semua pesan diteruskan.
   *
   * Artinya sama persis dengan `matchType`/`matchValue` pada aturan chatbot,
   * sehingga aturan yang sudah terbukti di sana bisa disalin apa adanya.
   */
  matchType?: 'exact' | 'contains' | 'keyword' | 'regex' | null;
  matchValue?: string | null;
}
