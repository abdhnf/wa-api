import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Activity, ShieldAlert, Pause, Play, RefreshCw,
  CheckCheck, Clock, AlertTriangle, Send, Sliders, Loader2,
  Square,
  ShieldCheck, Settings2, ChevronLeft, ChevronRight,
  Info, Timer, Moon, XCircle,
} from 'lucide-react';
import { type Session, EMPTY_SESSIONS } from '../dummyData';
import { QueueTable } from './QueueTable';
import { adaYangBerjalan, type BarisAntrean } from '../lib/antrean';
import { apiGetSessions, apiGetSessionMessages, apiSendBulk, apiGetAntiBan, apiUpdateAntiBan, apiResetReplyRatioCooldown, apiRetryMessage, apiStartMessage, apiCancelMessage, apiGetQueueStatus, apiPauseQueue, apiResumeQueue, apiClearQueue, apiSetJamKirimBypass, apiPatchAntiBanSettings } from '../api';
import { Toast } from './Toast';
import { ConfirmDialog } from './ui/Modal';
import { AutoRotateSettings } from './AutoRotateSettings';
import { AdminCommandCenter } from './AdminCommandCenter';

/**
 * Terjemahkan alasan jeda dari backend menjadi kalimat yang bisa ditindaklanjuti.
 *
 * Backend menyimpan `reason` sebagai kalimat bebas yang kadang membawa emoji
 * dan istilah internal (`contactGraph`, `handshake`, `reply ratio`). Operator
 * tidak perlu tahu nama kelas guard-nya — yang perlu dia tahu: ini menunggu
 * waktu, menunggu keputusan dia, atau menunggu balasan orang lain.
 */
type PauseKind = 'auto' | 'manual' | 'external' | 'unknown';

interface PauseInfo {
  kind: PauseKind;
  title: string;
  detail: string;
  /** Butuh tindakan operator untuk bisa lanjut. */
  needsAction: boolean;
}

export function classifyPauseReason(reason?: string): PauseInfo {
  const raw = (reason || '').trim();
  // Alasan tersimpan dengan emoji di depan ("🕸️ Handshake required..."), dan
  // beberapa guard menuliskan istilahnya dalam bahasa Inggris.
  const text = raw.toLowerCase().replace(/[^\p{L}\p{N}\s./-]/gu, ' ').replace(/\s+/g, ' ').trim();

  if (!text) {
    return {
      kind: 'unknown',
      title: 'Antrean dijeda',
      detail: 'Backend tidak menyertakan alasan. Buka log sesi untuk detailnya.',
      needsAction: true,
    };
  }

  if (text.includes('risiko ban critical')) {
    return {
      kind: 'external',
      title: 'Dihentikan: risiko blokir tinggi',
      detail:
        'Skor risiko nomor ini mencapai level critical (logout, error 403, atau pembatasan 463/475 berulang). ' +
        'Periksa kondisi nomor dulu. Menekan Lanjutkan berarti menerima risikonya selama 1 jam.',
      needsAction: true,
    };
  }

  if (text.includes('jam kirim') && text.includes('pesan satuan')) {
    return {
      kind: 'auto',
      title: 'Batas pesan satuan malam tercapai',
      detail:
        'Di luar jam kirim, pesan satuan (tanpa batch) dibatasi per jam supaya kiriman massal tidak dipecah ' +
        'menjadi pesan satu per satu. Antrean lanjut otomatis saat kuota jam ini pulih.',
      needsAction: false,
    };
  }

  if (text.includes('jam kirim')) {
    return {
      kind: 'auto',
      title: 'Di luar jam kirim',
      detail:
        'Pesan massal (batch) ditahan sampai jam kirim dibuka. Pesan satuan, balasan chatbot & inbox tetap berjalan. ' +
        'Kalau harus dikirim sekarang, nyalakan "Abaikan jam kirim" di bagian Proteksi Anti-Ban.',
      needsAction: false,
    };
  }

  if (text.includes('warm-up')) {
    return {
      kind: 'auto',
      title: 'Kuota pemanasan harian habis',
      detail: 'Nomor masih dalam masa pemanasan (warm-up). Antrean lanjut otomatis saat kuota hari berikutnya dibuka.',
      needsAction: false,
    };
  }

  if (text.includes('kontak baru') && text.includes('memblokir')) {
    return {
      kind: 'auto',
      title: 'Kirim ke kontak baru dihentikan 24 jam',
      detail:
        'Jumlah orang yang memblokir nomor ini naik tajam. Pesan ke kontak baru dihentikan 24 jam; ' +
        'periksa isi pesan dan daftar penerima sebelum melanjutkan.',
      needsAction: false,
    };
  }

  if (text.includes('kontak baru')) {
    return {
      kind: 'auto',
      title: 'Kuota kontak baru habis',
      detail:
        'Batas pesan ke kontak baru (nomor yang belum pernah mengirim pesan ke nomor ini) tercapai. ' +
        'Antrean lanjut otomatis saat kuota pulih; kontak yang membalas tidak dihitung lagi.',
      needsAction: false,
    };
  }

  if (text.includes('handshake')) {
    return {
      kind: 'external',
      title: 'Menunggu balasan kontak baru',
      detail:
        'Pesan pertama ke kontak yang belum pernah berinteraksi ditahan. ' +
        'Pesan terkirim setelah kontak itu membalas, atau lanjutkan paksa sekarang.',
      needsAction: true,
    };
  }

  if (text.includes('reply ratio') || text.includes('rasio balasan')) {
    return {
      kind: 'external',
      title: 'Rasio balasan terlalu rendah',
      detail:
        'Pesan keluar jauh lebih banyak daripada balasan masuk. Tunggu ada balasan, ' +
        'atau lanjutkan paksa dan terima risiko pembatasan.',
      needsAction: true,
    };
  }

  if (text.includes('rate limit') || text.includes('batas') || text.includes('kuota')) {
    return {
      kind: 'auto',
      title: 'Batas kirim tercapai',
      detail: 'Batas pesan per menit/jam/hari tercapai. Antrean lanjut otomatis setelah kuotanya pulih.',
      needsAction: false,
    };
  }

  if (text.includes('timelock') || text.includes('terkunci sementara')) {
    return {
      kind: 'auto',
      title: 'Dibatasi sementara oleh WhatsApp',
      detail: 'WhatsApp memberi pembatasan sementara (timelock). Antrean lanjut otomatis setelah masa pembatasan selesai.',
      needsAction: false,
    };
  }

  if (text.includes('manual') || text.includes('dijeda manual') || text.includes('pengguna')) {
    return {
      kind: 'manual',
      title: 'Dijeda manual',
      detail: 'Antrean dihentikan oleh operator. Lanjutkan kalau sudah siap mengirim lagi.',
      needsAction: true,
    };
  }

  return {
    kind: 'unknown',
    title: 'Antrean dijeda',
    detail: raw,
    needsAction: true,
  };
}

/** Ubah milidetik jadi frasa pendek: "45 detik", "12 menit", "2 jam". */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'sebentar lagi';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} detik`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} menit`;
  const jam = Math.round(min / 60);
  return `${jam} jam`;
}

const jam2 = (h: number) => `${String(h).padStart(2, '0')}.00`;

/** Nama zona yang dikenal operator. */
function namaZona(zona?: string): string {
  if (!zona || zona === 'Asia/Jakarta') return 'WIB';
  if (zona === 'Asia/Makassar') return 'WITA';
  if (zona === 'Asia/Jayapura') return 'WIT';
  return zona;
}

/** Kunci localStorage pilihan sesi terakhir di Live Monitor. */
const KUNCI_SESI = 'wa_monitor_session';
const bacaSesiTersimpan = (): string => {
  try { return localStorage.getItem(KUNCI_SESI) || ''; } catch { return ''; }
};

/**
 * Preset bawaan. Ringkasan angkanya dibaca dari `antiBan.presets` (backend)
 * supaya tidak basi saat preset dikalibrasi ulang; teks di sini hanya
 * menjelaskan untuk siapa preset itu.
 */
const PRESET_INFO: { id: string; label: string; untuk: string; adminOnly?: boolean }[] = [
  { id: 'strict', label: 'Strict', untuk: 'Nomor baru atau nomor penting' },
  { id: 'balanced', label: 'Balanced', untuk: 'Chat interaktif / CRM' },
  { id: 'broadcast', label: 'Broadcast', untuk: 'Pengumuman ke daftar opt-in' },
  { id: 'custom', label: 'Custom', untuk: 'Atur angka sendiri (admin)', adminOnly: true },
];

function ringkasPreset(p: any): string | null {
  const rl = p?.rateLimiter;
  if (!rl) return null;
  const bagian: string[] = [];
  if (rl.minDelayMs && rl.maxDelayMs) bagian.push(`jeda ${Math.round(rl.minDelayMs / 1000)}–${Math.round(rl.maxDelayMs / 1000)} dtk`);
  if (rl.maxPerDay) bagian.push(`${rl.maxPerDay} pesan/hari`);
  if (p.kontakBaru?.maxPerHari) bagian.push(`${p.kontakBaru.maxPerHari} kontak baru/hari`);
  if (rl.jamKirim) bagian.push(`jam ${jam2(rl.jamKirim.mulai)}–${jam2(rl.jamKirim.selesai)}`);
  if (p.replyRatio?.enabled === false) bagian.push('tanpa cek rasio balasan');
  return bagian.join(' · ');
}

