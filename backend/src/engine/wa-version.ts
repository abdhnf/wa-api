import { fetchLatestBaileysVersion, fetchLatestWaWebVersion, type WAVersion } from '@whiskeysockets/baileys';

/**
 * Versi WhatsApp Web yang diumumkan socket saat handshake.
 *
 * Kenapa tidak `fetchLatestBaileysVersion()` saja: fungsi itu membaca konstanta
 * di repo Baileys yang hanya bergeser saat PR bump di-merge, tetapi tetap
 * melapor `isLatest: true`. Sejak 30 Nov 2026 ~22:46 UTC WhatsApp menolak
 * konstanta itu (2.3000.1043857760) dengan `405 Connection Failure` — baik
 * untuk QR baru maupun sesi yang sudah tertaut (Baileys #2679).
 *
 * `fetchLatestWaWebVersion()` membaca revisi langsung dari web.whatsapp.com/sw.js.
 * Ia TIDAK melempar saat gagal: ia diam-diam mengembalikan konstanta bawaan
 * dengan `isLatest: false`. Karena itu yang diperiksa `isLatest`, bukan try/catch.
 *
 * Hasil di-cache: tanpa cache, setiap reconnect memukul jaringan, dan satu
 * kegagalan sesaat bisa menurunkan versi ke yang ditolak lalu memicu loop
 * (Baileys #2777). Versi live terakhir dipertahankan sebagai fallback.
 */

const CACHE_TTL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;

export type SumberVersi = 'waweb' | 'cache-lama' | 'baileys';

export interface VersiWa {
  version: WAVersion;
  source: SumberVersi;
}

interface Pengambil {
  waWeb: (opts: { signal: AbortSignal }) => Promise<{ version: WAVersion; isLatest: boolean }>;
  baileys: (opts: { signal: AbortSignal }) => Promise<{ version: WAVersion; isLatest: boolean }>;
}

const pengambilBawaan: Pengambil = {
  waWeb: (opts) => fetchLatestWaWebVersion(opts),
  baileys: (opts) => fetchLatestBaileysVersion(opts),
};

let cache: { version: WAVersion; fetchedAt: number } | null = null;
let sedangMengambil: Promise<VersiWa> | null = null;

async function ambil(p: Pengambil): Promise<VersiWa> {
  try {
    const live = await p.waWeb({ signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (live.isLatest) {
      cache = { version: live.version, fetchedAt: Date.now() };
      return { version: live.version, source: 'waweb' };
    }
  } catch {
    // Jatuh ke fallback di bawah.
  }
  // Versi live yang pernah berhasil lebih baru daripada konstanta Baileys.
  if (cache) return { version: cache.version, source: 'cache-lama' };
  const b = await p.baileys({ signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  return { version: b.version, source: 'baileys' };
}

/**
 * @param paksaSegar abaikan cache — dipakai setelah WhatsApp menolak versi (405).
 */
export async function resolveWaVersion(paksaSegar = false, p: Pengambil = pengambilBawaan): Promise<VersiWa> {
  if (!paksaSegar && cache && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return { version: cache.version, source: 'waweb' };
  }
  // Banyak sesi reconnect bersamaan cukup satu request ke sw.js.
  if (!sedangMengambil) {
    sedangMengambil = ambil(p).finally(() => { sedangMengambil = null; });
  }
  return sedangMengambil;
}

/** Hanya untuk uji. */
export function _resetCacheVersi(): void {
  cache = null;
  sedangMengambil = null;
}
