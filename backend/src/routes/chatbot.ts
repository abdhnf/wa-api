/**
 * Chatbot: aturan, state percakapan, opt-out, dan uji coba.
 *
 * Semua rute memakai `requireAuth` dan dikunci pada `apiKeyUser.id`. Aturan
 * chatbot menentukan apa yang dikirim ke nomor pelanggan, jadi kebocoran antar
 * tenant di sini bukan sekadar masalah privasi — satu tenant bisa mengubah
 * balasan yang diterima pelanggan tenant lain.
 *
 * Berkas ini tidak dijalankan sendiri: server.ts memanggil
 * daftarkanRuteChatbot() saat menyusun aplikasi.
 */
import { requireAuth } from '../auth.js';
import {
  listChatbotFlows,
  insertChatbotFlow,
  updateChatbotFlow,
  deleteChatbotFlow,
  listChatbotSessions,
  listOptouts,
  addOptout,
  removeOptout,
  listApplicableFlows,
  getChatbotFlow,
  resumeBotForContact,
  sinkronTemplateChatbot,
  lepasTemplateChatbot,
  hitungAturanTemplate,
  type ChatbotStep,
  type MatchType,
  type BalasanBot,
} from '../db.js';
import { tolakSesi } from '../kepemilikan.js';
import { rencanakanBalasan, adalahOptOut, balasanAturan } from '../chatbot.js';
import { regexValid, MATCH_TYPES } from '../matcher.js';
import {
  chatbotFlowSchema, chatbotFlowPatchSchema, chatbotTemplateSyncSchema, chatbotTestSchema, parseBody,
} from './schemas.js';
import { db } from '../db.js';
import type { FastifyInstance } from 'fastify';

/**
 * Validasi pola regex pada aturan.
 *
 * Regex yang salah tulis membuat aturan tidak pernah cocok — dan bagi operator
 * itu tampak sama dengan "belum ada pesan yang cocok", bukan "aturan saya
 * rusak". Menolaknya saat disimpan membuat kesalahannya terlihat selagi masih
 * di depan formulir. Aturan yang sama dipakai filter webhook.
 */
function validasiRegex(matchType: unknown, matchValue: unknown): { ok: true } | { ok: false; error: string } {
  if (matchType !== 'regex') return { ok: true };
  if (typeof matchValue !== 'string' || !matchValue.trim()) {
    return { ok: false, error: 'matchValue wajib diisi untuk matchType regex' };
  }
  if (!regexValid(matchValue)) return { ok: false, error: `Regex tidak valid: ${matchValue}` };
  return { ok: true };
}

/**
 * Pastikan sesi yang dipakai sebagai cakupan benar-benar ada.
 *
 * `tolakSesi` meloloskan admin untuk sesi apa pun, jadi tanpa pemeriksaan ini
 * aturan yang dibatasi ke sesi yang tidak ada tetap tersimpan — dan tidak akan
 * pernah menyala, karena tidak ada pesan dengan `sessionId` itu.
 */
function sesiAda(sessionId: string): boolean {
  return Boolean(db.prepare('SELECT id FROM sessions WHERE id = ?').get(sessionId));
}

/** Validasi langkah alur: id unik, `next` hanya menunjuk langkah yang ada. */
function validasiSteps(steps: ChatbotStep[] | null | undefined): { ok: true } | { ok: false; error: string } {
  if (!steps) return { ok: true };
  if (!Array.isArray(steps)) return { ok: false, error: 'steps harus berupa array' };

  const ids = new Set<string>();
  for (const s of steps) {
    if (!s || typeof s.id !== 'string' || !s.id.trim()) {
      return { ok: false, error: 'Setiap langkah wajib punya id' };
    }
    if (ids.has(s.id)) return { ok: false, error: `id langkah ganda: ${s.id}` };
    ids.add(s.id);
    if (typeof s.reply !== 'string' || !s.reply.trim()) {
      return { ok: false, error: `Langkah ${s.id} wajib punya reply` };
    }
  }
  // Rujukan ke langkah yang tidak ada akan membuat percakapan berhenti tanpa
  // penjelasan di tengah jalan — lebih baik ditolak saat disimpan.
  for (const s of steps) {
    for (const target of Object.values(s.next || {})) {
      if (!ids.has(target)) {
        return { ok: false, error: `Langkah ${s.id} menunjuk langkah yang tidak ada: ${target}` };
      }
    }
  }
  return { ok: true };
}

