import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Webhook, Plus, Trash2, Send, RefreshCw, Loader2, CheckCircle2,
  XCircle, Clock, AlertTriangle, Copy, Check, KeyRound, Pencil, History, ChevronRight,
} from 'lucide-react';
import {
  apiGetWebhooks, apiCreateWebhook, apiDeleteWebhook, apiUpdateWebhook,
  apiTestWebhook, apiGetWebhookDeliveries, apiRetryWebhookDelivery,
  apiRotateWebhookSecret, apiGetSessions, type WebhookMatchType,
} from '../api';
import { Modal, ConfirmDialog } from './ui/Modal';
import { salinTeks } from '../lib/salin';

interface WebhookItem {
  id: string;
  url: string;
  events: string[];
  /** Sudah disamarkan server; nilai asli hanya muncul sekali saat dibuat. */
  secret: string;
  status: 'active' | 'disabled';
  sessionId?: string | null;
  chatTypes?: string[] | null;
  matchType?: 'exact' | 'contains' | 'keyword' | 'regex' | null;
  matchValue?: string | null;
  lastSuccessAt?: string | null;
  failureCount?: number;
}

interface DeliveryItem {
  id: string;
  event: string;
  status: 'pending' | 'success' | 'failed';
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  /** Body yang benar-benar dikirim. Disimpan server, jadi bisa diperiksa ulang. */
  payload?: string;
  /** Kunci idempotensi yang dikirim di header, untuk dicocokkan dengan log penerima. */
  idempotencyKey?: string | null;
}

const SEMUA_EVENT = ['message.received', 'message.status', 'session.status', 'queue.stalled', 'queue.moved'];

/**
 * Waktu dari server ke jam lokal.
 *
 * Kolom waktu webhook disimpan SQLite sebagai `YYYY-MM-DD HH:MM:SS` UTC tanpa
 * penanda zona. Dulu ditampilkan mentah, sehingga "sukses terakhir 10:07"
 * sebenarnya 17:07 WIB — operator membaca integrasi yang sehat sebagai mati
 * tujuh jam.
 */
