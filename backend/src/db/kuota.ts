import { db } from './client.js';
import { getUserById } from './users.js';

/**
 * Validasi & increment kuota dinamis (harian / mingguan / bulanan; default 100/minggu
 * untuk user biasa; admin unlimited).
 *
 * `count` = jumlah pesan yang akan dikirim dalam satu operasi. Endpoint bulk harus
 * memakai `count > 1`, karena memanggil fungsi ini sekali per request membuat
 * kampanye 500 nomor hanya terhitung 1 pesan kuota.
 *
 * Kuota di-increment HANYA setelah lolos validasi, sehingga request yang ditolak
 * tidak mengurangi kuota.
 */
export function checkAndIncrementQuota(userId: string, count = 1): { allowed: boolean; used: number; limit: number; resetAt?: string; reason?: string } {
  const amount = Math.max(1, Math.floor(count));
  const user = getUserById(userId);
  if (!user) return { allowed: false, used: 0, limit: 0, reason: 'User tidak ditemukan' };

  const quotaLimit: number = user.quotaLimit ?? user.quotaPerWeek ?? 100;
  let currentUsed: number = user.usedInPeriod ?? user.usedThisWeek ?? 0;

  if (user.role === 'admin') return { allowed: true, used: currentUsed, limit: quotaLimit };

  const now = new Date();
  let resetAt = user.quotaResetAt ? new Date(user.quotaResetAt) : null;
  const period = user.quotaPeriod || 'weekly';

  const getResetDuration = (p: string): number => {
    if (p === 'daily') return 1 * 86400000;
    if (p === 'monthly') return 30 * 86400000;
    return 7 * 86400000;
  };

  const periodLabel = period === 'daily' ? 'harian' : period === 'monthly' ? 'bulanan' : 'mingguan';
  const periodUnit = period === 'daily' ? 'hari' : period === 'monthly' ? 'bulan' : 'minggu';

  // Cek apakah sudah melewati siklus reset
  if (!resetAt || now > resetAt) {
    const nextReset = new Date(now.getTime() + getResetDuration(period));
    db.prepare('UPDATE users SET used_in_period = 0, used_this_week = 0, quota_reset_at = ? WHERE id = ?').run(nextReset.toISOString(), userId);
    currentUsed = 0;
    resetAt = nextReset;
  }

  // Tolak sebelum ada side effect bila sisa kuota tidak cukup untuk seluruh operasi
  if (currentUsed + amount > quotaLimit) {
    const remaining = Math.max(0, quotaLimit - currentUsed);
    const reason = amount === 1
      ? `Batas kuota ${periodLabel} (${quotaLimit} pesan/${periodUnit}) tercapai. Reset pada ${resetAt.toLocaleDateString('id-ID')}.`
      : `Kuota ${periodLabel} tidak cukup: butuh ${amount} pesan, sisa ${remaining} dari ${quotaLimit}. Reset pada ${resetAt.toLocaleDateString('id-ID')}.`;
    return {
      allowed: false,
      used: currentUsed,
      limit: quotaLimit,
      resetAt: resetAt.toISOString(),
      reason,
    };
  }

  // Increment penggunaan
  db.prepare('UPDATE users SET used_in_period = used_in_period + ?, used_this_week = used_this_week + ?, used_today = used_today + ? WHERE id = ?')
    .run(amount, amount, amount, userId);
  return { allowed: true, used: currentUsed + amount, limit: quotaLimit, resetAt: resetAt.toISOString() };
}

/** Pembungkus kompatibilitas: satu pesan per pemanggilan. */
export function checkAndIncrementWeeklyQuota(userId: string): { allowed: boolean; used: number; limit: number; resetAt?: string; reason?: string } {
  return checkAndIncrementQuota(userId, 1);
}

/**
 * Kembalikan kuota yang sudah di-increment tetapi pesannya gagal masuk antrean.
 * Dipakai endpoint bulk saat sebagian item gagal, supaya kuota hanya mencerminkan
 * pesan yang benar-benar diserahkan ke gateway.
 */
export function refundQuota(userId: string, count: number): void {
  const amount = Math.max(0, Math.floor(count));
  if (amount === 0) return;
  db.prepare(
    'UPDATE users SET used_in_period = MAX(0, used_in_period - ?), used_this_week = MAX(0, used_this_week - ?), used_today = MAX(0, used_today - ?) WHERE id = ?'
  ).run(amount, amount, amount, userId);
}

export function incrementUsage(userId: string): void {
  db.prepare('UPDATE users SET used_today = used_today + 1 WHERE id = ?').run(userId);
}

/**
 * Kuota yang benar-benar berlaku saat ini, untuk DITAMPILKAN.
 *
 * Reset periode bersifat malas: `checkAndIncrementQuota` baru menolkan
 * pemakaian saat pesan berikutnya dikirim. Akibatnya, pengguna yang lama tidak
 * mengirim terlihat masih memakai kuota lama dengan tanggal reset yang sudah
 * lewat (mis. "2 / 7000 · reset 24 Sep" di bulan Desember). Fungsi ini memberi
 * angka yang sama dengan yang akan dipakai penegakan kuota: bila periode sudah
 * lewat, pemakaian dianggap 0 dan `resetAt` null — periode baru dimulai saat
 * pesan berikutnya dikirim.
 */
export function kuotaEfektif(user: {
  role?: string;
  quotaLimit?: number;
  quotaPerWeek?: number;
  usedInPeriod?: number;
  usedThisWeek?: number;
  quotaPeriod?: string;
  quotaResetAt?: string;
}): { quotaLimit: number; usedInPeriod: number; quotaPeriod: string; quotaResetAt: string | null; remainingInPeriod: number | null } {
  const quotaLimit = user.quotaLimit ?? user.quotaPerWeek ?? 100;
  const quotaPeriod = user.quotaPeriod || 'weekly';
  const resetAt = user.quotaResetAt ? new Date(user.quotaResetAt) : null;
  const lewat = !resetAt || Number.isNaN(resetAt.getTime()) || resetAt.getTime() < Date.now();
  const usedInPeriod = lewat ? 0 : (user.usedInPeriod ?? user.usedThisWeek ?? 0);
  return {
    quotaLimit,
    usedInPeriod,
    quotaPeriod,
    quotaResetAt: lewat ? null : resetAt!.toISOString(),
    remainingInPeriod: user.role === 'admin' ? null : Math.max(0, quotaLimit - usedInPeriod),
  };
}

/**
 * Jumlah pesan milik user yang masuk antrean sejak pukul 00:00 WIB hari ini.
 *
 * Menggantikan kolom `used_today` untuk tampilan: kolom itu hanya pernah
 * ditambah dan tidak pernah dinolkan, jadi angkanya terus membesar. Dihitung
 * dari tabel `messages` (indeks user_id, created_at) sehingga selalu benar.
 * WIB tidak punya DST, jadi offset +7 jam tetap.
 */
export function pesanHariIni(userId: string): number {
  const OFFSET_WIB_MS = 7 * 3600_000;
  const sekarang = Date.now();
  const awalHariWib = Math.floor((sekarang + OFFSET_WIB_MS) / 86_400_000) * 86_400_000 - OFFSET_WIB_MS;
  try {
    const row = db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND created_at >= ?')
      .get(userId, new Date(awalHariWib).toISOString()) as { n: number } | undefined;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}
