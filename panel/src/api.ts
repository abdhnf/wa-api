// Client API terpusat untuk panel frontend

// Satu-satunya tempat API_BASE ditentukan. Jangan menyalin logika ini ke
// komponen lain: salinan yang menyimpang tidak terlihat di dev (port 5174
// membuat kedua versi menghasilkan alamat yang sama) tetapi salah di hosting.
export const API_BASE = (import.meta as any).env?.VITE_API_BASE || (
  typeof window !== 'undefined'
    ? (window.location.port === '5174'
        ? `${window.location.protocol}//${window.location.hostname}:3100/api/v1`
        : `${window.location.origin}/api/v1`)
    : 'http://127.0.0.1:3100/api/v1'
);

// Origin tanpa `/api/v1`, untuk hal yang menambahkan sendiri awalan itu
// (mis. WA_API_BASE_URL pada konfigurasi klien MCP).
export const API_ORIGIN = API_BASE.replace(/\/api\/v1\/?$/, '');

export function getStoredToken(): string | null {
  return localStorage.getItem('wa_token');
}

export function getStoredUser(): any | null {
  const u = localStorage.getItem('wa_user');
  try {
    return u ? JSON.parse(u) : null;
  } catch {
    return null;
  }
}

export function getStoredAuth(): { token: string | null; user: any | null } {
  return {
    token: getStoredToken(),
    user: getStoredUser(),
  };
}

export function saveAuth(token: string, user: any): void {
  localStorage.setItem('wa_token', token);
  localStorage.setItem('wa_user', JSON.stringify(user));
  if (user?.apiKey) {
    localStorage.setItem('wa_api_key', user.apiKey);
  }
}

export function clearAuth(): void {
  localStorage.removeItem('wa_token');
  localStorage.removeItem('wa_user');
  localStorage.removeItem('wa_api_key');
}

async function request(path: string, options: RequestInit = {}): Promise<any> {
  const token = getStoredToken();
  const apiKey = localStorage.getItem('wa_api_key');

  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (apiKey && !headers['X-API-Key']) {
    headers['X-API-Key'] = apiKey;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    const errMsg = body.error || `Request failed: ${res.status}`;
    // Jika 401 token expired dan ini bukan request login, auto-clean auth
    if (res.status === 401 && !path.startsWith('/auth/')) {
      clearAuth();
      // Dispatch custom event agar app redirect ke login tanpa reload paksa
      window.dispatchEvent(new CustomEvent('wa_unauthorized', { detail: errMsg }));
    }
    throw new Error(errMsg);
  }

  return res.json();
}

// ---------- Auth ----------
export async function apiLogin(email: string, password: string, turnstileToken?: string) {
  const res = await request('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password, turnstileToken }),
  });
  if (res?.token) saveAuth(res.token, res.user);
  return res;
}

export async function apiRegister(name: string, email: string, password: string, phone?: string) {
  const res = await request('/auth/register', {
    method: 'POST',
    // Nomor WhatsApp ikut dikirim bila diisi. Backend menormalkannya ke format
    // 628... dan menolak nomor yang tidak valid, jadi nilainya tidak dibersihkan
    // di sisi panel.
    body: JSON.stringify({ name, email, password, ...(phone && phone.trim() ? { phone: phone.trim() } : {}) }),
  });
  if (res?.token) saveAuth(res.token, res.user);
  return res;
}

// ---------- Sessions ----------
export async function apiGetSessions(): Promise<any[]> {
  const res = await request('/sessions');
  if (Array.isArray(res)) return res;
  if (Array.isArray((res as any)?.sessions)) return (res as any).sessions;
  return [];
}

export async function apiGetSession(id: string) {
  const res: any = await request(`/sessions/${id}`);
  return res?.session ?? res;
}

export async function apiCreateSession(name: string, phone?: string, numberProfile: 'fresh' | 'mature' = 'mature') {
  return request('/sessions', {
    method: 'POST',
    body: JSON.stringify({ name, phone, numberProfile }),
  });
}

export async function apiUpdateSessionProfile(id: string, numberProfile: 'fresh' | 'mature') {
  return request(`/sessions/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ numberProfile }),
  });
}

export async function apiStartPairing(sessionId: string, name?: string) {
  return request(`/sessions/${sessionId}/pair`, {
    method: 'POST',
    body: JSON.stringify({ name: name || sessionId }),
  });
}

export async function apiRenameSession(id: string, name: string) {
  return request(`/sessions/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  });
}

