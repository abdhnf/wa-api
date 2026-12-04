/**
 * Sesi WhatsApp dan kendali antrean: pasangkan, putuskan, anti-ban,
 * whitelist penerima kampanye, serta jeda/lanjut/batal per sesi dan per batch.
 *
 * Berkas ini tidak dijalankan sendiri: server.ts memanggil
 * daftarkanRuteSessions() saat menyusun aplikasi.
 */

import { validatePhoneFormat } from '../session-manager.js';
import { requireJwt, requireAuth, requireServiceKey } from '../auth.js';
import { db, getUserById, ringkasanBatch } from '../db.js';
import { tolakSesi, idSesiMilik, tolakBatch } from '../kepemilikan.js';
import { catatNilaiSebelum } from './konteks.js';
import { antiBanSettingsSchema, bypassKontakBaruSchema, kontakDikenalSchema, pindahAntreanSchema, parseBody } from './schemas.js';
import { normalisasiNomor } from '../phone.js';
import { engine, manager } from './konteks.js';
import type { FastifyInstance } from 'fastify';

export function daftarkanRuteSessions(app: FastifyInstance): void {
  // ============ Sessions ============
  app.get('/api/v1/sessions', { preHandler: requireAuth }, async (req) => {
    const user = (req as any).apiKeyUser;
    const filterUserId = (user && user.role === 'admin') ? undefined : user?.id;
    return { sessions: await manager.listSessions(filterUserId) };
  });

  app.get('/api/v1/sessions/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi((req as any).apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    try {
      const session = await manager.getSession(id);
      return { session };
    } catch {
      return reply.code(404).send({ error: 'Session tidak ditemukan' });
    }
  });

  // Status engine anti-ban session (warmup, rate limiter, timelock, circadian)
  //
  // Sebelumnya tanpa pemeriksaan kepemilikan: API key user mana pun bisa membaca
  // metrik sesi user lain, termasuk jumlah err463/err429 dan kontak diblokir.
  app.get('/api/v1/sessions/:id/metrics', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    return reply.send({ metrics: manager.metrics.getReport(id) });
  });

  // Laporan semua sesi sekaligus — wajib disaring, karena endpoint ini
  // mengembalikan seluruh tenant dalam satu respons.
  app.get('/api/v1/metrics', { preHandler: requireAuth }, async (req, reply) => {
    const semua = manager.metrics.getAllReports();
    const milik = idSesiMilik(req.apiKeyUser);
    if (!milik) return reply.send({ metrics: semua });
    return reply.send({ metrics: semua.filter((m) => milik.has(m.sessionId)) });
  });

  app.get('/api/v1/sessions/:id/antiban', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const status = manager.getAntiBanStatus(id);
    if (!status) return reply.code(404).send({ error: 'Session tidak ditemukan' });
    return { sessionId: id, antiBan: status };
  });

  // Update konfigurasi anti-ban per session (preset & custom tuning)
  app.put('/api/v1/sessions/:id/antiban', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const user = req.apiKeyUser;
    const body = (req.body || {}) as { preset?: string; config?: any };
    const preset = body.preset || 'balanced';

    // Catat nilai lama SEBELUM diubah, supaya audit bisa menjawab "dari apa ke
    // apa". Dibaca dari state engine, bukan dari DB: `updateAntiBanSettings`
    // memakai state yang sama, jadi yang dibandingkan adalah nilai yang benar-
    // benar sedang berlaku. Kegagalan pembacaan tidak boleh menggagalkan
    // permintaan — audit kurang lengkap lebih baik daripada permintaan gagal.
    try {
      const sebelum = manager.getAntiBanStatus(id);
      if (sebelum) {
        catatNilaiSebelum(req, {
          preset: sebelum.preset,
          ...(sebelum.currentConfig ? { config: sebelum.currentConfig } : {}),
        });
      }
    } catch {
      /* lanjut tanpa nilai lama */
    }

    // Proteksi Hak Akses Opsi A:
    // User biasa HANYA boleh memilih preset standar ('strict' | 'balanced' | 'broadcast').
    // Custom tuning (konfigurasi manual delay/sliding window mentah) hanya diizinkan untuk ADMIN.
    if (user && user.role !== 'admin') {
      if (preset === 'custom' || body.config) {
        return reply.code(403).send({
          error: 'Akses ditolak: Penyesuaian konfigurasi custom hanya dapat dilakukan oleh Admin. Anda hanya dapat memilih preset standar (Strict, Balanced, Broadcast).'
        });
      }
    }

    try {
      const updated = manager.updateAntiBanSettings(id, preset, body.config);
      return { success: true, sessionId: id, antiBan: updated };
    } catch (err: any) {
      return reply.code(500).send({ error: err.message || 'Gagal update setting anti-ban' });
    }
  });

  /**
   * Whitelist penerima kampanye (contactGraph).
   *
   * Penerima blast adalah kontak baru, jadi tanpa whitelist seluruh blast akan
   * tertahan handshake selama handshakeMinDelayMs. Endpoint ini mendaftarkan
   * pasangan (batchId, nomor) sehingga hanya penerima kampanye ITU yang lolos;
   * nomor yang sama di luar konteks batch tetap wajib handshake.
   *
   * GET    /sessions/:id/contact-graph/batch/:batchId  -> status whitelist batch
   * POST   /sessions/:id/contact-graph/batch           -> daftarkan penerima
   * DELETE /sessions/:id/contact-graph/batch/:batchId  -> cabut (semua / satu nomor)
   */
  app.get('/api/v1/sessions/:id/contact-graph/batch/:batchId', { preHandler: requireAuth }, async (req, reply) => {
    const { id, batchId } = req.params as { id: string; batchId: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const status = manager.getBatchApprovalStatus(id, batchId);
    return { sessionId: id, ...status };
  });

  app.post('/api/v1/sessions/:id/contact-graph/batch', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const body = (req.body || {}) as { batchId?: string; recipients?: string[] };
    if (!body.batchId) return reply.code(400).send({ error: 'batchId wajib diisi' });
    const recipients = Array.isArray(body.recipients) ? body.recipients : [];
    if (recipients.length === 0) return reply.code(400).send({ error: 'recipients wajib berisi minimal 1 nomor' });

    // Normalisasi WAJIB memakai validator yang sama dengan processQueue().
    // Implementasi terpisah pernah membuat '0813...' tersimpan sebagai
    // '0813...@s.whatsapp.net' sementara processQueue memakai '62813...' — approval
    // tidak akan pernah cocok dan blast tetap terblokir tanpa penjelasan.
    const jids: string[] = [];
    const invalid: string[] = [];
    for (const raw of recipients) {
      const r = String(raw).trim();
      if (!r) continue;
      if (r.includes('@')) { jids.push(r); continue; }
      const check = validatePhoneFormat(r);
      if (!check.valid) { invalid.push(r); continue; }
      jids.push(`${check.normalized}@s.whatsapp.net`);
    }

    if (jids.length === 0) {
      return reply.code(400).send({ error: 'Tidak ada nomor valid untuk didaftarkan', invalid });
    }

    const result = manager.approveBatchRecipients(id, body.batchId, jids);
    return { success: true, sessionId: id, batchId: body.batchId, ...result, invalid };
  });

  app.delete('/api/v1/sessions/:id/contact-graph/batch/:batchId', { preHandler: requireAuth }, async (req, reply) => {
    const { id, batchId } = req.params as { id: string; batchId: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const body = (req.body || {}) as { recipient?: string };
    let jid: string | undefined;
    if (body.recipient) {
      const r = String(body.recipient).trim();
      if (r.includes('@')) {
        jid = r;
      } else {
        // Validator yang sama dengan processQueue — lihat catatan di endpoint POST.
        const check = validatePhoneFormat(r);
        jid = check.valid ? `${check.normalized}@s.whatsapp.net` : undefined;
      }
    }

    const result = manager.revokeBatchApproval(id, batchId, jid);
    return { success: true, sessionId: id, batchId, ...result };
  });

  // Reset cooldown Reply Ratio (opsional per target JID atau semua kontak)
  app.post('/api/v1/sessions/:id/antiban/reset-cooldown', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const body = (req.body || {}) as { jid?: string };
    try {
      const replyRatioStats = manager.resetReplyRatioCooldown(id, body.jid);
      return { success: true, sessionId: id, replyRatio: replyRatioStats };
    } catch (err: any) {
      return reply.code(500).send({ error: err.message || 'Gagal reset cooldown' });
    }
  });

  /**
   * Setelan anti-ban ringkas untuk klien lain (wa-broadcast-dashboard):
   * preset, jam kirim, batas kirim, kuota kontak baru, rasio balasan, warm-up,
   * dan apa yang boleh diubah pemanggil. Status lengkap tetap di GET /antiban.
   */
  app.get('/api/v1/sessions/:id/antiban/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const settings = manager.getAntiBanSettings(id, { isAdmin: req.apiKeyUser?.role === 'admin' });
    if (!settings) return reply.code(404).send({ error: 'Session tidak ditemukan' });
    return settings;
  });

  /**
   * Ubah sebagian setelan anti-ban. Urutan: preset/config dulu, lalu jam kirim,
   * supaya jendela jam kirim khusus sesi tidak tertimpa preset.
   */
  app.patch('/api/v1/sessions/:id/antiban/settings', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const parsed = parseBody(antiBanSettingsSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const data = parsed.data;
    const isAdmin = req.apiKeyUser?.role === 'admin';

    if ((data.preset === 'custom' || data.config) && !isAdmin) {
      return reply.code(403).send({
        error: 'Akses ditolak: preset Custom dan penyetelan angka hanya untuk Admin. Pilih Strict, Balanced, atau Broadcast.',
      });
    }

    const sebelum = manager.getAntiBanSettings(id, { isAdmin });
    if (!sebelum) return reply.code(404).send({ error: 'Session tidak ditemukan' });
    catatNilaiSebelum(req, { preset: sebelum.preset, jamKirim: sebelum.jamKirim, kontakDitandai: sebelum.kontakDitandai.mode });

    try {
      if (data.config) {
        manager.updateAntiBanSettings(id, 'custom', data.config);
      } else if (data.preset) {
        manager.updateAntiBanSettings(id, data.preset);
      }
      if (data.jamKirim) {
        manager.setJamKirimSetelan(id, data.jamKirim);
      }
      if (data.kontakDitandai) {
        manager.setKontakDitandai(id, data.kontakDitandai);
      }
    } catch (err: any) {
      return reply.code(500).send({ error: err.message || 'Gagal mengubah setelan anti-ban' });
    }
    return { success: true, ...manager.getAntiBanSettings(id, { isAdmin }) };
  });

  /**
   * Status "dikenal" sejumlah nomor bagi sesi ini (maks 1000 per panggilan),
   * untuk pratinjau kampanye. Sumber: `inbox` (pernah mengirim pesan ke sesi
   * ini) atau `tctoken` (token kontak tepercaya WhatsApp). `riwayat: true` =
   * belum dikenal tetapi pernah delivered/read ≤ 90 hari. Token tidak pernah
   * dikembalikan. Nomor yang tidak valid dilaporkan di `tidakValid`.
   */
  app.post('/api/v1/sessions/:id/kontak-dikenal', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const parsed = parseBody(kontakDikenalSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });

    const tidakValid: string[] = [];
    const unik = new Set<string>();
    for (const n of parsed.data.nomor) {
      const norm = normalisasiNomor(n);
      if (norm) unik.add(norm);
      else tidakValid.push(n);
    }
    const { tokenDiperiksa, hasil } = await manager.cekKontakDikenal(id, [...unik]);
    const ringkasan = {
      total: hasil.length,
      dikenal: hasil.filter((h) => h.dikenal).length,
      inbox: hasil.filter((h) => h.sumber === 'inbox').length,
      tctoken: hasil.filter((h) => h.sumber === 'tctoken').length,
      baru: hasil.filter((h) => !h.dikenal).length,
      // Bagian dari `baru` yang pernah delivered/read ≤ 90 hari (kuota ×3, bukan bebas).
      riwayat: hasil.filter((h) => h.riwayat).length,
    };
    return { sessionId: id, tokenDiperiksa, ringkasan, hasil, tidakValid };
  });

  /**
   * Bypass jam kirim blast per sesi. Pemilik sesi boleh mengubahnya, sama
   * seperti memilih preset: ini satu sakelar, bukan penyetelan angka mentah.
   * Guard lain (kuota, kontak baru, warm-up, risiko) tetap berlaku.
   */
  app.put('/api/v1/sessions/:id/antiban/jam-kirim-bypass', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const body = (req.body || {}) as { enabled?: unknown };
    if (typeof body.enabled !== 'boolean') {
      return reply.code(400).send({ error: 'Field enabled (boolean) wajib diisi' });
    }
    const sebelum = manager.getAntiBanStatus(id);
    if (!sebelum) return reply.code(404).send({ error: 'Session tidak ditemukan' });
    catatNilaiSebelum(req, { jamKirimBypass: sebelum.jamKirim.bypass });

    const antiBan = manager.setJamKirimBypass(id, body.enabled);
    return { success: true, sessionId: id, antiBan };
  });

  /**
   * Bypass darurat kuota kontak baru, berbatas waktu (1-24 jam), untuk semua
   * pesan sesi atau satu kampanye. Pemilik sesi boleh, sama seperti bypass jam
   * kirim. Tidak melewati lonjakan blokir, awal warm-up, dan 463/475.
   */
  app.put('/api/v1/sessions/:id/antiban/kontak-baru-bypass', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);

    const parsed = parseBody(bypassKontakBaruSchema, req.body || {});
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const d = parsed.data;
    if (d.enabled && d.batchId) {
      const tolakB = tolakBatch(req.apiKeyUser, d.batchId);
      if (tolakB) return reply.code(tolakB.code).send(tolakB.body);
    }

    const sebelum = manager.getAntiBanStatus(id);
    if (!sebelum) return reply.code(404).send({ error: 'Session tidak ditemukan' });
    catatNilaiSebelum(req, { kontakBaruBypass: manager.statusBypassKontakBaru(id) });

    const user = req.apiKeyUser!;
    const antiBan = manager.setKontakBaruBypass(id, {
      aktif: d.enabled,
      jam: d.jam,
      batchId: d.batchId ?? null,
      alasan: d.alasan ?? null,
      oleh: { id: user.id, name: user.name ?? null },
    });
    return { success: true, sessionId: id, bypass: manager.statusBypassKontakBaru(id), antiBan };
  });

  app.post('/api/v1/sessions', { preHandler: requireAuth }, async (req, reply) => {
    const user = req.apiKeyUser!;
    const body = (req.body || {}) as { name?: string; phone?: string; numberProfile?: 'fresh' | 'mature' };
    const id = `sess-${Date.now().toString(36)}`;
    const { qr, session } = await manager.startPairing(id, body.name || 'New Session', body.phone || '62xxx', user.id, body.numberProfile);
    return reply.code(201).send({ success: true, sessionId: id, qr, session });
  });

  // Rename atau ganti profile session (tanpa putus koneksi)
  //
  // Sebelumnya tanpa pemeriksaan kepemilikan: user mana pun bisa mengganti nama
  // sesi orang lain, atau memindahkan profilnya ke 'fresh' — yang menyalakan
  // warm-up dan memperlambat pengiriman sesi itu.
  app.patch('/api/v1/sessions/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const body = (req.body || {}) as { name?: string; numberProfile?: 'fresh' | 'mature' };

    if (!body.name && !body.numberProfile) {
      return reply.code(400).send({ error: 'Parameter name atau numberProfile harus disertakan' });
    }

    try {
      let session;
      if (body.name && body.name.trim()) {
        session = await manager.renameSession(id, body.name.trim());
      }
      if (body.numberProfile && (body.numberProfile === 'fresh' || body.numberProfile === 'mature')) {
        session = await manager.updateSessionProfile(id, body.numberProfile);
      }
      return { success: true, session };
    } catch (err: any) {
      return reply.code(404).send({ error: err.message || 'Session tidak ditemukan' });
    }
  });

  // Kelima endpoint di bawah menyentuh sesi secara langsung dan sebelumnya
  // tanpa pemeriksaan kepemilikan sama sekali. Yang paling merusak:
  // `DELETE /sessions/:id` menghapus sesi user lain, `POST /pair` memutus
  // autentikasi lama dan menggantinya dengan QR baru, dan `POST /reconnect`
  // memaksa sambung ulang. Semuanya bisa dipanggil dengan API key siapa pun.
  app.post('/api/v1/sessions/:id/logout', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    await manager.logout(id);
    return { success: true };
  });

  app.post('/api/v1/sessions/:id/reconnect', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const session = await manager.reconnect(id);
    return { success: true, session };
  });

  // Re-pair (putuskan auth lama & request QR code baru untuk session yang sama)
  app.post('/api/v1/sessions/:id/pair', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const body = (req.body || {}) as { name?: string; phone?: string };
    try {
      const { qr, session } = await manager.startPairing(id, body.name || id, body.phone || '62xxx');
      return reply.send({ success: true, sessionId: id, qr, session });
    } catch (err: any) {
      return reply.code(500).send({ error: err.message || 'Gagal generate QR' });
    }
  });

  app.delete('/api/v1/sessions/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    await manager.delete(id);
    return { success: true };
  });

  // QR polling: client panggil setelah POST /sessions untuk ambil QR yang muncul.
  //
  // Rute ini memakai `requireJwt`, yang hanya memverifikasi token dan TIDAK
  // mengisi `req.apiKeyUser`. Akibatnya sebelum perubahan ini rute ini tidak
  // punya identitas pemanggil sama sekali, sehingga pemeriksaan kepemilikan
  // tidak mungkin dilakukan — siapa pun yang punya JWT valid bisa mengambil QR
  // sesi mana pun, dan QR itu cukup untuk memindahkan sesi ke perangkat lain.
  // Karena itu identitas diambil dari `req.user.id` lewat `getUserById`.
  app.get('/api/v1/sessions/:id/qr', { preHandler: requireJwt }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const pemanggil = getUserById((req.user as any)?.id);
    const tolak = tolakSesi(pemanggil, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const engineAny = engine as any;
    if (typeof engineAny.getPendingQr !== 'function') {
      return reply.code(400).send({ error: 'QR tidak tersedia' });
    }
    const qr = await engineAny.getPendingQr(id);
    if (!qr) return reply.code(404).send({ error: 'QR belum muncul / sudah kedaluwarsa' });
    return { qr };
  });

  // ============ Queue Control Endpoints (Pause / Resume / Status) ============
  //
  // Keempat endpoint ini sebelumnya hanya memakai `requireAuth`. Tiga di
  // antaranya MENULIS: user mana pun bisa menghentikan antrean sesi user lain,
  // atau membatalkan seluruh pesan yang sedang menunggu di sesi itu. Satu
  // di antaranya membaca status antrean (termasuk jumlah tertunda).
  app.get('/api/v1/sessions/:id/queue/status', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    return manager.getQueueStatus(id);
  });

  app.post('/api/v1/sessions/:id/queue/pause', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    // `semua: true` ikut menahan antrean prioritas (balasan chatbot & inbox).
    const body = (req.body || {}) as { reason?: string; semua?: boolean };
    const res = manager.pauseQueue(id, body.reason || 'Dijeda manual oleh pengguna', {
      manual: true,
      semua: body.semua === true,
    });
    return reply.send(res);
  });

  app.post('/api/v1/sessions/:id/queue/resume', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    // manual: operator yang melanjutkan saat risiko critical dianggap sudah
    // meninjau risikonya (lihat SessionManager.resumeQueue).
    const res = manager.resumeQueue(id, { manual: true });
    return reply.send(res);
  });

  app.post('/api/v1/sessions/:id/queue/clear', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const tolak = tolakSesi(req.apiKeyUser, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const body = (req.body || {}) as { reason?: string; batchId?: string; semua?: boolean };
    const res = manager.clearQueue(id, body.reason || 'Dibatalkan oleh pengguna', body.batchId, body.semua === true);
    return reply.send(res);
  });

  // Tindakan darurat saat sesi terputus: pindahkan antrean blast ke sesi lain
  // SEKARANG, tanpa menunggu pindah otomatis. Antrean prioritas (balasan
  // chatbot/operator) tidak ikut. Guard anti-ban sesi tujuan tetap berlaku.
  app.post('/api/v1/sessions/:id/queue/move', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const user = req.apiKeyUser!;
    const tolak = tolakSesi(user, id);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const parsed = parseBody(pindahAntreanSchema, req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    const { targetSessionId, batchId } = parsed.data;
    if (targetSessionId === id) {
      return reply.code(400).send({ error: 'Sesi tujuan sama dengan sesi asal.' });
    }
    if (targetSessionId !== 'auto') {
      const tolakTujuan = tolakSesi(user, targetSessionId);
      if (tolakTujuan) return reply.code(tolakTujuan.code).send(tolakTujuan.body);
    }
    if (batchId) {
      const tolakB = tolakBatch(user, batchId);
      if (tolakB) return reply.code(tolakB.code).send(tolakB.body);
    }
    try {
      const hasil = await manager.pindahkanAntrean(id, {
        tujuan: targetSessionId,
        sebab: 'manual',
        userId: user.id,
        role: user.role,
        batchId: batchId ?? undefined,
      });
      return reply.send({ success: true, ...hasil, status: manager.getQueueStatus(id) });
    } catch (err: any) {
      return reply.code(409).send({ error: err?.message || 'Gagal memindahkan antrean' });
    }
  });

  // ============ Batch Queue Controls (Jeda, Lanjut, dan Batalkan Per Kampanye/Batch) ============


  app.get('/api/v1/batches/:batchId/status', { preHandler: requireAuth }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const tolak = tolakBatch(req.apiKeyUser, batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    return reply.send(manager.isBatchPaused(batchId));
  });

  // Ringkasan satu kampanye untuk polling dashboard: hitungan per status dari
  // SQL atas seluruh pesan batch, daftar penerima tanpa payload (maks. 5.000),
  // dan status jeda batch. Satu poll per kampanye, bukan per halaman tabel.
  app.get('/api/v1/batches/:batchId/summary', { preHandler: requireAuth }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const user = req.apiKeyUser!;
    const tolak = tolakBatch(user, batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const ringkasan = ringkasanBatch(batchId, user.role === 'admin' ? undefined : user.id);
    const jeda = manager.isBatchPaused(batchId);
    // Blast Auto-Rotate tersebar di beberapa sesi: daftar sesi putus yang
    // masih memegang pesan blast ini, untuk banner di dashboard.
    return reply.send({
      ...ringkasan,
      isPaused: jeda.isPaused,
      pauseReason: jeda.reason ?? null,
      sesiTertahan: manager.sesiTertahanUntukBatch(batchId),
    });
  });

  // Versi layanan (kunci baca-saja SERVICE_READ_KEY) untuk sinkron server
  // dashboard. `ownerUserId` = pemilik batch menurut baris pesan pertamanya;
  // pemanggil WAJIB mencocokkannya dengan pemilik broadcast di sisinya sebelum
  // memakai hasilnya, supaya batchId yang salah tidak menimpa broadcast lain.
  app.get('/api/v1/service/batches/:batchId/summary', { preHandler: requireServiceKey }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const ringkasan = ringkasanBatch(batchId);
    const jeda = manager.isBatchPaused(batchId);
    const pemilik = db.prepare('SELECT user_id FROM messages WHERE batch_id = ? LIMIT 1').get(batchId) as
      | { user_id?: string | null }
      | undefined;
    return reply.send({
      ...ringkasan,
      ownerUserId: pemilik?.user_id ?? null,
      isPaused: jeda.isPaused,
      pauseReason: jeda.reason ?? null,
    });
  });

  app.post('/api/v1/batches/:batchId/pause', { preHandler: requireAuth }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const tolak = tolakBatch(req.apiKeyUser, batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const body = (req.body || {}) as { reason?: string };
    const res = manager.pauseBatch(batchId, body.reason || 'Kampanye dijeda oleh pengguna');
    return reply.send(res);
  });

  app.post('/api/v1/batches/:batchId/resume', { preHandler: requireAuth }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const tolak = tolakBatch(req.apiKeyUser, batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const res = manager.resumeBatch(batchId);
    return reply.send(res);
  });

  app.post('/api/v1/batches/:batchId/clear', { preHandler: requireAuth }, async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    const tolak = tolakBatch(req.apiKeyUser, batchId);
    if (tolak) return reply.code(tolak.code).send(tolak.body);
    const body = (req.body || {}) as { reason?: string };
    const res = manager.clearBatch(batchId, body.reason || 'Kampanye dibatalkan oleh pengguna');
    return reply.send(res);
  });
}
