import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, Plus, Trash2, RefreshCw, Loader2, MessageSquare, ShieldOff, Send, Pencil, ArrowLeft, Search,
  Image as ImageIcon, MapPin, Type, FileText, Layers, Link2, RotateCcw, PlayCircle, PauseCircle, X,
} from 'lucide-react';
import {
  apiGetChatbotFlows, apiCreateChatbotFlow, apiUpdateChatbotFlow, apiDeleteChatbotFlow,
  apiTestChatbot, apiGetChatbotSessions, apiGetChatbotOptouts, apiDeleteChatbotOptout,
  apiResumeChatbotContact, apiGetSessions, apiGetInboundConversations, apiGetInboundConversation,
} from '../api';
import { Modal, ConfirmDialog } from './ui/Modal';

interface Step {
  id: string;
  reply: string;
  next?: Record<string, string>;
  end?: boolean;
}

type JenisMedia = 'image' | 'video' | 'audio' | 'document';

/** Isi balasan bot; bentuknya sama dengan template Blast Dashboard. */
interface Balasan {
  type: 'text' | 'media' | 'location';
  text?: string | null;
  mediaUrl?: string | null;
  mediaType?: JenisMedia | null;
  fileName?: string | null;
  location?: { latitude: number; longitude: number; name?: string | null; address?: string | null } | null;
}

interface Flow {
  id: string;
  sessionId: string | null;
  name: string;
  enabled: boolean;
  priority: number;
  matchType: 'exact' | 'contains' | 'regex' | 'keyword';
  matchValue: string;
  replyText: string | null;
  replyMediaUrl: string | null;
  replyMessage: Balasan | null;
  templateId: string | null;
  templateTitle: string | null;
  steps: Step[] | null;
  cooldownSeconds: number;
}

interface SesiBot {
  sessionId: string;
  contactPhone: string;
  currentFlowId: string | null;
  currentStep: string | null;
  flowName: string | null;
  botPausedUntil: number | null;
  lastActivityAt: string;
}

interface Optout {
  sessionId: string;
  contactPhone: string;
  reason: string | null;
  createdAt: string;
}

interface Percakapan {
  sessionId: string;
  fromPhone: string;
  pushName: string | null;
  lastText: string | null;
  lastAt: string;
  total: number;
}

interface Bubble {
  id: string;
  type: string;
  text: string | null;
  caption?: string | null;
  mime?: string | null;
  at: string | null;
}

/** Satu baris simulasi: pesan contoh atau balasan bot. */
interface BarisSimulasi {
  dari: 'kontak' | 'bot' | 'info';
  teks?: string;
  balasan?: Balasan | null;
  aturan?: string | null;
}

interface Props {
  showToast: (msg: string, type: 'success' | 'error' | 'info') => void;
}

const TIPE_COCOK: Array<{ value: Flow['matchType']; label: string; contoh: string; hint: string }> = [
  { value: 'keyword', label: 'Kata kunci', contoh: 'harga,biaya,price', hint: 'Pisahkan dengan koma; cocok bila salah satu kata muncul utuh.' },
  { value: 'contains', label: 'Mengandung', contoh: 'jam buka', hint: 'Cocok bila pesan memuat rangkaian ini di mana saja.' },
  { value: 'exact', label: 'Persis sama', contoh: 'menu', hint: 'Seluruh pesan harus sama (tidak peka huruf besar/kecil).' },
  { value: 'regex', label: 'Regex', contoh: '^(halo|hai)\\b', hint: 'Pola lanjutan, tidak peka huruf besar/kecil.' },
];

const JENIS_MEDIA: Array<{ value: JenisMedia; label: string }> = [
  { value: 'image', label: 'Gambar' },
  { value: 'video', label: 'Video' },
  { value: 'document', label: 'Dokumen' },
  { value: 'audio', label: 'Audio' },
];

interface FormAturan {
  name: string;
  matchType: Flow['matchType'];
  matchValue: string;
  priority: string;
  cooldownSeconds: string;
  sessionId: string;
  jenis: Balasan['type'];
  teks: string;
  mediaUrl: string;
  mediaType: JenisMedia;
  fileName: string;
  lat: string;
  lng: string;
  namaLokasi: string;
  alamat: string;
  /** `true` = balasan tetap diambil dari template; `false` = ditulis sendiri. */
  pakaiTemplate: boolean;
}

const formKosong: FormAturan = {
  name: '',
  matchType: 'keyword',
  matchValue: '',
  priority: '100',
  cooldownSeconds: '0',
  sessionId: '',
  jenis: 'text',
  teks: '',
  mediaUrl: '',
  mediaType: 'image',
  fileName: '',
  lat: '',
  lng: '',
  namaLokasi: '',
  alamat: '',
  pakaiTemplate: false,
};

/** Balasan efektif aturan, dengan urutan yang sama seperti backend (`balasanAturan`). */
function balasanAturan(f: Pick<Flow, 'replyMessage' | 'replyText' | 'replyMediaUrl'>): Balasan | null {
  if (f.replyMessage) return f.replyMessage;
  if (f.replyMediaUrl) return { type: 'media', mediaUrl: f.replyMediaUrl, mediaType: 'image', text: f.replyText };
  if (f.replyText?.trim()) return { type: 'text', text: f.replyText };
  return null;
}

function formDariFlow(flow: Flow): FormAturan {
  const b = balasanAturan(flow);
  return {
    ...formKosong,
    name: flow.name,
    matchType: flow.matchType,
    matchValue: flow.matchValue,
    priority: String(flow.priority),
    cooldownSeconds: String(flow.cooldownSeconds),
    sessionId: flow.sessionId || '',
    jenis: b?.type ?? 'text',
    teks: b?.text ?? '',
    mediaUrl: b?.mediaUrl ?? '',
    mediaType: (b?.mediaType as JenisMedia) || 'image',
    fileName: b?.fileName ?? '',
    lat: b?.location ? String(b.location.latitude) : '',
    lng: b?.location ? String(b.location.longitude) : '',
    namaLokasi: b?.location?.name ?? '',
    alamat: b?.location?.address ?? '',
    pakaiTemplate: Boolean(flow.templateId),
  };
}

/** Periksa isian; kunci = nama field, nilai = pesan kesalahan. */
function validasiForm(f: FormAturan, langkah: boolean): Partial<Record<keyof FormAturan, string>> {
  const e: Partial<Record<keyof FormAturan, string>> = {};
  if (!f.name.trim()) e.name = 'Nama aturan wajib diisi';
  if (!f.matchValue.trim()) e.matchValue = 'Isi pemicu aturan';
  if (f.matchType === 'regex' && f.matchValue.trim()) {
    try { new RegExp(f.matchValue, 'i'); } catch { e.matchValue = 'Pola regex tidak valid'; }
  }
  const prio = Number(f.priority);
  if (f.priority.trim() === '' || !Number.isInteger(prio) || prio < 0 || prio > 10000) e.priority = 'Bilangan bulat 0–10000';
  const jeda = Number(f.cooldownSeconds);
  if (f.cooldownSeconds.trim() === '' || !Number.isInteger(jeda) || jeda < 0 || jeda > 86400) e.cooldownSeconds = 'Bilangan bulat 0–86400 detik';
  if (langkah || f.pakaiTemplate) return e;
  if (f.jenis === 'text' && !f.teks.trim()) e.teks = 'Tulis isi balasan';
  if (f.jenis === 'media') {
    if (!/^https?:\/\/\S+$/i.test(f.mediaUrl.trim())) e.mediaUrl = 'URL http(s) yang bisa diunduh server';
  }
  if (f.jenis === 'location') {
    const lat = Number(f.lat);
    const lng = Number(f.lng);
    if (f.lat.trim() === '' || !Number.isFinite(lat) || lat < -90 || lat > 90) e.lat = 'Lintang −90 s.d. 90';
    if (f.lng.trim() === '' || !Number.isFinite(lng) || lng < -180 || lng > 180) e.lng = 'Bujur −180 s.d. 180';
  }
  return e;
}

