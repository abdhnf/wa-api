
export function validatePhoneFormat(phone: string): { valid: boolean; normalized: string; reason?: string } {
  if (!phone) return { valid: false, normalized: '', reason: 'Nomor telepon tujuan kosong' };
  let clean = phone.replace(/\D/g, '');
  if (clean.startsWith('0')) {
    clean = '62' + clean.slice(1);
  }
  if (clean.length < 10 || clean.length > 16) {
    return { valid: false, normalized: clean, reason: `Panjang nomor tidak valid (${clean.length} digit, syarat: 10-16 digit)` };
  }
  return { valid: true, normalized: clean };
}

import { config } from './config.js';
import { upsertSession, insertMessage, updateMessageStatus, getMessageById, listSessions as dbListSessions, getAntiBanState, saveAntiBanState, getSessionAntiBanSettings, saveSessionAntiBanSettings, getSetting, getUserSetting, getLastSessionForRecipient, resetStuckMessages, getPendingMessages, updateSessionProfile, loadQueuePauseState, saveQueuePauseState, type PersistedPauseEntry, listLidMappings, upsertLidMappings, pruneLidMappings, setSessionHealth, countMessagesByStatus, kembalikanKeAntrean, pindahkanPesanKeSesi, getUserById, listNomorPernahMenghubungi, getCekNomor, simpanCekNomor, isOptedOut, getJamKirimSetelan, simpanJamKirimSetelan, type SetelanJamKirim, getKontakDitandai, simpanKontakDitandai, getBypassKontakBaru, simpanBypassKontakBaru, type BypassKontakBaru, terakhirTerkirimKe, hitungPenerimaBerriwayat, HARI_RIWAYAT_KIRIM } from './db.js';
import { RateLimiter, WarmUp, TimelockGuard, PresenceChoreographer, bagiAnggaranJeda, ReconnectThrottle, BanRecoveryOrchestrator, ReplyRatioGuard, ContactGraphWarmer, KontakBaruGuard, DEFAULT_ANTIBAN_CONFIG, DEFAULT_CONTACT_GRAPH_CONFIG, DEFAULT_KONTAK_BARU_CONFIG, ANTIBAN_PRESETS, msSampaiJamKirim, KALI_DITANDAI, type AntiBanPreset, type AntiBanState, type ModeKontakDitandai, type SumberDikenal } from './antiban.js';
import { ZONA_JAM_KIRIM } from './antiban/03-util.js';
import { LidResolver, type LidMode } from './lid-resolver.js';
import { HealthMonitor } from './health.js';
import { recordGuardDecision, evaluateGuard, hashRecipient, getSessionAntiBanPreset } from './antiban-decision-log.js';
import type { OutboundMessage, SessionInfo, QueueSessionStatus, KoneksiAntrean, HasilPindahAntrean } from './types.js';
import type { WhatsAppEngine } from './engine/WhatsAppEngine.js';
import { DeliveryMetrics, type SessionMetricsReport } from './metrics.js';

/** Status yang boleh di-Retry: pesan yang tidak pernah sampai dan tidak lagi di antrean. */
const STATUS_BISA_RETRY = new Set(['failed', 'invalid_number', 'not_registered', 'cancelled']);
/** Status pesan yang belum keluar ke WhatsApp. */
const STATUS_MENUNGGU = new Set(['queued', 'pending']);
/** Status pesan yang sedang dikerjakan loop (cek nomor lalu pacing) dan masih bisa ditarik. */
const STATUS_DAPAT_DIBATALKAN_SAAT_JALAN = new Set([...STATUS_MENUNGGU, 'pacing']);

/**
 * Prioritas yang benar-benar dipakai antrean. Pesan ber-`batchId` adalah bagian
 * kampanye blast, jadi selalu `normal`: jalur prioritas tidak melewati guard
 * blast (jam kirim, warm-up, anggaran kontak baru) dan tidak ikut jeda sesi.
 * Ditegakkan di sini, bukan di tiap rute, supaya `/messages/send`, retry, dan
 * pemulihan antrean saat restart tidak bisa menjadi celah.
 */
/** Lama maksimum bypass darurat kuota kontak baru. */
export const MAKS_JAM_BYPASS_KONTAK_BARU = 24;

/** Pesan yang dikembalikan ke antrean karena sesi putus lebih dari ini dianggap gagal. */
export const MAKS_KEMBALI_KARENA_PUTUS = 3;
/** Antrean yang tertahan sesi putus selama ini memicu notifikasi `queue.stalled`. */
export const BATAS_TERTAHAN_PUTUS_MS = 30 * 60_000;

/**
 * Error engine yang PASTI terjadi sebelum pesan dikirim ke jaringan: aman
 * dikembalikan ke antrean dan dikirim lagi setelah sesi tersambung.
 */
const ERR_BELUM_TERKIRIM = /belum connect|tidak aktif|belum tersambung/i;
/**
 * Error saat koneksi putus DI TENGAH pengiriman: pesan mungkin sudah sampai.
 * Tidak dikirim ulang otomatis supaya penerima tidak mendapat pesan dobel.
 */
const ERR_STATUS_TIDAK_PASTI = /connection (closed|terminated|lost)|timed out|stream errored|socket hang up|ECONNRESET|EPIPE/i;

/** Info antrean tertahan untuk notifikasi (webhook `queue.stalled` + email). */
export interface InfoAntreanTertahan {
  sessionId: string;
  koneksi: KoneksiAntrean;
  menunggu: number;
  menungguPrioritas: number;
  batchIds: string[];
}

/** Opsi `pindahkanAntrean`. */
export interface OpsiPindahAntrean {
  /** ID sesi tujuan, atau `'auto'` = dipilih per pesan lewat aturan Auto-Rotate (pool, sticky, strategi). */
  tujuan: string;
  sebab: 'auto' | 'manual';
  /** Pemanggil (untuk Auto-Rotate: pool & sesi yang boleh dipakai). Default: pemilik pesan. */
  userId?: string;
  role?: string;
  /** Hanya pesan dari blast ini. */
  batchId?: string;
  /** Hanya satu pesan (dipakai `pindahTertunda`). */
  hanyaId?: string;
}

/** Jeda antar percobaan pindah otomatis bila tidak ada sesi tujuan yang sehat. */
const JEDA_ULANG_PINDAH_OTOMATIS_MS = 5 * 60_000;

function prioritasEfektif(m: { priority?: string; batchId?: string }): 'high' | 'normal' {
  return m.priority === 'high' && !m.batchId ? 'high' : 'normal';
}

/**
 * SessionManager: orchestrator tiap session WhatsApp.
 * - Queue per session (FIFO) + anti-ban engine (RateLimiter, WarmUp, TimelockGuard, PresenceChoreographer)
 * - State anti-ban persist ke SQLite per session
 */
/** Preset yang boleh menjadi dasar Custom. */
const PRESET_DASAR = ['strict', 'balanced', 'broadcast'] as const;
type IdPresetDasar = (typeof PRESET_DASAR)[number];
const isPresetDasar = (v: unknown): v is IdPresetDasar => typeof v === 'string' && (PRESET_DASAR as readonly string[]).includes(v);

/**
 * Preset yang menjadi dasar merge config sesi.
 *
 * Custom memakai `config.basePreset`. Dulu Custom selalu jatuh ke Balanced
 * (`ANTIBAN_PRESETS[preset] || balanced`), sehingga field yang tidak diisi —
 * mis. `kontakBaru.rasioMenahan`, `rateLimiter.distraction` — diam-diam ikut
 * Balanced (insiden prod 2 Des 2026: 200/hari menjadi 50). Custom lama tanpa
 * basePreset tetap Balanced supaya perilakunya tidak berubah diam-diam;
 * `lama: true` dipakai panel untuk memperingatkan operator.
 */
function presetDasar(preset: string, config: any): { preset: AntiBanPreset; id: IdPresetDasar; lama: boolean } {
  if (preset === 'custom') {
    const id = config?.basePreset;
    if (isPresetDasar(id)) return { preset: ANTIBAN_PRESETS[id], id, lama: false };
    return { preset: ANTIBAN_PRESETS.balanced, id: 'balanced', lama: true };
  }
  if (isPresetDasar(preset)) return { preset: ANTIBAN_PRESETS[preset], id: preset, lama: false };
  return { preset: ANTIBAN_PRESETS.balanced, id: 'balanced', lama: false };
}

export class SessionManager {
  private engine: WhatsAppEngine;
  private priorityQueues = new Map<string, OutboundMessage[]>();
  private normalQueues = new Map<string, OutboundMessage[]>();
  private pausedSessions = new Map<string, PersistedPauseEntry>();
  /**
   * Pesan satuan (tanpa batchId) yang lolos di luar jam kirim, per sesi:
   * id pesan -> waktu lolos. Dipakai untuk batas per jam. Sengaja hanya di
   * memori: restart paling buruk memberi satu jam kuota baru.
   */
  private pesanSatuanLuarJam = new Map<string, Map<string, number>>();
  private pausedBatches = new Map<string, PersistedPauseEntry>();
  private lastServedBatchPerSession = new Map<string, string>();
  /** Timer auto-resume per sesi: antrean yang dijeda otomatis dibuka lagi saat blokir lewat. */
  private autoResumeTimers = new Map<string, NodeJS.Timeout>();
  private autoResumeWaitMs = new Map<string, number>();
  private processing = new Set<string>();
  /** Pesan yang di-Start satuan: boleh lewat walau sesi/batch-nya dijeda. Guard anti-ban tetap berlaku. */
  private dipaksaJalan = new Set<string>();
  /** Pesan yang sedang dikerjakan loop pengiriman per sesi (pacing/mengetik). */
  private sedangDiproses = new Map<string, { id: string; prioritas: boolean }>();
  /**
   * Pesan yang dibatalkan saat sedang dikerjakan loop (cek nomor/pacing), beserta
   * alasannya. Dicek tepat sebelum dikirim; status `cancelled` ditegaskan ulang
   * karena loop bisa menimpanya menjadi `pacing` sesudah pembatalan.
   */
  private dibatalkanSaatJalan = new Map<string, string>();
  /**
   * Catatan putus per sesi, dari awal putus sampai tersambung lagi. Dipakai
   * status antrean (banner "tertahan karena sesi terputus") dan notifikasi.
   */
  private koneksiPutus = new Map<string, KoneksiAntrean & { sudahDiberitahu: boolean }>();
  /** Timer "lanjutkan antrean setelah koneksi stabil" per sesi. */
  private timerLanjutReconnect = new Map<string, ReturnType<typeof setTimeout>>();
  /** Berapa kali pesan dikembalikan ke antrean karena sesi putus (id pesan -> jumlah). */
  private kembaliKarenaPutus = new Map<string, number>();
  private timerPenjagaAntrean: ReturnType<typeof setInterval> | null = null;
  /**
   * Jeda setelah tersambung sebelum antrean dilanjutkan. Koneksi WhatsApp
   * sering membuka lalu menutup lagi dalam hitungan detik; menunggu sebentar
   * mencegah pesan diambil lalu dikembalikan berulang kali.
   */
  jedaStabilReconnectMs = 15_000;
  /** Dipanggil sekali per kejadian saat antrean tertahan sesi putus (lihat konteks.ts). */
  onAntreanTertahan: ((info: InfoAntreanTertahan) => void) | null = null;
  /** Dipanggil tiap kali antrean dipindah ke sesi lain (webhook `queue.moved`). */
  onAntreanDipindah: ((hasil: HasilPindahAntrean) => void) | null = null;
  /**
   * Pesan yang sedang dikerjakan loop saat antreannya dipindah: ikut dipindah
   * begitu loop mengembalikannya ke antrean karena sesi putus.
   */
  private pindahTertunda = new Map<string, OpsiPindahAntrean>();
  /** Setelah percobaan pindah otomatis gagal (tidak ada sesi sehat), coba lagi setelah waktu ini. */
  private pindahOtomatisDitundaSampai = new Map<string, number>();
  private antiban = new Map<string, {
    rateLimiter: RateLimiter;
    warmup: WarmUp;
    timelock: TimelockGuard;
    presence: PresenceChoreographer;
    reconnect: ReconnectThrottle;
    recovery: BanRecoveryOrchestrator;
    replyRatio: ReplyRatioGuard;
    contactGraph: ContactGraphWarmer;
    kontakBaru: KontakBaruGuard;
    /** Batas kontak baru untuk pesan tanpa opt-in (preset broadcast). */
    batasTanpaOptIn?: { maxPerHari: number; maxPerJam: number };
  }>();
  /**
   * Batas waktu operator "menerima risiko" setelah melanjutkan antrean manual
   * saat skor risiko critical. Tanpa ini, antrean yang dilanjutkan langsung
   * dijeda lagi oleh guard yang sama dan tidak ada cara meneruskannya.
   */
  private healthDiakuiSampai = new Map<string, number>();
  /** Timer presence offline per sesi (lihat tandaiAktif). */
  private onlineTimers = new Map<string, NodeJS.Timeout>();

  /**
   * LID resolver — satu instance GLOBAL, bukan per session.
   * Alasan: mapping LID<->PN adalah fakta tentang kontak, bukan tentang sesi.
   * Dua sesi yang menghubungi nomor yang sama harus berbagi mapping yang sama,
   * supaya hasil belajar sesi A langsung berguna untuk sesi B.
   */
  private lidResolver: LidResolver | null = null;

  /** Health monitor per session — skor risiko terpisah tiap nomor. */
  private health = new Map<string, HealthMonitor>();

  /** Cache nama JID yang sudah dilaporkan, supaya log mode 'log' tidak spam. */
  private lidLoggedJids = new Set<string>();

  constructor(engine: WhatsAppEngine) {
    this.engine = engine;
  }

  /**
   * Resolver LID global, di-hydrate sekali dari SQLite.
   * Default mode 'log': belajar dan laporkan, tapi JID yang dipakai kirim
   * TIDAK diubah — lihat catatan rollout di lid-resolver.ts.
   */
  getLidResolver(): LidResolver {
    if (this.lidResolver) return this.lidResolver;

    const mode = (process.env.WA_LID_RESOLVER_MODE as LidMode) || 'log';
    const resolver = new LidResolver({
      mode,
      onResolveChange: (from, to) => {
        if (this.lidLoggedJids.has(from)) return;
        this.lidLoggedJids.add(from);
        console.log(`[lid:${mode}] ${from} -> ${to}`);
      },
    });

    // Hydrate dari SQLite. Gagal hydrate tidak boleh menjatuhkan boot.
    try {
      const rows = listLidMappings();
      const loaded = resolver.hydrateSync(rows.map((r) => ({
        lid: r.lid,
        pn: r.pn,
        phone: r.phone ?? undefined,
        learnedAt: r.learned_at,
        seenCount: r.seen_count,
      })));
      console.log(`[lid] Resolver siap — mode=${mode}, ${loaded} mapping dimuat dari DB`);
    } catch (e) {
      console.warn('[lid] Gagal hydrate mapping dari DB, mulai dari kosong:', e);
    }

    // Persistensi: flush berkala, bukan tiap learn, supaya tidak membanjiri SQLite.
    setInterval(() => {
      try {
        const dirty = resolver.drainDirty();
        if (dirty.length === 0) return;
        upsertLidMappings(dirty.map((m) => ({
          lid: m.lid,
          pn: m.pn,
          phone: m.phone ?? null,
          learned_at: m.learnedAt,
          seen_count: m.seenCount,
        })));
        pruneLidMappings(10_000);
      } catch (e) {
        console.warn('[lid] Gagal flush mapping ke DB:', e);
      }
    }, 30_000).unref?.();

    this.lidResolver = resolver;
    return resolver;
  }

  /**
   * Pelajari pasangan LID<->PN dari key sebuah pesan.
   * Baileys menaruh bentuk alternatif di `remoteJidAlt` / `participantAlt`.
   */
  learnLidFromMessageKey(key: any): number {
    if (!key) return 0;
    const resolver = this.getLidResolver();
    let learned = 0;

    // Pesan masuk: remoteJid = pengirim, participantAlt = bentuk alternatif
    learned += resolver.learnFromMessageKey({
      remoteJid: key.remoteJid,
      remoteJidAlt: key.remoteJidAlt,
      participant: key.participant,
      participantAlt: key.participantAlt,
    });

    return learned;
  }

  /** Pelajari pasangan LID<->PN dari metadata grup (sumber mapping terkaya). */
  learnLidFromGroupMetadata(participants: any[]): number {
    if (!Array.isArray(participants) || participants.length === 0) return 0;
    return this.getLidResolver().learnFromGroupMetadata(participants);
  }

  /** Health monitor per session, dibuat malas. */
  getHealth(sessionId: string): HealthMonitor {
    let h = this.health.get(sessionId);
    if (h) return h;

    h = new HealthMonitor({
      onRiskChange: (status) => {
        console.log(
          `[health:${sessionId}] Risiko ${status.risk.toUpperCase()} (skor ${status.score}) — ${status.reasons[0]}`,
        );
        this.persistHealth(sessionId, h!);
      },
    });

    // Rehydrate skor dari DB supaya tidak reset ke 0 tiap restart proses.
    try {
      const row = dbListSessions().find((s: SessionInfo) => s.id === sessionId);
      const prevScore = row?.riskScore;
      if (typeof prevScore === 'number' && prevScore > 0) {
        h.seedScore(prevScore);
      }
    } catch {}

    this.health.set(sessionId, h);
    return h;
  }

  /** Tulis skor risiko ke kolom yang sudah ada di tabel sessions. */
  persistHealth(sessionId: string, h?: HealthMonitor): void {
    const monitor = h || this.health.get(sessionId);
    if (!monitor) return;
    try {
      const status = monitor.getStatus();
      setSessionHealth(sessionId, status.score, JSON.stringify({
        risk: status.risk,
        reasons: status.reasons,
        recommendation: status.recommendation,
        stats: status.stats,
      }));
    } catch (e) {
      console.warn(`[health:${sessionId}] Gagal persist skor risiko:`, e);
    }
  }

  /** Catat event kesehatan dari disconnect socket. */
  recordDisconnectHealth(sessionId: string, reason?: string): void {
    this.getHealth(sessionId).recordDisconnect(reason ?? 'unknown');
    this.persistHealth(sessionId);
  }

  /** Catat event kesehatan dari pesan yang gagal terkirim. */
  recordMessageFailedHealth(sessionId: string, reason?: string): void {
    this.getHealth(sessionId).recordMessageFailed(reason);
    this.persistHealth(sessionId);
  }

