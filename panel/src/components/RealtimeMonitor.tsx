import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Activity, ShieldAlert, Pause, Play, RefreshCw,
  CheckCheck, Clock, AlertTriangle, Send, Sliders, Loader2,
  Square,
  ShieldCheck, Settings2, ChevronLeft, ChevronRight,
  Info, Timer, Moon, XCircle,
  UserPlus, Gauge, TrendingUp, MessageCircle, Lock, HeartPulse, Wifi, WifiOff, SunMoon, Eye,
  QrCode, ArrowRightLeft,
} from 'lucide-react';
import { type Session, EMPTY_SESSIONS } from '../dummyData';
import { QueueTable } from './QueueTable';
import { adaYangBerjalan, type BarisAntrean } from '../lib/antrean';
import { apiGetSessions, apiGetSessionMessages, apiSendBulk, apiGetAntiBan, apiUpdateAntiBan, apiResetReplyRatioCooldown, apiRetryMessage, apiStartMessage, apiCancelMessage, apiGetQueueStatus, apiPauseQueue, apiResumeQueue, apiClearQueue, apiSetJamKirimBypass, apiPatchAntiBanSettings, apiSetKontakBaruBypass, apiReconnectSession, apiMoveQueue } from '../api';
import { Toast } from './Toast';
import { ConfirmDialog, Modal } from './ui/Modal';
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
        'Antrean lanjut otomatis saat kuota pulih; kontak yang membalas tidak dihitung lagi. ' +
        'Kalau mendesak, pakai "Bypass darurat" (berbatas waktu).',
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

/** Catatan koneksi dari `GET /sessions/:id/queue/status` saat sesi tidak tersambung. */
interface KoneksiAntrean {
  status: 'connecting' | 'disconnected' | 'logged_out';
  sejak: number;
  alasan: string | null;
  butuhTindakan: boolean;
}

/** Batas yang sama dengan backend (BATAS_TERTAHAN_PUTUS_MS): setelah ini pemilik sesi diberi tahu. */
const MENIT_NOTIFIKASI_PUTUS = 30;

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

/** Parameter anti-ban yang tampil sebagai satu baris tabel. */
type IdParamAntiBan =
  | 'jamKirim' | 'kontakBaru' | 'batasKirim' | 'warmup' | 'rasioBalasan'
  | 'timelock' | 'pemulihan' | 'reconnect' | 'ritme';

interface BarisParamAntiBan {
  id: IdParamAntiBan;
  nama: string;
  ikon: React.ReactNode;
  status: { label: string; nada: Nada };
  nilai: React.ReactNode;
  /** Satu kalimat; penjelasan lengkap ada di dialog detail. */
  ringkas: string;
  /** true = dialog berisi pengaturan (tombol "Atur"), false = hanya keterangan. */
  bisaAtur: boolean;
}

