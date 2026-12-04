/**
 * Halaman Sessions: daftar nomor WhatsApp dalam tabel, detail di dialog.
 *
 * Dulu tiap sesi tampil sebagai kartu besar, dan laporan sesi terpilih
 * menempel di bawah seluruh kartu. Dengan belasan nomor operator harus
 * menggulir jauh hanya untuk menemukan satu sesi, lalu menggulir lagi ke
 * laporannya. Sekarang:
 *   - tabel padat dengan pencarian, filter status, dan urutan "perlu
 *     perhatian" (terputus dan berisiko naik ke atas);
 *   - detail, ganti nama, profil nomor, dan aksi ada di satu dialog;
 *   - di layar sempit tabel digeser kanan-kiri dengan kolom Sesi tetap
 *     terlihat, sama seperti tabel antrean di Live Monitor.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ChevronLeft, ChevronRight, Copy, Loader2, PauseCircle, Pencil,
  Plus, QrCode, RefreshCw, Search, Smartphone, Trash2, X,
} from 'lucide-react';
import type { Session } from '../dummyData';
import {
  apiCreateSession,
  apiDeleteSession,
  apiGetAntiBan,
  apiGetSession,
  apiGetSessionQr,
  apiGetSessions,
  apiReconnectSession,
  apiRenameSession,
  apiRepairSession,
  apiUpdateSessionProfile,
} from '../api';
import { Toast } from './Toast';
import { Modal, ConfirmDialog } from './ui/Modal';
import { RiskBadge, RiskBar, RiskDetail, scoreToRisk, type HealthStatus } from '../lib/sessionHealth';
import { salinTeks } from '../lib/salin';

/** Bentuk sesi dari `GET /sessions`: pemilik dan antrean ikut dikirim backend. */
type Sesi = Session & {
  owner?: { id: string; name: string; email: string };
  queue?: { pendingCount: number; priorityPendingCount: number; isPaused: boolean; estimatedWaitSeconds: number };
};

type Filter = 'semua' | 'connected' | 'connecting' | 'disconnected' | 'berisiko';
type Urutan = 'perhatian' | 'nama' | 'risiko' | 'hariIni';
type Profil = 'fresh' | 'mature';

const PER_HALAMAN = 25;
/** Daftar disegarkan otomatis selama tab terlihat; cukup jarang supaya ringan. */
const INTERVAL_SEGAR_MS = 20_000;
/** Baileys memutar QR beberapa kali (60 dtk lalu tiap 20 dtk) sebelum menyerah. */
const BATAS_TUNGGU_QR_DTK = 150;
/** Skor mulai level "Risiko Tinggi"; sama dengan ambang `scoreToRisk`. */
const SKOR_BERISIKO = 40;
const KUNCI_URUTAN = 'wa_sessions_sort';

const STATUS: Record<Session['status'], { label: string; kelas: string; titik: string; urut: number }> = {
  disconnected: { label: 'Terputus', kelas: 'bg-clay-wash text-clay border-clay-line/60', titik: 'bg-clay', urut: 0 },
  connecting: { label: 'Menyambung', kelas: 'bg-honey-wash text-honey-deep border-honey-line/60', titik: 'bg-honey animate-pulse', urut: 1 },
  connected: { label: 'Terhubung', kelas: 'bg-pine-wash text-pine border-pine-line/60', titik: 'bg-pine-soft', urut: 2 },
};
const statusDari = (s: string) => STATUS[s as Session['status']] ?? STATUS.disconnected;

const FILTER: { id: Filter; label: string }[] = [
  { id: 'semua', label: 'Semua' },
  { id: 'connected', label: 'Terhubung' },
  { id: 'connecting', label: 'Menyambung' },
  { id: 'disconnected', label: 'Terputus' },
  { id: 'berisiko', label: 'Berisiko' },
];

const URUTAN: { id: Urutan; label: string }[] = [
  { id: 'perhatian', label: 'Perlu perhatian dulu' },
  { id: 'nama', label: 'Nama (A–Z)' },
  { id: 'risiko', label: 'Skor risiko tertinggi' },
  { id: 'hariIni', label: 'Pesan hari ini terbanyak' },
];

const jeda = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jam = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Backend mengisi `62xxx` saat nomor belum diketahui; itu bukan nomor. */
const nomorAsli = (phone?: string) => (phone && /^\d{6,}$/.test(phone) ? phone : '');

function keSesi(s: any): Sesi {
  return {
    id: s.id,
    name: s.name || s.id,
    phone: s.phone || '',
    status: s.status,
    riskScore: Number(s.riskScore) || 0,
    warmupDay: s.warmupDay || 1,
    numberProfile: s.numberProfile === 'fresh' ? 'fresh' : 'mature',
    messagesSentToday: s.messagesSentToday || 0,
    // `??`, bukan `||`: dulu delivery 0% tampil sebagai 100%.
    deliveryRate: typeof s.deliveryRate === 'number' ? s.deliveryRate : 100,
    owner: s.owner,
    queue: s.queue,
    metrics: {
      totalSent: s.metrics?.totalSent || 0,
      totalDelivered: s.metrics?.totalDelivered || 0,
      totalFailed: s.metrics?.totalFailed || 0,
      avgPacingDelaySec: s.metrics?.avgPacingDelaySec || 0,
      uptimeHours: s.metrics?.uptimeHours || 0,
      disconnectCountToday: s.metrics?.disconnectCountToday || 0,
      hourlyStats: s.metrics?.hourlyStats || [],
    },
  };
}

function bacaUrutan(): Urutan {
  try {
    const v = localStorage.getItem(KUNCI_URUTAN);
    return URUTAN.some((u) => u.id === v) ? (v as Urutan) : 'perhatian';
  } catch {
    return 'perhatian';
  }
}

// ---------------------------------------------------------------------------
// Potongan tampilan kecil
// ---------------------------------------------------------------------------

