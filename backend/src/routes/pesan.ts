/**
 * Pengiriman pesan (teks, media, lokasi, massal), status & retry, webhook,
 * serta unggah dan penyajian berkas media.
 *
 * Berkas ini tidak dijalankan sendiri: server.ts memanggil
 * daftarkanRutePesan() saat menyusun aplikasi.
 */
import { createReadStream } from 'node:fs';
import { mkdir, writeFile, unlink, stat, readFile } from 'node:fs/promises';
import { join, resolve, extname } from 'node:path';
import { requireApiKey, requireAuth } from '../auth.js';
import { generateApiKey } from '../security.js';
import { getMessageById, db, checkAndIncrementWeeklyQuota, checkAndIncrementQuota, refundQuota, pesanUntukDaftar, statistikPesan } from '../db.js';
import { sendTextSchema, sendMediaSchema, sendLocationSchema, sendBulkSchema, parseBody } from './schemas.js';
import { manager } from './konteks.js';
import { tolakSesi, tolakBatch } from '../kepemilikan.js';
import { tandaiTakeoverOperator } from '../chatbot.js';
import { MEDIA_DIR, MEDIA_TTL_MS, MEDIA_ID_PATTERN, resolveMediaMime, resolveMediaExtension, mediaAbsoluteUrl } from './media.js';
import type { FastifyInstance } from 'fastify';

