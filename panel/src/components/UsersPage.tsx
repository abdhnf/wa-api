import React, { useState, useEffect } from 'react';
import {
 Users,
 Sparkles,
 ShieldCheck,
 Key,
 RefreshCw,
 UserPlus,
 Edit3,
 Trash2,
 FileText,
 MessageSquare,
 Smartphone,
 CheckCircle2,
 XCircle,
 Clock,
 Search,
 AlertCircle,
 AlertTriangle,
 Globe,
 Eye,
 Lock,
 KeyRound,
 RectangleEllipsis,
 Link2,
 Copy,
 Check,
 ExternalLink,
 X,
 Sliders,
 ChevronRight
 } from 'lucide-react';
import {
 apiGetUsers,
 apiCreateUser,
 apiUpdateUser,
 apiDeleteUser,
 apiRotateApiKey,
 apiResetPassword,
 apiResetPin,
 apiGetUserBlastLink,
 apiGetUserLogs,
 getStoredUser
} from '../api';
import { susunBarisWaktu, JamStatus } from '../lib/messageStatus';
import { salinTeks } from '../lib/salin';
import { Modal } from './ui/Modal';

interface UserItem {
 id: string;
 name: string;
 email: string;
 role: 'admin' | 'subscription' | 'user';
 apiKey: string;
 quotaPerDay?: number;
 usedToday?: number;
 quotaPerWeek?: number;
 usedThisWeek?: number;
 quotaLimit?: number;
 usedInPeriod?: number;
 quotaPeriod?: 'daily' | 'weekly' | 'monthly';
 quotaResetAt?: string;
 status: 'active' | 'suspended';
 assignedSessionId?: string;
 authProvider?: 'local' | 'google';
 avatarUrl?: string;
 hasBlastPin?: boolean;
 hasBlastToken?: boolean;
 /** Nomor telepon kanonik (628xxx). Opsional — user lama belum punya. */
 phone?: string;
 }

interface UserLogsData {
  user: UserItem;
  sessions: any[];
  messages: any[];
}

// Format waktu ringkas untuk log (tanggal + jam, zona waktu pengguna).
const fmtWaktu = (iso?: string) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};

const LABEL_STATUS_PESAN: Record<string, string> = {
  pending: 'Menunggu',
  queued: 'Menunggu',
  pacing: 'Jeda Anti-Ban',
  sending: 'Dikirim',
  sent: 'Terkirim',
  delivered: 'Diterima',
  read: 'Dibaca',
  failed: 'Gagal',
  invalid_number: 'Nomor Tidak Valid',
  not_registered: 'Tidak Terdaftar di WA',
  cancelled: 'Dibatalkan',
};

/**
 * Status yang berarti pesan TIDAK sampai — dipakai untuk memilih ikon.
 *
 * Sebelumnya hanya `failed` yang dicek, sehingga `invalid_number`,
 * `not_registered`, dan `cancelled` tampil dengan centang hijau: pesan yang
 * gagal terlihat berhasil saat operator memindai daftar. Daftarnya sejalan
 * dengan `FORCED_STATUSES` di backend (`src/db/pesan.ts`).
 */
const STATUS_TIDAK_SUKSES = new Set(['failed', 'invalid_number', 'not_registered', 'cancelled']);

// ---------------------------------------------------------------- tabel ---

type FilterUser = 'semua' | 'admin' | 'subscription' | 'user' | 'suspended' | 'kuota';

const FILTER_USER: { id: FilterUser; label: string }[] = [
  { id: 'semua', label: 'Semua' },
  { id: 'admin', label: 'Admin' },
  { id: 'subscription', label: 'Subscription' },
  { id: 'user', label: 'User Free' },
  { id: 'suspended', label: 'Suspended' },
  { id: 'kuota', label: 'Kuota ≥80%' },
];

const LABEL_PERIODE: Record<'daily' | 'weekly' | 'monthly', string> = {
  daily: 'hari',
  weekly: 'minggu',
  monthly: 'bulan',
};

/** Batas persentase kuota yang ditandai "hampir habis" di tabel dan filter. */
const AMBANG_KUOTA = 80;

interface InfoKuota {
  used: number;
  limit: number;
  period: 'daily' | 'weekly' | 'monthly';
  pct: number;
  habis: boolean;
  hampirHabis: boolean;
  reset: string | null;
}

/** Pemakaian kuota periode berjalan. Admin tidak dibatasi, jadi tidak pernah habis. */
const infoKuota = (u: UserItem): InfoKuota => {
  const used = u.usedInPeriod ?? u.usedThisWeek ?? 0;
  const limit = u.quotaLimit ?? u.quotaPerWeek ?? 100;
  const period = u.quotaPeriod || 'weekly';
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  const dibatasi = u.role !== 'admin';
  const tglReset = u.quotaResetAt ? new Date(u.quotaResetAt) : null;
  return {
    used,
    limit,
    period,
    pct,
    habis: dibatasi && used >= limit,
    hampirHabis: dibatasi && pct >= AMBANG_KUOTA,
    reset: tglReset && !Number.isNaN(tglReset.getTime())
      ? tglReset.toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })
      : null,
  };
};

const AvatarUser: React.FC<{ u: UserItem; besar?: boolean }> = ({ u, besar }) => {
  const ukuran = besar ? 'w-10 h-10 text-sm' : 'w-8 h-8 text-xs';
  if (u.avatarUrl) {
    return <img src={u.avatarUrl} alt="" className={`${ukuran} shrink-0 rounded-sm border border-line-strong object-cover`} />;
  }
  return (
    <div
      aria-hidden="true"
      className={`${ukuran} shrink-0 rounded-sm flex items-center justify-center font-bold ${
        u.role === 'admin' ? 'bg-sea/20 text-sea-deep border border-sea-line/40' : 'bg-surface-alt text-ink-soft border border-line-strong/50'
      }`}
    >
      {u.name ? u.name.charAt(0).toUpperCase() : 'U'}
    </div>
  );
};

const RoleBadge: React.FC<{ role: UserItem['role'] }> = ({ role }) => {
  const dasar = 'inline-flex items-center gap-1 px-2 py-0.5 rounded-sm border text-[11px] font-semibold whitespace-nowrap';
  if (role === 'admin') {
    return <span className={`${dasar} bg-sea/15 text-sea-deep border-sea-line/30`}><ShieldCheck size={11} /> Admin</span>;
  }
  if (role === 'subscription') {
    return <span className={`${dasar} bg-honey/15 text-honey-deep border-honey-line/30`}><Sparkles size={11} /> Subscription</span>;
  }
  return <span className={`${dasar} bg-surface-alt text-ink-soft border-line-strong font-medium`}><Users size={11} /> User Free</span>;
};

const StatusBadgeUser: React.FC<{ status: UserItem['status'] }> = ({ status }) => (
  <span
    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-sm border text-[11px] font-medium whitespace-nowrap ${
      status === 'active' ? 'bg-pine-wash text-pine border-pine-line/60' : 'bg-clay-wash text-clay border-clay-line/60'
    }`}
  >
    {status === 'active' ? <><CheckCircle2 size={11} /> Aktif</> : <><XCircle size={11} /> Suspended</>}
  </span>
);

const BilahKuota: React.FC<{ k: InfoKuota; className?: string }> = ({ k, className = '' }) => (
  <div
    className={`w-full h-1.5 bg-surface-alt rounded-sm overflow-hidden ${className}`}
    role="progressbar"
    aria-valuenow={k.pct}
    aria-valuemin={0}
    aria-valuemax={100}
    aria-label="Pemakaian kuota"
  >
    <div
      className={`h-full rounded-sm transition-all ${k.habis ? 'bg-clay' : k.hampirHabis ? 'bg-honey' : 'bg-sea'}`}
      style={{ width: `${k.pct}%` }}
    />
  </div>
);

/**
 * Status PIN dan link Blast Dashboard dalam teks, bukan sekadar warna ikon:
 * sebelumnya admin harus menebak arti ikon kuning vs abu-abu di kolom aksi.
 */
const AksesBlast: React.FC<{ u: UserItem }> = ({ u }) => {
  const chip = (ok: boolean, label: string, judul: string) => (
    <span
      title={judul}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[10px] font-medium ${
        ok ? 'bg-pine-wash text-pine border-pine-line/60' : 'bg-surface-sunken text-ink-faint border-line'
      }`}
    >
      {ok ? <Check size={10} /> : <X size={10} />} {label}
    </span>
  );
  return (
    <span className="inline-flex items-center gap-1">
      {u.role !== 'admin' &&
        chip(!!u.hasBlastPin, 'PIN', u.hasBlastPin ? 'PIN Blast terpasang' : 'PIN Blast belum dipasang')}
      {chip(!!u.hasBlastToken, 'Link', u.hasBlastToken ? 'Link akses Blast sudah dibuat' : 'Link akses Blast belum dibuat')}
    </span>
  );
};

