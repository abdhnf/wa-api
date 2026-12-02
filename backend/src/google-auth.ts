/**
 * Verifikasi identitas Google di sisi server.
 *
 * Kenapa modul ini ada: `/auth/google` dulu menerima `email` + `googleId`
 * mentah dari body, dan payload ID token dibaca tanpa memeriksa tanda
 * tangannya. Siapa pun yang tahu email admin bisa mengirim body buatan sendiri
 * dan menerima JWT admin, karena `upsertGoogleUser` menautkan akun lewat email.
 *
 * Sekarang identitas hanya diterima dari salah satu bukti yang diterbitkan
 * Google untuk Client ID gateway ini:
 *   - `credential` (ID token dari One Tap): tanda tangan RS256 diverifikasi
 *     dengan kunci publik Google (JWKS), lalu `aud`, `iss`, `exp` diperiksa.
 *   - `accessToken` (tombol "Masuk dengan Google"): ditanyakan ke endpoint
 *     tokeninfo Google untuk memastikan token itu diterbitkan untuk Client ID
 *     ini, lalu profil diambil dari userinfo memakai token yang sama.
 * Keduanya mensyaratkan email yang sudah diverifikasi Google.
 */
import { createPublicKey, verify as verifySignature, type JsonWebKey } from 'node:crypto';

export interface IdentitasGoogle {
  googleId: string;
  email: string;
  name: string;
  avatarUrl?: string;
}

export class GoogleAuthError extends Error {}

const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const USERINFO_URL = 'https://www.googleapis.com/oauth2/v3/userinfo';
const PENERBIT_SAH = new Set(['accounts.google.com', 'https://accounts.google.com']);
const BATAS_WAKTU_MS = 8000;
/** Toleransi selisih jam server terhadap Google. */
const TOLERANSI_JAM_DTK = 60;

let cacheJwks: { kunci: Map<string, JsonWebKey>; kedaluwarsa: number } | null = null;

async function ambilJson(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: any }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(BATAS_WAKTU_MS) });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}

/** Kunci publik Google, di-cache sesuai `Cache-Control: max-age` (default 1 jam). */
async function kunciGoogle(kid: string): Promise<JsonWebKey | undefined> {
  const sekarang = Date.now();
  if (cacheJwks && cacheJwks.kedaluwarsa > sekarang && cacheJwks.kunci.has(kid)) {
    return cacheJwks.kunci.get(kid);
  }
  const res = await fetch(JWKS_URL, { signal: AbortSignal.timeout(BATAS_WAKTU_MS) });
  if (!res.ok) throw new GoogleAuthError('Kunci publik Google tidak dapat diambil. Coba lagi sebentar.');
  const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1] ?? 3600);
  const kunci = new Map<string, JsonWebKey>();
  for (const k of body.keys ?? []) if (k.kid) kunci.set(k.kid, k);
  cacheJwks = { kunci, kedaluwarsa: sekarang + Math.max(60, maxAge) * 1000 };
  return kunci.get(kid);
}

function dekodeBagian(bagian: string): any {
  return JSON.parse(Buffer.from(bagian, 'base64url').toString('utf8'));
}

/** Verifikasi ID token (One Tap) dan kembalikan identitas di dalamnya. */
export async function verifikasiIdTokenGoogle(credential: string, clientId: string): Promise<IdentitasGoogle> {
  const bagian = credential.split('.');
  if (bagian.length !== 3) throw new GoogleAuthError('Token kredensial Google tidak valid.');

  let header: any;
  let payload: any;
  try {
    header = dekodeBagian(bagian[0]);
    payload = dekodeBagian(bagian[1]);
  } catch {
    throw new GoogleAuthError('Token kredensial Google tidak valid.');
  }
  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string') {
    throw new GoogleAuthError('Token kredensial Google tidak valid.');
  }

  const jwk = await kunciGoogle(header.kid);
  if (!jwk) throw new GoogleAuthError('Token kredensial Google ditandatangani kunci yang tidak dikenal.');

  const sah = verifySignature(
    'RSA-SHA256',
    Buffer.from(`${bagian[0]}.${bagian[1]}`),
    createPublicKey({ key: jwk, format: 'jwk' }),
    Buffer.from(bagian[2], 'base64url'),
  );
  if (!sah) throw new GoogleAuthError('Tanda tangan token Google tidak sah.');

  const sekarangDtk = Math.floor(Date.now() / 1000);
  if (!PENERBIT_SAH.has(payload.iss)) throw new GoogleAuthError('Token bukan diterbitkan oleh Google.');
  if (payload.aud !== clientId) throw new GoogleAuthError('Token Google bukan untuk aplikasi ini (Client ID berbeda).');
  if (typeof payload.exp !== 'number' || payload.exp + TOLERANSI_JAM_DTK < sekarangDtk) {
    throw new GoogleAuthError('Token Google sudah kedaluwarsa. Silakan masuk ulang.');
  }

  return identitasDari(payload);
}

/** Verifikasi access token (tombol login) lewat tokeninfo, lalu ambil profilnya. */
export async function verifikasiAccessTokenGoogle(accessToken: string, clientId: string): Promise<IdentitasGoogle> {
  const info = await ambilJson(`${TOKENINFO_URL}?access_token=${encodeURIComponent(accessToken)}`);
  if (!info.ok || !info.data) throw new GoogleAuthError('Token akses Google tidak valid atau sudah kedaluwarsa.');
  // Untuk access token, `aud`/`azp` berisi Client ID yang memintanya. Tanpa
  // pemeriksaan ini token yang dibuat aplikasi lain bisa dipakai di sini.
  if (info.data.aud !== clientId && info.data.azp !== clientId) {
    throw new GoogleAuthError('Token Google bukan untuk aplikasi ini (Client ID berbeda).');
  }

  const profil = await ambilJson(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!profil.ok || !profil.data) throw new GoogleAuthError('Profil akun Google tidak dapat diambil.');
  if (info.data.sub && profil.data.sub !== info.data.sub) {
    throw new GoogleAuthError('Profil Google tidak cocok dengan tokennya.');
  }
  return identitasDari(profil.data);
}

function identitasDari(data: any): IdentitasGoogle {
  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  const terverifikasi = data.email_verified === true || data.email_verified === 'true';
  if (!email || typeof data.sub !== 'string' || !data.sub) {
    throw new GoogleAuthError('Data profil Google tidak lengkap (butuh email dan ID akun).');
  }
  if (!terverifikasi) throw new GoogleAuthError('Email akun Google ini belum diverifikasi oleh Google.');
  return {
    googleId: data.sub,
    email,
    name: data.name || data.given_name || 'Google User',
    avatarUrl: typeof data.picture === 'string' ? data.picture : undefined,
  };
}
