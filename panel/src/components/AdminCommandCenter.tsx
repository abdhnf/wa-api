import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Pause, Play, RefreshCw, Clock, Search, Filter, ChevronLeft, ChevronRight,
  Layers, Trash2, CheckCheck, ShieldAlert,
} from 'lucide-react';
import { type Session } from '../dummyData';
import {
  apiGetSessionMessages,
  apiGetMessageStats,
  apiPauseBatch,
  apiResumeBatch,
  apiClearBatch,
} from '../api';
import { QueueTable } from './QueueTable';
import { adaYangBerjalan, type BarisAntrean } from '../lib/antrean';
import { ConfirmDialog } from './ui/Modal';

interface AdminCommandCenterProps {
  sessions: Session[];
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

interface BatchActionState {
  batchId: string;
  action: 'pause' | 'resume' | 'clear';
}

/** Filter status → parameter `status` backend (boleh daftar dipisah koma). */
const FILTER_STATUS: { id: string; label: string; param?: string }[] = [
  { id: 'all', label: 'Semua status' },
  { id: 'active', label: 'Dalam antrean (queued, pending, pacing, sending)', param: 'queued,pending,pacing,sending' },
  { id: 'pacing', label: 'Sedang jeda (pacing)', param: 'pacing' },
  { id: 'sent', label: 'Terkirim ke server (sent)', param: 'sent' },
  { id: 'delivered', label: 'Sampai ke penerima (delivered)', param: 'delivered' },
  { id: 'read', label: 'Dibaca (read)', param: 'read' },
  { id: 'failed', label: 'Gagal (failed, nomor salah)', param: 'failed,invalid_number,not_registered' },
  { id: 'cancelled', label: 'Dibatalkan (cancelled)', param: 'cancelled' },
];

const sum = (by: Record<string, number> | undefined, keys: string[]) => keys.reduce((n, k) => n + (by?.[k] ?? 0), 0);

export const AdminCommandCenter: React.FC<AdminCommandCenterProps> = ({ sessions, showToast }) => {
  // `showToast` lewat ref: pemuat data tidak boleh bergantung pada identitas
  // prop, karena prop yang berubah tiap render + toast di jalur galat membentuk
  // siklus permintaan. Lihat catatan di `ChatbotPage`.
  const toastRef = useRef(showToast);
  useEffect(() => { toastRef.current = showToast; }, [showToast]);

  const [messages, setMessages] = useState<BarisAntrean[]>([]);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [stats, setStats] = useState<{ total: number; byStatus: Record<string, number> } | null>(null);

  // Filter
  const [selectedSessionId, setSelectedSessionId] = useState<string>('all');
  const [selectedStatus, setSelectedStatus] = useState<string>('all');
  const [batchFilter, setBatchFilter] = useState<string>('');
  const [phoneSearch, setPhoneSearch] = useState<string>('');

  // Paginasi
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);

  // Aksi batch
  const [actionLoading, setActionLoading] = useState(false);
  const [confirmModal, setConfirmModal] = useState<BatchActionState | null>(null);

