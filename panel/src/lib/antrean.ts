/** Tipe dan helper tabel antrean bersama (Live Monitor & Command Center). */

/** Satu baris dari `GET /messages/:sessionId?fields=lite`. */
export interface BarisAntrean {
  id: string;
  sessionId: string;
  to: string;
  mode: string;
  batchId?: string;
  status: string;
  statusTimes?: Record<string, number>;
  jitterDelayMs?: number;
  /** Awal pacing yang sedang berjalan (epoch ms, jam server). */
  pacingSince?: number;
  timestamp?: string;
  text?: string;
  caption?: string;
  name?: string;
  fileName?: string;
  errorDetail?: string;
  priority?: string;
}

/** Status yang jedanya sedang berjalan atau sedang dikirim. */
export const STATUS_AKTIF = new Set(['pacing', 'sending']);

/** Ada baris yang sedang berjalan: dipakai pemanggil untuk mempercepat polling. */
export const adaYangBerjalan = (rows: BarisAntrean[]) => rows.some((r) => STATUS_AKTIF.has(r.status));