  /** Load / init anti-ban state per session dari SQLite */
  private getAntiBan(sessionId: string) {
    let ab = this.antiban.get(sessionId);
    if (ab) return ab;

    let cfg = { ...DEFAULT_ANTIBAN_CONFIG, ...config.antiBan };
    const sessionSettings = getSessionAntiBanSettings(sessionId);
    const activePreset = presetDasar(sessionSettings.preset, sessionSettings.config).preset;

    // Cek profil nomor dari database
    const dbSession = dbListSessions().find((s: SessionInfo) => s.id === sessionId);
    const isMature = dbSession ? dbSession.numberProfile !== 'fresh' : true;

    if (activePreset && activePreset.rateLimiter) {
      cfg = { ...cfg, ...activePreset.rateLimiter };
    }
    if (sessionSettings.config?.rateLimiter) {
      cfg = { ...cfg, ...sessionSettings.config.rateLimiter };
    }

    let state: AntiBanState | null = null;
    try {
      const raw = getAntiBanState(sessionId);
      if (raw) state = JSON.parse(raw) as AntiBanState;
    } catch (e) {
      console.warn(`[session:${sessionId}] antiban_state korup, reset:`, e);
    }

    // Preset + override custom untuk contact graph. Sebelumnya guard ini selalu
    // menerima `cfg` (AntiBanConfig) yang tidak punya field contactGraph sama
    // sekali, sehingga isinya selalu jatuh ke default dan perubahan dibuang.
    let contactGraphConfig = activePreset?.contactGraph || {};
    if (sessionSettings.config?.contactGraph) {
      contactGraphConfig = { ...contactGraphConfig, ...sessionSettings.config.contactGraph };
    }

    let replyRatioConfig = activePreset ? activePreset.replyRatio : {};
    if (sessionSettings.config?.replyRatio) {
      replyRatioConfig = { ...replyRatioConfig, ...sessionSettings.config.replyRatio };
    }

    let kontakBaruConfig = { ...DEFAULT_KONTAK_BARU_CONFIG, ...(activePreset?.kontakBaru || {}) };
    if (sessionSettings.config?.kontakBaru) {
      kontakBaruConfig = { ...kontakBaruConfig, ...sessionSettings.config.kontakBaru };
    }

    if (state) this.migrasiKunciLid(state);

    ab = {
      rateLimiter: new RateLimiter(cfg),
      warmup: new WarmUp(cfg, state?.warmup, isMature),
      timelock: new TimelockGuard(cfg, state?.timelock),
      presence: new PresenceChoreographer(cfg),
      reconnect: new ReconnectThrottle(cfg),
      recovery: new BanRecoveryOrchestrator(cfg),
      replyRatio: new ReplyRatioGuard(replyRatioConfig),
      contactGraph: new ContactGraphWarmer(contactGraphConfig),
      kontakBaru: new KontakBaruGuard(kontakBaruConfig),
      batasTanpaOptIn: activePreset?.kontakBaruTanpaOptIn,
    };
    if (state?.rateLimiter) {
      // restore sliding window & known chats
      try {
        ab.rateLimiter.restore(state.rateLimiter);
      } catch {}
    }
    if (state?.reconnect) {
      try { ab.reconnect.restoreState(state.reconnect); } catch {}
    }
    if (state?.recovery) {
      try { ab.recovery.restoreState(state.recovery); } catch {}
    }
    if (state?.replyRatio) {
      try { ab.replyRatio.restoreState(state.replyRatio); } catch {}
    }
    if (state?.contactGraph) {
      try { ab.contactGraph.restoreState(state.contactGraph); } catch {}
    }
    if (state?.kontakBaru) {
      try { ab.kontakBaru.restoreState(state.kontakBaru); } catch {}
    }
    this.antiban.set(sessionId, ab);

    // Kontak dikenal = pernah mengirim pesan pribadi ke sesi ini. Dulu daftar
    // ini tidak pernah diisi, sehingga timelock 463 ikut memblokir pelanggan
    // lama dan setiap penerima dianggap kontak baru.
    try {
      for (const nomor of listNomorPernahMenghubungi(sessionId)) this.registerKnownChat(sessionId, nomor);
    } catch (e) {
      console.warn(`[session:${sessionId}] Gagal memuat kontak dikenal dari inbox:`, e);
    }
    return ab;
  }

  /**
   * Satukan entri `@lid` di state reply-ratio & contact graph ke JID nomor.
   *
   * Sebelum perbaikan, balasan dicatat dengan `remoteJid` mentah (umumnya
   * `@lid`) sementara pengiriman dengan JID nomor, sehingga kontak yang aktif
   * membalas terhitung tidak pernah membalas. Entri grup/newsletter juga
   * dibuang: pesan grup bukan balasan atas pesan kita. Idempoten.
   */
  private migrasiKunciLid(state: AntiBanState): void {
    const resolver = this.getLidResolver();
    const bukanPribadi = (jid: string) => /@(g\.us|newsletter|broadcast)$/.test(jid);
    const kunci = (jid: string) => (jid.endsWith('@lid') ? resolver.getPn(jid) ?? jid : jid);

    const rr = state.replyRatio;
    if (rr && Array.isArray(rr.contacts)) {
      const gabung = new Map<string, { sent: number; received: number; cooledUntil?: number }>();
      for (const [jid, r] of rr.contacts as Array<[string, any]>) {
        if (bukanPribadi(jid)) continue;
        const k = kunci(jid);
        const lama = gabung.get(k);
        if (!lama) {
          gabung.set(k, { sent: r?.sent || 0, received: r?.received || 0, ...(r?.cooledUntil ? { cooledUntil: r.cooledUntil } : {}) });
        } else {
          lama.sent += r?.sent || 0;
          lama.received += r?.received || 0;
          if (r?.cooledUntil && !lama.cooledUntil) lama.cooledUntil = r.cooledUntil;
        }
      }
      // Cooldown yang muncul karena balasan tidak terlihat dicabut.
      for (const r of gabung.values()) if (r.received > 0) delete r.cooledUntil;
      rr.contacts = [...gabung.entries()];
      rr.globalSent = [...gabung.values()].reduce((n, r) => n + r.sent, 0);
      rr.globalReceived = [...gabung.values()].reduce((n, r) => n + r.received, 0);
    }

    const cg = state.contactGraph;
    if (cg && Array.isArray(cg.contacts)) {
      const gabung = new Map<string, any>();
      for (const [jid, r] of cg.contacts as Array<[string, any]>) {
        if (bukanPribadi(jid)) continue;
        const k = kunci(jid);
        const lama = gabung.get(k);
        if (!lama || r?.state === 'known') gabung.set(k, r);
      }
      cg.contacts = [...gabung.entries()];
    }
  }

  /** Konteks anggaran kontak baru: umur nomor dari warm-up + batas pengganti. */
  private konteksKontakBaru(
    ab: { warmup: WarmUp; batasTanpaOptIn?: { maxPerHari: number; maxPerJam: number } },
    tanda?: { ditandai: boolean; modeDitandai: ModeKontakDitandai },
  ) {
    return {
      faktorUmur: ab.warmup.faktorKontakBaru(),
      msKeHariBerikut: ab.warmup.msKeHariBerikut(),
      // Batas dasar: kontakBaruTanpaOptIn (usang) bila preset masih mengisinya.
      batas: ab.batasTanpaOptIn,
      ...tanda,
    };
  }

  /**
   * Setelan berubah → lepas jeda yang dipasang GUARD supaya processQueue
   * menilai ulang dengan setelan baru; guard yang masih menahan akan menjeda
   * lagi. Dulu antrean tetap dijeda sampai jadwal auto-resume (bisa 1 jam).
   * Tidak disentuh: jeda manual operator, "jeda semua", dan jeda risiko
   * CRITICAL yang memang menunggu keputusan operator.
   */
  private evaluasiUlangJedaGuard(sessionId: string, sebab: string): boolean {
    const jeda = this.pausedSessions.get(sessionId);
    if (!jeda?.isPaused || jeda.sumber === 'manual' || jeda.semua) return false;
    if (/CRITICAL/.test(jeda.reason ?? '')) return false;
    console.log(`[session:${sessionId}] ${sebab}: jeda guard ("${jeda.reason}") dilepas untuk dinilai ulang.`);
    this.resumeQueue(sessionId);
    return true;
  }

  /**
   * Pastikan status riwayat kirim nomor ini (delivered/read ≤ 90 hari) sudah
   * diketahui guard. Hasil negatif di-cache 15 menit oleh guard.
   */
  private muatRiwayatKontak(sessionId: string, ab: { kontakBaru: KontakBaruGuard }, nomor: string): void {
    if (!ab.kontakBaru.perluCekRiwayat(nomor)) return;
    try {
      ab.kontakBaru.catatRiwayat(nomor, terakhirTerkirimKe(sessionId, nomor));
    } catch (e) {
      // Gagal baca DB: perlakukan sebagai kontak baru (lebih aman), coba lagi nanti.
      console.warn(`[session:${sessionId}] Gagal cek riwayat kirim ${nomor}:`, e);
    }
  }

  private cacheJumlahRiwayat = new Map<string, { n: number | null; pada: number }>();
  /** Jumlah penerima berriwayat (90 hari), di-cache 5 menit untuk panel. */
  private jumlahPenerimaBerriwayat(sessionId: string): number | null {
    const c = this.cacheJumlahRiwayat.get(sessionId);
    if (c && Date.now() - c.pada < 5 * 60_000) return c.n;
    let n: number | null = null;
    try {
      n = hitungPenerimaBerriwayat(sessionId);
    } catch {
      n = null;
    }
    this.cacheJumlahRiwayat.set(sessionId, { n, pada: Date.now() });
    return n;
  }

  private cacheJumlahToken = new Map<string, { n: number | null; pada: number }>();
  /** Jumlah kontak ber-tctoken aktif, di-cache 5 menit. null = tidak diketahui. */
  private jumlahTokenKontak(sessionId: string): number | null {
    const c = this.cacheJumlahToken.get(sessionId);
    if (c && Date.now() - c.pada < 5 * 60_000) return c.n;
    let n: number | null = null;
    try {
      n = this.engine.hitungTokenKontak?.(sessionId) ?? null;
    } catch {
      n = null;
    }
    this.cacheJumlahToken.set(sessionId, { n, pada: Date.now() });
    return n;
  }

  /**
   * Pastikan status tctoken nomor ini sudah diketahui guard sebelum dinilai.
   * Hasil negatif di-cache 15 menit oleh guard; kegagalan engine diabaikan
   * (nomor diperlakukan belum dikenal, yang lebih aman).
   */
  private async muatTokenKontak(sessionId: string, ab: { kontakBaru: KontakBaruGuard }, nomor: string): Promise<void> {
    if (typeof this.engine.cekTokenKontak !== 'function') return;
    if (!ab.kontakBaru.perluCekToken(nomor)) return;
    try {
      const sampai = await this.engine.cekTokenKontak(sessionId, nomor);
      if (sampai !== undefined) ab.kontakBaru.catatToken(nomor, sampai);
    } catch {
      // Tidak diketahui: tidak dicatat, dicoba lagi pada pesan berikutnya.
    }
  }

  /** Operator sudah melanjutkan antrean manual saat risiko critical. */
  private healthDiakui(sessionId: string): boolean {
    return (this.healthDiakuiSampai.get(sessionId) ?? 0) > Date.now();
  }

  /**
   * Tampil online selama aktif mengirim, lalu offline setelah 2-5 menit diam.
   * Menggantikan `markOnlineOnConnect: true` yang membuat nomor online terus.
   */
  private async tandaiAktif(sessionId: string): Promise<void> {
    if (typeof this.engine.setOnline !== 'function') return;
    const lama = this.onlineTimers.get(sessionId);
    if (lama) clearTimeout(lama);
    else await this.engine.setOnline(sessionId, true);
    const timer = setTimeout(() => {
      this.onlineTimers.delete(sessionId);
      void this.engine.setOnline?.(sessionId, false);
    }, 120_000 + Math.random() * 180_000);
    if (typeof timer.unref === 'function') timer.unref();
    this.onlineTimers.set(sessionId, timer);
  }

  private persistAntiBan(sessionId: string): void {
    const ab = this.antiban.get(sessionId);
    if (!ab) return;
    const state: AntiBanState = {
      warmup: ab.warmup.exportState(),
      rateLimiter: ab.rateLimiter.exportState(),
      timelock: ab.timelock.getState(),
      reconnect: ab.reconnect.exportState(),
      recovery: ab.recovery.exportState(),
      replyRatio: ab.replyRatio.exportState(),
      contactGraph: ab.contactGraph.exportState(),
      kontakBaru: ab.kontakBaru.exportState(),
    };
    try {
      saveAntiBanState(sessionId, JSON.stringify(state));
    } catch (e) {
      console.warn(`[session:${sessionId}] Gagal persist antiban state:`, e);
    }
  }

  async retryMessage(messageId: string): Promise<OutboundMessage> {
    const raw = getMessageById(messageId);
    if (!raw) throw new Error('Pesan tidak ditemukan');
    // Retry untuk pesan yang masih di antrean atau sudah terkirim hanya
    // menggandakan pengiriman ke nomor yang sama.
    if (!STATUS_BISA_RETRY.has(raw.status)) {
      throw new Error(`Pesan berstatus '${raw.status}' tidak bisa di-retry — hanya pesan yang gagal atau dibatalkan.`);
    }

    // Kembalikan status menjadi pending, hapus error lama, dan enqueue kembali
    const refreshed: OutboundMessage = {
      ...raw,
      priority: prioritasEfektif(raw),
      status: 'queued',
      errorDetail: undefined,
      timestamp: new Date().toISOString(),
      jitterDelayMs: 0,
    };
    updateMessageStatus(messageId, 'queued', '', 0);

    const q = refreshed.priority === 'high' ? this.priorityQueues : this.normalQueues;
    if (!q.has(refreshed.sessionId)) q.set(refreshed.sessionId, []);
    q.get(refreshed.sessionId)!.push(refreshed);

    void this.processQueue(refreshed.sessionId);
    return refreshed;
  }

  /** Keluarkan satu pesan dari antrean memori sesi (prioritas maupun blast). */
  private keluarkanDariAntrean(sessionId: string, messageId: string): OutboundMessage | undefined {
    for (const q of [this.priorityQueues.get(sessionId), this.normalQueues.get(sessionId)]) {
      if (!q) continue;
      const idx = q.findIndex((m) => m.id === messageId);
      if (idx >= 0) return q.splice(idx, 1)[0];
    }
    return undefined;
  }

  /**
   * Start satuan: kirim satu pesan sekarang, mendahului antrean.
   *
   * Pesan dipindah ke depan antreannya dan ditandai `dipaksaJalan`, sehingga ia
   * lolos dari jeda sesi maupun jeda batch. Pesan lain tetap tertahan. Guard
   * anti-ban dan jeda aman (pacing) TETAP berlaku: start satuan mempercepat
   * giliran, bukan melewati perlindungan nomor.
   */
  startMessage(messageId: string): { message: OutboundMessage; antreanDijeda: boolean } {
    const raw = getMessageById(messageId);
    if (!raw) throw new Error('Pesan tidak ditemukan');
    // Status DB baru berubah ke `pacing` setelah cek nomor ke WhatsApp; di
    // sela itu pesan sudah keluar dari antrean memori. Tanpa cek sedangDiproses,
    // start di celah ini membuat salinan dari DB dan pesan terkirim dua kali.
    if (raw.status === 'pacing' || raw.status === 'sending' || this.sedangDiproses.get(raw.sessionId)?.id === messageId) {
      throw new Error('Pesan ini sedang diproses untuk dikirim.');
    }
    if (!STATUS_MENUNGGU.has(raw.status)) {
      throw new Error(`Pesan berstatus '${raw.status}' tidak bisa di-start — gunakan Retry untuk pesan yang gagal atau dibatalkan.`);
    }

    const sid = raw.sessionId;
    const msg = this.keluarkanDariAntrean(sid, messageId) ?? { ...raw, priority: prioritasEfektif(raw), status: 'queued' as const };
    const antrean = msg.priority === 'high' ? this.priorityQueues : this.normalQueues;
    if (!antrean.has(sid)) antrean.set(sid, []);
    antrean.get(sid)!.unshift(msg);
    this.dipaksaJalan.add(messageId);

    const antreanDijeda = Boolean(this.pausedSessions.get(sid)?.isPaused);
    console.log(`[session:${sid}] ▶️ Start satuan pesan ${messageId}${antreanDijeda ? ' (antrean tetap dijeda)' : ''}`);
    void this.processQueue(sid);
    return { message: msg, antreanDijeda };
  }

  /**
   * Stop satuan: batalkan satu pesan yang belum terkirim.
   *
   * Pesan yang sedang pacing ditandai lalu dibuang oleh loop tepat sebelum
   * dikirim. Pesan berstatus `sending` sudah di tangan socket dan tidak bisa
   * ditarik lagi.
   */
  cancelMessage(messageId: string, reason = 'Dibatalkan oleh pengguna'): OutboundMessage {
    const raw = getMessageById(messageId);
    if (!raw) throw new Error('Pesan tidak ditemukan');
    if (!STATUS_MENUNGGU.has(raw.status) && raw.status !== 'pacing') {
      throw new Error(`Pesan berstatus '${raw.status}' tidak bisa dibatalkan — hanya pesan yang belum dikirim.`);
    }

    const sid = raw.sessionId;
    const dikeluarkan = this.keluarkanDariAntrean(sid, messageId);
    if (!dikeluarkan && this.sedangDiproses.get(sid)?.id === messageId) {
      this.dibatalkanSaatJalan.set(messageId, reason);
    }
    this.dipaksaJalan.delete(messageId);
    updateMessageStatus(messageId, 'cancelled', reason);
    console.log(`[session:${sid}] 🛑 Pesan ${messageId} dibatalkan: ${reason}`);
    return { ...raw, status: 'cancelled', errorDetail: reason };
  }

  async enqueue(msg: Omit<OutboundMessage, 'id' | 'status' | 'jitterDelayMs' | 'timestamp'>): Promise<OutboundMessage> {
    const priority = prioritasEfektif(msg);
    const full: OutboundMessage = {
      ...msg,
      id: `msg_${crypto.randomUUID().slice(0, 12)}`,
      status: 'queued',
      priority,
      jitterDelayMs: 0,
      timestamp: new Date().toISOString(),
    };
    insertMessage(full);

    if (priority === 'high') {
      if (!this.priorityQueues.has(full.sessionId)) this.priorityQueues.set(full.sessionId, []);
      this.priorityQueues.get(full.sessionId)!.push(full);
      console.log(`[session:${full.sessionId}] 🚀 Pesan Priority (High) masuk ke Antrean Prioritas: ${full.id}`);
    } else {
      if (!this.normalQueues.has(full.sessionId)) this.normalQueues.set(full.sessionId, []);
      this.normalQueues.get(full.sessionId)!.push(full);
    }

    void this.processQueue(full.sessionId);
    return full;
  }

  /** Memulihkan pesan 'pending' dari SQLite ke antrean memori saat startup / restart */
  async recoverPendingMessages(): Promise<number> {
    // Pulihkan status jeda lebih dulu supaya antrean yang sengaja dijeda
    // tidak langsung tumpah keluar sebelum operator sempat memeriksanya.
    this.restoreQueuePauseState();

    const resetCount = resetStuckMessages();
    if (resetCount > 0) {
      console.log(`[queue-recovery] Reset ${resetCount} pesan macet ('pacing'/'sending') kembali ke 'pending'`);
    }

    const pending = getPendingMessages();
    if (pending.length === 0) return 0;

    console.log(`[queue-recovery] Memulihkan ${pending.length} pesan pending dari database ke antrean memori...`);
    const sids = new Set<string>();

    for (const msg of pending) {
      sids.add(msg.sessionId);
      msg.priority = prioritasEfektif(msg);
      if (msg.priority === 'high') {
        if (!this.priorityQueues.has(msg.sessionId)) this.priorityQueues.set(msg.sessionId, []);
        this.priorityQueues.get(msg.sessionId)!.push(msg);
      } else {
        if (!this.normalQueues.has(msg.sessionId)) this.normalQueues.set(msg.sessionId, []);
        this.normalQueues.get(msg.sessionId)!.push(msg);
      }
    }

    for (const sid of sids) {
      void this.processQueue(sid);
    }
    return pending.length;
  }

  /** Simpan status jeda (sesi + batch) ke SQLite agar bertahan melewati restart. */
  private persistQueuePauseState(): void {
    saveQueuePauseState({
      sessions: Object.fromEntries(this.pausedSessions),
      batches: Object.fromEntries(this.pausedBatches),
    });
  }