const ChipNada: React.FC<{ nada: Nada; children: React.ReactNode }> = ({ nada, children }) => (
  <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-semibold whitespace-nowrap ${NADA_CHIP[nada]}`}>
    {children}
  </span>
);

/** Baris "label: nilai" di dialog detail. */
const BarisInfo: React.FC<{ label: string; nilai: React.ReactNode; waspada?: boolean }> = ({ label, nilai, waspada }) => (
  <div className="flex items-center justify-between gap-3 py-1.5">
    <dt className="text-ink-muted">{label}</dt>
    <dd className={`font-mono text-right ${waspada ? 'text-honey-deep font-semibold' : 'text-ink-soft'}`}>{nilai}</dd>
  </div>
);

/**
 * Isian dialog preset Custom. Angka disimpan sebagai TEKS supaya kolom bisa
 * dikosongkan saat mengetik; dulu `parseInt(...) || 5` langsung mengganti
 * isian kosong dengan angka bawaan sehingga mengganti "4" menjadi "2" sulit.
 */
interface FormCustom {
  minDelaySec: string;
  maxDelaySec: string;
  maxPerMinute: string;
  maxPerHour: string;
  maxPerDay: string;
  maxIdenticalMessages: string;
  kontakBaruPerHari: string;
  kontakBaruPerJam: string;
  /** Rasio balasan kontak baru yang rendah memotong kuota (false = hanya peringatan). */
  rasioMenahan: boolean;
  minRasioBalasanPercent: string;
  /** Jeda distraksi 5-20 menit sesekali di tengah blast. */
  distraction: boolean;
  jamAktif: boolean;
  jamMulai: string;
  jamSelesai: string;
  replyRatioEnabled: boolean;
  minRatioPercent: string;
  minMessagesBeforeEnforce: string;
  cooldownHours: string;
}
type KolomAngkaCustom = Exclude<keyof FormCustom, 'jamAktif' | 'replyRatioEnabled' | 'rasioMenahan' | 'distraction'>;
type IdPresetDasar = 'strict' | 'balanced' | 'broadcast';
const isPresetDasar = (v: unknown): v is IdPresetDasar => v === 'strict' || v === 'balanced' || v === 'broadcast';

/** Isi form dari config yang berlaku (atau preset); nilai kosong memakai `cadangan`. */
function formDariConfig(rl: any = {}, kb: any = {}, rr: any = {}, cadangan?: FormCustom): FormCustom {
  const t = (v: unknown, c: string) => (v === undefined || v === null || v === '' ? c : String(v));
  const c = cadangan;
  const jam = rl.jamKirim === undefined ? undefined : rl.jamKirim;
  return {
    minDelaySec: t(rl.minDelayMs != null ? rl.minDelayMs / 1000 : undefined, c?.minDelaySec ?? '10'),
    maxDelaySec: t(rl.maxDelayMs != null ? rl.maxDelayMs / 1000 : undefined, c?.maxDelaySec ?? '30'),
    maxPerMinute: t(rl.maxPerMinute, c?.maxPerMinute ?? '4'),
    maxPerHour: t(rl.maxPerHour, c?.maxPerHour ?? '120'),
    maxPerDay: t(rl.maxPerDay, c?.maxPerDay ?? '600'),
    maxIdenticalMessages: t(rl.maxIdenticalMessages, c?.maxIdenticalMessages ?? '2'),
    kontakBaruPerHari: t(kb.maxPerHari, c?.kontakBaruPerHari ?? '80'),
    kontakBaruPerJam: t(kb.maxPerJam, c?.kontakBaruPerJam ?? '15'),
    rasioMenahan: kb.rasioMenahan === undefined ? (c?.rasioMenahan ?? true) : kb.rasioMenahan !== false,
    minRasioBalasanPercent: t(kb.minRasioBalasan != null ? Math.round(kb.minRasioBalasan * 100) : undefined, c?.minRasioBalasanPercent ?? '10'),
    distraction: rl.distraction === undefined ? (c?.distraction ?? true) : rl.distraction !== false,
    jamAktif: jam === undefined ? (c?.jamAktif ?? true) : Boolean(jam),
    jamMulai: t(jam?.mulai, c?.jamMulai ?? '7'),
    jamSelesai: t(jam?.selesai, c?.jamSelesai ?? '21'),
    replyRatioEnabled: rr.enabled === undefined ? (c?.replyRatioEnabled ?? true) : rr.enabled !== false,
    minRatioPercent: t(rr.minRatio != null ? Math.round(rr.minRatio * 100) : undefined, c?.minRatioPercent ?? '10'),
    minMessagesBeforeEnforce: t(rr.minMessagesBeforeEnforce, c?.minMessagesBeforeEnforce ?? '5'),
    cooldownHours: t(rr.cooldownHoursOnViolation, c?.cooldownHours ?? '24'),
  };
}

/** Pesan kesalahan per kolom; objek kosong = valid. Backend menerima angka mentah, jadi dijaga di sini. */
function validasiFormCustom(f: FormCustom): Partial<Record<KolomAngkaCustom, string>> {
  const e: Partial<Record<KolomAngkaCustom, string>> = {};
  const n = (k: KolomAngkaCustom) => (f[k].trim() === '' ? NaN : Number(f[k].replace(',', '.')));
  const cek = (k: KolomAngkaCustom, min: number, maks: number, bulat = true) => {
    const v = n(k);
    if (!Number.isFinite(v)) e[k] = 'Wajib diisi';
    else if (bulat && !Number.isInteger(v)) e[k] = 'Harus bilangan bulat';
    else if (v < min || v > maks) e[k] = `Antara ${min.toLocaleString('id-ID')}–${maks.toLocaleString('id-ID')}`;
  };
  cek('minDelaySec', 0.5, 60, false);
  cek('maxDelaySec', 1, 120, false);
  if (!e.minDelaySec && !e.maxDelaySec && n('maxDelaySec') < n('minDelaySec')) e.maxDelaySec = 'Tidak boleh lebih kecil dari jeda minimum';
  cek('maxPerMinute', 1, 60);
  cek('maxPerHour', 1, 5000);
  cek('maxPerDay', 1, 20000);
  if (!e.maxPerMinute && !e.maxPerHour && n('maxPerHour') < n('maxPerMinute')) e.maxPerHour = 'Tidak boleh lebih kecil dari batas per menit';
  if (!e.maxPerHour && !e.maxPerDay && n('maxPerDay') < n('maxPerHour')) e.maxPerDay = 'Tidak boleh lebih kecil dari batas per jam';
  cek('maxIdenticalMessages', 1, 20);
  cek('kontakBaruPerHari', 0, 1000);
  cek('kontakBaruPerJam', 0, 200);
  if (!e.kontakBaruPerHari && !e.kontakBaruPerJam && n('kontakBaruPerJam') > n('kontakBaruPerHari')) e.kontakBaruPerJam = 'Tidak boleh lebih besar dari batas per 24 jam';
  if (f.rasioMenahan) cek('minRasioBalasanPercent', 0, 100);
  if (f.jamAktif) {
    cek('jamMulai', 0, 23);
    cek('jamSelesai', 1, 24);
    if (!e.jamMulai && !e.jamSelesai && n('jamMulai') === n('jamSelesai')) e.jamSelesai = 'Jam selesai harus berbeda dari jam mulai';
  }
  if (f.replyRatioEnabled) {
    cek('minMessagesBeforeEnforce', 1, 50);
    cek('minRatioPercent', 0, 100);
    cek('cooldownHours', 1, 168);
  }
  return e;
}

/** Kolom angka dengan satuan, keterangan, dan pesan kesalahan. */
const KolomAngka: React.FC<{
  id: string;
  label: string;
  satuan: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
  error?: string;
  desimal?: boolean;
  disabled?: boolean;
}> = ({ id, label, satuan, value, onChange, hint, error, desimal, disabled }) => (
  <div className="min-w-0">
    <label htmlFor={id} className="block text-[11px] font-semibold text-ink-soft mb-1">{label}</label>
    <div
      className={`flex items-stretch rounded-md border bg-surface overflow-hidden transition ${
        error ? 'border-clay focus-within:ring-1 focus-within:ring-clay/40' : 'border-line focus-within:border-pine'
      } ${disabled ? 'opacity-50' : ''}`}
    >
      <input
        id={id}
        type="text"
        inputMode={desimal ? 'decimal' : 'numeric'}
        autoComplete="off"
        value={value}
        disabled={disabled}
        aria-invalid={Boolean(error)}
        aria-describedby={error || hint ? `${id}-ket` : undefined}
        onChange={(e) => onChange(e.target.value.replace(desimal ? /[^\d.,]/g : /\D/g, ''))}
        className="min-w-0 flex-1 bg-transparent px-2.5 py-2 text-sm font-mono text-ink focus:outline-none disabled:cursor-not-allowed"
      />
      <span className="flex items-center px-2.5 text-[11px] text-ink-muted bg-surface-sunken border-l border-line whitespace-nowrap">{satuan}</span>
    </div>
    {(error || hint) && (
      <p id={`${id}-ket`} className={`mt-1 text-[10.5px] leading-snug ${error ? 'text-clay font-medium' : 'text-ink-faint'}`}>
        {error || hint}
      </p>
    )}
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

export const RealtimeMonitor: React.FC<{
  isAdmin?: boolean;
  /** Buka alur scan ulang QR sesi ini di halaman Sessions. */
  onScanUlang?: (sessionId: string) => void;
}> = ({ isAdmin = false, onScanUlang }) => {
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
  const [queueStatus, setQueueStatus] = useState<{ isPaused: boolean; pauseReason?: string; pauseAll?: boolean; pendingCount: number; priorityPendingCount?: number; vipPendingCount?: number; autoResumeInMs?: number | null; byStatus?: Record<string, number>; totalMessages?: number; pauseBatchOnly?: boolean; koneksi?: KoneksiAntrean | null; tertahanKoneksi?: boolean; pindahOtomatis?: { aktif: boolean; pada: number | null }; bisaDipindah?: number } | null>(null);
  const [menyambungUlang, setMenyambungUlang] = useState(false);
  /** Dialog "Pindahkan sekarang": null = tertutup; isi = sesi tujuan terpilih ('auto' = Auto-Rotate). */
  const [pindahTujuan, setPindahTujuan] = useState<string | null>(null);
  const [memindah, setMemindah] = useState(false);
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

  const sambungkanUlang = async () => {
    if (!selectedSessionId || menyambungUlang) return;
    setMenyambungUlang(true);
    try {
      await apiReconnectSession(selectedSessionId);
      showToast('Menyambung ulang sesi. Antrean lanjut sendiri setelah tersambung.', 'info');
    } catch (e: any) {
      showToast(e?.message || 'Gagal menyambung ulang sesi.', 'error');
    } finally {
      setMenyambungUlang(false);
    }
  };

  // State Preset & Konfigurasi Anti-Ban Dinamis
  const [activePreset, setActivePreset] = useState<string>('balanced');
  const [customForm, setCustomForm] = useState<FormCustom>(() => formDariConfig());
  /** true setelah tombol Simpan ditekan sekali: kesalahan baru ditampilkan sejak itu atau saat kolom disentuh. */
  const [customDicoba, setCustomDicoba] = useState(false);
  const [customDisentuh, setCustomDisentuh] = useState<Set<string>>(new Set());
  /** Preset dasar Custom: setelan yang tidak ada di form mengikuti preset ini. */
  const [customBase, setCustomBase] = useState<IdPresetDasar>('balanced');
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
  const pindahkanSekarang = async () => {
    if (!selectedSessionId || !pindahTujuan || memindah) return;
    setMemindah(true);
    try {
      const res: any = await apiMoveQueue(selectedSessionId, pindahTujuan);
      const tujuan = Object.entries(res?.perTujuan ?? {})
        .map(([id, n]) => `${sessions.find((x) => x.id === id)?.name || id} (${n})`)
        .join(', ');
      if ((res?.dipindah ?? 0) > 0) {
        const sisa = res.tetap ? ` ${res.tetap} pesan tetap menunggu: ${res.catatan || 'tidak ada sesi sehat'}.` : '';
        showToast(`${res.dipindah} pesan dipindah ke ${tujuan}.${sisa}`, res.tetap ? 'info' : 'success');
      } else {
        showToast(res?.catatan ? `Tidak ada pesan yang dipindah: ${res.catatan}.` : 'Tidak ada pesan blast yang bisa dipindah.', 'info');
      }
      if (res?.status) setQueueStatus((q) => (q ? { ...q, ...res.status } : res.status));
      setPindahTujuan(null);
      fetchQueue();
    } catch (e: any) {
      showToast(e?.message || 'Gagal memindahkan antrean.', 'error');
    } finally {
      setMemindah(false);
    }
  };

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
          koneksi: qs.koneksi ?? null,
          tertahanKoneksi: Boolean(qs.tertahanKoneksi),
          pindahOtomatis: qs.pindahOtomatis,
          bisaDipindah: qs.bisaDipindah ?? qs.pendingCount ?? 0,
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
          // Form Custom TIDAK diisi di sini: polling 3 detik akan menimpa angka
          // yang sedang diketik. Form diisi saat dialog dibuka (bukaFormCustom).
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

  /** Buka dialog Custom dengan angka yang sedang berlaku. Preset baru ditandai Custom setelah disimpan. */
  const bukaFormCustom = () => {
    const cfg = antiBanData?.currentConfig || {};
    setCustomForm(formDariConfig(cfg.rateLimiter || {}, antiBanData?.kontakBaru?.config || {}, cfg.replyRatio || {}));
    setCustomDicoba(false);
    setCustomDisentuh(new Set());
    // Dasar: basePreset Custom yang tersimpan, atau preset yang sedang aktif.
    const presetSekarang = antiBanData?.preset;
    setCustomBase(
      presetSekarang === 'custom'
        ? (isPresetDasar(antiBanData?.basePreset) ? antiBanData.basePreset : 'balanced')
        : isPresetDasar(presetSekarang) ? presetSekarang : 'balanced',
    );
    setShowConfigModal(true);
  };

  const handleSelectPreset = async (presetId: string) => {
    if (!selectedSessionId) return;
    if (presetId === 'custom') {
      bukaFormCustom();
      return;
    }
    setActivePreset(presetId);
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
    setCustomDicoba(true);
    if (Object.keys(validasiFormCustom(customForm)).length > 0) {
      // Bawa kolom pertama yang salah ke layar (penting di HP).
      requestAnimationFrame(() => document.querySelector<HTMLElement>('#form-custom [aria-invalid="true"]')?.focus());
      return;
    }
    const num = (v: string) => Number(v.replace(',', '.'));
    setSavingAntiBan(true);
    try {
      // Config selalu dikirim LENGKAP untuk semua kolom di form, plus preset
      // dasarnya. Dulu hanya sebagian, sehingga sisanya diam-diam ikut Balanced.
      const payload = {
        preset: 'custom',
        config: {
          basePreset: customBase,
          rateLimiter: {
            distraction: customForm.distraction,
            minDelayMs: Math.round(num(customForm.minDelaySec) * 1000),
            maxDelayMs: Math.round(num(customForm.maxDelaySec) * 1000),
            maxPerMinute: num(customForm.maxPerMinute),
            maxPerHour: num(customForm.maxPerHour),
            maxPerDay: num(customForm.maxPerDay),
            maxIdenticalMessages: num(customForm.maxIdenticalMessages),
            // null = tanpa batas jam kirim.
            jamKirim: customForm.jamAktif ? { mulai: num(customForm.jamMulai), selesai: num(customForm.jamSelesai) } : null,
          },
          kontakBaru: {
            maxPerHari: num(customForm.kontakBaruPerHari),
            maxPerJam: num(customForm.kontakBaruPerJam),
            rasioMenahan: customForm.rasioMenahan,
            minRasioBalasan: num(customForm.minRasioBalasanPercent) / 100,
          },
          replyRatio: {
            enabled: Boolean(customForm.replyRatioEnabled),
            minRatio: num(customForm.minRatioPercent) / 100,
            minMessagesBeforeEnforce: num(customForm.minMessagesBeforeEnforce),
            cooldownHoursOnViolation: num(customForm.cooldownHours),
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

  // Bypass darurat kuota kontak baru (berbatas waktu).
  const [bypassKbOpen, setBypassKbOpen] = useState(false);
  const [bypassKbForm, setBypassKbForm] = useState<{ jam: number; cakupan: 'semua' | 'batch'; batchId: string; alasan: string }>({ jam: 1, cakupan: 'semua', batchId: '', alasan: '' });
  const [savingBypassKb, setSavingBypassKb] = useState(false);
  /** Kampanye yang masih punya pesan menunggu di sesi ini, untuk pilihan cakupan bypass. */
  const batchMenunggu = useMemo(() => {
    const hitung = new Map<string, number>();
    for (const r of queue) {
      if (r.batchId && (r.status === 'queued' || r.status === 'pending')) hitung.set(r.batchId, (hitung.get(r.batchId) ?? 0) + 1);
    }
    return [...hitung.entries()].map(([id, n]) => ({ id, n }));
  }, [queue]);
  const bukaBypassKb = () => {
    setBypassKbForm({ jam: 1, cakupan: batchMenunggu.length ? 'batch' : 'semua', batchId: batchMenunggu[0]?.id ?? '', alasan: '' });
    setBypassKbOpen(true);
  };
  const simpanBypassKb = async (aktif: boolean) => {
    if (!selectedSessionId) return;
    setSavingBypassKb(true);
    try {
      const f = bypassKbForm;
      const res = await apiSetKontakBaruBypass(selectedSessionId, aktif
        ? { enabled: true, jam: f.jam, batchId: f.cakupan === 'batch' ? f.batchId || null : null, alasan: f.alasan.trim() || null }
        : { enabled: false });
      if (res?.antiBan) setAntiBanData(res.antiBan);
      showToast(aktif
        ? `Bypass kuota kontak baru aktif ${f.jam} jam${f.cakupan === 'batch' ? ' untuk kampanye terpilih' : ''}. Mati sendiri setelahnya.`
        : 'Bypass kuota kontak baru dimatikan.', aktif ? 'info' : 'success');
      setBypassKbOpen(false);
      fetchQueue();
    } catch (err: any) {
      showToast(`Gagal mengubah bypass: ${err.message}`, 'error');
    } finally {
      setSavingBypassKb(false);
    }
  };

  const [savingKontakDitandai, setSavingKontakDitandai] = useState(false);
  /** Parameter anti-ban yang dialog detailnya sedang terbuka. */
  const [paramDetail, setParamDetail] = useState<IdParamAntiBan | null>(null);
  const simpanKontakDitandai = async (mode: 'longgar' | 'batasUmum') => {
    const sebelum = antiBanData?.kontakBaru?.modeDitandai ?? 'longgar';
    if (!selectedSessionId || sebelum === mode) return;
    const pasang = (m: string) =>
      setAntiBanData((prev: any) => (prev?.kontakBaru ? { ...prev, kontakBaru: { ...prev.kontakBaru, modeDitandai: m } } : prev));
    // Langsung tampil terpilih; dikembalikan bila penyimpanan gagal.
    pasang(mode);
    setSavingKontakDitandai(true);
    try {
      await apiPatchAntiBanSettings(selectedSessionId, { kontakDitandai: mode });
      showToast(mode === 'longgar' ? 'Batch bertanda kini dilonggarkan 3× kuota kontak baru.' : 'Batch bertanda kini ikut batas umum sesi.');
      fetchQueue();
    } catch (err: any) {
      pasang(sebelum);
      showToast(`Gagal menyimpan: ${err.message}`, 'error');
    } finally {
      setSavingKontakDitandai(false);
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
  const bypassKb = kb?.bypass?.aktif ? kb.bypass : null;
  const jamSelesaiBypassKb = bypassKb ? new Date(bypassKb.sampai).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : '';
  const cakupanBypassKb = bypassKb ? (bypassKb.batchId ? `kampanye ${bypassKb.batchId}` : 'semua pesan') : '';
  const rrNonaktif = ab?.currentConfig?.replyRatio?.enabled === false;
  const cooldownCount: number = ab?.replyRatio?.contactsOnCooldown ?? 0;
  const timelockAktif = Boolean(ab?.timelock?.isActive);
  const pemulihanAktif = ab?.recovery?.currentPhase === 'recovering';
  const warmupLulus = ab?.warmup?.phase === 'graduated';
  const nomorBaru = ab?.numberProfile === 'fresh';
  const sanksi = (kb?.sanksi7Hari?.['463'] || 0) + (kb?.sanksi7Hari?.['475'] || 0);

  const rlCfg = ab?.currentConfig?.rateLimiter;
  const jedaLabel = `${Math.round((rlCfg?.minDelayMs || 10000) / 1000)}–${Math.round((rlCfg?.maxDelayMs || 30000) / 1000)} dtk`;
  const batasKirimHabis = Boolean(ab?.rateLimiter && rlCfg && (ab.rateLimiter.lastHour >= rlCfg.maxPerHour || ab.rateLimiter.lastDay >= rlCfg.maxPerDay));
  const warmupHabis = Boolean(ab?.warmup && !warmupLulus && ab.warmup.todayLimit > 0 && ab.warmup.todaySent >= ab.warmup.todayLimit);
  const reconnectPersen = Math.round((ab?.reconnectMultiplier ?? 1) * 100);

  const barisParam: BarisParamAntiBan[] = ab ? [
    {
      id: 'jamKirim',
      nama: 'Jam kirim',
      ikon: <Moon size={14} />,
      status: !jendela
        ? { label: 'Tanpa batas', nada: 'info' }
        : bypassJamKirim
          ? { label: 'Diabaikan', nada: 'wait' }
          : jamKirimTutup
            ? { label: 'Tutup', nada: 'info' }
            : { label: 'Buka', nada: 'ok' },
      nilai: jendela
        ? <>{jam2(jendela.mulai)}–{jam2(jendela.selesai)} {zona} <span className="text-ink-faint font-normal">· {jendelaKhusus ? 'khusus sesi' : 'preset'}</span></>
        : 'Tanpa batas',
      ringkas: bypassJamKirim
        ? 'Blast tetap dikirim di luar jam. Matikan lagi setelah selesai.'
        : jamKirimTutup
          ? `Blast ditahan, lanjut otomatis ${formatDuration(ab.jamKirim.msSampaiBuka)} lagi.`
          : 'Di luar jam ini blast ditahan; chatbot & inbox tetap jalan.',
      bisaAtur: true,
    },
    {
      id: 'kontakBaru',
      nama: 'Kuota kontak baru',
      ikon: <UserPlus size={14} />,
      status: !kb
        ? { label: '-', nada: 'info' }
        : kb.enabled === false
          ? { label: 'Nonaktif', nada: 'info' }
          : kb.blokirStopSampai
            ? { label: 'Dihentikan', nada: 'warn' }
            : bypassKb
              ? { label: 'Bypass', nada: 'wait' }
              : kontakBaruHabis
              ? { label: 'Habis', nada: 'wait' }
              : { label: 'Tersedia', nada: 'ok' },
      nilai: kb ? `${kb.terpakaiHari}/${kb.anggaranHari} hari · ${kb.terpakaiJam}/${kb.anggaranJam} jam` : '-',
      ringkas: bypassKb
        ? `Bypass darurat sampai ${jamSelesaiBypassKb} (${cakupanBypassKb}). Mati sendiri.`
        : `Dikenal: ${kb?.kontakDikenal ?? 0} pernah chat, ${kb?.kontakBerToken ?? '-'} ber-token. Berriwayat kirim: ${kb?.kontakRiwayat ?? '-'} (×${kb?.kaliDitandai ?? 3}). Bertanda: ${(kb?.modeDitandai ?? 'longgar') === 'batasUmum' ? 'batas umum' : `×${kb?.kaliDitandai ?? 3}`}.`,
      bisaAtur: true,
    },
    {
      id: 'batasKirim',
      nama: 'Batas kirim',
      ikon: <Gauge size={14} />,
      status: batasKirimHabis ? { label: 'Habis', nada: 'wait' } : { label: 'Tersedia', nada: 'ok' },
      nilai: ab.rateLimiter ? `${ab.rateLimiter.lastHour}/${rlCfg?.maxPerHour ?? '-'} jam · ${ab.rateLimiter.lastDay}/${rlCfg?.maxPerDay ?? '-'} hari` : '-',
      ringkas: `Jeda acak ${jedaLabel} antar pesan blast.`,
      bisaAtur: isAdmin,
    },
    {
      id: 'warmup',
      nama: 'Pemanasan nomor',
      ikon: <TrendingUp size={14} />,
      status: warmupLulus
        ? { label: 'Selesai', nada: 'ok' }
        : warmupHabis
          ? { label: 'Kuota hari ini habis', nada: 'wait' }
          : { label: nomorBaru ? 'Nomor baru' : 'Berjalan', nada: 'wait' },
      nilai: ab.warmup
        ? warmupLulus ? 'Selesai' : `Hari ${ab.warmup.day}/${ab.warmup.totalDays} · ${ab.warmup.todaySent}/${ab.warmup.todayLimit} pesan`
        : '-',
      ringkas: warmupLulus ? 'Batas harian ikut preset.' : 'Kuota harian naik bertahap.',
      bisaAtur: false,
    },
    {
      id: 'rasioBalasan',
      nama: 'Rasio balasan',
      ikon: <MessageCircle size={14} />,
      status: rrNonaktif
        ? { label: 'Nonaktif', nada: 'info' }
        : cooldownCount > 0
          ? { label: `${cooldownCount} tertahan`, nada: 'wait' }
          : { label: 'Normal', nada: 'ok' },
      nilai: rrNonaktif
        ? 'Tidak dicek'
        : ab.replyRatio
          ? `${Math.round(ab.replyRatio.globalRatio * 100)}% (${ab.replyRatio.globalReceived}/${ab.replyRatio.globalSent})`
          : '0% (0/0)',
      ringkas: rrNonaktif ? 'Tidak dicek di preset ini.' : 'Kontak yang tidak membalas ditahan sementara.',
      bisaAtur: cooldownCount > 0,
    },
    {
      id: 'timelock',
      nama: 'Pembatasan WhatsApp (463)',
      ikon: <Lock size={14} />,
      status: timelockAktif ? { label: 'Aktif', nada: 'warn' } : { label: 'Normal', nada: 'ok' },
      nilai: timelockAktif ? 'Kontak baru dibekukan' : `${sanksi} sanksi (7 hari)`,
      ringkas: 'Saat 463/475, hanya kontak dikenal yang dikirimi.',
      bisaAtur: false,
    },
    {
      id: 'pemulihan',
      nama: 'Pemulihan pasca-blokir',
      ikon: <HeartPulse size={14} />,
      status: pemulihanAktif ? { label: 'Berjalan', nada: 'wait' } : { label: 'Normal', nada: 'ok' },
      nilai: pemulihanAktif ? `Pemulihan: ${ab.recovery?.banType || 'aktif'}` : 'Tidak ada',
      ringkas: 'Istirahat 24 jam, lalu mulai dari 10% kuota.',
      bisaAtur: false,
    },
    {
      id: 'reconnect',
      nama: 'Pelambatan setelah reconnect',
      ikon: <Wifi size={14} />,
      status: reconnectPersen < 100 ? { label: 'Melambat', nada: 'wait' } : { label: 'Normal', nada: 'ok' },
      nilai: `${reconnectPersen}% kecepatan`,
      ringkas: 'Laju naik bertahap setelah koneksi pulih.',
      bisaAtur: false,
    },
    {
      id: 'ritme',
      nama: 'Ritme jam',
      ikon: <SunMoon size={14} />,
      status: { label: 'Otomatis', nada: 'info' },
      nilai: `×${Number(ab.circadianMultiplier ?? 1).toFixed(2)} jeda`,
      ringkas: 'Jeda sedikit lebih panjang di luar jam sibuk.',
      bisaAtur: false,
    },
  ] : [];
  const detailAktif = barisParam.find((b) => b.id === paramDetail) || null;

  /** Isi dialog detail: penjelasan lengkap + pengaturan parameter itu. */
  const isiDetailParam = (id: IdParamAntiBan): React.ReactNode => {
    const paragraf = 'text-[12px] text-ink-muted leading-relaxed';
    const daftar = 'divide-y divide-line/70 text-[12px] border-y border-line/70';
    const tombolSekunder = 'inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md text-xs font-semibold border border-line-strong text-ink-soft bg-surface hover:bg-surface-alt transition cursor-pointer disabled:opacity-50';
    switch (id) {
      case 'jamKirim':
        return (
          <div className="space-y-3">
            <p className={paragraf}>
              {bypassJamKirim
                ? 'Pesan massal tetap dikirim di luar jam kirim. Batas kirim, kuota kontak baru, dan pemanasan tetap berlaku. Pesan larut malam lebih sering dilaporkan sebagai spam, jadi matikan lagi setelah selesai.'
                : 'Di luar jam ini pesan massal (batch) ditahan dan lanjut otomatis saat jam kirim dibuka. Balasan chatbot & inbox tidak ikut ditahan.'}
            </p>
            <dl className={daftar}>
              <BarisInfo label="Jendela berlaku" nilai={jendela ? `${jam2(jendela.mulai)}–${jam2(jendela.selesai)} ${zona}` : 'Tanpa batas'} />
              <BarisInfo label="Sumber" nilai={jendelaKhusus ? 'Khusus sesi ini' : 'Preset'} />
              {ab?.jamKirim?.jendelaPreset && (
                <BarisInfo label="Bawaan preset" nilai={`${jam2(ab.jamKirim.jendelaPreset.mulai)}–${jam2(ab.jamKirim.jendelaPreset.selesai)}`} />
              )}
              {jendela && (
                <BarisInfo
                  label="Saat ini"
                  nilai={bypassJamKirim ? 'Diabaikan' : jamKirimTutup ? `Tutup · buka ${formatDuration(ab.jamKirim.msSampaiBuka)} lagi` : 'Buka'}
                  waspada={bypassJamKirim}
                />
              )}
              {jendela && (
                <BarisInfo
                  label="Pesan satuan (OTP, notifikasi)"
                  nilai={pesanSatuanIkut ? 'Ikut ditahan' : `Tetap jalan, maks. ${batasSatuan}/jam${jamKirimTutup ? ` (terpakai ${satuanTerpakai})` : ''}`}
                />
              )}
            </dl>
            {jendela && (
              <label className={`flex items-center justify-between gap-3 rounded-md border p-3 cursor-pointer ${bypassJamKirim ? 'bg-honey-wash/40 border-honey-line/70' : 'bg-surface-sunken border-line'}`}>
                <span className="min-w-0">
                  <span className="block text-xs font-semibold text-ink">Abaikan jam kirim</span>
                  <span className="block text-[11px] text-ink-muted leading-snug">Untuk keadaan mendesak. Minta konfirmasi sebelum dinyalakan.</span>
                </span>
                <Toggle
                  label="Abaikan jam kirim"
                  checked={bypassJamKirim}
                  disabled={savingBypass || !selectedSessionId}
                  onChange={(v) => (v ? setConfirmBypass(true) : simpanBypass(false))}
                />
              </label>
            )}
            <button type="button" onClick={bukaPengaturanJam} disabled={!selectedSessionId} className={`${tombolSekunder} w-full sm:w-auto`}>
              <Settings2 size={13} />
              Ubah jam & aturan pesan satuan
            </button>
          </div>
        );
      case 'kontakBaru':
        if (!kb) return null;
        return (
          <div className="space-y-3">
            {bypassKb ? (
              <div className="rounded-md border border-honey-line/70 bg-honey-wash/40 p-3 space-y-2">
                <p className="flex items-start gap-1.5 text-xs font-semibold text-honey-deep">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                  Bypass darurat aktif · sisa {formatDuration(Math.max(0, bypassKb.sisaMs ?? 0))}
                </p>
                <dl className="text-[11px] text-ink-muted space-y-0.5">
                  <div>Berlaku untuk: <span className="text-ink-soft">{bypassKb.batchId ? <>kampanye <code className="font-mono">{bypassKb.batchId}</code></> : 'semua pesan antrean sesi ini'}</span></div>
                  <div>Sampai: <span className="text-ink-soft">{new Date(bypassKb.sampai).toLocaleString('id-ID')}</span></div>
                  {bypassKb.alasan && <div>Alasan: <span className="text-ink-soft">{bypassKb.alasan}</span></div>}
                  {bypassKb.olehNama && <div>Oleh: <span className="text-ink-soft">{bypassKb.olehNama}</span></div>}
                </dl>
                <button type="button" onClick={() => simpanBypassKb(false)} disabled={savingBypassKb} className={`${tombolSekunder} w-full sm:w-auto`}>
                  {savingBypassKb ? <Loader2 size={13} className="animate-spin" /> : <XCircle size={13} />}
                  Matikan sekarang
                </button>
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-md border border-line bg-surface-sunken p-3">
                <span className="min-w-0">
                  <span className="block text-xs font-semibold text-ink">Bypass darurat</span>
                  <span className="block text-[11px] text-ink-muted leading-snug">Kirim melewati kuota ini selama 1–24 jam, untuk semua pesan atau satu kampanye. Mati sendiri.</span>
                </span>
                <button type="button" onClick={bukaBypassKb} disabled={!selectedSessionId} className={`${tombolSekunder} shrink-0`}>
                  <Timer size={13} />
                  Bypass darurat…
                </button>
              </div>
            )}
            <p className={paragraf}>
              <strong className="text-ink-soft">Kontak baru</strong> = nomor yang belum dikenal sistem: belum pernah mengirim pesan ke nomor ini
              dan tidak punya token kontak tepercaya dari WhatsApp (mis. pernah chat di HP sebelum nomor ditautkan).
              WhatsApp paling ketat mengawasi pesan ke kontak baru, jadi jumlahnya dibatasi. Kuota mengecil kalau nomor
              masih muda, tingkat balasan rendah, atau banyak yang memblokir. Kontak yang membalas dalam 72 jam tidak dihitung lagi.
            </p>
            <dl className={daftar}>
              <BarisInfo label="Terpakai 24 jam" nilai={`${kb.terpakaiHari} / ${kb.anggaranHari}`} waspada={kontakBaruHabis} />
              <BarisInfo label="Terpakai 1 jam" nilai={`${kb.terpakaiJam} / ${kb.anggaranJam}`} waspada={kontakBaruHabis} />
              <BarisInfo label="Pengali umur nomor" nilai={`×${Number(kb.faktor?.umur ?? 1).toFixed(2)}`} />
              <BarisInfo label="Pengali reputasi" nilai={`×${Number(kb.faktor?.reputasi ?? 1).toFixed(2)}`} waspada={Number(kb.faktor?.reputasi ?? 1) < 1} />
              <BarisInfo label="Tingkat balasan (1-7 hari)" nilai={kb.faktor?.rasioBalasan == null ? '-' : `${Math.round(kb.faktor.rasioBalasan * 100)}% dari ${kb.faktor.sampel}`} />
              <BarisInfo label="Dikenal: pernah chat ke nomor ini" nilai={kb.kontakDikenal ?? 0} />
              <BarisInfo label="Dikenal: punya token WhatsApp" nilai={kb.kontakBerToken ?? '-'} />
              <BarisInfo label={`Pernah terkirim ≤${kb.hariRiwayat ?? 90} hari (kuota ×${kb.kaliDitandai ?? 3})`} nilai={kb.kontakRiwayat ?? '-'} />
              <BarisInfo label="Pemblokir baru (24 jam)" nilai={`+${kb.kenaikanBlokir24Jam ?? 0}`} waspada={(kb.kenaikanBlokir24Jam ?? 0) > 0} />
              <BarisInfo label="Error 463 / 475 (7 hari)" nilai={`${kb.sanksi7Hari?.['463'] || 0} / ${kb.sanksi7Hari?.['475'] || 0}`} waspada={sanksi > 0} />
            </dl>
            <p className="text-[11px] text-ink-faint leading-relaxed">
              Kedua daftar &ldquo;dikenal&rdquo; bisa tumpang tindih: kebanyakan kontak yang pernah chat juga punya token. Kontak yang ada
              di salah satunya tidak memakai kuota kontak baru. Penerima yang pernah kita kirimi (delivered/read) belum tentu mengenal kita,
              jadi tetap memakai kuota, tetapi batasnya ×{kb.kaliDitandai ?? 3} dan tidak dihitung dalam rasio balasan. Kelonggaran ×{kb.kaliDitandai ?? 3}
              dicabut 24 jam setelah error 463/475 atau selama rasio balasan rendah memotong kuota.
            </p>
            {(kb.faktor?.peringatan || kb.blokirStopSampai) && (
              <div className="flex items-start gap-1.5 text-[12px] text-honey-deep leading-relaxed">
                <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                <span>
                  {kb.blokirStopSampai
                    ? `Pesan ke kontak baru dihentikan sampai ${new Date(kb.blokirStopSampai).toLocaleString('id-ID')} karena lonjakan blokir.`
                    : kb.faktor.peringatan}
                </span>
              </div>
            )}
            <fieldset className="space-y-2" disabled={savingKontakDitandai}>
              <legend className="text-xs font-semibold text-ink mb-1.5">
                Batch bertanda &ldquo;penerima sudah mengenal nomor ini&rdquo;
              </legend>
              {[
                {
                  id: 'longgar',
                  label: `Dilonggarkan ${kb.kaliDitandai ?? 3}×`,
                  ket: `Penerima yang belum dikenal sistem boleh dikirimi ${kb.kaliDitandai ?? 3}× kuota kontak baru. Kalau tanda ternyata keliru, kerusakan tetap terbatas.`,
                },
                {
                  id: 'batasUmum',
                  label: 'Ikut batas umum sesi',
                  ket: 'Tidak memakai kuota kontak baru, hanya batas kirim per menit/jam/hari. Paling cepat; risiko pembatasan atau blokir ditanggung yang menandai.',
                },
              ].map((o) => {
                const dipilih = (kb.modeDitandai ?? 'longgar') === o.id;
                return (
                  <label
                    key={o.id}
                    className={`flex items-start gap-2.5 rounded-md border p-2.5 text-[12px] cursor-pointer has-[:disabled]:cursor-wait ${
                      dipilih ? 'border-pine-line bg-pine-wash/40' : 'border-line hover:border-line-strong'
                    }`}
                  >
                    <input
                      type="radio"
                      name="kontak-ditandai"
                      value={o.id}
                      checked={dipilih}
                      onChange={() => simpanKontakDitandai(o.id as 'longgar' | 'batasUmum')}
                      className="mt-0.5 accent-pine"
                    />
                    <span className="leading-relaxed text-ink-muted">
                      <strong className="block text-ink-soft">{o.label}</strong>
                      {o.ket}
                    </span>
                  </label>
                );
              })}
              {kb.kelonggaran && !kb.kelonggaran.aktif && (
                <div className="flex items-start gap-1.5 text-[12px] text-honey-deep leading-relaxed">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                  <span>
                    {kb.kelonggaran.alasan}
                    {kb.kelonggaran.dicabutSampai && ` (sampai ${new Date(kb.kelonggaran.dicabutSampai).toLocaleString('id-ID')})`}.
                    {' '}Sementara ini batch bertanda memakai kuota kontak baru biasa.
                  </span>
                </div>
              )}
            </fieldset>
          </div>
        );
      case 'batasKirim':
        return (
          <div className="space-y-3">
            <p className={paragraf}>
              Jeda acak antar pesan blast, termasuk indikator &ldquo;sedang mengetik&rdquo;. Kalau batas per jam atau per hari tercapai,
              antrean ditahan sampai kuotanya pulih lalu lanjut otomatis.
            </p>
            <dl className={daftar}>
              <BarisInfo label="Jeda antar pesan" nilai={jedaLabel} />
              <BarisInfo label="Maks. per menit" nilai={rlCfg?.maxPerMinute ?? '-'} />
              <BarisInfo label="Terpakai 1 jam" nilai={`${ab?.rateLimiter?.lastHour ?? 0} / ${rlCfg?.maxPerHour ?? '-'}`} waspada={batasKirimHabis} />
              <BarisInfo label="Terpakai 24 jam" nilai={`${ab?.rateLimiter?.lastDay ?? 0} / ${rlCfg?.maxPerDay ?? '-'}`} waspada={batasKirimHabis} />
            </dl>
            {isAdmin ? (
              <button type="button" onClick={() => handleSelectPreset('custom')} disabled={!selectedSessionId} className={`${tombolSekunder} w-full sm:w-auto`}>
                <Settings2 size={13} />
                Atur angka (preset Custom)
              </button>
            ) : (
              <p className="text-[11px] text-ink-faint">Angka mengikuti preset. Ganti preset di atas tabel untuk mengubahnya.</p>
            )}
          </div>
        );
      case 'warmup':
        return (
          <div className="space-y-3">
            <p className={paragraf}>
              {warmupLulus
                ? 'Pemanasan selesai; batas harian mengikuti preset. Kalau nomor tidak aktif 72 jam, pemanasan diulang dari pertengahan.'
                : `Kuota harian naik bertahap selama ${ab?.warmup?.totalDays || 14} hari. Hari 1–2 hanya boleh ke kontak yang pernah mengirim pesan. Nomor lama (profil mature) dianggap sudah lulus.`}
            </p>
            <dl className={daftar}>
              <BarisInfo label="Profil nomor" nilai={nomorBaru ? 'Baru (fresh)' : 'Lama (mature)'} />
              {ab?.warmup && !warmupLulus && <BarisInfo label="Hari ke" nilai={`${ab.warmup.day} / ${ab.warmup.totalDays}`} />}
              {ab?.warmup && !warmupLulus && <BarisInfo label="Pesan hari ini" nilai={`${ab.warmup.todaySent} / ${ab.warmup.todayLimit}`} waspada={warmupHabis} />}
            </dl>
            <p className="text-[11px] text-ink-faint">Profil nomor diubah di halaman Sesi (detail sesi).</p>
          </div>
        );
      case 'rasioBalasan':
        return (
          <div className="space-y-3">
            <p className={paragraf}>
              {rrNonaktif
                ? 'Preset ini dipakai untuk pengumuman satu arah, jadi kontak yang tidak membalas tidak ditahan. Pengaman kontak baru tetap berjalan.'
                : `Mencegah pola kirim satu arah. Kalau kontak tidak membalas setelah ${ab?.currentConfig?.replyRatio?.minMessagesBeforeEnforce || 5} pesan, pengiriman ke kontak itu ditahan sementara (cooldown).`}
            </p>
            {!rrNonaktif && (
              <dl className={daftar}>
                <BarisInfo label="Rasio keseluruhan" nilai={ab?.replyRatio ? `${Math.round(ab.replyRatio.globalRatio * 100)}%` : '0%'} />
                <BarisInfo label="Balasan / kirim" nilai={ab?.replyRatio ? `${ab.replyRatio.globalReceived} / ${ab.replyRatio.globalSent}` : '0 / 0'} />
                <BarisInfo label="Kontak tertahan" nilai={cooldownCount} waspada={cooldownCount > 0} />
              </dl>
            )}
            {cooldownCount > 0 && (
              <button
                type="button"
                onClick={handleResetCooldown}
                disabled={resettingCooldown || !selectedSessionId}
                className="inline-flex items-center justify-center gap-1.5 w-full sm:w-auto px-3 py-2 rounded-md text-xs font-semibold bg-clay-wash/80 hover:bg-clay-wash text-clay-deep border border-clay-line/80 transition cursor-pointer disabled:opacity-50"
              >
                {resettingCooldown ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                Buka {cooldownCount} kontak tertahan
              </button>
            )}
          </div>
        );
      case 'timelock':
        return (
          <div className="space-y-3">
            <p className={paragraf}>
              Kalau WhatsApp membalas error 463/475 (pembatasan sementara), pesan ke kontak baru dibekukan sampai WhatsApp mencabutnya.
              Kontak yang pernah mengirim pesan atau punya token kontak tepercaya tetap bisa dihubungi. Kelonggaran batch bertanda
              juga dicabut 24 jam.
            </p>
            <dl className={daftar}>
              <BarisInfo label="Status" nilai={timelockAktif ? 'Kontak baru dibekukan' : 'Normal'} waspada={timelockAktif} />
              <BarisInfo label="Error 463 / 475 (7 hari)" nilai={`${kb?.sanksi7Hari?.['463'] || 0} / ${kb?.sanksi7Hari?.['475'] || 0}`} waspada={sanksi > 0} />
            </dl>
          </div>
        );
      case 'pemulihan':
        return (
          <p className={paragraf}>
            Setelah nomor dibuka dari blokir: istirahat 24 jam, lalu mulai dari 10% kuota dan naik 15% per minggu.
            {pemulihanAktif && ` Saat ini berjalan (${ab?.recovery?.banType || 'aktif'}).`}
          </p>
        );
      case 'reconnect':
        return (
          <p className={paragraf}>
            Setelah koneksi putus lalu tersambung lagi, laju kirim mulai dari 10% dan naik bertahap ke 100% supaya tidak
            terlihat seperti lonjakan bot. Saat ini {reconnectPersen}% kecepatan.
          </p>
        );
      case 'ritme':
        return (
          <p className={paragraf}>
            Jeda antar pesan blast sedikit diperpanjang di luar jam sibuk (×0,9–1,1 siang, paling lama ×1,3 menjelang malam dan pagi).
            Indikator &ldquo;sedang mengetik&rdquo; sudah termasuk di dalam jeda, tidak ditambahkan lagi. Saat ini ×{Number(ab?.circadianMultiplier ?? 1).toFixed(2)}.
          </p>
        );
      default:
        return null;
    }
  };

  // ---------- Dialog preset Custom ----------
  const errCustom = validasiFormCustom(customForm);
  const jumlahErrorCustom = Object.keys(errCustom).length;
  const errTampil = (k: KolomAngkaCustom) => (customDicoba || customDisentuh.has(k) ? errCustom[k] : undefined);
  const ubahCustom = (k: KolomAngkaCustom, v: string) => {
    setCustomForm((f) => ({ ...f, [k]: v }));
    setCustomDisentuh((prev) => (prev.has(k) ? prev : new Set(prev).add(k)));
  };
  // Preset yang angkanya sama persis dengan isian sekarang (null = sudah diubah).
  const PRESET_ISI_CEPAT = ['strict', 'balanced', 'broadcast'] as const;
  const presetLengkap = (id: IdPresetDasar) => ab?.presetsLengkap?.[id] ?? ab?.presets?.[id];
  const presetCocokCustom = PRESET_ISI_CEPAT.find((id) => {
    const pr = presetLengkap(id);
    if (!pr) return false;
    const f = formDariConfig(pr.rateLimiter || {}, pr.kontakBaru || {}, pr.replyRatio || {}, customForm);
    return (Object.keys(f) as (keyof FormCustom)[]).every((k) => String(f[k]) === String(customForm[k]));
  }) ?? null;
  /**
   * Perkiraan kuota kontak baru efektif dengan angka di form: batas × umur ×
   * reputasi × blokir (rumus sama dengan KontakBaruGuard.anggaran). Reputasi
   * dihitung ulang dari rasio balasan saat ini dengan rasioMenahan/minRasio form.
   */
  const kuotaEfektifCustom = (() => {
    const kbS = ab?.kontakBaru;
    if (!kbS || errCustom.kontakBaruPerHari || errCustom.kontakBaruPerJam) return null;
    const num = (v: string) => Number(v.replace(',', '.'));
    const f = kbS.faktor || {};
    const umur = Number(f.umur ?? 1);
    const blokir = Number(f.blokir ?? 1);
    const rasio: number | null = f.rasioBalasan ?? null;
    const sampel = Number(f.sampel ?? 0);
    const minSampel = Number(kbS.config?.minSampelRasio ?? 20);
    const minR = errCustom.minRasioBalasanPercent ? 0.1 : num(customForm.minRasioBalasanPercent) / 100;
    const rendah = rasio !== null && sampel >= minSampel && rasio < minR;
    const reputasi = customForm.rasioMenahan && rendah ? (rasio! >= minR / 2 ? 0.5 : 0.25) : 1;
    const kali = umur * reputasi * blokir;
    const hari = Math.floor(num(customForm.kontakBaruPerHari) * kali);
    const jam = hari > 0 ? Math.max(1, Math.floor(num(customForm.kontakBaruPerJam) * kali)) : 0;
    const potongan: string[] = [];
    if (umur < 1) potongan.push(`umur nomor ×${umur.toFixed(2)}`);
    if (reputasi < 1) potongan.push(`reputasi ×${reputasi} (rasio balasan ${Math.round((rasio ?? 0) * 100)}% dari ${sampel} < ${Math.round(minR * 100)}%)`);
    if (blokir < 1) potongan.push('dihentikan karena lonjakan blokir');
    const hanyaPeringatan = !customForm.rasioMenahan && rendah;
    return { hari, jam, potongan, hanyaPeringatan, rasio, minR };
  })();
  const lajuCustom = (() => {
    const err = errCustom;
    if (err.minDelaySec || err.maxDelaySec || err.maxPerMinute || err.maxPerHour || err.maxPerDay) return null;
    const num = (v: string) => Number(v.replace(',', '.'));
    const rataJeda = (num(customForm.minDelaySec) + num(customForm.maxDelaySec)) / 2;
    const kandidat: [number, string][] = [
      [Math.floor(3600 / rataJeda), 'jeda'],
      [num(customForm.maxPerMinute) * 60, 'batas per menit'],
      [num(customForm.maxPerHour), 'batas per jam'],
    ];
    const [perJam, pembatas] = kandidat.reduce((a, b) => (b[0] < a[0] ? b : a));
    const jamHabis = perJam > 0 ? Math.round((num(customForm.maxPerDay) / perJam) * 10) / 10 : 0;
    return { rataJeda: Math.round(rataJeda * 10) / 10, perJam, pembatas, jamHabis: jamHabis.toLocaleString('id-ID') };
  })();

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
          <div className="bg-surface border border-line rounded-md p-4 sm:p-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-md bg-pine-wash text-pine border border-pine-line/60 flex items-center justify-center shrink-0">
                <Activity className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h2 className="text-base font-bold text-ink">Live Monitor</h2>
                <p className="text-xs text-ink-muted">
                  Antrean pengiriman dan proteksi anti-ban per sesi. Diperbarui otomatis tiap 3 detik.
                </p>
              </div>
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
                    className="w-full bg-surface-sunken border border-line rounded-md px-2.5 py-2 text-xs text-ink focus:outline-none focus:border-pine font-medium"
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
                  className="flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold whitespace-nowrap text-ink-soft bg-surface-sunken hover:bg-surface-alt rounded-md border border-line transition"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  Muat ulang
                </button>
                <button
                  onClick={() => setShowBulkModal(true)}
                  className="flex items-center justify-center gap-1.5 px-3.5 py-2 whitespace-nowrap bg-pine hover:bg-pine-soft text-white text-xs font-semibold rounded-md transition"
                >
                  <Send className="w-3.5 h-3.5" />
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
                    <strong className="text-ink-soft">
                      Preset {activePreset.charAt(0).toUpperCase() + activePreset.slice(1)}
                      {activePreset === 'custom' && ab?.basePreset && ` (dasar ${ab.basePreset.charAt(0).toUpperCase() + ab.basePreset.slice(1)}${ab.basePresetLama ? ', lama' : ''})`}:
                    </strong>{' '}
                    {ringkasanPresetAktif}
                    {activePreset === 'custom' && ab?.basePresetLama && (
                      <span className="text-honey-deep"> · Custom lama mengikuti Balanced untuk setelan yang tidak diisi; buka Custom lalu Simpan untuk memilih dasar.</span>
                    )}
                  </span>
                </p>
              )}
            </div>

            {/* Satu baris per parameter. Penjelasan lengkap & pengaturan ada di
                dialog detail supaya halaman tidak penuh teks. Di layar sempit tabel
                digeser kanan-kiri; kolom Parameter tetap menempel. */}
            {!ab ? (
              <p className="text-xs text-ink-faint py-6 text-center">{selectedSessionId ? 'Memuat status anti-ban...' : 'Pilih sesi untuk melihat proteksi anti-ban.'}</p>
            ) : (
              <div className="border border-line rounded-md overflow-x-auto">
                <table className="w-full min-w-[760px] text-xs">
                  <thead className="bg-surface-sunken text-[10px] uppercase tracking-wide text-ink-muted">
                    <tr className="border-b border-line">
                      <th scope="col" className="sticky left-0 z-10 bg-surface-sunken text-left font-semibold px-3 py-2.5 w-[140px] sm:w-[200px]">Parameter</th>
                      <th scope="col" className="text-left font-semibold px-3 py-2.5">Status</th>
                      <th scope="col" className="text-left font-semibold px-3 py-2.5">Nilai saat ini</th>
                      <th scope="col" className="text-left font-semibold px-3 py-2.5">Keterangan singkat</th>
                      <th scope="col" className="text-right font-semibold px-3 py-2.5 w-[88px]">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {barisParam.map((b) => {
                      const perhatian = b.status.nada === 'wait' || b.status.nada === 'warn';
                      // Warna solid (bukan /opacity): sel Parameter menempel saat tabel
                      // digeser, latar transparan membuat isi kolom lain tembus pandang.
                      const latar = perhatian ? 'bg-[color-mix(in_srgb,var(--color-honey-wash)_45%,var(--color-surface))]' : 'bg-surface';
                      return (
                        <tr
                          key={b.id}
                          onClick={() => setParamDetail(b.id)}
                          className={`${latar} hover:bg-surface-alt/60 cursor-pointer transition-colors`}
                        >
                          <th scope="row" className={`sticky left-0 z-10 ${latar} text-left font-semibold text-ink px-3 py-2.5 w-[140px] sm:w-[200px] shadow-[1px_0_0_var(--color-line)] sm:shadow-none`}>
                            <span className="flex items-center gap-2">
                              <span className="text-ink-muted shrink-0 hidden sm:inline">{b.ikon}</span>
                              <span className="leading-snug">{b.nama}</span>
                            </span>
                          </th>
                          <td className="px-3 py-2.5"><ChipNada nada={b.status.nada}>{b.status.label}</ChipNada></td>
                          <td className={`px-3 py-2.5 font-mono font-semibold whitespace-nowrap ${NADA_TEKS[b.status.nada === 'info' ? 'info' : perhatian ? 'wait' : 'ok']}`}>{b.nilai}</td>
                          <td className="px-3 py-2.5 text-[11px] text-ink-muted leading-snug min-w-[220px]">{b.ringkas}</td>
                          <td className="px-3 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); setParamDetail(b.id); }}
                              aria-label={`${b.bisaAtur ? 'Atur' : 'Lihat'} ${b.nama}`}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] font-semibold border transition cursor-pointer ${
                                b.bisaAtur
                                  ? 'border-pine-line text-pine bg-pine-wash/40 hover:bg-pine-wash'
                                  : 'border-line text-ink-soft bg-surface hover:bg-surface-alt'
                              }`}
                            >
                              {b.bisaAtur ? <Settings2 size={12} /> : <Eye size={12} />}
                              {b.bisaAtur ? 'Atur' : 'Lihat'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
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

            {/* Antrean tertahan karena sesi terputus. Sengaja terpisah dari banner
                jeda: antrean tidak dijeda dan lanjut sendiri saat tersambung. */}
            {queueStatus?.tertahanKoneksi && queueStatus.koneksi && (() => {
              const k = queueStatus.koneksi;
              const jam = new Date(k.sejak).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
              const menunggu = queueStatus.pendingCount + (queueStatus.priorityPendingCount ?? 0);
              const judul = k.status === 'logged_out'
                ? 'Sesi keluar dari WhatsApp (logout)'
                : k.butuhTindakan
                  ? 'Sesi terputus dan berhenti menyambung ulang'
                  : 'Sesi terputus, sedang menyambung ulang';
              const detail = k.status === 'logged_out'
                ? 'Pindai ulang QR, atau pindahkan antrean ke nomor lain. Pesan tidak dibuang; semuanya dikirim setelah sesi tersambung.'
                : k.butuhTindakan
                  ? 'Sambungkan ulang, pindai ulang QR, atau pindahkan antrean ke nomor lain. Pesan tidak dibuang.'
                  : 'Antrean lanjut sendiri sekitar 15 detik setelah tersambung. Pesan yang terputus saat jeda dikembalikan ke antrean, tidak dianggap gagal.';
              const po = queueStatus.pindahOtomatis;
              const jamPindah = po?.pada ? new Date(po.pada).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) : null;
              const bisaDipindah = queueStatus.bisaDipindah ?? queueStatus.pendingCount;
              const tombol = 'inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold border border-line-strong text-ink-soft bg-surface hover:bg-surface-alt transition cursor-pointer disabled:opacity-50';
              return (
                <div
                  role="status"
                  className={`px-3.5 sm:px-4 py-3 border-b flex items-start gap-2.5 ${
                    k.butuhTindakan ? 'bg-clay-wash/40 border-clay-line/50' : 'bg-sea-wash/40 border-sea-line/50'
                  }`}
                >
                  <WifiOff size={14} className={`shrink-0 mt-0.5 ${k.butuhTindakan ? 'text-clay-deep' : 'text-sea'}`} />
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className={`text-xs font-semibold ${k.butuhTindakan ? 'text-clay-deep' : 'text-sea'}`}>
                      {judul}
                      <span className="font-normal text-ink-muted"> — {menunggu} pesan menunggu, sejak {jam}</span>
                    </p>
                    <p className="text-[11px] text-ink-muted leading-relaxed">{detail}</p>
                    <p className="text-[11px] text-ink-muted flex items-start gap-1">
                      <Info size={11} className="shrink-0 mt-0.5" />
                      {k.butuhTindakan
                        ? 'Pemilik sesi sudah diberi tahu lewat email dan webhook queue.stalled.'
                        : `Bila belum tersambung setelah ${MENIT_NOTIFIKASI_PUTUS} menit, pemilik sesi diberi tahu lewat email dan webhook queue.stalled.`}
                    </p>
                    <p className="text-[11px] text-ink-muted flex items-start gap-1">
                      <ArrowRightLeft size={11} className="shrink-0 mt-0.5" />
                      {po?.aktif
                        ? (!k.butuhTindakan && jamPindah
                          ? `Pindah otomatis aktif: pesan Auto-Rotate dipindah ke nomor lain yang sehat sekitar pukul ${jamPindah} bila sesi belum tersambung.`
                          : 'Pindah otomatis aktif: pesan Auto-Rotate dipindah ke nomor lain yang sehat dalam 1 menit (bila ada).')
                        : 'Pindah otomatis mati; antrean menunggu nomor ini. Nyalakan di tab Auto-Rotate, atau pindahkan manual.'}
                    </p>
                    <div className="mt-1 flex flex-wrap gap-2">
                      {k.status !== 'logged_out' && (
                        <button type="button" onClick={() => void sambungkanUlang()} disabled={menyambungUlang} className={tombol}>
                          {menyambungUlang ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                          Sambungkan ulang
                        </button>
                      )}
                      {onScanUlang && (
                        <button type="button" onClick={() => onScanUlang(selectedSessionId)} className={tombol}>
                          <QrCode size={13} />
                          Scan ulang QR
                        </button>
                      )}
                      {bisaDipindah > 0 && (
                        <button type="button" onClick={() => setPindahTujuan('auto')} className={tombol}>
                          <ArrowRightLeft size={13} />
                          Pindahkan sekarang
                        </button>
                      )}
                      {!queueStatus.isPaused && (
                        <button type="button" onClick={() => void handleToggleQueuePause()} disabled={pausingQueue} className={tombol}>
                          {pausingQueue ? <Loader2 size={13} className="animate-spin" /> : <Pause size={13} />}
                          Jeda antrean
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setConfirmStopAll(true)}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold border border-clay-line text-clay-deep bg-surface hover:bg-clay-wash/40 transition cursor-pointer"
                      >
                        <Square size={13} />
                        Stop semua
                      </button>
                    </div>
                  </div>
                </div>
              );
            })()}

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
                  {/kuota kontak (baru|bertanda|berriwayat)/i.test(queueStatus.pauseReason ?? '') && !bypassKb && (
                    <button type="button" onClick={bukaBypassKb} className="mt-1 inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold border border-line-strong text-ink-soft bg-surface hover:bg-surface-alt transition cursor-pointer">
                      <Timer size={13} />
                      Bypass darurat kuota kontak baru…
                    </button>
                  )}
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

      {/* Tindakan darurat: pindahkan antrean blast sesi yang putus ke nomor lain sekarang. */}
      <Modal
        open={pindahTujuan !== null}
        onClose={() => setPindahTujuan(null)}
        title="Pindahkan antrean ke nomor lain"
        description={<>Dari sesi <strong>{selectedSession?.name || selectedSessionId}</strong></>}
        icon={<div className="p-2.5 rounded-md bg-sea-wash/80 text-sea border border-sea-line/60"><ArrowRightLeft className="w-5 h-5" /></div>}
        size="md"
        busy={memindah}
        footer={
          <>
            <button type="button" onClick={() => setPindahTujuan(null)} disabled={memindah} className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold transition disabled:opacity-50">
              Batal
            </button>
            <button
              type="button"
              onClick={() => void pindahkanSekarang()}
              disabled={memindah || !pindahTujuan}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold bg-pine text-white hover:opacity-90 transition disabled:opacity-50"
            >
              {memindah && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Pindahkan {queueStatus?.bisaDipindah ?? queueStatus?.pendingCount ?? 0} pesan
            </button>
          </>
        }
      >
        <div className="space-y-4 text-xs">
          <p className="text-ink-muted leading-relaxed">
            Pesan blast yang menunggu di sesi ini dipindah sekarang, tanpa menunggu sesi tersambung. Penerima akan menerima pesan dari nomor tujuan.
          </p>
          <ul className="text-[11px] text-ink-muted leading-relaxed list-disc pl-4 space-y-0.5">
            <li>Balasan chatbot dan operator ({queueStatus?.priorityPendingCount ?? 0} pesan) <strong className="text-ink-soft">tidak</strong> ikut: percakapan tetap dari nomor ini.</li>
            <li>Guard anti-ban nomor tujuan tetap berlaku (kuota kontak baru, jam kirim, jeda). Pesan bisa tertahan di sana.</li>
            <li>Pesan yang sedang diproses ikut dipindah setelah dikembalikan ke antrean.</li>
          </ul>
          <fieldset className="space-y-1.5">
            <legend className="text-xs font-semibold text-ink mb-1">Nomor tujuan</legend>
            {[{ id: 'auto', name: 'Auto-Rotate', ket: 'Disebar ke nomor sehat di pool, mengikuti sticky session dan strategi rotasi.', ok: true },
              ...sessions
                .filter((x) => x.id !== selectedSessionId)
                .map((x) => ({
                  id: x.id,
                  name: x.name,
                  ket: x.status === 'connected' ? `+${x.phone}` : `+${x.phone}, sedang tidak tersambung`,
                  ok: x.status === 'connected',
                })),
            ].map((o) => (
              <label
                key={o.id}
                className={`flex items-start gap-2.5 rounded-md border px-3 py-2 ${o.ok ? 'cursor-pointer hover:border-line-strong' : 'opacity-50 cursor-not-allowed'} ${pindahTujuan === o.id ? 'border-pine bg-pine-wash/30' : 'border-line'}`}
              >
                <input
                  type="radio"
                  name="pindah-tujuan"
                  value={o.id}
                  checked={pindahTujuan === o.id}
                  disabled={!o.ok || memindah}
                  onChange={() => setPindahTujuan(o.id)}
                  className="mt-0.5 text-pine focus:ring-pine"
                />
                <span className="min-w-0">
                  <span className="block font-semibold text-ink">{o.name}</span>
                  <span className="block text-[11px] text-ink-muted">{o.ket}</span>
                </span>
              </label>
            ))}
          </fieldset>
        </div>
      </Modal>

      {/* Bypass darurat kuota kontak baru */}
      <Modal
        open={bypassKbOpen}
        onClose={() => setBypassKbOpen(false)}
        title="Bypass darurat kuota kontak baru"
        description={<>Sesi <strong>{selectedSession?.name || selectedSessionId}</strong></>}
        icon={<div className="p-2.5 rounded-md bg-honey-wash/80 text-honey border border-honey-line/60"><AlertTriangle className="w-5 h-5" /></div>}
        size="md"
        busy={savingBypassKb}
        footer={
          <>
            <button type="button" onClick={() => setBypassKbOpen(false)} disabled={savingBypassKb} className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold transition disabled:opacity-50">
              Batal
            </button>
            <button
              type="button"
              onClick={() => simpanBypassKb(true)}
              disabled={savingBypassKb || (bypassKbForm.cakupan === 'batch' && !bypassKbForm.batchId)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md text-xs font-semibold bg-honey text-white hover:opacity-90 transition disabled:opacity-50"
            >
              {savingBypassKb && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              Nyalakan {bypassKbForm.jam} jam
            </button>
          </>
        }
      >
        <div className="space-y-4 text-xs">
          <p className="text-ink-muted leading-relaxed">
            Pesan ke kontak baru tetap dikirim walau kuota per jam/harian habis atau dipotong karena tingkat balasan rendah.
            Antrean yang tertahan kuota ini langsung dilanjutkan.
          </p>
          <ul className="text-[11px] text-ink-muted leading-relaxed list-disc pl-4 space-y-0.5">
            <li><strong className="text-ink-soft">Tetap berhenti</strong> saat lonjakan blokir, di 2 hari pertama pemanasan, dan saat WhatsApp membatasi kontak baru (error 463/475): di kondisi itu mengirim lebih banyak berujung blokir.</li>
            <li>Jam kirim, batas kirim per menit/jam/hari, dan pemanasan tetap berlaku.</li>
            <li>Kontak yang dikirimi tetap tercatat, sehingga sisa kuota setelah bypass berakhir ikut berkurang.</li>
          </ul>

          <fieldset className="space-y-1.5">
            <legend className="text-xs font-semibold text-ink mb-1">Lama</legend>
            <div className="grid grid-cols-3 gap-2">
              {[1, 4, 24].map((j) => (
                <label key={j} className={`flex items-center justify-center gap-1.5 rounded-md border px-2 py-2 cursor-pointer ${bypassKbForm.jam === j ? 'border-honey-line bg-honey-wash/40 text-ink' : 'border-line text-ink-soft hover:border-line-strong'}`}>
                  <input type="radio" name="bypass-kb-jam" className="accent-honey" checked={bypassKbForm.jam === j} onChange={() => setBypassKbForm((f) => ({ ...f, jam: j }))} />
                  {j} jam
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="text-xs font-semibold text-ink mb-1">Berlaku untuk</legend>
            <label className={`flex items-start gap-2.5 rounded-md border p-2.5 cursor-pointer ${bypassKbForm.cakupan === 'batch' ? 'border-honey-line bg-honey-wash/40' : 'border-line hover:border-line-strong'} has-[:disabled]:opacity-60 has-[:disabled]:cursor-not-allowed`}>
              <input type="radio" name="bypass-kb-cakupan" className="mt-0.5 accent-honey" disabled={batchMenunggu.length === 0}
                checked={bypassKbForm.cakupan === 'batch'} onChange={() => setBypassKbForm((f) => ({ ...f, cakupan: 'batch', batchId: f.batchId || batchMenunggu[0]?.id || '' }))} />
              <span className="min-w-0 flex-1 space-y-1.5">
                <span className="block font-semibold text-ink-soft">Satu kampanye (disarankan)</span>
                <span className="block text-[11px] text-ink-muted">Kampanye ini didahulukan sampai habis; kampanye lain tetap ikut kuota.</span>
                {batchMenunggu.length === 0 ? (
                  <span className="block text-[11px] text-ink-faint">Tidak ada kampanye yang sedang menunggu di sesi ini.</span>
                ) : (
                  <select
                    aria-label="Kampanye"
                    value={bypassKbForm.batchId}
                    onChange={(e) => setBypassKbForm((f) => ({ ...f, cakupan: 'batch', batchId: e.target.value }))}
                    className="w-full h-9 rounded-md border border-line bg-surface px-2 font-mono text-[11px]"
                  >
                    {batchMenunggu.map((b) => <option key={b.id} value={b.id}>{b.id} · {b.n} menunggu</option>)}
                  </select>
                )}
              </span>
            </label>
            <label className={`flex items-start gap-2.5 rounded-md border p-2.5 cursor-pointer ${bypassKbForm.cakupan === 'semua' ? 'border-honey-line bg-honey-wash/40' : 'border-line hover:border-line-strong'}`}>
              <input type="radio" name="bypass-kb-cakupan" className="mt-0.5 accent-honey" checked={bypassKbForm.cakupan === 'semua'} onChange={() => setBypassKbForm((f) => ({ ...f, cakupan: 'semua' }))} />
              <span className="min-w-0">
                <span className="block font-semibold text-ink-soft">Semua pesan sesi ini</span>
                <span className="block text-[11px] text-ink-muted">Termasuk kampanye yang masuk selama bypass aktif.</span>
              </span>
            </label>
          </fieldset>

          <label className="block space-y-1">
            <span className="text-xs font-semibold text-ink">Alasan <span className="font-normal text-ink-faint">(opsional, tercatat di log)</span></span>
            <input
              value={bypassKbForm.alasan}
              onChange={(e) => setBypassKbForm((f) => ({ ...f, alasan: e.target.value }))}
              maxLength={200}
              placeholder="mis. Pengumuman perubahan jadwal ujian"
              className="w-full h-9 rounded-md border border-line bg-surface px-3"
            />
          </label>
        </div>
      </Modal>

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

      {/* Detail parameter anti-ban. Disembunyikan sementara saat dialog lain
          (konfirmasi bypass, jam kirim, Custom) dibuka dari dalamnya, lalu
          muncul lagi setelah dialog itu ditutup. */}
      <Modal
        open={Boolean(detailAktif) && !confirmBypass && !showJamModal && !showConfigModal && !bypassKbOpen}
        onClose={() => setParamDetail(null)}
        title={detailAktif?.nama ?? ''}
        icon={detailAktif?.ikon}
        size="md"
        description={detailAktif && (
          <span className="flex flex-wrap items-center gap-2">
            <ChipNada nada={detailAktif.status.nada}>{detailAktif.status.label}</ChipNada>
            <span className="font-mono text-ink-soft">{detailAktif.nilai}</span>
            <span className="text-ink-faint">· {selectedSession?.name || selectedSessionId}</span>
          </span>
        )}
        footer={
          <button
            type="button"
            onClick={() => setParamDetail(null)}
            className="px-3.5 py-2 text-xs font-semibold text-ink-soft bg-surface-sunken hover:bg-surface-alt rounded-md border border-line transition"
          >
            Tutup
          </button>
        }
      >
        {detailAktif && isiDetailParam(detailAktif.id)}
      </Modal>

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
                <strong>Penerima sudah mengenal nomor ini</strong> — mis. mahasiswa, pegawai, atau pelanggan yang menunggu pesan ini.
                Penerima yang belum dikenal sistem lalu memakai aturan &ldquo;batch bertanda&rdquo; sesi (dilonggarkan 3× atau ikut batas umum).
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

      {/* Dialog preset Custom (admin). Memakai Modal bersama: header & tombol
          Simpan tetap terlihat, isi digulir di dalam dialog (nyaman di HP). */}
      <Modal
        open={showConfigModal}
        onClose={() => setShowConfigModal(false)}
        busy={savingAntiBan}
        size="xl"
        title="Preset Custom"
        icon={<Settings2 size={18} className="text-honey mt-0.5" />}
        description={<>Sesi <strong className="text-ink-soft">{selectedSession?.name || selectedSessionId}</strong> · berlaku untuk pesan massal (blast) setelah disimpan.</>}
        footer={
          <>
            {customDicoba && jumlahErrorCustom > 0 && (
              <span className="mr-auto text-[11px] text-clay font-medium">{jumlahErrorCustom} isian perlu diperbaiki</span>
            )}
            <button
              type="button"
              onClick={() => setShowConfigModal(false)}
              disabled={savingAntiBan}
              className="px-3.5 py-2 text-xs font-semibold text-ink-soft bg-surface-sunken hover:bg-surface-alt rounded-md border border-line transition disabled:opacity-50"
            >
              Batal
            </button>
            <button
              type="submit"
              form="form-custom"
              disabled={savingAntiBan}
              className="px-3.5 py-2 text-xs font-semibold text-white bg-pine hover:bg-pine-soft rounded-md transition flex items-center gap-1.5 disabled:opacity-60"
            >
              {savingAntiBan && <Loader2 size={13} className="animate-spin" />}
              Simpan
            </button>
          </>
        }
      >
        <form id="form-custom" onSubmit={handleSaveCustomConfig} noValidate className="space-y-4 text-xs">
          {/* Isi cepat dari preset bawaan, lalu sesuaikan. */}
          {ab?.preset === 'custom' && ab?.basePresetLama && (
            <div className="flex items-start gap-2 rounded-md border border-honey-line/70 bg-honey-wash/50 px-3 py-2.5 text-[11px] text-honey-deep leading-relaxed">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>
                Custom ini dibuat sebelum ada <strong>preset dasar</strong>, jadi setelan yang tidak tampil di sini mengikuti
                Balanced (mis. rasio balasan memotong kuota). Pilih preset dasar yang sesuai lalu Simpan.
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Preset dasar">
              <span className="text-[11px] text-ink-muted">Preset dasar:</span>
              {PRESET_ISI_CEPAT.map((id) => {
                const pr = presetLengkap(id);
                if (!pr) return null;
                const terpilih = customBase === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={terpilih}
                    onClick={() => {
                      setCustomForm((f) => formDariConfig(pr.rateLimiter || {}, pr.kontakBaru || {}, pr.replyRatio || {}, f));
                      setCustomDisentuh(new Set());
                      setCustomBase(id);
                    }}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-semibold transition ${
                      terpilih
                        ? 'bg-pine-wash border-pine-line text-pine'
                        : 'bg-surface-sunken border-line text-ink-soft hover:bg-surface-alt hover:border-line-strong'
                    }`}
                  >
                    {terpilih && <CheckCheck size={12} aria-hidden="true" />}
                    {id.charAt(0).toUpperCase() + id.slice(1)}
                  </button>
                );
              })}
            </div>
            <p className="text-[10.5px] text-ink-faint leading-snug">
              {(() => {
                const nama = customBase.charAt(0).toUpperCase() + customBase.slice(1);
                return presetCocokCustom === customBase
                  ? `Angka sama dengan preset ${nama}. Klik preset untuk mengisi ulang semua kolom; setelan yang tidak tampil di sini mengikuti preset dasar.`
                  : `Angka sudah disesuaikan dari preset dasar ${nama}. Setelan yang tidak tampil di sini (warm-up, jeda kontak baru, ambang blokir) tetap mengikuti ${nama}.`;
              })()}
            </p>
          </div>

          <fieldset className="rounded-md border border-line p-3 sm:p-4 space-y-3">
            <legend className="px-1 text-xs font-bold text-ink">Jeda antar pesan</legend>
            <p className="text-[11px] text-ink-muted leading-relaxed -mt-1">
              Jeda acak sebelum tiap pesan blast, sudah termasuk indikator &ldquo;sedang mengetik&rdquo;.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <KolomAngka id="c-min-delay" label="Jeda minimum" satuan="detik" desimal value={customForm.minDelaySec}
                onChange={(v) => ubahCustom('minDelaySec', v)} error={errTampil('minDelaySec')} hint="0,5–60" />
              <KolomAngka id="c-max-delay" label="Jeda maksimum" satuan="detik" desimal value={customForm.maxDelaySec}
                onChange={(v) => ubahCustom('maxDelaySec', v)} error={errTampil('maxDelaySec')} hint="1–120" />
            </div>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-[11px] text-ink-muted leading-snug">
                Jeda distraksi: sesekali berhenti 5–20 menit seperti orang yang teralihkan (memperlambat blast).
              </span>
              <Toggle label="Jeda distraksi" checked={customForm.distraction} onChange={(v) => setCustomForm((f) => ({ ...f, distraction: v }))} />
            </label>
            {lajuCustom && (
              <p className="flex items-start gap-1.5 rounded-md bg-sea-wash/40 border border-sea-line/50 px-2.5 py-2 text-[11px] text-ink-soft leading-relaxed">
                <Info size={13} className="mt-0.5 shrink-0 text-sea" />
                <span>
                  Rata-rata jeda ±{lajuCustom.rataJeda} dtk. Laju efektif ±<strong>{lajuCustom.perJam.toLocaleString('id-ID')} pesan/jam</strong>{' '}
                  (dibatasi {lajuCustom.pembatas}); kuota harian habis ±{lajuCustom.jamHabis} jam.
                </span>
              </p>
            )}
          </fieldset>

          <fieldset className="rounded-md border border-line p-3 sm:p-4 space-y-3">
            <legend className="px-1 text-xs font-bold text-ink">Batas kirim</legend>
            <div className="grid grid-cols-1 min-[440px]:grid-cols-3 gap-3">
              <KolomAngka id="c-per-menit" label="Per menit" satuan="pesan" value={customForm.maxPerMinute}
                onChange={(v) => ubahCustom('maxPerMinute', v)} error={errTampil('maxPerMinute')} />
              <KolomAngka id="c-per-jam" label="Per jam" satuan="pesan" value={customForm.maxPerHour}
                onChange={(v) => ubahCustom('maxPerHour', v)} error={errTampil('maxPerHour')} hint="60 menit terakhir" />
              <KolomAngka id="c-per-hari" label="Per hari" satuan="pesan" value={customForm.maxPerDay}
                onChange={(v) => ubahCustom('maxPerDay', v)} error={errTampil('maxPerDay')} hint="24 jam terakhir" />
            </div>
            <div className="grid grid-cols-1 min-[440px]:grid-cols-3 gap-3">
              <KolomAngka id="c-identik" label="Pesan identik ke 1 penerima" satuan="/jam" value={customForm.maxIdenticalMessages}
                onChange={(v) => ubahCustom('maxIdenticalMessages', v)} error={errTampil('maxIdenticalMessages')} hint="Isi sama ke nomor yang sama" />
            </div>
          </fieldset>

          <fieldset className="rounded-md border border-line p-3 sm:p-4 space-y-3">
            <legend className="px-1 text-xs font-bold text-ink">Kontak baru</legend>
            <p className="text-[11px] text-ink-muted leading-relaxed -mt-1">
              Penerima yang belum pernah chat dan tidak punya token WhatsApp. Ini batas maksimum; sistem memperkecilnya untuk nomor
              muda, reputasi rendah, atau lonjakan blokir. Penerima yang pernah kita kirimi (delivered/read ≤{ab?.kontakBaru?.hariRiwayat ?? 90} hari)
              dan batch bertanda mendapat ×{ab?.kontakBaru?.kaliDitandai ?? 3}.
            </p>
            <div className="grid grid-cols-2 gap-3">
              <KolomAngka id="c-kb-hari" label="Per 24 jam" satuan="kontak" value={customForm.kontakBaruPerHari}
                onChange={(v) => ubahCustom('kontakBaruPerHari', v)} error={errTampil('kontakBaruPerHari')} hint="0 = tidak boleh" />
              <KolomAngka id="c-kb-jam" label="Per jam" satuan="kontak" value={customForm.kontakBaruPerJam}
                onChange={(v) => ubahCustom('kontakBaruPerJam', v)} error={errTampil('kontakBaruPerJam')} />
            </div>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-[11px] text-ink-muted leading-snug">
                Potong kuota bila rasio balasan kontak baru rendah. Matikan untuk pengumuman satu arah: rasio rendah hanya diperingatkan.
              </span>
              <Toggle label="Rasio balasan memotong kuota" checked={customForm.rasioMenahan} onChange={(v) => setCustomForm((f) => ({ ...f, rasioMenahan: v }))} />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <KolomAngka id="c-kb-rasio" label="Rasio balasan minimum" satuan="%" value={customForm.minRasioBalasanPercent}
                disabled={!customForm.rasioMenahan} onChange={(v) => ubahCustom('minRasioBalasanPercent', v)}
                error={errTampil('minRasioBalasanPercent')} hint="Dinilai dari kontak baru 1–7 hari lalu" />
            </div>
            {kuotaEfektifCustom && (
              <div className={`rounded-md border px-2.5 py-2 text-[11px] leading-relaxed ${
                kuotaEfektifCustom.potongan.length ? 'bg-honey-wash/40 border-honey-line/60 text-ink-soft' : 'bg-sea-wash/40 border-sea-line/50 text-ink-soft'
              }`}>
                <span className="flex items-start gap-1.5">
                  <Info size={13} className={`mt-0.5 shrink-0 ${kuotaEfektifCustom.potongan.length ? 'text-honey-deep' : 'text-sea'}`} />
                  <span>
                    Perkiraan kuota efektif: <strong>{kuotaEfektifCustom.hari}/hari, {kuotaEfektifCustom.jam}/jam</strong>
                    {kuotaEfektifCustom.potongan.length ? ` — dipotong ${kuotaEfektifCustom.potongan.join(', ')}.` : ' (tanpa potongan).'}
                    {kuotaEfektifCustom.hanyaPeringatan && ` Rasio balasan ${Math.round((kuotaEfektifCustom.rasio ?? 0) * 100)}% di bawah ${Math.round(kuotaEfektifCustom.minR * 100)}%, tapi hanya diperingatkan.`}
                    {' '}Penerima berriwayat kirim dan batch bertanda: ×{ab?.kontakBaru?.kaliDitandai ?? 3}.
                  </span>
                </span>
              </div>
            )}
          </fieldset>

          <fieldset className="rounded-md border border-line p-3 sm:p-4 space-y-3">
            <legend className="px-1 text-xs font-bold text-ink">Jam kirim</legend>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-[11px] text-ink-muted leading-snug">
                Tahan blast di luar jam tertentu ({zona}). Pesan satuan diatur di dialog Jam kirim.
              </span>
              <Toggle label="Batasi jam kirim" checked={customForm.jamAktif} onChange={(v) => setCustomForm((f) => ({ ...f, jamAktif: v }))} />
            </label>
            <div className={`grid grid-cols-2 gap-3 ${customForm.jamAktif ? '' : 'opacity-50'}`}>
              {([['jamMulai', 'Mulai', 0, 23], ['jamSelesai', 'Selesai', 1, 24]] as const).map(([k, label, dari, sampai]) => (
                <div key={k} className="min-w-0">
                  <label htmlFor={`c-${k}`} className="block text-[11px] font-semibold text-ink-soft mb-1">{label}</label>
                  <select
                    id={`c-${k}`}
                    value={customForm[k]}
                    disabled={!customForm.jamAktif}
                    aria-invalid={Boolean(errTampil(k))}
                    onChange={(e) => ubahCustom(k, e.target.value)}
                    className={`w-full rounded-md border bg-surface px-2.5 py-2 text-sm font-mono text-ink focus:outline-none focus:border-pine disabled:cursor-not-allowed ${errTampil(k) ? 'border-clay' : 'border-line'}`}
                  >
                    {Array.from({ length: sampai - dari + 1 }, (_, i) => dari + i).map((h) => (
                      <option key={h} value={String(h)}>{jam2(h)}</option>
                    ))}
                  </select>
                  {errTampil(k) && <p className="mt-1 text-[10.5px] text-clay font-medium">{errTampil(k)}</p>}
                </div>
              ))}
            </div>
            {!customForm.jamAktif && <p className="text-[11px] text-honey-deep">Tanpa batas jam: blast bisa terkirim tengah malam.</p>}
          </fieldset>

          <fieldset className="rounded-md border border-line p-3 sm:p-4 space-y-3">
            <legend className="px-1 text-xs font-bold text-ink">Rasio balasan</legend>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-[11px] text-ink-muted leading-snug">Tahan sementara kontak yang terus dikirimi tapi tidak pernah membalas.</span>
              <Toggle label="Cek rasio balasan" checked={customForm.replyRatioEnabled} onChange={(v) => setCustomForm((f) => ({ ...f, replyRatioEnabled: v }))} />
            </label>
            <div className="grid grid-cols-1 min-[440px]:grid-cols-3 gap-3">
              <KolomAngka id="c-rr-mulai" label="Mulai dicek setelah" satuan="pesan" value={customForm.minMessagesBeforeEnforce}
                disabled={!customForm.replyRatioEnabled} onChange={(v) => ubahCustom('minMessagesBeforeEnforce', v)} error={errTampil('minMessagesBeforeEnforce')} />
              <KolomAngka id="c-rr-min" label="Rasio minimum" satuan="%" value={customForm.minRatioPercent}
                disabled={!customForm.replyRatioEnabled} onChange={(v) => ubahCustom('minRatioPercent', v)} error={errTampil('minRatioPercent')} hint="10% = 1 balasan per 10 kirim" />
              <KolomAngka id="c-rr-tahan" label="Lama ditahan" satuan="jam" value={customForm.cooldownHours}
                disabled={!customForm.replyRatioEnabled} onChange={(v) => ubahCustom('cooldownHours', v)} error={errTampil('cooldownHours')} />
            </div>
          </fieldset>
        </form>
      </Modal>

      <Toast toast={toast} onClose={() => setToast(null)} />
    </div>
  );
};