/**
 * Buang field yang tidak relevan untuk jenis balasannya.
 *
 * Template dashboard menyimpan semua kolom (mis. `location` sisa dari jenis
 * lama), dan isi seperti itu tidak boleh ikut terkirim atau tersimpan.
 */
function rapikanBalasan(b: BalasanBot): BalasanBot {
  if (b.type === 'media') {
    return {
      type: 'media',
      mediaUrl: b.mediaUrl ?? null,
      mediaType: b.mediaType ?? 'image',
      fileName: b.fileName?.trim() || null,
      text: b.text?.trim() ? b.text : null,
    };
  }
  if (b.type === 'location') {
    return {
      type: 'location',
      location: {
        latitude: Number(b.location!.latitude),
        longitude: Number(b.location!.longitude),
        name: b.location!.name?.trim() || null,
        address: b.location!.address?.trim() || null,
      },
    };
  }
  return { type: 'text', text: b.text ?? '' };
}

export function daftarkanRuteChatbot(app: FastifyInstance): void {
  // ---------- Aturan ----------

  app.get('/api/v1/chatbot/flows', { preHandler: requireAuth }, async (req) => {
    return { flows: listChatbotFlows(req.apiKeyUser!.id) };
  });

  app.post('/api/v1/chatbot/flows', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = parseBody(chatbotFlowSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const d = parsed.data;

    if (!MATCH_TYPES.includes(d.matchType as MatchType)) {
      return reply.code(400).send({ error: `matchType harus salah satu dari: ${MATCH_TYPES.join(', ')}` });
    }
    const regex = validasiRegex(d.matchType, d.matchValue);
    if (!regex.ok) return reply.code(400).send({ error: regex.error });
    if (d.sessionId) {
      const tolak = tolakSesi(req.apiKeyUser, d.sessionId);
      if (tolak) return reply.code(tolak.code).send(tolak.body);
      if (!sesiAda(d.sessionId)) {
        return reply.code(404).send({ error: 'Session tidak ditemukan' });
      }
    }
    const steps = validasiSteps(d.steps as ChatbotStep[] | undefined);
    if (!steps.ok) return reply.code(400).send({ error: steps.error });

    const id = `bot_${crypto.randomUUID().slice(0, 10)}`;
    insertChatbotFlow({
      id,
      userId: req.apiKeyUser!.id,
      sessionId: d.sessionId ?? null,
      name: d.name,
      enabled: d.enabled ?? true,
      priority: d.priority ?? 100,
      matchType: d.matchType as MatchType,
      matchValue: d.matchValue,
      replyText: d.replyText ?? null,
      replyMediaUrl: d.replyMediaUrl ?? null,
      steps: (d.steps as ChatbotStep[]) ?? null,
      cooldownSeconds: d.cooldownSeconds ?? 0,
      replyMessage: d.replyMessage ? rapikanBalasan(d.replyMessage as BalasanBot) : null,
      templateId: d.templateId ?? null,
      templateTitle: d.templateId ? (d.templateTitle ?? null) : null,
    });

    return reply.code(201).send({ success: true, flow: listChatbotFlows(req.apiKeyUser!.id).find((f) => f.id === id) });
  });

  app.patch('/api/v1/chatbot/flows/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = parseBody(chatbotFlowPatchSchema, req.body || {});
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const body: Record<string, unknown> = { ...parsed.data };
    if (body.replyMessage) body.replyMessage = rapikanBalasan(body.replyMessage as BalasanBot);
    // Melepas template (templateId: null) juga melepas judulnya.
    if (body.templateId === null) body.templateTitle = null;

    const lama = getChatbotFlow(id);
    if (!lama || lama.userId !== req.apiKeyUser!.id) {
      return reply.code(404).send({ error: 'Aturan tidak ditemukan' });
    }
    // Aturan hasil PATCH harus tetap punya sesuatu untuk dikirim. Tanpa cek
    // ini, `replyText: ""` pada aturan teks biasa menghasilkan aturan aktif
    // yang cocok tetapi tidak pernah membalas.
    const gabungan = { ...lama, ...body } as typeof lama;
    if (!balasanAturan(gabungan) && !(gabungan.steps && gabungan.steps.length > 0)) {
      return reply.code(400).send({ error: 'Aturan butuh replyText, replyMessage, atau steps' });
    }
    if (gabungan.templateId && !gabungan.replyMessage) {
      return reply.code(400).send({ error: 'templateId harus disertai replyMessage (isi template)' });
    }
    // Regex diperiksa dengan nilai gabungan: mengubah hanya `matchValue` pada
    // aturan yang sudah bertipe regex harus tetap divalidasi.
    if (body.matchType !== undefined || body.matchValue !== undefined) {
      const regex = validasiRegex(gabungan.matchType, gabungan.matchValue);
      if (!regex.ok) return reply.code(400).send({ error: regex.error });
    }
    if (body.sessionId) {
      const tolak = tolakSesi(req.apiKeyUser, String(body.sessionId));
      if (tolak) return reply.code(tolak.code).send(tolak.body);
      if (!sesiAda(String(body.sessionId))) {
        return reply.code(404).send({ error: 'Session tidak ditemukan' });
      }
    }
    if (body.steps !== undefined) {
      const steps = validasiSteps(body.steps as ChatbotStep[] | null);
      if (!steps.ok) return reply.code(400).send({ error: steps.error });
    }

    const ok = updateChatbotFlow(id, req.apiKeyUser!.id, body as any);
    if (!ok) return reply.code(404).send({ error: 'Aturan tidak ditemukan' });
    return { success: true, flow: listChatbotFlows(req.apiKeyUser!.id).find((f) => f.id === id) };
  });

  app.delete('/api/v1/chatbot/flows/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = deleteChatbotFlow(id, req.apiKeyUser!.id);
    if (!ok) return reply.code(404).send({ error: 'Aturan tidak ditemukan' });
    return { success: true, deleted: id };
  });

  // ---------- Template (dipakai wa-broadcast-dashboard) ----------
  //
  // Aturan menyimpan SALINAN isi template, karena wa-api tidak membaca
  // database dashboard. Dua endpoint ini menjaga salinan itu tetap sesuai:
  // dashboard memanggilnya setelah template diubah atau dihapus.

  app.put('/api/v1/chatbot/templates/:templateId', { preHandler: requireAuth }, async (req, reply) => {
    const { templateId } = req.params as { templateId: string };
    const parsed = parseBody(chatbotTemplateSyncSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const n = sinkronTemplateChatbot(
      req.apiKeyUser!.id,
      templateId,
      parsed.data.title ?? null,
      rapikanBalasan(parsed.data.replyMessage as BalasanBot),
    );
    return { success: true, templateId, updated: n };
  });

  app.delete('/api/v1/chatbot/templates/:templateId', { preHandler: requireAuth }, async (req) => {
    const { templateId } = req.params as { templateId: string };
    const total = hitungAturanTemplate(req.apiKeyUser!.id, templateId);
    const disabled = lepasTemplateChatbot(req.apiKeyUser!.id, templateId);
    return { success: true, templateId, total, disabled };
  });

  // ---------- Percakapan ----------

  app.get('/api/v1/chatbot/sessions', { preHandler: requireAuth }, async (req) => {
    const q = (req.query || {}) as { limit?: string };
    const limit = Math.max(1, Math.min(parseInt(q.limit || '50', 10) || 50, 200));
    return { sessions: listChatbotSessions(req.apiKeyUser!.id, limit) };
  });

  /**
   * Aktifkan lagi bot untuk satu kontak sebelum jeda ambil-alih 24 jam habis.
   *
   * Tanpa ini operator yang sudah selesai membalas manual tidak punya cara
   * menyerahkan kembali percakapan ke bot selain menunggu sehari penuh.
   */
  app.post('/api/v1/chatbot/sessions/resume', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { sessionId?: string; contactPhone?: string };
    if (!body.sessionId || !body.contactPhone) {
      return reply.code(400).send({ error: 'sessionId dan contactPhone wajib diisi' });
    }
    const tolak = tolakSesi(req.apiKeyUser, body.sessionId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    resumeBotForContact(body.sessionId, body.contactPhone.replace(/\D/g, ''));
    return { success: true };
  });

  // ---------- Opt-out ----------

  app.get('/api/v1/chatbot/optouts', { preHandler: requireAuth }, async (req) => {
    return { optouts: listOptouts(req.apiKeyUser!.id) };
  });

  app.post('/api/v1/chatbot/optouts', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body || {}) as { sessionId?: string; contactPhone?: string; reason?: string };
    if (!body.sessionId || !body.contactPhone) {
      return reply.code(400).send({ error: 'sessionId dan contactPhone wajib diisi' });
    }
    const tolak = tolakSesi(req.apiKeyUser, body.sessionId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    addOptout(body.sessionId, body.contactPhone.replace(/\D/g, ''), body.reason);
    return reply.code(201).send({ success: true });
  });

  app.delete('/api/v1/chatbot/optouts', { preHandler: requireAuth }, async (req, reply) => {
    const q = (req.query || {}) as { sessionId?: string; contactPhone?: string };
    if (!q.sessionId || !q.contactPhone) {
      return reply.code(400).send({ error: 'sessionId dan contactPhone wajib diisi' });
    }
    const tolak = tolakSesi(req.apiKeyUser, q.sessionId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const ok = removeOptout(q.sessionId, q.contactPhone.replace(/\D/g, ''));
    if (!ok) return reply.code(404).send({ error: 'Opt-out tidak ditemukan' });
    return { success: true };
  });

  /**
   * Uji aturan tanpa mengirim WhatsApp.
   *
   * Ini yang membuat penyusunan aturan bisa dilakukan tanpa risiko: operator
   * mengetik pesan contoh dan melihat balasan yang AKAN dikirim, termasuk
   * langkah alur berikutnya. Tidak ada pesan yang masuk antrean.
   */
  app.post('/api/v1/chatbot/test', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = parseBody(chatbotTestSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const { sessionId, text, currentFlowId, currentStep } = parsed.data;

    const tolak = tolakSesi(req.apiKeyUser, sessionId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const flows = listApplicableFlows(req.apiKeyUser!.id, sessionId);
    const rencana = rencanakanBalasan(
      {
        id: 'uji',
        sessionId,
        userId: req.apiKeyUser!.id,
        fromJid: 'uji@s.whatsapp.net',
        fromPhone: '628000',
        chatType: 'private',
        type: 'text',
        text,
        receivedAt: new Date().toISOString(),
        botHandled: false,
      },
      currentFlowId ? { currentFlowId, currentStep: currentStep ?? null } : null,
      flows,
    );

    return {
      optOut: adalahOptOut(text),
      matched: Boolean(rencana),
      reply: rencana?.reply ?? null,
      // Isi lengkap (teks/media/lokasi) supaya panel bisa menampilkan
      // pratinjau yang sama dengan yang akan diterima pelanggan.
      replyMessage: rencana?.pesan ?? null,
      flowId: rencana?.flowId ?? null,
      flowName: rencana ? flows.find((f) => f.id === rencana.flowId)?.name ?? null : null,
      ulang: rencana?.ulang ?? false,
      nextStep: rencana?.nextStep ?? null,
      selesai: rencana?.selesai ?? null,
      // Jumlah aturan yang diperiksa membantu operator memahami kenapa tidak
      // ada yang cocok: nol aturan berarti belum ada yang aktif.
      totalAturanDiperiksa: flows.length,
    };
  });
}