/** Sakelar on/off yang bisa dipakai keyboard dan pembaca layar. */
const Toggle: React.FC<{
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label: string;
}> = ({ checked, onChange, disabled, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pine ${
      checked ? 'bg-honey border-honey' : 'bg-surface-alt border-line-strong'
    }`}
  >
    <span
      className={`inline-block h-4.5 w-4.5 rounded-full bg-surface shadow transition-transform ${
        checked ? 'translate-x-5.5' : 'translate-x-0.5'
      }`}
    />
  </button>
);

type Nada = 'ok' | 'wait' | 'warn' | 'info';
const NADA_TEKS: Record<Nada, string> = {
  ok: 'text-pine',
  wait: 'text-honey-deep',
  warn: 'text-clay',
  info: 'text-sea',
};
const NADA_CHIP: Record<Nada, string> = {
  ok: 'bg-pine-wash/60 text-pine border-pine-line/60',
  wait: 'bg-honey-wash/60 text-honey-deep border-honey-line/60',
  warn: 'bg-clay-wash/60 text-clay-deep border-clay-line/60',
  info: 'bg-sea-wash/60 text-sea-deep border-sea-line/60',
};

/** Satu kartu aturan anti-ban: nama, status singkat, nilai saat ini, penjelasan. */
const GuardCard: React.FC<{
  title: string;
  status?: { label: string; nada: Nada };
  value: React.ReactNode;
  nada?: Nada;
  className?: string;
  children?: React.ReactNode;
}> = ({ title, status, value, nada = 'ok', className = '', children }) => (
  <div className={`p-3.5 bg-surface-sunken border border-line rounded-md flex flex-col gap-1.5 min-w-0 ${className}`}>
    <div className="flex items-start justify-between gap-2">
      <span className="text-[11px] font-semibold text-ink-soft leading-snug">{title}</span>
      {status && (
        <span className={`shrink-0 px-1.5 py-0.5 rounded border text-[10px] font-semibold ${NADA_CHIP[status.nada]}`}>
          {status.label}
        </span>
      )}
    </div>
    <div className={`font-mono font-semibold text-sm break-words ${NADA_TEKS[nada]}`}>{value}</div>
    {children}
  </div>
);

/** Kartu angka ringkas di bagian atas. */
const StatCard: React.FC<{
  label: string;
  value: number;
  icon: React.ReactNode;
  nada: 'honey' | 'pine' | 'clay' | 'ink';
  rows: { label: string; value: React.ReactNode }[];
}> = ({ label, value, icon, nada, rows }) => {
  const warna = {
    honey: { teks: 'text-honey-deep', garis: 'border-honey-line/50' },
    pine: { teks: 'text-pine', garis: 'border-pine-line/50' },
    clay: { teks: 'text-clay', garis: 'border-clay-line/50' },
    ink: { teks: 'text-ink-soft', garis: 'border-line' },
  }[nada];
  return (
    <div className={`bg-surface border ${warna.garis} rounded-md p-3.5 sm:p-4 flex flex-col min-w-0`}>
      <span className={`text-[11px] font-semibold uppercase tracking-wide flex items-center gap-1.5 ${warna.teks}`}>
        {icon}
        <span className="truncate">{label}</span>
      </span>
      <div className={`text-2xl sm:text-3xl font-extrabold font-mono mt-1.5 ${nada === 'ink' ? 'text-ink' : warna.teks}`}>
        {value.toLocaleString('id-ID')}
      </div>
      <dl className="mt-2.5 pt-2.5 border-t border-line/80 space-y-1 text-[11px] text-ink-muted">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center justify-between gap-2">
            <dt className="truncate">{r.label}</dt>
            <dd className="font-mono text-ink-soft shrink-0">{r.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
};

export const RealtimeMonitor: React.FC<{ isAdmin?: boolean }> = ({ isAdmin = false }) => {
  const [subTab, setSubTab] = useState<'monitor' | 'autorotate' | 'command_center'>('monitor');
  const [queue, setQueue] = useState<BarisAntrean[]>([]);
  /** serverNow - Date.now() dari respons daftar pesan, untuk hitung mundur jeda. */
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [queuePage, setQueuePage] = useState(1);
  const [queueLimit, setQueueLimit] = useState(10);
  const [queueTotal, setQueueTotal] = useState(0);
  const [sessions, setSessions] = useState<Session[]>(EMPTY_SESSIONS);
  // Pilihan sesi diingat di localStorage supaya pindah halaman atau refresh
  // tetap membuka sesi terakhir. Sesi yang sudah tidak ada jatuh ke sesi pertama.
  const [selectedSessionId, setSelectedSessionIdState] = useState(bacaSesiTersimpan);
  const setSelectedSessionId = useCallback((id: string) => {
    setSelectedSessionIdState(id);
    try {
      if (id) localStorage.setItem(KUNCI_SESI, id); else localStorage.removeItem(KUNCI_SESI);
    } catch {
      // localStorage bisa ditolak (mode privat); pilihan tetap berlaku di sesi ini.
    }
  }, []);
  const [bulkRecipientText, setBulkRecipientText] = useState('');
  const [bulkMessageText, setBulkMessageText] = useState('Pemberitahuan resmi: Server telah selesai diupdate ✅');
  const [showBulkModal, setShowBulkModal] = useState(false);
  const [bulkOptIn, setBulkOptIn] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sendingBulk, setSendingBulk] = useState(false);
  const [antiBanData, setAntiBanData] = useState<any>(null);
  const [queueStatus, setQueueStatus] = useState<{ isPaused: boolean; pauseReason?: string; pauseAll?: boolean; pendingCount: number; priorityPendingCount?: number; vipPendingCount?: number; autoResumeInMs?: number | null; byStatus?: Record<string, number>; totalMessages?: number; pauseBatchOnly?: boolean } | null>(null);
  const [pausingQueue, setPausingQueue] = useState(false);
  /** Terjemahan alasan jeda + apakah operator perlu bertindak. */
  const pauseInfo = useMemo(() => classifyPauseReason(queueStatus?.pauseReason), [queueStatus?.pauseReason]);
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' | 'info' } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'success') => {
    setToast({ msg, type });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3500);
  }, []);

  // State Preset & Konfigurasi Anti-Ban Dinamis
  const [activePreset, setActivePreset] = useState<string>('balanced');
  const [customForm, setCustomForm] = useState({
    minDelaySec: 10,
    maxDelaySec: 30,
    maxPerMinute: 4,
    maxPerHour: 120,
    maxPerDay: 600,
    maxIdenticalMessages: 2,
    kontakBaruPerHari: 80,
    kontakBaruPerJam: 15,
    jamMulai: 7,
    jamSelesai: 21,
    replyRatioEnabled: true,
    minRatioPercent: 10,
    minMessagesBeforeEnforce: 5,
    cooldownHours: 24,
  });
  const [showConfigModal, setShowConfigModal] = useState(false);
  const [savingAntiBan, setSavingAntiBan] = useState(false);
  const [resettingCooldown, setResettingCooldown] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const [savingBypass, setSavingBypass] = useState(false);
  const [showJamModal, setShowJamModal] = useState(false);
  const [jamForm, setJamForm] = useState({ ikutPreset: true, mulai: 7, selesai: 21, pesanSatuanIkut: false, batas: 20 });
  const [savingJam, setSavingJam] = useState(false);

  const selectedSession = sessions.find(s => s.id === selectedSessionId) || sessions[0];

  // Kartu statistik dihitung dari agregasi SELURUH riwayat sesi (`byStatus`
  // dari backend), bukan dari array `queue` yang cuma berisi baris halaman
  // aktif. Sebelumnya angka ini berubah saat operator pindah halaman atau
  // mengubah "Tampilkan: N baris".
  const byStatus = queueStatus?.byStatus;
  const hasFullStats = !!byStatus && Object.keys(byStatus).length > 0;

  // Fallback ke hitungan halaman aktif kalau backend belum mengirim byStatus,
  // supaya kartu tidak menampilkan nol yang menyesatkan.
  const countOf = (statuses: string[]): number =>
    hasFullStats
      ? statuses.reduce((n, st) => n + (byStatus![st] || 0), 0)
      : queue.filter(q => statuses.includes(q.status)).length;

  // Benar-benar ada di antrean memori dan akan segera dikirim.
  const inFlightCount = countOf(['pending', 'pacing', 'sending']);
  // Tersimpan di DB tapi belum dimuat ke antrean memori. Dipisah karena
  // tindakannya beda: yang ini butuh jeda antrean dilepas dulu.
  const queuedCount = countOf(['queued']);
  const pendingCount = inFlightCount + queuedCount;
  const deliveredCount = countOf(['delivered', 'read']);
  const sentCount = countOf(['sent']);
  const failedCount = countOf(['failed', 'invalid_number', 'not_registered']);
  const cancelledCount = countOf(['cancelled']);
  // Pesan di antrean memori yang ditahan jeda. Antrean prioritas hanya ikut
  // tertahan bila jedanya "semua" (jeda dari panel), bukan jeda otomatis guard.
  const heldCount = (queueStatus?.pendingCount ?? 0) + (queueStatus?.pauseAll ? (queueStatus?.priorityPendingCount ?? 0) : 0);
  const waitingCount = (queueStatus?.pendingCount ?? 0) + (queueStatus?.priorityPendingCount ?? 0);
  const totalCount = hasFullStats ? (queueStatus?.totalMessages ?? 0) : queue.length;
  const successRate = (() => {
    const denom = totalCount - cancelledCount;
    return denom > 0 ? `${Math.round(((deliveredCount + sentCount) / denom) * 100)}%` : '-';
  })();

  // Fetch sessions real + auto-refresh 10s
  const fetchSessions = useCallback(async () => {
    setLoading(true);
    try {
      const real = await apiGetSessions();
      if (Array.isArray(real) && real.length > 0) {
        const mapped: Session[] = real.map((s: any) => ({
          id: s.id,
          name: s.name,
          phone: s.phone,
          status: s.status,
          riskScore: s.riskScore || 0,
          warmupDay: s.warmupDay || 1,
          messagesSentToday: s.messagesSentToday || 0,
          deliveryRate: s.deliveryRate || 100,
          metrics: {
            totalSent: s.metrics?.totalSent || 0,
            totalDelivered: s.metrics?.totalDelivered || 0,
            totalFailed: s.metrics?.totalFailed || 0,
            avgPacingDelaySec: s.metrics?.avgPacingDelaySec || 0,
            uptimeHours: s.metrics?.uptimeHours || 0,
            batteryLevel: 85,
            deviceOS: 'Chrome (Linux)',
            waVersion: '2.3000.x',
            lastPing: 'baru saja',
            disconnectCountToday: s.metrics?.disconnectCountToday || 0,
            hourlyStats: s.metrics?.hourlyStats || [],
          },
        }));
        setSessions(mapped);
        if (!mapped.find((m: any) => m.id === selectedSessionId)) {
          setSelectedSessionId(mapped[0]?.id || '');
        }
      }
    } catch {
      // fallback kosong
    } finally {
      setLoading(false);
    }
  }, [selectedSessionId, setSelectedSessionId]);

  // Fetch antrean pesan REAL dari backend (bukan simulasi)
  const fetchQueue = useCallback(async () => {
    if (!selectedSessionId) return;
    // Status jeda antrean diambil terpisah dari daftar pesan. Tanpa ini panel
    // tidak pernah tahu antrean sedang dijeda — tombolnya selalu tampil
    // "Jeda Antrean" walaupun backend menahan pengiriman.
    try {
      const qs = await apiGetQueueStatus(selectedSessionId);
      if (qs && typeof qs.isPaused === 'boolean') {
        setQueueStatus({
          isPaused: qs.isPaused,
          pauseReason: qs.pauseReason,
          pauseAll: qs.pauseAll,
          pendingCount: qs.pendingCount ?? 0,
          priorityPendingCount: qs.priorityPendingCount,
          vipPendingCount: qs.vipPendingCount,
          pauseBatchOnly: qs.pauseBatchOnly,
          autoResumeInMs: qs.autoResumeInMs ?? null,
          byStatus: qs.byStatus,
          totalMessages: qs.totalMessages,
        });
      }
    } catch {}
    try {
      // Ambil status anti-ban aktual session
      try {
        const ab = await apiGetAntiBan(selectedSessionId);
        if (ab?.antiBan) {
          setAntiBanData(ab.antiBan);
          if (ab.antiBan.preset) setActivePreset(ab.antiBan.preset);
          if (ab.antiBan.currentConfig) {
            const rl = ab.antiBan.currentConfig.rateLimiter || {};
            const rr = ab.antiBan.currentConfig.replyRatio || {};
            const kb = ab.antiBan.kontakBaru?.config || {};
            setCustomForm({
              minDelaySec: (rl.minDelayMs || 10000) / 1000,
              maxDelaySec: (rl.maxDelayMs || 30000) / 1000,
              maxPerMinute: rl.maxPerMinute || 4,
              maxPerHour: rl.maxPerHour || 120,
              maxPerDay: rl.maxPerDay || 600,
              maxIdenticalMessages: rl.maxIdenticalMessages || 2,
              kontakBaruPerHari: kb.maxPerHari ?? 80,
              kontakBaruPerJam: kb.maxPerJam ?? 15,
              jamMulai: rl.jamKirim?.mulai ?? 7,
              jamSelesai: rl.jamKirim?.selesai ?? 21,
              replyRatioEnabled: rr.enabled !== false,
              minRatioPercent: Math.round((rr.minRatio ?? 0.1) * 100),
              minMessagesBeforeEnforce: rr.minMessagesBeforeEnforce ?? 5,
              cooldownHours: rr.cooldownHoursOnViolation ?? 24,
            });
          }
        }
      } catch {}

      const offset = (queuePage - 1) * queueLimit;
      const msgs = await apiGetSessionMessages(selectedSessionId, { limit: queueLimit, offset, fields: 'lite' });
      if (msgs && typeof msgs.total === 'number') {
        setQueueTotal(msgs.total);
      }
      if (typeof msgs?.serverNow === 'number') setServerOffsetMs(msgs.serverNow - Date.now());
      if (msgs && Array.isArray(msgs.messages)) {
        setQueue(msgs.messages.map((m: any): BarisAntrean => ({ ...m, status: m.status || 'pending' })));
      }
    } catch (e) {
      console.error('Gagal fetch queue', e);
    }
  }, [selectedSessionId, queuePage, queueLimit]);

  // Polling sessions 10s
  useEffect(() => {
    fetchSessions();
    const interval = setInterval(fetchSessions, 10000);
    return () => clearInterval(interval);
  }, [fetchSessions]);

  // Saat ada pesan yang sedang jeda/dikirim, status diambil lebih sering
  // supaya pergantian Pacing → Sending → Sent terlihat hampir seketika.
  const antreanBerjalan = adaYangBerjalan(queue);

  // Polling queue 3s — status pesan real dari receipt WhatsApp di backend
  useEffect(() => {
    fetchQueue();
    const interval = setInterval(fetchQueue, antreanBerjalan ? 1500 : 3000);
    return () => clearInterval(interval);
  }, [fetchQueue, antreanBerjalan]);

  const handleToggleQueuePause = async () => {
    if (!selectedSessionId) return;
    setPausingQueue(true);
    try {
      if (queueStatus?.isPaused) {
        const res = await apiResumeQueue(selectedSessionId);
        if (res?.status) setQueueStatus(res.status);
        showToast('Seluruh antrean dilanjutkan.');
      } else {
        // Jeda dari panel menahan SELURUH antrean, termasuk balasan chatbot/inbox.
        // Pesan tertentu tetap bisa dikirim lewat tombol Start di barisnya.
        const res = await apiPauseQueue(selectedSessionId, 'Dijeda manual dari monitor panel', true);
        if (res?.status) setQueueStatus(res.status);
        showToast('Seluruh antrean dijeda. Gunakan Start di baris pesan untuk mengirim satu per satu.', 'info');
      }
    } catch (err: any) {
      showToast(err.message || 'Gagal mengubah status antrean', 'error');
    } finally {
      setPausingQueue(false);
    }
  };

  const handleSelectPreset = async (presetId: string) => {
    if (!selectedSessionId) return;
    setActivePreset(presetId);
    if (presetId === 'custom') {
      setShowConfigModal(true);
      return;
    }
    setSavingAntiBan(true);
    try {
      const res = await apiUpdateAntiBan(selectedSessionId, { preset: presetId });
      if (res?.antiBan) setAntiBanData(res.antiBan);
      showToast(`Preset diganti ke ${presetId.charAt(0).toUpperCase()}${presetId.slice(1)}.`);
    } catch (err: any) {
      showToast(`Gagal ganti preset: ${err.message}`, 'error');
    } finally {
      setSavingAntiBan(false);
    }
  };

  const handleSaveCustomConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSessionId) return;
    setSavingAntiBan(true);
    try {
      const payload = {
        preset: 'custom',
        config: {
          rateLimiter: {
            minDelayMs: Math.round(Number(customForm.minDelaySec) * 1000),
            maxDelayMs: Math.round(Number(customForm.maxDelaySec) * 1000),
            maxPerMinute: Number(customForm.maxPerMinute),
            maxPerHour: Number(customForm.maxPerHour),
            maxPerDay: Number(customForm.maxPerDay),
            maxIdenticalMessages: Number(customForm.maxIdenticalMessages),
            jamKirim: { mulai: Number(customForm.jamMulai), selesai: Number(customForm.jamSelesai) },
          },
          kontakBaru: {
            maxPerHari: Number(customForm.kontakBaruPerHari),
            maxPerJam: Number(customForm.kontakBaruPerJam),
          },
          replyRatio: {
            enabled: Boolean(customForm.replyRatioEnabled),
            minRatio: Number(customForm.minRatioPercent) / 100,
            minMessagesBeforeEnforce: Number(customForm.minMessagesBeforeEnforce),
            cooldownHoursOnViolation: Number(customForm.cooldownHours),
          },
        },
      };
      const res = await apiUpdateAntiBan(selectedSessionId, payload);
      if (res?.antiBan) {
        setAntiBanData(res.antiBan);
        setActivePreset('custom');
      }
      setShowConfigModal(false);
      showToast('Pengaturan kustom anti-ban disimpan.');
    } catch (err: any) {
      showToast(`Gagal menyimpan pengaturan: ${err.message}`, 'error');
    } finally {
      setSavingAntiBan(false);
    }
  };

  const handleResetCooldown = async () => {
    if (!selectedSessionId) return;
    setResettingCooldown(true);
    try {
      await apiResetReplyRatioCooldown(selectedSessionId);
      showToast('Semua kontak yang tertahan rasio balasan dibuka lagi.');
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal reset cooldown: ${err.message}`, 'error');
    } finally {
      setResettingCooldown(false);
    }
  };

  // Menyalakan bypass butuh konfirmasi (menaikkan risiko); mematikannya tidak.
  const simpanBypass = async (aktif: boolean) => {
    if (!selectedSessionId) return;
    setSavingBypass(true);
    try {
      const res = await apiSetJamKirimBypass(selectedSessionId, aktif);
      if (res?.antiBan) setAntiBanData(res.antiBan);
      showToast(aktif
        ? 'Jam kirim diabaikan: pesan massal tetap dikirim di luar jam kirim.'
        : 'Jam kirim kembali berlaku.', aktif ? 'info' : 'success');
      setConfirmBypass(false);
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal mengubah jam kirim: ${err.message}`, 'error');
    } finally {
      setSavingBypass(false);
    }
  };

  const bukaPengaturanJam = () => {
    const jk = antiBanData?.jamKirim;
    const j = jk?.jendela ?? jk?.jendelaPreset ?? { mulai: 7, selesai: 21 };
    setJamForm({
      ikutPreset: jk?.sumberJendela !== 'sesi',
      mulai: j.mulai,
      selesai: j.selesai,
      pesanSatuanIkut: Boolean(jk?.pesanSatuanIkut),
      batas: jk?.batasPesanSatuanPerJam ?? 20,
    });
    setShowJamModal(true);
  };

  const simpanPengaturanJam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSessionId) return;
    setSavingJam(true);
    try {
      const res = await apiPatchAntiBanSettings(selectedSessionId, {
        jamKirim: {
          jendela: jamForm.ikutPreset ? null : { mulai: Number(jamForm.mulai), selesai: Number(jamForm.selesai) },
          pesanSatuanIkut: jamForm.pesanSatuanIkut,
          batasPesanSatuanPerJam: Number(jamForm.batas),
        },
      });
      if (res?.jamKirim) setAntiBanData((prev: any) => (prev ? { ...prev, jamKirim: res.jamKirim } : prev));
      setShowJamModal(false);
      showToast('Pengaturan jam kirim disimpan.');
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal menyimpan jam kirim: ${err.message}`, 'error');
    } finally {
      setSavingJam(false);
    }
  };

  const [retryingIds, setRetryingIds] = useState<Set<string>>(new Set());

  const handleRetryMessage = async (messageId: string) => {
    setRetryingIds(prev => new Set(prev).add(messageId));
    try {
      await apiRetryMessage(messageId);
      showToast('Pesan dimasukkan kembali ke antrean.');
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal retry pesan: ${err.message}`, 'error');
    } finally {
      setRetryingIds(prev => {
        const next = new Set(prev);
        next.delete(messageId);
        return next;
      });
    }
  };

  // Start/Stop satuan memakai set id yang sama dengan Retry supaya satu baris
  // tidak bisa ditekan dua aksi sekaligus.
  const tandaiSibuk = (messageId: string, sibuk: boolean) =>
    setRetryingIds(prev => {
      const next = new Set(prev);
      if (sibuk) next.add(messageId); else next.delete(messageId);
      return next;
    });

  const handleStartMessage = async (messageId: string) => {
    tandaiSibuk(messageId, true);
    try {
      const res = await apiStartMessage(messageId);
      showToast(res?.antreanDijeda
        ? 'Pesan dikirim sendiri; antrean lain tetap dijeda. Jeda aman anti-ban tetap berlaku.'
        : 'Pesan dipindah ke depan antrean. Jeda aman anti-ban tetap berlaku.');
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal start pesan: ${err.message}`, 'error');
    } finally {
      tandaiSibuk(messageId, false);
    }
  };

  const handleCancelMessage = async (messageId: string) => {
    tandaiSibuk(messageId, true);
    try {
      await apiCancelMessage(messageId, 'Dihentikan dari monitor panel');
      showToast('Pesan dihentikan dan tidak akan dikirim.', 'info');
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal menghentikan pesan: ${err.message}`, 'error');
    } finally {
      tandaiSibuk(messageId, false);
    }
  };

  const [confirmStopAll, setConfirmStopAll] = useState(false);
  const [stoppingAll, setStoppingAll] = useState(false);
  const handleStopAll = async () => {
    if (!selectedSessionId) return;
    setStoppingAll(true);
    try {
      const res = await apiClearQueue(selectedSessionId, 'Dihentikan semua dari monitor panel', true);
      showToast(`${res?.clearedCount ?? 0} pesan dihentikan.`, 'info');
      setConfirmStopAll(false);
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal menghentikan antrean: ${err.message}`, 'error');
    } finally {
      setStoppingAll(false);
    }
  };

  const handleEnqueueBulk = async () => {
    const lines = bulkRecipientText.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length === 0 || !bulkMessageText) return;

    setSendingBulk(true);
    try {
      const res = await apiSendBulk({
        sessionId: selectedSessionId,
        recipients: lines.map(r => r.replace(/[^0-9]/g, '')),
        text: bulkMessageText,
        optIn: bulkOptIn,
      });
      if (res?.totalQueued > 0) {
        setTimeout(fetchQueue, 1500);
      }
      setBulkRecipientText('');
      setShowBulkModal(false);
    } catch (err: any) {
      showToast(`Gagal kirim massal: ${err.message}`, 'error');
    } finally {
      setSendingBulk(false);
    }
  };

  // Kolom Aksi tabel antrean.
  const aksiPesan = (item: BarisAntrean) => {
    // Retry hanya untuk pesan yang tidak pernah sampai dan sudah keluar dari
    // antrean; backend menolak retry untuk status lain.
    const isRetryable = item.status === 'failed' || item.status === 'invalid_number' || item.status === 'cancelled';
    // `queued` = belum pernah dicoba kirim: bisa di-Start atau di-Stop.
    const isQueued = item.status === 'queued' || item.status === 'pending';
    // `pacing` = sedang jeda aman sebelum dikirim: masih bisa di-Stop.
    const isPacing = item.status === 'pacing';
    const isBusy = retryingIds.has(item.id);
    // Tombol ikon seukuran tombol kendali batch di Command Center; keterangan
    // ada di tooltip dan aria-label supaya kolom Aksi tetap sempit.
    const tombol = 'inline-flex items-center justify-center w-7 h-7 rounded-md border transition cursor-pointer disabled:opacity-50';

    if (isRetryable) {
      const label = item.status === 'cancelled' ? 'Kirim ulang pesan ini' : 'Coba kirim lagi (retry)';
      return (
        <button
          type="button"
          disabled={isBusy}
          onClick={() => handleRetryMessage(item.id)}
          className={`${tombol} bg-honey-wash/60 hover:bg-honey-wash border-honey-line/70 text-honey-deep`}
          title={label}
          aria-label={label}
        >
          {isBusy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
        </button>
      );
    }
    if (isQueued || isPacing) {
      const labelStart = queueStatus?.isPaused ? 'Start: kirim pesan ini saja; antrean lain tetap dijeda' : 'Start: kirim pesan ini lebih dulu';
      return (
        <div className="inline-flex items-center gap-1">
          {isQueued && (
            // Start satuan: pesan ini saja yang dikirim, antrean lain
            // tetap dijeda. Guard anti-ban dan jeda aman tetap berlaku.
            <button
              type="button"
              disabled={isBusy}
              onClick={() => handleStartMessage(item.id)}
              className={`${tombol} bg-pine-wash/60 hover:bg-pine-wash border-pine-line/70 text-pine`}
              title={labelStart}
              aria-label={labelStart}
            >
              {isBusy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
            </button>
          )}
          <button
            type="button"
            disabled={isBusy}
            onClick={() => handleCancelMessage(item.id)}
            className={`${tombol} bg-clay-wash/50 hover:bg-clay-wash border-clay-line/60 text-clay-deep`}
            title="Stop: batalkan pesan ini, tidak akan dikirim"
            aria-label="Stop: batalkan pesan ini"
          >
            <Square size={12} />
          </button>
        </div>
      );
    }
    return <span className="text-[10px] text-ink-faint">-</span>;
  };

  // ---------- Turunan data anti-ban untuk tampilan ----------
  const ab = antiBanData;
  const presetAktif = ab?.presets?.[activePreset];
  const ringkasanPresetAktif = activePreset === 'custom'
    ? ringkasPreset({ rateLimiter: ab?.currentConfig?.rateLimiter, kontakBaru: ab?.kontakBaru?.config, replyRatio: ab?.currentConfig?.replyRatio })
    : ringkasPreset(presetAktif);
  const jendela = ab?.jamKirim?.jendela as { mulai: number; selesai: number } | null | undefined;
  const bypassJamKirim = Boolean(ab?.jamKirim?.bypass);
  const jendelaKhusus = ab?.jamKirim?.sumberJendela === 'sesi';
  const pesanSatuanIkut = Boolean(ab?.jamKirim?.pesanSatuanIkut);
  const batasSatuan: number = ab?.jamKirim?.batasPesanSatuanPerJam ?? 20;
  const satuanTerpakai: number = ab?.jamKirim?.pesanSatuanLuarJam1Jam ?? 0;
  const jamKirimTutup = (ab?.jamKirim?.msSampaiBuka ?? 0) > 0;
  const zona = namaZona(ab?.jamKirim?.zona);
  const kb = ab?.kontakBaru;
  const kontakBaruHabis = kb && (kb.anggaranHari === 0 || kb.terpakaiHari >= kb.anggaranHari || kb.terpakaiJam >= kb.anggaranJam);
  const rrNonaktif = ab?.currentConfig?.replyRatio?.enabled === false;
  const cooldownCount: number = ab?.replyRatio?.contactsOnCooldown ?? 0;
  const timelockAktif = Boolean(ab?.timelock?.isActive);
  const pemulihanAktif = ab?.recovery?.currentPhase === 'recovering';
  const warmupLulus = ab?.warmup?.phase === 'graduated';
  const nomorBaru = ab?.numberProfile === 'fresh';
  const sanksi = (kb?.sanksi7Hari?.['463'] || 0) + (kb?.sanksi7Hari?.['475'] || 0);

  const tabClass = (aktif: boolean) =>
    `flex items-center gap-2 px-3.5 py-2 rounded-md text-xs font-semibold transition cursor-pointer whitespace-nowrap shrink-0 ${
      aktif ? 'bg-pine text-surface' : 'text-ink-muted hover:text-ink hover:bg-surface'
    }`;

  const inputClass = 'w-full bg-surface border border-line rounded-lg px-2.5 py-2 text-ink font-mono focus:border-pine focus:outline-none disabled:opacity-40';

  return (
    <div className="space-y-5 sm:space-y-6">
      {/* Sub-tab: digeser horizontal di layar sempit, tidak terpotong. */}
      <div className="flex items-center gap-2 border-b border-line pb-3 overflow-x-auto -mx-1 px-1">
        <button onClick={() => setSubTab('monitor')} className={tabClass(subTab === 'monitor')}>
          <Activity size={14} />
          Live Monitor & Anti-Ban
        </button>
        <button onClick={() => setSubTab('autorotate')} className={tabClass(subTab === 'autorotate')}>
          <RefreshCw size={14} />
          Auto-Rotate & Session Pool
        </button>
        {isAdmin && (
          <button onClick={() => setSubTab('command_center')} className={tabClass(subTab === 'command_center')}>
            <ShieldCheck size={14} />
            Command Center
          </button>
        )}
      </div>

      {subTab === 'autorotate' && <AutoRotateSettings showToast={showToast} />}

      {subTab === 'command_center' && isAdmin && (
        <AdminCommandCenter sessions={sessions} showToast={showToast} />
      )}

      {subTab === 'monitor' && (
        <div className="space-y-5 sm:space-y-6">
          {/* Judul + pilihan sesi. Semua isi halaman mengikuti sesi ini, jadi
              pemilihnya ditaruh paling atas, bukan di salah satu kartu. */}
          <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4">
            <div className="min-w-0">
              <h2 className="text-lg sm:text-xl font-bold text-ink flex items-center gap-2">
                <Activity className="text-pine shrink-0" size={20} />
                Live Monitor
              </h2>
              <p className="text-xs text-ink-muted mt-0.5 leading-relaxed">
                Antrean pengiriman dan proteksi anti-ban per sesi. Diperbarui otomatis tiap 3 detik.
              </p>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-end gap-2 w-full xl:w-auto">
              <label className="flex flex-col gap-1 min-w-0 sm:flex-1 xl:flex-none xl:w-64">
                <span className="text-[11px] font-semibold text-ink-muted">Sesi</span>
                {sessions.length === 0 ? (
                  <span className="text-xs text-ink-faint py-2">{loading ? 'Memuat sesi...' : 'Belum ada sesi'}</span>
                ) : (
                  <select
                    value={selectedSessionId}
                    onChange={e => {
                      setSelectedSessionId(e.target.value);
                      setQueuePage(1);
                    }}
                    className="w-full bg-surface border border-line rounded-lg px-2.5 py-2 text-xs text-ink focus:outline-none focus:border-pine font-medium"
                  >
                    {sessions.map(s => (
                      <option key={s.id} value={s.id}>{s.name} ({s.phone ? `+${s.phone}` : 'belum ditautkan'})</option>
                    ))}
                  </select>
                )}
              </label>
              <div className="grid grid-cols-2 sm:flex gap-2">
                <button
                  onClick={() => fetchQueue()}
                  className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold whitespace-nowrap rounded-lg border border-line-strong text-ink-soft hover:bg-surface-alt transition"
                >
                  <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
                  Muat ulang
                </button>
                <button
                  onClick={() => setShowBulkModal(true)}
                  className="flex items-center justify-center gap-1.5 px-3.5 py-2 whitespace-nowrap bg-pine hover:bg-pine-soft text-surface text-xs font-semibold rounded-lg transition"
                >
                  <Send size={13} />
                  Uji kirim massal
                </button>
              </div>
            </div>
          </div>

          {/* Ringkasan angka seluruh riwayat sesi. */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            <StatCard
              label="Dalam antrean"
              value={pendingCount}
              nada="honey"
              icon={<Clock size={13} />}
              rows={[
                { label: 'Sedang diproses', value: inFlightCount },
                { label: 'Belum dimuat', value: queuedCount },
              ]}
            />
            <StatCard
              label="Sampai penerima"
              value={deliveredCount}
              nada="pine"
              icon={<CheckCheck size={14} />}
              rows={[
                { label: 'Baru di server WA', value: sentCount },
                { label: 'Tingkat sukses', value: successRate },
              ]}
            />
            <StatCard
              label="Gagal"
              value={failedCount}
              nada="clay"
              icon={<ShieldAlert size={13} />}
              rows={[
                { label: 'Nomor tidak valid', value: countOf(['invalid_number', 'not_registered']) },
                { label: 'Ditolak / error', value: countOf(['failed']) },
              ]}
            />
            <StatCard
              label="Dibatalkan"
              value={cancelledCount}
              nada="ink"
              icon={<XCircle size={13} />}
              rows={[
                { label: 'Total pesan', value: totalCount.toLocaleString('id-ID') },
                { label: 'Bisa dikirim ulang', value: cancelledCount > 0 ? 'Ya' : '-' },
              ]}
            />
          </div>

          {/* ================= Proteksi Anti-Ban ================= */}
          <section className="bg-surface border border-line rounded-md p-4 sm:p-5 space-y-4">
            <div className="space-y-3">
              <div>
                <h3 className="text-sm font-bold text-ink flex items-center gap-2">
                  <Sliders size={15} className="text-pine shrink-0" />
                  Proteksi Anti-Ban
                </h3>
                <p className="text-[11px] text-ink-muted mt-0.5 leading-relaxed">
                  Aturan yang memperlambat atau menahan pesan massal (blast) supaya nomor tidak dibatasi atau diblokir WhatsApp.
                  Semua batas di bawah berlaku per sesi.
                </p>
              </div>

              {/* Preset: penjelasan tertulis di tombol, tidak hanya di tooltip
                  yang tidak muncul di layar sentuh. */}
              <div role="radiogroup" aria-label="Preset anti-ban" className="grid grid-cols-2 lg:grid-cols-4 gap-2">
                {PRESET_INFO.filter(p => !p.adminOnly || isAdmin).map(p => {
                  const aktif = activePreset === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="radio"
                      aria-checked={aktif}
                      disabled={savingAntiBan || !selectedSessionId}
                      onClick={() => handleSelectPreset(p.id)}
                      className={`text-left rounded-md border px-3 py-2.5 transition cursor-pointer disabled:opacity-60 ${
                        aktif
                          ? 'bg-pine-wash/50 border-pine-line text-ink'
                          : 'bg-surface-sunken border-line text-ink-soft hover:border-line-strong'
                      }`}
                    >
                      <span className="flex items-center gap-1.5 text-xs font-semibold">
                        {p.id === 'custom' && <Settings2 size={12} />}
                        {p.label}
                        {aktif && <span className="ml-auto text-[10px] font-semibold text-pine">Aktif</span>}
                      </span>
                      <span className="block text-[10px] text-ink-muted mt-0.5 leading-snug">{p.untuk}</span>
                    </button>
                  );
                })}
              </div>
              {ringkasanPresetAktif && (
                <p className="text-[11px] text-ink-muted flex items-start gap-1.5 leading-relaxed">
                  <Info size={12} className="shrink-0 mt-0.5" />
                  <span>
                    <strong className="text-ink-soft">Preset {activePreset.charAt(0).toUpperCase() + activePreset.slice(1)}:</strong>{' '}
                    {ringkasanPresetAktif}
                  </span>
                </p>
              )}
            </div>

            {/* Jam kirim + sakelar bypass. Dipisah dari grid karena satu-satunya
                aturan yang bisa langsung diubah operator dari sini. */}
            <div
              className={`rounded-md border p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-4 ${
                bypassJamKirim ? 'bg-honey-wash/40 border-honey-line/70' : 'bg-surface-sunken border-line'
              }`}
            >
              <div className="flex items-start gap-3 min-w-0 flex-1">
                <span className={`p-2 rounded-md border shrink-0 ${bypassJamKirim ? 'bg-honey-wash text-honey-deep border-honey-line/60' : 'bg-surface text-sea border-line'}`}>
                  <Moon size={16} />
                </span>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-xs font-semibold text-ink">
                      Jam kirim: {jendela ? `${jam2(jendela.mulai)}–${jam2(jendela.selesai)} ${zona}` : 'tanpa batas'}
                    </span>
                    {jendela && (
                      <span className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${
                        bypassJamKirim ? NADA_CHIP.wait : jamKirimTutup ? NADA_CHIP.info : NADA_CHIP.ok
                      }`}>
                        {bypassJamKirim
                          ? 'Diabaikan'
                          : jamKirimTutup
                            ? `Tutup · buka ${formatDuration(ab.jamKirim.msSampaiBuka)} lagi`
                            : 'Sedang buka'}
                      </span>
                    )}
                    <span className="text-[10px] text-ink-faint">{jendelaKhusus ? 'khusus sesi ini' : 'dari preset'}</span>
                  </div>
                  <p className="text-[11px] text-ink-muted leading-relaxed">
                    {bypassJamKirim
                      ? 'Pesan massal tetap dikirim di luar jam kirim. Batas kirim, kuota kontak baru, dan pemanasan tetap berlaku. Pesan larut malam lebih sering dilaporkan sebagai spam — matikan lagi setelah selesai.'
                      : 'Di luar jam ini pesan massal (batch) ditahan dan lanjut otomatis saat jam kirim dibuka. Balasan chatbot & inbox tidak ikut ditahan.'}
                  </p>
                  {jendela && !bypassJamKirim && (
                    <p className="text-[11px] text-ink-muted leading-relaxed">
                      <strong className="text-ink-soft">Pesan satuan</strong> (tanpa batch, mis. OTP atau notifikasi):{' '}
                      {pesanSatuanIkut
                        ? 'ikut ditahan di luar jam kirim.'
                        : `tetap dikirim di luar jam kirim, maks. ${batasSatuan}/jam${jamKirimTutup ? ` (terpakai ${satuanTerpakai})` : ''}.`}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex items-center justify-between sm:justify-end gap-3 shrink-0 pt-3 sm:pt-0 border-t sm:border-t-0 border-line/70">
                <button
                  type="button"
                  onClick={bukaPengaturanJam}
                  disabled={!selectedSessionId || !ab}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border border-line-strong text-ink-soft hover:bg-surface-alt transition cursor-pointer disabled:opacity-50"
                >
                  <Settings2 size={12} />
                  Atur
                </button>
                {jendela && (
                  <label className="flex items-center gap-2.5 cursor-pointer">
                    <span className="text-xs font-semibold text-ink-soft">Abaikan jam kirim</span>
                    <Toggle
                      label="Abaikan jam kirim"
                      checked={bypassJamKirim}
                      disabled={savingBypass || !selectedSessionId}
                      onChange={(v) => (v ? setConfirmBypass(true) : simpanBypass(false))}
                    />
                  </label>
                )}
              </div>
            </div>

            {/* Status setiap aturan. */}
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3 text-xs">
              {/* Kuota kontak baru — aturan yang paling sering menahan blast. */}
              <GuardCard
                className="sm:col-span-2 xl:col-span-1 xl:row-span-2"
                title="Kuota Kontak Baru"
                status={kb ? (kb.blokirStopSampai ? { label: 'Dihentikan', nada: 'warn' } : kontakBaruHabis ? { label: 'Habis', nada: 'wait' } : { label: 'Tersedia', nada: 'ok' }) : undefined}
                nada={kontakBaruHabis ? 'wait' : 'ok'}
                value={kb
                  ? <>{kb.terpakaiHari}/{kb.anggaranHari} <span className="text-ink-muted font-normal">per 24 jam</span> · {kb.terpakaiJam}/{kb.anggaranJam} <span className="text-ink-muted font-normal">per jam</span></>
                  : 'Memuat...'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  <strong className="text-ink-soft">Kontak baru</strong> = nomor yang belum pernah mengirim pesan ke nomor ini.
                  WhatsApp paling ketat mengawasi pesan ke kontak baru, jadi jumlahnya dibatasi. Kuota mengecil kalau nomor
                  masih muda, tingkat balasan rendah, atau banyak yang memblokir. Kontak yang membalas dalam 72 jam tidak dihitung lagi.
                  {kb?.batasTanpaOptIn && ` Kiriman massal tanpa centang opt-in dibatasi ${kb.batasTanpaOptIn.maxPerHari} kontak/hari.`}
                </p>
                {kb && (
                  <dl className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-1 gap-x-6 gap-y-1 text-[11px] pt-1.5 border-t border-line/70">
                    {[
                      ['Pengali umur nomor', `×${Number(kb.faktor?.umur ?? 1).toFixed(2)}`, false],
                      ['Pengali reputasi', `×${Number(kb.faktor?.reputasi ?? 1).toFixed(2)}`, Number(kb.faktor?.reputasi ?? 1) < 1],
                      ['Tingkat balasan 7 hari', kb.faktor?.rasioBalasan == null ? '-' : `${Math.round(kb.faktor.rasioBalasan * 100)}% dari ${kb.faktor.sampel}`, false],
                      ['Kontak dikenal', String(kb.kontakDikenal ?? 0), false],
                      ['Pemblokir baru (24 jam)', `+${kb.kenaikanBlokir24Jam ?? 0}`, (kb.kenaikanBlokir24Jam ?? 0) > 0],
                      ['Error 463 / 475 (7 hari)', `${kb.sanksi7Hari?.['463'] || 0} / ${kb.sanksi7Hari?.['475'] || 0}`, sanksi > 0],
                    ].map(([label, nilai, waspada]) => (
                      <div key={label as string} className="flex items-center justify-between gap-2">
                        <dt className="text-ink-muted truncate">{label}</dt>
                        <dd className={`font-mono shrink-0 ${waspada ? 'text-honey-deep font-semibold' : 'text-ink-soft'}`}>{nilai}</dd>
                      </div>
                    ))}
                  </dl>
                )}
                {kb && (kb.faktor?.peringatan || kb.blokirStopSampai) && (
                  <div className="flex items-start gap-1.5 text-[11px] text-honey-deep leading-relaxed">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                    <span>
                      {kb.blokirStopSampai
                        ? `Pesan ke kontak baru dihentikan sampai ${new Date(kb.blokirStopSampai).toLocaleString('id-ID')} karena lonjakan blokir.`
                        : kb.faktor.peringatan}
                    </span>
                  </div>
                )}
              </GuardCard>

              <GuardCard
                title="Batas Kirim"
                value={ab?.rateLimiter
                  ? `${ab.rateLimiter.lastHour}/${ab.currentConfig?.rateLimiter?.maxPerHour ?? '-'} per jam · ${ab.rateLimiter.lastDay}/${ab.currentConfig?.rateLimiter?.maxPerDay ?? '-'} per hari`
                  : 'Memuat...'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  Jeda acak {Math.round((ab?.currentConfig?.rateLimiter?.minDelayMs || 10000) / 1000)}–{Math.round((ab?.currentConfig?.rateLimiter?.maxDelayMs || 30000) / 1000)} detik
                  antar pesan. Kalau batas per jam atau per hari tercapai, antrean ditahan sampai kuotanya pulih.
                </p>
              </GuardCard>

              <GuardCard
                title="Pemanasan Nomor (warm-up)"
                status={{ label: nomorBaru ? 'Nomor baru' : 'Nomor lama', nada: nomorBaru ? 'wait' : 'ok' }}
                value={ab?.warmup
                  ? warmupLulus
                    ? 'Selesai'
                    : `Hari ${ab.warmup.day}/${ab.warmup.totalDays} · ${ab.warmup.todaySent}/${ab.warmup.todayLimit} pesan`
                  : 'Memuat...'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  {warmupLulus
                    ? 'Batas harian mengikuti preset. Kalau nomor tidak aktif 72 jam, pemanasan diulang dari pertengahan.'
                    : `Kuota harian naik bertahap selama ${ab?.warmup?.totalDays || 14} hari. Hari 1–2 hanya boleh ke kontak yang pernah mengirim pesan.`}
                </p>
              </GuardCard>

              <GuardCard
                title="Rasio Balasan"
                status={rrNonaktif ? { label: 'Nonaktif', nada: 'info' } : cooldownCount > 0 ? { label: `${cooldownCount} tertahan`, nada: 'wait' } : undefined}
                nada={rrNonaktif ? 'info' : 'ok'}
                value={rrNonaktif
                  ? 'Tidak dicek di preset ini'
                  : ab?.replyRatio
                    ? `${Math.round(ab.replyRatio.globalRatio * 100)}% (${ab.replyRatio.globalReceived} balasan / ${ab.replyRatio.globalSent} kirim)`
                    : '0% (0/0)'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  {rrNonaktif
                    ? 'Preset ini dipakai untuk pengumuman satu arah, jadi kontak yang tidak membalas tidak ditahan. Pengaman kontak baru tetap berjalan.'
                    : `Mencegah pola kirim satu arah. Kalau kontak tidak membalas setelah ${ab?.currentConfig?.replyRatio?.minMessagesBeforeEnforce || 5} pesan, pengiriman ke kontak itu ditahan sementara (cooldown).`}
                </p>
                {cooldownCount > 0 && (
                  <button
                    type="button"
                    onClick={handleResetCooldown}
                    disabled={resettingCooldown || !selectedSessionId}
                    className="self-start mt-0.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-clay-wash/80 hover:bg-clay-wash text-clay-deep border border-clay-line/80 transition inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    {resettingCooldown ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
                    Buka {cooldownCount} kontak tertahan
                  </button>
                )}
              </GuardCard>

              <GuardCard
                title="Pembatasan dari WhatsApp (463)"
                status={{ label: timelockAktif ? 'Aktif' : 'Normal', nada: timelockAktif ? 'wait' : 'ok' }}
                nada={timelockAktif ? 'wait' : 'ok'}
                value={timelockAktif ? 'Kontak baru dibekukan' : 'Tidak ada pembatasan'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  Kalau WhatsApp membalas error 463/475 (pembatasan sementara), pesan ke kontak baru dibekukan dulu.
                  Kontak yang pernah mengirim pesan tetap bisa dihubungi.
                </p>
              </GuardCard>

              <GuardCard
                title="Pemulihan Pasca-Blokir"
                status={{ label: pemulihanAktif ? 'Berjalan' : 'Normal', nada: pemulihanAktif ? 'wait' : 'ok' }}
                nada={pemulihanAktif ? 'wait' : 'ok'}
                value={pemulihanAktif ? `Pemulihan: ${ab.recovery.banType || 'aktif'}` : 'Tidak ada pemulihan'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  Setelah nomor dibuka dari blokir: istirahat 24 jam, lalu mulai dari 10% kuota dan naik 15% per minggu.
                </p>
              </GuardCard>

              <GuardCard
                title="Pelambatan Setelah Reconnect"
                nada="info"
                value={ab?.reconnectMultiplier !== undefined ? `${Math.round(ab.reconnectMultiplier * 100)}% kecepatan` : '100% kecepatan'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  Setelah koneksi putus lalu tersambung lagi, laju kirim mulai dari 10% dan naik bertahap ke 100%
                  supaya tidak terlihat seperti lonjakan bot.
                </p>
              </GuardCard>

              <GuardCard
                title="Ritme Jam Malam"
                nada="info"
                value={ab?.circadianMultiplier ? `×${Number(ab.circadianMultiplier).toFixed(2)} durasi mengetik` : '×1.00 durasi mengetik'}
              >
                <p className="text-[11px] text-ink-muted leading-relaxed">
                  Simulasi "sedang mengetik" dibuat lebih lambat di malam hari (paling lambat sekitar pukul 02.00–06.00),
                  meniru kebiasaan manusia.
                </p>
              </GuardCard>
            </div>
          </section>

          {/* ================= Antrean Pengiriman ================= */}
          <section className="bg-surface border border-line rounded-md overflow-hidden">
            <div className="p-3.5 sm:p-4 border-b border-line flex flex-col xl:flex-row xl:items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-ink flex items-center gap-2 min-w-0">
                  <Send size={14} className="text-pine shrink-0" />
                  <span className="truncate">Antrean Pengiriman — {selectedSession?.name || 'semua sesi'}</span>
                </h3>
                <p className="text-[11px] text-ink-muted mt-0.5 leading-relaxed">
                  Status mengikuti tanda terima (receipt) dari WhatsApp.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {queueStatus?.isPaused ? (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-honey-wash/60 border border-honey-line/80 text-honey-deep">
                    <Pause size={12} className="shrink-0" />
                    {pauseInfo.title}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-pine-wash/50 border border-pine-line/60 text-pine">
                    <Play size={12} />
                    Antrean berjalan
                  </span>
                )}

                <button
                  type="button"
                  onClick={handleToggleQueuePause}
                  disabled={pausingQueue || !selectedSessionId}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-50 whitespace-nowrap ${
                    queueStatus?.isPaused
                      ? 'bg-pine hover:bg-pine-soft text-surface'
                      : 'bg-honey hover:opacity-90 text-surface'
                  }`}
                >
                  {pausingQueue ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : queueStatus?.isPaused ? (
                    <>
                      <Play size={12} />
                      {heldCount > 0 ? `Lanjutkan semua (${heldCount} tertahan)` : 'Lanjutkan semua'}
                    </>
                  ) : (
                    <>
                      <Pause size={12} />
                      Jeda semua
                    </>
                  )}
                </button>

                {(waitingCount > 0 || inFlightCount > 0) && (
                  <button
                    type="button"
                    onClick={() => setConfirmStopAll(true)}
                    disabled={stoppingAll || !selectedSessionId}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-50 whitespace-nowrap bg-clay-wash/70 hover:bg-clay-wash border border-clay-line/70 text-clay-deep"
                    title="Batalkan semua pesan yang belum terkirim di sesi ini"
                  >
                    <Square size={11} />
                    Stop semua
                  </button>
                )}

                <label className="flex items-center gap-1.5 text-[11px] text-ink-muted ml-auto xl:ml-2">
                  <span className="whitespace-nowrap">Per halaman</span>
                  <select
                    value={queueLimit}
                    onChange={(e) => {
                      setQueueLimit(Number(e.target.value));
                      setQueuePage(1);
                    }}
                    className="h-8 px-2 text-xs rounded-md bg-surface-alt border border-line text-ink font-medium focus:outline-none focus:border-pine cursor-pointer"
                  >
                    {[10, 25, 50, 100].map(n => <option key={n} value={n}>{n}</option>)}
                  </select>
                </label>
              </div>
            </div>

            {/* Penjelasan jeda: operator perlu tahu APA yang menahan dan APA yang bisa
                dilakukan. Tanpa ini tombol "Lanjutkan" cuma tebakan. */}
            {queueStatus?.isPaused && (
              <div
                className={`px-3.5 sm:px-4 py-3 border-b flex items-start gap-2.5 ${
                  pauseInfo.needsAction
                    ? 'bg-honey-wash/40 border-honey-line/50'
                    : 'bg-sea-wash/40 border-sea-line/50'
                }`}
              >
                {pauseInfo.needsAction ? (
                  <AlertTriangle size={14} className="text-honey-deep shrink-0 mt-0.5" />
                ) : (
                  <Timer size={14} className="text-sea shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <p className={`text-xs font-semibold ${pauseInfo.needsAction ? 'text-honey-deep' : 'text-sea'}`}>
                    {pauseInfo.title}
                    {queueStatus.pendingCount > 0 && (
                      <span className="font-normal text-ink-muted"> — {queueStatus.pendingCount} pesan menunggu</span>
                    )}
                  </p>
                  <p className="text-[11px] text-ink-muted leading-relaxed">{pauseInfo.detail}</p>
                  {queueStatus.pauseBatchOnly && (
                    <p className="text-[11px] text-ink-muted flex items-start gap-1">
                      <Info size={11} className="shrink-0 mt-0.5" />
                      Hanya pesan massal (batch) yang ditahan. Pesan satuan tetap dikirim.
                    </p>
                  )}
                  {queueStatus.pauseAll && (
                    <p className="text-[11px] text-ink-muted flex items-start gap-1">
                      <Info size={11} className="shrink-0 mt-0.5" />
                      Jeda ini juga menahan balasan chatbot dan inbox. Tekan Start pada pesan untuk mengirim satu pesan saja.
                    </p>
                  )}
                  {typeof queueStatus.autoResumeInMs === 'number' && queueStatus.autoResumeInMs > 0 && (
                    <p className="text-[11px] text-ink-muted flex items-start gap-1">
                      <Info size={11} className="shrink-0 mt-0.5" />
                      Lanjut otomatis dalam {formatDuration(queueStatus.autoResumeInMs)}.
                    </p>
                  )}
                  {!pauseInfo.needsAction && !queueStatus.autoResumeInMs && (
                    <p className="text-[11px] text-ink-muted flex items-start gap-1">
                      <Info size={11} className="shrink-0 mt-0.5" />
                      Tidak perlu tindakan — antrean lanjut sendiri.
                    </p>
                  )}
                </div>
              </div>
            )}

            <QueueTable
              rows={queue}
              serverOffsetMs={serverOffsetMs}
              aksi={aksiPesan}
              kosong={loading ? 'Memuat antrean...' : 'Belum ada pesan untuk sesi ini. Kirim pesan lewat Playground dulu.'}
            />

            {/* Paginasi */}
            <div className="p-3 sm:p-3.5 border-t border-line flex flex-col sm:flex-row items-center justify-between gap-3 text-xs bg-surface-sunken/40">
              <div className="text-ink-muted text-[11px] text-center sm:text-left">
                Menampilkan{' '}
                <strong className="text-ink font-mono">{queueTotal === 0 ? 0 : (queuePage - 1) * queueLimit + 1}</strong>
                –
                <strong className="text-ink font-mono">{Math.min(queuePage * queueLimit, queueTotal)}</strong>{' '}
                dari <strong className="text-ink font-mono">{queueTotal.toLocaleString('id-ID')}</strong> pesan
              </div>

              <div className="flex items-center justify-between sm:justify-end gap-2 w-full sm:w-auto">
                <button
                  type="button"
                  disabled={queuePage <= 1 || loading}
                  onClick={() => setQueuePage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center justify-center gap-1 h-9 px-3 rounded-lg bg-surface border border-line text-ink-muted hover:text-ink disabled:opacity-40 disabled:pointer-events-none transition text-xs font-medium cursor-pointer"
                >
                  <ChevronLeft size={13} />
                  <span>Sebelumnya</span>
                </button>

                <span className="px-3 py-1 text-xs font-mono font-semibold text-ink bg-surface-alt/60 rounded-md border border-line/60">
                  {queuePage} / {Math.ceil(queueTotal / queueLimit) || 1}
                </span>

                <button
                  type="button"
                  disabled={queuePage >= (Math.ceil(queueTotal / queueLimit) || 1) || loading}
                  onClick={() => setQueuePage((p) => Math.min(Math.ceil(queueTotal / queueLimit) || 1, p + 1))}
                  className="inline-flex items-center justify-center gap-1 h-9 px-3 rounded-lg bg-surface border border-line text-ink-muted hover:text-ink disabled:opacity-40 disabled:pointer-events-none transition text-xs font-medium cursor-pointer"
                >
                  <span>Berikutnya</span>
                  <ChevronRight size={13} />
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      <ConfirmDialog
        open={confirmStopAll}
        title="Stop semua pesan?"
        message={
          <>
            {waitingCount + (byStatus?.pacing ?? 0)} pesan di sesi <strong>{selectedSession?.name || selectedSessionId}</strong> yang
            belum terkirim akan dibatalkan, termasuk balasan chatbot/inbox yang masih antre dan pesan yang sedang jeda aman.
            Pesan yang sudah terkirim tidak terpengaruh. Pesan yang dibatalkan bisa dikirim lagi satu per satu lewat tombol Kirim ulang.
          </>
        }
        confirmLabel="Stop semua"
        busy={stoppingAll}
        onConfirm={handleStopAll}
        onCancel={() => setConfirmStopAll(false)}
      />

      <ConfirmDialog
        open={confirmBypass}
        variant="warning"
        title="Abaikan jam kirim?"
        message={
          <>
            Pesan massal di sesi <strong>{selectedSession?.name || selectedSessionId}</strong> akan tetap dikirim
            di luar jam {jendela ? `${jam2(jendela.mulai)}–${jam2(jendela.selesai)} ${zona}` : 'kirim'}.
            Antrean yang sedang ditahan karena jam kirim langsung dilanjutkan. Batas kirim, kuota kontak baru, dan
            pemanasan tetap berlaku. Pesan larut malam lebih sering dilaporkan sebagai spam, jadi matikan lagi setelah selesai.
          </>
        }
        confirmLabel="Ya, abaikan"
        busy={savingBypass}
        onConfirm={() => simpanBypass(true)}
        onCancel={() => setConfirmBypass(false)}
      />

      {/* Modal pengaturan jam kirim */}
      {showJamModal && (
        <div className="fixed inset-0 z-50 bg-ink/70 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4">
          <form onSubmit={simpanPengaturanJam} className="bg-surface border border-line rounded-t-lg sm:rounded-md p-4 sm:p-6 w-full max-w-md space-y-4 max-h-[92vh] overflow-y-auto text-xs">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-ink flex items-center gap-2">
                <Moon size={16} className="text-sea" />
                Jam kirim — {selectedSession?.name}
              </h3>
              <button type="button" onClick={() => setShowJamModal(false)} aria-label="Tutup" className="p-1 text-ink-muted hover:text-ink transition">✕</button>
            </div>

            <fieldset className="space-y-2">
              <legend className="font-semibold text-ink mb-1.5">Jendela jam kirim ({zona})</legend>
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="radio" name="sumber-jam" checked={jamForm.ikutPreset} onChange={() => setJamForm({ ...jamForm, ikutPreset: true })} className="mt-0.5 accent-pine" />
                <span>
                  Ikuti preset
                  {ab?.jamKirim?.jendelaPreset && (
                    <span className="text-ink-muted"> ({jam2(ab.jamKirim.jendelaPreset.mulai)}–{jam2(ab.jamKirim.jendelaPreset.selesai)})</span>
                  )}
                </span>
              </label>
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="radio" name="sumber-jam" checked={!jamForm.ikutPreset} onChange={() => setJamForm({ ...jamForm, ikutPreset: false })} className="mt-0.5 accent-pine" />
                <span>Jam khusus sesi ini</span>
              </label>
              <div className="grid grid-cols-2 gap-3 pl-6">
                <label className="block">
                  <span className="block text-ink-muted mb-1">Mulai (jam)</span>
                  <input type="number" min="0" max="23" disabled={jamForm.ikutPreset} value={jamForm.mulai}
                    onChange={(e) => setJamForm({ ...jamForm, mulai: parseInt(e.target.value, 10) || 0 })}
                    className={inputClass} />
                </label>
                <label className="block">
                  <span className="block text-ink-muted mb-1">Selesai (jam)</span>
                  <input type="number" min="0" max="24" disabled={jamForm.ikutPreset} value={jamForm.selesai}
                    onChange={(e) => setJamForm({ ...jamForm, selesai: parseInt(e.target.value, 10) || 0 })}
                    className={inputClass} />
                </label>
              </div>
              <p className="text-[10px] text-ink-faint pl-6">Jam selesai sudah tutup. Melewati tengah malam boleh (mis. 20 → 6).</p>
            </fieldset>

            <fieldset className="space-y-2 pt-3 border-t border-line">
              <legend className="font-semibold text-ink mb-1.5">Pesan satuan (tanpa batch)</legend>
              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-ink-muted">Ikut ditahan di luar jam kirim</span>
                <Toggle
                  label="Pesan satuan ikut jam kirim"
                  checked={jamForm.pesanSatuanIkut}
                  onChange={(v) => setJamForm({ ...jamForm, pesanSatuanIkut: v })}
                />
              </label>
              <label className="block">
                <span className="block text-ink-muted mb-1">Maks. pesan satuan per jam di luar jam kirim</span>
                <input type="number" min="0" max="1000" disabled={jamForm.pesanSatuanIkut} value={jamForm.batas}
                  onChange={(e) => setJamForm({ ...jamForm, batas: parseInt(e.target.value, 10) || 0 })}
                  className={inputClass} />
                <span className="text-[10px] text-ink-faint">Mencegah kiriman massal dipecah jadi pesan satu per satu di malam hari.</span>
              </label>
            </fieldset>

            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 pt-1">
              <button type="button" onClick={() => setShowJamModal(false)} className="px-4 py-2.5 rounded-lg bg-surface-alt hover:bg-surface-sunken text-ink-soft font-medium transition">
                Batal
              </button>
              <button type="submit" disabled={savingJam} className="px-4 py-2.5 rounded-lg bg-pine hover:bg-pine-soft text-surface font-semibold transition flex items-center justify-center gap-1.5 disabled:opacity-50">
                {savingJam && <Loader2 size={13} className="animate-spin" />}
                Simpan
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Modal uji kirim massal */}
      {showBulkModal && (
        <div className="fixed inset-0 z-50 bg-ink/70 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4">
          <div className="bg-surface border border-line rounded-t-lg sm:rounded-md p-4 sm:p-6 w-full max-w-lg space-y-4 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-ink flex items-center gap-2">
                <Send size={16} className="text-pine" />
                Uji Kirim Massal
              </h3>
              <button onClick={() => setShowBulkModal(false)} aria-label="Tutup" className="p-1 text-ink-muted hover:text-ink transition">✕</button>
            </div>

            <label className="block">
              <span className="block text-[11px] font-semibold text-ink-muted mb-1">Sesi pengirim</span>
              <select
                value={selectedSessionId}
                onChange={e => {
                  setSelectedSessionId(e.target.value);
                  setQueuePage(1);
                }}
                className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-sm text-ink focus:outline-none focus:border-pine"
              >
                {sessions.map(s => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="block text-[11px] font-semibold text-ink-muted mb-1">Nomor tujuan (satu per baris, format 628xxx)</span>
              <textarea
                value={bulkRecipientText}
                onChange={e => setBulkRecipientText(e.target.value)}
                rows={4}
                placeholder={'6281234567890\n6289876543210'}
                className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-sm text-ink font-mono focus:outline-none focus:border-pine"
              />
            </label>

            <label className="block">
              <span className="block text-[11px] font-semibold text-ink-muted mb-1">Isi pesan</span>
              <textarea
                value={bulkMessageText}
                onChange={e => setBulkMessageText(e.target.value)}
                rows={3}
                className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-sm text-ink focus:outline-none focus:border-pine"
              />
            </label>

            <label className="flex items-start gap-2 text-[11px] text-ink-soft cursor-pointer">
              <input type="checkbox" checked={bulkOptIn} onChange={e => setBulkOptIn(e.target.checked)} className="mt-0.5 accent-pine" />
              <span>
                <strong>Penerima sudah memberi izin (opt-in)</strong> — mereka mendaftar atau meminta dihubungi nomor ini.
                Tanpa centang ini, preset Broadcast memakai kuota kontak baru yang lebih kecil.
              </span>
            </label>

            <button
              onClick={handleEnqueueBulk}
              disabled={sendingBulk || !bulkRecipientText.trim()}
              className="w-full py-2.5 bg-pine hover:bg-pine-soft disabled:opacity-50 text-surface rounded-lg font-semibold text-sm transition flex items-center justify-center gap-2"
            >
              {sendingBulk ? (
                <>
                  <Loader2 size={15} className="animate-spin" /> Memasukkan ke antrean...
                </>
              ) : (
                <>
                  <Send size={15} /> Kirim ke {bulkRecipientText.split('\n').filter(l => l.trim()).length} nomor
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Modal pengaturan kustom anti-ban (admin) */}
      {showConfigModal && (
        <div className="fixed inset-0 z-50 bg-ink/75 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4">
          <div className="bg-surface border border-line rounded-t-lg sm:rounded-md w-full max-w-xl p-4 sm:p-6 space-y-5 max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-line">
              <div className="flex items-center gap-2 min-w-0">
                <Settings2 size={18} className="text-honey shrink-0" />
                <h3 className="font-bold text-ink text-sm truncate">
                  Preset Custom — {selectedSession?.name}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowConfigModal(false)}
                aria-label="Tutup"
                className="p-1 text-ink-muted hover:text-ink transition text-sm"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveCustomConfig} className="space-y-4 text-xs">
              <fieldset className="bg-surface-sunken border border-line/80 rounded-md p-3.5 sm:p-4 space-y-3">
                <legend className="font-semibold text-ink px-1">Jeda & batas kirim</legend>
                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-3">
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Jeda minimum (detik)</span>
                    <input type="number" step="0.1" min="0.5" max="60" value={customForm.minDelaySec}
                      onChange={(e) => setCustomForm({ ...customForm, minDelaySec: parseFloat(e.target.value) || 1 })}
                      className={inputClass} />
                    <span className="text-[10px] text-ink-faint">Jeda acak terpendek antar pesan</span>
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Jeda maksimum (detik)</span>
                    <input type="number" step="0.1" min="1" max="120" value={customForm.maxDelaySec}
                      onChange={(e) => setCustomForm({ ...customForm, maxDelaySec: parseFloat(e.target.value) || 2 })}
                      className={inputClass} />
                    <span className="text-[10px] text-ink-faint">Jeda acak terpanjang antar pesan</span>
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Maks. pesan per menit</span>
                    <input type="number" min="1" max="60" value={customForm.maxPerMinute}
                      onChange={(e) => setCustomForm({ ...customForm, maxPerMinute: parseInt(e.target.value, 10) || 5 })}
                      className={inputClass} />
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Maks. pesan per jam</span>
                    <input type="number" min="10" max="1000" value={customForm.maxPerHour}
                      onChange={(e) => setCustomForm({ ...customForm, maxPerHour: parseInt(e.target.value, 10) || 100 })}
                      className={inputClass} />
                    <span className="text-[10px] text-ink-faint">Dihitung dalam 60 menit terakhir</span>
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Maks. pesan per hari</span>
                    <input type="number" min="10" max="5000" value={customForm.maxPerDay}
                      onChange={(e) => setCustomForm({ ...customForm, maxPerDay: parseInt(e.target.value, 10) || 0 })}
                      className={inputClass} />
                    <span className="text-[10px] text-ink-faint">Dihitung dalam 24 jam terakhir</span>
                  </label>
                </div>
              </fieldset>

              <fieldset className="bg-surface-sunken border border-line/80 rounded-md p-3.5 sm:p-4 space-y-3">
                <legend className="font-semibold text-ink px-1">Kontak baru & jam kirim</legend>
                <p className="text-[10px] text-ink-faint leading-relaxed">
                  Kontak baru = nomor yang belum pernah mengirim pesan ke nomor ini. Angka di bawah adalah batas maksimum;
                  sistem bisa memperkecilnya untuk nomor muda atau reputasi rendah.
                </p>
                <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-3">
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Kontak baru per 24 jam</span>
                    <input type="number" min="0" max="1000" value={customForm.kontakBaruPerHari}
                      onChange={(e) => setCustomForm({ ...customForm, kontakBaruPerHari: parseInt(e.target.value, 10) || 0 })}
                      className={inputClass} />
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Kontak baru per jam</span>
                    <input type="number" min="0" max="200" value={customForm.kontakBaruPerJam}
                      onChange={(e) => setCustomForm({ ...customForm, kontakBaruPerJam: parseInt(e.target.value, 10) || 0 })}
                      className={inputClass} />
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Jam kirim mulai</span>
                    <input type="number" min="0" max="23" value={customForm.jamMulai}
                      onChange={(e) => setCustomForm({ ...customForm, jamMulai: parseInt(e.target.value, 10) || 0 })}
                      className={inputClass} />
                    <span className="text-[10px] text-ink-faint">Jam lokal ({zona}), 0–23</span>
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Jam kirim selesai</span>
                    <input type="number" min="0" max="24" value={customForm.jamSelesai}
                      onChange={(e) => setCustomForm({ ...customForm, jamSelesai: parseInt(e.target.value, 10) || 0 })}
                      className={inputClass} />
                    <span className="text-[10px] text-ink-faint">Jam ini sudah tutup. Sama dengan jam mulai = tanpa batas</span>
                  </label>
                </div>
              </fieldset>

              <fieldset className="bg-surface-sunken border border-line/80 rounded-md p-3.5 sm:p-4 space-y-3">
                <legend className="font-semibold text-ink px-1">Rasio balasan</legend>
                <label className="flex items-center justify-between gap-3 cursor-pointer">
                  <span className="text-ink-muted">Tahan kontak yang tidak pernah membalas</span>
                  <Toggle
                    label="Cek rasio balasan"
                    checked={customForm.replyRatioEnabled}
                    onChange={(v) => setCustomForm({ ...customForm, replyRatioEnabled: v })}
                  />
                </label>
                <div className="grid grid-cols-1 min-[420px]:grid-cols-3 gap-3">
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Mulai dicek setelah (pesan)</span>
                    <input type="number" disabled={!customForm.replyRatioEnabled} min="1" max="50" value={customForm.minMessagesBeforeEnforce}
                      onChange={(e) => setCustomForm({ ...customForm, minMessagesBeforeEnforce: parseInt(e.target.value, 10) || 5 })}
                      className={inputClass} />
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Rasio minimum (%)</span>
                    <input type="number" disabled={!customForm.replyRatioEnabled} min="0" max="100" value={customForm.minRatioPercent}
                      onChange={(e) => setCustomForm({ ...customForm, minRatioPercent: parseInt(e.target.value, 10) || 0 })}
                      className={inputClass} />
                    <span className="text-[10px] text-ink-faint">10% = 1 balasan per 10 kirim</span>
                  </label>
                  <label className="block">
                    <span className="block text-ink-muted mb-1">Lama ditahan (jam)</span>
                    <input type="number" disabled={!customForm.replyRatioEnabled} min="1" max="72" value={customForm.cooldownHours}
                      onChange={(e) => setCustomForm({ ...customForm, cooldownHours: parseInt(e.target.value, 10) || 24 })}
                      className={inputClass} />
                  </label>
                </div>
              </fieldset>

              <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowConfigModal(false)}
                  className="px-4 py-2.5 rounded-lg bg-surface-alt hover:bg-surface-sunken text-ink-soft font-medium transition"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingAntiBan}
                  className="px-4 py-2.5 rounded-lg bg-pine hover:bg-pine-soft text-surface font-semibold transition flex items-center justify-center gap-1.5"
                >
                  {savingAntiBan ? <Loader2 size={13} className="animate-spin" /> : null}
                  Simpan pengaturan
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <Toast toast={toast} onClose={() => setToast(null)} />
    </div>
  );
};
