import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Activity, ShieldAlert, Zap, Pause, Play, RefreshCw,
  CheckCircle2, CheckCheck, Clock, AlertTriangle, Send, Sliders, Loader2,
  FileText, Image as ImageIcon, MapPin, Users, Square,
  ArrowUpRight, ShieldCheck, UserCheck, Radio, Sparkles, Settings2, HelpCircle, ChevronDown, ChevronUp, ChevronLeft, ChevronRight,
  Info, Timer
} from 'lucide-react';
import { type QueueItem, type Session, EMPTY_SESSIONS, EMPTY_QUEUE } from '../dummyData';
import { MessageStatusBadge, JamStatus } from '../lib/messageStatus';
import { apiGetSessions, apiGetSessionMessages, apiSendBulk, apiGetAntiBan, apiUpdateAntiBan, apiResetReplyRatioCooldown, apiRetryMessage, apiStartMessage, apiCancelMessage, apiGetQueueStatus, apiPauseQueue, apiResumeQueue, apiClearQueue, apiUpdateSessionProfile } from '../api';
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
      title: 'Dihentikan: risiko ban tinggi',
      detail:
        'Skor risiko nomor ini mencapai critical (logout, error 403, atau pembatasan 463/475 berulang). ' +
        'Tinjau kondisi nomor dulu. Menekan Lanjutkan berarti menerima risikonya selama 1 jam.',
      needsAction: true,
    };
  }

  if (text.includes('jam kirim')) {
    return {
      kind: 'auto',
      title: 'Di luar jam kirim',
      detail: 'Blast ditahan sampai jendela jam kirim preset dibuka. Balasan chatbot & inbox tetap berjalan.',
      needsAction: false,
    };
  }

  if (text.includes('warm-up')) {
    return {
      kind: 'auto',
      title: 'Kuota warm-up tercapai',
      detail: 'Nomor masih dalam masa warm-up. Antrean lanjut otomatis saat kuota hari berikutnya dibuka.',
      needsAction: false,
    };
  }

  if (text.includes('kontak baru') && text.includes('memblokir')) {
    return {
      kind: 'auto',
      title: 'Kontak baru dihentikan 24 jam',
      detail:
        'Jumlah orang yang memblokir nomor ini naik tajam. Pengiriman ke penerima baru dihentikan 24 jam; ' +
        'periksa isi dan daftar penerima kampanye sebelum melanjutkan.',
      needsAction: false,
    };
  }

  if (text.includes('kontak baru')) {
    return {
      kind: 'auto',
      title: 'Anggaran kontak baru habis',
      detail:
        'Batas penerima yang belum pernah mengirim pesan ke nomor ini tercapai. Antrean lanjut otomatis ' +
        'saat anggaran pulih; kontak yang membalas mengembalikan kuotanya.',
      needsAction: false,
    };
  }

  if (text.includes('handshake')) {
    return {
      kind: 'external',
      title: 'Menunggu balasan kontak baru',
      detail:
        'Preset contact graph menahan pesan pertama ke kontak yang belum pernah berinteraksi. ' +
        'Pesan akan terkirim setelah kontak itu membalas, atau kamu lanjutkan paksa sekarang.',
      needsAction: true,
    };
  }

  if (text.includes('reply ratio') || text.includes('rasio balasan')) {
    return {
      kind: 'external',
      title: 'Menunggu rasio balasan pulih',
      detail:
        'Terlalu banyak pesan keluar dibanding balasan masuk. Kirim pesan hanya setelah ada ' +
        'balasan masuk, atau lanjutkan paksa dan terima risiko pembatasan.',
      needsAction: true,
    };
  }

  if (text.includes('rate limit') || text.includes('batas') || text.includes('kuota')) {
    return {
      kind: 'auto',
      title: 'Menunggu batas laju',
      detail: 'Kuota kirim per menit/jam tercapai. Antrean lanjut otomatis setelah jendela waktu lewat.',
      needsAction: false,
    };
  }

  if (text.includes('timelock') || text.includes('terkunci sementara')) {
    return {
      kind: 'auto',
      title: 'Menunggu timelock berakhir',
      detail: 'WhatsApp memberi jeda sementara. Antrean lanjut otomatis setelah timelock selesai.',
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

export const RealtimeMonitor: React.FC<{ isAdmin?: boolean }> = ({ isAdmin = false }) => {
  const [subTab, setSubTab] = useState<'monitor' | 'autorotate' | 'command_center'>('monitor');
  const [queue, setQueue] = useState<QueueItem[]>(EMPTY_QUEUE);
  const [queuePage, setQueuePage] = useState(1);
  const [queueLimit, setQueueLimit] = useState(10);
  const [queueTotal, setQueueTotal] = useState(0);
 const [sessions, setSessions] = useState<Session[]>(EMPTY_SESSIONS);
 const [selectedSessionId, setSelectedSessionId] = useState('');
 const [bulkRecipientText, setBulkRecipientText] = useState('');
 const [bulkMessageText, setBulkMessageText] = useState('Pemberitahuan resmi: Server telah selesai diupdate ✅');
 const [showBulkModal, setShowBulkModal] = useState(false);
 const [bulkOptIn, setBulkOptIn] = useState(false);
 const [loading, setLoading] = useState(true);
 const [sendingBulk, setSendingBulk] = useState(false);
 const [antiBanData, setAntiBanData] = useState<any>(null);
 const [queueStatus, setQueueStatus] = useState<{ isPaused: boolean; pauseReason?: string; pauseAll?: boolean; pendingCount: number; priorityPendingCount?: number; vipPendingCount?: number; autoResumeInMs?: number | null; byStatus?: Record<string, number>; totalMessages?: number } | null>(null);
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

 const selectedSession = sessions.find(s => s.id === selectedSessionId) || sessions[0];

 // Metrik terpisah: Antrean, Delivered, dan Gagal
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
 }, [selectedSessionId]);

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
      const msgs = await apiGetSessionMessages(selectedSessionId, { limit: queueLimit, offset });
      if (msgs && typeof msgs.total === 'number') {
        setQueueTotal(msgs.total);
      }
 if (msgs && Array.isArray(msgs.messages)) {
 setQueue(msgs.messages.map((m: any) => ({
 id: m.id,
 sessionId: m.sessionId,
 recipient: m.to,
 text: m.text || m.caption || m.name || m.mode,
 mode: m.mode,
 status: m.status || 'pending',
 jitterDelayMs: m.jitterDelayMs || 0,
 remainingDelayMs: 0,
 // Tanggal di baris atas, jam di bawah (dipisah \n lalu dipecah saat render)
 // supaya kolom "Masuk Antrean" tetap sempit walau memuat tahun.
 timestamp: m.timestamp
    ? (() => {
        const d = new Date(m.timestamp);
        return `${d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })}\n${d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })}`;
      })()
    : '',
 isBulk: !!m.batchId,
 statusTimes: m.statusTimes,
})));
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

 // Polling queue 3s — status pesan real dari receipt WhatsApp di backend
 useEffect(() => {
 fetchQueue();
 const interval = setInterval(fetchQueue, 3000);
 return () => clearInterval(interval);
 }, [fetchQueue]);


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
 showToast(`Preset berhasil diubah ke: ${presetId.toUpperCase()}`);
 } catch (err: any) {
 showToast(`Gagal ubah preset: ${err.message}`, 'error');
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
 showToast('Parameter kustom anti-ban berhasil disimpan!');
 } catch (err: any) {
 showToast(`Gagal simpan konfigurasi: ${err.message}`, 'error');
 } finally {
 setSavingAntiBan(false);
 }
 };

 const handleResetCooldown = async () => {
 if (!selectedSessionId) return;
 setResettingCooldown(true);
 try {
 await apiResetReplyRatioCooldown(selectedSessionId);
 showToast('Seluruh cooldown Reply Ratio berhasil di-reset!');
 fetchQueue();
 } catch (err: any) {
 showToast(`Gagal reset cooldown: ${err.message}`, 'error');
 } finally {
 setResettingCooldown(false);
 }
 };

 const [retryingIds, setRetryingIds] = useState<Set<string>>(new Set());

 const handleRetryMessage = async (messageId: string) => {
 setRetryingIds(prev => new Set(prev).add(messageId));
 try {
 await apiRetryMessage(messageId);
 showToast('Pesan berhasil dimasukkan kembali ke antrean!');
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
 showToast(`Gagal bulk dispatch: ${err.message}`, 'error');
 } finally {
 setSendingBulk(false);
 }
 };

  // Badge status memakai sumber bersama agar konsisten dengan Command Center.
  // Jam status terkini ditulis di bawah badge supaya bisa dibandingkan antar
  // baris tanpa membuka tooltip; `statusTimes` juga diteruskan ke badge agar
  // rincian lengkap tiap tahap tetap tersedia saat ditelusuri.
  const getStatusBadge = (status: QueueItem['status'], statusTimes?: QueueItem['statusTimes']) => (
    <div className="inline-flex flex-col items-start gap-0.5">
      <MessageStatusBadge status={status} iconSize={12} statusTimes={statusTimes} />
      <JamStatus status={status} statusTimes={statusTimes} />
    </div>
  );

 const getModeIcon = (mode: string) => {
 switch (mode) {
 case 'media':
 return <ImageIcon size={12} className="text-sea" />;
 case 'location':
 return <MapPin size={12} className="text-sky-400" />;
 case 'bulk':
 return <Users size={12} className="text-clay" />;
 default:
 return <FileText size={12} className="text-ink-muted" />;
 }
 };

 return (
 <div className="space-y-6">
 {/* Sub-Tab Navigation */}
 <div className="flex items-center gap-2 border-b border-line pb-3">
 <button
 onClick={() => setSubTab('monitor')}
 className={`flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold transition cursor-pointer ${
 subTab === 'monitor'
 ? 'bg-pine text-surface '
 : 'text-ink-muted hover:text-ink hover:bg-surface'
 }`}
 >
 <Activity size={14} />
 Live Monitor & Anti-Ban
 </button>
 <button
 onClick={() => setSubTab('autorotate')}
 className={`flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold transition cursor-pointer ${
 subTab === 'autorotate'
 ? 'bg-pine text-surface '
 : 'text-ink-muted hover:text-ink hover:bg-surface'
 }`}
 >
 <RefreshCw size={14} />
 Auto-Rotate & Session Pool
 </button>
 {isAdmin && (
 <button
   onClick={() => setSubTab('command_center')}
   className={`flex items-center gap-2 px-4 py-2 rounded-md text-xs font-semibold transition cursor-pointer ${
     subTab === 'command_center'
       ? 'bg-pine text-surface '
       : 'text-ink-muted hover:text-ink hover:bg-surface'
   }`}
 >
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
 <div className="space-y-6">
 {/* Top Header & Action */}
 <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
 <div>
 <h2 className="text-xl font-bold text-ink flex items-center gap-2">
 <Activity className="text-pine" size={20} />
 Realtime Delivery & Anti-Ban Monitor
 </h2>
 <p className="text-xs text-ink-muted">
 Pantau antrean pengiriman pesan dari backend (auto-refresh tiap 3 detik — status asli WhatsApp receipt).
 </p>
 </div>

 <div className="flex flex-wrap items-center gap-2">
 <button
 onClick={() => fetchQueue()}
 className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-line-strong text-ink-soft hover:bg-surface-alt transition"
 >
 <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
 Refresh Queue
 </button>

 <button
 onClick={() => setShowBulkModal(true)}
 className="flex items-center gap-1.5 px-3.5 py-1.5 bg-pine hover:bg-pine-soft text-surface text-xs font-semibold rounded-lg transition"
 >
 <Send size={13} />
 Test Bulk Dispatch
 </button>
 </div>
 </div>

 {/* 3 Metric Cards: Antrean, Delivered, dan Gagal */}
 <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
 {/* Card 1: Antrean (Pending / Pacing) */}
 <div className="bg-surface border border-honey-line/40 rounded-md p-5 relative overflow-hidden flex flex-col justify-between">
 <div className="flex justify-between items-start">
 <div>
 <span className="text-[11px] font-bold uppercase tracking-wider text-honey flex items-center gap-1.5">
 <Clock size={13} className="text-honey" />
 Masih Antrean
 </span>
 <div className="text-3xl font-extrabold font-mono text-ink mt-2">
 {pendingCount}
 </div>
 </div>
 <span className="p-2.5 rounded-md bg-honey-wash/60 text-honey border border-honey-line/40">
 <Zap size={18} className={pendingCount > 0 ?"animate-pulse" :""} />
 </span>
 </div>
 <div className="mt-3 pt-3 border-t border-line/80 space-y-1 text-[11px] text-ink-muted">
 <div className="flex items-center justify-between">
 <span>Sedang diproses</span>
 <span className="font-mono text-honey-deep">{inFlightCount}</span>
 </div>
 {queuedCount > 0 && (
 <div className="flex items-center justify-between">
 <span>Tertahan di antrean</span>
 <span className="font-mono text-clay-deep">{queuedCount}</span>
 </div>
 )}
 <div className="flex items-center justify-between">
 <span>Pacing Anti-Ban</span>
 <span className="font-mono text-honey-deep">{inFlightCount > 0 ?"Sedang jalan" :"Antrean kosong"}</span>
 </div>
 </div>
 </div>

 {/* Card 2: Delivered & Read */}
 <div className="bg-surface border border-pine-line/40 rounded-md p-5 relative overflow-hidden flex flex-col justify-between">
 <div className="flex justify-between items-start">
 <div>
 <span className="text-[11px] font-bold uppercase tracking-wider text-pine flex items-center gap-1.5">
 <CheckCheck size={14} className="text-pine" />
 Delivery Sukses
 </span>
 <div className="text-3xl font-extrabold font-mono text-pine mt-2">
 {deliveredCount}
 </div>
 </div>
 <span className="p-2.5 rounded-md bg-pine-wash/60 text-pine border border-pine-line/40">
 <CheckCircle2 size={18} />
 </span>
 </div>
 <div className="mt-3 pt-3 border-t border-line/80 flex items-center justify-between text-[11px] text-ink-muted">
 <span>Terkirim server: <strong className="text-sea font-mono">{sentCount}</strong></span>
 <span className="font-mono text-pine-deep">{(() => { const denom = totalCount - cancelledCount; return denom > 0 ? `${Math.round(((deliveredCount + sentCount) / denom) * 100)}%` :"100%"; })()}</span>
 </div>
 </div>

 {/* Card 3: Gagal & Invalid */}
 <div className="bg-surface border border-clay-line/40 rounded-md p-5 relative overflow-hidden flex flex-col justify-between">
 <div className="flex justify-between items-start">
 <div>
 <span className="text-[11px] font-bold uppercase tracking-wider text-clay flex items-center gap-1.5">
 <AlertTriangle size={13} className="text-clay" />
 Pesan Gagal
 </span>
 <div className="text-3xl font-extrabold font-mono text-clay mt-2">
 {failedCount}
 </div>
 </div>
 <span className="p-2.5 rounded-md bg-clay-wash/60 text-clay border border-clay-line/40">
 <ShieldAlert size={18} />
 </span>
 </div>
 <div className="mt-3 pt-3 border-t border-line/80 space-y-1 text-[11px] text-ink-muted">
 <div className="flex items-center justify-between">
 <span>Format salah / reachout limit</span>
 <span className="font-mono text-clay-deep">{failedCount > 0 ?"Periksa nomor" :"Nol kendala"}</span>
 </div>
 {cancelledCount > 0 && (
 <div className="flex items-center justify-between">
 <span>Dibatalkan</span>
 <span className="font-mono text-ink-soft">{cancelledCount}</span>
 </div>
 )}
 </div>
 </div>

 {/* Card 4: Session & Anti-Ban Status */}
 <div className="bg-surface border border-line rounded-md p-5 relative overflow-hidden flex flex-col justify-between">
 <div>
 <div className="text-[11px] font-bold text-ink-muted uppercase tracking-wider mb-1.5">Session Target</div>
 {sessions.length === 0 ? (
 <div className="text-xs text-ink-faint py-1">{loading ? 'Memuat sesi...' : 'Belum ada sesi'}</div>
 ) : (
 <select
   value={selectedSessionId}
   onChange={e => {
     setSelectedSessionId(e.target.value);
     setQueuePage(1);
   }}
   className="w-full bg-surface-sunken border border-line rounded-md px-2.5 py-1.5 text-xs text-ink focus:outline-none focus:border-pine font-medium"
 >
 {sessions.map(s => (
 <option key={s.id} value={s.id}>{s.name} ({s.phone ? `+${s.phone}` : 'Belum pairing'})</option>
 ))}
 </select>
 )}
 </div>
 <div className="mt-3 pt-3 border-t border-line/80 flex items-center justify-between text-[11px]">
 <span className="text-ink-muted">Anti-Ban Throttle:</span>
 <span className="text-pine font-mono font-semibold">Adaptif Dinamis</span>
 </div>
 </div>
 </div>

 {/* Anti-Ban Safety Parameters Drawer/Card */}
 <div className="bg-surface border border-line rounded-md p-5 space-y-4">
 <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-line">
 <div>
 <h3 className="text-xs font-bold text-ink uppercase tracking-wider flex items-center gap-2">
 <Sliders size={14} className="text-pine" />
 Parameter Anti-Ban Engine (baileys-antiban)
 </h3>
 <p className="text-[11px] text-ink-faint mt-0.5">
 8 layer proteksi akun WhatsApp dengan isolasi risiko, reply ratio guard, dan human-like pacing.
 </p>
 </div>

 {/* Preset Selector & Custom Button */}
 <div className="flex items-center flex-wrap gap-2">
 <span className="text-[11px] text-ink-muted font-medium">Preset:</span>
 <div className="inline-flex rounded-lg bg-surface-sunken p-1 border border-line text-xs">
 <button
 type="button"
 disabled={savingAntiBan || !selectedSessionId}
 onClick={() => handleSelectPreset('strict')}
 className={`px-2.5 py-1 rounded-md font-medium transition ${
 activePreset === 'strict'
 ? 'bg-sea-wash/60 text-sea-deep border border-sea-line/60 '
 : 'text-ink-muted hover:text-ink'
 }`}
 title="Nomor baru / penting: jeda 20-60 detik, 200 pesan & 20 kontak baru per hari, kirim 08.00-20.00"
 >
 Strict
 </button>
 <button
 type="button"
 disabled={savingAntiBan || !selectedSessionId}
 onClick={() => handleSelectPreset('balanced')}
 className={`px-2.5 py-1 rounded-md font-medium transition ${
 activePreset === 'balanced'
 ? 'bg-pine-wash/60 text-pine-deep border border-pine-line/60 '
 : 'text-ink-muted hover:text-ink'
 }`}
 title="CRM interaktif: jeda 10-30 detik, 600 pesan & 80 kontak baru per hari, kirim 07.00-21.00"
 >
 Balanced
 </button>
 <button
 type="button"
 disabled={savingAntiBan || !selectedSessionId}
 onClick={() => handleSelectPreset('broadcast')}
 className={`px-2.5 py-1 rounded-md font-medium transition ${
 activePreset === 'broadcast'
 ? 'bg-sea-wash/60 text-sea-deep border border-sea-line/60 '
 : 'text-ink-muted hover:text-ink'
 }`}
 title="Pengumuman ke daftar opt-in: jeda 15-45 detik, 800 pesan & 200 kontak baru per hari (80 tanpa opt-in), kirim 07.00-21.00"
 >
 Broadcast
 </button>
 {isAdmin && (
 <button
 type="button"
 disabled={savingAntiBan || !selectedSessionId}
 onClick={() => handleSelectPreset('custom')}
 className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 ${
 activePreset === 'custom'
 ? 'bg-honey-wash/60 text-honey-deep border border-honey-line/60 '
 : 'text-ink-muted hover:text-ink'
 }`}
 title="Kustomisasi manual seluruh parameter pacing & proteksi (Khusus Admin)"
 >
 <Settings2 size={12} />
 Custom
 </button>
 )}
 </div>

 {antiBanData?.replyRatio?.contactsOnCooldown > 0 && (
 <button
 type="button"
 onClick={handleResetCooldown}
 disabled={resettingCooldown || !selectedSessionId}
 className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-clay-wash/80 hover:bg-clay-wash text-clay-deep border border-clay-line/80 transition flex items-center gap-1"
 title="Buka blokir cooldown 24h untuk semua nomor yang tersangkut reply ratio"
 >
 {resettingCooldown ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
 Reset {antiBanData.replyRatio.contactsOnCooldown} Cooldown
 </button>
 )}
 </div>
 </div>

 <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
 {/* 1. WarmUp */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1 group relative">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium flex items-center gap-1.5 flex-wrap">
   <span>{antiBanData?.warmup?.totalDays || 14}-Day WarmUp</span>
   {antiBanData?.numberProfile === 'fresh' || selectedSession?.numberProfile === 'fresh' ? (
     <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-honey-wash text-honey-deep border border-honey-line/60">
       🟡 Nomor Baru (Fresh)
     </span>
   ) : (
     <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-pine-wash text-pine border border-pine-line/60">
       🟢 Nomor Lama (Mature)
     </span>
   )}
 </span>
 <span className="text-[10px] text-pine font-mono">Layer 1</span>
 </div>
 <div className="font-mono text-pine font-semibold text-sm">
 {antiBanData?.warmup ? (
   antiBanData.warmup.phase === 'graduated'
     ? 'Lulus warm-up'
     : `Hari ke-${antiBanData.warmup.day}/${antiBanData.warmup.totalDays} (${antiBanData.warmup.todaySent}/${antiBanData.warmup.todayLimit})`
 ) : 'Memuat...'}
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 {antiBanData?.warmup?.phase === 'graduated'
   ? 'Warm-up selesai. Batas harian mengikuti preset; tidak aktif 72 jam memicu warm-up ulang dari pertengahan.'
   : 'Kuota harian naik bertahap dan benar-benar menahan antrean. Hari 1-2 hanya untuk kontak yang pernah mengirim pesan.'}
 </p>
 </div>

 {/* 2. Rate Limiter & Jitter */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Rate Limiter & Jitter</span>
 <span className="text-[10px] text-pine font-mono">Layer 2</span>
 </div>
 <div className="text-pine font-semibold font-mono text-sm">
 {antiBanData?.rateLimiter
 ? `${antiBanData.rateLimiter.lastHour}/${antiBanData?.currentConfig?.rateLimiter?.maxPerHour ?? '-'} jam • ${antiBanData.rateLimiter.lastDay}/${antiBanData?.currentConfig?.rateLimiter?.maxPerDay ?? '-'} hari`
 : 'Memuat...'}
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Jeda acak antar-pesan ({((antiBanData?.currentConfig?.rateLimiter?.minDelayMs || 10000) / 1000).toFixed(0)}-{((antiBanData?.currentConfig?.rateLimiter?.maxDelayMs || 30000) / 1000).toFixed(0)} detik). Kuota jam & hari yang habis menahan antrean sampai jendela waktunya lewat.
 </p>
 </div>

 {/* 3. Reconnect Throttle */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Reconnect Throttle</span>
 <span className="text-[10px] text-sea font-mono">Layer 3</span>
 </div>
 <div className="text-sea font-semibold font-mono text-sm">
 {antiBanData?.reconnectMultiplier !== undefined
 ? `${Math.round(antiBanData.reconnectMultiplier * 100)}% kecepatan`
 : '100% (Stabil)'}
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Memperlambat laju kirim menjadi 10% sesaat setelah koneksi pulih, lalu bertahap naik ke 100% guna menghindari kecurigaan lonjakan bot.
 </p>
 </div>

 {/* 4. Circadian Rhythm */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Circadian Rhythm</span>
 <span className="text-[10px] text-sea font-mono">Layer 4</span>
 </div>
 <div className="text-sea font-semibold font-mono text-sm">
 {antiBanData?.circadianMultiplier
 ? `${antiBanData.circadianMultiplier.toFixed(2)}x kecepatan`
 : '1.0x normal'}
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Meniru siklus biologis manusia. Jam malam (23:00 - 05:00) otomatis diperlambat 4x - 6x dibanding jam kerja siang hari.
 </p>
 </div>

 {/* 5. Timelock Guard */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Timelock Guard</span>
 <span className="text-[10px] text-honey font-mono">Layer 5</span>
 </div>
 <div className={`font-semibold font-mono text-sm ${antiBanData?.timelock?.isActive ? 'text-honey' : 'text-pine'}`}>
 {antiBanData?.timelock?.isActive ? 'TIMELOCKED (Blok Baru)' : 'Normal (Bebas 463)'}
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Perlindungan error 463/475 dari server WhatsApp. Kontak baru dibekukan sementara; kontak yang pernah mengirim pesan tetap bisa dihubungi.
 </p>
 </div>

 {/* 6. Ban Recovery Orchestrator */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Recovery Orchestrator</span>
 <span className="text-[10px] text-sea font-mono">Layer 6</span>
 </div>
 <div className={`font-semibold font-mono text-sm ${antiBanData?.recovery?.currentPhase === 'recovering' ? 'text-honey' : 'text-pine'}`}>
 {antiBanData?.recovery?.currentPhase === 'recovering'
 ? `Recovery: ${antiBanData.recovery.banType || 'Active'}`
 : 'Fase: Normal'}
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Protokol pemulihan bertahap pasca akun dibuka dari blokir (jeda istirahat 24 jam → mulai 10% kuota → naik +15% per pekan).
 </p>
 </div>

 {/* 7. Reply Ratio Guard */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Reply Ratio Guard</span>
 <span className="text-[10px] text-sea font-mono">Layer 7</span>
 </div>
 <div className="text-sea font-semibold font-mono text-sm flex items-center justify-between">
 <span>
 {antiBanData?.currentConfig?.replyRatio?.enabled === false
 ? 'NONAKTIF (Mode Broadcast)'
 : antiBanData?.replyRatio
 ? `${Math.round(antiBanData.replyRatio.globalRatio * 100)}% (${antiBanData.replyRatio.globalReceived}/${antiBanData.replyRatio.globalSent} msg)`
 : '0% (0/0)'}
 </span>
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Mencegah pola spam satu arah. Jika kontak tidak pernah membalas setelah {antiBanData?.currentConfig?.replyRatio?.minMessagesBeforeEnforce || 5} pesan, pengiriman ke nomor tersebut di-cooldown.
 </p>
 </div>

 {/* 8. Anggaran Kontak Baru — menggantikan Contact Graph */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1.5 sm:col-span-2">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Anggaran Kontak Baru</span>
 <span className="text-[10px] text-clay font-mono">Layer 8</span>
 </div>
 {antiBanData?.kontakBaru ? (
 <>
 <div className={`font-semibold font-mono text-sm ${antiBanData.kontakBaru.anggaranHari === 0 ? 'text-honey' : 'text-pine'}`}>
 {antiBanData.kontakBaru.terpakaiHari}/{antiBanData.kontakBaru.anggaranHari} per 24 jam • {antiBanData.kontakBaru.terpakaiJam}/{antiBanData.kontakBaru.anggaranJam} per jam
 </div>
 <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-[10px] font-mono text-ink-muted">
 <span>Umur nomor: ×{Number(antiBanData.kontakBaru.faktor?.umur ?? 1).toFixed(2)}</span>
 <span>Reputasi: ×{Number(antiBanData.kontakBaru.faktor?.reputasi ?? 1).toFixed(2)}</span>
 <span>
 Balasan 7 hari:{' '}
 {antiBanData.kontakBaru.faktor?.rasioBalasan == null
 ? '-'
 : `${Math.round(antiBanData.kontakBaru.faktor.rasioBalasan * 100)}% dari ${antiBanData.kontakBaru.faktor.sampel}`}
 </span>
 <span>Kontak dikenal: {antiBanData.kontakBaru.kontakDikenal}</span>
 <span className={antiBanData.kontakBaru.kenaikanBlokir24Jam > 0 ? 'text-honey' : ''}>Blokir baru 24 jam: +{antiBanData.kontakBaru.kenaikanBlokir24Jam}</span>
 <span className={(antiBanData.kontakBaru.sanksi7Hari?.['463'] || 0) + (antiBanData.kontakBaru.sanksi7Hari?.['475'] || 0) > 0 ? 'text-honey' : ''}>
 463/475 (7 hari): {antiBanData.kontakBaru.sanksi7Hari?.['463'] || 0}/{antiBanData.kontakBaru.sanksi7Hari?.['475'] || 0}
 </span>
 </div>
 {(antiBanData.kontakBaru.faktor?.peringatan || antiBanData.kontakBaru.blokirStopSampai) && (
 <div className="flex items-start gap-1.5 text-[10px] text-honey leading-relaxed">
 <AlertTriangle size={11} className="mt-0.5 shrink-0" />
 <span>
 {antiBanData.kontakBaru.blokirStopSampai
 ? `Kontak baru dihentikan sampai ${new Date(antiBanData.kontakBaru.blokirStopSampai).toLocaleString('id-ID')} karena lonjakan blokir.`
 : antiBanData.kontakBaru.faktor.peringatan}
 </span>
 </div>
 )}
 </>
 ) : (
 <div className="font-mono text-sm text-ink-muted">Memuat...</div>
 )}
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Membatasi jumlah penerima yang belum pernah mengirim pesan ke nomor ini — faktor yang paling diperhatikan WhatsApp.
 Anggaran mengecil untuk nomor muda, rasio balasan rendah, atau lonjakan blokir. Kontak yang membalas dalam 72 jam mengembalikan kuotanya.
 {antiBanData?.kontakBaru?.batasTanpaOptIn && ` Batch tanpa centang opt-in dibatasi ${antiBanData.kontakBaru.batasTanpaOptIn.maxPerHari}/hari.`}
 </p>
 </div>

 {/* 9. Jam Kirim Blast */}
 <div className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex items-center justify-between">
 <span className="text-ink-muted text-[11px] font-medium">Jam Kirim Blast</span>
 <span className="text-[10px] text-sea font-mono">Layer 9</span>
 </div>
 <div className={`font-semibold font-mono text-sm ${antiBanData?.jamKirim?.msSampaiBuka > 0 ? 'text-honey' : 'text-pine'}`}>
 {antiBanData?.jamKirim?.jendela
 ? `${String(antiBanData.jamKirim.jendela.mulai).padStart(2, '0')}.00–${String(antiBanData.jamKirim.jendela.selesai).padStart(2, '0')}.00`
 : 'Tanpa batas jam'}
 {antiBanData?.jamKirim?.msSampaiBuka > 0 && ' (tutup)'}
 </div>
 <p className="text-[10px] text-ink-faint leading-relaxed">
 Blast di luar jendela ditahan dan lanjut otomatis saat jendela dibuka ({antiBanData?.jamKirim?.zona || 'Asia/Jakarta'}). Balasan chatbot & inbox tidak terkena.
 </p>
 </div>
 </div>
 </div>

 {/* Delivery Queue Table */}
 <div className="bg-surface border border-line rounded-md overflow-hidden">
   <div className="p-3.5 sm:p-4 border-b border-line flex flex-col lg:flex-row lg:items-center justify-between gap-3">
     <div className="min-w-0">
       <h3 className="text-sm font-bold text-ink flex items-center gap-2">
         <Zap size={14} className="text-pine shrink-0" />
         <span className="truncate">Delivery Queue — {selectedSession?.name || 'Semua Session'}</span>
       </h3>
       <p className="text-[11px] text-ink-faint mt-0.5 leading-relaxed">Data asli dari backend (SQLite) — status berubah realtime sesuai delivery receipt WhatsApp.</p>
     </div>

     <div className="flex flex-wrap items-center justify-between lg:justify-end gap-2.5 pt-1 lg:pt-0 border-t lg:border-t-0 border-line/60">
       {/* Action & Status Controls */}
       <div className="flex items-center gap-2">
         {queueStatus?.isPaused ? (
           <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-honey-wash/60 border border-honey-line/80 text-honey-deep whitespace-nowrap">
             <Pause size={12} />
             {pauseInfo.title}
           </span>
         ) : (
           <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-pine-wash/50 border border-pine-line/60 text-pine whitespace-nowrap">
             <Play size={12} />
             Antrean Berjalan
           </span>
         )}

         <button
           type="button"
           onClick={handleToggleQueuePause}
           disabled={pausingQueue || !selectedSessionId}
           className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-50 whitespace-nowrap ${
             queueStatus?.isPaused
               ? 'bg-pine hover:bg-pine-soft text-surface'
               : 'bg-honey hover:bg-honey text-surface'
           }`}
         >
           {pausingQueue ? (
             <Loader2 size={12} className="animate-spin" />
           ) : queueStatus?.isPaused ? (
             <>
               <Play size={12} />
               {heldCount > 0
                 ? `Lanjutkan Semua (${heldCount} tertahan)`
                 : 'Lanjutkan Semua'}
             </>
           ) : (
             <>
               <Pause size={12} />
               Jeda Semua
             </>
           )}
         </button>

         {(waitingCount > 0 || inFlightCount > 0) && (
           <button
             type="button"
             onClick={() => setConfirmStopAll(true)}
             disabled={stoppingAll || !selectedSessionId}
             className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-xs font-semibold transition cursor-pointer disabled:opacity-50 whitespace-nowrap bg-clay-wash/70 hover:bg-clay-wash border border-clay-line/70 text-clay-deep"
             title="Batalkan semua pesan yang belum terkirim di sesi ini"
           >
             <Square size={11} />
             Stop Semua
           </button>
         )}
       </div>

       {/* Page Size Selector & Total Messages Counter */}
       <div className="flex items-center gap-2 text-xs text-ink-muted ml-auto lg:ml-0">
         <span className="text-[11px] font-medium text-ink-muted whitespace-nowrap">Tampilkan:</span>
         <select
           value={queueLimit}
           onChange={(e) => {
             setQueueLimit(Number(e.target.value));
             setQueuePage(1);
           }}
           className="h-7.5 px-2 text-xs rounded-md bg-surface-alt border border-line text-ink font-medium focus:outline-none focus:border-pine cursor-pointer"
         >
           <option value={10}>10 baris</option>
           <option value={25}>25 baris</option>
           <option value={50}>50 baris</option>
           <option value={100}>100 baris</option>
         </select>
         <span className="text-[11px] text-ink-muted bg-surface-sunken px-2.5 py-1 rounded-lg border border-line font-mono whitespace-nowrap">
           {queueTotal.toLocaleString('id-ID')} pesan
         </span>
       </div>
     </div>
   </div>

 {/* Penjelasan jeda: operator perlu tahu APA yang menahan dan APA yang bisa
     dilakukan. Tanpa ini tombol "Lanjutkan Antrean" cuma tebakan. */}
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
     <div className="min-w-0 flex-1">
       <p className={`text-xs font-semibold ${pauseInfo.needsAction ? 'text-honey-deep' : 'text-sea'}`}>
         {pauseInfo.title}
         {queueStatus.pendingCount > 0 && (
           <span className="font-normal text-ink-muted">
             {' '}— {queueStatus.pendingCount} pesan menunggu
           </span>
         )}
       </p>
       <p className="text-[11px] text-ink-muted mt-0.5 leading-relaxed">{pauseInfo.detail}</p>
       {queueStatus.pauseAll && (
         <p className="text-[11px] text-ink-muted mt-1 flex items-center gap-1">
           <Info size={11} className="shrink-0" />
           Jeda ini juga menahan balasan chatbot dan inbox. Tekan Start pada baris pesan untuk mengirim satu pesan saja.
         </p>
       )}
       {typeof queueStatus.autoResumeInMs === 'number' && queueStatus.autoResumeInMs > 0 && (
         <p className="text-[11px] text-ink-muted mt-1 flex items-center gap-1">
           <Info size={11} className="shrink-0" />
           Lanjut otomatis dalam {formatDuration(queueStatus.autoResumeInMs)}.
         </p>
       )}
       {!pauseInfo.needsAction && !queueStatus.autoResumeInMs && (
         <p className="text-[11px] text-ink-muted mt-1 flex items-center gap-1">
           <Info size={11} className="shrink-0" />
           Tidak butuh tindakan — antrean lanjut sendiri.
         </p>
       )}
     </div>
   </div>
 )}

 {queue.length === 0 ? (
 <div className="p-10 text-center">
 <p className="text-xs text-ink-faint">
   {loading ? 'Memuat antrean...' : 'Belum ada pesan di antrean untuk session ini. Kirim pesan lewat Playground dulu.'}
 </p>
 </div>
 ) : (
 <div className="overflow-x-auto">
 <table className="w-full text-left text-xs min-w-[650px]">
   <thead className="bg-surface-sunken text-ink-muted uppercase tracking-wider text-[11px]">
     <tr>
       <th className="px-4 py-3">Masuk Antrean</th>
       <th className="px-4 py-3">Tujuan</th>
       <th className="px-4 py-3">Mode</th>
       <th className="px-4 py-3">Pesan</th>
       <th className="px-4 py-3">Pacing Delay</th>
       <th className="px-4 py-3">Status</th>
       <th className="px-4 py-3 text-right">Aksi</th>
     </tr>
   </thead>
   <tbody className="divide-y divide-line/70">
     {queue.map(item => {
       // Retry hanya untuk pesan yang tidak pernah sampai dan sudah keluar dari
       // antrean; backend menolak retry untuk status lain.
       const isRetryable = item.status === 'failed' || item.status === 'invalid_number' || item.status === 'cancelled';
       // `queued` = belum pernah dicoba kirim: bisa di-Start atau di-Stop.
       const isQueued = item.status === 'queued' || item.status === 'pending';
       // `pacing` = sedang jeda aman sebelum dikirim: masih bisa di-Stop.
       const isPacing = item.status === 'pacing';
       const isBusy = retryingIds.has(item.id);
       return (
         <tr key={item.id} className="hover:bg-surface-alt/40 transition">
           <td className="px-4 py-3 text-ink-muted whitespace-nowrap">
             {item.timestamp ? (
               <div className="flex flex-col leading-tight">
                 <span>{item.timestamp.split('\n')[0]}</span>
                 <span className="text-[10px] text-ink-faint font-mono">{item.timestamp.split('\n')[1]}</span>
               </div>
             ) : '-'}
           </td>
           <td className="px-4 py-3 font-mono text-ink whitespace-nowrap">+{item.recipient}</td>
           <td className="px-4 py-3">
             <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-surface-sunken border border-line text-[10px] text-ink-soft uppercase">
               {getModeIcon(item.mode)} {item.mode}
             </span>
             {item.isBulk && (
               <span className="ml-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-clay-wash/60 border border-clay-line/50 text-[10px] text-clay-deep">
                 <Users size={10} /> Bulk
               </span>
             )}
           </td>
           <td className="px-4 py-3 text-ink-muted max-w-[220px] truncate">{item.text}</td>
           <td className="px-4 py-3 font-mono text-ink-faint">{(item.jitterDelayMs / 1000).toFixed(1)}s</td>
           <td className="px-4 py-3">{getStatusBadge(item.status, item.statusTimes)}</td>
           <td className="px-4 py-3 text-right">
             {isRetryable ? (
               <button
                 type="button"
                 disabled={isBusy}
                 onClick={() => handleRetryMessage(item.id)}
                 className="inline-flex items-center gap-1 px-2 py-1 rounded bg-honey-wash/70 hover:bg-honey-wash border border-honey-line/70 text-honey-deep text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                 title="Masukkan pesan ini kembali ke antrean"
               >
                 {isBusy ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
                 <span>{item.status === 'cancelled' ? 'Kirim Ulang' : 'Retry'}</span>
               </button>
             ) : isQueued || isPacing ? (
               <div className="inline-flex items-center gap-1">
                 {isQueued && (
                   // Start satuan: pesan ini saja yang dikirim, antrean lain
                   // tetap dijeda. Guard anti-ban dan jeda aman tetap berlaku.
                   <button
                     type="button"
                     disabled={isBusy}
                     onClick={() => handleStartMessage(item.id)}
                     className="inline-flex items-center gap-1 px-2 py-1 rounded bg-pine-wash/70 hover:bg-pine-wash border border-pine-line/70 text-pine text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                     title={queueStatus?.isPaused ? 'Kirim pesan ini saja; antrean lain tetap dijeda' : 'Kirim pesan ini lebih dulu'}
                   >
                     {isBusy ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />}
                     <span>Start</span>
                   </button>
                 )}
                 <button
                   type="button"
                   disabled={isBusy}
                   onClick={() => handleCancelMessage(item.id)}
                   className="inline-flex items-center gap-1 px-2 py-1 rounded bg-clay-wash/60 hover:bg-clay-wash border border-clay-line/60 text-clay-deep text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
                   title="Batalkan pesan ini; tidak akan dikirim"
                 >
                   <Square size={10} />
                   <span>Stop</span>
                 </button>
               </div>
             ) : (
               <span className="text-[10px] text-ink-faint">-</span>
             )}
           </td>
         </tr>
       );
     })}
   </tbody>
 </table>
 </div>
 )}

 {/* Footer Pagination */}
 <div className="p-3 sm:p-3.5 border-t border-line flex flex-col sm:flex-row items-center justify-between gap-3 text-xs bg-surface-sunken/40">
   <div className="text-ink-muted text-[11px] text-center sm:text-left w-full sm:w-auto">
     Menampilkan{' '}
     <strong className="text-ink font-mono">
       {queueTotal === 0 ? 0 : (queuePage - 1) * queueLimit + 1}
     </strong>{' '}
     -{' '}
     <strong className="text-ink font-mono">
       {Math.min(queuePage * queueLimit, queueTotal)}
     </strong>{' '}
     dari <strong className="text-ink font-mono">{queueTotal.toLocaleString('id-ID')}</strong> pesan
   </div>

   <div className="flex items-center justify-between sm:justify-end gap-2 w-full sm:w-auto">
     <button
       type="button"
       disabled={queuePage <= 1 || loading}
       onClick={() => setQueuePage((p) => Math.max(1, p - 1))}
       className="inline-flex items-center justify-center gap-1 h-8 px-3 rounded-lg bg-surface border border-line text-ink-muted hover:text-ink disabled:opacity-40 disabled:pointer-events-none transition text-xs font-medium cursor-pointer"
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
       className="inline-flex items-center justify-center gap-1 h-8 px-3 rounded-lg bg-surface border border-line text-ink-muted hover:text-ink disabled:opacity-40 disabled:pointer-events-none transition text-xs font-medium cursor-pointer"
     >
       <span>Selanjutnya</span>
       <ChevronRight size={13} />
     </button>
   </div>
 </div>
 </div>

 </div>
 )}

 <ConfirmDialog
   open={confirmStopAll}
   title="Stop semua pesan?"
   message={
     <>
       {waitingCount + (byStatus?.pacing ?? 0)} pesan di sesi <strong>{selectedSession?.name || selectedSessionId}</strong> yang
       belum terkirim akan dibatalkan, termasuk balasan chatbot/inbox yang masih antre dan pesan yang sedang jeda aman.
       Pesan yang sudah terkirim tidak terpengaruh. Pesan yang dibatalkan bisa dikirim lagi satu per satu lewat tombol Kirim Ulang.
     </>
   }
   confirmLabel="Stop Semua"
   busy={stoppingAll}
   onConfirm={handleStopAll}
   onCancel={() => setConfirmStopAll(false)}
 />

 {/* Bulk Dispatch Modal */}
 {showBulkModal && (
 <div className="fixed inset-0 z-50 bg-ink/70 backdrop-blur-sm flex items-center justify-center p-4">
 <div className="bg-surface border border-line rounded-md p-6 w-full max-w-lg space-y-4">
 <div className="flex items-center justify-between">
 <h3 className="text-base font-bold text-ink flex items-center gap-2">
 <Send size={16} className="text-pine" />
 Test Bulk Dispatch
 </h3>
 <button onClick={() => setShowBulkModal(false)} className="text-ink-muted hover:text-surface transition">✕</button>
 </div>

 <div>
 <label className="block text-[11px] font-semibold text-ink-muted uppercase tracking-wider mb-1">
 Session
 </label>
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
 </div>

 <div>
 <label className="block text-[11px] font-semibold text-ink-muted uppercase tracking-wider mb-1">
 Nomor Tujuan (satu per baris)
 </label>
 <textarea
 value={bulkRecipientText}
 onChange={e => setBulkRecipientText(e.target.value)}
 rows={4}
 placeholder={'6281234567890\n6289876543210'}
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-sm text-ink font-mono focus:outline-none focus:border-pine"
 />
 </div>

 <div>
 <label className="block text-[11px] font-semibold text-ink-muted uppercase tracking-wider mb-1">
 Pesan
 </label>
 <textarea
 value={bulkMessageText}
 onChange={e => setBulkMessageText(e.target.value)}
 rows={3}
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-sm text-ink focus:outline-none focus:border-pine"
 />
 </div>

 <label className="flex items-start gap-2 text-[11px] text-ink-soft cursor-pointer">
 <input type="checkbox" checked={bulkOptIn} onChange={e => setBulkOptIn(e.target.checked)} className="mt-0.5 accent-pine" />
 <span>
 <strong>'''+OPTIN_LABEL+'''</strong> — mereka mendaftar atau meminta dihubungi nomor ini.
 Tanpa centang, preset broadcast memakai batas kontak baru yang lebih kecil.
 </span>
 </label>

 <button
 onClick={handleEnqueueBulk}
 disabled={sendingBulk || !bulkRecipientText.trim()}
 className="w-full py-2.5 bg-pine hover:bg-pine-soft disabled:opacity-50 text-surface rounded-lg font-semibold text-sm transition flex items-center justify-center gap-2"
 >
 {sendingBulk ? (
 <>
 <Loader2 size={15} className="animate-spin" /> Mengirim bulk...
 </>
 ) : (
 <>
 <Send size={15} /> Kirim Bulk ke {bulkRecipientText.split('\n').filter(l => l.trim()).length} nomor
 </>
 )}
 </button>
 </div>
 </div>
 )}
 {/* Modal Kustomisasi Parameter Anti-Ban */}
 {showConfigModal && (
 <div className="fixed inset-0 z-50 bg-ink/75 backdrop-blur-sm flex items-center justify-center p-4">
 <div className="bg-surface border border-line rounded-md w-full max-w-xl p-6 space-y-5 max-h-[90vh] overflow-y-auto">
 <div className="flex items-center justify-between pb-3 border-b border-line">
 <div className="flex items-center gap-2">
 <Settings2 size={18} className="text-honey" />
 <h3 className="font-bold text-ink text-sm">
 Kustomisasi Parameter Anti-Ban (Sesi: {selectedSession?.name})
 </h3>
 </div>
 <button
 type="button"
 onClick={() => setShowConfigModal(false)}
 className="text-ink-muted hover:text-surface transition text-sm"
 >
 ✕
 </button>
 </div>

 <form onSubmit={handleSaveCustomConfig} className="space-y-4 text-xs">
 {/* Seksi Pacing Rate Limiter */}
 <div className="bg-surface-sunken border border-line/80 rounded-md p-4 space-y-3">
 <div className="flex items-center justify-between border-b border-line pb-2">
 <span className="font-semibold text-ink">Layer 2: Pacing & Rate Limiter</span>
 <span className="text-[10px] text-pine font-mono">Pacing Mesin</span>
 </div>
 <div className="grid grid-cols-2 gap-3">
 <div>
 <label className="block text-ink-muted mb-1">Min Delay (detik)</label>
 <input
 type="number"
 step="0.1"
 min="0.5"
 max="60"
 value={customForm.minDelaySec}
 onChange={(e) => setCustomForm({ ...customForm, minDelaySec: parseFloat(e.target.value) || 1 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Jeda acak terendah antar-pesan</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Max Delay (detik)</label>
 <input
 type="number"
 step="0.1"
 min="1"
 max="120"
 value={customForm.maxDelaySec}
 onChange={(e) => setCustomForm({ ...customForm, maxDelaySec: parseFloat(e.target.value) || 2 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Jeda acak tertinggi antar-pesan</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Max Pesan / Menit</label>
 <input
 type="number"
 min="1"
 max="60"
 value={customForm.maxPerMinute}
 onChange={(e) => setCustomForm({ ...customForm, maxPerMinute: parseInt(e.target.value, 10) || 5 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Batas frekuensi dalam 60 detik</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Max Pesan / Jam</label>
 <input
 type="number"
 min="10"
 max="1000"
 value={customForm.maxPerHour}
 onChange={(e) => setCustomForm({ ...customForm, maxPerHour: parseInt(e.target.value, 10) || 100 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Batas kuota sliding window 1 jam</span>
 </div>
 </div>
 </div>

 {/* Seksi Kontak Baru & Jam Kirim */}
 <div className="bg-surface-sunken border border-line/80 rounded-md p-4 space-y-3">
 <span className="font-semibold text-ink">Kuota Harian, Kontak Baru & Jam Kirim</span>
 <div className="grid grid-cols-2 gap-3">
 <div>
 <label className="block text-ink-muted mb-1">Max Pesan / Hari</label>
 <input
 type="number"
 min="10"
 max="5000"
 value={customForm.maxPerDay}
 onChange={(e) => setCustomForm({ ...customForm, maxPerDay: parseInt(e.target.value, 10) || 0 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Total pesan blast per 24 jam</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Kontak Baru / Hari</label>
 <input
 type="number"
 min="0"
 max="1000"
 value={customForm.kontakBaruPerHari}
 onChange={(e) => setCustomForm({ ...customForm, kontakBaruPerHari: parseInt(e.target.value, 10) || 0 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Penerima yang belum pernah mengirim pesan</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Kontak Baru / Jam</label>
 <input
 type="number"
 min="0"
 max="200"
 value={customForm.kontakBaruPerJam}
 onChange={(e) => setCustomForm({ ...customForm, kontakBaruPerJam: parseInt(e.target.value, 10) || 0 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Dikali faktor umur & reputasi</span>
 </div>
 <div />
 <div>
 <label className="block text-ink-muted mb-1">Jam Kirim Mulai</label>
 <input
 type="number"
 min="0"
 max="23"
 value={customForm.jamMulai}
 onChange={(e) => setCustomForm({ ...customForm, jamMulai: parseInt(e.target.value, 10) || 0 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Jam lokal (WIB), inklusif</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Jam Kirim Selesai</label>
 <input
 type="number"
 min="0"
 max="24"
 value={customForm.jamSelesai}
 onChange={(e) => setCustomForm({ ...customForm, jamSelesai: parseInt(e.target.value, 10) || 0 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none"
 />
 <span className="text-[10px] text-ink-faint">Eksklusif; sama dengan mulai = tanpa batas</span>
 </div>
 </div>
 </div>

 {/* Seksi Reply Ratio Guard */}
 <div className="bg-surface-sunken border border-line/80 rounded-md p-4 space-y-3">
 <div className="flex items-center justify-between border-b border-line pb-2">
 <span className="font-semibold text-ink">Layer 7: Reply Ratio Guard</span>
 <label className="flex items-center gap-1.5 cursor-pointer text-xs">
 <input
 type="checkbox"
 checked={customForm.replyRatioEnabled}
 onChange={(e) => setCustomForm({ ...customForm, replyRatioEnabled: e.target.checked })}
 className="rounded border-line-strong text-pine focus:ring-0"
 />
 <span className={customForm.replyRatioEnabled ? 'text-pine' : 'text-ink-faint'}>
 {customForm.replyRatioEnabled ? 'Aktif' : 'Nonaktif (Mode Blast)'}
 </span>
 </label>
 </div>
 <div className="grid grid-cols-3 gap-3">
 <div>
 <label className="block text-ink-muted mb-1">Min Pesan Awal</label>
 <input
 type="number"
 disabled={!customForm.replyRatioEnabled}
 min="1"
 max="50"
 value={customForm.minMessagesBeforeEnforce}
 onChange={(e) => setCustomForm({ ...customForm, minMessagesBeforeEnforce: parseInt(e.target.value, 10) || 5 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none disabled:opacity-40"
 />
 <span className="text-[10px] text-ink-faint">Pesan terkirim sebelum rasio dicek</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Min Rasio Balasan (%)</label>
 <input
 type="number"
 disabled={!customForm.replyRatioEnabled}
 min="0"
 max="100"
 value={customForm.minRatioPercent}
 onChange={(e) => setCustomForm({ ...customForm, minRatioPercent: parseInt(e.target.value, 10) || 0 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none disabled:opacity-40"
 />
 <span className="text-[10px] text-ink-faint">Standar 10% (1 balasan per 10 kirim)</span>
 </div>
 <div>
 <label className="block text-ink-muted mb-1">Durasi Cooldown (jam)</label>
 <input
 type="number"
 disabled={!customForm.replyRatioEnabled}
 min="1"
 max="72"
 value={customForm.cooldownHours}
 onChange={(e) => setCustomForm({ ...customForm, cooldownHours: parseInt(e.target.value, 10) || 24 })}
 className="w-full bg-surface border border-line rounded-lg px-2.5 py-1.5 text-ink font-mono focus:border-pine focus:outline-none disabled:opacity-40"
 />
 <span className="text-[10px] text-ink-faint">Lama penghentian jika melanggar</span>
 </div>
 </div>
 </div>

 <div className="flex items-center justify-end gap-2 pt-2">
 <button
 type="button"
 onClick={() => setShowConfigModal(false)}
 className="px-4 py-2 rounded-lg bg-surface-alt hover:bg-surface-alt text-ink-soft font-medium transition"
 >
 Batal
 </button>
 <button
 type="submit"
 disabled={savingAntiBan}
 className="px-4 py-2 rounded-lg bg-pine hover:bg-pine-soft text-surface font-semibold transition flex items-center gap-1.5"
 >
 {savingAntiBan ? <Loader2 size={13} className="animate-spin" /> : null}
 Terapkan Parameter Kustom
 </button>
 </div>
 </form>
 </div>
 </div>
 )}

 {/* Toast auto-close */}
 <Toast toast={toast} onClose={() => setToast(null)} />
 </div>
 );
};