  /**
   * Pulihkan status jeda dari SQLite. Dipanggil saat startup bersama
   * recoverPendingMessages() agar jeda yang diset operator tidak hilang
   * ketika service di-restart.
   *
   * Jeda yang punya `needsResumeAt` dijadwalkan ULANG di sini. Tanpa itu, jeda
   * berjangka (rate limit, timelock) yang terpotong restart akan berubah menjadi
   * jeda permanen: flag-nya pulih, tapi timer yang akan membukanya hilang.
   * Jeda tanpa `needsResumeAt` sengaja dibiarkan menunggu aksi operator.
   */
  restoreQueuePauseState(): number {
    const state = loadQueuePauseState();
    let restored = 0;
    let rescheduled = 0;
    const now = Date.now();

    for (const [sid, v] of Object.entries(state.sessions)) {
      if (!v?.isPaused) continue;
      this.pausedSessions.set(sid, {
        isPaused: true,
        reason: v.reason,
        needsResumeAt: v.needsResumeAt,
        semua: v.semua,
        // Entri lama belum punya `sumber`. `semua` hanya pernah diset operator;
        // selain itu dianggap guard supaya klien tidak menawarkan membukanya.
        sumber: v.sumber ?? (v.semua ? 'manual' : 'guard'),
        hanyaBatch: v.hanyaBatch,
      });
      restored++;

      if (typeof v.needsResumeAt === 'number' && Number.isFinite(v.needsResumeAt)) {
        const remaining = v.needsResumeAt - now;
        if (remaining <= 0) {
          // Tenggat sudah lewat saat proses mati — buka langsung, bukan tunda lagi.
          console.log(`[queue-pause] Jeda sesi ${sid} sudah kedaluwarsa, antrean dibuka.`);
          this.pausedSessions.set(sid, { isPaused: false, reason: undefined });
          rescheduled++;
        } else {
          this.scheduleAutoResume(sid, remaining);
          rescheduled++;
        }
      }
    }
    for (const [bid, v] of Object.entries(state.batches)) {
      if (v?.isPaused) {
        this.pausedBatches.set(bid, { isPaused: true, reason: v.reason });
        restored++;
      }
    }
    if (restored > 0) {
      console.log(`[queue-pause] Memulihkan ${restored} status jeda antrean dari database (${rescheduled} dijadwalkan ulang).`);
    }
    return restored;
  }

  /**
   * Kembalikan pesan ke depan antrean normal supaya tidak hilang dan tidak diulang.
   * Dipakai semua jalur guard yang memblokir sementara (rate limit, timelock, dll).
   */
  private holdMessageAtFront(sessionId: string, msg: OutboundMessage): void {
    if (!this.normalQueues.has(sessionId)) this.normalQueues.set(sessionId, []);
    this.normalQueues.get(sessionId)!.unshift(msg);
  }

  /**
   * Jadwalkan pembukaan kembali antrean sesi setelah masa blokir lewat.
   *
   * Tanpa ini, `pauseQueue()` bersifat permanen: satu-satunya pemanggil `resumeQueue()`
   * adalah endpoint manual, sehingga antrean berhenti sampai ada manusia yang klik Resume.
   * Itu membuat guard yang "menahan pesan" (bukan membuang) justru memacetkan blast.
   *
   * @param retryInMs sisa waktu blokir; dijepit ke [5s, 1 jam] dan diberi margin 5%.
   */
  private scheduleAutoResume(sessionId: string, retryInMs: number): void {
    const MIN_WAIT = 5_000;
    const MAX_WAIT = 60 * 60 * 1000; // 1 jam
    const raw = Number.isFinite(retryInMs) && retryInMs > 0 ? retryInMs : MIN_WAIT;
    const waitMs = Math.min(MAX_WAIT, Math.max(MIN_WAIT, Math.ceil(raw * 1.05)));

    const existing = this.autoResumeTimers.get(sessionId);
    // Jangan tunda resume yang sudah terjadwal lebih cepat.
    if (existing && this.autoResumeWaitMs.get(sessionId)! <= waitMs) return;
    if (existing) clearTimeout(existing);

    this.autoResumeWaitMs.set(sessionId, waitMs);

    // Simpan tenggat ke DB. Timer hilang saat proses mati, tapi tenggat ini
    // memungkinkan restoreQueuePauseState() menjadwalkan ulang setelah restart —
    // tanpa ini, jeda berjangka berubah menjadi jeda permanen.
    const current = this.pausedSessions.get(sessionId);
    if (current?.isPaused) {
      this.pausedSessions.set(sessionId, { ...current, needsResumeAt: Date.now() + waitMs });
      this.persistQueuePauseState();
    }

    const timer = setTimeout(() => {
      this.autoResumeTimers.delete(sessionId);
      this.autoResumeWaitMs.delete(sessionId);
      const pauseInfo = this.pausedSessions.get(sessionId);
      if (!pauseInfo?.isPaused) return;
      console.log(`[session:${sessionId}] ⏱️ Auto-resume: masa blokir selesai (${Math.round(waitMs / 1000)}s), antrean dilanjutkan.`);
      this.resumeQueue(sessionId);
    }, waitMs);

    // Jangan menahan proses Node tetap hidup hanya karena timer ini.
    if (typeof timer.unref === 'function') timer.unref();
    this.autoResumeTimers.set(sessionId, timer);
    console.log(`[session:${sessionId}] ⏱️ Auto-resume dijadwalkan dalam ${Math.round(waitMs / 1000)}s.`);
  }

  private batalkanAutoResume(sessionId: string): void {
    const timer = this.autoResumeTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.autoResumeTimers.delete(sessionId);
    this.autoResumeWaitMs.delete(sessionId);
  }

  /**
   * Jeda antrean sesi.
   *
   * Jeda otomatis dari guard anti-ban hanya menahan antrean blast. Jeda manual
   * (`opsi.manual`) membatalkan auto-resume yang mungkin masih terjadwal dari
   * jeda otomatis sebelumnya; tanpa itu, timer tersebut akan membuka antrean
   * yang sengaja dijeda operator. `opsi.semua` ikut menahan antrean prioritas.
   */
  pauseQueue(
    sessionId: string,
    reason = 'Dijeda oleh pengguna',
    opsi: { manual?: boolean; semua?: boolean; hanyaBatch?: boolean } = {},
  ): { success: boolean; status: QueueSessionStatus } {
    if (opsi.manual) this.batalkanAutoResume(sessionId);
    this.pausedSessions.set(sessionId, {
      isPaused: true,
      reason,
      semua: opsi.semua || undefined,
      sumber: opsi.manual ? 'manual' : 'guard',
      // Jeda jam kirim hanya menahan blast; jeda manual selalu menahan semua.
      hanyaBatch: (!opsi.manual && !opsi.semua && opsi.hanyaBatch) || undefined,
    });
    this.persistQueuePauseState();
    console.log(`[session:${sessionId}] ⏸️ ${opsi.semua ? 'Seluruh antrean' : 'Antrean blast'} di-pause: ${reason}`);
    return { success: true, status: this.getQueueStatus(sessionId) };
  }

  /** Resume antrean blast yang tertahan */
  resumeQueue(sessionId: string, opsi: { manual?: boolean } = {}): { success: boolean; status: QueueSessionStatus } {
    this.batalkanAutoResume(sessionId);
    // Operator melanjutkan sendiri saat risiko critical = keputusan sadar.
    // Guard risiko tidak menahan lagi selama 1 jam.
    if (opsi.manual && this.getHealth(sessionId).isPaused()) {
      this.healthDiakuiSampai.set(sessionId, Date.now() + 3_600_000);
      console.warn(`[session:${sessionId}] Operator melanjutkan antrean saat risiko critical — guard risiko dilewati 1 jam.`);
    }
    this.pausedSessions.set(sessionId, { isPaused: false, reason: undefined });
    this.persistQueuePauseState();
    console.log(`[session:${sessionId}] ▶️ Antrean blast di-resume`);
    void this.processQueue(sessionId);
    return { success: true, status: this.getQueueStatus(sessionId) };
  }

  /** Pause antrean per batch/kampanye tertentu (tidak mempengaruhi batch lain di sesi yang sama) */
  pauseBatch(batchId: string, reason = 'Kampanye dijeda oleh pengguna'): { success: boolean; batchId: string; isPaused: boolean; reason?: string } {
    this.pausedBatches.set(batchId, { isPaused: true, reason });
    this.persistQueuePauseState();
    console.log(`[batch:${batchId}] ⏸️ Antrean batch di-pause: ${reason}`);
    return { success: true, batchId, isPaused: true, reason };
  }

  /** Resume antrean per batch/kampanye tertentu */
  resumeBatch(batchId: string): { success: boolean; batchId: string; isPaused: boolean } {
    this.pausedBatches.delete(batchId);
    this.persistQueuePauseState();
    console.log(`[batch:${batchId}] ▶️ Antrean batch di-resume`);
    // Picu processQueue pada seluruh sesi yang menyimpan pesan dari batch ini
    const sesi = new Set<string>();
    for (const antrean of [this.normalQueues, this.priorityQueues]) {
      for (const [sid, queue] of antrean.entries()) {
        if (queue.some((m) => m.batchId === batchId)) sesi.add(sid);
      }
    }
    for (const sid of sesi) void this.processQueue(sid);
    return { success: true, batchId, isPaused: false };
  }

  private isBatchDijeda(batchId?: string): boolean {
    return Boolean(batchId && this.pausedBatches.get(batchId)?.isPaused);
  }

  /** Cek apakah sebuah batch sedang dijeda dan berapa sisa antreannya */
  isBatchPaused(batchId?: string): { isPaused: boolean; reason?: string; activeCount: number } {
    if (!batchId) return { isPaused: false, activeCount: 0 };
    const p = this.pausedBatches.get(batchId);
    let activeCount = 0;
    for (const q of this.normalQueues.values()) {
      activeCount += q.filter((m) => m.batchId === batchId).length;
    }
    for (const q of this.priorityQueues.values()) {
      activeCount += q.filter((m) => m.batchId === batchId).length;
    }
    return { isPaused: Boolean(p?.isPaused), reason: p?.reason, activeCount };
  }

  /** Cek status antrean per sesi */
  getQueueStatus(sessionId: string): QueueSessionStatus {
    const pauseInfo = this.pausedSessions.get(sessionId);
    const pendingCount = (this.normalQueues.get(sessionId) || []).length;
    const priorityPendingCount = (this.priorityQueues.get(sessionId) || []).length;
    // Agregasi per status dihitung di SQL atas SELURUH riwayat sesi. Panel
    // memakai angka ini untuk kartu statistik, supaya tidak lagi menghitung
    // dari baris yang kebetulan sedang tampil di halaman tabel.
    let byStatus: Record<string, number> = {};
    let totalMessages = 0;
    try {
      const agg = countMessagesByStatus(sessionId);
      byStatus = agg.byStatus;
      totalMessages = agg.total;
    } catch (e) {
      console.warn(`[session:${sessionId}] Gagal agregasi status pesan:`, e);
    }
    const koneksi = this.koneksiUntukStatus(sessionId);
    // Hanya dihitung saat sesi putus: membaca setelan pemilik lewat daftar
    // sesi DB tidak murah, dan status ini dipanggil untuk tiap sesi.
    let pindahOtomatis: QueueSessionStatus['pindahOtomatis'] = { aktif: false, pada: null };
    if (koneksi) {
      const aktif = this.switchPindahOtomatis(sessionId);
      pindahOtomatis = {
        aktif,
        pada: aktif ? (koneksi.butuhTindakan ? Date.now() : koneksi.sejak + BATAS_TERTAHAN_PUTUS_MS) : null,
      };
    }
    return {
      sessionId,
      isPaused: Boolean(pauseInfo?.isPaused),
      pauseReason: pauseInfo?.reason,
      pauseAll: Boolean(pauseInfo?.isPaused && pauseInfo.semua),
      pauseSource: pauseInfo?.isPaused ? (pauseInfo.sumber ?? 'guard') : null,
      pauseBatchOnly: Boolean(pauseInfo?.isPaused && pauseInfo.hanyaBatch),
      pendingCount,
      priorityPendingCount,
      vipPendingCount: priorityPendingCount,
      autoResumeInMs: this.autoResumeWaitMs.get(sessionId) ?? null,
      byStatus,
      totalMessages,
      koneksi,
      tertahanKoneksi: Boolean(koneksi) && pendingCount + priorityPendingCount > 0,
      pindahOtomatis,
      bisaDipindah: pendingCount,
    };
  }

  /**
   * Bersihkan / batalkan antrean normal (blast) per sesi atau spesifik per batchId.
   *
   * `semua` (hanya tanpa batchId) ikut membatalkan antrean prioritas. Pesan yang
   * sedang pacing ikut dibatalkan bila termasuk cakupan; sebelumnya ia tetap
   * terkirim walau antreannya sudah dihentikan.
   */
  clearQueue(
    sessionId: string,
    reason = 'Dibatalkan oleh pengguna',
    targetBatchId?: string,
    semua = false,
  ): { success: boolean; clearedCount: number; batchId?: string } {
    const queue = this.normalQueues.get(sessionId) || [];
    if (targetBatchId) {
      // Hanya batalkan pesan yang cocok dengan batchId ini
      const remaining: OutboundMessage[] = [];
      let cleared = 0;
      for (const msg of queue) {
        if (msg.batchId === targetBatchId) {
          updateMessageStatus(msg.id, 'cancelled', reason);
          cleared++;
        } else {
          remaining.push(msg);
        }
      }
      this.normalQueues.set(sessionId, remaining);
      this.pausedBatches.delete(targetBatchId);
      this.persistQueuePauseState();
      console.log(`[session:${sessionId}][batch:${targetBatchId}] 🛑 Antrean batch dibersihkan (${cleared} pesan dibatalkan, sisa ${remaining.length} pesan di sesi)`);
      return { success: true, clearedCount: cleared, batchId: targetBatchId };
    }

    const dibatalkan = [...queue];
    this.normalQueues.set(sessionId, []);
    if (semua) {
      dibatalkan.push(...(this.priorityQueues.get(sessionId) || []));
      this.priorityQueues.set(sessionId, []);
    }
    for (const msg of dibatalkan) {
      this.dipaksaJalan.delete(msg.id);
      updateMessageStatus(msg.id, 'cancelled', reason);
    }
    let count = dibatalkan.length;

    const jalan = this.sedangDiproses.get(sessionId);
    if (jalan && (semua || !jalan.prioritas) && STATUS_DAPAT_DIBATALKAN_SAAT_JALAN.has(getMessageById(jalan.id)?.status ?? '')) {
      this.dibatalkanSaatJalan.set(jalan.id, reason);
      updateMessageStatus(jalan.id, 'cancelled', reason);
      count++;
    }

    this.batalkanAutoResume(sessionId);
    this.pausedSessions.delete(sessionId);
    this.persistQueuePauseState();
    console.log(`[session:${sessionId}] 🛑 Seluruh antrean blast sesi dibersihkan (${count} pesan dibatalkan)`);
    return { success: true, clearedCount: count };
  }

  /** Bersihkan / batalkan antrean batch lintas semua sesi yang memprosesnya */
  clearBatch(batchId: string, reason = 'Kampanye dibatalkan oleh pengguna'): { success: boolean; batchId: string; clearedCount: number } {
    let totalCleared = 0;
    for (const antrean of [this.normalQueues, this.priorityQueues]) {
      for (const [sid, queue] of antrean.entries()) {
        const remaining: OutboundMessage[] = [];
        for (const msg of queue) {
          if (msg.batchId === batchId) {
            this.dipaksaJalan.delete(msg.id);
            updateMessageStatus(msg.id, 'cancelled', reason);
            totalCleared++;
          } else {
            remaining.push(msg);
          }
        }
        antrean.set(sid, remaining);
      }
    }
    // Pesan batch ini yang sedang dikerjakan loop (cek nomor/pacing) ikut
    // dibatalkan; tanpa ini ia tetap terkirim setelah kampanye dihentikan.
    for (const [sid, jalan] of this.sedangDiproses.entries()) {
      const raw = getMessageById(jalan.id);
      if (raw?.batchId !== batchId || !STATUS_DAPAT_DIBATALKAN_SAAT_JALAN.has(raw.status)) continue;
      this.dibatalkanSaatJalan.set(jalan.id, reason);
      updateMessageStatus(jalan.id, 'cancelled', reason);
      totalCleared++;
      console.log(`[session:${sid}][batch:${batchId}] 🛑 Pesan ${jalan.id} yang sedang diproses ikut dibatalkan.`);
    }
    this.pausedBatches.delete(batchId);
    this.persistQueuePauseState();
    console.log(`[batch:${batchId}] 🛑 Antrean batch dibatalkan lintas seluruh sesi (${totalCleared} pesan dibatalkan)`);
    return { success: true, batchId, clearedCount: totalCleared };
  }

  /**
   * Daftarkan nomor yang pernah mengirim pesan ke sesi ini sebagai kontak dikenal.
   * Kunci rate limiter adalah nomor polos (sama dengan `msg.to`), kunci timelock
   * adalah JID nomor (sama dengan `jid` di processQueue).
   */
  registerKnownChat(sessionId: string, nomor: string): void {
    try {
      const ab = this.getAntiBan(sessionId);
      ab.rateLimiter.markKnownChat(nomor);
      ab.timelock.registerKnownChat(`${nomor}@s.whatsapp.net`);
      ab.kontakBaru.tandaiDikenal(nomor);
    } catch {}
  }

  /** Socket disconnect — beri tahu reconnectThrottle */
  onDisconnect(sessionId: string, reason?: string): void {
    const ab = this.getAntiBan(sessionId);
    ab.reconnect.onDisconnect();
    this.persistAntiBan(sessionId);
    // Koneksi yang baru terbuka lalu putus lagi: batalkan rencana lanjut antrean.
    const lanjut = this.timerLanjutReconnect.get(sessionId);
    if (lanjut) {
      clearTimeout(lanjut);
      this.timerLanjutReconnect.delete(sessionId);
    }
    // Catat ke health monitor. `reason` diisi kode status HTTP dari socket
    // (401 loggedOut / 403 forbidden / kode lain) kalau engine mengirimkannya.
    this.getHealth(sessionId).recordDisconnect(reason ?? 'unknown');
    this.persistHealth(sessionId);
  }

  /** Socket reconnect — mulai ramping kecepatan */
  onReconnect(sessionId: string): void {
    const ab = this.getAntiBan(sessionId);
    ab.reconnect.onReconnect();
    this.persistAntiBan(sessionId);
    this.koneksiPutus.delete(sessionId);
    this.jadwalkanLanjutSetelahTersambung(sessionId);
  }