const StatusBadge: React.FC<{ status: string }> = ({ status }) => {
  const st = statusDari(status);
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-sm border text-[11px] font-semibold whitespace-nowrap ${st.kelas}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${st.titik}`} aria-hidden />
      {st.label}
    </span>
  );
};

const ProfilChip: React.FC<{ s: Sesi }> = ({ s }) =>
  s.numberProfile === 'fresh' ? (
    <span className="inline-flex items-center px-2 py-0.5 rounded-sm border text-[11px] font-medium bg-honey-wash text-honey-deep border-honey-line/60 whitespace-nowrap" title="Nomor baru: kuota harian naik bertahap selama 7 hari">
      Fresh · H-{s.warmupDay || 1}
    </span>
  ) : (
    <span className="inline-flex items-center px-2 py-0.5 rounded-sm border text-[11px] font-medium bg-surface-sunken text-ink-soft border-line whitespace-nowrap" title="Nomor lama: tanpa batas warm-up harian">
      Matang
    </span>
  );

const Statistik: React.FC<{ label: string; nilai: React.ReactNode; ket?: React.ReactNode; warna?: string }> = ({ label, nilai, ket, warna = 'text-ink' }) => (
  <div className="bg-surface-sunken border border-line rounded-md p-3 min-w-0">
    <div className="text-[11px] text-ink-muted font-semibold">{label}</div>
    <div className={`text-lg font-bold font-mono tabular-nums mt-0.5 ${warna}`}>{nilai}</div>
    {ket && <div className="text-[10px] text-ink-faint mt-0.5 truncate">{ket}</div>}
  </div>
);

/** Pilihan profil nomor: dipakai di form tambah sesi dan di dialog detail. */
const PilihProfil: React.FC<{ nilai: Profil; onPilih: (p: Profil) => void; disabled?: boolean; warmupDay?: number }> = ({ nilai, onPilih, disabled, warmupDay }) => {
  const opsi: { id: Profil; judul: string; ket: string; aktif: string }[] = [
    { id: 'mature', judul: 'Nomor Matang', ket: 'Nomor lama yang sering dipakai chat. Tanpa batas warm-up harian.', aktif: 'border-pine bg-pine-wash/40' },
    {
      id: 'fresh',
      judul: warmupDay && nilai === 'fresh' ? `Nomor Fresh · hari ke-${warmupDay}` : 'Nomor Fresh',
      ket: 'Nomor baru atau perdana. Kuota harian naik bertahap selama 7 hari.',
      aktif: 'border-honey bg-honey-wash/50',
    },
  ];
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" aria-label="Profil nomor">
      {opsi.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={nilai === o.id}
          disabled={disabled}
          onClick={() => onPilih(o.id)}
          className={`p-3 rounded-md border text-left transition disabled:opacity-60 ${
            nilai === o.id ? o.aktif : 'border-line bg-surface-sunken hover:border-line-strong'
          }`}
        >
          <span className="flex items-center gap-2 text-xs font-bold text-ink">
            <span className={`w-3.5 h-3.5 rounded-full border-2 flex items-center justify-center ${nilai === o.id ? 'border-ink' : 'border-line-strong'}`} aria-hidden>
              {nilai === o.id && <span className="w-1.5 h-1.5 rounded-full bg-ink" />}
            </span>
            {o.judul}
          </span>
          <span className="block text-[11px] text-ink-muted mt-1 leading-snug">{o.ket}</span>
        </button>
      ))}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Halaman
// ---------------------------------------------------------------------------

interface Pairing {
  mode: 'baru' | 'ulang';
  /** Terisi begitu sesi ada di server (setelah dibuat, atau sejak awal untuk scan ulang). */
  sessionId?: string;
  nama: string;
  tahap: 'form' | 'memuat' | 'qr' | 'kedaluwarsa' | 'gagal';
  qr?: string;
  pesan?: string;
}

export const SessionsPage: React.FC<{
  isAdmin?: boolean;
  /** Buka alur scan ulang QR untuk sesi ini begitu daftar sesi termuat (dari Live Monitor / dashboard). */
  scanUlangId?: string | null;
  onScanUlangDibuka?: () => void;
}> = ({ isAdmin = false, scanUlangId = null, onScanUlangDibuka }) => {
  const [sessions, setSessions] = useState<Sesi[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [gagalMuat, setGagalMuat] = useState(false);
  const [diperbarui, setDiperbarui] = useState<Date | null>(null);
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' | 'info' } | null>(null);

  const [cari, setCari] = useState('');
  const [filter, setFilter] = useState<Filter>('semua');
  const [urutan, setUrutanState] = useState<Urutan>(bacaUrutan);
  const [halaman, setHalaman] = useState(1);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthStatus | null | undefined>(undefined);
  const [namaEdit, setNamaEdit] = useState('');
  const [simpanNama, setSimpanNama] = useState(false);
  const [simpanProfil, setSimpanProfil] = useState(false);
  const [menyambung, setMenyambung] = useState<string | null>(null);

  const [konfirmasi, setKonfirmasi] = useState<{ jenis: 'hapus' | 'scan'; sesi: Sesi } | null>(null);
  const [konfirmasiBusy, setKonfirmasiBusy] = useState(false);

  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [form, setForm] = useState<{ nama: string; nomor: string; profil: Profil }>({ nama: '', nomor: '', profil: 'mature' });
  const [sisaQr, setSisaQr] = useState(BATAS_TUNGGU_QR_DTK);
  /** Naik setiap alur pairing dimulai/ditutup; hasil async dari alur lama dibuang. */
  const generasiRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const showToast = useCallback((msg: string, type: 'success' | 'error' | 'info' = 'info') => setToast({ msg, type }), []);

  // Kembali ke halaman 1 setiap kriteria daftar berubah.
  const ubahCari = (v: string) => { setCari(v); setHalaman(1); };
  const ubahFilter = (f: Filter) => { setFilter(f); setHalaman(1); };
  const setUrutan = (u: Urutan) => {
    setUrutanState(u);
    setHalaman(1);
    try { localStorage.setItem(KUNCI_URUTAN, u); } catch { /* mode privat: pilihan berlaku sampai reload */ }
  };

  // ---------------------------------------------------------------- data ---

  const muat = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const real = await apiGetSessions();
      setSessions(real.map(keSesi));
      setDiperbarui(new Date());
      setGagalMuat(false);
    } catch {
      setGagalMuat(true);
      if (manual) showToast('Gagal memuat daftar sesi dari server.', 'error');
    } finally {
      setLoading(false);
      if (manual) setRefreshing(false);
    }
  }, [showToast]);

  useEffect(() => {
    muat();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') muat();
    }, INTERVAL_SEGAR_MS);
    return () => clearInterval(t);
  }, [muat]);

  const hentikanTimer = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
  }, []);

  useEffect(() => () => {
    generasiRef.current++;
    hentikanTimer();
  }, [hentikanTimer]);

  // ------------------------------------------------------------- daftar ---

  const hitung = useMemo(() => {
    const h: Record<Filter, number> = { semua: sessions.length, connected: 0, connecting: 0, disconnected: 0, berisiko: 0 };
    for (const s of sessions) {
      if (s.status in h) h[s.status as Filter]++;
      else h.disconnected++;
      if (s.riskScore >= SKOR_BERISIKO) h.berisiko++;
    }
    return h;
  }, [sessions]);

  const tersaring = useMemo(() => {
    const kata = cari.trim().toLowerCase();
    // "0852..." dan "+62 852..." sama-sama dicocokkan ke nomor 62852...
    const digit = kata.replace(/\D/g, '').replace(/^0/, '62');
    const hasil = sessions.filter((s) => {
      if (filter === 'berisiko' ? s.riskScore < SKOR_BERISIKO : filter !== 'semua' && s.status !== filter) return false;
      if (!kata) return true;
      if (digit.length >= 3 && s.phone.includes(digit)) return true;
      return [s.name, s.id, s.owner?.name, s.owner?.email].some((v) => v?.toLowerCase().includes(kata));
    });
    const banding: Record<Urutan, (a: Sesi, b: Sesi) => number> = {
      perhatian: (a, b) => statusDari(a.status).urut - statusDari(b.status).urut || b.riskScore - a.riskScore || a.name.localeCompare(b.name),
      nama: (a, b) => a.name.localeCompare(b.name, 'id'),
      risiko: (a, b) => b.riskScore - a.riskScore || a.name.localeCompare(b.name),
      hariIni: (a, b) => b.messagesSentToday - a.messagesSentToday || a.name.localeCompare(b.name),
    };
    return hasil.sort(banding[urutan]);
  }, [sessions, cari, filter, urutan]);

  const totalHalaman = Math.max(1, Math.ceil(tersaring.length / PER_HALAMAN));
  const hal = Math.min(halaman, totalHalaman);
  const baris = tersaring.slice((hal - 1) * PER_HALAMAN, hal * PER_HALAMAN);
  const adaFilter = cari.trim() !== '' || filter !== 'semua';

  // ------------------------------------------------------------- detail ---

  const detail = detailId ? sessions.find((s) => s.id === detailId) ?? null : null;

  const bukaDetail = (s: Sesi) => {
    if (s.id !== detailId) setHealth(undefined);
    setDetailId(s.id);
    setNamaEdit(s.name);
  };

  // Kesehatan dimuat dari endpoint antiban yang sudah ada (field `antiBan.health`).
  useEffect(() => {
    if (!detailId) return;
    let batal = false;
    apiGetAntiBan(detailId)
      .then((res: any) => { if (!batal) setHealth(res?.antiBan?.health ?? null); })
      .catch(() => { if (!batal) setHealth(null); });
    return () => { batal = true; };
  }, [detailId]);

  const gantiNama = async () => {
    if (!detail) return;
    const nama = namaEdit.trim();
    if (!nama) { showToast('Nama sesi tidak boleh kosong.', 'error'); return; }
    setSimpanNama(true);
    try {
      await apiRenameSession(detail.id, nama);
      setSessions((prev) => prev.map((s) => (s.id === detail.id ? { ...s, name: nama } : s)));
      showToast('Nama sesi diperbarui.', 'success');
    } catch (err: any) {
      showToast(`Gagal ganti nama: ${err.message}`, 'error');
    } finally {
      setSimpanNama(false);
    }
  };

  const ubahProfil = async (s: Sesi, profil: Profil) => {
    if (s.numberProfile === profil) return;
    setSimpanProfil(true);
    setSessions((prev) => prev.map((x) => (x.id === s.id ? { ...x, numberProfile: profil } : x)));
    try {
      await apiUpdateSessionProfile(s.id, profil);
      showToast(`Profil ${s.name} diubah ke ${profil === 'mature' ? 'Nomor Matang' : 'Nomor Fresh'}.`, 'success');
    } catch (err: any) {
      showToast(`Gagal mengubah profil: ${err.message}`, 'error');
    } finally {
      setSimpanProfil(false);
      muat();
    }
  };

  const sambungUlang = async (s: Sesi) => {
    setMenyambung(s.id);
    try {
      const res: any = await apiReconnectSession(s.id);
      await muat();
      const st = res?.session?.status || res?.status;
      if (st === 'connected') showToast(`${s.name} tersambung normal.`, 'success');
      else showToast(`Sambung ulang dikirim. Status sekarang: ${statusDari(st).label}.`, 'info');
    } catch (err: any) {
      showToast(`Gagal menyambung ulang: ${err.message}`, 'error');
    } finally {
      setMenyambung(null);
    }
  };

  const hapusSesi = async (s: Sesi) => {
    setKonfirmasiBusy(true);
    try {
      await apiDeleteSession(s.id);
      setKonfirmasi(null);
      setDetailId(null);
      setSessions((prev) => prev.filter((x) => x.id !== s.id));
      showToast(`Sesi ${s.name} dihapus.`, 'success');
      muat();
    } catch (err: any) {
      showToast(`Gagal menghapus sesi: ${err.message}`, 'error');
    } finally {
      setKonfirmasiBusy(false);
    }
  };

  // ------------------------------------------------------------ pairing ---

  const selesaiTertaut = useCallback((gen: number, nama: string) => {
    if (gen !== generasiRef.current) return;
    generasiRef.current++;
    hentikanTimer();
    setPairing(null);
    showToast(`${nama} berhasil ditautkan dan terhubung.`, 'success');
    muat();
  }, [hentikanTimer, muat, showToast]);

  /**
   * Tunggu sampai QR dipindai. Status sesi dicek tiap 2 detik; QR juga diambil
   * ulang karena Baileys menerbitkan QR baru tiap ~20 detik. Dulu gambar QR
   * tidak pernah diganti, jadi memindai setelah QR pertama habis selalu gagal.
   */
  const tungguScan = useCallback((sessionId: string, nama: string, gen: number) => {
    hentikanTimer();
    const mulai = Date.now();
    let detak = 0;
    let sibuk = false;
    setSisaQr(BATAS_TUNGGU_QR_DTK);
    timerRef.current = setInterval(async () => {
      if (gen !== generasiRef.current) { hentikanTimer(); return; }
      const sisa = BATAS_TUNGGU_QR_DTK - Math.floor((Date.now() - mulai) / 1000);
      setSisaQr(Math.max(0, sisa));
      if (sisa <= 0) {
        hentikanTimer();
        setPairing((p) => p && { ...p, tahap: 'kedaluwarsa', qr: undefined });
        return;
      }
      if (detak++ % 2 !== 0 || sibuk) return;
      sibuk = true;
      try {
        const [s, q]: any[] = await Promise.all([
          apiGetSession(sessionId).catch(() => null),
          apiGetSessionQr(sessionId).catch(() => null),
        ]);
        if (gen !== generasiRef.current) return;
        if (s?.status === 'connected') selesaiTertaut(gen, nama);
        else if (q?.qr) setPairing((p) => (p && p.qr !== q.qr ? { ...p, qr: q.qr } : p));
      } finally {
        sibuk = false;
      }
    }, 1000);
  }, [hentikanTimer, selesaiTertaut]);

  /** Ambil QR pertama dari respons, atau tunggu sebentar sampai engine menerbitkannya. */
  const tampilkanQr = useCallback(async (sessionId: string, nama: string, res: any, gen: number) => {
    let qr: string | null = res?.qr || null;
    for (let i = 0; !qr && i < 8; i++) {
      await jeda(700);
      if (gen !== generasiRef.current) return;
      try {
        // Respons rute ini `{ qr }`. Dulu objeknya langsung dipakai sebagai src gambar.
        const q: any = await apiGetSessionQr(sessionId);
        qr = q?.qr || null;
      } catch { /* QR belum terbit */ }
    }
    if (gen !== generasiRef.current) return;
    if (!qr) {
      const s: any = await apiGetSession(sessionId).catch(() => null);
      if (s?.status === 'connected') { selesaiTertaut(gen, nama); return; }
      throw new Error('QR belum muncul dari WhatsApp. Coba buat QR baru.');
    }
    setPairing((p) => p && { ...p, tahap: 'qr', qr });
    tungguScan(sessionId, nama, gen);
  }, [selesaiTertaut, tungguScan]);

  const bukaTambah = () => {
    setForm({ nama: `Nomor ${sessions.length + 1}`, nomor: '', profil: 'mature' });
    generasiRef.current++;
    setPairing({ mode: 'baru', nama: '', tahap: 'form' });
  };

  const buatSesi = async () => {
    const nama = form.nama.trim() || 'Nomor Baru';
    const nomor = form.nomor.replace(/\D/g, '').replace(/^0/, '62');
    const gen = ++generasiRef.current;
    setPairing({ mode: 'baru', nama, tahap: 'memuat' });
    try {
      const res: any = await apiCreateSession(nama, nomor || undefined, form.profil);
      const id = res?.sessionId;
      if (!id) throw new Error('Server tidak mengembalikan ID sesi.');
      muat();
      if (gen !== generasiRef.current) return;
      setPairing((p) => p && { ...p, sessionId: id });
      await tampilkanQr(id, nama, res, gen);
    } catch (err: any) {
      if (gen === generasiRef.current) setPairing((p) => p && { ...p, tahap: 'gagal', pesan: err.message });
    }
  };

  /** Putuskan kredensial lama dan terbitkan QR baru untuk sesi yang sama. */
  const pairUlang = async (sessionId: string, nama: string, phone?: string) => {
    const gen = ++generasiRef.current;
    hentikanTimer();
    setPairing({ mode: 'ulang', sessionId, nama, tahap: 'memuat' });
    try {
      const res: any = await apiRepairSession(sessionId, nama, nomorAsli(phone) || undefined);
      if (gen !== generasiRef.current) return;
      muat();
      await tampilkanQr(sessionId, nama, res, gen);
    } catch (err: any) {
      if (gen === generasiRef.current) setPairing((p) => p && { ...p, tahap: 'gagal', pesan: err.message });
    }
  };

  const ulangiPairing = () => {
    if (!pairing) return;
    if (pairing.sessionId) {
      const s = sessions.find((x) => x.id === pairing.sessionId);
      pairUlang(pairing.sessionId, pairing.nama, s?.phone);
    } else {
      setPairing({ ...pairing, tahap: 'form', pesan: undefined });
    }
  };

  const tutupPairing = () => {
    const p = pairing;
    generasiRef.current++;
    hentikanTimer();
    setPairing(null);
    if (p?.sessionId && p.tahap !== 'form') {
      showToast(`${p.nama} belum tertaut. Pindai ulang kapan saja lewat tombol Scan QR di barisnya.`, 'info');
    }
    muat();
  };

  const konfirmasiScan = (s: Sesi) => {
    // Sesi yang sudah terputus tidak kehilangan apa-apa; langsung ke QR.
    if (s.status === 'disconnected') {
      setDetailId(null);
      pairUlang(s.id, s.name, s.phone);
    } else {
      setKonfirmasi({ jenis: 'scan', sesi: s });
    }
  };

  // Permintaan scan ulang dari halaman lain: pakai alur yang sama dengan
  // tombol Scan QR di baris (konfirmasi dulu bila sesi masih tertaut).
  useEffect(() => {
    if (!scanUlangId || loading) return;
    const s = sessions.find((x) => x.id === scanUlangId);
    onScanUlangDibuka?.();
    if (s) konfirmasiScan(s);
    else showToast('Sesi untuk scan ulang tidak ditemukan di akun ini.', 'error');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanUlangId, loading]);

  // -------------------------------------------------------------- render ---

  const th = 'px-2.5 py-2.5 font-semibold';
  const td = 'px-2.5 py-2.5 align-middle whitespace-nowrap';
  const nomorTampil = (s: Sesi) => (nomorAsli(s.phone) ? `+${s.phone}` : '');

  return (
    <div className="space-y-6 relative">
      <Toast toast={toast} onClose={() => setToast(null)} />

      {/* Kepala halaman: pola yang sama dengan Webhook, Chatbot, API Logs. */}
      <div className="bg-surface border border-line rounded-md p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-md bg-pine-wash text-pine border border-pine-line/60 flex items-center justify-center shrink-0">
            <Smartphone className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-bold text-ink">Sesi WhatsApp</h2>
            <p className="text-xs text-ink-muted">
              Nomor yang tertaut ke gateway. Klik baris untuk melihat detail, mengganti nama, atau menautkan ulang.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
          <button
            type="button"
            onClick={() => muat(true)}
            disabled={refreshing || loading}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-ink-soft bg-surface-sunken hover:bg-surface-alt rounded-md border border-line transition shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'Memuat…' : 'Muat ulang'}</span>
          </button>
          <button
            type="button"
            onClick={bukaTambah}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-pine hover:bg-pine-soft rounded-md transition shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Tambah Nomor</span>
          </button>
        </div>
      </div>

      {/* Tabel */}
      <div className="bg-surface border border-line rounded-md overflow-hidden">
        {/* Bilah alat: filter status (sekaligus ringkasan), cari, urutan */}
        <div className="p-3 sm:p-4 border-b border-line space-y-3">
          <div className="flex gap-1.5 overflow-x-auto overscroll-x-contain -mx-1 px-1 pb-0.5" role="group" aria-label="Filter status sesi">
            {FILTER.map((f) => {
              const aktif = filter === f.id;
              const peringatan = (f.id === 'disconnected' || f.id === 'berisiko') && hitung[f.id] > 0;
              return (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={aktif}
                  onClick={() => ubahFilter(f.id)}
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
          <div className="flex flex-col sm:flex-row gap-2">
            <label className="relative flex-1 min-w-0">
              <span className="sr-only">Cari sesi</span>
              <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-faint pointer-events-none" />
              <input
                type="search"
                value={cari}
                onChange={(e) => ubahCari(e.target.value)}
                placeholder={isAdmin ? 'Cari nama, nomor, ID, atau pemilik…' : 'Cari nama, nomor, atau ID…'}
                className="w-full bg-surface-sunken border border-line rounded-md pl-8 pr-8 py-2 text-xs text-ink focus:outline-none focus:border-pine"
              />
              {cari && (
                <button
                  type="button"
                  onClick={() => ubahCari('')}
                  aria-label="Hapus pencarian"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-ink-faint hover:text-ink"
                >
                  <X size={13} />
                </button>
              )}
            </label>
            <label className="flex items-center gap-2 text-xs text-ink-muted sm:w-64">
              <span className="shrink-0">Urutkan</span>
              <select
                value={urutan}
                onChange={(e) => setUrutan(e.target.value as Urutan)}
                className="flex-1 min-w-0 bg-surface-sunken border border-line rounded-md px-2 py-2 text-xs text-ink focus:outline-none focus:border-pine"
              >
                {URUTAN.map((u) => <option key={u.id} value={u.id}>{u.label}</option>)}
              </select>
            </label>
          </div>
        </div>

        {gagalMuat && !loading && (
          <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-clay-wash/60 border-b border-clay-line/50 text-xs text-clay">
            <span className="flex items-center gap-2"><AlertTriangle size={14} className="shrink-0" /> Daftar tidak bisa dimuat dari server. Data di bawah mungkin sudah lama.</span>
            <button type="button" onClick={() => muat(true)} className="shrink-0 font-semibold underline">Coba lagi</button>
          </div>
        )}

        {loading ? (
          <div className="p-4 space-y-2" aria-busy="true" aria-label="Memuat daftar sesi">
            {[0, 1, 2, 3].map((i) => <div key={i} className="h-11 rounded-md bg-surface-alt/60 animate-pulse" />)}
          </div>
        ) : sessions.length === 0 ? (
          <div className="p-10 text-center">
            <Smartphone className="mx-auto text-ink-faint mb-3" size={36} />
            <p className="text-sm font-semibold text-ink-soft">Belum ada nomor WhatsApp yang tertaut</p>
            <p className="text-xs text-ink-faint mt-1">Tambahkan nomor pertama lalu pindai QR-nya dari HP.</p>
            <button
              type="button"
              onClick={bukaTambah}
              className="mt-4 inline-flex items-center gap-1.5 px-4 py-2 bg-pine hover:bg-pine-soft text-surface text-xs font-semibold rounded-md transition"
            >
              <Plus size={15} /> Tambah Nomor
            </button>
          </div>
        ) : tersaring.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-semibold text-ink-soft">Tidak ada sesi yang cocok</p>
            <p className="text-xs text-ink-faint mt-1">Ubah kata kunci atau filter status.</p>
            {adaFilter && (
              <button
                type="button"
                onClick={() => { ubahCari(''); ubahFilter('semua'); }}
                className="mt-3 text-xs font-semibold text-pine underline"
              >
                Tampilkan semua sesi
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto overscroll-x-contain">
            <table className={`w-full text-left text-xs ${isAdmin ? 'min-w-[900px]' : 'min-w-[780px]'}`}>
              <thead className="bg-surface-sunken text-ink-muted text-[11px] whitespace-nowrap border-b border-line">
                <tr>
                  <th className={`${th} sticky left-0 z-10 bg-surface-sunken`}>Sesi</th>
                  {isAdmin && <th className={th}>Pemilik</th>}
                  <th className={th}>Status</th>
                  <th className={th}>Kesehatan</th>
                  <th className={th}>Profil</th>
                  <th className={`${th} text-right`}>Hari ini</th>
                  <th className={`${th} text-right`} title="Persentase pesan yang sampai ke penerima">Sampai</th>
                  <th className={`${th} text-right`}>Antrean</th>
                  <th className={`${th} text-right`}><span className="sr-only">Aksi</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line/70">
                {baris.map((s) => {
                  const risiko = scoreToRisk(s.riskScore);
                  const antre = s.queue?.pendingCount ?? 0;
                  const terputus = s.status === 'disconnected';
                  return (
                    <tr
                      key={s.id}
                      onClick={() => bukaDetail(s)}
                      className="group cursor-pointer transition-colors hover:bg-surface-alt"
                    >
                      {/* Nama + nomor dalam satu sel: kolom ini menempel saat tabel
                          digeser, jadi operator selalu tahu baris milik nomor mana. */}
                      <td className={`${td} sticky left-0 z-[1] bg-surface group-hover:bg-surface-alt transition-colors shadow-[4px_0_6px_-4px_rgba(0,0,0,0.18)] md:shadow-none`}>
                        <span className="block max-w-[150px] sm:max-w-[180px] 2xl:max-w-[260px] truncate font-semibold text-ink" title={`${s.name} · ${s.id}`}>{s.name}</span>
                        <span className="block font-mono text-[11px] text-ink-muted tabular-nums">
                          {nomorTampil(s) || <span className="font-sans text-[10px] text-ink-faint italic">nomor belum tertaut</span>}
                        </span>
                      </td>
                      {isAdmin && (
                        <td className={td}>
                          <span className="block max-w-[120px] 2xl:max-w-[180px] truncate text-ink-soft" title={s.owner ? `${s.owner.name} · ${s.owner.email}` : undefined}>
                            {s.owner?.name || '—'}
                          </span>
                        </td>
                      )}
                      <td className={td}><StatusBadge status={s.status} /></td>
                      <td className={td}><RiskBadge risk={risiko} score={s.riskScore} compact showScore /></td>
                      <td className={td}><ProfilChip s={s} /></td>
                      <td className={`${td} text-right font-mono tabular-nums text-ink`}>{s.messagesSentToday.toLocaleString('id-ID')}</td>
                      <td className={`${td} text-right font-mono tabular-nums ${s.deliveryRate < 80 ? 'text-clay' : 'text-ink-soft'}`}>{s.deliveryRate}%</td>
                      <td className={`${td} text-right`}>
                        <span className="inline-flex items-center gap-1.5 justify-end">
                          {s.queue?.isPaused && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm border text-[10px] bg-honey-wash text-honey-deep border-honey-line/60" title="Antrean sesi ini sedang dijeda">
                              <PauseCircle size={10} /> dijeda
                            </span>
                          )}
                          <span className={`font-mono tabular-nums ${antre > 0 ? 'text-ink font-semibold' : 'text-ink-faint'}`}>{antre}</span>
                        </span>
                      </td>
                      <td className={`${td} text-right`} onClick={(e) => e.stopPropagation()}>
                        <span className="inline-flex items-center gap-1.5 justify-end">
                          {terputus && (
                            <button
                              type="button"
                              onClick={() => konfirmasiScan(s)}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-semibold bg-honey-wash text-honey-deep border-honey-line/60 hover:border-honey transition"
                            >
                              <QrCode size={12} /> Scan QR
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => bukaDetail(s)}
                            aria-label={`Detail sesi ${s.name}`}
                            title="Lihat detail"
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

        {/* Kaki tabel: jumlah, waktu segar, halaman */}
        {!loading && sessions.length > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 sm:px-4 py-2.5 border-t border-line text-[11px] text-ink-muted">
            <span>
              {tersaring.length === 0
                ? `0 dari ${sessions.length} sesi`
                : `${(hal - 1) * PER_HALAMAN + 1}–${Math.min(hal * PER_HALAMAN, tersaring.length)} dari ${tersaring.length}${adaFilter ? ` (total ${sessions.length})` : ''} sesi`}
              {diperbarui && <span className="text-ink-faint"> · diperbarui {jam.format(diperbarui)}, otomatis tiap {INTERVAL_SEGAR_MS / 1000} dtk</span>}
            </span>
            {totalHalaman > 1 && (
              <span className="inline-flex items-center gap-1 self-end sm:self-auto">
                <button
                  type="button"
                  onClick={() => setHalaman(hal - 1)}
                  disabled={hal <= 1}
                  aria-label="Halaman sebelumnya"
                  className="p-1.5 rounded-md border border-line hover:border-line-strong disabled:opacity-40"
                >
                  <ChevronLeft size={14} />
                </button>
                <span className="px-2 font-mono tabular-nums">{hal} / {totalHalaman}</span>
                <button
                  type="button"
                  onClick={() => setHalaman(hal + 1)}
                  disabled={hal >= totalHalaman}
                  aria-label="Halaman berikutnya"
                  className="p-1.5 rounded-md border border-line hover:border-line-strong disabled:opacity-40"
                >
                  <ChevronRight size={14} />
                </button>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Dialog detail sesi. Disembunyikan sementara selama konfirmasi terbuka
          supaya Escape tidak menutup dua dialog sekaligus. */}
      {detail && (
        <Modal
          open={!konfirmasi && !pairing}
          onClose={() => setDetailId(null)}
          title={detail.name}
          description={
            <span className="font-mono">
              {nomorTampil(detail) || 'Nomor belum tertaut'} · {detail.id}
            </span>
          }
          size="xl"
          footer={
            <div className="flex items-center gap-2 w-full">
              <button
                type="button"
                onClick={() => setKonfirmasi({ jenis: 'hapus', sesi: detail })}
                aria-label="Hapus sesi"
                className="mr-auto inline-flex items-center gap-1.5 px-3 py-2 rounded-md border text-xs font-semibold bg-clay-wash/40 text-clay border-clay-line/50 hover:bg-clay-wash transition"
              >
                <Trash2 size={13} /> <span className="hidden sm:inline">Hapus</span>
              </button>
              <button
                type="button"
                onClick={() => sambungUlang(detail)}
                disabled={menyambung === detail.id}
                title="Sambungkan ulang socket memakai kredensial yang sama, tanpa QR"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border text-xs font-semibold bg-surface-sunken text-pine border-pine-line/50 hover:border-pine transition disabled:opacity-50"
              >
                <RefreshCw size={13} className={menyambung === detail.id ? 'animate-spin' : ''} />
                {menyambung === detail.id ? 'Menyambung…' : 'Sambung Ulang'}
              </button>
              <button
                type="button"
                onClick={() => konfirmasiScan(detail)}
                title="Putuskan tautan lama dan tampilkan QR baru"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-md border text-xs font-semibold bg-honey-wash text-honey-deep border-honey-line/60 hover:border-honey transition"
              >
                <QrCode size={13} /> {detail.status === 'disconnected' ? 'Scan QR' : 'Tautkan Ulang (QR)'}
              </button>
            </div>
          }
        >
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={detail.status} />
              <RiskBadge risk={scoreToRisk(detail.riskScore)} score={detail.riskScore} compact showScore />
              <ProfilChip s={detail} />
              {detail.queue?.isPaused && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm border text-[11px] bg-honey-wash text-honey-deep border-honey-line/60">
                  <PauseCircle size={11} /> Antrean dijeda
                </span>
              )}
            </div>

            {/* Nama */}
            <form
              onSubmit={(e) => { e.preventDefault(); gantiNama(); }}
              className="space-y-1.5"
            >
              <label htmlFor="nama-sesi" className="text-[11px] font-semibold text-ink-muted flex items-center gap-1.5">
                <Pencil size={11} /> Nama sesi
              </label>
              <div className="flex gap-2">
                <input
                  id="nama-sesi"
                  type="text"
                  value={namaEdit}
                  onChange={(e) => setNamaEdit(e.target.value)}
                  maxLength={60}
                  className="flex-1 min-w-0 bg-surface-sunken border border-line rounded-md px-3 py-2 text-xs text-ink focus:outline-none focus:border-pine"
                />
                <button
                  type="submit"
                  disabled={simpanNama || !namaEdit.trim() || namaEdit.trim() === detail.name}
                  className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-md bg-pine text-surface text-xs font-semibold transition disabled:opacity-40"
                >
                  {simpanNama && <Loader2 size={13} className="animate-spin" />} Simpan
                </button>
              </div>
            </form>

            {/* Profil nomor */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-ink-muted">Profil nomor &amp; warm-up anti-ban</div>
              <PilihProfil
                nilai={detail.numberProfile === 'fresh' ? 'fresh' : 'mature'}
                warmupDay={detail.warmupDay}
                disabled={simpanProfil}
                onPilih={(p) => ubahProfil(detail, p)}
              />
            </div>

            {/* Statistik */}
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              <Statistik label="Pesan hari ini" nilai={detail.messagesSentToday.toLocaleString('id-ID')} />
              <Statistik
                label="Total terkirim"
                nilai={detail.metrics.totalSent.toLocaleString('id-ID')}
                ket={`${detail.metrics.totalDelivered.toLocaleString('id-ID')} sampai · ${detail.metrics.totalFailed.toLocaleString('id-ID')} gagal`}
              />
              <Statistik
                label="Sampai ke penerima"
                nilai={`${detail.deliveryRate}%`}
                warna={detail.deliveryRate < 80 ? 'text-clay' : 'text-pine'}
                ket="Dari tanda terima WhatsApp"
              />
              <Statistik label="Rata-rata jeda" nilai={`${detail.metrics.avgPacingDelaySec} dtk`} warna="text-sea" ket="Jeda anti-ban antarpesan" />
              <Statistik
                label="Putus hari ini"
                nilai={`${detail.metrics.disconnectCountToday}×`}
                warna={detail.metrics.disconnectCountToday > 0 ? 'text-honey-deep' : 'text-ink'}
                ket={detail.metrics.uptimeHours > 0 ? `Aktif ${detail.metrics.uptimeHours} jam` : 'Sambung ulang otomatis aktif'}
              />
              <Statistik
                label="Antrean"
                nilai={(detail.queue?.pendingCount ?? 0).toLocaleString('id-ID')}
                ket={detail.queue?.pendingCount ? `± ${Math.ceil((detail.queue.estimatedWaitSeconds || 0) / 60)} menit lagi` : 'Tidak ada pesan menunggu'}
              />
            </div>

            {/* Kesehatan */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-3">
                <div className="text-[11px] font-semibold text-ink-muted">Kesehatan sesi &amp; risiko ban</div>
                <RiskBar score={detail.riskScore} risk={scoreToRisk(detail.riskScore)} className="w-32" />
              </div>
              {health === undefined ? (
                <div className="h-16 rounded-md bg-surface-alt/60 animate-pulse" aria-label="Memuat kesehatan sesi" />
              ) : (
                <RiskDetail health={health} />
              )}
            </div>

            {/* Identitas */}
            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 text-xs border-t border-line pt-4">
              <div className="flex items-center justify-between sm:justify-start gap-2 min-w-0">
                <dt className="text-ink-muted shrink-0">ID sesi</dt>
                <dd className="flex items-center gap-1 min-w-0">
                  <span className="font-mono text-ink truncate">{detail.id}</span>
                  <button
                    type="button"
                    aria-label="Salin ID sesi"
                    onClick={async () => showToast((await salinTeks(detail.id)) ? 'ID sesi disalin.' : 'Gagal menyalin ID.', 'info')}
                    className="p-1 text-ink-faint hover:text-ink"
                  >
                    <Copy size={12} />
                  </button>
                </dd>
              </div>
              {isAdmin && detail.owner && (
                <div className="flex items-center justify-between sm:justify-start gap-2 min-w-0">
                  <dt className="text-ink-muted shrink-0">Pemilik</dt>
                  <dd className="text-ink truncate" title={detail.owner.email}>{detail.owner.name} <span className="text-ink-faint">· {detail.owner.email}</span></dd>
                </div>
              )}
            </dl>
          </div>
        </Modal>
      )}

      {/* Konfirmasi hapus / tautkan ulang */}
      <ConfirmDialog
        open={!!konfirmasi}
        variant={konfirmasi?.jenis === 'hapus' ? 'danger' : 'warning'}
        busy={konfirmasiBusy}
        title={konfirmasi?.jenis === 'hapus' ? 'Hapus sesi permanen?' : 'Tautkan ulang dengan QR baru?'}
        confirmLabel={konfirmasi?.jenis === 'hapus' ? 'Hapus Permanen' : 'Putuskan & Tampilkan QR'}
        message={
          konfirmasi?.jenis === 'hapus' ? (
            <>
              Sesi <b>{konfirmasi.sesi.name}</b>{nomorTampil(konfirmasi.sesi) && <> ({nomorTampil(konfirmasi.sesi)})</>} dan data autentikasi
              WhatsApp-nya akan dihapus. Pesan yang masih di antrean sesi ini tidak akan terkirim. Tindakan ini tidak bisa dibatalkan.
            </>
          ) : konfirmasi ? (
            <>
              <b>{konfirmasi.sesi.name}</b> sedang {statusDari(konfirmasi.sesi.status).label.toLowerCase()}. Tautan lama akan diputus dan
              nomor harus dipindai ulang dari HP. Selama belum dipindai, sesi ini tidak bisa mengirim pesan.
            </>
          ) : null
        }
        onCancel={() => setKonfirmasi(null)}
        onConfirm={() => {
          if (!konfirmasi) return;
          if (konfirmasi.jenis === 'hapus') {
            hapusSesi(konfirmasi.sesi);
          } else {
            const s = konfirmasi.sesi;
            setKonfirmasi(null);
            setDetailId(null);
            pairUlang(s.id, s.name, s.phone);
          }
        }}
      />

      {/* Tambah nomor & pindai QR */}
      <Modal
        open={!!pairing}
        onClose={tutupPairing}
        size="md"
        icon={<div className="p-2 rounded-md bg-pine-wash text-pine border border-pine-line/60"><QrCode size={18} /></div>}
        title={pairing?.mode === 'baru' && pairing.tahap === 'form' ? 'Tambah nomor WhatsApp' : `Tautkan ${pairing?.nama || 'nomor'}`}
        description={pairing?.tahap === 'form' ? 'Isi nama, lalu pindai QR dari HP yang memegang nomor ini.' : undefined}
        footer={
          pairing?.tahap === 'form' ? (
            <>
              <button type="button" onClick={tutupPairing} className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold">Batal</button>
              <button type="submit" form="form-tambah-sesi" className="inline-flex items-center gap-1.5 px-4 py-2 bg-pine hover:bg-pine-soft text-surface rounded-md text-xs font-semibold transition">
                <QrCode size={14} /> Tampilkan QR
              </button>
            </>
          ) : pairing?.tahap === 'kedaluwarsa' || pairing?.tahap === 'gagal' ? (
            <>
              <button type="button" onClick={tutupPairing} className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold">Tutup</button>
              <button type="button" onClick={ulangiPairing} className="inline-flex items-center gap-1.5 px-4 py-2 bg-pine hover:bg-pine-soft text-surface rounded-md text-xs font-semibold transition">
                <RefreshCw size={14} /> {pairing.sessionId ? 'Buat QR Baru' : 'Coba Lagi'}
              </button>
            </>
          ) : (
            <button type="button" onClick={tutupPairing} className="px-4 py-2 bg-surface-alt text-ink-soft rounded-md text-xs font-semibold">Tutup</button>
          )
        }
      >
        {pairing?.tahap === 'form' && (
          <form id="form-tambah-sesi" onSubmit={(e) => { e.preventDefault(); buatSesi(); }} className="space-y-4">
            <div>
              <label htmlFor="sesi-nama" className="text-[11px] font-semibold text-ink-muted block mb-1">Nama sesi</label>
              <input
                id="sesi-nama"
                type="text"
                value={form.nama}
                onChange={(e) => setForm({ ...form, nama: e.target.value })}
                maxLength={60}
                data-autofocus
                className="w-full bg-surface-sunken border border-line rounded-md px-3 py-2 text-xs text-ink focus:outline-none focus:border-pine"
                placeholder="Contoh: CS Marketing"
              />
            </div>
            <div>
              <label htmlFor="sesi-nomor" className="text-[11px] font-semibold text-ink-muted block mb-1">
                Nomor WhatsApp <span className="font-normal text-ink-faint">(opsional, terisi otomatis setelah dipindai)</span>
              </label>
              <input
                id="sesi-nomor"
                type="tel"
                inputMode="numeric"
                value={form.nomor}
                onChange={(e) => setForm({ ...form, nomor: e.target.value })}
                className="w-full bg-surface-sunken border border-line rounded-md px-3 py-2 text-xs text-ink font-mono focus:outline-none focus:border-pine"
                placeholder="628xxxxxxxxxx"
              />
            </div>
            <div>
              <div className="text-[11px] font-semibold text-ink-muted mb-1">Profil nomor &amp; warm-up anti-ban</div>
              <PilihProfil nilai={form.profil} onPilih={(p) => setForm({ ...form, profil: p })} />
            </div>
          </form>
        )}

        {pairing?.tahap === 'memuat' && (
          <div className="py-10 flex flex-col items-center gap-3 text-xs text-ink-muted" aria-live="polite">
            <Loader2 size={28} className="animate-spin text-pine" />
            Menyiapkan QR dari WhatsApp…
          </div>
        )}

        {pairing?.tahap === 'qr' && pairing.qr && (
          <div className="flex flex-col sm:flex-row items-center gap-5">
            <div className="bg-white p-2.5 rounded-md border border-line shrink-0">
              <img src={pairing.qr} alt="QR untuk menautkan WhatsApp" className="w-52 h-52" />
            </div>
            <div className="space-y-3 text-xs text-ink-soft w-full">
              <ol className="list-decimal pl-4 space-y-1.5 leading-snug">
                <li>Buka WhatsApp di HP yang memegang nomor ini.</li>
                <li>Ketuk menu <b>⋮</b> atau <b>Setelan</b>, lalu <b>Perangkat tertaut</b>.</li>
                <li>Ketuk <b>Tautkan perangkat</b> dan arahkan kamera ke QR.</li>
              </ol>
              <div className="flex items-center gap-2 text-[11px]" aria-live="polite">
                <Loader2 size={12} className="animate-spin text-pine shrink-0" />
                <span>Menunggu dipindai…</span>
                <span className={`ml-auto font-mono tabular-nums px-1.5 py-0.5 rounded-sm border ${sisaQr <= 20 ? 'bg-clay-wash text-clay border-clay-line/60' : 'bg-surface-sunken border-line'}`}>
                  {Math.floor(sisaQr / 60)}:{String(sisaQr % 60).padStart(2, '0')}
                </span>
              </div>
              <p className="text-[11px] text-ink-faint">QR diperbarui otomatis. Dialog ini menutup sendiri begitu nomor tertaut.</p>
            </div>
          </div>
        )}

        {(pairing?.tahap === 'kedaluwarsa' || pairing?.tahap === 'gagal') && (
          <div className="py-6 text-center space-y-2">
            <AlertTriangle size={28} className="mx-auto text-honey" />
            <p className="text-sm font-semibold text-ink">
              {pairing.tahap === 'kedaluwarsa' ? 'Waktu memindai habis' : 'QR tidak bisa dibuat'}
            </p>
            <p className="text-xs text-ink-muted max-w-sm mx-auto">
              {pairing.tahap === 'kedaluwarsa'
                ? 'QR sudah tidak berlaku. Buat QR baru lalu pindai dalam 2 menit.'
                : pairing.pesan || 'Terjadi kesalahan saat menyiapkan QR.'}
            </p>
          </div>
        )}
      </Modal>
    </div>
  );
};