function balasanDariForm(f: FormAturan): Balasan {
  if (f.jenis === 'media') {
    return {
      type: 'media',
      mediaUrl: f.mediaUrl.trim(),
      mediaType: f.mediaType,
      fileName: f.mediaType === 'document' && f.fileName.trim() ? f.fileName.trim() : null,
      text: f.teks.trim() ? f.teks : null,
    };
  }
  if (f.jenis === 'location') {
    return {
      type: 'location',
      location: {
        latitude: Number(f.lat),
        longitude: Number(f.lng),
        name: f.namaLokasi.trim() || null,
        address: f.alamat.trim() || null,
      },
    };
  }
  return { type: 'text', text: f.teks };
}

/**
 * Label sesi yang bisa dibaca manusia: nama nomor + status koneksi.
 *
 * `id` mentah (`sess-mu7l7bol`) tidak berarti apa-apa bagi operator yang punya
 * lebih dari satu nomor. Status ikut ditampilkan karena aturan untuk nomor yang
 * sedang terputus tidak akan pernah berbunyi.
 */
function labelSesi(s: any): string {
  const nama = s?.name || s?.id || 'tanpa nama';
  return s?.status ? `${nama} (${s.status})` : nama;
}

/** Waktu SQLite (`YYYY-MM-DD HH:MM:SS`, UTC) atau ISO → Date. */
function waktu(s: string | null | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? null : d;
}

const fmtTanggalJam = (s: string | null | undefined) =>
  waktu(s)?.toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) ?? '—';

/** Jam pendek untuk bubble: cukup `HH:MM`, tanggal sudah dipisah pemisah hari. */
function jam(s: string | null): string {
  return waktu(s)?.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) ?? '';
}

function labelHari(s: string | null): string {
  const d = waktu(s);
  if (!d) return '';
  const hariIni = new Date();
  const kemarin = new Date(Date.now() - 86400000);
  const samaHari = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (samaHari(d, hariIni)) return 'Hari ini';
  if (samaHari(d, kemarin)) return 'Kemarin';
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
}

/** Ikon + label jenis balasan untuk tabel dan pratinjau. */
function JenisBalasan({ b, langkah }: { b: Balasan | null; langkah?: number }) {
  const dasar = 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[10px] font-semibold whitespace-nowrap';
  if (langkah) return <span className={`${dasar} bg-sea-wash text-sea-deep border-sea-line/60`}><Layers size={10} /> Alur {langkah} langkah</span>;
  if (!b) return <span className={`${dasar} bg-clay-wash text-clay border-clay-line/60`}>Tanpa balasan</span>;
  if (b.type === 'media') {
    const label = JENIS_MEDIA.find((j) => j.value === b.mediaType)?.label ?? 'Media';
    return <span className={`${dasar} bg-honey-wash text-honey-deep border-honey-line/60`}><ImageIcon size={10} /> {label}</span>;
  }
  if (b.type === 'location') return <span className={`${dasar} bg-pine-wash text-pine border-pine-line/60`}><MapPin size={10} /> Lokasi</span>;
  return <span className={`${dasar} bg-surface-sunken text-ink-soft border-line`}><Type size={10} /> Teks</span>;
}

function ringkas(b: Balasan | null, steps?: Step[] | null): string {
  if (steps && steps.length) return steps[0].reply;
  if (!b) return '';
  if (b.type === 'location') return [b.location?.name, b.location?.address].filter(Boolean).join(' · ') || `${b.location?.latitude}, ${b.location?.longitude}`;
  if (b.type === 'media') return b.text || b.fileName || b.mediaUrl || '';
  return b.text ?? '';
}

/** Pratinjau balasan seperti yang akan diterima pelanggan. */
function PratinjauBalasan({ b }: { b: Balasan }) {
  if (b.type === 'location') {
    const l = b.location;
    return (
      <div className="flex items-start gap-2 text-sm">
        <MapPin className="w-4 h-4 text-clay shrink-0 mt-0.5" />
        <div className="min-w-0">
          <p className="font-semibold text-ink">{l?.name || 'Lokasi'}</p>
          {l?.address && <p className="text-xs text-ink-muted">{l.address}</p>}
          <p className="text-[11px] font-mono text-ink-faint">{l?.latitude}, {l?.longitude}</p>
        </div>
      </div>
    );
  }
  if (b.type === 'media') {
    const Ikon = b.mediaType === 'document' ? FileText : ImageIcon;
    return (
      <div className="space-y-1.5 text-sm">
        <div className="flex items-center gap-2 rounded-sm bg-surface-sunken border border-line px-2 py-1.5 min-w-0">
          <Ikon className="w-4 h-4 text-ink-muted shrink-0" />
          <span className="text-xs text-ink-soft truncate" title={b.mediaUrl ?? ''}>{b.fileName || b.mediaUrl}</span>
        </div>
        {b.text && <p className="whitespace-pre-wrap break-words">{b.text}</p>}
      </div>
    );
  }
  return <p className="text-sm whitespace-pre-wrap break-words">{b.text}</p>;
}

/**
 * Halaman Chatbot.
 *
 * Empat bagian yang dipisah karena dipakai pada saat berbeda: aturan (saat
 * menyiapkan), simulasi (sebelum mengaktifkan), percakapan (saat memantau), dan
 * opt-out.
 */