function fmtWaktu(s: string | null | undefined): string {
  if (!s) return '—';
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * Rapikan body JSON untuk ditampilkan.
 *
 * Body yang tersimpan adalah string apa adanya. Kalau bukan JSON yang sah
 * (misalnya terpotong), tampilkan mentahnya — lebih baik daripada kosong.
 * String kosong berarti body sudah dibersihkan sesuai masa simpan, bukan
 * "tidak pernah ada".
 */
function formatPayload(payload: string | undefined): string {
  if (!payload) return '(body sudah dibersihkan sesuai masa simpan)';
  try {
    return JSON.stringify(JSON.parse(payload), null, 2);
  } catch {
    return payload;
  }
}

const JENIS_CHAT: Array<{ value: string; label: string; hint: string }> = [
  { value: 'private', label: 'Chat pribadi', hint: 'pesan dari nomor pelanggan' },
  { value: 'group', label: 'Grup', hint: 'pesan dari grup WhatsApp' },
  { value: 'broadcast', label: 'Status/broadcast', hint: 'pesan status @broadcast' },
];

/**
 * Pilihan filter isi pesan.
 *
 * Istilahnya sengaja sama dengan aturan chatbot — `exact`, `contains`,
 * `keyword`, `regex` — supaya aturan yang sudah terbukti di chatbot bisa
 * dipindahkan ke sini tanpa menerjemahkan apa pun.
 */
const FILTER_PESAN: Array<{ value: string; label: string; hint: string; contoh: string }> = [
  { value: '', label: 'Tanpa filter', hint: 'semua pesan diteruskan', contoh: '' },
  { value: 'exact', label: 'Sama persis', hint: 'seluruh teks harus sama', contoh: 'menu' },
  { value: 'contains', label: 'Mengandung', hint: 'teks memuat rangkaian ini', contoh: 'harga' },
  { value: 'keyword', label: 'Kata kunci', hint: 'pisahkan dengan koma, salah satu cocok', contoh: 'harga,ongkir,stok' },
  { value: 'regex', label: 'Regex', hint: 'pola lanjutan, tidak peka huruf besar', contoh: '^(pesan|order)\\s+\\d+' },
];

const formKosong: {
  url: string;
  events: string[];
  sessionId: string;
  chatTypes: string[];
  matchType: PilihanFilter;
  matchValue: string;
} = {
  url: '',
  events: ['message.received'],
  sessionId: '',
  chatTypes: ['private'],
  matchType: '',
  matchValue: '',
};

interface Props {
  showToast: (msg: string, type: 'success' | 'error' | 'info') => void;
}

/** Nilai `<select>` filter. String kosong = tanpa filter; cast ke tipe API di satu titik. */
type PilihanFilter = '' | WebhookMatchType;

/**
 * Halaman Webhook.
 *
 * Tiga hal yang membuat integrasi bisa dipercaya ditampilkan di sini:
 * konfigurasi, hasil uji kirim, dan riwayat percobaan. Sebelum halaman ini ada,
 * endpoint `/webhooks` hanya menyimpan konfigurasi dan tidak pernah mengirim
 * apa pun.
 */
export const WebhooksPage: React.FC<Props> = ({ showToast }) => {
  /**
   * `showToast` disimpan di ref supaya pemuat data tidak bergantung pada
   * identitas prop. Lihat catatan lengkap di `ChatbotPage`: prop yang berubah
   * identitas + pemanggilan toast di jalur galat membentuk loop permintaan.
   */
  const toastRef = useRef(showToast);
  useEffect(() => { toastRef.current = showToast; }, [showToast]);

  const [hooks, setHooks] = useState<WebhookItem[]>([]);
  const [sessions, setSessions] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  // Formulir: satu state untuk tambah dan ubah. `editId` null = menambah.
  const [formOpen, setFormOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState({ ...formKosong });
  const [hapusTarget, setHapusTarget] = useState<WebhookItem | null>(null);
  const [rotasiTarget, setRotasiTarget] = useState<WebhookItem | null>(null);

  const [secretBaru, setSecretBaru] = useState<string | null>(null);
  const [disalin, setDisalin] = useState(false);

  const [aktif, setAktif] = useState<WebhookItem | null>(null);
  // Webhook yang dialog detailnya terbuka.
  const [detailId, setDetailId] = useState<string | null>(null);
  const [deliveries, setDeliveries] = useState<DeliveryItem[]>([]);
  const [memuatRiwayat, setMemuatRiwayat] = useState(false);
  const [payloadLihat, setPayloadLihat] = useState<DeliveryItem | null>(null);

  /**
   * Dua tab, mengikuti pola sub-tab di halaman Monitor.
   *
   * Riwayat dipisah dari daftar karena keduanya menjawab pertanyaan berbeda:
   * daftar menjawab "endpoint mana yang aktif", riwayat menjawab "kenapa
   * kiriman ini gagal". Menyatukannya membuat satu halaman berisi dua tabel
   * yang saling mendorong ke bawah.
   */
  const [tab, setTab] = useState<'webhook' | 'riwayat'>('webhook');

  const muat = useCallback(async () => {
    setLoading(true);
    try {
      const [res, sesi] = await Promise.all([apiGetWebhooks(), apiGetSessions()]);
      setHooks(res?.webhooks || []);
      setSessions(sesi || []);
    } catch (err: any) {
      toastRef.current(err?.message || 'Gagal memuat webhook', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void muat(); }, [muat]);

  const muatRiwayat = useCallback(async (hook: WebhookItem) => {
    setMemuatRiwayat(true);
    try {
      const res = await apiGetWebhookDeliveries(hook.id, { limit: 25 });
      setDeliveries(res?.deliveries || []);
    } catch (err: any) {
      toastRef.current(err?.message || 'Gagal memuat riwayat', 'error');
    } finally {
      setMemuatRiwayat(false);
    }
  }, []);

  const bukaRiwayat = (hook: WebhookItem) => {
    setAktif(hook);
    setTab('riwayat');
    void muatRiwayat(hook);
  };

  /** Pilih webhook dari dropdown di tab Riwayat. */
  const pilihRiwayat = (id: string) => {
    const hook = hooks.find((h) => h.id === id) || null;
    setAktif(hook);
    if (hook) void muatRiwayat(hook);
    else setDeliveries([]);
  };

  const bukaFormTambah = () => {
    setEditId(null);
    setForm({ ...formKosong });
    setFormOpen(true);
  };

  const bukaFormUbah = (hook: WebhookItem) => {
    setEditId(hook.id);
    setForm({
      url: hook.url,
      events: [...hook.events],
      sessionId: hook.sessionId || '',
      chatTypes: hook.chatTypes && hook.chatTypes.length ? [...hook.chatTypes] : ['private'],
      matchType: hook.matchType || '',
      matchValue: hook.matchValue || '',
    });
    setFormOpen(true);
  };

  const simpan = async () => {
    if (!form.url.trim()) return showToast('URL wajib diisi', 'error');
    if (form.events.length === 0) return showToast('Pilih minimal satu event', 'error');
    if (form.chatTypes.length === 0) return showToast('Pilih minimal satu jenis chat', 'error');
    // Setengah filter lebih berbahaya daripada tidak ada filter: tanpa nilai,
    // operator mengira pesannya sudah tersaring padahal semuanya lolos.
    if (form.matchType && !form.matchValue.trim()) {
      return showToast('Isi nilai filter, atau pilih "Tanpa filter"', 'error');
    }

    setBusy('simpan');
    try {
      if (editId) {
        await apiUpdateWebhook(editId, {
          url: form.url.trim(),
          events: form.events,
          sessionId: form.sessionId || null,
          chatTypes: form.chatTypes,
          // `null` eksplisit melepas filter; tanpa ini filter lama bertahan
          // meskipun operator sudah memilih "Tanpa filter".
          matchType: form.matchType || null,
          matchValue: form.matchType ? form.matchValue.trim() : null,
        });
        showToast('Webhook diperbarui', 'success');
      } else {
        const res = await apiCreateWebhook(form.url.trim(), form.events, {
          sessionId: form.sessionId || null,
          chatTypes: form.chatTypes,
          matchType: form.matchType || null,
          matchValue: form.matchType ? form.matchValue.trim() : null,
        });
        // Secret hanya dikembalikan sekali saat pendaftaran. Disimpan di state
        // supaya operator sempat menyalinnya sebelum menutup dialog.
        setSecretBaru(res?.secret || null);
        showToast('Webhook terdaftar', 'success');
      }
      setFormOpen(false);
      setEditId(null);
      setForm({ ...formKosong });
      await muat();
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan webhook', 'error');
    } finally {
      setBusy(null);
    }
  };

  const uji = async (hook: WebhookItem) => {
    setBusy(hook.id);
    try {
      const res = await apiTestWebhook(hook.id);
      if (res?.success) {
        showToast(`Berhasil (HTTP ${res.statusCode}, ${res.durationMs}ms)`, 'success');
      } else {
        showToast(`Gagal: ${res?.error || `HTTP ${res?.statusCode}`}`, 'error');
      }
      if (aktif?.id === hook.id) void muatRiwayat(hook);
    } catch (err: any) {
      showToast(err?.message || 'Uji kirim gagal', 'error');
    } finally {
      setBusy(null);
    }
  };

  const ubahStatus = async (hook: WebhookItem) => {
    setBusy(hook.id);
    try {
      await apiUpdateWebhook(hook.id, { status: hook.status === 'active' ? 'disabled' : 'active' });
      await muat();
      showToast(hook.status === 'active' ? 'Webhook dinonaktifkan' : 'Webhook diaktifkan', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Gagal mengubah status', 'error');
    } finally {
      setBusy(null);
    }
  };

  const konfirmasiHapus = async () => {
    if (!hapusTarget) return;
    setBusy(hapusTarget.id);
    try {
      await apiDeleteWebhook(hapusTarget.id);
      if (aktif?.id === hapusTarget.id) setAktif(null);
      if (detailId === hapusTarget.id) setDetailId(null);
      setHapusTarget(null);
      await muat();
      showToast('Webhook dihapus', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Gagal menghapus', 'error');
    } finally {
      setBusy(null);
    }
  };

  /**
   * Ganti secret untuk webhook yang sudah ada.
   *
   * Diperlukan karena secret hanya bisa dibaca sekali — webhook yang dibuat
   * sebelum salinannya disimpan tidak punya jalan lain selain didaftar ulang,
   * yang ikut menghapus riwayat pengirimannya.
   */
  const konfirmasiRotasi = async () => {
    if (!rotasiTarget) return;
    setBusy(rotasiTarget.id);
    try {
      const res = await apiRotateWebhookSecret(rotasiTarget.id);
      setSecretBaru(res?.secret || null);
      setRotasiTarget(null);
      await muat();
      showToast('Secret diganti. Salin nilainya sekarang', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Gagal mengganti secret', 'error');
    } finally {
      setBusy(null);
    }
  };

  const salinSecret = async () => {
    if (!secretBaru) return;
    if (await salinTeks(secretBaru)) {
      setDisalin(true);
      setTimeout(() => setDisalin(false), 2000);
    } else {
      showToast('Gagal menyalin. Salin manual dari kotak di atas', 'error');
    }
  };

  const statusIkon = (s: DeliveryItem['status']) => {
    if (s === 'success') return <CheckCircle2 className="w-3.5 h-3.5 text-pine" />;
    if (s === 'failed') return <XCircle className="w-3.5 h-3.5 text-clay" />;
    return <Clock className="w-3.5 h-3.5 text-honey-deep" />;
  };
  const LABEL_STATUS: Record<DeliveryItem['status'], string> = { success: 'Terkirim', failed: 'Gagal', pending: 'Menunggu' };

  const namaSesi = (id: string) => sessions.find((s) => s.id === id)?.name || id;

  /** Label pendek untuk jenis filter, dipakai di badge daftar. */
  const labelFilter = (tipe: string) => FILTER_PESAN.find((f) => f.value === tipe)?.label || tipe;

  const ulangiPengiriman = async (d: DeliveryItem) => {
    try {
      await apiRetryWebhookDelivery(d.id);
      showToast('Dimasukkan kembali ke antrean', 'success');
      const hook = aktif;
      if (hook) setTimeout(() => void muatRiwayat(hook), 1500);
    } catch (err: any) {
      showToast(err?.message || 'Gagal mengulang', 'error');
    }
  };

  /**
   * Aksi "ulangi" untuk satu pengiriman.
   *
   * Tombolnya hanya muncul bila body-nya masih ada. Setelah masa simpan lewat,
   * body dibersihkan dan mengulang akan mengirim string kosong ke penerima.
   * Server menolaknya dengan 409, tetapi menyembunyikan tombolnya lebih jujur
   * daripada menawarkan aksi yang pasti gagal.
   */
  const tombolUlangi = (d: DeliveryItem) => {
    if (d.status !== 'failed') return null;
    if (!d.payload) {
      return (
        <span className="text-ink-soft" title="Body sudah dibersihkan sesuai masa simpan">
          body dibersihkan
        </span>
      );
    }
    return (
      <button onClick={() => void ulangiPengiriman(d)} className="underline">
        ulangi
      </button>
    );
  };

  const tindakanDetail = (aksi: 'ubah' | 'uji' | 'riwayat' | 'secret', hook: WebhookItem) => {
    if (aksi === 'ubah') bukaFormUbah(hook);
    else if (aksi === 'uji') void uji(hook);
    else if (aksi === 'secret') setRotasiTarget(hook);
    else { setDetailId(null); bukaRiwayat(hook); }
  };

  // Status per webhook untuk ringkasan kepala halaman.
  const jumlahAktif = hooks.filter((h) => h.status === 'active').length;
  const jumlahGagal = hooks.filter((h) => h.status === 'active' && (h.failureCount ?? 0) > 0).length;
  const detail = detailId ? hooks.find((h) => h.id === detailId) ?? null : null;
  const adaDialogLain = formOpen || Boolean(hapusTarget) || Boolean(rotasiTarget);

  const th = 'px-2.5 py-2.5 font-semibold';
  const td = 'px-2.5 py-2.5 align-middle';

  return (
    <div className="space-y-6 wa-page">
      {/* Kepala halaman: pola yang sama dengan Sessions, Users, Chatbot. */}
      <div className="bg-surface border border-line rounded-md">
        <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-md bg-pine-wash text-pine border border-pine-line/60 flex items-center justify-center shrink-0">
              <Webhook className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-ink">Webhook</h2>
              <p className="text-xs text-ink-muted">
                Kirim event ke aplikasi lain. Setiap kiriman ditandatangani HMAC-SHA256 dan dicoba ulang bila gagal.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 sm:shrink-0">
            <button
              type="button"
              onClick={() => void muat()}
              disabled={loading}
              className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-ink-soft bg-surface-sunken hover:bg-surface-alt rounded-md border border-line transition disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>{loading ? 'Memuat…' : 'Muat ulang'}</span>
            </button>
            <button
              type="button"
              onClick={bukaFormTambah}
              className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-pine hover:bg-pine-soft rounded-md transition"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Tambah webhook</span>
            </button>
          </div>
        </div>
        <dl className="grid grid-cols-3 border-t border-line divide-x divide-line text-center sm:text-left">
          <div className="px-3 sm:px-5 py-2.5">
            <dt className="text-[11px] text-ink-muted">Aktif</dt>
            <dd className="text-sm font-bold text-ink tabular-nums">{jumlahAktif}<span className="text-xs font-normal text-ink-muted"> / {hooks.length}</span></dd>
          </div>
          <div className="px-3 sm:px-5 py-2.5">
            <dt className="text-[11px] text-ink-muted">Sedang gagal</dt>
            <dd className={`text-sm font-bold tabular-nums ${jumlahGagal ? 'text-clay' : 'text-ink'}`}>{jumlahGagal}</dd>
          </div>
          <div className="px-3 sm:px-5 py-2.5">
            <dt className="text-[11px] text-ink-muted">Sukses terakhir</dt>
            <dd className="text-sm font-bold text-ink tabular-nums truncate">{fmtWaktu(hooks.map((h) => h.lastSuccessAt).filter(Boolean).sort().at(-1))}</dd>
          </div>
        </dl>
      </div>

      <div className="flex gap-1.5 overflow-x-auto overscroll-x-contain -mx-1 px-1 pb-0.5" role="tablist" aria-label="Bagian webhook">
        {([['webhook', 'Endpoint', hooks.length], ['riwayat', 'Riwayat pengiriman', undefined]] as const).map(([id, label, jumlah]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => {
              setTab(id);
              // Buka riwayat tanpa pilihan: pakai webhook pertama supaya tabelnya
              // tidak kosong hanya karena operator belum memilih apa pun.
              if (id === 'riwayat' && !aktif && hooks.length > 0) pilihRiwayat(hooks[0].id);
            }}
            className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-xs font-semibold transition ${
              tab === id ? 'bg-ink text-surface border-ink' : 'bg-surface text-ink-soft border-line hover:border-line-strong'
            }`}
          >
            {id === 'riwayat' && <History className="w-3.5 h-3.5" />}
            {label}
            {jumlah !== undefined && (
              <span className={`min-w-5 px-1 rounded-sm text-[10px] font-mono tabular-nums text-center ${tab === id ? 'bg-surface/20' : 'bg-surface-alt text-ink-muted'}`}>{jumlah}</span>
            )}
          </button>
        ))}
      </div>

      {secretBaru && (
        <div className="rounded-md border border-honey-line bg-honey-wash p-4 space-y-2">
          <div className="flex items-center gap-2 text-honey-deep font-medium text-sm">
            <AlertTriangle className="w-4 h-4" /> Simpan secret ini sekarang
          </div>
          <p className="text-xs text-honey-deep/80">
            Nilainya tidak akan ditampilkan lagi. Penerima memakainya untuk memverifikasi tanda tangan.
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 text-xs bg-surface border border-honey-line rounded px-2 py-1.5 break-all">
              {secretBaru}
            </code>
            <button type="button" onClick={() => void salinSecret()} className="inline-flex items-center gap-1.5 px-3 h-9 rounded-md border border-line bg-surface text-sm shrink-0">
              {disalin ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              {disalin ? 'Tersalin' : 'Salin'}
            </button>
          </div>
          <button type="button" onClick={() => setSecretBaru(null)} className="text-xs text-honey-deep underline">
            Saya sudah menyimpannya
          </button>
        </div>
      )}

      {tab === 'webhook' && (
        <div className="bg-surface border border-line rounded-md overflow-hidden">
          {loading && hooks.length === 0 ? (
            <div className="p-4 space-y-2" aria-busy="true" aria-label="Memuat webhook">
              {[0, 1, 2].map((i) => <div key={i} className="h-11 rounded-md bg-surface-alt/60 animate-pulse" />)}
            </div>
          ) : hooks.length === 0 ? (
            <div className="p-10 text-center">
              <Webhook className="mx-auto text-ink-faint mb-3" size={32} />
              <p className="text-sm font-semibold text-ink-soft">Belum ada webhook</p>
              <p className="text-xs text-ink-faint mt-1">Tambahkan satu untuk mulai menerima event pesan dan status.</p>
            </div>
          ) : (
            <div className="relative overflow-x-auto overscroll-x-contain">
              <table className="w-full text-left text-xs min-w-[880px]">
                <thead className="bg-surface-sunken text-ink-muted text-[11px] whitespace-nowrap border-b border-line">
                  <tr>
                    <th className={`${th} sticky left-0 z-10 bg-surface-sunken`}>Endpoint</th>
                    <th className={th}>Event</th>
                    <th className={th}>Cakupan</th>
                    <th className={th}>Kesehatan</th>
                    <th className={th}>Status</th>
                    <th className={`${th} text-right`}><span className="sr-only">Aksi</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {hooks.map((hook) => {
                    const gagal = hook.failureCount ?? 0;
                    return (
                      <tr key={hook.id} onClick={() => setDetailId(hook.id)} className={`group cursor-pointer transition-colors hover:bg-surface-alt ${hook.status === 'active' ? '' : 'text-ink-muted'}`}>
                        <td className={`${td} sticky left-0 z-[1] bg-surface group-hover:bg-surface-alt transition-colors shadow-[4px_0_6px_-4px_rgba(0,0,0,0.18)] md:shadow-none`}>
                          <code className={`block max-w-[150px] sm:max-w-[260px] truncate font-mono text-[11px] ${hook.status === 'active' ? 'text-ink' : 'text-ink-muted'}`} title={hook.url}>{hook.url}</code>
                          <span className="block text-[10px] text-ink-faint font-mono">secret {hook.secret}</span>
                        </td>
                        <td className={td}>
                          <div className="flex flex-col gap-0.5">
                            {hook.events.map((e) => <code key={e} className="text-[10px] text-ink-soft whitespace-nowrap">{e}</code>)}
                          </div>
                        </td>
                        <td className={td}>
                          <span className="block whitespace-nowrap text-ink-soft">{hook.sessionId ? namaSesi(hook.sessionId) : 'Semua nomor'}</span>
                          <span className="block text-[10px] text-ink-muted whitespace-nowrap">
                            {(hook.chatTypes && hook.chatTypes.length ? hook.chatTypes : ['private']).map((c) => JENIS_CHAT.find((j) => j.value === c)?.label ?? c).join(', ')}
                          </span>
                          {hook.matchType && hook.matchValue ? (
                            <span className="inline-block mt-0.5 max-w-[180px] truncate align-bottom text-[10px] px-1 rounded-sm bg-honey-wash text-honey-deep border border-honey-line/60" title={`${labelFilter(hook.matchType)}: ${hook.matchValue}`}>
                              {labelFilter(hook.matchType)}: <code className="font-mono">{hook.matchValue}</code>
                            </span>
                          ) : (
                            <span className="block text-[10px] text-ink-faint">semua pesan</span>
                          )}
                        </td>
                        <td className={`${td} whitespace-nowrap`}>
                          {gagal > 0 ? (
                            <span className="inline-flex items-center gap-1 text-clay font-semibold"><XCircle size={12} /> {gagal} gagal beruntun</span>
                          ) : hook.lastSuccessAt ? (
                            <span className="inline-flex items-center gap-1 text-pine"><CheckCircle2 size={12} /> Sehat</span>
                          ) : (
                            <span className="text-ink-muted">Belum ada kiriman</span>
                          )}
                          <span className="block text-[10px] text-ink-faint">sukses terakhir {fmtWaktu(hook.lastSuccessAt)}</span>
                        </td>
                        <td className={td} onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={hook.status === 'active'}
                            aria-label={`${hook.status === 'active' ? 'Nonaktifkan' : 'Aktifkan'} webhook ${hook.url}`}
                            onClick={() => void ubahStatus(hook)}
                            disabled={busy === hook.id}
                            className="inline-flex items-center gap-2 disabled:opacity-50"
                          >
                            <span className={`relative w-8 h-[18px] rounded-full transition-colors ${hook.status === 'active' ? 'bg-pine' : 'bg-line-strong'}`}>
                              <span className={`absolute top-[2px] w-[14px] h-[14px] rounded-full bg-white transition-all ${hook.status === 'active' ? 'left-[16px]' : 'left-[2px]'}`} />
                            </span>
                            <span className={`text-[11px] font-medium ${hook.status === 'active' ? 'text-pine' : 'text-ink-muted'}`}>{hook.status === 'active' ? 'Aktif' : 'Nonaktif'}</span>
                          </button>
                        </td>
                        <td className={`${td} text-right whitespace-nowrap`} onClick={(e) => e.stopPropagation()}>
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void uji(hook)}
                              disabled={busy === hook.id}
                              title="Kirim payload uji"
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line text-[11px] font-semibold text-ink-soft hover:text-ink hover:border-line-strong transition disabled:opacity-50"
                            >
                              {busy === hook.id ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />} Uji
                            </button>
                            <button
                              type="button"
                              onClick={() => bukaRiwayat(hook)}
                              aria-label={`Riwayat ${hook.url}`}
                              title="Riwayat pengiriman"
                              className="p-1.5 rounded-md border border-line text-ink-soft hover:text-ink hover:border-line-strong transition"
                            >
                              <History size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDetailId(hook.id)}
                              aria-label={`Detail ${hook.url}`}
                              title="Detail & tindakan lain"
                              className="p-1.5 rounded-md border border-line text-ink-soft hover:text-ink hover:border-line-strong transition"
                            >
                              <ChevronRight size={14} />
                            </button>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Detail webhook: tindakan yang jarang dipakai (ubah, ganti secret,
          hapus) dikumpulkan di sini supaya baris tabel tidak berisi enam ikon. */}
      {detail && (
        <Modal
          open={!adaDialogLain}
          onClose={() => setDetailId(null)}
          title="Detail webhook"
          description={<span className="font-mono break-all">{detail.url}</span>}
          icon={<div className="p-2.5 rounded-md bg-sea-wash border border-sea-line/60 text-sea-deep"><Webhook className="w-5 h-5" /></div>}
          size="xl"
          footer={
            <div className="flex items-center gap-2 w-full">
              <button
                type="button"
                onClick={() => setHapusTarget(detail)}
                className="mr-auto inline-flex items-center gap-1.5 px-3 py-2 rounded-md border text-xs font-semibold bg-clay-wash/40 text-clay border-clay-line/50 hover:bg-clay-wash transition"
              >
                <Trash2 size={13} /> Hapus
              </button>
              <button type="button" onClick={() => setDetailId(null)} className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold">
                Tutup
              </button>
            </div>
          }
        >
          <div className="space-y-4 text-xs">
            <dl className="divide-y divide-line/70 border border-line rounded-md">
              {([
                ['Status', detail.status === 'active' ? 'Aktif' : 'Nonaktif'],
                ['Event', detail.events.join(', ')],
                ['Nomor', detail.sessionId ? namaSesi(detail.sessionId) : 'Semua nomor'],
                ['Jenis chat', (detail.chatTypes && detail.chatTypes.length ? detail.chatTypes : ['private']).map((c) => JENIS_CHAT.find((j) => j.value === c)?.label ?? c).join(', ')],
                ['Filter isi', detail.matchType && detail.matchValue ? `${labelFilter(detail.matchType)}: ${detail.matchValue}` : 'Semua pesan'],
                ['Secret', detail.secret],
                ['Sukses terakhir', fmtWaktu(detail.lastSuccessAt)],
                ['Gagal beruntun', String(detail.failureCount ?? 0)],
                ['ID', detail.id],
              ] as const).map(([k, v]) => (
                <div key={k} className="flex items-start justify-between gap-3 px-3 py-2">
                  <dt className="text-ink-muted shrink-0">{k}</dt>
                  <dd className={`text-ink text-right min-w-0 break-all ${k === 'Secret' || k === 'ID' || k === 'Filter isi' ? 'font-mono text-[11px]' : ''}`}>{v}</dd>
                </div>
              ))}
            </dl>
            <div className="grid sm:grid-cols-2 gap-2">
              {([
                ['ubah', Pencil, 'Ubah', 'URL, event, cakupan, filter isi'],
                ['uji', Send, 'Kirim uji', 'Payload contoh, tanpa masuk antrean'],
                ['riwayat', History, 'Riwayat pengiriman', 'Status, HTTP, body yang dikirim'],
                ['secret', KeyRound, 'Ganti secret', 'Secret lama langsung tidak berlaku'],
              ] as const).map(([aksi, Ikon, judul, ket]) => (
                <button
                  key={aksi}
                  type="button"
                  onClick={() => tindakanDetail(aksi, detail)}
                  disabled={busy === detail.id}
                  className="flex items-start gap-3 p-3 rounded-md border border-line text-left hover:border-line-strong hover:bg-surface-alt/60 transition disabled:opacity-50"
                >
                  <Ikon size={15} className={`shrink-0 mt-0.5 ${judul === 'Ganti secret' ? 'text-honey-deep' : 'text-sea'}`} />
                  <span className="min-w-0">
                    <span className="block font-semibold text-ink">{judul}</span>
                    <span className="block text-[11px] text-ink-muted">{ket}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        </Modal>
      )}

      {tab === 'riwayat' && (
        <div className="bg-surface border border-line rounded-md overflow-hidden">
          <div className="p-3.5 sm:p-4 border-b border-line flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-ink flex items-center gap-2">
                <History className="w-3.5 h-3.5 text-pine shrink-0" />
                <span className="truncate">Riwayat pengiriman</span>
              </h3>
              <p className="text-[11px] text-ink-faint mt-0.5 leading-relaxed">
                Satu baris per event; kolom Percobaan menghitung berapa kali dikirim. Body yang lewat masa simpan dikosongkan.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={aktif?.id || ''}
                onChange={(e) => pilihRiwayat(e.target.value)}
                className="min-w-0 flex-1 sm:flex-none sm:w-64 px-3 h-9 rounded-md border border-line bg-surface text-sm"
                aria-label="Pilih webhook"
              >
                {hooks.length === 0 && <option value="">Belum ada webhook</option>}
                {hooks.map((h) => (
                  <option key={h.id} value={h.id}>{h.url}</option>
                ))}
              </select>
              <button
                onClick={() => aktif && void muatRiwayat(aktif)}
                disabled={!aktif || memuatRiwayat}
                className="inline-flex items-center justify-center px-3 h-9 rounded-md border border-line bg-surface text-sm hover:bg-surface-sunken transition disabled:opacity-50"
                title="Muat ulang riwayat"
                aria-label="Muat ulang riwayat"
              >
                <RefreshCw className={`w-4 h-4 ${memuatRiwayat ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {!aktif ? (
            <div className="p-10 text-center text-sm text-ink-soft">
              Pilih webhook di atas untuk melihat riwayatnya.
            </div>
          ) : deliveries.length === 0 ? (
            <div className="p-10 text-center text-sm text-ink-soft">
              {memuatRiwayat ? 'Memuat riwayat…' : 'Belum ada pengiriman tercatat untuk webhook ini.'}
            </div>
          ) : (
            /*
              Tabel, bukan kartu. Di layar sempit tabel menggeser ke samping di
              dalam kartunya sendiri (min-w + overflow-x-auto), pola yang sama
              dengan tabel Delivery Queue di halaman Monitor. Kolom Waktu
              diletakkan paling kiri karena itu yang dicari lebih dulu saat
              menelusuri kegagalan.
            */
            <div className="relative overflow-x-auto overscroll-x-contain">
              <table className="w-full text-left text-xs min-w-[720px]">
                <thead className="bg-surface-sunken text-ink-muted text-[11px] whitespace-nowrap border-b border-line">
                  <tr>
                    <th className="px-4 py-3">Waktu</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Event</th>
                    <th className="px-4 py-3">HTTP</th>
                    <th className="px-4 py-3">Percobaan</th>
                    <th className="px-4 py-3">Body</th>
                    <th className="px-4 py-3">Galat</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {deliveries.map((d) => (
                    <tr key={d.id}>
                      <td className="px-4 py-3 whitespace-nowrap text-ink-muted" title={d.createdAt + ' UTC'}>{fmtWaktu(d.createdAt)}</td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">{statusIkon(d.status)} {LABEL_STATUS[d.status] ?? d.status}</span>
                      </td>
                      <td className="px-4 py-3"><code>{d.event}</code></td>
                      <td className="px-4 py-3">{d.lastStatusCode ?? '-'}</td>
                      <td className="px-4 py-3">{d.attempts}</td>
                      <td className="px-4 py-3">
                        <button
                          onClick={() => setPayloadLihat(d)}
                          className="underline text-ink-soft hover:text-ink"
                          title="Lihat body yang dikirim"
                        >
                          payload
                        </button>
                      </td>
                      <td className="px-4 py-3 text-clay max-w-[280px]">
                        <span className="block truncate" title={d.lastError || ''}>{d.lastError || '-'}</span>
                        <span className="text-xs">{tombolUlangi(d)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Formulir tambah/ubah — satu modal untuk keduanya. */}
      <Modal
        open={formOpen}
        onClose={() => { setFormOpen(false); setEditId(null); }}
        title={editId ? 'Ubah webhook' : 'Tambah webhook'}
        description={
          editId
            ? 'Secret tidak berubah. Ganti lewat dialog detail bila perlu.'
            : 'Secret baru ditampilkan sekali setelah webhook dibuat.'
        }
        icon={<div className="p-2.5 rounded-md bg-sea-wash border border-sea-line/60 text-sea-deep"><Webhook className="w-5 h-5" /></div>}
        size="xl"
        busy={busy === 'simpan'}
        footer={
          <>
            <button
              type="button"
              onClick={() => { setFormOpen(false); setEditId(null); }}
              disabled={busy === 'simpan'}
              className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold disabled:opacity-50"
            >
              Batal
            </button>
            <button
              type="button"
              onClick={() => void simpan()}
              disabled={busy === 'simpan'}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-pine text-white rounded-md text-xs font-semibold disabled:opacity-50"
            >
              {busy === 'simpan' && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {editId ? 'Simpan perubahan' : 'Daftarkan'}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="block text-sm font-medium mb-1">URL penerima</label>
            <input
              value={form.url}
              onChange={(e) => setForm({ ...form, url: e.target.value })}
              placeholder="https://dashboard.example.com/api/wa/webhook"
              className="w-full px-3 h-9 rounded-md border border-line bg-surface text-sm focus:outline-none focus:border-pine"
            />
          </div>

          <div>
            <label className="block text-sm font-medium mb-1">Event</label>
            <div className="flex flex-wrap gap-3">
              {SEMUA_EVENT.map((e) => (
                <label key={e} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={form.events.includes(e)}
                    onChange={(ev) =>
                      setForm((p) => ({
                        ...p,
                        events: ev.target.checked ? [...p.events, e] : p.events.filter((x) => x !== e),
                      }))
                    }
                  />
                  <code className="text-xs">{e}</code>
                </label>
              ))}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="block text-sm font-medium mb-1">Berlaku untuk sesi</label>
              <select
                value={form.sessionId}
                onChange={(e) => setForm({ ...form, sessionId: e.target.value })}
                className="w-full px-3 h-9 rounded-md border border-line bg-surface text-sm"
              >
                <option value="">Semua sesi</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>{s.name || s.id}</option>
                ))}
              </select>
              <p className="text-[11px] text-ink-soft mt-1">
                Pilih satu sesi bila endpoint ini hanya menangani nomor tersebut.
              </p>
            </div>
            <div>
              <label className="block text-sm font-medium mb-1">Jenis chat yang dikirim</label>
              <div className="flex flex-col gap-1.5 pt-1">
                {JENIS_CHAT.map((j) => (
                  <label key={j.value} className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={form.chatTypes.includes(j.value)}
                      onChange={(ev) =>
                        setForm((p) => ({
                          ...p,
                          chatTypes: ev.target.checked
                            ? [...p.chatTypes, j.value]
                            : p.chatTypes.filter((x) => x !== j.value),
                        }))
                      }
                    />
                    <span>
                      {j.label}
                      <span className="text-[11px] text-ink-soft">: {j.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </div>

          {/* Filter isi pesan: batas antara "semua pesan" dan "hanya yang cocok". */}
          <div className="rounded-md border border-line bg-surface-sunken p-3 space-y-2">
            <div>
              <label className="block text-sm font-medium">Filter isi pesan</label>
              <p className="text-[11px] text-ink-soft">
                Tanpa filter, setiap pesan masuk diteruskan. Dengan filter, hanya pesan yang cocok
                yang dikirim. Penghematan terbesar ada di sini, bukan di cakupan sesi.
              </p>
            </div>
            <div className="grid gap-3 sm:grid-cols-[minmax(0,10rem)_1fr]">
              <div>
                <label className="block text-xs font-medium mb-1 text-ink-soft">Cara cocok</label>
                <select
                  value={form.matchType}
                  onChange={(e) => setForm({ ...form, matchType: e.target.value as PilihanFilter })}
                  className="w-full px-3 h-9 rounded-md border border-line bg-surface text-sm"
                >
                  {FILTER_PESAN.map((f) => (
                    <option key={f.value} value={f.value}>{f.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1 text-ink-soft">Nilai</label>
                <input
                  value={form.matchValue}
                  onChange={(e) => setForm({ ...form, matchValue: e.target.value })}
                  disabled={!form.matchType}
                  placeholder={FILTER_PESAN.find((f) => f.value === form.matchType)?.contoh || 'Pilih cara cocok dulu'}
                  className="w-full px-3 h-9 rounded-md border border-line bg-surface text-sm focus:outline-none focus:border-pine disabled:opacity-50 disabled:bg-surface-sunken"
                />
              </div>
            </div>
            <p className="text-[11px] text-ink-soft">
              {FILTER_PESAN.find((f) => f.value === form.matchType)?.hint}
              {form.matchType === 'keyword' ? ' · contoh: harga,ongkir,stok' : ''}
              {form.matchType && form.matchType !== 'regex' ? ' · tidak peka huruf besar/kecil' : ''}
            </p>
            {form.matchType && form.matchType !== 'regex' && (
              <p className="text-[11px] text-ink-soft">
                Pesan bergambar ikut dinilai dari caption-nya.
              </p>
            )}
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(hapusTarget)}
        title="Hapus webhook?"
        message={
          <>
            Webhook ke <strong className="break-all">{hapusTarget?.url}</strong> akan dihapus beserta
            seluruh riwayat pengirimannya. Event yang sedang menunggu di antrean ikut hilang.
          </>
        }
        confirmLabel="Hapus webhook"
        busy={Boolean(hapusTarget && busy === hapusTarget.id)}
        onConfirm={() => void konfirmasiHapus()}
        onCancel={() => setHapusTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(rotasiTarget)}
        title="Ganti secret?"
        message={
          <>
            Penerima akan menolak <strong>semua</strong> kiriman sampai secret baru dipasang di
            sana. Secret lama langsung tidak berlaku. Salinan secret baru ditampilkan sekali
            setelah ini.
          </>
        }
        confirmLabel="Ganti secret"
        busy={Boolean(rotasiTarget && busy === rotasiTarget.id)}
        onConfirm={() => void konfirmasiRotasi()}
        onCancel={() => setRotasiTarget(null)}
      />

      {/*
        Body yang benar-benar dikirim. Tanpa ini, "HTTP 500" hanya memberi tahu
        bahwa penerima menolak, bukan apa yang ditolaknya. Payload sudah
        tersimpan di baris antrean, jadi tidak ada request tambahan.
      */}
      <Modal
        open={Boolean(payloadLihat)}
        onClose={() => setPayloadLihat(null)}
        title="Body yang dikirim"
        description={
          payloadLihat
            ? `${payloadLihat.event} · percobaan ${payloadLihat.attempts} · ${fmtWaktu(payloadLihat.createdAt)}`
            : undefined
        }
        size="xl"
        footer={
          <button
            type="button"
            onClick={() => setPayloadLihat(null)}
            className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold"
          >
            Tutup
          </button>
        }
      >
        <div className="space-y-3">
          {payloadLihat?.idempotencyKey && (
            <p className="text-xs text-ink-soft">
              <code>X-WA-Idempotency-Key</code>: <code className="break-all">{payloadLihat.idempotencyKey}</code>
            </p>
          )}
          <pre className="text-xs bg-surface-sunken border border-line rounded-md p-3 overflow-auto max-h-80 whitespace-pre-wrap break-all">
            {formatPayload(payloadLihat?.payload)}
          </pre>
        </div>
      </Modal>
    </div>
  );
};