  const fetchGlobalQueue = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiGetSessionMessages(selectedSessionId || 'all', {
        limit,
        offset: (page - 1) * limit,
        status: FILTER_STATUS.find((f) => f.id === selectedStatus)?.param,
        batchId: batchFilter.trim() || undefined,
        fields: 'lite',
      });
      if (res) {
        if (typeof res.total === 'number') setTotalCount(res.total);
        if (typeof res.serverNow === 'number') setServerOffsetMs(res.serverNow - Date.now());
        if (Array.isArray(res.messages)) {
          let list: BarisAntrean[] = res.messages;
          const q = phoneSearch.trim().toLowerCase();
          if (q) {
            list = list.filter((m) =>
              m.to?.includes(q) ||
              m.text?.toLowerCase().includes(q) ||
              m.batchId?.toLowerCase().includes(q),
            );
          }
          setMessages(list);
        }
      }
    } catch (err) {
      console.error('Command center fetch error:', err);
      toastRef.current('Gagal memuat antrean global', 'error');
    } finally {
      setLoading(false);
    }
  }, [selectedSessionId, selectedStatus, batchFilter, phoneSearch, page, limit]);

  // Angka kartu dari agregasi SQL (365 hari, semua sesi atau sesi terpilih),
  // bukan dari baris yang kebetulan tampil di halaman tabel.
  const fetchStats = useCallback(async () => {
    try {
      const r = await apiGetMessageStats({
        since: new Date(Date.now() - 365 * 86_400_000).toISOString(),
        groupBy: 'day',
        scope: 'all',
        sessionId: selectedSessionId !== 'all' ? selectedSessionId : undefined,
      });
      if (r && typeof r.total === 'number') setStats({ total: r.total, byStatus: r.byStatus ?? {} });
    } catch {
      // Kartu tetap menampilkan angka terakhir; tabel tidak ikut gagal.
    }
  }, [selectedSessionId]);

  useEffect(() => { fetchGlobalQueue(); }, [fetchGlobalQueue]);
  useEffect(() => { fetchStats(); }, [fetchStats]);

  // Sinkron otomatis: lebih sering saat ada pesan yang jedanya sedang berjalan.
  const berjalan = adaYangBerjalan(messages);
  useEffect(() => {
    if (!autoRefresh) return;
    const t = setInterval(fetchGlobalQueue, berjalan ? 2000 : 5000);
    return () => clearInterval(t);
  }, [autoRefresh, berjalan, fetchGlobalQueue]);
  useEffect(() => {
    if (!autoRefresh) return;
    const t = setInterval(fetchStats, 15000);
    return () => clearInterval(t);
  }, [autoRefresh, fetchStats]);

  const handleExecuteBatchAction = async () => {
    if (!confirmModal) return;
    const { batchId, action } = confirmModal;
    setActionLoading(true);
    try {
      if (action === 'pause') {
        await apiPauseBatch(batchId, 'Dijeda dari Admin Command Center');
        showToast(`Batch ${batchId} dijeda.`, 'success');
      } else if (action === 'resume') {
        await apiResumeBatch(batchId);
        showToast(`Batch ${batchId} dilanjutkan.`, 'success');
      } else {
        await apiClearBatch(batchId, 'Dibatalkan oleh Administrator');
        showToast(`Sisa antrean batch ${batchId} dibatalkan.`, 'success');
      }
      setConfirmModal(null);
      await Promise.all([fetchGlobalQueue(), fetchStats()]);
    } catch (err: any) {
      showToast(err?.message || `Gagal menjalankan aksi ${action} pada batch`, 'error');
    } finally {
      setActionLoading(false);
    }
  };

  const totalPages = Math.ceil(totalCount / limit) || 1;
  const adaFilter = selectedSessionId !== 'all' || selectedStatus !== 'all' || Boolean(batchFilter) || Boolean(phoneSearch);
  const by = stats?.byStatus;
  const namaSesiFilter = selectedSessionId === 'all' ? 'semua sesi' : (sessions.find((s) => s.id === selectedSessionId)?.name ?? selectedSessionId);
  const sesiLookup = useCallback((id: string) => {
    const s = sessions.find((x) => x.id === id);
    return s ? { name: s.name, phone: s.phone } : undefined;
  }, [sessions]);

  const kartu = [
    { label: 'Total pesan', nilai: stats?.total, Icon: Layers, warna: 'text-ink-soft', garis: 'border-line' },
    { label: 'Dalam antrean', nilai: sum(by, ['queued', 'pending', 'pacing', 'sending']), Icon: Clock, warna: 'text-honey-deep', garis: 'border-honey-line/50' },
    { label: 'Terkirim', nilai: sum(by, ['sent', 'delivered', 'read']), Icon: CheckCheck, warna: 'text-pine', garis: 'border-pine-line/50' },
    { label: 'Gagal & batal', nilai: sum(by, ['failed', 'invalid_number', 'not_registered', 'cancelled']), Icon: ShieldAlert, warna: 'text-clay', garis: 'border-clay-line/50' },
  ];

  const inputCls = 'w-full h-9 px-2.5 text-xs rounded-lg bg-surface border border-line text-ink focus:outline-none focus:border-pine';
  const tombolBatch = 'inline-flex items-center justify-center w-7 h-7 rounded-md border transition cursor-pointer';

  const aksiBatch = (m: BarisAntrean) => {
    if (!m.batchId) return <span className="text-[10px] text-ink-faint">-</span>;
    const id = m.batchId;
    return (
      <div className="inline-flex items-center gap-1 justify-end">
        <button type="button" onClick={() => setConfirmModal({ batchId: id, action: 'pause' })}
          className={`${tombolBatch} border-line text-ink-muted hover:text-honey-deep hover:border-honey-line hover:bg-honey-wash/50`}
          title={`Jeda batch ${id}`} aria-label={`Jeda batch ${id}`}>
          <Pause size={13} />
        </button>
        <button type="button" onClick={() => setConfirmModal({ batchId: id, action: 'resume' })}
          className={`${tombolBatch} border-line text-ink-muted hover:text-pine hover:border-pine-line hover:bg-pine-wash/50`}
          title={`Lanjutkan batch ${id}`} aria-label={`Lanjutkan batch ${id}`}>
          <Play size={13} />
        </button>
        <button type="button" onClick={() => setConfirmModal({ batchId: id, action: 'clear' })}
          className={`${tombolBatch} border-line text-ink-muted hover:text-clay hover:border-clay-line hover:bg-clay-wash/50`}
          title={`Batalkan sisa batch ${id}`} aria-label={`Batalkan sisa batch ${id}`}>
          <Trash2 size={13} />
        </button>
      </div>
    );
  };

  return (
    <div className="space-y-5 sm:space-y-6">
      {/* Judul */}
      <div className="bg-surface border border-line rounded-md p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-md bg-pine-wash text-pine border border-pine-line/60 flex items-center justify-center shrink-0">
            <Layers className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-bold text-ink">Command Center</h2>
            <p className="text-xs text-ink-muted">
              Antrean pesan dari semua sesi dan kendali batch (jeda, lanjutkan, batalkan).
            </p>
          </div>
        </div>
        <div className="grid grid-cols-2 sm:flex gap-2">
          <button
            type="button"
            onClick={() => setAutoRefresh(!autoRefresh)}
            aria-pressed={autoRefresh}
            className={`inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-semibold border whitespace-nowrap transition cursor-pointer ${
              autoRefresh ? 'bg-pine-wash text-pine border-pine-line/60' : 'bg-surface-sunken border-line text-ink-muted hover:text-ink'
            }`}
          >
            <span className={`w-2 h-2 rounded-full ${autoRefresh ? 'bg-pine animate-pulse' : 'bg-line-strong'}`} aria-hidden />
            {autoRefresh ? 'Otomatis aktif' : 'Otomatis mati'}
          </button>
          <button
            type="button"
            onClick={() => { fetchGlobalQueue(); fetchStats(); }}
            disabled={loading}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md text-xs font-semibold border border-line text-ink-soft bg-surface-sunken hover:bg-surface-alt whitespace-nowrap transition disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Muat ulang
          </button>
        </div>
      </div>

      {/* Ringkasan */}
      <div className="space-y-1.5">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          {kartu.map(({ label, nilai, Icon, warna, garis }) => (
            <div key={label} className={`bg-surface border ${garis} rounded-md p-3.5 sm:p-4 min-w-0`}>
              <span className={`text-[11px] font-semibold uppercase tracking-wide flex items-center gap-1.5 ${warna}`}>
                <Icon size={13} className="shrink-0" />
                <span className="truncate">{label}</span>
              </span>
              <div className="text-2xl sm:text-3xl font-extrabold font-mono text-ink mt-1.5">
                {nilai === undefined ? '-' : nilai.toLocaleString('id-ID')}
              </div>
            </div>
          ))}
        </div>
        <p className="text-[11px] text-ink-faint">Dihitung dari pesan 365 hari terakhir, {namaSesiFilter}.</p>
      </div>

      {/* Filter */}
      <section className="bg-surface border border-line rounded-md p-3.5 sm:p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-ink flex items-center gap-1.5">
            <Filter size={13} className="text-pine" />
            Filter
          </h3>
          {adaFilter && (
            <button
              type="button"
              onClick={() => {
                setSelectedSessionId('all');
                setSelectedStatus('all');
                setBatchFilter('');
                setPhoneSearch('');
                setPage(1);
              }}
              className="text-[11px] text-pine hover:underline font-medium cursor-pointer"
            >
              Reset filter
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          <label className="block min-w-0">
            <span className="block text-[11px] font-semibold text-ink-muted mb-1">Sesi</span>
            <select
              value={selectedSessionId}
              onChange={(e) => { setSelectedSessionId(e.target.value); setPage(1); }}
              className={`${inputCls} cursor-pointer`}
            >
              <option value="all">Semua sesi ({sessions.length})</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>{s.name}{s.phone ? ` (+${s.phone})` : ''}</option>
              ))}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="block text-[11px] font-semibold text-ink-muted mb-1">Status</span>
            <select
              value={selectedStatus}
              onChange={(e) => { setSelectedStatus(e.target.value); setPage(1); }}
              className={`${inputCls} cursor-pointer`}
            >
              {FILTER_STATUS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            </select>
          </label>

          <label className="block min-w-0">
            <span className="block text-[11px] font-semibold text-ink-muted mb-1">Batch ID</span>
            <input
              type="text"
              placeholder="mis. cmp_xxx"
              value={batchFilter}
              onChange={(e) => { setBatchFilter(e.target.value); setPage(1); }}
              className={`${inputCls} font-mono`}
            />
          </label>

          <label className="block min-w-0">
            <span className="block text-[11px] font-semibold text-ink-muted mb-1">Cari di halaman ini</span>
            <span className="relative block">
              <input
                type="text"
                placeholder="Nomor, teks, atau batch"
                value={phoneSearch}
                onChange={(e) => { setPhoneSearch(e.target.value); setPage(1); }}
                className={`${inputCls} pl-8`}
              />
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint" />
            </span>
          </label>
        </div>
      </section>

      {/* Tabel antrean */}
      <section className="bg-surface border border-line rounded-md overflow-hidden">
        <div className="p-3.5 sm:p-4 border-b border-line flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-bold text-ink flex items-center gap-2">
              <Layers size={14} className="text-pine shrink-0" />
              Antrean semua sesi
              <span className="text-[10px] font-mono font-normal px-2 py-0.5 rounded-full bg-surface-sunken border border-line text-ink-muted">
                {totalCount.toLocaleString('id-ID')} pesan
              </span>
            </h3>
            <p className="text-[11px] text-ink-muted mt-0.5">Klik chip batch untuk menampilkan batch itu saja.</p>
          </div>
          <label className="flex items-center gap-1.5 text-[11px] text-ink-muted self-end sm:self-auto">
            <span className="whitespace-nowrap">Per halaman</span>
            <select
              value={limit}
              onChange={(e) => { setLimit(Number(e.target.value)); setPage(1); }}
              className="h-8 px-2 text-xs rounded-md bg-surface-alt border border-line text-ink font-medium focus:outline-none focus:border-pine cursor-pointer"
            >
              {[10, 25, 50, 100].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>

        <QueueTable
          rows={messages}
          serverOffsetMs={serverOffsetMs}
          sesi={sesiLookup}
          onBatchClick={(id) => { setBatchFilter(id); setPage(1); }}
          aksi={aksiBatch}
          aksiLabel="Kendali batch"
          kosong={
            <div className="space-y-1">
              <p className="font-semibold text-ink">{loading ? 'Memuat antrean...' : 'Tidak ada pesan yang sesuai filter'}</p>
              {!loading && <p className="text-[11px]">Ubah filter sesi, status, atau batch di atas.</p>}
            </div>
          }
        />

        {/* Paginasi */}
        <div className="p-3 sm:p-3.5 border-t border-line flex flex-col sm:flex-row items-center justify-between gap-3 text-xs bg-surface-sunken/40">
          <div className="text-ink-muted text-[11px] text-center sm:text-left">
            Menampilkan{' '}
            <strong className="text-ink font-mono">{totalCount === 0 ? 0 : (page - 1) * limit + 1}</strong>
            –
            <strong className="text-ink font-mono">{Math.min(page * limit, totalCount)}</strong>{' '}
            dari <strong className="text-ink font-mono">{totalCount.toLocaleString('id-ID')}</strong> pesan
          </div>
          <div className="flex items-center justify-between sm:justify-end gap-2 w-full sm:w-auto">
            <button
              type="button"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center justify-center gap-1 h-9 px-3 rounded-lg bg-surface border border-line text-ink-muted hover:text-ink disabled:opacity-40 disabled:pointer-events-none transition text-xs font-medium cursor-pointer"
            >
              <ChevronLeft size={13} />
              <span>Sebelumnya</span>
            </button>
            <span className="px-3 py-1 text-xs font-mono font-semibold text-ink bg-surface-alt/60 rounded-md border border-line/60">
              {page} / {totalPages}
            </span>
            <button
              type="button"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="inline-flex items-center justify-center gap-1 h-9 px-3 rounded-lg bg-surface border border-line text-ink-muted hover:text-ink disabled:opacity-40 disabled:pointer-events-none transition text-xs font-medium cursor-pointer"
            >
              <span>Berikutnya</span>
              <ChevronRight size={13} />
            </button>
          </div>
        </div>
      </section>

      <ConfirmDialog
        open={confirmModal !== null}
        variant={confirmModal?.action === 'clear' ? 'danger' : 'warning'}
        title={
          confirmModal?.action === 'clear' ? 'Batalkan sisa batch?'
            : confirmModal?.action === 'pause' ? 'Jeda batch?'
              : 'Lanjutkan batch?'
        }
        message={
          confirmModal?.action === 'clear'
            ? <>Semua pesan batch <strong className="font-mono">{confirmModal?.batchId}</strong> yang belum terkirim dibatalkan. Pesan yang sudah terkirim tidak terpengaruh.</>
            : confirmModal?.action === 'pause'
              ? <>Pengiriman batch <strong className="font-mono">{confirmModal?.batchId}</strong> ditahan. Pesan lain di sesi yang sama tetap jalan.</>
              : <>Pengiriman batch <strong className="font-mono">{confirmModal?.batchId}</strong> dilanjutkan. Aturan anti-ban tetap berlaku.</>
        }
        confirmLabel={confirmModal?.action === 'clear' ? 'Ya, batalkan' : confirmModal?.action === 'pause' ? 'Ya, jeda' : 'Ya, lanjutkan'}
        busy={actionLoading}
        onConfirm={handleExecuteBatchAction}
        onCancel={() => setConfirmModal(null)}
      />
    </div>
  );
};