export async function apiLogoutSession(id: string) {
  return request(`/sessions/${id}/logout`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function apiReconnectSession(id: string) {
  return request(`/sessions/${id}/reconnect`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/**
 * Pindahkan antrean blast sesi yang putus ke sesi lain sekarang juga.
 * `targetSessionId: 'auto'` = disebar lewat aturan Auto-Rotate (pool, sticky).
 */
export async function apiMoveQueue(id: string, targetSessionId: string, batchId?: string) {
  return request(`/sessions/${id}/queue/move`, {
    method: 'POST',
    body: JSON.stringify(batchId ? { targetSessionId, batchId } : { targetSessionId }),
  });
}

export async function apiRepairSession(id: string, name?: string, phone?: string) {
  return request(`/sessions/${id}/pair`, {
    method: 'POST',
    body: JSON.stringify({ name, phone }),
  });
}

export async function apiDeleteSession(id: string) {
  return request(`/sessions/${id}`, {
    method: 'DELETE',
  });
}

export async function apiGetQr(id: string) {
  return request(`/sessions/${id}/qr`);
}

export const apiGetSessionQr = apiGetQr;

// ---------- Users ----------
export async function apiGetUsers(): Promise<any[]> {
  const res = await request('/users');
  if (Array.isArray(res)) return res;
  if (Array.isArray((res as any)?.users)) return (res as any).users;
  return [];
}

export async function apiCreateUser(payload: {
  name: string;
  email: string;
  password: string;
  phone?: string;
  role: string;
  quotaPerDay?: number;
  quotaPeriod?: 'daily' | 'weekly' | 'monthly';
  quotaLimit?: number;
  assignedSessionId?: string;
}) {
  return request('/users', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function apiUpdateUser(id: string, patch: any) {
  return request(`/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function apiDeleteUser(id: string) {
  return request(`/users/${id}`, {
    method: 'DELETE',
  });
}

export async function apiResetPassword(id: string, password: string) {
  return request(`/users/${id}/reset-password`, {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

/**
 * Reset PIN Blast Dashboard user (admin).
 * - pin berisi 6 digit  -> pasang PIN baru
 * - pin kosong          -> hapus PIN, user memasang sendiri saat membuka Blast
 */
export async function apiResetPin(id: string, pin: string) {
  return request(`/users/${id}/reset-pin`, {
    method: 'POST',
    body: JSON.stringify({ pin }),
  });
}

/**
 * Lihat link akses Blast Dashboard milik user lain (admin, READ-ONLY).
 * Tidak menerbitkan token baru — kalau user belum punya, hasToken=false.
 */
export async function apiGetUserBlastLink(id: string) {
  return request(`/users/${id}/blast-link`);
}

export async function apiRotateApiKey(userId?: string) {
  const id = userId || getStoredUser()?.id;
  return request(`/users/${id}/rotate-key`, {
    method: 'POST',
  });
}


export async function apiGetUserLogs(userId: string): Promise<{ user: any; sessions: any[]; messages: any[] }> {
  return request(`/admin/users/${userId}/logs`);
}

// ---------- Messages ----------
export async function apiSendMessage(payload: { sessionId: string; to: string; text: string; priority?: 'high' | 'normal' }) {
  return request('/messages/send', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function apiSendMedia(payload: {
  sessionId: string;
  to: string;
  mediaType: 'image' | 'document' | 'audio' | 'video';
  mediaUrl?: string;
  mediaBase64?: string;
  mediaMimeType?: string;
  fileName?: string;
  caption?: string;
  priority?: 'high' | 'normal';
}) {
  return request('/messages/send-media', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function apiSendLocation(payload: {
  sessionId: string;
  to: string;
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
  priority?: 'high' | 'normal';
}) {
  return request('/messages/send-location', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/// Blast selalu masuk antrean normal (backend mengabaikan priority 'high' untuk
/// bulk). `optIn: true` = penerima sudah memberi izin; preset broadcast memberi
/// anggaran kontak baru penuh hanya untuk batch opt-in.
export async function apiSendBulk(payload: { sessionId: string; recipients: string[]; text: string; priority?: 'high' | 'normal'; optIn?: boolean }) {
  return request('/messages/send-bulk', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function apiGetQueueStatus(sessionId: string) {
  return request('/sessions/' + sessionId + '/queue/status');
}

/// `semua: true` ikut menahan antrean prioritas (balasan chatbot & inbox),
/// bukan hanya blast.
export async function apiPauseQueue(sessionId: string, reason?: string, semua = false) {
  return request('/sessions/' + sessionId + '/queue/pause', {
    method: 'POST',
    body: JSON.stringify({ reason, semua }),
  });
}

/// Batalkan semua pesan yang belum terkirim di sesi ini. Tidak bisa dibatalkan.
export async function apiClearQueue(sessionId: string, reason?: string, semua = false) {
  return request('/sessions/' + sessionId + '/queue/clear', {
    method: 'POST',
    body: JSON.stringify({ reason, semua }),
  });
}

export async function apiResumeQueue(sessionId: string) {
  return request('/sessions/' + sessionId + '/queue/resume', {
    method: 'POST',
  });
}

/// Riwayat pesan satu session. Backend sudah mendukung limit, offset, dan
/// mengembalikan total, jadi pagination dilakukan server-side.
export async function apiGetSessionMessages(
  sessionId: string,
  params?: { limit?: number; offset?: number; status?: string; batchId?: string; fields?: 'lite' },
) {
  const qs = new URLSearchParams();
  if (params?.fields) qs.set('fields', params.fields);
  if (params?.limit != null) qs.set('limit', String(params.limit));
  if (params?.offset != null) qs.set('offset', String(params.offset));
  if (params?.status) qs.set('status', params.status);
  if (params?.batchId) qs.set('batchId', params.batchId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request(`/messages/${sessionId}${suffix}`);
}

/** Statistik pesan per status dalam rentang waktu (scope=all khusus admin). */
export async function apiGetMessageStats(params: { since?: string; until?: string; groupBy?: 'hour' | 'day'; sessionId?: string; scope?: 'all' }) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
  return request(`/messages/stats?${qs.toString()}`);
}

export async function apiGetMessageStatus(messageId: string) {
  return request(`/messages/status/${messageId}`);
}

export async function apiGetBulkStatus(batchId: string) {
  return request(`/messages/status/bulk/${batchId}`);
}

export async function apiGetBatchStatus(batchId: string) {
  return request(`/batches/${batchId}/status`);
}

export async function apiPauseBatch(batchId: string, reason?: string) {
  return request(`/batches/${batchId}/pause`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export async function apiResumeBatch(batchId: string) {
  return request(`/batches/${batchId}/resume`, {
    method: 'POST',
  });
}

export async function apiClearBatch(batchId: string, reason?: string) {
  return request(`/batches/${batchId}/clear`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export async function apiGetAntiBan(sessionId: string) {
  return request(`/sessions/${sessionId}/antiban`);
}

export async function apiUpdateAntiBan(sessionId: string, data: { preset: string; config?: any }) {
  return request(`/sessions/${sessionId}/antiban`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

/**
 * Whitelist penerima kampanye (contactGraph).
 *
 * Penerima blast adalah kontak baru; tanpa didaftarkan, seluruh kampanye akan
 * tertahan handshake. Approval terikat pada pasangan (batchId, nomor) sehingga
 * nomor yang lolos di satu kampanye tetap wajib handshake di pengiriman lain.
 */
export async function apiGetBatchApproval(sessionId: string, batchId: string) {
  return request(`/sessions/${sessionId}/contact-graph/batch/${encodeURIComponent(batchId)}`);
}

export async function apiApproveBatchRecipients(
  sessionId: string,
  batchId: string,
  recipients: string[]
) {
  return request(`/sessions/${sessionId}/contact-graph/batch`, {
    method: 'POST',
    body: JSON.stringify({ batchId, recipients }),
  });
}

export async function apiRevokeBatchApproval(
  sessionId: string,
  batchId: string,
  recipient?: string
) {
  return request(`/sessions/${sessionId}/contact-graph/batch/${encodeURIComponent(batchId)}`, {
    method: 'DELETE',
    body: JSON.stringify(recipient ? { recipient } : {}),
  });
}

export async function apiResetReplyRatioCooldown(sessionId: string, jid?: string) {
  return request(`/sessions/${sessionId}/antiban/reset-cooldown`, {
    method: 'POST',
    body: JSON.stringify({ jid }),
  });
}

export interface SetelanJamKirimInput {
  bypass?: boolean;
  /** null = ikuti jendela preset. */
  jendela?: { mulai: number; selesai: number } | null;
  pesanSatuanIkut?: boolean;
  batasPesanSatuanPerJam?: number;
}

/** Setelan anti-ban ringkas (preset, jam kirim, batas, kontak baru, izin). */
export async function apiGetAntiBanSettings(sessionId: string) {
  return request(`/sessions/${sessionId}/antiban/settings`);
}

/** Ubah sebagian setelan anti-ban. `config` & preset custom khusus admin. */
export async function apiPatchAntiBanSettings(
  sessionId: string,
  body: { preset?: string; config?: Record<string, unknown>; jamKirim?: SetelanJamKirimInput; kontakDitandai?: 'longgar' | 'batasUmum' },
) {
  return request(`/sessions/${sessionId}/antiban/settings`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

/** Nyalakan/matikan bypass jam kirim blast untuk satu sesi. */
export async function apiSetJamKirimBypass(sessionId: string, enabled: boolean) {
  return request(`/sessions/${sessionId}/antiban/jam-kirim-bypass`, {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  });
}

/**
 * Bypass darurat kuota kontak baru (1-24 jam). `batchId` membatasinya ke satu
 * kampanye; kosong = semua pesan antrean normal sesi.
 */
export async function apiSetKontakBaruBypass(
  sessionId: string,
  body: { enabled: boolean; jam?: number; batchId?: string | null; alasan?: string | null },
) {
  return request(`/sessions/${sessionId}/antiban/kontak-baru-bypass`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

export async function apiRetryMessage(messageId: string) {
  return request(`/messages/${messageId}/retry`, {
    method: 'POST',
  });
}

/// Start satuan: kirim satu pesan yang masih antre sekarang, walau antreannya dijeda.
export async function apiStartMessage(messageId: string) {
  return request(`/messages/${messageId}/start`, {
    method: 'POST',
  });
}

/// Stop satuan: batalkan satu pesan yang belum terkirim.
export async function apiCancelMessage(messageId: string, reason?: string) {
  return request(`/messages/${messageId}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

export async function apiGetAuthConfig() {
  return request('/auth/config');
}

/** Login Google: kirim ID token One Tap (`credential`) atau token akses tombol login (`accessToken`). */
export async function apiLoginGoogle(data: { credential?: string; accessToken?: string }) {
  const res = await request('/auth/google', {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (res?.token) saveAuth(res.token, res.user);
  return res;
}

export async function apiGetSettings() {
  return request('/settings');
}

export async function apiUpdateSettings(settings: {
  googleAuthEnabled?: boolean;
  googleClientId?: string;
  googleClientSecret?: string;
  registrationEnabled?: boolean;
  turnstileEnabled?: boolean;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  googleAllowedDomains?: string;
  blastDashboardUrl?: string;
  panelBaseUrl?: string;
}) {
  return request('/settings', {
    method: 'PATCH',
    body: JSON.stringify(settings),
  });
}

export async function apiGetAutoRotateSettings() {
  return request('/autorotate/settings');
}

export async function apiUpdateAutoRotateSettings(payload: {
  enabled?: boolean;
  strategy?: 'least_loaded' | 'round_robin' | 'warmup_priority';
  rotateOnLimit?: boolean;
  rotateOnDisconnect?: boolean;
  rotateOn463?: boolean;
  stickySession?: boolean;
  poolSessions?: string[];
  /** Pindahkan antrean yang tertahan saat sesi putus lama (default mati). */
  pindahSaatPutus?: boolean;
}) {
  return request('/autorotate/settings', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function apiGetAutoRotateStatus() {
  return request('/autorotate/status');
}

export async function apiGetApiLogs(params?: { page?: number; limit?: number; status?: string; userId?: string }) {
  const q = new URLSearchParams();
  if (params?.page) q.append('page', String(params.page));
  if (params?.limit) q.append('limit', String(params.limit));
  if (params?.status && params.status !== 'all') q.append('status', params.status);
  if (params?.userId) q.append('userId', params.userId);
  const qs = q.toString();
  return request('/api-logs' + (qs ? '?' + qs : ''));
}

export async function apiDeleteApiLogs(ids: string[]) {
  return request('/api-logs', {
    method: 'DELETE',
    body: JSON.stringify({ ids }),
  });
}

export async function apiClearApiLogs(olderThanDays?: number, all?: boolean) {
  return request('/api-logs/clear', {
    method: 'POST',
    body: JSON.stringify({ olderThanDays, all }),
  });
}

export async function apiGetMyProfile() {
  const data = await request('/auth/me');
  if (data && data.apiKey) {
    localStorage.setItem('wa_api_key', data.apiKey);
    const existing = getStoredUser() || {};
    localStorage.setItem('wa_user', JSON.stringify({ ...existing, ...data }));
  }
  return data;
}

/**
 * Lengkapi profil sendiri.
 *
 * Dipakai halaman onboarding setelah pendaftaran via Google, yang tidak punya
 * formulir untuk mengisi nomor WhatsApp. Kirim `phone: ''` untuk menghapus nomor.
 */
export async function apiUpdateProfilSaya(patch: { name?: string; phone?: string }) {
  const data = await request('/auth/me', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  if (data?.user) {
    // Simpan balik ke localStorage supaya status onboarding ikut segar tanpa
    // perlu memanggil ulang /auth/me.
    const existing = getStoredUser() || {};
    localStorage.setItem('wa_user', JSON.stringify({ ...existing, ...data.user }));
  }
  return data;
}

export async function apiRotateMyKey() {
  const data = await request('/auth/rotate-key', { method: 'POST' });
  if (data && data.apiKey) {
    localStorage.setItem('wa_api_key', data.apiKey);
    const existing = getStoredUser() || {};
    localStorage.setItem('wa_user', JSON.stringify({ ...existing, apiKey: data.apiKey }));
  }
  return data;
}

export async function apiSetBlastPin(pin: string) {
  const res = await request('/auth/blast-pin', {
    method: 'POST',
    body: JSON.stringify({ pin }),
  });
  if (res && res.success) {
    const existing = getStoredUser() || {};
    localStorage.setItem('wa_user', JSON.stringify({ ...existing, hasBlastPin: true }));
  }
  return res;
}

export async function apiGetBlastLaunchUrl() {
  return await request('/auth/blast-launch', {
    method: 'POST',
  });
}

export async function apiRegenerateBlastLaunchUrl() {
  return await request('/auth/blast-launch/regenerate', {
    method: 'POST',
  });
}

// ---------- Reset Password Mandiri ----------
//
// Ketiga fungsi ini dipakai halaman sebelum login, jadi TIDAK BOLEH
// membutuhkan token. Endpoint-nya publik di sisi backend.

export async function apiLupaPassword(email: string) {
  return await request('/auth/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

/** Periksa apakah token di tautan masih berlaku, tanpa memakainya. */
export async function apiVerifikasiTokenReset(token: string) {
  return await request(`/auth/reset-password/verify?token=${encodeURIComponent(token)}`);
}

export async function apiResetPasswordDenganToken(token: string, password: string) {
  return await request('/auth/reset-password', {
    method: 'POST',
    body: JSON.stringify({ token, password }),
  });
}

// ---------- Pengaturan Email (admin) ----------

export async function apiSimpanKonfigurasiMail(patch: Record<string, unknown>) {
  return await request('/settings/mail', {
    method: 'PUT',
    body: JSON.stringify(patch),
  });
}

export async function apiUjiKoneksiMail() {
  return await request('/settings/mail/test', { method: 'POST' });
}

export async function apiKirimEmailUji(to: string) {
  return await request('/settings/mail/send-test', {
    method: 'POST',
    body: JSON.stringify({ to }),
  });
}

// ---------- Inbox (pesan masuk) ----------

export async function apiGetInbound(params: {
  sessionId?: string;
  fromPhone?: string;
  chatType?: string;
  page?: number;
  limit?: number;
  userId?: string;
} = {}) {
  const q = new URLSearchParams();
  if (params.sessionId) q.set('sessionId', params.sessionId);
  if (params.fromPhone) q.set('fromPhone', params.fromPhone);
  if (params.chatType) q.set('chatType', params.chatType);
  if (params.page) q.set('page', String(params.page));
  if (params.limit) q.set('limit', String(params.limit));
  if (params.userId) q.set('userId', params.userId);
  const qs = q.toString();
  return request(`/inbound${qs ? `?${qs}` : ''}`);
}

export async function apiGetInboundConversations(limit = 50) {
  return request(`/inbound/conversations?limit=${limit}`);
}

export async function apiGetInboundConversation(sessionId: string, fromPhone: string, limit = 100) {
  const q = new URLSearchParams({ sessionId, fromPhone, limit: String(limit) });
  return request(`/inbound/conversation?${q.toString()}`);
}

// ---------- Webhook ----------

export async function apiGetWebhooks() {
  return request('/webhooks');
}

export type WebhookMatchType = 'exact' | 'contains' | 'keyword' | 'regex';

export async function apiCreateWebhook(
  url: string,
  events: string[],
  scope: {
    sessionId?: string | null;
    chatTypes?: string[];
    matchType?: WebhookMatchType | null;
    matchValue?: string | null;
  } = {},
) {
  return request('/webhooks', {
    method: 'POST',
    body: JSON.stringify({ url, events, ...scope }),
  });
}

export async function apiUpdateWebhook(
  id: string,
  patch: {
    url?: string;
    events?: string[];
    status?: 'active' | 'disabled';
    sessionId?: string | null;
    chatTypes?: string[] | null;
    /** `null` melepas filter isi pesan; `undefined` tidak mengubahnya. */
    matchType?: WebhookMatchType | null;
    matchValue?: string | null;
  },
) {
  return request(`/webhooks/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/** Ganti secret. Nilai baru hanya dikembalikan sekali oleh endpoint ini. */
export async function apiRotateWebhookSecret(id: string) {
  return request(`/webhooks/${id}/rotate-secret`, { method: 'POST' });
}

export async function apiDeleteWebhook(id: string) {
  return request(`/webhooks/${id}`, { method: 'DELETE' });
}

export async function apiTestWebhook(id: string) {
  return request(`/webhooks/${id}/test`, { method: 'POST' });
}

export async function apiGetWebhookDeliveries(id: string, params: { status?: string; page?: number; limit?: number } = {}) {
  const q = new URLSearchParams();
  if (params.status) q.set('status', params.status);
  if (params.page) q.set('page', String(params.page));
  if (params.limit) q.set('limit', String(params.limit));
  const qs = q.toString();
  return request(`/webhooks/${id}/deliveries${qs ? `?${qs}` : ''}`);
}

export async function apiRetryWebhookDelivery(id: string) {
  return request(`/webhooks/deliveries/${id}/retry`, { method: 'POST' });
}

// ---------- Chatbot ----------

export async function apiGetChatbotFlows() {
  return request('/chatbot/flows');
}

export async function apiCreateChatbotFlow(payload: Record<string, unknown>) {
  return request('/chatbot/flows', { method: 'POST', body: JSON.stringify(payload) });
}

export async function apiUpdateChatbotFlow(id: string, patch: Record<string, unknown>) {
  return request(`/chatbot/flows/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export async function apiDeleteChatbotFlow(id: string) {
  return request(`/chatbot/flows/${id}`, { method: 'DELETE' });
}

export async function apiTestChatbot(payload: { sessionId: string; text: string; currentFlowId?: string | null; currentStep?: string | null }) {
  return request('/chatbot/test', { method: 'POST', body: JSON.stringify(payload) });
}

export async function apiGetChatbotSessions(limit = 50) {
  return request(`/chatbot/sessions?limit=${limit}`);
}

export async function apiGetChatbotOptouts() {
  return request('/chatbot/optouts');
}

/** Aktifkan lagi bot untuk satu kontak yang sedang dijeda karena operator membalas manual. */
export async function apiResumeChatbotContact(sessionId: string, contactPhone: string) {
  return request('/chatbot/sessions/resume', { method: 'POST', body: JSON.stringify({ sessionId, contactPhone }) });
}

export async function apiDeleteChatbotOptout(sessionId: string, contactPhone: string) {
  const q = new URLSearchParams({ sessionId, contactPhone });
  return request(`/chatbot/optouts?${q.toString()}`, { method: 'DELETE' });
}