  /**
   * Lanjutkan antrean setelah koneksi stabil.
   *
   * `processQueue` berhenti saat sesi putus dan dulu tidak ada yang
   * memulainya lagi saat tersambung: antrean diam sampai ada pesan baru
   * masuk ke sesi itu atau operator menekan Lanjutkan. Throttle reconnect
   * (kecepatan diturunkan sementara) tetap berlaku, jadi tidak ada lonjakan.
   */
  private jadwalkanLanjutSetelahTersambung(sessionId: string): void {
    const lama = this.timerLanjutReconnect.get(sessionId);
    if (lama) clearTimeout(lama);
    const timer = setTimeout(() => {
      this.timerLanjutReconnect.delete(sessionId);
      if (this.jumlahMenunggu(sessionId) === 0) return;
      console.log(`[session:${sessionId}] 🔌 Tersambung lagi — antrean dilanjutkan.`);
      void this.processQueue(sessionId);
    }, this.jedaStabilReconnectMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.timerLanjutReconnect.set(sessionId, timer);
  }

  /**
   * Catat perubahan status koneksi dari engine (termasuk logout, yang tidak
   * melewati onDisconnect). Dipanggil dari konteks.ts sebelum event webhook
   * `session.status` disaring.
   */
  catatStatusKoneksi(sessionId: string, status: string, alasan?: string | null): void {
    if (status === 'connected') {
      this.koneksiPutus.delete(sessionId);
      return;
    }
    const lanjut = this.timerLanjutReconnect.get(sessionId);
    if (lanjut) {
      clearTimeout(lanjut);
      this.timerLanjutReconnect.delete(sessionId);
    }
    // Event 'disconnected' dari engine dikirim untuk SETIAP penutupan, juga
    // yang langsung di-reconnect. Status sebenarnya (menyambung ulang atau
    // berhenti) dikoreksi penjaga antrean dari engine.
    const s: KoneksiAntrean['status'] = status === 'logged_out' ? 'logged_out' : 'connecting';
    const ada = this.koneksiPutus.get(sessionId);
    if (ada) {
      ada.status = ada.status === 'logged_out' ? 'logged_out' : s;
      ada.butuhTindakan = ada.status !== 'connecting';
      ada.alasan = alasan ?? ada.alasan;
      return;
    }
    this.koneksiPutus.set(sessionId, {
      status: s,
      sejak: Date.now(),
      alasan: alasan ?? null,
      butuhTindakan: s !== 'connecting',
      sudahDiberitahu: false,
    });
  }

  /** Jumlah pesan menunggu di antrean sesi (normal + prioritas). */
  private jumlahMenunggu(sessionId: string): number {
    return (this.normalQueues.get(sessionId)?.length ?? 0) + (this.priorityQueues.get(sessionId)?.length ?? 0);
  }

  /**
   * Ada pesan yang bisa diproses sekarang, dengan memperhitungkan jeda sesi
   * dan jeda batch. Dipakai penjaga antrean supaya antrean yang memang
   * sengaja dijeda tidak dibangunkan tiap menit.
   */
  private adaPesanBisaJalan(sessionId: string): boolean {
    const jeda = this.pausedSessions.get(sessionId);
    const prioritas = this.priorityQueues.get(sessionId) ?? [];
    const normal = this.normalQueues.get(sessionId) ?? [];
    if (prioritas.some((m) => this.dipaksaJalan.has(m.id)) || normal.some((m) => this.dipaksaJalan.has(m.id))) return true;
    if (!(jeda?.isPaused && jeda.semua) && prioritas.some((m) => !this.isBatchDijeda(m.batchId))) return true;
    if (jeda?.isPaused && !jeda.hanyaBatch) return false;
    return normal.some((m) => !this.isBatchDijeda(m.batchId) && !(jeda?.isPaused && jeda.hanyaBatch && m.batchId));
  }

  /**
   * Penjaga antrean: jaring pengaman berkala (tiap 60 detik).
   *
   * - Sesi tersambung yang antreannya berisi tetapi tidak sedang diproses
   *   (pemicu lanjut terlewat, mis. reconnect saat restart) dijalankan lagi.
   * - Sesi putus: status sebenarnya dari engine dicatat (menyambung ulang
   *   atau berhenti), dan antrean yang tertahan terlalu lama diberitahukan
   *   sekali per kejadian.
   */
  async jalankanPenjagaAntrean(now = Date.now()): Promise<void> {
    const sesi = new Set<string>([...this.normalQueues.keys(), ...this.priorityQueues.keys()]);
    for (const sid of sesi) {
      if (this.jumlahMenunggu(sid) === 0) continue;
      let status: string;
      try {
        status = (await this.engine.getSessionInfo(sid))?.status ?? 'disconnected';
      } catch {
        continue;
      }
      if (status === 'connected') {
        this.koneksiPutus.delete(sid);
        if (this.processing.has(sid) || this.timerLanjutReconnect.has(sid)) continue;
        if (this.adaPesanBisaJalan(sid)) {
          console.log(`[session:${sid}] 🩺 Penjaga antrean: ${this.jumlahMenunggu(sid)} pesan menunggu di sesi tersambung — antrean dijalankan.`);
          void this.processQueue(sid);
        }
        continue;
      }
      let catatan = this.koneksiPutus.get(sid);
      if (!catatan) {
        // Putus tanpa event (mis. masih menyambung sejak restart).
        catatan = { status: 'connecting', sejak: now, alasan: null, butuhTindakan: false, sudahDiberitahu: false };
        this.koneksiPutus.set(sid, catatan);
      }
      if (status === 'disconnected' && catatan.status === 'connecting') {
        // Engine berhenti menyambung ulang (405 beruntun, QR tidak dipindai, dll.).
        catatan.status = 'disconnected';
        catatan.butuhTindakan = true;
      }
      const lamaPutus = now - catatan.sejak;
      if (!catatan.sudahDiberitahu && (catatan.butuhTindakan || lamaPutus >= BATAS_TERTAHAN_PUTUS_MS)) {
        catatan.sudahDiberitahu = true;
        const menungguPrioritas = this.priorityQueues.get(sid)?.length ?? 0;
        const batchIds = Array.from(new Set(
          [...(this.normalQueues.get(sid) ?? []), ...(this.priorityQueues.get(sid) ?? [])]
            .map((m) => m.batchId)
            .filter((b): b is string => Boolean(b)),
        ));
        const { sudahDiberitahu: _abaikan, ...koneksi } = catatan;
        console.warn(`[session:${sid}] ⚠️ Antrean tertahan: sesi ${catatan.status} sejak ${new Date(catatan.sejak).toISOString()}, ${this.jumlahMenunggu(sid)} pesan menunggu.`);
        try {
          this.onAntreanTertahan?.({
            sessionId: sid,
            koneksi,
            menunggu: this.jumlahMenunggu(sid),
            menungguPrioritas,
            batchIds,
          });
        } catch (err) {
          console.warn(`[session:${sid}] Gagal mengirim notifikasi antrean tertahan:`, err);
        }
      }

      // Pindah otomatis (switch per user, default mati): langsung bila sesi
      // butuh tindakan (logout / reconnect dihentikan), selain itu setelah
      // putus 30 menit. Sesi yang sengaja dijeda operator tidak disentuh.
      const jedaSesi = this.pausedSessions.get(sid);
      const waktunyaPindah = catatan.butuhTindakan || lamaPutus >= BATAS_TERTAHAN_PUTUS_MS;
      const ditunda = (this.pindahOtomatisDitundaSampai.get(sid) ?? 0) > now;
      if (waktunyaPindah && !ditunda && !(jedaSesi?.isPaused && !jedaSesi.hanyaBatch)
        && (this.normalQueues.get(sid) ?? []).some((m) => this.bolehPindahOtomatis(m))) {
        try {
          const hasil = await this.pindahkanAntrean(sid, { tujuan: 'auto', sebab: 'auto' });
          if (hasil.dipindah === 0 && hasil.tetap > 0) {
            this.pindahOtomatisDitundaSampai.set(sid, now + JEDA_ULANG_PINDAH_OTOMATIS_MS);
          } else {
            this.pindahOtomatisDitundaSampai.delete(sid);
          }
        } catch (err) {
          console.warn(`[session:${sid}] Pindah otomatis gagal:`, err);
          this.pindahOtomatisDitundaSampai.set(sid, now + JEDA_ULANG_PINDAH_OTOMATIS_MS);
        }
      }
    }
  }

  /** Mulai penjaga antrean berkala. Dipanggil sekali dari server.ts. */
  mulaiPenjagaAntrean(intervalMs = 60_000): void {
    if (this.timerPenjagaAntrean) return;
    this.timerPenjagaAntrean = setInterval(() => void this.jalankanPenjagaAntrean(), intervalMs);
    if (typeof this.timerPenjagaAntrean.unref === 'function') this.timerPenjagaAntrean.unref();
  }

  /** Catatan koneksi untuk status antrean (tanpa penanda internal). */
  private koneksiUntukStatus(sessionId: string): KoneksiAntrean | null {
    const c = this.koneksiPutus.get(sessionId);
    if (!c) return null;
    const { sudahDiberitahu: _abaikan, ...koneksi } = c;
    return koneksi;
  }

  /**
   * Kembalikan pesan ke depan antrean karena sesi putus sebelum pesan
   * terkirim. Tidak dihitung sebagai kegagalan kirim (health monitor), karena
   * nomornya tidak bermasalah. Setelah MAKS_KEMBALI_KARENA_PUTUS kali, pesan
   * ditandai gagal supaya tidak berputar selamanya.
   *
   * @returns true = dikembalikan ke antrean, false = ditandai gagal.
   */
  private kembalikanKarenaPutus(sessionId: string, msg: OutboundMessage, prioritas: boolean, sebab: string): boolean {
    const n = (this.kembaliKarenaPutus.get(msg.id) ?? 0) + 1;
    if (n > MAKS_KEMBALI_KARENA_PUTUS) {
      this.kembaliKarenaPutus.delete(msg.id);
      const alasan = `Sesi terputus ${MAKS_KEMBALI_KARENA_PUTUS}x tepat sebelum pesan ini dikirim (${sebab}). Pesan belum terkirim; kirim ulang setelah sesi stabil.`;
      updateMessageStatus(msg.id, 'failed', alasan);
      msg.status = 'failed';
      console.warn(`[session:${sessionId}] Pesan ${msg.id} gagal: ${alasan}`);
      return false;
    }
    this.kembaliKarenaPutus.set(msg.id, n);
    kembalikanKeAntrean(msg.id);
    msg.status = 'queued';
    if (prioritas) {
      if (!this.priorityQueues.has(sessionId)) this.priorityQueues.set(sessionId, []);
      this.priorityQueues.get(sessionId)!.unshift(msg);
    } else {
      this.holdMessageAtFront(sessionId, msg);
    }
    console.warn(`[session:${sessionId}] 🔌 ${sebab} — pesan ${msg.id} dikembalikan ke antrean (${n}/${MAKS_KEMBALI_KARENA_PUTUS}), dikirim setelah tersambung.`);
    const tertunda = this.pindahTertunda.get(msg.id);
    if (tertunda && !prioritas) {
      this.pindahTertunda.delete(msg.id);
      void this.pindahkanAntrean(sessionId, { ...tertunda, hanyaId: msg.id }).catch((err) =>
        console.warn(`[session:${sessionId}] Gagal memindahkan pesan ${msg.id} yang tertunda:`, err),
      );
    }
    return true;
  }

  /**
   * Pesan ini boleh dipindah OTOMATIS saat sesinya putus lama. Syaratnya:
   * pemilik menyalakan switch `autorotate_pindah_saat_putus` (default mati),
   * dan pesan dikirim lewat Auto-Rotate — atau ke sesi tertentu dengan
   * Auto-Rotate aktif + "Socket Disconnected" nyala, aturan yang sama dengan
   * rotasi saat pesan masuk (`resolveSession`). Pesan lama tanpa catatan
   * `sesiDiminta` tidak pernah dipindah otomatis.
   */
  private bolehPindahOtomatis(msg: OutboundMessage): boolean {
    if (!msg.userId || !msg.sesiDiminta) return false;
    const cfg = (k: string) => getUserSetting(msg.userId!, k);
    if (cfg('autorotate_pindah_saat_putus') !== 'true') return false;
    if (msg.sesiDiminta === 'auto') return true;
    return cfg('autorotate_enabled') === 'true' && cfg('autorotate_rotate_on_disconnect') !== 'false';
  }

  /** Switch pindah otomatis milik pemilik sesi (untuk status antrean). */
  private switchPindahOtomatis(sessionId: string): boolean {
    try {
      const pemilik = dbListSessions().find((x) => x.id === sessionId)?.userId;
      return Boolean(pemilik && getUserSetting(pemilik, 'autorotate_pindah_saat_putus') === 'true');
    } catch {
      return false;
    }
  }

  /**
   * Pindahkan pesan blast yang menunggu di `asal` ke sesi lain.
   *
   * - Hanya antrean normal. Antrean prioritas (balasan chatbot/operator) tetap
   *   di nomor asal karena percakapan harus berlanjut dari nomor yang sama.
   * - `tujuan: 'auto'` memilih sesi per pesan lewat `resolveSession` (pool,
   *   sticky session, kesehatan warm-up/timelock 463, strategi rotasi), dengan
   *   sesi asal dikecualikan. Tidak ada sesi sehat = pesan tetap menunggu.
   * - Sebab `auto` (penjaga antrean) hanya memindah pesan yang lolos
   *   `bolehPindahOtomatis` dan bukan dari blast yang dijeda. Sebab `manual`
   *   adalah keputusan operator, jadi semua pesan blast boleh ikut.
   * - Pesan yang sedang dikerjakan loop tidak ada di array antrean; ia dicatat
   *   di `pindahTertunda` dan ikut dipindah saat dikembalikan ke antrean.
   * - Guard anti-ban sesi tujuan tetap berlaku saat pesan dikirim.
   */
  async pindahkanAntrean(asal: string, opsi: OpsiPindahAntrean): Promise<HasilPindahAntrean> {
    if (opsi.tujuan === asal) throw new Error('Sesi tujuan sama dengan sesi asal.');
    if (opsi.tujuan !== 'auto') {
      const info = await this.engine.getSessionInfo(opsi.tujuan).catch(() => null);
      if (info?.status !== 'connected') throw new Error(`Sesi tujuan ${opsi.tujuan} sedang tidak tersambung.`);
    }

    const hasil: HasilPindahAntrean = {
      dari: asal,
      sebab: opsi.sebab,
      perTujuan: {},
      dipindah: 0,
      tetap: 0,
      tetapPrioritas: opsi.hanyaId ? 0 : (this.priorityQueues.get(asal)?.length ?? 0),
      batchIds: [],
      catatan: null,
    };
    const catatan = new Set<string>();
    const batchIds = new Set<string>();
    const peranPemilik = new Map<string, string | undefined>();
    let gagalBeruntun = 0;

    const kandidat = [...(this.normalQueues.get(asal) ?? [])].filter(
      (m) => (!opsi.hanyaId || m.id === opsi.hanyaId) && (!opsi.batchId || m.batchId === opsi.batchId),
    );
    for (const msg of kandidat) {
      if (opsi.sebab === 'auto') {
        if (this.isBatchDijeda(msg.batchId)) {
          hasil.tetap++;
          catatan.add('blast sedang dijeda');
          continue;
        }
        if (!this.bolehPindahOtomatis(msg)) {
          hasil.tetap++;
          catatan.add('dikirim ke sesi pilihan (bukan Auto-Rotate)');
          continue;
        }
      }

      let tujuan = opsi.tujuan;
      if (tujuan === 'auto') {
        // Berhenti setelah 3 kegagalan berturut-turut: tanpa sesi sehat,
        // pesan berikutnya hampir pasti gagal juga, dan tiap percobaan
        // mencatat satu baris decision log.
        if (gagalBeruntun >= 3) {
          hasil.tetap++;
          continue;
        }
        const userId = opsi.userId ?? msg.userId;
        if (userId && !peranPemilik.has(userId)) peranPemilik.set(userId, getUserById(userId)?.role);
        const role = opsi.role ?? (userId ? peranPemilik.get(userId) : undefined);
        const r = await this.resolveSession('auto', msg.to, userId, role, { kecualikan: [asal], tanpaCadangan: true });
        if (!r.sessionId) {
          gagalBeruntun++;
          hasil.tetap++;
          catatan.add(r.reason || 'tidak ada sesi lain yang sehat');
          continue;
        }
        gagalBeruntun = 0;
        tujuan = r.sessionId;
      }

      // Antrean bisa berubah selama `await` di atas (dibatalkan, diambil loop).
      const antreanAsal = this.normalQueues.get(asal) ?? [];
      const idx = antreanAsal.findIndex((m) => m.id === msg.id);
      if (idx < 0) continue;
      const waktu = Date.now();
      if (!pindahkanPesanKeSesi(msg.id, tujuan, { dari: asal, waktu, sebab: opsi.sebab })) {
        hasil.tetap++;
        continue;
      }
      antreanAsal.splice(idx, 1);
      msg.sessionId = tujuan;
      msg.riwayatPindah = [...(msg.riwayatPindah ?? []), { dari: asal, ke: tujuan, waktu, sebab: opsi.sebab }];
      this.kembaliKarenaPutus.delete(msg.id);
      if (!this.normalQueues.has(tujuan)) this.normalQueues.set(tujuan, []);
      this.normalQueues.get(tujuan)!.push(msg);
      hasil.perTujuan[tujuan] = (hasil.perTujuan[tujuan] ?? 0) + 1;
      hasil.dipindah++;
      if (msg.batchId) batchIds.add(msg.batchId);
    }

    // Pesan yang sedang dikerjakan loop asal: pindahkan saat ia kembali ke antrean.
    const jalan = this.sedangDiproses.get(asal);
    if (!opsi.hanyaId && jalan && !jalan.prioritas) {
      const m = getMessageById(jalan.id);
      const cocokBatch = !opsi.batchId || m?.batchId === opsi.batchId;
      if (m && cocokBatch && (opsi.sebab === 'manual' || this.bolehPindahOtomatis(m))) {
        this.pindahTertunda.set(jalan.id, { tujuan: opsi.tujuan, sebab: opsi.sebab, userId: opsi.userId, role: opsi.role });
      }
    }

    hasil.batchIds = Array.from(batchIds);
    if (hasil.tetap > 0) hasil.catatan = Array.from(catatan).join('; ') || null;
    if (hasil.dipindah > 0) {
      console.warn(`[session:${asal}] 🔀 ${hasil.dipindah} pesan dipindah (${opsi.sebab}) ke ${Object.entries(hasil.perTujuan).map(([k, v]) => `${k}×${v}`).join(', ')}${hasil.tetap ? `; ${hasil.tetap} tetap (${hasil.catatan})` : ''}.`);
      for (const sid of Object.keys(hasil.perTujuan)) void this.processQueue(sid);
      try {
        this.onAntreanDipindah?.(hasil);
      } catch (err) {
        console.warn(`[session:${asal}] Gagal mengirim notifikasi antrean dipindah:`, err);
      }
    }
    return hasil;
  }

  /**
   * Sesi tertahan putus yang memegang pesan dari satu blast. Dipakai ringkasan
   * blast: blast Auto-Rotate tersebar di beberapa sesi, sehingga status
   * antrean satu sesi saja tidak cukup untuk menunjukkan sesi mana yang putus.
   */
  sesiTertahanUntukBatch(batchId: string): Array<{ sessionId: string; koneksi: KoneksiAntrean; menunggu: number }> {
    const hasil: Array<{ sessionId: string; koneksi: KoneksiAntrean; menunggu: number }> = [];
    for (const [sid, antrean] of this.normalQueues) {
      const koneksi = this.koneksiUntukStatus(sid);
      if (!koneksi) continue;
      const menunggu = antrean.filter((m) => m.batchId === batchId).length;
      if (menunggu > 0) hasil.push({ sessionId: sid, koneksi, menunggu });
    }
    return hasil;
  }

  /**
   * Pesan pribadi masuk. `nomor` sudah dinormalisasi oleh inbox (LID ->
   * nomor), sehingga cocok dengan kunci yang dipakai saat mengirim.
   */
  onIncoming(sessionId: string, nomor: string): void {
    const ab = this.getAntiBan(sessionId);
    const jid = `${nomor}@s.whatsapp.net`;
    ab.replyRatio.recordReceived(jid);
    ab.contactGraph.recordIncoming(jid);
    this.registerKnownChat(sessionId, nomor);
    this.persistAntiBan(sessionId);
  }

  /**
   * Jumlah terbaru kontak yang memblokir sesi ini. Lonjakan dalam 24 jam
   * menghentikan kontak baru selama 24 jam dan menaikkan skor risiko.
   */
  catatJumlahBlokir(sessionId: string, jumlah: number): void {
    try {
      const ab = this.getAntiBan(sessionId);
      const hasil = ab.kontakBaru.catatJumlahBlokir(jumlah);
      if (hasil.lonjakan) {
        console.warn(`[AntiBan] Sesi ${sessionId}: ${hasil.kenaikan} kontak baru memblokir dalam 24 jam — kontak baru dihentikan 24 jam.`);
        this.getHealth(sessionId).recordBlocklistJump(hasil.kenaikan);
        this.persistHealth(sessionId);
      }
      this.persistAntiBan(sessionId);
    } catch {}
  }

  /** Record error 463 (reachout restricted) → timelock guard & query durasi pasti dari WA */
  async record463(sessionId: string, kode = '463'): Promise<void> {
    try {
      const ab = this.getAntiBan(sessionId);
      // 475 ("capped") juga pembatasan kontak baru dari server: ditangani sama.
      ab.timelock.record463Error();
      ab.kontakBaru.catatSanksi(kode);
      this.persistAntiBan(sessionId);
      // 463/475 = pembatasan resmi dari server WA. Ini sinyal berat.
      this.getHealth(sessionId).recordReachoutTimelock(kode);
      this.persistHealth(sessionId);

      // Query langsung durasi sanksi resmi dari WhatsApp server
      if (typeof this.engine.fetchReachoutTimelock === 'function') {
        this.engine.fetchReachoutTimelock(sessionId).then((lockData) => {
          if (lockData) {
            this.handleTimelockUpdate(sessionId, lockData);
          }
        }).catch(() => {});
      }
    } catch {}
  }

  /** Handle update timelock reachout resmi dari server WhatsApp (durasi asli) */
  handleTimelockUpdate(sessionId: string, data: { isActive?: boolean; timeEnforcementEnds?: Date | null; enforcementType?: string }): void {
    try {
      const ab = this.getAntiBan(sessionId);
      ab.timelock.onTimelockUpdate(data);
      if (data.isActive) {
        const timeStr = data.timeEnforcementEnds ? data.timeEnforcementEnds.toLocaleString('id-ID') : 'durasi default';
        console.warn(`[AntiBan] Sesi ${sessionId} terkena timelock 463 resmi WA s/d ${timeStr} (${data.enforcementType || 'DEFAULT'})`);
        ab.recovery.reportError('timelock', `Reachout timelock 463 aktif s/d ${timeStr}`);
      } else {
        console.log(`[AntiBan] Timelock 463 untuk sesi ${sessionId} telah dicabut oleh WhatsApp`);
      }
      this.persistAntiBan(sessionId);
    } catch (err) {
      console.error(`[SessionManager] Gagal update timelock ${sessionId}:`, err);
    }
  }

  /** Ambil status anti-ban session untuk panel */
  
  /** Metrik kesehatan pengiriman per sesi (#8 report-rate & #9 baseline). */
  readonly metrics = new DeliveryMetrics();

  private roundRobinIdx = 0;

  /**
   * Resolver cerdas untuk memilih nomor WA:
   * - Mendukung failover saat limit warm-up, socket disconnect, atau timelock 463.
   * - Mendukung sticky session agar balasan/percakapan tetap konsisten di 1 nomor jika memungkinkan.
   * - Mendukung rotasi 'least_loaded', 'round_robin', dan 'warmup_priority'.
   */
  async resolveSession(
    requestedId: string,
    recipient: string,
    userId?: string,
    userRole?: string,
    /**
     * Dipakai pemindahan antrean: `kecualikan` = sesi asal yang putus;
     * `tanpaCadangan` = kembalikan sessionId kosong bila tidak ada sesi sehat
     * (bukan jatuh ke sesi pertama yang mungkin juga putus).
     */
    opsi?: { kecualikan?: string[]; tanpaCadangan?: boolean },
  ): Promise<{ sessionId: string; rotated: boolean; reason?: string }> {
    // Baca setting terisolasi per user (fallback ke global)
    const readCfg = (k: string) => (userId ? getUserSetting(userId, k) : getSetting(k));
    const enabled = readCfg('autorotate_enabled') === 'true';
    const rotateOnLimit = readCfg('autorotate_rotate_on_limit') !== 'false';
    const rotateOnDisconnect = readCfg('autorotate_rotate_on_disconnect') !== 'false';
    const rotateOn463 = readCfg('autorotate_rotate_on_463') !== 'false';
    const stickySession = readCfg('autorotate_sticky_session') !== 'false';
    const strategy = readCfg('autorotate_strategy') || 'least_loaded';

    // Dapatkan daftar sesi terisolasi sesuai hak akses pengguna
    const isAdmin = userRole === 'admin';
    const accessibleSessions = await this.listSessions(isAdmin ? undefined : userId);

    // Proteksi IDOR: Pastikan sesi yang diminta memang milik user yang bersangkutan (jika bukan auto & bukan admin)
    if (requestedId !== 'auto' && !isAdmin && userId) {
      const ownsSession = accessibleSessions.some((s) => s.id === requestedId);
      if (!ownsSession) {
        throw new Error(`Sesi WhatsApp '${requestedId}' tidak ditemukan atau bukan milik akun Anda.`);
      }
    }

    // Helper mengecek kesehatan session untuk pengiriman tertentu
    const checkHealth = (sessId: string) => {
      const sess = accessibleSessions.find((s) => s.id === sessId);
      if (!sess) return { healthy: false, reason: 'Sesi tidak ditemukan di akun Anda' };
      if (sess.status !== 'connected') return { healthy: false, reason: `Status socket ${sess.status}` };

      const ab = this.getAntiBan(sessId);
      const warmupStatus = ab.warmup.getStatus();
      // Kuota warm-up juga menahan pengiriman, tapi ia diperiksa di sini —
      // fungsi SELEKSI SESI — bukan di jalur kirim. Pencatatannya sengaja TIDAK
      // di dalam fungsi ini; lihat resolveSession() langkah 7.
      //
      // Alasannya terbukti lewat probe, bukan dugaan: dengan autorotate aktif
      // dan 3 sesi kandidat, checkHealth() dipanggil untuk tiap kandidat
      // sehingga satu pengiriman menghasilkan 3 baris `warmup` tanpa
      // `messageId`. Dengan autorotate mati — instalasi satu sesi — fungsi ini
      // tidak pernah dipanggil sama sekali, jadi guard warm-up tidak tercatat
      // apa pun, padahal di sesi baru justru warm-up yang paling mungkin
      // menahan. Mencatat di sini salah pada kedua kondisi.
      const warmupAllowed = !(warmupStatus.todayLimit !== -1 && warmupStatus.todaySent >= warmupStatus.todayLimit);
      if (!warmupAllowed) {
        return { healthy: false, reason: `Batas harian warm-up (${warmupStatus.todaySent}/${warmupStatus.todayLimit}) tercapai` };
      }

      const jid = `${recipient}@s.whatsapp.net`;
      const timelockCheck = ab.timelock.canSend(jid);
      if (!timelockCheck.allowed) {
        return { healthy: false, reason: `Terkena Timelock 463 (${timelockCheck.reason})` };
      }

      return { healthy: true, sess, ab };
    };

    // 1. Jika auto-rotate TIDAK aktif (atau user hanya punya < 2 sesi) dan requestedId bukan 'auto':
    //
    // Ini jalur PALING UMUM — instalasi satu sesi tidak pernah menyentuh
    // checkHealth() sama sekali. Dulu guard warm-up hanya dicatat di dalam
    // checkHealth(), sehingga pada instalasi satu sesi tidak ada satu pun baris
    // warm-up, padahal justru di sesi baru warm-up yang paling mungkin menahan
    // pengiriman. Karena itu keputusannya dicatat di sini juga, dengan bentuk
    // yang sama seperti langkah 7.
    if ((!enabled || accessibleSessions.length < 2) && requestedId !== 'auto') {
      this.catatWarmup(requestedId, recipient);
      return { sessionId: requestedId, rotated: false };
    }

    // 2. Jika requestedId spesifik, cek apakah sehat
    if (requestedId !== 'auto') {
      const currentHealth = checkHealth(requestedId);
      if (currentHealth.healthy) {
        return { sessionId: requestedId, rotated: false };
      }

      // Cek apakah kondisi trigger failover diizinkan
      const isLimitIssue = currentHealth.reason?.includes('warm-up');
      const isDisconnectIssue = currentHealth.reason?.includes('socket');
      const is463Issue = currentHealth.reason?.includes('Timelock 463');

      let shouldRotate = false;
      if (isLimitIssue && rotateOnLimit) shouldRotate = true;
      if (isDisconnectIssue && rotateOnDisconnect) shouldRotate = true;
      if (is463Issue && rotateOn463) shouldRotate = true;

      if (!shouldRotate || accessibleSessions.length < 2) {
        // Jangan rotate jika trigger tidak diizinkan atau user tidak punya sesi cadangan
        return { sessionId: requestedId, rotated: false };
      }
    }

    // 3. Tentukan kandidat dalam Pool (HANYA DARI SESI MILIK USER TERSEBUT)
    let candidateIds = accessibleSessions.map((s) => s.id);

    // Filter jika ada pool filter yang diset untuk user ini
    let poolIds: string[] = [];
    try {
      const rawPool = readCfg('autorotate_pool_sessions');
      if (rawPool) poolIds = JSON.parse(rawPool);
      if (poolIds.length > 0) {
        candidateIds = candidateIds.filter((id) => poolIds.includes(id));
      }
    } catch {}

    // Jika requestedId ada tapi gagal, jangan sertakan lagi
    if (requestedId !== 'auto') {
      candidateIds = candidateIds.filter((id) => id !== requestedId);
    }
    if (opsi?.kecualikan?.length) {
      candidateIds = candidateIds.filter((id) => !opsi.kecualikan!.includes(id));
    }

    // 4. Cek Sticky Session jika diaktifkan
    if (stickySession && recipient) {
      const lastSessId = getLastSessionForRecipient(recipient);
      if (lastSessId && candidateIds.includes(lastSessId)) {
        const stickyHealth = checkHealth(lastSessId);
        if (stickyHealth.healthy) {
          // Jalur ketiga yang memilih sesi tanpa melewati langkah 7. Tanpa
          // pencatatan di sini, pengiriman yang memakai sticky session tidak
          // menghasilkan baris warm-up sama sekali.
          this.catatWarmup(lastSessId, recipient);
          return {
            sessionId: lastSessId,
            rotated: lastSessId !== requestedId,
            reason: `Mempertahankan riwayat chat kontak (Sticky Session: ${lastSessId})`,
          };
        }
      }
    }

    // 5. Filter kandidat yang benar-benar sehat
    const healthyCandidates = candidateIds
      .map((id) => ({ id, ...checkHealth(id) }))
      .filter((c) => c.healthy) as Array<{ id: string; healthy: true; sess: SessionInfo; ab: any }>;

    if (healthyCandidates.length === 0) {
      // Semua kandidat ditolak — inilah kasus yang PALING perlu tercatat, karena
      // pesan benar-benar tertahan. Sebelumnya justru di sini decision log kosong
      // sama sekali: tiap penolakan terjadi di dalam checkHealth() yang tidak
      // mencatat apa pun, lalu resolveSession() mengembalikan sesi dengan alasan
      // "semua sesi sedang limit" tanpa jejak guard mana yang menahan.
      //
      // Dicatat SATU baris (bukan satu per kandidat) supaya tidak mengulang
      // masalah duplikasi seperti pada warm-up. Rincian penolakan tiap sesi
      // disimpan di `metrics`, sehingga tetap bisa ditelusuri tanpa menambah baris.
      try {
        const rincian = candidateIds.map((id) => ({ sessionId: id, ...checkHealth(id) }));
        recordGuardDecision({
          sessionId: requestedId === 'auto' ? 'auto' : requestedId,
          guard: 'sessionHealth',
          decision: 'block',
          reason: `Tidak ada sesi sehat: ${rincian
            .map((r) => `${r.sessionId} (${(r as { reason?: string }).reason ?? 'tidak diketahui'})`)
            .join('; ')}`,
          recipientHash: hashRecipient(recipient),
          preset: requestedId === 'auto' ? null : getSessionAntiBanPreset(requestedId),
          metrics: {
            jumlahKandidat: candidateIds.length,
            penolakan: rincian.map((r) => ({
              sessionId: r.sessionId,
              reason: (r as { reason?: string }).reason ?? null,
            })),
          },
          threshold: null,
        });
      } catch {
        // Audit tidak boleh menggagalkan pemilihan sesi.
      }

      if (opsi?.tanpaCadangan) {
        return { sessionId: '', rotated: false, reason: 'Tidak ada sesi lain yang sehat di pool' };
      }
      if (requestedId === 'auto') {
        const fallbackId = accessibleSessions.find((s) => s.status === 'connected')?.id || accessibleSessions[0]?.id;
        if (!fallbackId) {
          throw new Error('Tidak ada sesi WhatsApp yang terhubung di akun Anda.');
        }
        return { sessionId: fallbackId, rotated: false, reason: 'Semua sesi di akun Anda sedang limit atau offline' };
      }
      return { sessionId: requestedId, rotated: false, reason: 'Tidak ada nomor cadangan yang sehat di akun Anda' };
    }

    // 6. Pilih berdasarkan Strategi
    let chosenId = healthyCandidates[0].id;

    if (strategy === 'least_loaded') {
      healthyCandidates.sort((a, b) => (a.sess.messagesSentToday || 0) - (b.sess.messagesSentToday || 0));
      chosenId = healthyCandidates[0].id;
    } else if (strategy === 'warmup_priority') {
      healthyCandidates.sort((a, b) => (b.sess.warmupDay || 1) - (a.sess.warmupDay || 1));
      chosenId = healthyCandidates[0].id;
    } else if (strategy === 'round_robin') {
      this.roundRobinIdx = (this.roundRobinIdx + 1) % healthyCandidates.length;
      chosenId = healthyCandidates[this.roundRobinIdx].id;
    }

    const isRotated = chosenId !== requestedId;

    // 7. Catat keputusan guard warm-up untuk sesi yang AKHIRNYA dipilih.
    //
    // Hanya di sini, bukan di dalam checkHealth(): checkHealth() dipanggil untuk
    // tiap kandidat sesi, sehingga satu pengiriman bisa menghasilkan beberapa
    // baris tanpa messageId. Di sini tepat satu baris per panggilan
    // resolveSession(), dan recipientHash terisi sehingga barisnya bisa
    // dikelompokkan per penerima.
    //
    // Konsekuensi yang diterima: tabel tidak tahu `messageId` karena
    // resolveSession() dipanggil SEBELUM pesan dibuat (lihat routes/pesan.ts).
    // Untuk mengaitkannya, `recipientHash` + `created_at` sudah cukup — dan itu
    // lebih baik daripada mencatat tiga kali tanpa penerima sama sekali.
    this.catatWarmup(chosenId, recipient, healthyCandidates.length);

    return {
      sessionId: chosenId,
      rotated: isRotated,
      reason: isRotated ? `Auto-rotate aktif (${strategy}) dialihkan ke ${chosenId}` : undefined,
    };
  }

  /**
   * Catat keputusan guard warm-up untuk satu penerima.
   *
   * Dipisah jadi metode karena dipanggil dari dua jalur `resolveSession()`:
   * jalur satu-sesi (langkah 1, paling umum) dan jalur rotasi (langkah 7).
   * Tanpa pemisahan ini, bentuk pencatatannya mudah menyimpang antar jalur.
   *
   * Tidak pernah melempar: audit tidak boleh menggagalkan pemilihan sesi.
   */
  private catatWarmup(sessionId: string, recipient: string, kandidatDiperiksa?: number): void {
    try {
      const ws = this.getAntiBan(sessionId).warmup.getStatus();
      const sisa = ws.todayLimit === -1 ? null : ws.todayLimit - ws.todaySent;
      recordGuardDecision({
        sessionId,
        guard: 'warmup',
        decision: 'allow',
        reason: ws.todayLimit === -1
          ? 'Kuota warm-up tanpa batas'
          : `Kuota warm-up tersisa ${sisa} dari ${ws.todayLimit}`,
        recipientHash: hashRecipient(recipient),
        preset: getSessionAntiBanPreset(sessionId),
        metrics: {
          phase: ws.phase,
          day: ws.day,
          todaySent: ws.todaySent,
          todayLimit: ws.todayLimit,
          ...(kandidatDiperiksa === undefined ? {} : { kandidatDiperiksa }),
        },
        threshold: { todayLimit: ws.todayLimit },
      });
    } catch {
      // Sengaja diam: pencatatan audit tidak boleh menggagalkan pemilihan sesi.
    }
  }

  getAntiBanStatus(sessionId: string) {
    try {
      const ab = this.getAntiBan(sessionId);
      const settings = getSessionAntiBanSettings(sessionId);
      const dbSession = dbListSessions().find((s: SessionInfo) => s.id === sessionId);
      return {
        numberProfile: dbSession?.numberProfile || 'mature',
        preset: settings.preset,
        // Untuk Custom: preset dasar merge; basePresetLama = Custom lama tanpa
        // basePreset (dasar Balanced), panel memperingatkan operator.
        basePreset: presetDasar(settings.preset, settings.config).id,
        basePresetLama: presetDasar(settings.preset, settings.config).lama,
        presets: ANTIBAN_PRESETS,
        // Nilai lengkap tiap preset dasar (default + preset), untuk isi cepat
        // dialog Custom di panel: ANTIBAN_PRESETS hanya memuat yang berbeda dari default.
        presetsLengkap: Object.fromEntries(PRESET_DASAR.map((id) => {
          const p = ANTIBAN_PRESETS[id];
          return [id, {
            rateLimiter: { ...DEFAULT_ANTIBAN_CONFIG, ...config.antiBan, ...p.rateLimiter },
            kontakBaru: { ...DEFAULT_KONTAK_BARU_CONFIG, ...p.kontakBaru },
            replyRatio: { ...p.replyRatio },
          }];
        })),
        currentConfig: {
          rateLimiter: ab.rateLimiter.getConfig(),
          replyRatio: ab.replyRatio.getConfig(),
          contactGraph: ab.contactGraph.getConfig(),
        },
        warmup: ab.warmup.getStatus(),
        rateLimiter: ab.rateLimiter.getStats(),
        timelock: ab.timelock.getState(),
        circadianMultiplier: ab.presence.getCircadianMultiplier(),
        reconnectMultiplier: ab.reconnect.multiplier,
        recovery: ab.recovery.exportState(),
        replyRatio: ab.replyRatio.getStats(),
        contactGraph: {
          ...ab.contactGraph.getStats(),
          batchApprovals: ab.contactGraph.getBatchApprovals(),
        },
        kontakBaru: {
          ...ab.kontakBaru.getStats(this.konteksKontakBaru(ab)),
          config: ab.kontakBaru.getConfig(),
          batasTanpaOptIn: ab.batasTanpaOptIn ?? null,
          modeDitandai: getKontakDitandai(sessionId),
          kaliDitandai: KALI_DITANDAI,
          bypass: this.statusBypassKontakBaru(sessionId),
          // Jumlah kontak ber-token dari penyimpanan Baileys (bisa tumpang
          // tindih dengan kontakDikenal/inbox). kontakDikenalToken hanya
          // menghitung token yang sudah dicek guard sejak proses berjalan.
          kontakBerToken: this.jumlahTokenKontak(sessionId),
          // Penerima delivered/read dalam 90 hari (kategori "riwayat", kuota ×3).
          kontakRiwayat: this.jumlahPenerimaBerriwayat(sessionId),
          hariRiwayat: HARI_RIWAYAT_KIRIM,
        },
        jamKirim: this.statusJamKirim(sessionId),
        healthDiakuiSampai: this.healthDiakui(sessionId) ? this.healthDiakuiSampai.get(sessionId) : null,
        // Health monitor: skor risiko ban, alasan, dan rekomendasi tindakan.
        health: this.getHealth(sessionId).getStatus(),
        lid: this.getLidResolver().getStats(),
      };
    } catch (e) {
      return null;
    }
  }

  /** Daftarkan penerima sebuah kampanye (dipakai dashboard sebelum blast). */
  approveBatchRecipients(sessionId: string, batchId: string, jids: string[]): { added: number; total: number } {
    const ab = this.getAntiBan(sessionId);
    const added = ab.contactGraph.approveBatchRecipients(jids, batchId);
    return { added, total: ab.contactGraph.getBatchRecipients(batchId).length };
  }

  /** Cabut approval: satu nomor pada satu batch, atau seluruh batch. */
  revokeBatchApproval(sessionId: string, batchId: string, jid?: string): { removed: number; total: number } {
    const ab = this.getAntiBan(sessionId);
    const removed = jid
      ? (ab.contactGraph.revokeBatchRecipient(jid, batchId) ? 1 : 0)
      : ab.contactGraph.revokeBatch(batchId);
    return { removed, total: ab.contactGraph.getBatchRecipients(batchId).length };
  }

  /** Status whitelist satu batch (untuk kolom per-nomor di dashboard). */
  getBatchApprovalStatus(sessionId: string, batchId: string): { batchId: string; count: number; recipients: string[] } {
    const ab = this.getAntiBan(sessionId);
    return {
      batchId,
      count: ab.contactGraph.getBatchRecipients(batchId).length,
      recipients: ab.contactGraph.getBatchRecipients(batchId),
    };
  }

  updateAntiBanSettings(sessionId: string, preset: string, customConfig?: any) {
    // Custom selalu disimpan bersama preset dasarnya: yang diminta, atau preset
    // yang aktif sebelum pindah ke Custom, atau basePreset Custom sebelumnya.
    // Custom lama tanpa basePreset dibiarkan tanpa (= Balanced, lihat presetDasar).
    let configSimpan = customConfig || null;
    if (preset === 'custom') {
      const sebelum = getSessionAntiBanSettings(sessionId);
      const base = isPresetDasar(customConfig?.basePreset)
        ? customConfig.basePreset
        : sebelum.preset !== 'custom' && isPresetDasar(sebelum.preset)
          ? sebelum.preset
          : isPresetDasar(sebelum.config?.basePreset)
            ? sebelum.config.basePreset
            : undefined;
      configSimpan = { ...(customConfig || {}), ...(base ? { basePreset: base } : {}) };
      if (!base) delete configSimpan.basePreset;
    }
    saveSessionAntiBanSettings(sessionId, preset, configSimpan);
    customConfig = configSimpan;
    // Reload / re-apply ke memory
    const ab = this.getAntiBan(sessionId);
    const dasar = presetDasar(preset, configSimpan);
    const targetPreset = dasar.preset;

    let mergedRateLimiter = { ...DEFAULT_ANTIBAN_CONFIG, ...config.antiBan };
    if (targetPreset && targetPreset.rateLimiter) {
      mergedRateLimiter = { ...mergedRateLimiter, ...targetPreset.rateLimiter };
    }
    if (customConfig?.rateLimiter) {
      mergedRateLimiter = { ...mergedRateLimiter, ...customConfig.rateLimiter };
    }
    ab.rateLimiter.updateConfig(mergedRateLimiter);

    let mergedReplyRatio = targetPreset ? { ...targetPreset.replyRatio } : {};
    if (customConfig?.replyRatio) {
      mergedReplyRatio = { ...mergedReplyRatio, ...customConfig.replyRatio };
    }
    ab.replyRatio.updateConfig(mergedReplyRatio);

    // Terapkan contact graph agar perubahan preset benar-benar sampai ke guard.
    // Tanpa ini, memilih preset 'broadcast' tidak akan mematikan handshake dan
    // memilih 'strict' tidak akan menyalakannya.
    let mergedContactGraph = {
      ...DEFAULT_CONTACT_GRAPH_CONFIG,
      ...(targetPreset?.contactGraph || {}),
    };
    if (customConfig?.contactGraph) {
      mergedContactGraph = { ...mergedContactGraph, ...customConfig.contactGraph };
    }
    ab.contactGraph.updateConfig(mergedContactGraph);

    ab.kontakBaru.updateConfig({
      ...DEFAULT_KONTAK_BARU_CONFIG,
      ...(targetPreset?.kontakBaru || {}),
      ...(customConfig?.kontakBaru || {}),
    });
    ab.batasTanpaOptIn = targetPreset?.kontakBaruTanpaOptIn;

    // Jika preset (dasar) broadcast atau dinonaktifkan, bersihkan cooldown lama yang tersangkut
    if (dasar.id === 'broadcast' || mergedReplyRatio.enabled === false) {
      ab.replyRatio.resetCooldown();
      this.persistAntiBan(sessionId);
    }

    this.evaluasiUlangJedaGuard(sessionId, 'Setelan anti-ban berubah');
    return this.getAntiBanStatus(sessionId);
  }

  /** Jendela jam kirim yang berlaku: setelan sesi bila ada, kalau tidak dari preset. */
  private jamKirimEfektif(sessionId: string) {
    const setelan = getJamKirimSetelan(sessionId);
    const jendelaPreset = this.getAntiBan(sessionId).rateLimiter.getConfig().jamKirim ?? null;
    const jendela = setelan.jendela ?? jendelaPreset;
    return { setelan, jendela, jendelaPreset, sumberJendela: setelan.jendela ? 'sesi' as const : 'preset' as const };
  }

  /** Jumlah pesan satuan yang lolos di luar jam kirim dalam 1 jam terakhir. */
  private hitungPesanSatuanLuarJam(sessionId: string, now = Date.now()): { jumlah: number; tertua: number | null } {
    const peta = this.pesanSatuanLuarJam.get(sessionId);
    if (!peta) return { jumlah: 0, tertua: null };
    let tertua: number | null = null;
    for (const [id, pada] of peta) {
      if (now - pada >= 3_600_000) peta.delete(id);
      else if (tertua === null || pada < tertua) tertua = pada;
    }
    return { jumlah: peta.size, tertua };
  }

  /** Status jam kirim untuk panel dan dashboard. */
  statusJamKirim(sessionId: string) {
    const ef = this.jamKirimEfektif(sessionId);
    const msSampaiBuka = msSampaiJamKirim(ef.jendela);
    return {
      jendela: ef.jendela,
      jendelaPreset: ef.jendelaPreset,
      sumberJendela: ef.sumberJendela,
      zona: ZONA_JAM_KIRIM,
      buka: msSampaiBuka === 0,
      msSampaiBuka,
      bypass: ef.setelan.bypass,
      pesanSatuanIkut: ef.setelan.pesanSatuanIkut,
      batasPesanSatuanPerJam: ef.setelan.batasPesanSatuanPerJam,
      pesanSatuanLuarJam1Jam: this.hitungPesanSatuanLuarJam(sessionId).jumlah,
    };
  }

  /**
   * Ubah sebagian setelan jam kirim sesi.
   *
   * Bila antrean sedang dijeda guard KARENA jam kirim, jeda itu dilepas supaya
   * setelan baru langsung berlaku; guard menilai ulang dan menjeda lagi kalau
   * masih perlu. Jeda manual dan jeda guard lain tidak disentuh.
   */
  setJamKirimSetelan(sessionId: string, ubah: Partial<SetelanJamKirim>) {
    const baru: SetelanJamKirim = { ...getJamKirimSetelan(sessionId), ...ubah };
    simpanJamKirimSetelan(sessionId, baru);
    this.evaluasiUlangJedaGuard(sessionId, 'Setelan jam kirim berubah');
    return this.statusJamKirim(sessionId);
  }

  /** Bypass kontak baru yang berlaku untuk pesan dengan batchId ini, atau null. */
  private bypassKontakBaruUntuk(sessionId: string, batchId?: string | null): BypassKontakBaru | null {
    const b = getBypassKontakBaru(sessionId);
    if (!b) return null;
    return b.batchId && b.batchId !== (batchId ?? null) ? null : b;
  }

  /** Status bypass kontak baru untuk panel/dashboard. */
  statusBypassKontakBaru(sessionId: string) {
    const b = getBypassKontakBaru(sessionId);
    if (!b) return { aktif: false as const, maksJam: MAKS_JAM_BYPASS_KONTAK_BARU };
    return { aktif: true as const, ...b, sisaMs: Math.max(0, b.sampai - Date.now()), maksJam: MAKS_JAM_BYPASS_KONTAK_BARU };
  }

  /**
   * Bypass darurat kuota kontak baru, berbatas waktu.
   *
   * Melewati kuota kontak baru per jam/hari (dan potongan rasio balasan) untuk
   * semua pesan antrean normal sesi ini, atau hanya satu kampanye. Tetap
   * berhenti saat lonjakan blokir, di awal warm-up, dan saat WhatsApp
   * membatasi kontak baru (463/475). Guard lain (jam kirim, batas kirim umum,
   * warm-up, risiko) tetap berlaku. Mati sendiri setelah `jam` jam.
   */
  setKontakBaruBypass(
    sessionId: string,
    input: { aktif: boolean; jam?: number; batchId?: string | null; alasan?: string | null; oleh?: { id: string; name?: string | null } | null },
  ) {
    if (!input.aktif) {
      simpanBypassKontakBaru(sessionId, null);
      console.log(`[session:${sessionId}] 🆕 Bypass kuota kontak baru dimatikan`);
    } else {
      const jam = Math.min(MAKS_JAM_BYPASS_KONTAK_BARU, Math.max(1, Math.floor(input.jam ?? 1)));
      const now = Date.now();
      simpanBypassKontakBaru(sessionId, {
        mulai: now,
        sampai: now + jam * 60 * 60 * 1000,
        batchId: input.batchId || null,
        alasan: input.alasan?.trim() || null,
        olehId: input.oleh?.id ?? null,
        olehNama: input.oleh?.name ?? null,
      });
      console.log(`[session:${sessionId}] 🆕 Bypass kuota kontak baru ${jam} jam${input.batchId ? ` untuk batch ${input.batchId}` : ''}`);
      // Pesan yang tertahan kuota kontak baru langsung dinilai ulang.
      this.evaluasiUlangJedaGuard(sessionId, 'Bypass kuota kontak baru dinyalakan');
      void this.processQueue(sessionId);
    }
    return this.getAntiBanStatus(sessionId);
  }

  /** Nyalakan/matikan bypass jam kirim blast untuk satu sesi. */
  setJamKirimBypass(sessionId: string, aktif: boolean) {
    this.setJamKirimSetelan(sessionId, { bypass: aktif });
    return this.getAntiBanStatus(sessionId);
  }

  /**
   * Ringkasan setelan anti-ban yang bisa diubah, untuk klien seperti
   * wa-broadcast-dashboard. Lebih ringkas dari getAntiBanStatus(): hanya
   * nilai setelan, pemakaian kuota saat ini, dan apa yang boleh diubah.
   */
  getAntiBanSettings(sessionId: string, opsi: { isAdmin: boolean }) {
    const status = this.getAntiBanStatus(sessionId);
    if (!status) return null;
    const rl = status.currentConfig.rateLimiter;
    const rr = status.currentConfig.replyRatio;
    const kb = status.kontakBaru;
    return {
      sessionId,
      preset: status.preset,
      basePreset: status.basePreset,
      basePresetLama: status.basePresetLama,
      presets: Object.values(ANTIBAN_PRESETS).map((p) => ({
        id: p.id,
        name: p.name,
        description: p.description,
        minDelayMs: p.rateLimiter.minDelayMs ?? null,
        maxDelayMs: p.rateLimiter.maxDelayMs ?? null,
        maxPerMinute: p.rateLimiter.maxPerMinute ?? null,
        maxPerHour: p.rateLimiter.maxPerHour ?? null,
        maxPerDay: p.rateLimiter.maxPerDay ?? null,
        kontakBaruPerHari: p.kontakBaru.maxPerHari ?? null,
        kontakBaruPerJam: p.kontakBaru.maxPerJam ?? null,
        kontakBaruTanpaOptIn: p.kontakBaruTanpaOptIn ?? null,
        jamKirim: p.rateLimiter.jamKirim ?? null,
        replyRatio: p.replyRatio.enabled !== false,
      })),
      jamKirim: status.jamKirim,
      batasKirim: {
        minDelayMs: rl.minDelayMs,
        maxDelayMs: rl.maxDelayMs,
        maxPerMinute: rl.maxPerMinute,
        maxPerHour: rl.maxPerHour,
        maxPerDay: rl.maxPerDay,
        terpakai: { jam: status.rateLimiter.lastHour, hari: status.rateLimiter.lastDay },
      },
      kontakBaru: {
        enabled: kb.enabled,
        maxPerHari: kb.config.maxPerHari,
        maxPerJam: kb.config.maxPerJam,
        kuotaHari: kb.anggaranHari,
        kuotaJam: kb.anggaranJam,
        terpakaiHari: kb.terpakaiHari,
        terpakaiJam: kb.terpakaiJam,
        batasTanpaOptIn: kb.batasTanpaOptIn,
        dihentikanSampai: kb.blokirStopSampai,
        peringatan: kb.faktor?.peringatan ?? null,
        // inbox dan tctoken bisa tumpang tindih (kebanyakan kontak yang pernah chat juga ber-token).
        kontakDikenal: { inbox: kb.kontakDikenal, tctoken: kb.kontakBerToken ?? kb.kontakDikenalToken },
        kontakRiwayat: kb.kontakRiwayat ?? null,
        // Bypass darurat berbatas waktu (lihat setKontakBaruBypass).
        bypass: kb.bypass,
      },
      // Perlakuan batch bertanda "penerima sudah mengenal nomor ini" (optIn).
      kontakDitandai: {
        mode: kb.modeDitandai,
        kali: kb.kaliDitandai,
        // Kuota yang BENAR-BENAR berlaku untuk batch bertanda saat ini:
        // null = tanpa kuota kontak baru (batasUmum & kelonggaran aktif);
        // saat kelonggaran dicabut sama dengan kuota kontak baru biasa.
        kuotaHari: !kb.kelonggaran.aktif ? kb.anggaranHari : kb.modeDitandai === 'batasUmum' ? null : kb.anggaranHari * kb.kaliDitandai,
        kuotaJam: !kb.kelonggaran.aktif ? kb.anggaranJam : kb.modeDitandai === 'batasUmum' ? null : kb.anggaranJam * kb.kaliDitandai,
        kelonggaranAktif: kb.kelonggaran.aktif,
        alasanDicabut: kb.kelonggaran.alasan,
        dicabutSampai: kb.kelonggaran.dicabutSampai,
        opsi: [
          {
            id: 'longgar',
            label: `Dilonggarkan ${kb.kaliDitandai}×`,
            keterangan: `Penerima yang belum dikenal sistem di batch bertanda boleh dikirimi ${kb.kaliDitandai}× kuota kontak baru. Bila tanda ternyata keliru dan penerima melapor, kerusakan tetap terbatas.`,
          },
          {
            id: 'batasUmum',
            label: 'Ikut batas umum sesi',
            keterangan: 'Batch bertanda tidak memakai kuota kontak baru, hanya batas umum sesi (per menit/jam/hari). Paling cepat; risiko pembatasan atau blokir WhatsApp ditanggung yang menandai.',
          },
        ],
      },
      replyRatio: {
        enabled: rr.enabled !== false,
        minRatio: rr.minRatio,
        minMessagesBeforeEnforce: rr.minMessagesBeforeEnforce,
        cooldownHours: rr.cooldownHoursOnViolation,
        kontakTertahan: status.replyRatio.contactsOnCooldown ?? 0,
      },
      warmup: {
        phase: status.warmup.phase,
        day: status.warmup.day,
        totalDays: status.warmup.totalDays,
        todaySent: status.warmup.todaySent,
        todayLimit: status.warmup.todayLimit,
      },
      numberProfile: status.numberProfile,
      izin: {
        ubahPreset: true,
        ubahCustom: opsi.isAdmin,
        ubahJamKirim: true,
        ubahKontakDitandai: true,
        bypassKontakBaru: true,
      },
    };
  }

  /**
   * Ubah perlakuan batch bertanda. Bila antrean sedang dijeda guard karena
   * kuota kontak baru, jeda itu dilepas supaya setelan baru langsung dinilai.
   */
  setKontakDitandai(sessionId: string, mode: ModeKontakDitandai) {
    simpanKontakDitandai(sessionId, mode);
    this.evaluasiUlangJedaGuard(sessionId, 'Setelan kontak ditandai berubah');
  }

  /**
   * Status "dikenal" sejumlah nomor untuk sesi ini, untuk pratinjau kampanye
   * di klien. Hanya sumbernya yang dikembalikan, bukan token.
   * `tokenDiperiksa: false` = sesi tidak aktif, sehingga tctoken tidak bisa
   * dicek dan nomor tanpa riwayat inbox tampil belum dikenal.
   */
  async cekKontakDikenal(sessionId: string, nomor: string[]): Promise<{
    tokenDiperiksa: boolean;
    hasil: { nomor: string; dikenal: boolean; sumber: SumberDikenal | null; riwayat: boolean }[];
  }> {
    const ab = this.getAntiBan(sessionId);
    let tokenDiperiksa = typeof this.engine.cekTokenKontak === 'function';
    const hasil: { nomor: string; dikenal: boolean; sumber: SumberDikenal | null; riwayat: boolean }[] = [];
    for (const n of nomor) {
      if (tokenDiperiksa && ab.kontakBaru.perluCekToken(n)) {
        try {
          const sampai = await this.engine.cekTokenKontak!(sessionId, n);
          if (sampai === undefined) tokenDiperiksa = false;
          else ab.kontakBaru.catatToken(n, sampai);
        } catch {
          tokenDiperiksa = false;
        }
      }
      const sumber = ab.kontakBaru.sumberDikenal(n);
      if (!sumber) this.muatRiwayatKontak(sessionId, ab, n);
      // riwayat = bukan dikenal, tetapi pernah delivered/read ≤ 90 hari (kuota ×3).
      hasil.push({ nomor: n, dikenal: sumber !== null, sumber, riwayat: !sumber && ab.kontakBaru.adaRiwayat(n) });
    }
    return { tokenDiperiksa, hasil };
  }

  resetReplyRatioCooldown(sessionId: string, jid?: string) {
    const ab = this.getAntiBan(sessionId);
    ab.replyRatio.resetCooldown(jid);
    this.persistAntiBan(sessionId);
    return ab.replyRatio.getStats();
  }

  // Map untuk melacak kegagalan beruntun (Circuit Breaker)
  private consecutiveFailures = new Map<string, number>();

  private async processQueue(sessionId: string) {
    if (this.processing.has(sessionId)) return;
    this.processing.add(sessionId);

    // Bersihkan penanda milik pesan yang selesai dikerjakan, apa pun cara
    // iterasinya berakhir (terkirim, gagal, ditahan guard, atau dibatalkan).
    const selesaiDikerjakan = () => {
      const jalan = this.sedangDiproses.get(sessionId);
      if (!jalan) return;
      // Pesan yang dibatalkan saat cek nomor bisa dikembalikan ke antrean oleh
      // guard yang menahannya. Tanpa pembersihan ini ia kehilangan tanda batal
      // dan terkirim belakangan walau statusnya di DB sudah `cancelled`.
      const alasanBatal = this.dibatalkanSaatJalan.get(jalan.id);
      if (alasanBatal !== undefined) {
        this.keluarkanDariAntrean(sessionId, jalan.id);
        updateMessageStatus(jalan.id, 'cancelled', alasanBatal);
      }
      this.dipaksaJalan.delete(jalan.id);
      this.dibatalkanSaatJalan.delete(jalan.id);
      this.pindahTertunda.delete(jalan.id);
      this.sedangDiproses.delete(sessionId);
    };

    try {
      const ab = this.getAntiBan(sessionId);

      while (true) {
        selesaiDikerjakan();

        // Cek status koneksi session sebelum mengirim
        let isConnected = true;
        try {
          const sInfo = await this.engine.getSessionInfo(sessionId);
          if (sInfo && sInfo.status !== 'connected') {
            isConnected = false;
          }
        } catch {}

        if (!isConnected) {
          console.warn(`[session:${sessionId}] Sesi belum terhubung (status offline/disconnected). Antrean ditahan sementara.`);
          break;
        }

        // 1. Prioritaskan pesan Priority (High) terlebih dahulu
        let msg: OutboundMessage | undefined;
        let isHighPriority = false;

        const pauseInfo = this.pausedSessions.get(sessionId);
        const prioritasDitahan = Boolean(pauseInfo?.isPaused && pauseInfo.semua);
        const priorityQueue = this.priorityQueues.get(sessionId);
        let dipaksa: { msg: OutboundMessage; prioritas: boolean } | undefined;
        // Pesan prioritas dari batch yang dijeda dilewati (tetap di antrean).
        const idxPrioritas = priorityQueue && !prioritasDitahan
          ? priorityQueue.findIndex((m) => !this.isBatchDijeda(m.batchId))
          : -1;
        if (idxPrioritas >= 0) {
          msg = priorityQueue!.splice(idxPrioritas, 1)[0];
          isHighPriority = true;
        } else if ((dipaksa = this.ambilPesanDipaksa(sessionId))) {
          // 1b. Start satuan: lolos dari jeda sesi dan jeda batch.
          msg = dipaksa.msg;
          isHighPriority = dipaksa.prioritas;
        } else {
          // 2. Jika tidak ada pesan Priority, ambil dari antrean blast reguler
          const normalQueue = this.normalQueues.get(sessionId);
          if (!normalQueue || normalQueue.length === 0) {
            break; // Kedua antrean kosong, selesai!
          }

          // Cek apakah antrean normal sedang di-pause per sesi. Jeda khusus
          // blast (jam kirim) tidak menahan pesan satuan.
          const hanyaBatchDitahan = Boolean(pauseInfo?.isPaused && pauseInfo.hanyaBatch);
          if (pauseInfo?.isPaused && !hanyaBatchDitahan) {
            console.log(`[session:${sessionId}] ⏸️ Antrean blast sedang dijeda (${pauseInfo.reason}). Menunggu resume.`);
            break; // Keluar loop, pesan tetap tersimpan di normalQueue
          }

          // Fair-Queueing / Interleaving per-batch:
          // Agar kampanye baru tidak tertahan berjam-jam di belakang kampanye besar yang sedang berjalan.
          const candidateIndices: number[] = [];
          for (let i = 0; i < normalQueue.length; i++) {
            const bId = normalQueue[i].batchId;
            if (!this.isBatchDijeda(bId) && !(hanyaBatchDitahan && bId)) {
              candidateIndices.push(i);
            }
          }

          if (candidateIndices.length === 0 && hanyaBatchDitahan) {
            console.log(`[session:${sessionId}] ⏸️ Antrean blast dijeda (${pauseInfo!.reason}); tidak ada pesan satuan yang menunggu.`);
            break;
          }
          if (candidateIndices.length === 0) {
            // Semua pesan yang tersisa di antrean normal saat ini sedang dalam batch yang di-pause!
            console.log(`[session:${sessionId}] ⏸️ Seluruh pesan tersisa di antrean (${normalQueue.length}) berasal dari batch yang sedang dijeda. Menunggu resume batch.`);
            break;
          }

          // Kumpulkan batchId unik dari pesan-pesan yang aktif
          const activeBatches = Array.from(new Set(candidateIndices.map((i) => normalQueue[i].batchId || 'standalone')));
          let targetIdx = candidateIndices[0];

          // Kampanye yang diberi bypass darurat kuota kontak baru didahulukan
          // sampai habis. Tanpa ini giliran bergilir jatuh ke kampanye lain yang
          // masih tertahan kuota, guard menjeda SELURUH antrean sesi, dan pesan
          // darurat ikut tertahan di belakangnya.
          const batchBypass = getBypassKontakBaru(sessionId)?.batchId ?? null;
          const idxBypass = batchBypass ? candidateIndices.find((i) => normalQueue[i].batchId === batchBypass) : undefined;

          if (idxBypass !== undefined) {
            targetIdx = idxBypass;
            this.lastServedBatchPerSession.set(sessionId, batchBypass!);
          } else if (activeBatches.length > 1) {
            const lastBatch = this.lastServedBatchPerSession.get(sessionId);
            const lastIdx = lastBatch ? activeBatches.indexOf(lastBatch) : -1;
            const nextBatch = activeBatches[(lastIdx + 1) % activeBatches.length];
            const foundIdx = candidateIndices.find((i) => (normalQueue[i].batchId || 'standalone') === nextBatch);
            if (foundIdx !== undefined) {
              targetIdx = foundIdx;
              this.lastServedBatchPerSession.set(sessionId, nextBatch);
            }
          } else if (activeBatches.length === 1) {
            this.lastServedBatchPerSession.set(sessionId, activeBatches[0]);
          }

          msg = normalQueue.splice(targetIdx, 1)[0];
        }

        if (!msg) break;
        this.sedangDiproses.set(sessionId, { id: msg.id, prioritas: isHighPriority });

        // 3. Validasi format nomor
        const formatCheck = validatePhoneFormat(msg.to);
        if (!formatCheck.valid) {
          console.warn(`[session:${sessionId}] Format nomor tidak valid: ${msg.to} (${formatCheck.reason})`);
          updateMessageStatus(msg.id, 'invalid_number', formatCheck.reason);
          msg.status = 'invalid_number';
          continue;
        }
        msg.to = formatCheck.normalized;

        // JID kanonik: buang device suffix, lalu resolve LID<->PN.
        // Mode default 'log' hanya melaporkan; 'enforce' baru mengubah JID.
        const jid = this.getLidResolver().resolveCanonical(`${msg.to}@s.whatsapp.net`, 'processQueue');
        const content = msg.text || msg.caption || '';

        // 4. Pengecekan Anti-Ban (jalur blast)
        //
        // Guard di bawah ini bersifat SEMENTARA: pesan TIDAK ditandai 'failed'
        // (permanen, hilang dari antrean), melainkan dikembalikan ke depan antrean
        // lalu antrean dijeda sampai blokirnya lewat — lihat scheduleAutoResume().
        // `retryInMs: null` = menunggu keputusan operator, tanpa lanjut otomatis.
        //
        // Warm-up kini juga diperiksa di sini. Sebelumnya hanya di
        // resolveSession(), yang pada instalasi satu sesi cuma mencatat 'allow',
        // sehingga kuota warm-up tidak pernah menahan apa pun.
        if (!isHighPriority) {
          let blocked: { reason: string; retryInMs: number | null; hanyaBatch?: boolean } | null = null;

          // Setiap guard di bawah dicatat hasilnya lewat evaluateGuard(), termasuk
          // yang MELOLOSKAN. Guard yang menahan sudah punya console.warn, tapi yang
          // meloloskan tidak meninggalkan jejak apa pun — padahal justru itu yang
          // dibutuhkan untuk menjawab "kenapa 50 pesan ini lolos". Tanpa catatan
          // 'allow', audit hanya bisa menunjukkan penolakan, bukan kelonggaran.
          const decisionBase = {
            sessionId,
            messageId: msg.id,
            batchId: msg.batchId ?? null,
            recipientHash: hashRecipient(msg.to),
            preset: getSessionAntiBanPreset(sessionId),
          };
          const catatBlok = (guard: 'healthRisk' | 'jamKirim' | 'warmup' | 'optOut', reason: string, metrics?: Record<string, unknown>) =>
            recordGuardDecision({ ...decisionBase, guard, decision: 'block', reason, metrics: metrics ?? null, threshold: null });

          // 4a. Opt-out: orang yang pernah minta STOP ke chatbot tidak dikirimi
          // blast. Mereka penerima yang paling mungkin melapor.
          if (msg.batchId && isOptedOut(sessionId, msg.to)) {
            catatBlok('optOut', 'Penerima sudah meminta berhenti (opt-out)');
            updateMessageStatus(msg.id, 'cancelled', 'Penerima sudah meminta berhenti (opt-out)');
            msg.status = 'cancelled';
            continue;
          }

          // 4b. Risiko critical dari health monitor. Dulu `autoPauseAt` hanya
          // konfigurasi: tidak ada jalur kirim yang memeriksanya.
          const health = this.getHealth(sessionId);
          if (health.isPaused() && !this.healthDiakui(sessionId)) {
            const st = health.getStatus();
            const alasan = `Risiko ban CRITICAL (skor ${st.score}): ${st.reasons[0]}. Lanjutkan manual bila sudah ditinjau.`;
            catatBlok('healthRisk', alasan, { score: st.score, risk: st.risk });
            blocked = { reason: `🩺 ${alasan}`, retryInMs: null };
          }

          // 4c. Jam kirim. Jitter 0-20 menit supaya antrean tidak serentak
          // keluar tepat saat jendela dibuka.
          //
          // Yang dilewatkan di luar jam kirim (guard lain tetap berlaku):
          // - semua pesan bila bypass sesi menyala;
          // - Start satuan dari operator (keputusan sadar);
          // - pesan satuan (tanpa batchId), maks. N per jam, kecuali sesi
          //   memilih pesan satuan ikut jam kirim. Batas ini mencegah blast
          //   dipecah menjadi kiriman satuan di malam hari.
          if (!blocked) {
            const { jendela, setelan } = this.jamKirimEfektif(sessionId);
            const tunggu = msSampaiJamKirim(jendela);
            if (tunggu > 0 && jendela) {
              const teksJendela = `${jendela.mulai}.00-${jendela.selesai}.00`;
              const lolos = (reason: string, metrics: Record<string, unknown>) =>
                recordGuardDecision({ ...decisionBase, guard: 'jamKirim', decision: 'allow', reason, metrics: { msSampaiBuka: tunggu, ...metrics }, threshold: null });
              const satuan = !msg.batchId;
              const hitung = satuan ? this.hitungPesanSatuanLuarJam(sessionId) : { jumlah: 0, tertua: null };

              if (setelan.bypass) {
                lolos(`Di luar jam kirim (${teksJendela}), dilewati karena bypass jam kirim aktif`, { bypass: true });
              } else if (dipaksa) {
                lolos(`Di luar jam kirim (${teksJendela}), dilewati karena Start satuan dari operator`, { startSatuan: true });
              } else if (satuan && !setelan.pesanSatuanIkut && hitung.jumlah < setelan.batasPesanSatuanPerJam) {
                if (!this.pesanSatuanLuarJam.has(sessionId)) this.pesanSatuanLuarJam.set(sessionId, new Map());
                this.pesanSatuanLuarJam.get(sessionId)!.set(msg.id, Date.now());
                lolos(
                  `Di luar jam kirim (${teksJendela}), pesan satuan ${hitung.jumlah + 1}/${setelan.batasPesanSatuanPerJam} per jam`,
                  { pesanSatuan: true, jumlah1Jam: hitung.jumlah + 1, batas: setelan.batasPesanSatuanPerJam },
                );
              } else if (satuan && !setelan.pesanSatuanIkut) {
                const alasan = `Di luar jam kirim (${teksJendela}): batas pesan satuan ${setelan.batasPesanSatuanPerJam}/jam tercapai`;
                catatBlok('jamKirim', alasan, { msSampaiBuka: tunggu, pesanSatuan: true, jumlah1Jam: hitung.jumlah });
                const pulih = hitung.tertua !== null ? hitung.tertua + 3_600_000 - Date.now() : 60_000;
                blocked = { reason: `🌙 ${alasan}`, retryInMs: Math.min(tunggu, Math.max(5_000, pulih)) };
              } else {
                const alasan = `Di luar jam kirim blast (${teksJendela})`;
                catatBlok('jamKirim', alasan, { msSampaiBuka: tunggu });
                // Hanya blast yang ditahan; pesan satuan di belakangnya tetap jalan.
                blocked = { reason: `🌙 ${alasan}`, retryInMs: tunggu + Math.floor(Math.random() * 20 * 60_000), hanyaBatch: Boolean(msg.batchId) };
              }
            }
          }

          // 4d. Warm-up harian.
          if (!blocked && !ab.warmup.canSend()) {
            const ws = ab.warmup.getStatus();
            const alasan = `Kuota warm-up hari ke-${ws.day} habis (${ws.todaySent}/${ws.todayLimit})`;
            catatBlok('warmup', alasan, { day: ws.day, todaySent: ws.todaySent, todayLimit: ws.todayLimit });
            blocked = { reason: `🌱 ${alasan}`, retryInMs: ab.warmup.msKeHariBerikut() };
          }

          if (!blocked) {
            const recoveryDecision = evaluateGuard(
              { ...decisionBase, guard: 'recovery' },
              () => ab.recovery.beforeSend(),
              { allowReason: 'Tidak ada pemulihan ban yang aktif' },
            );
            if (!recoveryDecision.allowed) {
              blocked = { reason: `🚑 ${recoveryDecision.reason}`, retryInMs: ab.recovery.remainingMs() };
            }
          }

          if (!blocked) {
            // Kontak dikenal (pernah mengirim pesan ke kita, atau punya tctoken)
            // tetap boleh dikirimi saat timelock: 463 hanya membatasi kontak baru,
            // dan tctoken justru yang dipakai server untuk membedakannya.
            await this.muatTokenKontak(sessionId, ab, msg.to);
            const timelockDecision = evaluateGuard(
              { ...decisionBase, guard: 'timelock' },
              () => (ab.kontakBaru.sumberDikenal(msg.to) === 'tctoken' ? { allowed: true } : ab.timelock.canSend(jid)),
              { allowReason: 'Tidak ada timelock 463 aktif, atau penerima kontak dikenal' },
            );
            if (!timelockDecision.allowed) {
              blocked = { reason: `⛔ ${timelockDecision.reason}`, retryInMs: ab.timelock.remainingMs() };
            }
          }

          if (!blocked) {
            // Metrik reply-ratio disertakan supaya keputusan bisa direproduksi:
            // "rasio 0/12 saat ambang 10%" jauh lebih informatif daripada
            // sekadar 'allow'/'block'.
            const rrStats = ab.replyRatio.getStats();
            const rr = evaluateGuard(
              { ...decisionBase, guard: 'replyRatio' },
              () => ab.replyRatio.beforeSend(jid),
              {
                allowReason: ab.replyRatio.getConfig().enabled
                  ? 'Reply ratio masih di atas ambang'
                  : 'Guard reply ratio NONAKTIF pada preset ini',
                threshold: {
                  enabled: ab.replyRatio.getConfig().enabled,
                  minRatio: ab.replyRatio.getConfig().minRatio,
                  minMessagesBeforeEnforce: ab.replyRatio.getConfig().minMessagesBeforeEnforce,
                },
                metrics: { globalSent: rrStats.globalSent, globalReceived: rrStats.globalReceived },
              },
            );
            if (!rr.allowed) {
              blocked = { reason: `📉 ${rr.reason}`, retryInMs: ab.replyRatio.remainingMs(jid) };
            }
          }

          if (!blocked) {
            // 4h. Anggaran kontak baru — menggantikan contact graph, yang
            // "handshake"-nya hanya penundaan dan selalu dilewati blast karena
            // setiap penerima otomatis di-whitelist batch-nya sendiri.
            //
            // Urutan: dikenal (inbox) → dikenal (tctoken) → batch bertanda
            // "penerima sudah mengenal" (optIn) → kontak baru.
            await this.muatTokenKontak(sessionId, ab, msg.to);
            this.muatRiwayatKontak(sessionId, ab, msg.to);
            const modeDitandai = getKontakDitandai(sessionId);
            const bypass = this.bypassKontakBaruUntuk(sessionId, msg.batchId);
            const kb = ab.kontakBaru.canSend(
              msg.to,
              { ...this.konteksKontakBaru(ab, { ditandai: Boolean(msg.optIn), modeDitandai }), bypass: Boolean(bypass) },
            );
            const kbCfg = ab.kontakBaru.getConfig();
            const alasanLolos = (() => {
              if (kb.kategori === 'inbox') return 'Kontak dikenal (pernah mengirim pesan ke sesi ini)';
              if (kb.kategori === 'tctoken') return 'Kontak dikenal (punya token kontak tepercaya WhatsApp)';
              if (kb.metrics.enabled === false) return 'Anggaran kontak baru tidak aktif';
              if (kb.metrics.sudahDihitung) return 'Nomor ini sudah dihitung dalam 24 jam terakhir';
              if (bypass) {
                const jam = new Date(bypass.sampai).toLocaleTimeString('id-ID', { timeZone: ZONA_JAM_KIRIM, hour: '2-digit', minute: '2-digit' });
                return `Bypass darurat kuota kontak baru aktif sampai ${jam}${bypass.alasan ? ` (${bypass.alasan})` : ''}`;
              }
              if (kb.kategori === 'ditandai' && kb.metrics.kelonggaranAktif && modeDitandai === 'batasUmum') return 'Batch bertanda "penerima sudah mengenal": ikut batas umum sesi';
              const label = !kb.metrics.kelonggaranAktif
                ? 'Kontak baru masih dalam kuota'
                : kb.kategori === 'ditandai'
                  ? `Kontak bertanda masih dalam kuota ×${KALI_DITANDAI}`
                  : `Kontak berriwayat kirim (≤${HARI_RIWAYAT_KIRIM} hari) masih dalam kuota ×${KALI_DITANDAI}`;
              return `${label} (${kb.metrics.terpakaiHari ?? '-'}/${kb.metrics.hari ?? '-'} per 24 jam)`;
            })();
            recordGuardDecision({
              ...decisionBase,
              guard: 'kontakBaru',
              decision: kb.allowed ? 'allow' : 'block',
              reason: kb.allowed ? alasanLolos : kb.reason ?? 'Kuota kontak baru habis',
              metrics: { ...kb.metrics, kategori: kb.kategori, optIn: Boolean(msg.optIn), ...(bypass ? { bypassSampai: bypass.sampai, bypassBatchId: bypass.batchId } : {}) },
              threshold: {
                maxPerHari: ab.batasTanpaOptIn?.maxPerHari ?? kbCfg.maxPerHari,
                maxPerJam: ab.batasTanpaOptIn?.maxPerJam ?? kbCfg.maxPerJam,
                // Batas yang BENAR-BENAR dipakai untuk pesan ini (setelah faktor
                // umur/reputasi/blokir dan pengali kategori). maxPerHari/maxPerJam
                // di atas hanya batas dasar config. null = tidak dibatasi kuota
                // kontak baru (kontak dikenal, guard nonaktif, atau batasUmum).
                batasEfektif: {
                  hari: typeof kb.metrics.hari === 'number' ? kb.metrics.hari : null,
                  jam: typeof kb.metrics.jam === 'number' ? kb.metrics.jam : null,
                  kali: typeof kb.metrics.kali === 'number' ? kb.metrics.kali : null,
                  kategori: kb.kategori,
                  faktor: kb.metrics.umur !== undefined
                    ? { umur: kb.metrics.umur, reputasi: kb.metrics.reputasi, blokir: kb.metrics.blokir }
                    : null,
                },
                kaliDitandai: KALI_DITANDAI,
                modeDitandai,
                rasioMenahan: kbCfg.rasioMenahan,
                minRasioBalasan: kbCfg.minRasioBalasan,
              },
            });
            if (!kb.allowed) {
              blocked = { reason: `🆕 ${kb.reason}`, retryInMs: kb.retryInMs };
            }
          }

          if (blocked) {
            this.holdMessageAtFront(sessionId, msg);
            if (this.pausedSessions.get(sessionId)?.isPaused) {
              // Hanya pesan start satuan yang bisa sampai sini saat sesi dijeda.
              // Alasan jeda operator tidak ditimpa dan auto-resume tidak dijadwalkan,
              // karena auto-resume akan membuka seluruh antrean yang sengaja dijeda.
              console.warn(`[session:${sessionId}] ${blocked.reason} — start satuan pesan ${msg.id} ditahan guard, antrean tetap dijeda.`);
              break;
            }
            console.warn(`[session:${sessionId}] ${blocked.reason} — pesan ditahan, antrean ${blocked.hanyaBatch ? 'blast' : ''} dijeda sementara.`);
            this.pauseQueue(sessionId, blocked.reason, { hanyaBatch: blocked.hanyaBatch });
            if (blocked.retryInMs === null) {
              console.warn(`[session:${sessionId}] Jeda menunggu keputusan operator — tidak dijadwalkan auto-resume.`);
            } else {
              this.scheduleAutoResume(sessionId, blocked.retryInMs);
            }
            // Jeda khusus blast: lanjut ke pesan satuan berikutnya.
            if (blocked.hanyaBatch) continue;
            break;
          }
        }

        // 5. Cek nomor terdaftar di WhatsApp, lewat cache 30 hari.
        //
        // Tanpa cache, setiap pesan memicu satu pencarian ke server WhatsApp —
        // pencarian nomor massal adalah pola scraping. Dulu kegagalan cek juga
        // dianggap "nomor ada" lalu pesan tetap dikirim.
        if (typeof this.engine.checkOnWhatsApp === 'function') {
          let ada = getCekNomor(msg.to);
          if (ada === null) {
            try {
              const check = await this.engine.checkOnWhatsApp(sessionId, msg.to);
              ada = Boolean(check.exists);
              simpanCekNomor(msg.to, ada);
            } catch (err: any) {
              console.warn(`[session:${sessionId}] Gagal verifikasi WhatsApp untuk ${msg.to}: ${err?.message || err} — pesan ditahan, dicoba lagi 60 detik.`);
              recordGuardDecision({
                sessionId,
                guard: 'cekNomor',
                decision: 'block',
                reason: `Cek nomor gagal: ${err?.message || err}`,
                messageId: msg.id,
                batchId: msg.batchId ?? null,
                recipientHash: hashRecipient(msg.to),
                preset: getSessionAntiBanPreset(sessionId),
                metrics: null,
                threshold: null,
              });
              if (isHighPriority) {
                if (!this.priorityQueues.has(sessionId)) this.priorityQueues.set(sessionId, []);
                this.priorityQueues.get(sessionId)!.unshift(msg);
              } else {
                this.holdMessageAtFront(sessionId, msg);
              }
              const coba = setTimeout(() => void this.processQueue(sessionId), 60_000);
              if (typeof coba.unref === 'function') coba.unref();
              break;
            }
          }
          if (!ada) {
            console.warn(`[session:${sessionId}] Nomor ${msg.to} TIDAK terdaftar di WhatsApp`);
            updateMessageStatus(msg.id, 'not_registered', 'Nomor tidak terdaftar di WhatsApp');
            msg.status = 'not_registered';
            continue;
          }
        }

        // Tampil online hanya selama sesi aktif mengirim.
        await this.tandaiAktif(sessionId);

        // 6. Rate Limiter & Delay Pacing
        if (isHighPriority) {
          // Jalur Prioritas Tinggi (balasan chatbot & balasan manual operator):
          // pajak jeda dibuat sependek mungkin karena lawan bicaranya sedang
          // menunggu, tetapi sinyal "sedang mengetik" tetap dikirim lebih dulu.
          //
          // Sebelumnya jalur ini hanya diam 1 detik lalu mengirim: dari sisi
          // penerima balasan muncul tiba-tiba tanpa tanda apa pun, padahal
          // justru inilah percakapan yang paling terasa sebagai manusia. Rencana
          // presence-nya dipakai bersama jalur blast supaya durasinya ikut
          // panjang pesan, tidak dipatok satu detik.
          const rencana = ab.presence.computeTypingPlan(content.length);
          const totalMengetik = rencana.reduce((n, s) => n + s.durationMs, 0);
          // Dibatasi 8 detik: balasan chatbot yang "mengetik" lebih lama dari itu
          // terbaca sebagai bot yang macet.
          const batas = 8000;
          const skala = totalMengetik > batas ? batas / totalMengetik : 1;

          msg.jitterDelayMs = Math.round(totalMengetik * skala);
          updateMessageStatus(msg.id, 'pacing', undefined, msg.jitterDelayMs);

          if (typeof this.engine.sendPresence === 'function') {
            try {
              for (const step of rencana) {
                const durasi = Math.round(step.durationMs * skala);
                await this.engine.sendPresence(sessionId, jid, step.state);
                if (durasi > 0) await new Promise((r) => setTimeout(r, durasi));
              }
            } catch {
              // Presence bersifat kosmetik: kegagalannya tidak boleh menahan
              // pengiriman, dan beberapa versi WhatsApp mengabaikannya diam-diam.
            }
          } else if (msg.jitterDelayMs > 0) {
            // Engine tanpa dukungan presence tetap perlu jeda, kalau tidak
            // pesan terkirim tanpa jeda sama sekali.
            await new Promise((r) => setTimeout(r, msg.jitterDelayMs));
          }
        } else {
          // Jalur Blast Normal: Cek delay & batasan
          const delayCheck = ab.rateLimiter.getDelayReason(msg.to, content);
          const rlCfg = ab.rateLimiter.getConfig();
          const rlStats = ab.rateLimiter.getStats();

          // Alasan 'allow' di sini sengaja memuat jeda & pemakaian kuota, karena
          // inilah satu-satunya tempat yang tahu berapa dekat pengiriman ke ambang
          // batas. Tanpa angka ini, audit hanya bisa bilang "lolos" tanpa bisa
          // menjawab "lolos karena masih jauh, atau karena ambangnya terlalu tinggi".
          recordGuardDecision({
            sessionId,
            guard: 'rateLimiter',
            decision: delayCheck.allowed ? 'allow' : 'block',
            reason: delayCheck.allowed
              ? `Lolos: jeda ${Math.round(delayCheck.delayMs / 1000)}s, ${rlStats.lastHour}/${rlCfg.maxPerHour} per jam, ${rlStats.lastDay}/${rlCfg.maxPerDay} per hari`
              : delayCheck.reason ?? 'Batas blast tercapai',
            messageId: msg.id,
            batchId: msg.batchId ?? null,
            recipientHash: hashRecipient(msg.to),
            preset: getSessionAntiBanPreset(sessionId),
            metrics: {
              delayMs: delayCheck.delayMs,
              lastMinute: rlStats.lastMinute,
              lastHour: rlStats.lastHour,
              lastDay: rlStats.lastDay,
              knownChats: rlStats.knownChats,
              recipientKnown: ab.rateLimiter.isKnownChat(msg.to),
            },
            threshold: {
              maxPerMinute: rlCfg.maxPerMinute,
              maxPerHour: rlCfg.maxPerHour,
              maxPerDay: rlCfg.maxPerDay,
              minDelayMs: rlCfg.minDelayMs,
              maxDelayMs: rlCfg.maxDelayMs,
              newChatDelayMs: rlCfg.newChatDelayMs,
              maxIdenticalMessages: rlCfg.maxIdenticalMessages,
              burstAllowance: rlCfg.burstAllowance,
            },
          });

          if (!delayCheck.allowed) {
            // Kembalikan pesan ke depan antrean normal agar TIDAK GAGAL dan TIDAK HILANG!
            this.holdMessageAtFront(sessionId, msg);
            if (this.pausedSessions.get(sessionId)?.isPaused) {
              console.warn(`[session:${sessionId}] ⏸️ Batas blast tercapai (${delayCheck.reason}) — start satuan pesan ${msg.id} ditahan, antrean tetap dijeda.`);
              break;
            }
            console.warn(`[session:${sessionId}] ⏸️ Batas blast tercapai (${delayCheck.reason}). Auto-pause antrean.`);

            // Set status sesi ke auto-pause, lalu jadwalkan resume otomatis
            this.pauseQueue(sessionId, delayCheck.reason || 'Batas blast harian tercapai');
            this.scheduleAutoResume(sessionId, delayCheck.delayMs > 0 ? delayCheck.delayMs : 60_000);
            break;
          }

          // Satu anggaran waktu per pesan: jeda acak preset (+ kontak baru),
          // disesuaikan faktor reconnect & jam, lalu dibagi menjadi diam →
          // mengetik → kirim. Durasi mengetik diambil dari DALAM anggaran ini.
          // Dulu mengetik (berdasar panjang pesan × faktor jam sampai ×6)
          // ditambahkan setelah jeda yang sudah dibatasi 60 detik, sehingga satu
          // pesan blast bisa tertahan 1,5–4 menit dan perkiraan di panel meleset.
          let totalDelay = delayCheck.delayMs;
          const distraction = ab.presence.shouldPauseForDistraction();
          const reconnectMult = Math.max(0.2, ab.reconnect.multiplier || 1);
          const faktorJam = ab.presence.getCircadianMultiplier();
          // Distraksi manusiawi tidak boleh dibagi dengan faktor reconnect agar tidak meledak menjadi jam-jaman
          totalDelay = Math.round((totalDelay / reconnectMult) * faktorJam) + (distraction.pause ? distraction.durationMs : 0);
          // Safety Cap: total per pesan (termasuk mengetik) maksimal 60 detik
          totalDelay = Math.min(totalDelay, 60_000);

          // Blast meniru admin yang menempel teks: indikator mengetik singkat.
          const { diamMs, rencana } = bagiAnggaranJeda(
            totalDelay,
            ab.presence.computeTypingPlan(content.length, 'tempel'),
          );
          const bisaPresence = typeof this.engine.sendPresence === 'function';
          // Tanpa dukungan presence, seluruh anggaran dipakai diam.
          const jedaDiam = bisaPresence ? diamMs : totalDelay;

          msg.jitterDelayMs = totalDelay;
          updateMessageStatus(msg.id, 'pacing', undefined, totalDelay);
          if (totalDelay > 3000) {
            console.log(`[session:${sessionId}] ⏳ Pacing ${Math.round(totalDelay / 1000)}s (diam ${Math.round(jedaDiam / 1000)}s + mengetik) sebelum mengirim pesan ${msg.id}...`);
          }
          if (jedaDiam > 0) await new Promise((r) => setTimeout(r, jedaDiam));

          // Human Typing Presence
          if (bisaPresence) {
            try {
              for (const step of rencana) {
                await this.engine.sendPresence!(sessionId, jid, step.state);
                if (step.durationMs > 0) await new Promise((r) => setTimeout(r, step.durationMs));
              }
            } catch {}
          }
        }

        // 6b. Jeda aman bisa sampai 60 detik. Operator yang menekan Stop atau
        // Jeda selama itu mengharapkan pesan ini TIDAK keluar, jadi keduanya
        // diperiksa lagi tepat sebelum dikirim.
        const alasanBatal = this.dibatalkanSaatJalan.get(msg.id);
        if (alasanBatal !== undefined) {
          updateMessageStatus(msg.id, 'cancelled', alasanBatal);
          console.log(`[session:${sessionId}] 🛑 Pesan ${msg.id} dibatalkan saat pacing — tidak dikirim.`);
          continue;
        }
        const jedaSekarang = this.pausedSessions.get(sessionId);
        const tertahanJedaSesi = Boolean(
          jedaSekarang?.isPaused
          && (!isHighPriority || jedaSekarang.semua)
          // Jeda khusus blast tidak menahan pesan satuan.
          && !(jedaSekarang.hanyaBatch && !msg.batchId),
        );
        const tertahanJedaBatch = this.isBatchDijeda(msg.batchId);
        if ((tertahanJedaSesi || tertahanJedaBatch) && !this.dipaksaJalan.has(msg.id)) {
          kembalikanKeAntrean(msg.id);
          msg.status = 'queued';
          if (isHighPriority) {
            if (!this.priorityQueues.has(sessionId)) this.priorityQueues.set(sessionId, []);
            this.priorityQueues.get(sessionId)!.unshift(msg);
          } else {
            this.holdMessageAtFront(sessionId, msg);
          }
          if (tertahanJedaSesi && !jedaSekarang!.hanyaBatch) {
            console.log(`[session:${sessionId}] ⏸️ Antrean dijeda saat pesan ${msg.id} pacing — dikembalikan ke antrean.`);
            break;
          }
          // Jeda batch hanya menahan batch itu; pesan lain di sesi ini tetap jalan.
          console.log(`[session:${sessionId}][batch:${msg.batchId}] ⏸️ Batch dijeda saat pesan ${msg.id} pacing — dikembalikan ke antrean.`);
          continue;
        }

        // 6c. Koneksi bisa putus selama jeda (sampai 60 detik). Pesan yang
        // belum dikirim dikembalikan ke antrean, bukan dicoba ke socket
        // tertutup lalu dicatat gagal.
        let tersambung = true;
        try {
          tersambung = (await this.engine.getSessionInfo(sessionId))?.status === 'connected';
        } catch {}
        if (!tersambung) {
          if (this.kembalikanKarenaPutus(sessionId, msg, isHighPriority, 'Sesi terputus saat jeda sebelum kirim')) break;
          continue;
        }

        // 7. Kirim ke WhatsApp Socket
        updateMessageStatus(msg.id, 'sending');
        try {
          const { messageId } = await this.engine.sendMessage(msg);
          updateMessageStatus(msg.id, 'sent');
          msg.status = 'sent';
          this.metrics.recordSent(sessionId);
          ab.rateLimiter.record(msg.to, content);
          ab.warmup.record();
          ab.replyRatio.recordSent(jid);
          ab.contactGraph.recordSent(jid);
          ab.kontakBaru.catatTerkirim(msg.to);
          // CATATAN: jangan panggil ab.reconnect.onReconnect() di sini.
          // ReconnectThrottle menurunkan kecepatan ke 10% selama 60s setelah reconnect;
          // memanggilnya tiap pesan sukses membuat multiplier selalu ~0.1 sehingga
          // SETIAP delay pacing terkalikan 10x. Throttle hanya boleh dipicu oleh
          // socket reconnect sungguhan (server.ts -> engine.onReconnectCallback).
          this.persistAntiBan(sessionId);
          this.kembaliKarenaPutus.delete(msg.id);
          console.log(`[session:${sessionId}] ✉️ [${isHighPriority ? 'PRIORITY-HIGH' : 'BLAST'}] Pesan ${msg.id} terkirim (messageId: ${messageId})`);
        } catch (err: any) {
          const errMsg = err?.message || String(err);
          if (ERR_BELUM_TERKIRIM.test(errMsg)) {
            // Engine menolak sebelum menyentuh jaringan: pesan pasti belum terkirim.
            if (this.kembalikanKarenaPutus(sessionId, msg, isHighPriority, `Sesi tidak tersambung (${errMsg})`)) break;
            continue;
          }
          if (ERR_STATUS_TIDAK_PASTI.test(errMsg)) {
            // Koneksi putus di tengah pengiriman: bisa sudah sampai, bisa belum.
            // Tidak dikirim ulang otomatis dan tidak dihitung health monitor.
            this.kembaliKarenaPutus.delete(msg.id);
            const alasan = `Status tidak pasti: koneksi putus saat mengirim (${errMsg}). Cek di WhatsApp sebelum kirim ulang.`;
            updateMessageStatus(msg.id, 'failed', alasan);
            msg.status = 'failed';
            this.metrics.recordError(sessionId, errMsg);
            console.error(`[session:${sessionId}] Kirim pesan ${msg.id}: ${alasan}`);
            continue;
          }
          this.kembaliKarenaPutus.delete(msg.id);
          updateMessageStatus(msg.id, 'failed', errMsg);
          msg.status = 'failed';
          this.metrics.recordError(sessionId, errMsg);
          // Satu pesan gagal belum berarti apa-apa; health monitor baru
          // menaikkan skor kalau ambangnya terlampaui (default 5/jam).
          this.getHealth(sessionId).recordMessageFailed(errMsg);
          this.persistHealth(sessionId);
          if (/463|reachout|restricted/i.test(errMsg)) {
            await this.record463(sessionId);
            ab.recovery.reportError('timelock', errMsg);
            this.persistAntiBan(sessionId);
          } else if (/429|rate.overlimit|too many/i.test(errMsg)) {
            ab.recovery.reportError('rate_overlimit', errMsg);
            this.persistAntiBan(sessionId);
          }
          console.error(`[session:${sessionId}] Kirim pesan ${msg.id} GAGAL:`, errMsg);
        }
      }
    } finally {
      selesaiDikerjakan();
      this.processing.delete(sessionId);
    }
  }

  /** Ambil pesan start satuan pertama dari antrean sesi (prioritas lebih dulu). */
  private ambilPesanDipaksa(sessionId: string): { msg: OutboundMessage; prioritas: boolean } | undefined {
    if (this.dipaksaJalan.size === 0) return undefined;
    for (const prioritas of [true, false]) {
      const q = (prioritas ? this.priorityQueues : this.normalQueues).get(sessionId);
      if (!q) continue;
      const idx = q.findIndex((m) => this.dipaksaJalan.has(m.id));
      if (idx >= 0) return { msg: q.splice(idx, 1)[0], prioritas };
    }
    return undefined;
  }

  async getSession(id: string): Promise<SessionInfo> {
    const s = await this.engine.getSessionInfo(id);
    upsertSession(s);
    return s;
  }

  /**
   * Perkiraan lama antrean habis, memakai model anggaran jeda yang sama dengan
   * processQueue: rata-rata jeda preset × faktor jam (maks 60 s), tetapi tidak
   * lebih cepat dari kuota per jam. Dulu dipatok 3,5 s per pesan sehingga
   * perkiraan di panel jauh lebih pendek dari kenyataan.
   */
  private perkiraanTungguDetik(sessionId: string, normal: number, prioritas: number): number {
    const ab = this.antiban.get(sessionId);
    const cfg = ab ? ab.rateLimiter.getConfig() : { ...DEFAULT_ANTIBAN_CONFIG, ...config.antiBan };
    const faktorJam = ab ? ab.presence.getCircadianMultiplier() : 1;
    const rataJeda = Math.min(60, (((cfg.minDelayMs + cfg.maxDelayMs) / 2) / 1000) * faktorJam);
    const perPesan = Math.max(rataJeda, 3600 / Math.max(1, cfg.maxPerHour));
    return Math.round(normal * perPesan + prioritas * 5);
  }

  async listSessions(filterUserId?: string): Promise<SessionInfo[]> {
    const sessions = await this.engine.listSessions();
    for (const s of sessions) upsertSession(s);
    const list = dbListSessions(filterUserId);
    return list.map((s) => {
      const q = this.getQueueStatus(s.id);
      const estSeconds = this.perkiraanTungguDetik(s.id, q.pendingCount, q.priorityPendingCount);
      return {
        ...s,
        queue: {
          pendingCount: q.pendingCount,
          priorityPendingCount: q.priorityPendingCount,
          isPaused: q.isPaused,
          estimatedWaitSeconds: estSeconds,
        },
      };
    });
  }

  async updateSessionProfile(sessionId: string, profile: 'fresh' | 'mature') {
    updateSessionProfile(sessionId, profile);
    const ab = this.getAntiBan(sessionId);
    if (profile === 'mature') {
      ab.warmup.setGraduated(true);
    } else {
      ab.warmup.setGraduated(false);
    }
    this.persistAntiBan(sessionId);
    const active = (this.engine as any)['active']?.get(sessionId);
    if (active) {
      active.info.numberProfile = profile;
    }
    const s = await this.getSession(sessionId);
    s.numberProfile = profile;
    upsertSession(s);
    return s;
  }

  async startPairing(id: string, name: string, phone: string, userId?: string, numberProfile?: 'fresh' | 'mature') {
    const { qr } = await this.engine.startPairing(id, name, phone);
    const s = await this.engine.getSessionInfo(id);
    if (userId) s.userId = userId;
    s.numberProfile = numberProfile || 'mature';
    upsertSession(s);
    if (s.numberProfile === 'fresh') {
      const ab = this.getAntiBan(id);
      ab.warmup.setGraduated(false);
      this.persistAntiBan(id);
    }
    return { qr, session: s };
  }

  async logout(id: string) {
    await this.engine.logout(id);
    const s = await this.engine.getSessionInfo(id);
    upsertSession(s);
  }

  async reconnect(id: string): Promise<SessionInfo> {
    const engineAny = this.engine as any;
    if (typeof engineAny.reconnectSession === 'function') {
      const s = await engineAny.reconnectSession(id);
      upsertSession(s);
      return s;
    }
    return this.getSession(id);
  }

  async delete(id: string): Promise<void> {
    const engineAny = this.engine as any;
    if (typeof engineAny.deleteSession === 'function') {
      await engineAny.deleteSession(id);
    } else {
      await this.engine.logout(id);
    }
  }

  async renameSession(id: string, newName: string): Promise<SessionInfo> {
    const s = await this.engine.renameSession(id, newName);
    upsertSession(s);
    return s;
  }
}

export { dbListSessions as dbListSessionsForRoutes };