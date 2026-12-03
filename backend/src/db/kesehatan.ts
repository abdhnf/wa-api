import { db } from './client.js';

// ============ Health Monitor persistence ============

/** Simpan skor risiko + ringkasan state kesehatan sesi. */
export function setSessionHealth(sessionId: string, score: number, healthState: string | null): void {
  try {
    db.prepare('UPDATE sessions SET risk_score = ?, health_state = ? WHERE id = ?')
      .run(score, healthState, sessionId);
  } catch (e) {
    console.warn(`[db] Gagal menyimpan health state ${sessionId}:`, e);
  }
}

export function getSessionAntiBanSettings(sessionId: string): { preset: string; config: any | null } {
  const row = db.prepare('SELECT antiban_preset, antiban_config FROM sessions WHERE id = ?').get(sessionId) as any;
  let parsedConfig = null;
  if (row?.antiban_config) {
    try {
      parsedConfig = JSON.parse(row.antiban_config);
    } catch {}
  }
  return {
    preset: row?.antiban_preset || 'balanced',
    config: parsedConfig,
  };
}

export function saveSessionAntiBanSettings(sessionId: string, preset: string, config: any): void {
  const configJson = config ? JSON.stringify(config) : null;
  db.prepare('UPDATE sessions SET antiban_preset = ?, antiban_config = ? WHERE id = ?').run(preset, configJson, sessionId);
}

/**
 * Setelan jam kirim per sesi, di atas jendela bawaan preset.
 *
 * - `bypass`: blast tetap dikirim di luar jam kirim.
 * - `jendela`: jam kirim khusus sesi ini; null = ikuti preset.
 * - `pesanSatuanIkut`: pesan tanpa batchId ikut ditahan jam kirim. Bawaannya
 *   tidak: OTP/notifikasi/balasan satu per satu wajar dikirim kapan saja.
 * - `batasPesanSatuanPerJam`: batas pesan satuan di luar jam kirim, supaya
 *   blast tidak bisa dipecah menjadi kiriman satuan di malam hari.
 */
export interface SetelanJamKirim {
  bypass: boolean;
  jendela: { mulai: number; selesai: number } | null;
  pesanSatuanIkut: boolean;
  batasPesanSatuanPerJam: number;
}

export const SETELAN_JAM_KIRIM_BAWAAN: SetelanJamKirim = {
  bypass: false,
  jendela: null,
  pesanSatuanIkut: false,
  batasPesanSatuanPerJam: 20,
};

const jamValid = (v: unknown, maks: number): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= maks;

export function getJamKirimSetelan(sessionId: string): SetelanJamKirim {
  const row = db.prepare('SELECT jam_kirim_setelan FROM sessions WHERE id = ?').get(sessionId) as any;
  let raw: any = {};
  if (row?.jam_kirim_setelan) {
    try { raw = JSON.parse(row.jam_kirim_setelan) ?? {}; } catch { raw = {}; }
  }
  const b = SETELAN_JAM_KIRIM_BAWAAN;
  const j = raw.jendela;
  return {
    bypass: typeof raw.bypass === 'boolean' ? raw.bypass : b.bypass,
    jendela: j && jamValid(j.mulai, 23) && jamValid(j.selesai, 24) ? { mulai: j.mulai, selesai: j.selesai } : null,
    pesanSatuanIkut: typeof raw.pesanSatuanIkut === 'boolean' ? raw.pesanSatuanIkut : b.pesanSatuanIkut,
    batasPesanSatuanPerJam: jamValid(raw.batasPesanSatuanPerJam, 1000) ? raw.batasPesanSatuanPerJam : b.batasPesanSatuanPerJam,
  };
}

export function simpanJamKirimSetelan(sessionId: string, setelan: SetelanJamKirim): void {
  db.prepare('UPDATE sessions SET jam_kirim_setelan = ? WHERE id = ?').run(JSON.stringify(setelan), sessionId);
}

/** Mode batch bertanda "penerima sudah mengenal". Nilai tak dikenal = 'longgar'. */
export function getKontakDitandai(sessionId: string): 'longgar' | 'batasUmum' {
  const row = db.prepare('SELECT kontak_ditandai FROM sessions WHERE id = ?').get(sessionId) as any;
  return row?.kontak_ditandai === 'batasUmum' ? 'batasUmum' : 'longgar';
}

export function simpanKontakDitandai(sessionId: string, mode: 'longgar' | 'batasUmum'): void {
  db.prepare('UPDATE sessions SET kontak_ditandai = ? WHERE id = ?').run(mode, sessionId);
}

/**
 * Bypass darurat kuota kontak baru untuk satu sesi.
 *
 * Selalu punya `sampai` (maks. 24 jam): bypass yang lupa dimatikan adalah cara
 * paling umum nomor terkena pembatasan. `batchId` null = semua pesan antrean
 * normal sesi ini; berisi = hanya kampanye itu.
 */
export interface BypassKontakBaru {
  mulai: number;
  sampai: number;
  batchId: string | null;
  alasan: string | null;
  olehId: string | null;
  olehNama: string | null;
}

/** Bypass yang masih berlaku, atau null (kosong, rusak, atau sudah lewat). */
export function getBypassKontakBaru(sessionId: string, now = Date.now()): BypassKontakBaru | null {
  const row = db.prepare('SELECT kontak_baru_bypass FROM sessions WHERE id = ?').get(sessionId) as any;
  if (!row?.kontak_baru_bypass) return null;
  let raw: any;
  try { raw = JSON.parse(row.kontak_baru_bypass); } catch { return null; }
  if (!raw || !Number.isFinite(raw.sampai) || raw.sampai <= now) return null;
  const teks = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return {
    mulai: Number.isFinite(raw.mulai) ? raw.mulai : now,
    sampai: raw.sampai,
    batchId: teks(raw.batchId),
    alasan: teks(raw.alasan),
    olehId: teks(raw.olehId),
    olehNama: teks(raw.olehNama),
  };
}

/** Simpan bypass, atau null untuk mematikannya. */
export function simpanBypassKontakBaru(sessionId: string, bypass: BypassKontakBaru | null): void {
  db.prepare('UPDATE sessions SET kontak_baru_bypass = ? WHERE id = ?').run(bypass ? JSON.stringify(bypass) : null, sessionId);
}

export function deleteSession(id: string): void {
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
}

// ---------- Settings ----------
export function getSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any;
  return row ? row.value : null;
}

export function getAllSettings(): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as any[];
  const map: Record<string, string> = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return map;
}

export function setSetting(key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}