export function daftarkanRutePesan(app: FastifyInstance): void {
  // `batchId` dipilih klien. Tanpa cek ini, pengguna lain bisa menyisipkan pesan
  // ke kampanye milik orang lain (ikut terkena pause/clear-nya, dan membuat
  // pemilik batch tampak berbeda). Dicek sebelum kuota supaya tidak terpotong.
  const tolakBatchKirim = (req: any, batchId?: string) => (batchId ? tolakBatch(req.apiKeyUser, batchId) : null);

  // ============ Messages (6 endpoints) — JWT panel ATAU X-API-Key ============
  app.post('/api/v1/messages/send', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = parseBody(sendTextSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const { data } = parsed;
    const tolak = tolakBatchKirim(req, data.batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const user = req.apiKeyUser!;
    const quota = checkAndIncrementWeeklyQuota(user.id);
    if (!quota.allowed) {
      return reply.code(429).send({ error: quota.reason, quota: quota.limit, used: quota.used, resetAt: quota.resetAt });
    }

    let resolved;
    try {
      resolved = await manager.resolveSession(data.sessionId, data.to, user.id, user.role);
    } catch (err: any) {
      return reply.code(400).send({ error: err.message || 'Gagal memproses sesi WhatsApp' });
    }
    const msg = await manager.enqueue({ sessionId: resolved.sessionId, sesiDiminta: data.sessionId, userId: user.id, mode: 'text', to: data.to, text: data.text, priority: data.priority, batchId: data.batchId });
    // Operator membalas manual -> bot berhenti untuk kontak ini selama 24 jam.
    // Tanpa ini, bot dan operator akan membalas hal yang sama bergantian.
    // Hanya untuk pesan non-batch: kampanye blast bukan percakapan.
    if (!data.batchId) tandaiTakeoverOperator(resolved.sessionId, data.to);
    return reply.code(202).send({ success: true, messageId: msg.id, type: 'text', status: msg.status, jitterDelayMs: msg.jitterDelayMs });
  });

  app.post('/api/v1/messages/send-media', { preHandler: requireAuth }, async (req, reply) => {
    const user = req.apiKeyUser!;
    const parsed = parseBody(sendMediaSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const { data } = parsed;
    const tolak = tolakBatchKirim(req, data.batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    // Kuota periode (weekly/daily/monthly) — harus dicek untuk SEMUA mode kirim,
    // bukan hanya teks/bulk, supaya meter kuota tidak bisa dilewati lewat media.
    const quota = checkAndIncrementWeeklyQuota(user.id);
    if (!quota.allowed) {
      return reply.code(429).send({ error: quota.reason, quota: quota.limit, used: quota.used, resetAt: quota.resetAt });
    }

    let resolved;
    try {
      resolved = await manager.resolveSession(data.sessionId, data.to, user.id, user.role);
    } catch (err: any) {
      return reply.code(400).send({ error: err.message || 'Gagal memproses sesi WhatsApp' });
    }
    const msg = await manager.enqueue({
      sessionId: resolved.sessionId, sesiDiminta: data.sessionId, userId: user.id, mode: 'media', to: data.to,
      mediaUrl: data.mediaUrl, mediaBase64: data.mediaBase64, mediaMimeType: data.mediaMimeType,
      mediaType: data.mediaType, fileName: data.fileName, caption: data.caption,
      priority: data.priority, batchId: data.batchId,
    });
    // Sama seperti /send: balasan manual berupa gambar/dokumen juga berarti
    // operator sedang memegang percakapan. Dulu hanya teks yang menjeda bot,
    // sehingga bot ikut membalas setelah operator mengirim foto.
    if (!data.batchId) tandaiTakeoverOperator(resolved.sessionId, data.to);
    return reply.code(202).send({ success: true, messageId: msg.id, type: 'media', status: msg.status });
  });

  app.post('/api/v1/messages/send-location', { preHandler: requireAuth }, async (req, reply) => {
    const user = req.apiKeyUser!;
    const parsed = parseBody(sendLocationSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const { data } = parsed;
    const tolak = tolakBatchKirim(req, data.batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    // Kuota periode — sama seperti mode teks/media.
    const quota = checkAndIncrementWeeklyQuota(user.id);
    if (!quota.allowed) {
      return reply.code(429).send({ error: quota.reason, quota: quota.limit, used: quota.used, resetAt: quota.resetAt });
    }

    let resolved;
    try {
      resolved = await manager.resolveSession(data.sessionId, data.to, user.id, user.role);
    } catch (err: any) {
      return reply.code(400).send({ error: err.message || 'Gagal memproses sesi WhatsApp' });
    }
    const msg = await manager.enqueue({
      sessionId: resolved.sessionId, sesiDiminta: data.sessionId, userId: user.id, mode: 'location', to: data.to,
      latitude: data.latitude, longitude: data.longitude,
      name: data.name, address: data.address,
      batchId: data.batchId,
      priority: data.priority,
    });
    if (!data.batchId) tandaiTakeoverOperator(resolved.sessionId, data.to);
    return reply.code(202).send({ success: true, messageId: msg.id, type: 'location', status: msg.status });
  });

  app.post('/api/v1/messages/send-bulk', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = parseBody(sendBulkSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const { data } = parsed;
    const tolak = tolakBatchKirim(req, data.batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const user = req.apiKeyUser!;

    // Normalisasi v1 -> v2 supaya jalur eksekusi hanya satu.
    const items = data.messages
      ? data.messages
      : (data.recipients || []).map((to: string) => ({ mode: 'text' as const, to, text: data.text! }));

    // Kuota dihitung per pesan, bukan per request: kampanye 500 nomor tidak boleh
    // hanya terhitung 1 pesan kuota.
    const quota = checkAndIncrementQuota(user.id, items.length);
    if (!quota.allowed) {
      return reply.code(429).send({ error: quota.reason, quota: quota.limit, used: quota.used, resetAt: quota.resetAt });
    }

    // batchId dari klien (kampanye dashboard) supaya pause/resume/clear punya sasaran
    // yang stabil; fallback ke perilaku lama bila klien tidak mengirimnya.
    const batchId = data.batchId || `batch_${Date.now().toString(36)}`;

    // Mode uji: kembalikan hasil validasi tanpa menyentuh antrean sama sekali.
    // Kuota yang sudah terlanjur ditambah dikembalikan penuh.
    if (data.dryRun) {
      refundQuota(user.id, items.length);
      return reply.code(200).send({
        dryRun: true,
        batchId,
        totalValidated: items.length,
        totalQueued: 0,
        totalFailed: 0,
        messages: items.map((item: any) => ({ id: null, to: item.to, status: 'validated', mode: item.mode })),
        errors: [],
      });
    }

    const results: Array<{ id: string; to: string; status: string; mode: string }> = [];
    const errors: Array<{ to: string; error: string }> = [];

    for (const item of items) {
      try {
        const resolved = await manager.resolveSession(data.sessionId, item.to, user.id, user.role);
        const msg = await manager.enqueue({
          sessionId: resolved.sessionId,
          // Dicatat supaya pemindahan antrean saat sesi putus tahu pesan ini
          // dikirim lewat Auto-Rotate ('auto') atau ke sesi pilihan.
          sesiDiminta: data.sessionId,
          userId: user.id,
          mode: item.mode,
          to: item.to,
          batchId,
          // Blast tidak pernah masuk jalur prioritas: jalur itu (balasan chatbot
          // dan operator) melewati semua guard anti-ban. Dulu klien bisa
          // mengirim `priority: 'high'` di sini dan seluruh kampanye lolos guard.
          priority: 'normal',
          optIn: data.optIn === true,
          ...(item.mode === 'text'
            ? { text: item.text }
            : item.mode === 'media'
              ? {
                  mediaType: item.mediaType,
                  mediaUrl: item.mediaUrl,
                  mediaBase64: item.mediaBase64,
                  mediaMimeType: item.mediaMimeType,
                  fileName: item.fileName,
                  caption: item.caption,
                }
              : {
                  latitude: item.latitude,
                  longitude: item.longitude,
                  name: item.name,
                  address: item.address,
                }),
        });
        results.push({ id: msg.id, to: msg.to, status: msg.status, mode: item.mode });
      } catch (err: any) {
        // Kegagalan satu penerima tidak boleh menggagalkan seluruh batch.
        errors.push({ to: item.to, error: err?.message || 'Gagal memproses sesi WhatsApp' });
      }
    }

    // Kuota hanya boleh mencerminkan pesan yang benar-benar masuk antrean.
    if (errors.length > 0) refundQuota(user.id, errors.length);

    if (results.length === 0) {
      return reply.code(400).send({ error: 'Tidak ada pesan yang berhasil masuk antrean.', errors });
    }

    return reply.code(202).send({
      success: true,
      batchId,
      totalQueued: results.length,
      totalFailed: errors.length,
      strategy: 'gaussian_jitter_pacing',
      messages: results,
      errors,
    });
  });

  // Status pesan: satuan (by id) atau bulk (batchId dari send-bulk)
  app.get('/api/v1/messages/status/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const actor = req.apiKeyUser!;
    const msg = getMessageById(id);
    if (!msg) return reply.code(404).send({ error: 'Pesan tidak ditemukan' });
    // Proteksi BOLA/IDOR: User biasa hanya boleh melihat pesan miliknya sendiri
    if (actor.role !== 'admin' && (msg as any).userId && (msg as any).userId !== actor.id) {
      return reply.code(403).send({ error: 'Akses ditolak: Anda tidak memiliki izin melihat pesan ini' });
    }
    return { message: msg };
  });

  // Aksi per pesan (retry / start / cancel) mengubah antrean sesi pemilik
  // pesan, jadi diperiksa kepemilikan sesinya — sama seperti kontrol antrean
  // per sesi. Sebelumnya retry tidak memeriksa ini sama sekali.
  const tolakPesan = (req: any, id: string): { code: number; body: { error: string } } | null => {
    const msg = getMessageById(id);
    if (!msg) return { code: 404, body: { error: 'Pesan tidak ditemukan' } };
    return tolakSesi(req.apiKeyUser, msg.sessionId);
  };

  // Endpoint retry pengiriman pesan yang gagal
  app.post('/api/v1/messages/:id/retry', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakPesan(req, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    try {
      const retried = await manager.retryMessage(id);
      return { success: true, message: retried };
    } catch (err: any) {
      return reply.code(400).send({ error: err.message || 'Gagal retry pesan' });
    }
  });

  // Start satuan: kirim satu pesan yang masih antre sekarang, walau antreannya dijeda.
  app.post('/api/v1/messages/:id/start', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakPesan(req, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    try {
      const res = manager.startMessage(id);
      return { success: true, ...res };
    } catch (err: any) {
      return reply.code(400).send({ error: err.message || 'Gagal memulai pesan' });
    }
  });

  // Stop satuan: batalkan satu pesan yang belum terkirim.
  app.post('/api/v1/messages/:id/cancel', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakPesan(req, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const body = (req.body || {}) as { reason?: string };
    try {
      const msg = manager.cancelMessage(id, body.reason || 'Dibatalkan oleh pengguna');
      return { success: true, message: msg };
    } catch (err: any) {
      return reply.code(400).send({ error: err.message || 'Gagal membatalkan pesan' });
    }
  });

  // Status seluruh pesan satu batch. Dulu tanpa cek pemilik: siapa pun bisa
  // membaca isi pesan (dan mediaBase64) kampanye orang lain. Untuk polling
  // kampanye besar pakai `GET /batches/:batchId/summary` yang tanpa payload.
  app.get('/api/v1/messages/status/bulk/:batchId', { preHandler: requireAuth }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const user = req.apiKeyUser!;
    const tolak = tolakBatch(user, batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const rows = (user.role === 'admin'
      ? db.prepare('SELECT payload FROM messages WHERE batch_id = ?').all(batchId)
      : db.prepare('SELECT payload FROM messages WHERE batch_id = ? AND user_id = ?').all(batchId, user.id)) as any[];
    const messages = rows.map((r) => pesanUntukDaftar(JSON.parse(r.payload)));
    return { batchId, total: messages.length, messages };
  });

  // Statistik pesan per rentang waktu, dihitung di SQL. Menggantikan pola
  // dashboard yang menghitung metrik dari 50 pesan terakhir.
  app.get('/api/v1/messages/stats', { preHandler: requireAuth }, async (req, reply) => {
    const user = req.apiKeyUser!;
    const q = (req.query || {}) as { since?: string; until?: string; groupBy?: string; sessionId?: string; scope?: string };
    const now = Date.now();
    const untilMs = q.until ? Date.parse(q.until) : now;
    const sinceMs = q.since ? Date.parse(q.since) : untilMs - 86_400_000;
    if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs)) {
      return reply.code(400).send({ error: 'since/until harus tanggal ISO 8601 yang valid' });
    }
    if (sinceMs >= untilMs) return reply.code(400).send({ error: 'since harus lebih awal dari until' });
    const groupBy = q.groupBy === 'day' ? 'day' : q.groupBy === undefined || q.groupBy === 'hour' ? 'hour' : null;
    if (!groupBy) return reply.code(400).send({ error: "groupBy hanya 'hour' atau 'day'" });
    const batasMs = groupBy === 'hour' ? 31 * 86_400_000 : 366 * 86_400_000;
    if (untilMs - sinceMs > batasMs) {
      return reply.code(400).send({ error: `Rentang maksimal ${groupBy === 'hour' ? '31 hari untuk groupBy=hour' : '366 hari untuk groupBy=day'}` });
    }
    if (q.scope === 'all' && user.role !== 'admin') {
      return reply.code(403).send({ error: 'scope=all khusus admin' });
    }
    if (q.sessionId) {
      const tolakS = tolakSesi(user, q.sessionId);
      if (tolakS) return reply.code(tolakS.code).send(tolakS.body);
    }
    const since = new Date(sinceMs).toISOString();
    const until = new Date(untilMs).toISOString();
    const hasil = statistikPesan({
      since,
      until,
      groupBy,
      sessionId: q.sessionId || undefined,
      filterUserId: q.scope === 'all' ? undefined : user.id,
    });
    return { since, until, groupBy, scope: q.scope === 'all' ? 'all' : 'user', ...hasil };
  });

  // ============ Webhooks ============
  // Pendaftaran, pengujian, dan riwayat pengiriman webhook pindah ke
  // `routes/webhook.ts`. Rute lama di sini hanya menyimpan konfigurasi dan
  // tidak pernah mengirim apa pun ke URL terdaftar.

  app.post('/api/v1/media/upload', { preHandler: requireAuth }, async (req, reply) => {
    try {
      await mkdir(MEDIA_DIR, { recursive: true });

      const contentType = String(req.headers['content-type'] || '');
      let buffer: Buffer;
      let declaredName = '';
      let declaredMime = contentType.split(';')[0].trim().toLowerCase();

      if (contentType.includes('application/json')) {
        const body = (req.body || {}) as { data?: string; base64?: string; mimeType?: string; fileName?: string };
        const raw = (body.data || body.base64 || '').replace(/^data:[^;]+;base64,/, '');
        if (!raw) return reply.code(400).send({ error: 'Field data/base64 wajib berisi konten berkas.' });
        buffer = Buffer.from(raw, 'base64');
        declaredName = body.fileName || '';
        declaredMime = (body.mimeType || '').toLowerCase();
      } else if (Buffer.isBuffer(req.body)) {
        buffer = req.body;
        const rawName = req.headers['x-file-name'];
        declaredName = typeof rawName === 'string' ? decodeURIComponent(rawName) : '';
      } else {
        return reply.code(415).send({
          error: 'Content-Type tidak didukung. Kirim berkas biner, atau JSON { data, mimeType, fileName }.',
        });
      }

      if (!buffer.length) return reply.code(400).send({ error: 'Berkas kosong.' });

      const ext = resolveMediaExtension(declaredName, declaredMime);
      const id = `${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}${ext}`;
      await writeFile(join(MEDIA_DIR, id), buffer);

      const meta = {
        originalName: declaredName || '',
        mimeType: declaredMime || '',
        uploadedAt: Date.now(),
      };
      await writeFile(join(MEDIA_DIR, `${id}.json`), JSON.stringify(meta));

      return reply.code(201).send({
        success: true,
        id,
        fileName: declaredName || undefined,
        url: mediaAbsoluteUrl(req as any, id),
        size: buffer.length,
        mimeType: declaredMime || undefined,
        expiresInMs: MEDIA_TTL_MS,
      });
    } catch (err: any) {
      req.log.error({ err }, 'media upload gagal');
      return reply.code(500).send({ error: err?.message || 'Gagal menyimpan berkas media.' });
    }
  });

  app.get('/api/v1/media/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!MEDIA_ID_PATTERN.test(id)) return reply.code(400).send({ error: 'ID media tidak valid.' });

    const filePath = join(MEDIA_DIR, id);
    // Pertahanan path traversal meski pola ID sudah ketat.
    if (!resolve(filePath).startsWith(resolve(MEDIA_DIR))) {
      return reply.code(400).send({ error: 'ID media tidak valid.' });
    }

    try {
      const info = await stat(filePath);
      if (!info.isFile()) throw new Error('bukan berkas');
      const ext = extname(id).toLowerCase();

      // Baca metadata unggahan lebih dulu: di sana tersimpan mimeType asli dari
      // klien. Ini yang membuat .jpeg tidak lagi jatuh ke application/octet-stream.
      let declaredMime = '';
      let originalName = '';
      try {
        const metaRaw = await readFile(join(MEDIA_DIR, `${id}.json`), 'utf-8');
        const meta = JSON.parse(metaRaw);
        declaredMime = meta?.mimeType || '';
        originalName = meta?.originalName || '';
      } catch {}

      const mime = resolveMediaMime(ext, declaredMime);
      reply.header('Content-Type', mime);
      reply.header('Content-Length', String(info.size));
      reply.header('Cache-Control', 'private, max-age=3600');

      // Jika ada metadata nama asli, kirim header Content-Disposition
      if (originalName) {
        const encoded = encodeURIComponent(originalName);
        reply.header('Content-Disposition', `inline; filename="${originalName.replace(/"/g, '')}"; filename*=UTF-8''${encoded}`);
      }

      return reply.send(createReadStream(filePath));
    } catch {
      return reply.code(404).send({ error: 'Media tidak ditemukan atau sudah dibersihkan.' });
    }
  });

  app.delete('/api/v1/media/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!MEDIA_ID_PATTERN.test(id)) return reply.code(400).send({ error: 'ID media tidak valid.' });
    try {
      await unlink(join(MEDIA_DIR, id));
      await unlink(join(MEDIA_DIR, `${id}.json`)).catch(() => {});
      return { success: true, deleted: id };
    } catch {
      return { success: false, message: 'Media sudah tidak ada.' };
    }
  });

  // Pembersih berkas media kedaluwarsa (berjalan tiap 30 menit, non-blocking).
  setInterval(() => {
    void (async () => {
      try {
        const { readdir } = await import('node:fs/promises');
        const entries = await readdir(MEDIA_DIR).catch(() => [] as string[]);
        const now = Date.now();
        let removed = 0;
        for (const name of entries) {
          const full = join(MEDIA_DIR, name);
          const info = await stat(full).catch(() => null);
          if (info?.isFile() && now - info.mtimeMs > MEDIA_TTL_MS) {
            await unlink(full).catch(() => {});
            await unlink(`${full}.json`).catch(() => {});
            removed++;
          }
        }
        if (removed > 0) app.log.info(`[media-gc] ${removed} berkas media kedaluwarsa dibersihkan`);
      } catch {
        /* pembersihan bersifat best-effort */
      }
    })();
  }, 30 * 60 * 1000).unref();
}