export const ChatbotPage: React.FC<Props> = ({ showToast }) => {
  /**
   * `showToast` disimpan di ref, bukan dipakai langsung di dalam `useCallback`.
   *
   * Kalau `showToast` masuk daftar dependensi, setiap kali induk mengirim fungsi
   * baru, callback pemuat data ikut berubah identitas, effect-nya jalan lagi, dan
   * bila permintaan itu gagal ia memanggil `showToast` lagi — yang memicu render
   * induk dan mengulang siklus sampai kena 429.
   */
  const toastRef = useRef(showToast);
  useEffect(() => { toastRef.current = showToast; }, [showToast]);

  const [tab, setTab] = useState<'aturan' | 'uji' | 'percakapan' | 'optout'>('aturan');
  const [flows, setFlows] = useState<Flow[]>([]);
  const [sessions, setSessions] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [cariAturan, setCariAturan] = useState('');

  // Formulir: satu state untuk tambah dan ubah. `editId` null = menambah.
  const [formOpen, setFormOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState<FormAturan>({ ...formKosong });
  const [sudahSimpan, setSudahSimpan] = useState(false);
  const [hapusTarget, setHapusTarget] = useState<Flow | null>(null);

  const [ujiSession, setUjiSession] = useState('');
  const [ujiTeks, setUjiTeks] = useState('');
  const [ujiJalan, setUjiJalan] = useState(false);
  const [simulasi, setSimulasi] = useState<BarisSimulasi[]>([]);
  const [posisiUji, setPosisiUji] = useState<{ currentFlowId: string | null; currentStep: string | null }>({ currentFlowId: null, currentStep: null });

  const [botSessions, setBotSessions] = useState<SesiBot[]>([]);
  const [sekarang, setSekarang] = useState(() => Date.now());
  const [optouts, setOptouts] = useState<Optout[]>([]);
  const [lepasTarget, setLepasTarget] = useState<Optout | null>(null);

  const [percakapan, setPercakapan] = useState<Percakapan[]>([]);
  const [cariPercakapan, setCariPercakapan] = useState('');
  const [aktifChat, setAktifChat] = useState<Percakapan | null>(null);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [memuatChat, setMemuatChat] = useState(false);

  const muat = useCallback(async () => {
    setLoading(true);
    try {
      const [f, s, b, o] = await Promise.all([
        apiGetChatbotFlows(), apiGetSessions(), apiGetChatbotSessions(200), apiGetChatbotOptouts(),
      ]);
      setFlows(f?.flows || []);
      setSessions(s || []);
      setBotSessions(b?.sessions || []);
      setOptouts(o?.optouts || []);
      setSekarang(Date.now());
      // `ujiSession` sengaja TIDAK jadi dependensi: nilainya hanya dipakai untuk
      // mengisi pilihan awal.
      setUjiSession((prev) => prev || s?.[0]?.id || '');
    } catch (err: any) {
      toastRef.current(err?.message || 'Gagal memuat aturan', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void muat(); }, [muat]);

  const muatPercakapan = useCallback(async () => {
    try {
      const [s, o, c] = await Promise.all([
        apiGetChatbotSessions(200),
        apiGetChatbotOptouts(),
        apiGetInboundConversations(100),
      ]);
      setBotSessions(s?.sessions || []);
      setOptouts(o?.optouts || []);
      setPercakapan(c?.conversations || []);
      setSekarang(Date.now());
    } catch (err: any) {
      toastRef.current(err?.message || 'Gagal memuat percakapan', 'error');
    }
  }, []);

  useEffect(() => {
    if (tab === 'percakapan' || tab === 'optout') void muatPercakapan();
  }, [tab, muatPercakapan]);

  const bukaChat = useCallback(async (conv: Percakapan) => {
    setAktifChat(conv);
    setMemuatChat(true);
    setBubbles([]);
    try {
      const res = await apiGetInboundConversation(conv.sessionId, conv.fromPhone, 200);
      setBubbles(res?.messages || []);
    } catch (err: any) {
      toastRef.current(err?.message || 'Gagal memuat riwayat', 'error');
    } finally {
      setMemuatChat(false);
    }
  }, []);

  // Urutan tampil = urutan pemeriksaan backend: aturan khusus nomor dulu, lalu
  // prioritas kecil. Operator bisa membaca tabel dari atas ke bawah.
  const flowsUrut = useMemo(
    () => [...flows].sort((a, b) =>
      Number(a.sessionId === null) - Number(b.sessionId === null) || a.priority - b.priority),
    [flows],
  );
  const kataCari = cariAturan.trim().toLowerCase();
  const flowsTampil = flowsUrut.filter((f) =>
    !kataCari ||
    f.name.toLowerCase().includes(kataCari) ||
    f.matchValue.toLowerCase().includes(kataCari) ||
    (f.templateTitle ?? '').toLowerCase().includes(kataCari));

  const flowEdit = editId ? flows.find((f) => f.id === editId) ?? null : null;
  const adaLangkah = Boolean(flowEdit?.steps && flowEdit.steps.length > 0);
  const galat = validasiForm(form, adaLangkah);
  const tampilGalat = (k: keyof FormAturan) => (sudahSimpan ? galat[k] : undefined);

  const bukaFormTambah = () => {
    setEditId(null);
    setForm({ ...formKosong });
    setSudahSimpan(false);
    setFormOpen(true);
  };

  const bukaFormUbah = (flow: Flow) => {
    setEditId(flow.id);
    setForm(formDariFlow(flow));
    setSudahSimpan(false);
    setFormOpen(true);
  };

  const tutupForm = () => { setFormOpen(false); setEditId(null); };

  const simpan = async () => {
    setSudahSimpan(true);
    if (Object.keys(galat).length > 0) return;

    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      matchType: form.matchType,
      matchValue: form.matchValue.trim(),
      priority: Number(form.priority),
      cooldownSeconds: Number(form.cooldownSeconds),
      sessionId: form.sessionId || null,
    };
    // Balasan hanya dikirim bila memang ditulis di sini. Aturan bertemplate
    // dan aturan beralur tidak menyentuh isi balasannya.
    if (!adaLangkah && !form.pakaiTemplate) {
      const b = balasanDariForm(form);
      if (b.type === 'text') {
        payload.replyText = b.text;
        payload.replyMessage = null;
      } else {
        payload.replyText = null;
        payload.replyMessage = b;
      }
      payload.replyMediaUrl = null;
      if (flowEdit?.templateId) payload.templateId = null;
    }

    setBusy('simpan');
    try {
      if (editId) {
        await apiUpdateChatbotFlow(editId, payload);
        showToast('Aturan diperbarui', 'success');
      } else {
        await apiCreateChatbotFlow(payload);
        showToast('Aturan ditambahkan', 'success');
      }
      tutupForm();
      await muat();
    } catch (err: any) {
      showToast(err?.message || 'Gagal menyimpan aturan', 'error');
    } finally {
      setBusy(null);
    }
  };

  const ubahAktif = async (flow: Flow) => {
    setBusy(flow.id);
    // Optimis: saklar langsung berpindah, dikembalikan bila gagal.
    setFlows((l) => l.map((f) => (f.id === flow.id ? { ...f, enabled: !flow.enabled } : f)));
    try {
      await apiUpdateChatbotFlow(flow.id, { enabled: !flow.enabled });
      showToast(flow.enabled ? `"${flow.name}" dinonaktifkan` : `"${flow.name}" diaktifkan`, 'success');
    } catch (err: any) {
      setFlows((l) => l.map((f) => (f.id === flow.id ? { ...f, enabled: flow.enabled } : f)));
      showToast(err?.message || 'Gagal mengubah status', 'error');
    } finally {
      setBusy(null);
    }
  };

  const konfirmasiHapus = async () => {
    if (!hapusTarget) return;
    setBusy(hapusTarget.id);
    try {
      await apiDeleteChatbotFlow(hapusTarget.id);
      setHapusTarget(null);
      if (formOpen) tutupForm();
      await muat();
      showToast('Aturan dihapus', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Gagal menghapus', 'error');
    } finally {
      setBusy(null);
    }
  };

  /**
   * Simulasi percakapan: posisi alur dari balasan sebelumnya dibawa ke pesan
   * berikutnya, jadi menu bertingkat bisa diuji sampai selesai tanpa WhatsApp.
   */
  const kirimUji = async () => {
    const teks = ujiTeks.trim();
    if (!ujiSession) return showToast('Pilih nomor dulu', 'error');
    if (!teks) return;
    setUjiJalan(true);
    setSimulasi((s) => [...s, { dari: 'kontak', teks }]);
    setUjiTeks('');
    try {
      const res = await apiTestChatbot({ sessionId: ujiSession, text: teks, ...posisiUji });
      if (res.optOut) {
        setSimulasi((s) => [...s, { dari: 'info', teks: 'Dikenali sebagai permintaan berhenti: kontak dicatat opt-out dan tidak dibalas.' }]);
        setPosisiUji({ currentFlowId: null, currentStep: null });
      } else if (res.matched) {
        setSimulasi((s) => [...s, { dari: 'bot', balasan: res.replyMessage ?? { type: 'text', text: res.reply }, aturan: res.flowName }]);
        setPosisiUji(res.selesai ? { currentFlowId: null, currentStep: null } : { currentFlowId: res.flowId, currentStep: res.nextStep });
      } else {
        setSimulasi((s) => [...s, { dari: 'info', teks: `Tidak dibalas: tidak ada aturan yang cocok (${res.totalAturanDiperiksa} aturan aktif diperiksa).` }]);
      }
    } catch (err: any) {
      showToast(err?.message || 'Uji gagal', 'error');
    } finally {
      setUjiJalan(false);
    }
  };

  const ulangSimulasi = () => {
    setSimulasi([]);
    setPosisiUji({ currentFlowId: null, currentStep: null });
  };

  const aktifkanBot = async (sessionId: string, phone: string) => {
    setBusy(`resume:${sessionId}:${phone}`);
    try {
      await apiResumeChatbotContact(sessionId, phone);
      await muatPercakapan();
      showToast('Bot aktif lagi untuk kontak ini', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Gagal mengaktifkan bot', 'error');
    } finally {
      setBusy(null);
    }
  };

  const konfirmasiLepasOptout = async () => {
    if (!lepasTarget) return;
    setBusy(lepasTarget.contactPhone);
    try {
      await apiDeleteChatbotOptout(lepasTarget.sessionId, lepasTarget.contactPhone);
      setLepasTarget(null);
      await muatPercakapan();
      showToast('Opt-out dicabut', 'success');
    } catch (err: any) {
      showToast(err?.message || 'Gagal mencabut opt-out', 'error');
    } finally {
      setBusy(null);
    }
  };

  const percakapanTersaring = percakapan.filter((c) => {
    if (!cariPercakapan.trim()) return true;
    const q = cariPercakapan.toLowerCase();
    return (c.fromPhone || '').includes(q) || (c.pushName || '').toLowerCase().includes(q);
  });

  const namaSesi = (id: string) => sessions.find((s) => s.id === id)?.name || id;

  // Status bot per kontak, dari tabel state chatbot. `sekarang` diperbarui
  // tiap kali data dimuat, bukan dibaca di render.
  const stateKontak = useMemo(() => {
    const m = new Map<string, SesiBot>();
    for (const s of botSessions) m.set(`${s.sessionId}:${s.contactPhone}`, s);
    return m;
  }, [botSessions]);
  const dijeda = botSessions.filter((s) => s.botPausedUntil && s.botPausedUntil > sekarang);
  const diAlur = botSessions.filter((s) => s.currentFlowId && !(s.botPausedUntil && s.botPausedUntil > sekarang));
  const aturanAktif = flows.filter((f) => f.enabled).length;

  const statusBot = (sessionId: string, phone: string) => {
    const s = stateKontak.get(`${sessionId}:${phone}`);
    if (optouts.some((o) => o.sessionId === sessionId && o.contactPhone === phone)) return { jenis: 'optout' as const, s };
    if (s?.botPausedUntil && s.botPausedUntil > sekarang) return { jenis: 'jeda' as const, s };
    if (s?.currentFlowId) return { jenis: 'alur' as const, s };
    return { jenis: 'aktif' as const, s };
  };

  const th = 'px-2.5 py-2.5 font-semibold';
  const td = 'px-2.5 py-2.5 align-middle';
  const input = 'w-full px-3 h-9 rounded-md border bg-surface text-sm focus:outline-none';
  const kelasInput = (k: keyof FormAturan) => `${input} ${tampilGalat(k) ? 'border-clay focus:border-clay' : 'border-line focus:border-pine'}`;
  const galatEl = (k: keyof FormAturan) =>
    tampilGalat(k) ? <p className="text-[11px] text-clay mt-1">{tampilGalat(k)}</p> : null;

  const TABS: Array<{ id: typeof tab; label: string; jumlah?: number }> = [
    { id: 'aturan', label: 'Aturan', jumlah: flows.length },
    { id: 'uji', label: 'Simulasi' },
    { id: 'percakapan', label: 'Percakapan' },
    { id: 'optout', label: 'Opt-out', jumlah: optouts.length },
  ];

  return (
    <div className="space-y-6 wa-page">
      {/* Kepala halaman: pola yang sama dengan Sessions, Users, Webhook. */}
      <div className="bg-surface border border-line rounded-md">
        <div className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-md bg-pine-wash text-pine border border-pine-line/60 flex items-center justify-center shrink-0">
              <Bot className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-base font-bold text-ink">Chatbot</h2>
              <p className="text-xs text-ink-muted">
                Balas otomatis pesan masuk berdasarkan aturan. Hanya chat pribadi; grup tidak pernah dibalas.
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
              <span>Tambah aturan</span>
            </button>
          </div>
        </div>
        <dl className="grid grid-cols-2 sm:grid-cols-4 border-t border-line text-center sm:text-left [&>div]:border-line [&>div:nth-child(odd)]:border-r sm:[&>div]:border-r sm:[&>div:last-child]:border-r-0 [&>div:nth-child(-n+2)]:border-b sm:[&>div:nth-child(-n+2)]:border-b-0">
          <div className="px-3 sm:px-5 py-2.5">
            <dt className="text-[11px] text-ink-muted">Aturan aktif</dt>
            <dd className="text-sm font-bold text-ink tabular-nums">{aturanAktif}<span className="text-xs font-normal text-ink-muted"> / {flows.length}</span></dd>
          </div>
          <div className="px-3 sm:px-5 py-2.5">
            <dt className="text-[11px] text-ink-muted">Sedang di alur</dt>
            <dd className="text-sm font-bold text-ink tabular-nums">{diAlur.length}</dd>
          </div>
          <div className="px-3 sm:px-5 py-2.5">
            <dt className="text-[11px] text-ink-muted">Dijeda operator</dt>
            <dd className={`text-sm font-bold tabular-nums ${dijeda.length ? 'text-honey-deep' : 'text-ink'}`}>{dijeda.length}</dd>
          </div>
          <div className="px-3 sm:px-5 py-2.5">
            <dt className="text-[11px] text-ink-muted">Opt-out</dt>
            <dd className="text-sm font-bold text-ink tabular-nums">{optouts.length}</dd>
          </div>
        </dl>
      </div>

      <div className="flex gap-1.5 overflow-x-auto overscroll-x-contain -mx-1 px-1 pb-0.5" role="tablist" aria-label="Bagian chatbot">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border text-xs font-semibold transition ${
              tab === t.id ? 'bg-ink text-surface border-ink' : 'bg-surface text-ink-soft border-line hover:border-line-strong'
            }`}
          >
            {t.label}
            {t.jumlah !== undefined && (
              <span className={`min-w-5 px-1 rounded-sm text-[10px] font-mono tabular-nums text-center ${tab === t.id ? 'bg-surface/20' : 'bg-surface-alt text-ink-muted'}`}>
                {t.jumlah}
              </span>
            )}
          </button>
        ))}
      </div>

      {tab === 'aturan' && (
        <div className="bg-surface border border-line rounded-md overflow-hidden">
          <div className="p-3 sm:p-4 border-b border-line flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <label className="relative block sm:w-80">
              <span className="sr-only">Cari aturan</span>
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
              <input
                type="search"
                value={cariAturan}
                onChange={(e) => setCariAturan(e.target.value)}
                placeholder="Cari nama, pemicu, atau template…"
                className="w-full bg-surface-sunken border border-line rounded-md pl-8 pr-3 py-2 text-xs text-ink focus:outline-none focus:border-pine"
              />
            </label>
            <p className="text-[11px] text-ink-muted">
              Diperiksa dari atas: aturan khusus nomor dulu, lalu prioritas terkecil. Yang pertama cocok yang membalas.
            </p>
          </div>

          {loading && flows.length === 0 ? (
            <div className="p-4 space-y-2" aria-busy="true" aria-label="Memuat aturan">
              {[0, 1, 2].map((i) => <div key={i} className="h-11 rounded-md bg-surface-alt/60 animate-pulse" />)}
            </div>
          ) : flows.length === 0 ? (
            <div className="p-10 text-center">
              <Bot className="mx-auto text-ink-faint mb-3" size={32} />
              <p className="text-sm font-semibold text-ink-soft">Belum ada aturan</p>
              <p className="text-xs text-ink-faint mt-1">Tambahkan aturan, atau buat dari template di Blast Dashboard.</p>
              <button
                type="button"
                onClick={bukaFormTambah}
                className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 bg-pine hover:bg-pine-soft text-white text-xs font-semibold rounded-md transition"
              >
                <Plus size={14} /> Tambah aturan
              </button>
            </div>
          ) : flowsTampil.length === 0 ? (
            <div className="p-10 text-center text-sm text-ink-soft">Tidak ada aturan yang cocok dengan pencarian.</div>
          ) : (
            <div className="relative overflow-x-auto overscroll-x-contain">
              <table className="w-full text-left text-xs min-w-[860px]">
                <thead className="bg-surface-sunken text-ink-muted text-[11px] whitespace-nowrap border-b border-line">
                  <tr>
                    <th className={`${th} sticky left-0 z-10 bg-surface-sunken`}>Aturan</th>
                    <th className={th}>Pemicu</th>
                    <th className={th}>Balasan</th>
                    <th className={`${th} text-right`} title="Kecil = diperiksa lebih dulu">Prioritas</th>
                    <th className={`${th} text-right`} title="Jeda sebelum aturan yang sama boleh membalas kontak yang sama lagi">Jeda</th>
                    <th className={th}>Status</th>
                    <th className={`${th} text-right`}><span className="sr-only">Aksi</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {flowsTampil.map((flow) => {
                    const b = balasanAturan(flow);
                    const tipe = TIPE_COCOK.find((t) => t.value === flow.matchType);
                    return (
                      <tr key={flow.id} onClick={() => bukaFormUbah(flow)} className={`group cursor-pointer transition-colors hover:bg-surface-alt ${flow.enabled ? '' : 'text-ink-muted'}`}>
                        <td className={`${td} sticky left-0 z-[1] bg-surface group-hover:bg-surface-alt transition-colors shadow-[4px_0_6px_-4px_rgba(0,0,0,0.18)] md:shadow-none`}>
                          <span className={`block max-w-[140px] sm:max-w-[200px] truncate font-semibold ${flow.enabled ? 'text-ink' : 'text-ink-muted'}`} title={flow.name}>{flow.name}</span>
                          <span className="block max-w-[140px] sm:max-w-[200px] truncate text-[11px] text-ink-muted">
                            {flow.sessionId ? namaSesi(flow.sessionId) : 'Semua nomor'}
                          </span>
                        </td>
                        <td className={`${td} whitespace-nowrap`}>
                          <span className="text-[10px] text-ink-muted">{tipe?.label}</span>
                          <code className="block max-w-[160px] truncate font-mono text-[11px] text-ink-soft" title={flow.matchValue}>{flow.matchValue}</code>
                        </td>
                        <td className={td}>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <JenisBalasan b={b} langkah={flow.steps?.length} />
                            {flow.templateId && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[10px] font-semibold bg-sea-wash text-sea-deep border-sea-line/60 max-w-[140px]" title={`Template dashboard: ${flow.templateTitle ?? flow.templateId}`}>
                                <Link2 size={10} className="shrink-0" /> <span className="truncate">{flow.templateTitle || 'Template'}</span>
                              </span>
                            )}
                          </div>
                          <span className="block max-w-[260px] truncate text-[11px] text-ink-muted mt-0.5">{ringkas(b, flow.steps)}</span>
                        </td>
                        <td className={`${td} text-right font-mono tabular-nums`}>{flow.priority}</td>
                        <td className={`${td} text-right font-mono tabular-nums whitespace-nowrap`}>{flow.cooldownSeconds ? `${flow.cooldownSeconds} dtk` : '—'}</td>
                        <td className={td} onClick={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={flow.enabled}
                            aria-label={`${flow.enabled ? 'Nonaktifkan' : 'Aktifkan'} ${flow.name}`}
                            onClick={() => void ubahAktif(flow)}
                            disabled={busy === flow.id}
                            className="inline-flex items-center gap-2 disabled:opacity-50"
                          >
                            <span className={`relative w-8 h-[18px] rounded-full transition-colors ${flow.enabled ? 'bg-pine' : 'bg-line-strong'}`}>
                              <span className={`absolute top-[2px] w-[14px] h-[14px] rounded-full bg-white transition-all ${flow.enabled ? 'left-[16px]' : 'left-[2px]'}`} />
                            </span>
                            <span className={`text-[11px] font-medium ${flow.enabled ? 'text-pine' : 'text-ink-muted'}`}>{flow.enabled ? 'Aktif' : 'Nonaktif'}</span>
                          </button>
                        </td>
                        <td className={`${td} text-right whitespace-nowrap`} onClick={(e) => e.stopPropagation()}>
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => bukaFormUbah(flow)}
                              aria-label={`Ubah ${flow.name}`}
                              title="Ubah aturan"
                              className="p-1.5 rounded-md border border-line text-ink-soft hover:text-ink hover:border-line-strong transition"
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setHapusTarget(flow)}
                              disabled={busy === flow.id}
                              aria-label={`Hapus ${flow.name}`}
                              title="Hapus aturan"
                              className="p-1.5 rounded-md border border-line text-clay hover:bg-clay-wash hover:border-clay-line transition disabled:opacity-50"
                            >
                              <Trash2 size={13} />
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
          {flows.length > 0 && (
            <div className="px-3 sm:px-4 py-2.5 border-t border-line text-[11px] text-ink-muted">
              {flowsTampil.length} dari {flows.length} aturan
            </div>
          )}
        </div>
      )}

      {tab === 'uji' && (
        <div className="bg-surface border border-line rounded-md overflow-hidden flex flex-col">
          <div className="p-3 sm:p-4 border-b border-line flex flex-col sm:flex-row sm:items-end gap-3 justify-between">
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-ink">Simulasi percakapan</h3>
              <p className="text-[11px] text-ink-muted">
                Ketik seperti pelanggan. Tidak ada pesan yang dikirim; posisi menu bertingkat dibawa ke pesan berikutnya.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label className="sr-only" htmlFor="uji-sesi">Nomor</label>
              <select
                id="uji-sesi"
                value={ujiSession}
                onChange={(e) => { setUjiSession(e.target.value); ulangSimulasi(); }}
                className="flex-1 sm:w-56 px-3 h-9 rounded-md border border-line bg-surface text-xs"
              >
                {sessions.length === 0 && <option value="">Belum ada nomor</option>}
                {sessions.map((s) => <option key={s.id} value={s.id}>{labelSesi(s)}</option>)}
              </select>
              <button
                type="button"
                onClick={ulangSimulasi}
                disabled={simulasi.length === 0}
                className="inline-flex items-center gap-1.5 px-3 h-9 rounded-md border border-line text-xs font-semibold text-ink-soft hover:text-ink disabled:opacity-40"
              >
                <RotateCcw size={13} /> Ulang
              </button>
            </div>
          </div>
          <div className="min-h-[260px] max-h-[55vh] overflow-y-auto p-4 space-y-2.5 bg-surface-sunken wa-chat-scroll" aria-live="polite">
            {simulasi.length === 0 ? (
              <p className="text-xs text-ink-muted text-center pt-16">Contoh: ketik <code>menu</code>, lalu jawab pilihannya.</p>
            ) : simulasi.map((m, i) => (
              m.dari === 'info' ? (
                <p key={i} className="text-center text-[11px] text-ink-muted px-6">{m.teks}</p>
              ) : m.dari === 'kontak' ? (
                <div key={i} className="flex justify-start">
                  <div className="max-w-[80%] rounded-lg px-3 py-2 wa-bubble-in text-sm whitespace-pre-wrap break-words">{m.teks}</div>
                </div>
              ) : (
                <div key={i} className="flex flex-col items-end gap-0.5">
                  <div className="max-w-[80%] rounded-lg px-3 py-2 wa-bubble-out">{m.balasan && <PratinjauBalasan b={m.balasan} />}</div>
                  {m.aturan && <span className="text-[10px] text-ink-faint">aturan: {m.aturan}</span>}
                </div>
              )
            ))}
          </div>
          <form
            onSubmit={(e) => { e.preventDefault(); void kirimUji(); }}
            className="p-3 border-t border-line flex items-center gap-2"
          >
            <label htmlFor="uji-teks" className="sr-only">Pesan contoh</label>
            <input
              id="uji-teks"
              value={ujiTeks}
              onChange={(e) => setUjiTeks(e.target.value)}
              placeholder="Tulis pesan contoh…"
              className="flex-1 px-3 h-9 rounded-md border border-line bg-surface text-sm focus:outline-none focus:border-pine"
            />
            <button
              type="submit"
              disabled={ujiJalan || !ujiTeks.trim()}
              className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-md bg-pine text-white text-xs font-semibold disabled:opacity-50"
            >
              {ujiJalan ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Kirim
            </button>
          </form>
        </div>
      )}

      {tab === 'percakapan' && (
        <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
          {/*
            Di mobile hanya satu panel yang tampil: daftar ATAU jendela chat.
            Menumpuk keduanya membuat halaman setinggi 120vh.
          */}
          <div className={`rounded-md border border-line bg-surface overflow-hidden ${aktifChat ? 'hidden lg:block' : ''}`}>
            <div className="p-2 border-b border-line">
              <div className="relative">
                <Search className="w-4 h-4 absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-soft" />
                <input
                  value={cariPercakapan}
                  onChange={(e) => setCariPercakapan(e.target.value)}
                  placeholder="Cari nomor atau nama"
                  className="w-full pl-8 pr-2 h-9 rounded-md border border-line bg-surface text-sm focus:outline-none focus:border-pine"
                />
              </div>
            </div>
            <div className="max-h-[60vh] overflow-y-auto wa-chat-scroll">
              {percakapan.length === 0 ? (
                <div className="p-6 text-center text-sm text-ink-soft">Belum ada pesan masuk.</div>
              ) : percakapanTersaring.length === 0 ? (
                <div className="p-6 text-center text-sm text-ink-soft">Tidak ada yang cocok dengan pencarian.</div>
              ) : (
                percakapanTersaring.map((c) => {
                  const aktif = aktifChat?.sessionId === c.sessionId && aktifChat?.fromPhone === c.fromPhone;
                  const st = statusBot(c.sessionId, c.fromPhone);
                  return (
                    <button
                      key={`${c.sessionId}:${c.fromPhone}`}
                      type="button"
                      onClick={() => void bukaChat(c)}
                      className={`w-full text-left px-3 py-2.5 border-b border-line last:border-0 transition ${aktif ? 'bg-surface-sunken' : 'hover:bg-surface-sunken'}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-sm truncate">{c.pushName || c.fromPhone}</span>
                        <span className="text-[11px] text-ink-soft shrink-0">{jam(c.lastAt)}</span>
                      </div>
                      <p className="text-xs text-ink-soft truncate mt-0.5">{c.lastText || '[media]'}</p>
                      <p className="text-[11px] text-ink-faint mt-0.5 truncate flex items-center gap-1.5">
                        {st.jenis === 'jeda' && <span className="px-1 rounded-sm bg-honey-wash text-honey-deep">bot dijeda</span>}
                        {st.jenis === 'alur' && <span className="px-1 rounded-sm bg-sea-wash text-sea-deep">di alur</span>}
                        {st.jenis === 'optout' && <span className="px-1 rounded-sm bg-clay-wash text-clay">opt-out</span>}
                        <span className="truncate">{namaSesi(c.sessionId)} · {c.total} pesan</span>
                      </p>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Jendela chat */}
          <div className={`rounded-md border border-line bg-surface min-h-[380px] flex-col overflow-hidden ${aktifChat ? 'flex' : 'hidden lg:flex'}`}>
            {!aktifChat ? (
              <div className="flex-1 flex flex-col items-center justify-center text-sm text-ink-soft p-8 text-center gap-2">
                <MessageSquare className="w-8 h-8 opacity-40" />
                Pilih percakapan untuk membaca riwayat dan status bot kontak itu.
              </div>
            ) : (() => {
              const st = statusBot(aktifChat.sessionId, aktifChat.fromPhone);
              const kunci = `resume:${aktifChat.sessionId}:${aktifChat.fromPhone}`;
              return (
                <>
                  <div className="px-4 py-3 border-b border-line flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => { setAktifChat(null); setBubbles([]); }}
                      className="lg:hidden text-ink-muted hover:text-ink p-1"
                      aria-label="Kembali ke daftar"
                    >
                      <ArrowLeft className="w-4 h-4" />
                    </button>
                    <div className="min-w-0">
                      <p className="font-medium text-sm truncate">{aktifChat.pushName || aktifChat.fromPhone}</p>
                      <p className="text-[11px] text-ink-soft truncate">{aktifChat.fromPhone} · {namaSesi(aktifChat.sessionId)}</p>
                    </div>
                  </div>

                  {/* Status bot untuk kontak ini: menjawab "kenapa bot diam?" */}
                  <div className={`px-4 py-2 border-b text-xs flex flex-wrap items-center justify-between gap-2 ${
                    st.jenis === 'jeda' ? 'bg-honey-wash/60 border-honey-line/50 text-honey-deep'
                      : st.jenis === 'optout' ? 'bg-clay-wash/60 border-clay-line/50 text-clay'
                        : 'bg-surface border-line text-ink-soft'
                  }`}>
                    <span className="flex items-center gap-1.5">
                      {st.jenis === 'jeda' && <><PauseCircle size={14} /> Bot dijeda sampai {new Date(st.s!.botPausedUntil!).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} karena operator membalas manual.</>}
                      {st.jenis === 'optout' && <><ShieldOff size={14} /> Kontak ini opt-out; bot tidak membalas.</>}
                      {st.jenis === 'alur' && <><Layers size={14} /> Di alur <strong>{st.s?.flowName ?? st.s?.currentFlowId}</strong>, langkah <code>{st.s?.currentStep}</code>.</>}
                      {st.jenis === 'aktif' && <><PlayCircle size={14} className="text-pine" /> Bot aktif untuk kontak ini.</>}
                    </span>
                    {st.jenis === 'jeda' && (
                      <button
                        type="button"
                        onClick={() => void aktifkanBot(aktifChat.sessionId, aktifChat.fromPhone)}
                        disabled={busy === kunci}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-surface border border-honey-line text-[11px] font-semibold text-honey-deep hover:bg-honey-wash disabled:opacity-50"
                      >
                        {busy === kunci ? <Loader2 size={12} className="animate-spin" /> : <PlayCircle size={12} />} Aktifkan bot lagi
                      </button>
                    )}
                  </div>

                  <div className="flex-1 overflow-y-auto p-4 space-y-3 max-h-[60vh] bg-surface-sunken wa-chat-scroll">
                    {memuatChat ? (
                      <div className="flex items-center gap-2 text-sm text-ink-soft">
                        <Loader2 className="w-4 h-4 animate-spin" /> Memuat riwayat…
                      </div>
                    ) : bubbles.length === 0 ? (
                      <p className="text-sm text-ink-soft">Belum ada pesan pada percakapan ini.</p>
                    ) : (
                      bubbles.map((m, i) => {
                        const hari = labelHari(m.at);
                        const hariSebelum = i > 0 ? labelHari(bubbles[i - 1].at) : null;
                        const tampilkanHari = hari && hari !== hariSebelum;
                        return (
                          <React.Fragment key={m.id}>
                            {tampilkanHari && (
                              <div className="flex justify-center py-1">
                                <span className="text-[11px] text-ink-faint bg-surface border border-line px-2 py-0.5 rounded-full">{hari}</span>
                              </div>
                            )}
                            <div className="flex justify-start">
                              <div className="max-w-[80%] rounded-lg px-3 py-2 wa-bubble-in">
                                {m.text && <p className="text-sm whitespace-pre-wrap break-words">{m.text}</p>}
                                {m.caption && <p className="text-sm whitespace-pre-wrap break-words">{m.caption}</p>}
                                {!m.text && !m.caption && (
                                  <p className="text-sm italic text-ink-soft">[{m.type}{m.mime ? ` · ${m.mime}` : ''}]</p>
                                )}
                                <p className="text-[10px] text-ink-faint mt-1 text-right">{jam(m.at)}</p>
                              </div>
                            </div>
                          </React.Fragment>
                        );
                      })
                    )}
                  </div>

                  <div className="px-4 py-2 border-t border-line text-[11px] text-ink-muted">
                    Riwayat pesan masuk. Balasan manual (Playground, Inbox dashboard, atau API tanpa batch) menjeda bot 24 jam untuk kontak ini.
                  </div>
                </>
              );
            })()}
          </div>
        </div>
      )}

      {tab === 'optout' && (
        <div className="bg-surface border border-line rounded-md overflow-hidden">
          <div className="p-3 sm:p-4 border-b border-line">
            <p className="text-xs text-ink-muted">
              Kontak yang menulis STOP/BERHENTI (atau ditandai lewat API). Bot tidak membalas mereka, dan
              nomornya sebaiknya dikeluarkan dari kampanye blast.
            </p>
          </div>
          {optouts.length === 0 ? (
            <div className="p-10 text-center text-sm text-ink-soft">Belum ada kontak yang berhenti.</div>
          ) : (
            <div className="relative overflow-x-auto overscroll-x-contain">
              <table className="w-full text-left text-xs min-w-[560px]">
                <thead className="bg-surface-sunken text-ink-muted text-[11px] whitespace-nowrap border-b border-line">
                  <tr>
                    <th className={`${th} sticky left-0 z-10 bg-surface-sunken`}>Nomor</th>
                    <th className={th}>Nomor gateway</th>
                    <th className={th}>Alasan</th>
                    <th className={th}>Sejak</th>
                    <th className={`${th} text-right`}><span className="sr-only">Aksi</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line/70">
                  {optouts.map((o) => (
                    <tr key={`${o.sessionId}:${o.contactPhone}`} className="hover:bg-surface-alt transition-colors group">
                      <td className={`${td} sticky left-0 z-[1] bg-surface group-hover:bg-surface-alt font-mono tabular-nums whitespace-nowrap`}>{o.contactPhone}</td>
                      <td className={`${td} whitespace-nowrap`}>{namaSesi(o.sessionId)}</td>
                      <td className={td}>{o.reason || <span className="text-ink-faint">—</span>}</td>
                      <td className={`${td} whitespace-nowrap text-ink-muted`}>{fmtTanggalJam(o.createdAt)}</td>
                      <td className={`${td} text-right`}>
                        <button
                          type="button"
                          onClick={() => setLepasTarget(o)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line text-[11px] font-semibold text-ink-soft hover:text-ink hover:border-line-strong transition"
                        >
                          <X size={12} /> Cabut
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Formulir tambah/ubah — satu modal untuk keduanya. Disembunyikan selama
          konfirmasi hapus terbuka supaya Escape tidak menutup keduanya. */}
      <Modal
        open={formOpen && !hapusTarget}
        onClose={tutupForm}
        title={editId ? 'Ubah aturan' : 'Tambah aturan'}
        description={editId ? 'Perubahan berlaku untuk pesan berikutnya.' : 'Aturan baru langsung aktif.'}
        icon={<div className="p-2.5 rounded-md bg-pine-wash border border-pine-line/60 text-pine"><Bot className="w-5 h-5" /></div>}
        size="xl"
        busy={busy === 'simpan'}
        footer={
          <div className="flex items-center gap-2 w-full">
            {flowEdit && (
              <button
                type="button"
                onClick={() => setHapusTarget(flowEdit)}
                className="mr-auto inline-flex items-center gap-1.5 px-3 py-2 rounded-md border text-xs font-semibold bg-clay-wash/40 text-clay border-clay-line/50 hover:bg-clay-wash transition"
              >
                <Trash2 size={13} /> <span className="hidden sm:inline">Hapus</span>
              </button>
            )}
            {sudahSimpan && Object.keys(galat).length > 0 && (
              <span className="text-[11px] text-clay mr-auto hidden sm:inline">{Object.keys(galat).length} isian perlu diperbaiki</span>
            )}
            <button
              type="button"
              onClick={tutupForm}
              disabled={busy === 'simpan'}
              className="ml-auto px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold disabled:opacity-50"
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
              {editId ? 'Simpan' : 'Tambah aturan'}
            </button>
          </div>
        }
      >
        <div className="space-y-5">
          <section className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor="f-nama" className="block text-xs font-semibold text-ink-soft mb-1">Nama aturan</label>
              <input id="f-nama" data-autofocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Menu utama" className={kelasInput('name')} />
              {galatEl('name')}
            </div>
            <div>
              <label htmlFor="f-cocok" className="block text-xs font-semibold text-ink-soft mb-1">Cara mencocokkan</label>
              <select id="f-cocok" value={form.matchType} onChange={(e) => setForm({ ...form, matchType: e.target.value as Flow['matchType'] })} className={kelasInput('matchType')}>
                {TIPE_COCOK.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="f-nilai" className="block text-xs font-semibold text-ink-soft mb-1">Pemicu</label>
              <input
                id="f-nilai"
                value={form.matchValue}
                onChange={(e) => setForm({ ...form, matchValue: e.target.value })}
                placeholder={TIPE_COCOK.find((t) => t.value === form.matchType)?.contoh}
                className={`${kelasInput('matchValue')} font-mono`}
              />
              {tampilGalat('matchValue') ? galatEl('matchValue') : (
                <p className="text-[11px] text-ink-muted mt-1">{TIPE_COCOK.find((t) => t.value === form.matchType)?.hint}</p>
              )}
            </div>
            <div className="sm:col-span-2">
              <label htmlFor="f-sesi" className="block text-xs font-semibold text-ink-soft mb-1">Berlaku untuk</label>
              <select id="f-sesi" value={form.sessionId} onChange={(e) => setForm({ ...form, sessionId: e.target.value })} className={kelasInput('sessionId')}>
                <option value="">Semua nomor</option>
                {sessions.map((s) => <option key={s.id} value={s.id}>{labelSesi(s)}</option>)}
              </select>
              <p className="text-[11px] text-ink-muted mt-1">
                {form.sessionId ? 'Hanya untuk nomor ini; diperiksa sebelum aturan untuk semua nomor.' : 'Berlaku di semua nomor milik akun ini.'}
              </p>
            </div>
            <div>
              <label htmlFor="f-prio" className="block text-xs font-semibold text-ink-soft mb-1">Prioritas</label>
              <input id="f-prio" type="number" inputMode="numeric" min={0} max={10000} value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} className={kelasInput('priority')} />
              {tampilGalat('priority') ? galatEl('priority') : <p className="text-[11px] text-ink-muted mt-1">Kecil = diperiksa lebih dulu.</p>}
            </div>
            <div>
              <label htmlFor="f-jeda" className="block text-xs font-semibold text-ink-soft mb-1">Jeda balas ulang (detik)</label>
              <input id="f-jeda" type="number" inputMode="numeric" min={0} max={86400} value={form.cooldownSeconds} onChange={(e) => setForm({ ...form, cooldownSeconds: e.target.value })} className={kelasInput('cooldownSeconds')} />
              {tampilGalat('cooldownSeconds') ? galatEl('cooldownSeconds') : (
                <p className="text-[11px] text-ink-muted mt-1">Aturan ini tidak membalas kontak yang sama lagi selama jeda. Jawaban menu tidak terpengaruh.</p>
              )}
            </div>
          </section>

          <section className="space-y-3">
            <h4 className="text-[11px] font-semibold uppercase tracking-wide text-ink-muted">Balasan</h4>
            {adaLangkah && flowEdit?.steps ? (
              <div className="rounded-md border border-line p-3 space-y-2">
                <p className="text-xs text-ink-soft flex items-center gap-1.5"><Layers size={14} className="text-sea" /> Alur bertingkat, {flowEdit.steps.length} langkah. Langkah diatur lewat API (<code>steps</code>).</p>
                <ol className="space-y-1.5 text-xs">
                  {flowEdit.steps.map((s) => (
                    <li key={s.id} className="rounded-sm bg-surface-sunken border border-line px-2.5 py-1.5">
                      <code className="text-[10px] text-ink-muted">{s.id}</code>
                      <p className="whitespace-pre-wrap text-ink">{s.reply}</p>
                      {s.next && <p className="text-[10px] text-ink-muted mt-0.5">{Object.entries(s.next).map(([k, v]) => `${k} → ${v}`).join(' · ')}</p>}
                    </li>
                  ))}
                </ol>
              </div>
            ) : form.pakaiTemplate && flowEdit ? (
              <div className="rounded-md border border-sea-line/60 bg-sea-wash/40 p-3 space-y-2.5">
                <p className="text-xs text-sea-deep flex items-center gap-1.5">
                  <Link2 size={14} /> Diambil dari template <strong>{flowEdit.templateTitle || flowEdit.templateId}</strong> di Blast Dashboard.
                </p>
                {balasanAturan(flowEdit) && (
                  <div className="rounded-md bg-surface border border-line p-3"><PratinjauBalasan b={balasanAturan(flowEdit)!} /></div>
                )}
                <p className="text-[11px] text-ink-muted">
                  Ubah isinya di halaman Template dashboard; aturan ini ikut diperbarui otomatis.
                </p>
                <button
                  type="button"
                  onClick={() => setForm({ ...form, pakaiTemplate: false })}
                  className="text-xs font-semibold text-sea-deep underline"
                >
                  Lepas dari template dan tulis balasan sendiri
                </button>
              </div>
            ) : (
              <>
                {flowEdit?.templateId && (
                  <p className="text-[11px] text-honey-deep bg-honey-wash/60 border border-honey-line/60 rounded-md px-2.5 py-1.5">
                    Saat disimpan, aturan ini tidak lagi mengikuti template "{flowEdit.templateTitle || flowEdit.templateId}".{' '}
                    <button type="button" onClick={() => setForm(formDariFlow(flowEdit))} className="underline font-semibold">Batalkan</button>
                  </p>
                )}
                <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Jenis balasan">
                  {([['text', 'Teks', Type], ['media', 'Media', ImageIcon], ['location', 'Lokasi', MapPin]] as const).map(([id, label, Ikon]) => (
                    <button
                      key={id}
                      type="button"
                      role="radio"
                      aria-checked={form.jenis === id}
                      onClick={() => setForm({ ...form, jenis: id })}
                      className={`inline-flex items-center justify-center gap-1.5 px-2 py-2 rounded-md border text-xs font-semibold transition ${
                        form.jenis === id ? 'bg-pine-wash border-pine text-pine' : 'bg-surface border-line text-ink-soft hover:border-line-strong'
                      }`}
                    >
                      <Ikon size={13} /> {label}
                    </button>
                  ))}
                </div>

                {form.jenis === 'media' && (
                  <div className="grid gap-3 sm:grid-cols-[1fr_9rem]">
                    <div>
                      <label htmlFor="f-url" className="block text-xs font-semibold text-ink-soft mb-1">URL media</label>
                      <input id="f-url" type="url" value={form.mediaUrl} onChange={(e) => setForm({ ...form, mediaUrl: e.target.value })} placeholder="https://…/brosur.jpg" className={kelasInput('mediaUrl')} />
                      {tampilGalat('mediaUrl') ? galatEl('mediaUrl') : <p className="text-[11px] text-ink-muted mt-1">Diunduh server saat dikirim; harus bisa diakses publik.</p>}
                    </div>
                    <div>
                      <label htmlFor="f-jenis-media" className="block text-xs font-semibold text-ink-soft mb-1">Jenis</label>
                      <select id="f-jenis-media" value={form.mediaType} onChange={(e) => setForm({ ...form, mediaType: e.target.value as JenisMedia })} className={kelasInput('mediaType')}>
                        {JENIS_MEDIA.map((j) => <option key={j.value} value={j.value}>{j.label}</option>)}
                      </select>
                    </div>
                    {form.mediaType === 'document' && (
                      <div className="sm:col-span-2">
                        <label htmlFor="f-file" className="block text-xs font-semibold text-ink-soft mb-1">Nama file <span className="font-normal text-ink-muted">(opsional)</span></label>
                        <input id="f-file" value={form.fileName} onChange={(e) => setForm({ ...form, fileName: e.target.value })} placeholder="katalog.pdf" className={kelasInput('fileName')} />
                      </div>
                    )}
                  </div>
                )}

                {form.jenis === 'location' && (
                  <div className="grid gap-3 grid-cols-2">
                    <div>
                      <label htmlFor="f-lat" className="block text-xs font-semibold text-ink-soft mb-1">Lintang</label>
                      <input id="f-lat" inputMode="decimal" value={form.lat} onChange={(e) => setForm({ ...form, lat: e.target.value })} placeholder="-7.5590" className={`${kelasInput('lat')} font-mono`} />
                      {galatEl('lat')}
                    </div>
                    <div>
                      <label htmlFor="f-lng" className="block text-xs font-semibold text-ink-soft mb-1">Bujur</label>
                      <input id="f-lng" inputMode="decimal" value={form.lng} onChange={(e) => setForm({ ...form, lng: e.target.value })} placeholder="110.8566" className={`${kelasInput('lng')} font-mono`} />
                      {galatEl('lng')}
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label htmlFor="f-nama-lok" className="block text-xs font-semibold text-ink-soft mb-1">Nama tempat <span className="font-normal text-ink-muted">(opsional)</span></label>
                      <input id="f-nama-lok" value={form.namaLokasi} onChange={(e) => setForm({ ...form, namaLokasi: e.target.value })} className={kelasInput('namaLokasi')} />
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label htmlFor="f-alamat" className="block text-xs font-semibold text-ink-soft mb-1">Alamat <span className="font-normal text-ink-muted">(opsional)</span></label>
                      <input id="f-alamat" value={form.alamat} onChange={(e) => setForm({ ...form, alamat: e.target.value })} className={kelasInput('alamat')} />
                    </div>
                  </div>
                )}

                {form.jenis !== 'location' && (
                  <div>
                    <label htmlFor="f-teks" className="block text-xs font-semibold text-ink-soft mb-1">
                      {form.jenis === 'media' ? <>Caption <span className="font-normal text-ink-muted">(opsional)</span></> : 'Isi balasan'}
                    </label>
                    <textarea
                      id="f-teks"
                      value={form.teks}
                      onChange={(e) => setForm({ ...form, teks: e.target.value })}
                      rows={form.jenis === 'media' ? 3 : 5}
                      placeholder={'Halo! Ada yang bisa dibantu?\n\nKetik MENU untuk melihat pilihan.'}
                      className={`w-full px-3 py-2 rounded-md border bg-surface text-sm focus:outline-none ${tampilGalat('teks') ? 'border-clay' : 'border-line focus:border-pine'}`}
                    />
                    {galatEl('teks')}
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(hapusTarget)}
        title="Hapus aturan?"
        message={
          <>
            Aturan <strong>{hapusTarget?.name}</strong> akan dihapus permanen. Percakapan yang
            sedang berjalan di aturan ini akan berhenti tanpa pemberitahuan ke pelanggan.
            {hapusTarget?.templateId && ' Template asalnya di dashboard tidak ikut terhapus.'}
          </>
        }
        confirmLabel="Hapus aturan"
        busy={Boolean(hapusTarget && busy === hapusTarget.id)}
        onConfirm={() => void konfirmasiHapus()}
        onCancel={() => setHapusTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(lepasTarget)}
        title="Cabut opt-out?"
        message={
          <>
            Nomor <strong>{lepasTarget?.contactPhone}</strong> akan kembali menerima balasan bot.
            Pastikan kontak ini memang bersedia dihubungi lagi.
          </>
        }
        confirmLabel="Cabut opt-out"
        variant="warning"
        busy={Boolean(lepasTarget && busy === lepasTarget.contactPhone)}
        onConfirm={() => void konfirmasiLepasOptout()}
        onCancel={() => setLepasTarget(null)}
      />
    </div>
  );
};