const BarisDetail: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="flex items-center justify-between gap-3 px-3 py-2">
    <dt className="text-ink-muted shrink-0">{label}</dt>
    <dd className="text-ink text-right min-w-0 break-all">{children}</dd>
  </div>
);

const TombolSalin: React.FC<{ teks: string; label: string }> = ({ teks, label }) => {
  const [tersalin, setTersalin] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={async () => {
        if (!(await salinTeks(teks))) return;
        setTersalin(true);
        setTimeout(() => setTersalin(false), 1500);
      }}
      className="p-1 rounded-sm text-ink-muted hover:text-ink hover:bg-surface-alt transition"
    >
      {tersalin ? <Check size={12} className="text-pine" /> : <Copy size={12} />}
    </button>
  );
};

const TombolTindakan: React.FC<{
  ikon: React.ReactNode;
  judul: string;
  ket: string;
  nada?: 'honey';
  onClick: () => void;
}> = ({ ikon, judul, ket, nada, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    className="flex items-start gap-3 p-3 rounded-md border border-line text-left hover:border-line-strong hover:bg-surface-alt/60 transition"
  >
    <span className={`shrink-0 mt-0.5 ${nada === 'honey' ? 'text-honey-deep' : 'text-sea'}`}>{ikon}</span>
    <span className="min-w-0">
      <span className="block text-xs font-semibold text-ink">{judul}</span>
      <span className="block text-[11px] text-ink-muted">{ket}</span>
    </span>
  </button>
);

interface UsersPageProps {
 onNotify?: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export const UsersPage: React.FC<UsersPageProps> = ({ onNotify }) => {
 const [users, setUsers] = useState<UserItem[]>([]);
 const [loading, setLoading] = useState(true);
 const [searchQuery, setSearchQuery] = useState('');
 const [filter, setFilter] = useState<FilterUser>('semua');
 // Pengguna yang dialog detailnya terbuka.
 const [detailId, setDetailId] = useState<string | null>(null);

 // Modal State
 const [showCreateModal, setShowCreateModal] = useState(false);
 const [showEditModal, setShowEditModal] = useState(false);
 const [showResetModal, setShowResetModal] = useState(false);
 const [showResetPinModal, setShowResetPinModal] = useState(false);
 const [showBlastLinkModal, setShowBlastLinkModal] = useState(false);
 const [showLogsModal, setShowLogsModal] = useState(false);
 const [selectedUser, setSelectedUser] = useState<UserItem | null>(null);

 // Modal Konfirmasi Custom Pengganti window.confirm()
 const [confirmModal, setConfirmModal] = useState<{
 isOpen: boolean;
 title: string;
 message: string;
 confirmText: string;
 confirmVariant: 'danger' | 'warning';
 onConfirm: () => void;
 }>({
 isOpen: false,
 title: '',
 message: '',
 confirmText: 'Konfirmasi',
 confirmVariant: 'danger',
 onConfirm: () => {},
 });

 // Message Detail Inspector Modal
 const [selectedMsg, setSelectedMsg] = useState<any | null>(null);

 // Logs Modal State
 const [logsLoading, setLogsLoading] = useState(false);
 const [logsData, setLogsData] = useState<UserLogsData | null>(null);
 const [logsTab, setLogsTab] = useState<'messages' | 'sessions'>('messages');

 // Form State
 const [createForm, setCreateForm] = useState({
   name: '',
   email: '',
   password: '',
   phone: '',
   role: 'user' as 'admin' | 'subscription' | 'user',
   quotaPeriod: 'weekly' as 'daily' | 'weekly' | 'monthly',
   quotaLimit: 100,
 });

 const [editForm, setEditForm] = useState({
   name: '',
   phone: '',
   role: 'user' as 'admin' | 'subscription' | 'user',
   status: 'active' as 'active' | 'suspended',
   quotaPeriod: 'weekly' as 'daily' | 'weekly' | 'monthly',
   quotaLimit: 100,
 });

 const [newPassword, setNewPassword] = useState('');
 const [newPin, setNewPin] = useState('');
 const [blastLink, setBlastLink] = useState<{ loading: boolean; url: string | null; hasToken: boolean; message?: string; error?: string }>({ loading: false, url: null, hasToken: false });
 const [blastLinkCopied, setBlastLinkCopied] = useState(false);
 const currentUser = getStoredUser();

 const notify = (msg: string, type: 'success' | 'error' | 'info' = 'info') => {
 if (onNotify) onNotify(msg, type);
 else console.log(msg);
 };

 const fetchUsers = async () => {
 try {
 setLoading(true);
 const data = await apiGetUsers();
 setUsers(data);
 } catch (err: any) {
 notify(err.message || 'Gagal memuat daftar pengguna', 'error');
 } finally {
 setLoading(false);
 }
 };

 useEffect(() => {
 fetchUsers();
 }, []);

 const handleOpenLogs = async (u: UserItem) => {
 setSelectedUser(u);
 setShowLogsModal(true);
 setLogsLoading(true);
 setLogsData(null);
 setSelectedMsg(null);
 try {
 const data = await apiGetUserLogs(u.id);
 setLogsData(data);
 } catch (err: any) {
 notify(err.message || 'Gagal mengambil log aktivitas pengguna', 'error');
 } finally {
 setLogsLoading(false);
 }
 };

 const handleCreateSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 if (!createForm.name || !createForm.email || !createForm.password) {
 notify('Semua field wajib diisi', 'error');
 return;
 }
 try {
   await apiCreateUser({
     name: createForm.name,
     email: createForm.email,
     password: createForm.password,
     phone: createForm.phone || undefined,
     role: createForm.role,
     quotaPerDay: 100,
     quotaPeriod: createForm.quotaPeriod,
     quotaLimit: Number(createForm.quotaLimit),
   });
   notify('Pengguna baru berhasil ditambahkan', 'success');
   setShowCreateModal(false);
   setCreateForm({
     name: '',
     email: '',
     password: '',
     phone: '',
     role: 'user',
     quotaPeriod: 'weekly',
     quotaLimit: 100,
   });
 fetchUsers();
 } catch (err: any) {
 notify(err.message || 'Gagal menambahkan pengguna', 'error');
 }
 };

 const handleEditSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 if (!selectedUser) return;
 try {
 await apiUpdateUser(selectedUser.id, {
   name: editForm.name,
   phone: editForm.phone,
   role: editForm.role,
   status: editForm.status,
   quotaLimit: Number(editForm.quotaLimit),
   quotaPeriod: editForm.quotaPeriod,
 });
 notify('Data pengguna berhasil diperbarui', 'success');
 setShowEditModal(false);
 fetchUsers();
 } catch (err: any) {
 notify(err.message || 'Gagal memperbarui pengguna', 'error');
 }
 };

 const handleResetPasswordSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 if (!selectedUser || !newPassword || newPassword.length < 6) {
 notify('Password minimal 6 karakter', 'error');
 return;
 }
 try {
 await apiResetPassword(selectedUser.id, newPassword);
 notify(`Password untuk ${selectedUser.name} berhasil direset`, 'success');
 setShowResetModal(false);
 setNewPassword('');
 } catch (err: any) {
 notify(err.message || 'Gagal mereset password', 'error');
 }
 };

 const handleResetPinSubmit = async (e: React.FormEvent) => {
 e.preventDefault();
 if (!selectedUser) return;
 const pin = newPin.trim();
 if (pin && !/^\d{6}$/.test(pin)) {
 notify('PIN wajib 6 digit angka', 'error');
 return;
 }
 try {
 await apiResetPin(selectedUser.id, pin);
 notify(
 pin
 ? `PIN Blast untuk ${selectedUser.name} berhasil dipasang`
 : `PIN Blast ${selectedUser.name} dihapus — user wajib memasang PIN baru saat membuka Blast`,
 'success'
 );
 setShowResetPinModal(false);
 setNewPin('');
 fetchUsers();
 } catch (err: any) {
 notify(err.message || 'Gagal mereset PIN', 'error');
 }
 };

 const handleViewBlastLink = async (u: UserItem) => {
 setSelectedUser(u);
 setBlastLink({ loading: true, url: null, hasToken: false });
 setBlastLinkCopied(false);
 setShowBlastLinkModal(true);
 try {
 const res = await apiGetUserBlastLink(u.id);
 setBlastLink({
 loading: false,
 url: res?.launchUrl ?? null,
 hasToken: !!res?.hasToken,
 message: res?.message,
 });
 } catch (err: any) {
 setBlastLink({ loading: false, url: null, hasToken: false, error: err.message || 'Gagal mengambil link akses' });
 }
 };

 const handleCopyBlastLink = async () => {
 if (!blastLink.url) return;
 if (!(await salinTeks(blastLink.url))) return;
 setBlastLinkCopied(true);
 setTimeout(() => setBlastLinkCopied(false), 2000);
 };

 const handleRotateKey = (u: UserItem) => {
 setConfirmModal({
 isOpen: true,
 title: `Rotasi API Key — ${u.name}`,
 message: `Kunci API lama untuk ${u.name} (${u.email}) akan langsung tidak berlaku. Semua webhook, bot, atau integrasi yang memakai key ini akan terputus sampai key baru dimasukkan. Yakin ingin melanjutkan?`,
 confirmText: 'Ya, Rotasi Key',
 confirmVariant: 'warning',
 onConfirm: async () => {
 setConfirmModal((prev) => ({ ...prev, isOpen: false }));
 try {
 await apiRotateApiKey(u.id);
 notify(`API Key untuk ${u.name} berhasil dirotasi`, 'success');
 fetchUsers();
 } catch (err: any) {
 notify(err.message || 'Gagal merotasi API Key', 'error');
 }
 },
 });
 };

 const handleDeleteUser = (u: UserItem) => {
 if (u.id === currentUser?.id) {
 notify('Tidak dapat menghapus akun Anda sendiri', 'error');
 return;
 }
 setConfirmModal({
 isOpen: true,
 title: `Hapus Pengguna — ${u.name}`,
 message: `PERINGATAN: Akun"${u.name}" (${u.email}) beserta seluruh data kuota dan hak akses API akan dihapus permanen. Tindakan ini tidak dapat dibatalkan!`,
 confirmText: 'Hapus Permanen',
 confirmVariant: 'danger',
 onConfirm: async () => {
 setConfirmModal((prev) => ({ ...prev, isOpen: false }));
 try {
 await apiDeleteUser(u.id);
 notify(`Pengguna ${u.name} berhasil dihapus`, 'success');
 setDetailId((id) => (id === u.id ? null : id));
 fetchUsers();
 } catch (err: any) {
 notify(err.message || 'Gagal menghapus pengguna', 'error');
 }
 },
 });
 };

 // Buka dialog-dialog lama. Dipakai dari baris tabel maupun dialog detail.
 const bukaEdit = (u: UserItem) => {
   setSelectedUser(u);
   setEditForm({
     name: u.name,
     phone: u.phone || '',
     role: u.role,
     status: u.status,
     quotaPeriod: u.quotaPeriod || 'weekly',
     quotaLimit: u.quotaLimit ?? u.quotaPerWeek ?? 100,
   });
   setShowEditModal(true);
 };
 const bukaResetPassword = (u: UserItem) => {
   setSelectedUser(u);
   setNewPassword('');
   setShowResetModal(true);
 };
 const bukaResetPin = (u: UserItem) => {
   setSelectedUser(u);
   setNewPin('');
   setShowResetPinModal(true);
 };

 // Hitungan per filter: chip sekaligus berfungsi sebagai ringkasan.
 const hitung: Record<FilterUser, number> = {
   semua: users.length,
   admin: users.filter((u) => u.role === 'admin').length,
   subscription: users.filter((u) => u.role === 'subscription').length,
   user: users.filter((u) => u.role === 'user').length,
   suspended: users.filter((u) => u.status === 'suspended').length,
   kuota: users.filter((u) => infoKuota(u).hampirHabis).length,
 };

 const kataCari = searchQuery.trim().toLowerCase();
 const filteredUsers = users.filter((u) => {
   const cocokCari =
     !kataCari ||
     u.name.toLowerCase().includes(kataCari) ||
     u.email.toLowerCase().includes(kataCari) ||
     u.id.toLowerCase().includes(kataCari) ||
     (u.phone ?? '').includes(kataCari);
   if (!cocokCari) return false;
   if (filter === 'semua') return true;
   if (filter === 'suspended') return u.status === 'suspended';
   if (filter === 'kuota') return infoKuota(u).hampirHabis;
   return u.role === filter;
 });
 const adaFilter = filter !== 'semua' || kataCari !== '';

 const activeUsers = users.filter((u) => u.status === 'active').length;
 const googleUsers = users.filter((u) => u.authProvider === 'google').length;
 const totalTerpakai = users.reduce((acc, u) => acc + (u.usedInPeriod ?? u.usedThisWeek ?? 0), 0);

 // Detail dibaca dari daftar terbaru supaya ikut berubah setelah edit/rotasi.
 const detail = detailId ? users.find((u) => u.id === detailId) ?? null : null;
 // Dialog detail disembunyikan sementara selama dialog lain terbuka, supaya
 // Escape/klik latar tidak menutup dua dialog sekaligus.
 const adaDialogLain =
   showCreateModal || showEditModal || showResetModal || showResetPinModal ||
   showBlastLinkModal || showLogsModal || confirmModal.isOpen;

 /**
  * Rincian waktu per tahap untuk pesan yang sedang dibuka di modal.
  *
  * Dihitung di sini, bukan di dalam JSX, supaya tidak dihitung ulang setiap
  * render. Array kosong berarti pesan itu dibuat sebelum fitur pencatatan waktu
  * ada — modal menampilkan keterangan apa adanya, TIDAK mengarang waktu dari
  * `created_at`, karena itu akan menampilkan satu waktu yang sama untuk semua
  * tahap dan terbaca seolah pesan selesai seketika.
  */
 const barisWaktuPesan = selectedMsg ? susunBarisWaktu(selectedMsg.statusTimes) : [];

 const th = 'px-2.5 py-2.5 font-semibold';
 const td = 'px-2.5 py-2.5 align-middle whitespace-nowrap';

 return (
 <div className="space-y-6">
   {/* Kepala halaman: pola yang sama dengan Sessions, Webhook, API Logs. */}
   <div className="bg-surface border border-line rounded-md">
     <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
       <div className="flex items-center gap-3 min-w-0">
         <div className="w-10 h-10 rounded-md bg-sea/10 text-sea border border-sea-line/40 flex items-center justify-center shrink-0">
           <Users className="w-5 h-5" />
         </div>
         <div className="min-w-0">
           <h2 className="text-base font-bold text-ink">Pengguna & API Key</h2>
           <p className="text-xs text-ink-muted">
             Akun yang boleh memakai gateway. Klik baris untuk melihat detail, mengatur kuota, atau mengelola akses.
           </p>
         </div>
       </div>
       <div className="flex items-center gap-2 sm:shrink-0">
         <button
           type="button"
           onClick={fetchUsers}
           disabled={loading}
           className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-ink-soft bg-surface-sunken hover:bg-surface-alt rounded-md border border-line transition disabled:opacity-50"
         >
           <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
           <span>{loading ? 'Memuat…' : 'Muat ulang'}</span>
         </button>
         <button
           type="button"
           onClick={() => setShowCreateModal(true)}
           className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-surface bg-sea hover:bg-sea-deep rounded-md transition"
         >
           <UserPlus className="w-3.5 h-3.5" />
           <span>Tambah User</span>
         </button>
       </div>
     </div>
     {/* Ringkasan singkat; jumlah per role ada di chip filter di bawah. */}
     <dl className="grid grid-cols-3 border-t border-line divide-x divide-line text-center sm:text-left">
       <div className="px-3 sm:px-5 py-2.5">
         <dt className="text-[11px] text-ink-muted">Aktif</dt>
         <dd className="text-sm font-bold text-ink tabular-nums">
           {activeUsers}<span className="text-xs font-normal text-ink-muted"> / {users.length}</span>
         </dd>
       </div>
       <div className="px-3 sm:px-5 py-2.5">
         <dt className="text-[11px] text-ink-muted">Login Google</dt>
         <dd className="text-sm font-bold text-ink tabular-nums">{googleUsers}</dd>
       </div>
       <div className="px-3 sm:px-5 py-2.5">
         <dt className="text-[11px] text-ink-muted"><span className="sm:hidden">Pesan terpakai</span><span className="hidden sm:inline">Pesan terpakai periode ini</span></dt>
         <dd className="text-sm font-bold text-ink tabular-nums">{totalTerpakai.toLocaleString('id-ID')}</dd>
       </div>
     </dl>
   </div>

   {/* Tabel */}
   <div className="bg-surface border border-line rounded-md overflow-hidden">
     <div className="p-3 sm:p-4 border-b border-line space-y-3">
       <div className="flex gap-1.5 overflow-x-auto overscroll-x-contain -mx-1 px-1 pb-0.5" role="group" aria-label="Filter pengguna">
         {FILTER_USER.map((f) => {
           const aktif = filter === f.id;
           const peringatan = (f.id === 'suspended' || f.id === 'kuota') && hitung[f.id] > 0;
           return (
             <button
               key={f.id}
               type="button"
               aria-pressed={aktif}
               onClick={() => setFilter(f.id)}
               className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-xs font-semibold transition ${
                 aktif ? 'bg-ink text-surface border-ink' : 'bg-surface-sunken text-ink-soft border-line hover:border-line-strong'
               }`}
             >
               {f.label}
               <span
                 className={`min-w-5 px-1 rounded-sm text-[10px] font-mono tabular-nums text-center ${
                   aktif ? 'bg-surface/20' : peringatan ? 'bg-clay-wash text-clay' : 'bg-surface-alt text-ink-muted'
                 }`}
               >
                 {hitung[f.id]}
               </span>
             </button>
           );
         })}
       </div>
       <label className="relative block">
         <span className="sr-only">Cari pengguna</span>
         <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
         <input
           type="search"
           value={searchQuery}
           onChange={(e) => setSearchQuery(e.target.value)}
           placeholder="Cari nama, email, nomor, atau ID…"
           className="w-full sm:max-w-md bg-surface-sunken border border-line rounded-md pl-8 pr-3 py-2 text-xs text-ink focus:outline-none focus:border-sea-line"
         />
       </label>
     </div>

     {loading && users.length === 0 ? (
       <div className="p-4 space-y-2" aria-busy="true" aria-label="Memuat daftar pengguna">
         {[0, 1, 2, 3].map((i) => <div key={i} className="h-11 rounded-md bg-surface-alt/60 animate-pulse" />)}
       </div>
     ) : filteredUsers.length === 0 ? (
       <div className="p-10 text-center">
         <p className="text-sm font-semibold text-ink-soft">{users.length === 0 ? 'Belum ada pengguna' : 'Tidak ada pengguna yang cocok'}</p>
         <p className="text-xs text-ink-faint mt-1">{users.length === 0 ? 'Tambahkan akun pertama lewat tombol Tambah User.' : 'Ubah kata kunci atau filter.'}</p>
         {adaFilter && users.length > 0 && (
           <button
             type="button"
             onClick={() => { setSearchQuery(''); setFilter('semua'); }}
             className="mt-3 text-xs font-semibold text-sea underline"
           >
             Tampilkan semua pengguna
           </button>
         )}
       </div>
     ) : (
       <div className="relative overflow-x-auto overscroll-x-contain">
         {/* `relative`: span sr-only (absolute) di kepala tabel harus ikut terpotong
             wadah gulir; tanpa ini ia melebarkan halaman di HP. */}
         <table className="w-full text-left text-xs min-w-[820px]">
           <thead className="bg-surface-sunken text-ink-muted text-[11px] whitespace-nowrap border-b border-line">
             <tr>
               <th className={`${th} sticky left-0 z-10 bg-surface-sunken`}>Pengguna</th>
               <th className={th}>Role</th>
               <th className={th}>Telepon</th>
               <th className={th}>Kuota periode ini</th>
               <th className={th}>Akses Blast</th>
               <th className={th}>Status</th>
               <th className={`${th} text-right`}><span className="sr-only">Aksi</span></th>
             </tr>
           </thead>
           <tbody className="divide-y divide-line/70">
             {filteredUsers.map((u) => {
               const k = infoKuota(u);
               const diriSendiri = u.id === currentUser?.id;
               return (
                 <tr key={u.id} onClick={() => setDetailId(u.id)} className="group cursor-pointer transition-colors hover:bg-surface-alt">
                   {/* Kolom identitas menempel saat tabel digeser di layar sempit. */}
                   <td className={`${td} sticky left-0 z-[1] bg-surface group-hover:bg-surface-alt transition-colors shadow-[4px_0_6px_-4px_rgba(0,0,0,0.18)] md:shadow-none`}>
                     <div className="flex items-center gap-2.5">
                       <AvatarUser u={u} />
                       <div className="min-w-0">
                         <div className="flex items-center gap-1.5">
                           <span className="block max-w-[120px] sm:max-w-[180px] truncate font-semibold text-ink" title={u.name}>{u.name}</span>
                           {u.authProvider === 'google' && (
                             <Globe size={11} className="shrink-0 text-sea" aria-label="Login Google" />
                           )}
                           {diriSendiri && (
                             <span className="shrink-0 px-1 rounded-sm text-[9px] font-semibold bg-pine-wash text-pine border border-pine-line/60">Anda</span>
                           )}
                         </div>
                         <span className="block max-w-[140px] sm:max-w-[200px] truncate text-[11px] text-ink-muted" title={u.email}>{u.email}</span>
                       </div>
                     </div>
                   </td>
                   <td className={td}><RoleBadge role={u.role} /></td>
                   <td className={`${td} font-mono tabular-nums text-ink-soft`}>
                     {u.phone ? `+${u.phone}` : <span className="text-ink-faint">—</span>}
                   </td>
                   <td className={td}>
                     {u.role === 'admin' ? (
                       <span className="text-pine font-semibold">Tanpa batas</span>
                     ) : (
                       <div className="w-[150px]">
                         <div className="flex items-baseline justify-between gap-2">
                           <span className={`font-mono tabular-nums ${k.habis ? 'text-clay font-semibold' : 'text-ink'}`}>
                             {k.used.toLocaleString('id-ID')} / {k.limit.toLocaleString('id-ID')}
                           </span>
                           <span className={`text-[10px] tabular-nums ${k.habis ? 'text-clay' : k.hampirHabis ? 'text-honey-deep' : 'text-ink-faint'}`}>{k.pct}%</span>
                         </div>
                         <BilahKuota k={k} className="mt-1" />
                         <span className="block mt-1 text-[10px] text-ink-faint">
                           per {LABEL_PERIODE[k.period]}{k.reset ? ` · reset ${k.reset}` : ''}
                         </span>
                       </div>
                     )}
                   </td>
                   <td className={td}><AksesBlast u={u} /></td>
                   <td className={td}><StatusBadgeUser status={u.status} /></td>
                   <td className={`${td} text-right`} onClick={(e) => e.stopPropagation()}>
                     <span className="inline-flex items-center gap-1 justify-end">
                       <button
                         type="button"
                         onClick={() => handleOpenLogs(u)}
                         title="Log aktivitas & pesan"
                         className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line text-[11px] font-semibold text-ink-soft hover:text-ink hover:border-line-strong transition"
                       >
                         <FileText size={12} /> Log
                       </button>
                       <button
                         type="button"
                         onClick={() => bukaEdit(u)}
                         aria-label={`Edit ${u.name}`}
                         title="Edit data & kuota"
                         className="p-1.5 rounded-md border border-line text-ink-soft hover:text-ink hover:border-line-strong transition"
                       >
                         <Edit3 size={13} />
                       </button>
                       <button
                         type="button"
                         onClick={() => setDetailId(u.id)}
                         aria-label={`Detail ${u.name}`}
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

     {users.length > 0 && (
       <div className="px-3 sm:px-4 py-2.5 border-t border-line text-[11px] text-ink-muted">
         {filteredUsers.length} dari {users.length} pengguna
       </div>
     )}
   </div>

   {/* Dialog detail: semua tindakan per pengguna dikumpulkan di sini supaya
       baris tabel tidak dipenuhi tujuh ikon tanpa label. */}
   {detail && (
     <Modal
       open={!adaDialogLain}
       onClose={() => setDetailId(null)}
       title={detail.name}
       description={detail.email}
       icon={<AvatarUser u={detail} besar />}
       size="xl"
       footer={
         <div className="flex items-center gap-2 w-full">
           {detail.id !== currentUser?.id && (
             <button
               type="button"
               onClick={() => handleDeleteUser(detail)}
               className="mr-auto inline-flex items-center gap-1.5 px-3 py-2 rounded-md border text-xs font-semibold bg-clay-wash/40 text-clay border-clay-line/50 hover:bg-clay-wash transition"
             >
               <Trash2 size={13} /> Hapus
             </button>
           )}
           <button
             type="button"
             onClick={() => setDetailId(null)}
             className="ml-auto px-4 py-2 rounded-md bg-surface-alt text-ink-soft text-xs font-semibold hover:text-ink transition"
           >
             Tutup
           </button>
         </div>
       }
     >
       <div className="space-y-5">
         <div className="grid sm:grid-cols-2 gap-4">
           <section>
             <h4 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted mb-2">Akun</h4>
             <dl className="text-xs divide-y divide-line/70 border border-line rounded-md">
               <BarisDetail label="Role"><RoleBadge role={detail.role} /></BarisDetail>
               <BarisDetail label="Status"><StatusBadgeUser status={detail.status} /></BarisDetail>
               <BarisDetail label="Login">
                 {detail.authProvider === 'google' ? (
                   <span className="inline-flex items-center gap-1"><Globe size={12} className="text-sea" /> Google</span>
                 ) : 'Email & password'}
               </BarisDetail>
               <BarisDetail label="Telepon">
                 {detail.phone ? <span className="font-mono">+{detail.phone}</span> : <span className="text-ink-faint">belum diisi</span>}
               </BarisDetail>
               <BarisDetail label="ID">
                 <span className="inline-flex items-center gap-1.5">
                   <span className="font-mono text-[11px]">{detail.id}</span>
                   <TombolSalin teks={detail.id} label="Salin ID" />
                 </span>
               </BarisDetail>
             </dl>
           </section>
           <section>
             <h4 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted mb-2">Kuota</h4>
             {detail.role === 'admin' ? (
               <div className="border border-line rounded-md p-3 text-xs text-ink-soft">
                 <span className="text-pine font-semibold">Tanpa batas.</span> Akun admin tidak dihitung kuotanya.
               </div>
             ) : (() => {
               const k = infoKuota(detail);
               return (
                 <div className="border border-line rounded-md p-3 space-y-2 text-xs">
                   <div className="flex items-baseline justify-between gap-2">
                     <span className={`text-lg font-bold font-mono tabular-nums ${k.habis ? 'text-clay' : 'text-ink'}`}>
                       {k.used.toLocaleString('id-ID')}
                       <span className="text-xs font-normal text-ink-muted"> / {k.limit.toLocaleString('id-ID')} pesan</span>
                     </span>
                     <span className={`tabular-nums ${k.habis ? 'text-clay' : k.hampirHabis ? 'text-honey-deep' : 'text-ink-muted'}`}>{k.pct}%</span>
                   </div>
                   <BilahKuota k={k} />
                   <p className="text-ink-muted">
                     Periode per {LABEL_PERIODE[k.period]}{k.reset ? `, dihitung ulang ${k.reset}` : ''}.
                     {k.habis && <span className="text-clay"> Kuota habis: pesan baru ditolak sampai periode berganti.</span>}
                   </p>
                 </div>
               );
             })()}
           </section>
         </div>

         <section>
           <h4 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted mb-2">Tindakan</h4>
           <div className="grid sm:grid-cols-2 gap-2">
             <TombolTindakan ikon={<Edit3 size={15} />} judul="Edit data & kuota" ket="Nama, telepon, role, status, limit kuota" onClick={() => bukaEdit(detail)} />
             <TombolTindakan ikon={<FileText size={15} />} judul="Lihat log" ket="Riwayat pesan dan sesi milik pengguna" onClick={() => handleOpenLogs(detail)} />
             <TombolTindakan ikon={<Key size={15} />} nada="honey" judul="Rotasi API key" ket="Key lama langsung berhenti berlaku" onClick={() => handleRotateKey(detail)} />
             {detail.authProvider !== 'google' ? (
               <TombolTindakan ikon={<Lock size={15} />} judul="Reset password" ket="Pasang password baru untuk login panel" onClick={() => bukaResetPassword(detail)} />
             ) : (
               <div className="flex items-start gap-3 p-3 rounded-md border border-dashed border-line text-xs text-ink-muted">
                 <Lock size={15} className="shrink-0 mt-0.5 text-ink-faint" />
                 <span>Login lewat Google, jadi tidak memakai password panel.</span>
               </div>
             )}
             {detail.role !== 'admin' && (
               <TombolTindakan
                 ikon={<RectangleEllipsis size={15} />}
                 judul={detail.hasBlastPin ? 'Reset PIN Blast' : 'Pasang PIN Blast'}
                 ket={detail.hasBlastPin ? 'PIN sudah terpasang' : 'PIN belum ada; user diminta membuat saat membuka Blast'}
                 onClick={() => bukaResetPin(detail)}
               />
             )}
             <TombolTindakan
               ikon={<Link2 size={15} />}
               judul="Link akses Blast"
               ket={detail.hasBlastToken ? 'Lihat atau salin link login Blast Dashboard' : 'Link belum dibuat'}
               onClick={() => handleViewBlastLink(detail)}
             />
           </div>
         </section>
       </div>
     </Modal>
   )}

 {showEditModal && selectedUser && (
 <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-ink/75 backdrop-blur-xs animate-in fade-in duration-150">
 <div className="bg-surface border border-line rounded-md w-full max-w-md p-5 sm:p-6 space-y-4">
 <div className="flex items-center justify-between border-b border-line pb-3">
 <h3 className="text-base font-bold text-ink flex items-center gap-2">
 <Edit3 size={16} className="text-sea" />
 <span>Edit Pengguna: {selectedUser.name}</span>
 </h3>
 <button onClick={() => setShowEditModal(false)} className="text-ink-muted hover:text-ink-soft">
 <X size={18} />
 </button>
 </div>

 <form onSubmit={handleEditSubmit} className="space-y-3.5">
 <div>
 <label className="block text-xs font-medium text-ink-muted mb-1">Nama</label>
 <input
 type="text"
 required
 value={editForm.name}
 onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink focus:outline-none focus:border-sea-line"
 />
 </div>

 <div>
 <label className="block text-xs font-medium text-ink-muted mb-1">
 Nomor Telepon <span className="text-ink-faint font-normal">(opsional)</span>
 </label>
 <input
 type="tel"
 value={editForm.phone}
 onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })}
 placeholder="08123456789"
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink focus:outline-none focus:border-sea-line font-mono"
 />
 <p className="text-[10px] text-ink-faint mt-1">
 Kosongkan untuk menghapus nomor.
 </p>
 </div>

 <div className="grid grid-cols-2 gap-2.5">
 <div>
 <label className="block text-xs font-medium text-ink-muted mb-1">Role</label>
 <select
 value={editForm.role}
 onChange={(e: any) => setEditForm({ ...editForm, role: e.target.value })}
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink-soft focus:outline-none focus:border-sea-line"
 >
 <option value="user">User Free</option>
 <option value="subscription">Subscription (Custom Quota)</option>
 <option value="admin">Super Admin</option>
 </select>
 </div>

 <div>
 <label className="block text-xs font-medium text-ink-muted mb-1">Status Akun</label>
 <select
 value={editForm.status}
 onChange={(e: any) => setEditForm({ ...editForm, status: e.target.value })}
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink-soft focus:outline-none focus:border-sea-line"
 >
 <option value="active">Aktif</option>
 <option value="suspended">Suspended</option>
 </select>
 </div>
 </div>

 {editForm.role !== 'admin' && (
 <div className="bg-surface-sunken/60 p-3 rounded-md border border-line space-y-2.5">
 <div className="flex items-center gap-1.5 text-xs text-sea font-semibold">
 <Sliders size={13} />
 <span>Pengaturan Batas Kuota Dinamis</span>
 </div>

 <div className="grid grid-cols-2 gap-2.5">
 <div>
 <label className="block text-[11px] font-medium text-ink-muted mb-1">Siklus Periode</label>
 <select
 value={editForm.quotaPeriod}
 onChange={(e: any) => setEditForm({ ...editForm, quotaPeriod: e.target.value })}
 className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-xs text-ink-soft focus:outline-none focus:border-sea-line"
 >
 <option value="daily">Harian (Daily)</option>
 <option value="weekly">Mingguan (Weekly)</option>
 <option value="monthly">Bulanan (Monthly)</option>
 </select>
 </div>

 <div>
 <label className="block text-[11px] font-medium text-ink-muted mb-1">Limit Pesan</label>
 <input
 type="number"
 value={editForm.quotaLimit}
 onChange={(e) => setEditForm({ ...editForm, quotaLimit: Number(e.target.value) })}
 className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-xs text-ink focus:outline-none focus:border-sea-line"
 />
 </div>
 </div>
 <p className="text-[10px] text-ink-faint">Default: 100 pesan/minggu. Mengubah siklus periode akan mereset jadwal hitung.</p>
 </div>
 )}

 <div className="flex items-center justify-end gap-2 pt-2 border-t border-line">
 <button
 type="button"
 onClick={() => setShowEditModal(false)}
 className="px-3.5 py-2 text-xs font-semibold text-ink-muted hover:text-ink-soft bg-surface-alt rounded-lg transition-colors"
 >
 Batal
 </button>
 <button
 type="submit"
 className="px-4 py-2 text-xs font-semibold text-surface bg-sea hover:bg-sea rounded-lg transition-colors"
 >
 Simpan Perubahan
 </button>
 </div>
 </form>
 </div>
 </div>
 )}

 {/* MODAL: TAMBAH USER */}
 {showCreateModal && (
   <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-ink/75 backdrop-blur-xs animate-in fade-in duration-150">
     <div className="bg-surface border border-line rounded-md w-full max-w-md p-5 sm:p-6 space-y-4">
       <div className="flex items-center justify-between border-b border-line pb-3">
         <h3 className="text-base font-bold text-ink flex items-center gap-2">
           <UserPlus size={16} className="text-sea" />
           <span>Tambah Pengguna</span>
         </h3>
         <button onClick={() => setShowCreateModal(false)} className="text-ink-muted hover:text-ink-soft">
           <X size={18} />
         </button>
       </div>

       <form onSubmit={handleCreateSubmit} className="space-y-3.5">
         <div>
           <label className="block text-xs font-medium text-ink-muted mb-1">Nama</label>
           <input
             type="text"
             required
             value={createForm.name}
             onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
             className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink focus:outline-none focus:border-sea-line"
           />
         </div>

         <div>
           <label className="block text-xs font-medium text-ink-muted mb-1">Email</label>
           <input
             type="email"
             required
             value={createForm.email}
             onChange={(e) => setCreateForm({ ...createForm, email: e.target.value })}
             className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink focus:outline-none focus:border-sea-line"
           />
         </div>

         <div>
           <label className="block text-xs font-medium text-ink-muted mb-1">Password</label>
           <input
             type="password"
             required
             minLength={6}
             placeholder="Minimal 6 karakter"
             value={createForm.password}
             onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })}
             className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink focus:outline-none focus:border-sea-line"
           />
         </div>

         <div>
           <label className="block text-xs font-medium text-ink-muted mb-1">
             Nomor Telepon <span className="text-ink-faint font-normal">(opsional)</span>
           </label>
           <input
             type="tel"
             value={createForm.phone}
             onChange={(e) => setCreateForm({ ...createForm, phone: e.target.value })}
             placeholder="08123456789"
             className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink focus:outline-none focus:border-sea-line font-mono"
           />
           <p className="text-[10px] text-ink-faint mt-1">
             Format 08xx, +62xxx, atau 62xxx. Disimpan seragam sebagai 628xxx.
           </p>
         </div>

         <div>
           <label className="block text-xs font-medium text-ink-muted mb-1">Role</label>
           <select
             value={createForm.role}
             onChange={(e: any) => setCreateForm({ ...createForm, role: e.target.value })}
             className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink-soft focus:outline-none focus:border-sea-line"
           >
             <option value="user">User Free</option>
             <option value="subscription">Subscription (Custom Quota)</option>
             <option value="admin">Super Admin</option>
           </select>
         </div>

         {createForm.role !== 'admin' && (
           <div className="bg-surface-sunken/60 p-3 rounded-md border border-line space-y-2.5">
             <div className="flex items-center gap-1.5 text-xs text-sea font-semibold">
               <Sliders size={13} />
               <span>Pengaturan Batas Kuota Dinamis</span>
             </div>

             <div className="grid grid-cols-2 gap-2.5">
               <div>
                 <label className="block text-[11px] font-medium text-ink-muted mb-1">Siklus Periode</label>
                 <select
                   value={createForm.quotaPeriod}
                   onChange={(e: any) => setCreateForm({ ...createForm, quotaPeriod: e.target.value })}
                   className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-xs text-ink-soft focus:outline-none focus:border-sea-line"
                 >
                   <option value="daily">Harian (Daily)</option>
                   <option value="weekly">Mingguan (Weekly)</option>
                   <option value="monthly">Bulanan (Monthly)</option>
                 </select>
               </div>

               <div>
                 <label className="block text-[11px] font-medium text-ink-muted mb-1">Limit Pesan</label>
                 <input
                   type="number"
                   min={1}
                   value={createForm.quotaLimit}
                   onChange={(e) => setCreateForm({ ...createForm, quotaLimit: Number(e.target.value) })}
                   className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-xs text-ink focus:outline-none focus:border-sea-line"
                 />
               </div>
             </div>

             <p className="text-[11px] text-ink-muted">
               Limit dihitung per siklus yang dipilih dan otomatis direset saat siklus berakhir.
             </p>
           </div>
         )}

         <div className="flex items-center justify-end gap-2 pt-1 border-t border-line">
           <button
             type="button"
             onClick={() => setShowCreateModal(false)}
             className="px-3.5 py-2 text-xs font-semibold text-ink-muted hover:text-ink-soft bg-surface-alt rounded-lg transition-colors"
           >
             Batal
           </button>
           <button
             type="submit"
             className="px-4 py-2 text-xs font-semibold text-surface bg-sea hover:bg-sea rounded-lg transition-colors"
           >
             Simpan
           </button>
         </div>
       </form>
     </div>
   </div>
 )}

 {/* MODAL: RESET PASSWORD */}
 {showResetModal && selectedUser && (
 <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-ink/75 backdrop-blur-xs animate-in fade-in duration-150">
 <div className="bg-surface border border-line rounded-md w-full max-w-sm p-5 space-y-4">
 <div className="flex items-center justify-between border-b border-line pb-3">
 <h3 className="text-base font-bold text-ink flex items-center gap-2">
 <Lock size={16} className="text-sea" />
 <span>Reset Password</span>
 </h3>
 <button onClick={() => setShowResetModal(false)} className="text-ink-muted hover:text-ink-soft">
 <X size={18} />
 </button>
 </div>

 <p className="text-xs text-ink-muted">
 Masukkan password baru untuk pengguna <b className="text-ink-soft">{selectedUser.name}</b>.
 </p>

 <form onSubmit={handleResetPasswordSubmit} className="space-y-4">
 <div>
 <input
 type="password"
 required
 minLength={6}
 placeholder="Password baru (min 6 karakter)"
 value={newPassword}
 onChange={(e) => setNewPassword(e.target.value)}
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink focus:outline-none focus:border-sea-line"
 />
 </div>

 <div className="flex items-center justify-end gap-2 pt-1 border-t border-line">
 <button
 type="button"
 onClick={() => setShowResetModal(false)}
 className="px-3.5 py-2 text-xs font-semibold text-ink-muted hover:text-ink-soft bg-surface-alt rounded-lg transition-colors"
 >
 Batal
 </button>
 <button
 type="submit"
 className="px-4 py-2 text-xs font-semibold text-surface bg-sea hover:bg-sea rounded-lg transition-colors"
 >
 Ganti Password
 </button>
 </div>
 </form>
 </div>
 </div>
 )}

 {/* MODAL: RESET / PASANG PIN BLAST DASHBOARD */}
 {showResetPinModal && selectedUser && (
 <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-ink/75 backdrop-blur-xs animate-in fade-in duration-150">
 <div className="bg-surface border border-line rounded-md w-full max-w-sm p-5 space-y-4">
 <div className="flex items-center justify-between border-b border-line pb-3">
 <h3 className="text-base font-bold text-ink flex items-center gap-2">
 <KeyRound size={16} className="text-honey" />
 <span>PIN Blast Dashboard</span>
 </h3>
 <button onClick={() => setShowResetPinModal(false)} className="text-ink-muted hover:text-ink-soft">
 <X size={18} />
 </button>
 </div>

 <p className="text-xs text-ink-muted">
 PIN ini dipakai pengguna <b className="text-ink-soft">{selectedUser.name}</b> untuk membuka
 WhatsApp Blast Dashboard. Status saat ini:{' '}
 {selectedUser.hasBlastPin ? (
 <b className="text-honey">sudah terpasang</b>
 ) : (
 <b className="text-ink-soft">belum ada</b>
 )}
 </p>

 <form onSubmit={handleResetPinSubmit} className="space-y-4">
 <div>
 <input
 type="text"
 inputMode="numeric"
 autoComplete="off"
 maxLength={6}
 placeholder="PIN baru — 6 digit angka"
 value={newPin}
 onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
 className="w-full bg-surface-sunken border border-line rounded-lg px-3 py-2 text-xs sm:text-sm text-ink tracking-[0.4em] text-center font-mono focus:outline-none focus:border-sea-line"
 />
 <p className="text-[11px] text-ink-muted mt-1.5">
 Kosongkan lalu simpan untuk <b className="text-ink-soft">menghapus PIN</b> — pengguna akan
 diminta memasang PIN baru sendiri saat membuka Blast Dashboard.
 </p>
 </div>

 <div className="flex items-center justify-end gap-2 pt-1 border-t border-line">
 <button
 type="button"
 onClick={() => setShowResetPinModal(false)}
 className="px-3.5 py-2 text-xs font-semibold text-ink-muted hover:text-ink-soft bg-surface-alt rounded-lg transition-colors"
 >
 Batal
 </button>
 <button
 type="submit"
 className="px-4 py-2 text-xs font-semibold text-surface bg-honey hover:bg-honey-deep rounded-lg transition-colors"
 >
 {newPin.trim() ? 'Pasang PIN' : 'Hapus PIN'}
 </button>
 </div>
 </form>
 </div>
 </div>
 )}

 {/* MODAL: LIHAT LINK AKSES BLAST DASHBOARD (read-only) */}
 {showBlastLinkModal && selectedUser && (
 <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-ink/75 backdrop-blur-xs animate-in fade-in duration-150">
 <div className="bg-surface border border-line rounded-md w-full max-w-lg p-5 space-y-4">
 <div className="flex items-center justify-between border-b border-line pb-3">
 <h3 className="text-base font-bold text-ink flex items-center gap-2">
 <Link2 size={16} className="text-sea" />
 <span>Link Akses Blast Dashboard</span>
 </h3>
 <button onClick={() => setShowBlastLinkModal(false)} className="text-ink-muted hover:text-ink-soft">
 <X size={18} />
 </button>
 </div>

 <p className="text-xs text-ink-muted">
 Link akses milik <b className="text-ink-soft">{selectedUser.name}</b> ({selectedUser.email}).
 Tampilan ini hanya untuk membaca — link tidak dibuat ulang di sini.
 </p>

 {blastLink.loading ? (
 <div className="p-4 bg-surface-sunken border border-line rounded-md flex items-center justify-center gap-2 text-xs text-ink-muted">
 <RefreshCw size={16} className="animate-spin text-sea" />
 <span>Memuat link akses...</span>
 </div>
 ) : blastLink.error ? (
 <div className="p-3 bg-clay-wash/40 border border-clay-line/50 rounded-md text-xs text-clay-deep flex items-center gap-2">
 <AlertCircle size={14} className="shrink-0" />
 <span>{blastLink.error}</span>
 </div>
 ) : blastLink.hasToken && blastLink.url ? (
 <div className="space-y-3">
 <div className="flex items-center gap-2 p-2 bg-surface-sunken border border-line rounded-md">
 <div className="flex-1 px-2.5 font-mono text-xs text-ink truncate select-all">
 {blastLink.url}
 </div>
 <button
 onClick={handleCopyBlastLink}
 className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition shrink-0 ${
 blastLinkCopied ? 'bg-pine text-surface' : 'bg-surface-alt hover:bg-surface-alt text-ink'
 }`}
 >
 {blastLinkCopied ? <Check size={13} /> : <Copy size={13} />}
 <span>{blastLinkCopied ? 'Tersalin' : 'Salin'}</span>
 </button>
 </div>

 <a
 href={blastLink.url}
 target="_blank"
 rel="noopener noreferrer"
 className="w-full py-2.5 bg-sea hover:bg-sea-soft text-surface font-bold rounded-md text-xs transition flex items-center justify-center gap-2"
 >
 <span>Buka Blast Dashboard</span>
 <ExternalLink size={14} />
 </a>

 <p className="text-[11px] text-ink-muted leading-relaxed">
 Membuka link ini tetap meminta <b className="text-ink-soft">PIN 6 digit</b> milik pengguna.
 Kalau PIN-nya lupa, reset lewat tombol PIN di baris pengguna.
 </p>
 </div>
 ) : (
 <div className="p-4 bg-honey-wash/30 border border-honey-line/40 rounded-md space-y-2">
 <div className="flex items-start gap-2.5">
 <AlertCircle size={16} className="text-honey shrink-0 mt-0.5" />
 <div>
 <h4 className="text-xs font-bold text-honey-deep">Link belum pernah dibuat</h4>
 <p className="text-[11px] text-honey-deep/80 mt-0.5">
 {blastLink.message || 'Pengguna ini belum membuka menu Blast App, jadi token aksesnya belum terbit.'}
 </p>
 </div>
 </div>
 <p className="text-[11px] text-ink-muted pt-1">
 Token <b>tidak dibuat otomatis</b> dari halaman ini. Minta pengguna membuka panel, klik
 <b className="text-ink-soft"> Blast App</b> di kanan atas, lalu salin link dari sana.
 {!selectedUser.hasBlastPin && ' PIN-nya juga belum dipasang.'}
 </p>
 </div>
 )}

 <div className="flex items-center justify-end pt-2 border-t border-line">
 <button
 onClick={() => setShowBlastLinkModal(false)}
 className="px-4 py-2 text-xs font-semibold text-ink-muted hover:text-ink-soft bg-surface-alt rounded-lg transition-colors"
 >
 Tutup
 </button>
 </div>
 </div>
 </div>
 )}
 {/* MODAL: LOG AKTIVITAS PENGGUNA */}
{showLogsModal && selectedUser && (
  <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-ink/75 backdrop-blur-xs animate-in fade-in duration-150">
    <div className="bg-surface border border-line rounded-md w-full max-w-3xl max-h-[88vh] flex flex-col">
      <div className="flex items-center justify-between border-b border-line p-5 pb-3">
        <h3 className="text-base font-bold text-ink flex items-center gap-2">
          <FileText size={16} className="text-sea" />
          <span>Log Aktivitas: {selectedUser.name}</span>
        </h3>
        <button onClick={() => setShowLogsModal(false)} className="text-ink-muted hover:text-ink-soft">
          <X size={18} />
        </button>
      </div>

      {/* Tab */}
      <div className="flex items-center gap-1 px-5 pt-3 border-b border-line">
        {([
          ['messages', 'Pesan', MessageSquare],
          ['sessions', 'Sesi', Smartphone],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            onClick={() => setLogsTab(key)}
            className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold border-b-2 transition-colors ${
              logsTab === key
                ? 'border-sea text-sea'
                : 'border-transparent text-ink-muted hover:text-ink-soft'
            }`}
          >
            <Icon size={13} />
            <span>{label}</span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-surface-alt text-ink-muted">
              {key === 'messages' ? logsData?.messages?.length ?? 0 : logsData?.sessions?.length ?? 0}
            </span>
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto p-5">
        {logsLoading ? (
          <p className="py-10 text-center text-xs text-ink-faint">Memuat log aktivitas...</p>
        ) : !logsData ? (
          <p className="py-10 text-center text-xs text-ink-faint">Tidak ada data.</p>
        ) : logsTab === 'messages' ? (
          logsData.messages.length === 0 ? (
            <p className="py-10 text-center text-xs text-ink-faint">Belum ada pesan untuk pengguna ini.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-ink-soft min-w-[640px]">
                <thead className="bg-surface-sunken/60 uppercase tracking-wider text-ink-muted border-b border-line font-semibold text-[11px]">
                  <tr>
                    <th className="py-2.5 px-3">Tujuan</th>
                    <th className="py-2.5 px-3">Isi</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">Masuk Antrean</th>
                    <th className="py-2.5 px-3 text-right">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/60">
                  {logsData.messages.map((m: any) => (
                    <tr key={m.id} className="hover:bg-surface-sunken/40">
                      <td className="py-2.5 px-3 font-mono text-[11px]">{m.to}</td>
                      <td className="py-2.5 px-3 max-w-[240px] truncate">
                        {m.text || m.caption || (m.mediaType ? `[${m.mediaType}]` : '—')}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="inline-flex flex-col items-start gap-0.5">
                          <span className="inline-flex items-center gap-1">
                            {STATUS_TIDAK_SUKSES.has(m.status) ? (
                              <XCircle size={12} className="text-clay" />
                            ) : m.status === 'queued' || m.status === 'pending' ? (
                              <Clock size={12} className="text-honey" />
                            ) : (
                              <CheckCircle2 size={12} className="text-sea" />
                            )}
                            {LABEL_STATUS_PESAN[m.status] || m.status}
                          </span>
                          <JamStatus status={m.status} statusTimes={m.statusTimes} />
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-ink-muted whitespace-nowrap">{fmtWaktu(m.timestamp)}</td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          onClick={() => setSelectedMsg(m)}
                          className="inline-flex items-center gap-1 text-sea hover:text-sea-deep"
                        >
                          <Eye size={12} />
                          <span>Lihat</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : logsData.sessions.length === 0 ? (
          <p className="py-10 text-center text-xs text-ink-faint">Belum ada sesi untuk pengguna ini.</p>
        ) : (
          <div className="space-y-2.5">
            {logsData.sessions.map((s: any) => (
              <div key={s.id} className="bg-surface-sunken/50 border border-line rounded-md p-3.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-ink truncate">{s.name}</p>
                    <p className="text-[11px] text-ink-muted font-mono">{s.phone || '—'}</p>
                  </div>
                  <span className={`text-[11px] px-2 py-0.5 rounded border ${
                    s.status === 'connected'
                      ? 'bg-sea-wash/60 text-sea border-sea-line'
                      : 'bg-surface-alt text-ink-muted border-line'
                  }`}>
                    {s.status}
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-3 text-[11px]">
                  <div>
                    <p className="text-ink-muted">Terkirim hari ini</p>
                    <p className="text-ink font-semibold">{s.messagesSentToday ?? 0}</p>
                  </div>
                  <div>
                    <p className="text-ink-muted">Delivery rate</p>
                    <p className="text-ink font-semibold">{s.deliveryRate ?? 0}%</p>
                  </div>
                  <div>
                    <p className="text-ink-muted">Risk score</p>
                    <p className="text-ink font-semibold">{s.riskScore ?? 0}</p>
                  </div>
                  <div>
                    <p className="text-ink-muted">Warmup hari</p>
                    <p className="text-ink font-semibold">{s.warmupDay ?? 0}</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-end p-5 pt-3 border-t border-line">
        <button
          onClick={() => setShowLogsModal(false)}
          className="px-4 py-2 text-xs font-semibold text-ink-muted hover:text-ink-soft bg-surface-alt rounded-lg transition-colors"
        >
          Tutup
        </button>
      </div>
    </div>
  </div>
)}

{/* MODAL: DETAIL PESAN */}
{selectedMsg && (
  <div className="fixed inset-0 z-[60] flex items-center justify-center p-3 sm:p-4 bg-ink/80 backdrop-blur-sm animate-in fade-in duration-150">
    <div className="bg-surface border border-line rounded-md w-full max-w-lg max-h-[85vh] flex flex-col">
      <div className="flex items-center justify-between border-b border-line p-5 pb-3">
        <h3 className="text-base font-bold text-ink flex items-center gap-2">
          <MessageSquare size={16} className="text-sea" />
          <span>Detail Pesan</span>
        </h3>
        <button onClick={() => setSelectedMsg(null)} className="text-ink-muted hover:text-ink-soft">
          <X size={18} />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-5 space-y-3">
        {([
          ['ID', selectedMsg.id],
          ['Sesi', selectedMsg.sessionId],
          ['Tujuan', selectedMsg.to],
          ['Status', LABEL_STATUS_PESAN[selectedMsg.status] || selectedMsg.status],
          ['Waktu', fmtWaktu(selectedMsg.timestamp)],
          ['Prioritas', selectedMsg.priority || 'normal'],
          ['ID pesan WhatsApp', selectedMsg.waMessageId],
          ['Media', selectedMsg.mediaType ? `${selectedMsg.mediaType}${selectedMsg.mediaMimeType ? ` (${selectedMsg.mediaMimeType})` : ''}` : null],
          ['Berkas', selectedMsg.fileName],
          ['Detail error', selectedMsg.errorDetail],
        ] as const).map(([label, value]) =>
          value ? (
            <div key={label} className="grid grid-cols-[130px_1fr] gap-3 text-xs">
              <span className="text-ink-muted">{label}</span>
              <span className="text-ink-soft break-all">{String(value)}</span>
            </div>
          ) : null
        )}

        {/* Rincian waktu per tahap. `Waktu` di atas tetap waktu masuk antrean
            (`created_at`) supaya tabel dan modal menunjuk angka yang sama;
            blok ini yang menjawab "tiap tahap kapan". */}
        <div className="pt-3 border-t border-line">
          <p className="text-xs text-ink-muted mb-2">Waktu tiap tahap</p>
          {barisWaktuPesan.length > 0 ? (
            <div className="space-y-1.5">
              {barisWaktuPesan.map((b) => (
                <div key={b.status} className="grid grid-cols-[130px_1fr_92px] gap-3 text-xs items-baseline">
                  <span className="text-ink-muted">{b.tahap}</span>
                  <span className="text-ink-soft font-mono">{b.jam}</span>
                  <span className="text-ink-faint font-mono text-[11px] text-right">{b.selisih ?? '—'}</span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-ink-faint">
              Tidak ada catatan waktu per tahap untuk pesan ini. Pencatatan baru aktif untuk pesan yang dikirim setelah fitur ini dipasang.
            </p>
          )}
        </div>

        {(selectedMsg.text || selectedMsg.caption) && (
          <div className="pt-2 border-t border-line">
            <p className="text-xs text-ink-muted mb-1.5">Isi pesan</p>
            <p className="text-xs text-ink-soft whitespace-pre-wrap bg-surface-sunken border border-line rounded-md p-3">
              {selectedMsg.text || selectedMsg.caption}
            </p>
          </div>
        )}
      </div>

      <div className="flex items-center justify-end p-5 pt-3 border-t border-line">
        <button
          onClick={() => setSelectedMsg(null)}
          className="px-4 py-2 text-xs font-semibold text-ink-muted hover:text-ink-soft bg-surface-alt rounded-lg transition-colors"
        >
          Tutup
        </button>
      </div>
    </div>
  </div>
)}

{/* Modal Dialog Konfirmasi Custom */}
 {confirmModal.isOpen && (
 <div className="fixed inset-0 bg-ink/80 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-in fade-in duration-150">
 <div className="bg-surface border border-line rounded-md max-w-md w-full p-6 space-y-4">
 <div className="flex items-center gap-3">
 <div className={`p-2.5 rounded-md ${
 confirmModal.confirmVariant === 'danger'
 ? 'bg-clay-wash/80 text-clay border border-clay-line/60'
 : 'bg-honey-wash/80 text-honey border border-honey-line/60'
 }`}>
 <AlertTriangle size={20} />
 </div>
 <h3 className="text-base font-bold text-ink">{confirmModal.title}</h3>
 </div>
 <p className="text-xs text-ink-soft leading-relaxed">{confirmModal.message}</p>
 <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-line">
 <button
 onClick={() => setConfirmModal((prev) => ({ ...prev, isOpen: false }))}
 className="px-4 py-2 bg-surface-alt hover:bg-surface-alt text-ink-soft rounded-md text-xs font-semibold transition cursor-pointer"
 >
 Batal
 </button>
 <button
 onClick={confirmModal.onConfirm}
 className={`px-4 py-2 text-surface rounded-md text-xs font-semibold transition cursor-pointer ${
 confirmModal.confirmVariant === 'danger'
 ? 'bg-clay hover:bg-clay shadow-red-950'
 : 'bg-honey hover:bg-honey shadow-amber-950'
 }`}
 >
 {confirmModal.confirmText}
 </button>
 </div>
 </div>
 </div>
 )}
 </div>
 );
};
