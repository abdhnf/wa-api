import React, { useState, useEffect } from 'react';
import { Smartphone, Lock, Check, Copy, AlertCircle, RefreshCw, KeyRound, ExternalLink, ShieldCheck, Sparkles, RotateCcw, CheckCircle2 } from 'lucide-react';
import { apiSetBlastPin, apiGetBlastLaunchUrl, apiRegenerateBlastLaunchUrl, apiGetSettings } from '../api';
import { ConfirmDialog } from './ui/Modal';
import { salinTeks } from '../lib/salin';

interface BlastAccessModalProps {
  isOpen?: boolean;
  onClose: () => void;
  user?: any;
  userHasPin?: boolean;
  onUserUpdated?: () => void;
}

export const BlastAccessModal: React.FC<BlastAccessModalProps> = ({
  isOpen = true,
  onClose,
  user,
  userHasPin,
  onUserUpdated,
}) => {
  const effectiveHasPin = userHasPin ?? user?.hasBlastPin ?? false;
  const [hasPin, setHasPin] = useState(effectiveHasPin);
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [isSavingPin, setIsSavingPin] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinSuccess, setPinSuccess] = useState<string | null>(null);

  const [launchUrl, setLaunchUrl] = useState<string | null>(null);
  /**
   * Host dashboard blast, diambil dari `blast_dashboard_url` di Settings —
   * bukan konstanta di kode. Sebelumnya nilai ini di-hardcode, sehingga panel
   * menampilkan host yang salah begitu operator mengganti URL di Settings.
   * Prioritas: host dari launchUrl (sumber paling akurat, karena backend yang
   * menyusunnya), fallback ke pengaturan.
   */
  const [blastHost, setBlastHost] = useState<string | null>(null);
  const [isLoadingLaunch, setIsLoadingLaunch] = useState(false);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [regenerateSuccess, setRegenerateSuccess] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  /** Form PIN dibuka untuk MENGGANTI PIN yang sudah ada (bukan memasang pertama kali). */
  const [gantiPin, setGantiPin] = useState(false);
  const [konfirmasiRegenerate, setKonfirmasiRegenerate] = useState(false);
  const isAdmin = user?.role === 'admin';
  const formPinTampil = !hasPin || gantiPin;

  useEffect(() => {
    if (isOpen && (userHasPin !== undefined || user?.hasBlastPin !== undefined)) {
      setHasPin(userHasPin ?? user?.hasBlastPin ?? false);
    }
    // Bersihkan pesan lama saat modal dibuka/ditutup supaya konfirmasi dari
    // sesi sebelumnya tidak ikut tampil lagi.
    if (!isOpen) {
      setGantiPin(false);
      setPin('');
      setConfirmPin('');
      setPinSuccess(null);
      setPinError(null);
      setRegenerateSuccess(null);
    }
  }, [isOpen, userHasPin, user?.hasBlastPin]);

  // Escape menutup modal, kecuali saat dialog konfirmasi di atasnya terbuka
  // (dialog itu menangani Escape-nya sendiri).
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !konfirmasiRegenerate) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isOpen, konfirmasiRegenerate, onClose]);

  useEffect(() => {
    if (isOpen && hasPin) {
      loadLaunchLink();
    }
  }, [isOpen, hasPin]);

  /**
   * Isi host yang ditampilkan di footer. Diambil dari `blast_dashboard_url`
   * di Settings supaya tidak lagi hardcode — kalau operator memindahkan
   * dashboard ke domain lain, footer ikut berubah.
   *
   * Kalau pengaturan gagal diambil, fallback ke host dari launchUrl (yang
   * disusun backend dari pengaturan yang sama).
   */
  useEffect(() => {
    // `/settings` khusus admin; untuk pengguna lain host diambil dari launchUrl.
    // Dulu dipanggil untuk semua orang dan selalu berakhir 403.
    if (!isOpen || !isAdmin) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await apiGetSettings();
        const configured: string | undefined = res?.settings?.blastDashboardUrl;
        if (!cancelled && configured) {
          setBlastHost(configured.replace(/^https?:\/\//, '').replace(/\/$/, ''));
        }
      } catch {
        // Pengaturan hanya informasi tambahan; jangan ganggu modal.
      }
    })();
    return () => { cancelled = true; };
  }, [isOpen, isAdmin]);

  // launchUrl adalah sumber paling akurat (backend menyusunnya dari pengaturan
  // yang sama), jadi ia menimpa nilai dari /settings bila berbeda.
  useEffect(() => {
    if (!launchUrl) return;
    try {
      const u = new URL(launchUrl);
      setBlastHost(u.host);
    } catch {
      // URL tidak valid — biarkan nilai sebelumnya.
    }
  }, [launchUrl]);

  const handleSavePin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError(null);
    setPinSuccess(null);

    if (!/^\d{6}$/.test(pin)) {
      setPinError('PIN wajib terdiri dari tepat 6 digit angka.');
      return;
    }

    if (pin !== confirmPin) {
      setPinError('Konfirmasi PIN tidak cocok dengan PIN yang dimasukkan.');
      return;
    }

    setIsSavingPin(true);
    try {
      const res = await apiSetBlastPin(pin);
      if (res && res.success) {
        setHasPin(true);
        setPinSuccess(gantiPin ? 'PIN baru berhasil disimpan. Gunakan PIN ini saat membuka dashboard.' : 'PIN keamanan Blast berhasil disimpan!');
        setGantiPin(false);
        setPin('');
        setConfirmPin('');
        if (onUserUpdated) onUserUpdated();
        loadLaunchLink();
      } else {
        setPinError(res?.error || 'Gagal menyimpan PIN keamanan.');
      }
    } catch (err: any) {
      setPinError(err.message || 'Terjadi kesalahan sistem saat menyimpan PIN.');
    } finally {
      setIsSavingPin(false);
    }
  };

  const loadLaunchLink = async () => {
    setIsLoadingLaunch(true);
    setLaunchError(null);
    try {
      const res = await apiGetBlastLaunchUrl();
      if (res && res.success && res.launchUrl) {
        setLaunchUrl(res.launchUrl);
      } else {
        setLaunchError(res?.error || 'Gagal mengambil URL akses peluncuran blast.');
      }
    } catch (err: any) {
      setLaunchError(err.message || 'Koneksi ke backend gateway bermasalah.');
    } finally {
      setIsLoadingLaunch(false);
    }
  };

  const handleRegenerateLink = async () => {
    setKonfirmasiRegenerate(false);
    setIsRegenerating(true);
    setLaunchError(null);
    setRegenerateSuccess(null);
    try {
      const res = await apiRegenerateBlastLaunchUrl();
      if (res && res.success && res.launchUrl) {
        setLaunchUrl(res.launchUrl);
        setRegenerateSuccess('Link akses berhasil diperbarui!');
        setTimeout(() => setRegenerateSuccess(null), 3500);
      } else {
        setLaunchError(res?.error || 'Gagal memperbarui URL akses.');
      }
    } catch (err: any) {
      setLaunchError(err.message || 'Terjadi kesalahan saat memperbarui link.');
    } finally {
      setIsRegenerating(false);
    }
  };

  const handleCopyLink = async () => {
    if (!launchUrl) return;
    if (!(await salinTeks(launchUrl))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 animate-in fade-in duration-150">
      {/* Backdrop */}
      <div 
        className="fixed inset-0 bg-ink/80 backdrop-blur-xs"
        onClick={onClose}
      />

      {/* Modal Content */}
      <div role="dialog" aria-modal="true" aria-labelledby="blast-modal-judul" className="relative w-full max-w-lg max-h-[calc(100dvh-1.5rem)] overflow-y-auto bg-surface border border-line rounded-md p-5 sm:p-6 space-y-5 z-10 animate-in zoom-in-95 duration-150">
        
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-line">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-md flex items-center justify-center bg-sea-wash/80 border border-sea-line/60 text-sea shadow-blue-950/50">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <h3 id="blast-modal-judul" className="text-base font-bold text-ink">Akses WhatsApp Blast Dashboard</h3>
              <p className="text-xs text-ink-muted">
                Link akses terpadu berlaku seterusnya &amp; diproteksi PIN
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            aria-label="Tutup"
            className="p-1.5 text-ink-muted hover:text-ink rounded-md hover:bg-surface-alt transition cursor-pointer"
          >
            ✕
          </button>
        </div>

        {/* Section 1: Cek Status PIN Keamanan */}
        {formPinTampil ? (
          <div className="bg-honey-wash/30 border border-honey-line/40 rounded-md p-4 space-y-3">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="w-5 h-5 text-honey shrink-0 mt-0.5" />
              <div>
                <h4 className="text-xs font-bold text-honey-deep">{gantiPin ? 'Ganti PIN Keamanan' : 'Belum Mengatur PIN Keamanan'}</h4>
                <p className="text-[11px] text-honey-deep/80 mt-0.5">
                  {gantiPin
                    ? 'PIN baru langsung berlaku. Link akses tetap sama; browser yang sudah masuk tidak perlu memasukkan PIN lagi.'
                    : 'Buat PIN 6 angka terlebih dahulu. PIN ini diminta setiap kali link dibuka di browser baru.'}
                </p>
              </div>
            </div>

            <form onSubmit={handleSavePin} className="space-y-3 pt-2">
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] text-ink-muted font-medium block mb-1">
                    Buat PIN (6 Angka)
                  </label>
                  <input
                    type="password"
                    maxLength={6}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    placeholder="6 angka"
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                    className="w-full bg-surface-sunken border border-line rounded-md px-3 py-2 text-center text-sm font-mono text-ink tracking-widest focus:outline-hidden focus:border-sea-line"
                    required
                  />
                </div>
                <div>
                  <label className="text-[11px] text-ink-muted font-medium block mb-1">
                    Ulangi PIN
                  </label>
                  <input
                    type="password"
                    maxLength={6}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    placeholder="Konfirmasi"
                    value={confirmPin}
                    onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, ''))}
                    className="w-full bg-surface-sunken border border-line rounded-md px-3 py-2 text-center text-sm font-mono text-ink tracking-widest focus:outline-hidden focus:border-sea-line"
                    required
                  />
                </div>
              </div>

              {pinError && (
                <p className="text-xs text-clay flex items-center gap-1">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{pinError}</span>
                </p>
              )}

              <div className="flex gap-2">
              {gantiPin && (
                <button
                  type="button"
                  onClick={() => { setGantiPin(false); setPin(''); setConfirmPin(''); setPinError(null); }}
                  className="px-4 py-2.5 bg-surface border border-line hover:bg-surface-alt text-ink rounded-md text-xs font-semibold transition cursor-pointer"
                >
                  Batal
                </button>
              )}
              <button
                type="submit"
                disabled={isSavingPin || pin.length !== 6 || confirmPin.length !== 6}
                className="flex-1 py-2.5 bg-sea hover:bg-sea-soft disabled:opacity-50 text-surface font-semibold rounded-md text-xs transition flex items-center justify-center gap-2 cursor-pointer"
              >
                <Lock className="w-4 h-4" />
                <span>{isSavingPin ? 'Menyimpan PIN...' : gantiPin ? 'Simpan PIN Baru' : 'Simpan PIN & Ambil Link Akses'}</span>
              </button>
              </div>
            </form>
          </div>
        ) : (
          <div className="bg-pine-wash/30 border border-pine-line/40 rounded-md p-3.5 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="w-5 h-5 text-pine shrink-0" />
              <div>
                <span className="text-xs font-bold text-pine-deep block">PIN Keamanan Aktif</span>
                <span className="text-[11px] text-ink-muted">Dashboard diproteksi dengan 6-digit PIN Anda</span>
              </div>
            </div>
            <button
              onClick={() => { setGantiPin(true); setPinSuccess(null); setPinError(null); }}
              className="text-[11px] text-ink-muted hover:text-ink px-2.5 py-1 rounded-md hover:bg-surface-alt transition cursor-pointer"
            >
              Ganti PIN
            </button>
          </div>
        )}

        {/* Konfirmasi simpan PIN: ditampilkan di sini karena setelah berhasil
            form langsung berganti menjadi kartu "PIN Keamanan Aktif", sehingga
            pesan di dalam form tidak akan pernah sempat terlihat. */}
        {pinSuccess && (
          <div className="bg-pine-wash/40 border border-pine-line/50 rounded-md px-3.5 py-2.5 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-pine shrink-0" />
            <span className="text-xs text-pine-deep">{pinSuccess}</span>
          </div>
        )}

        {/* Section 2: Link Akses Unik (Persistent Launch Link) */}
        {hasPin && !gantiPin && (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="text-ink font-medium flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-sea" />
                <span>Link Akses WhatsApp Blast</span>
              </span>
              <span className="text-[11px] text-pine font-semibold px-2 py-0.5 rounded-sm bg-pine-wash border border-pine-line/60">
                Berlaku Seterusnya
              </span>
            </div>

            {isLoadingLaunch ? (
              <div className="p-4 bg-surface-sunken border border-line rounded-md flex items-center justify-center gap-2 text-xs text-ink-muted">
                <RefreshCw className="w-4 h-4 animate-spin text-sea" />
                <span>Memuat link akses WhatsApp Blast...</span>
              </div>
            ) : launchError ? (
              <div className="p-3 bg-clay-wash/40 border border-clay-line/50 rounded-md text-xs text-clay-deep flex items-center justify-between">
                <span>{launchError}</span>
                <button
                  onClick={loadLaunchLink}
                  className="px-2.5 py-1 bg-clay text-surface hover:opacity-90 rounded-md text-[11px] font-semibold cursor-pointer shrink-0 ml-2"
                >
                  Coba Lagi
                </button>
              </div>
            ) : launchUrl ? (
              <div className="space-y-2.5">
                <div className="flex items-center gap-2 p-2 bg-surface-sunken border border-line rounded-md">
                  <div className="flex-1 px-2.5 font-mono text-xs text-ink truncate select-all">
                    {launchUrl}
                  </div>
                  
                  {/* Tombol Copy */}
                  <button
                    onClick={handleCopyLink}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition cursor-pointer shrink-0 ${
                      copied
                        ? 'bg-pine text-surface'
                        : 'bg-surface-alt hover:bg-surface-alt text-ink'
                    }`}
                  >
                    {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copied ? 'Tersalin' : 'Salin'}</span>
                  </button>
                </div>

                {regenerateSuccess && (
                  <p className="text-xs text-pine font-medium flex items-center gap-1">
                    <Check className="w-3.5 h-3.5" />
                    <span>{regenerateSuccess}</span>
                  </p>
                )}

                <div className="flex items-center gap-2 pt-1">
                  {/* Tombol Langsung Buka Dashboard */}
                  <a
                    href={launchUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex-1 py-2.5 bg-sea hover:bg-sea-soft text-surface font-bold rounded-md text-xs transition shadow-blue-900/30 flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <span>Buka Blast Dashboard</span>
                    <ExternalLink className="w-4 h-4" />
                  </a>

                  {/* Tombol Generate Ulang */}
                  <button
                    type="button"
                    onClick={() => setKonfirmasiRegenerate(true)}
                    disabled={isRegenerating}
                    title="Generate ulang jika link bocor atau ingin membatalkan akses lama"
                    className="px-3 py-2.5 bg-surface-alt hover:bg-surface-alt text-ink text-xs font-medium rounded-md border border-line transition flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <RotateCcw className={`w-3.5 h-3.5 ${isRegenerating ? 'animate-spin' : ''}`} />
                    <span>{isRegenerating ? 'Memperbarui...' : 'Generate Ulang'}</span>
                  </button>
                </div>
              </div>
            ) : null}

            <p className="text-[11px] text-ink-muted leading-relaxed">
              <strong>Cara kerja:</strong> simpan atau bookmark link di atas; link berlaku sampai Anda membuat ulang. Saat dibuka di browser baru, dashboard meminta PIN 6 angka. Jika link bocor, klik <strong>Generate Ulang</strong> agar link lama tidak bisa dipakai lagi. Browser yang sudah terlanjur masuk tetap masuk sampai keluar dari dashboard; untuk memutus akses itu juga, rotasi API key Anda di menu <strong>API Key</strong>.
            </p>
          </div>
        )}

        {/* Footer */}
        <div className="pt-2 border-t border-line flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-xs text-ink-muted min-w-0">
            {blastHost && (
              <>
                <KeyRound className="w-3.5 h-3.5 text-sea shrink-0" />
                <span className="truncate">
                  Host: <code className="text-ink font-mono">{blastHost}</code>
                </span>
              </>
            )}
          </div>
          
          <button
            onClick={onClose}
            className="px-4 py-2 bg-surface-alt hover:bg-surface-alt text-ink rounded-md text-xs font-semibold transition cursor-pointer"
          >
            Tutup
          </button>
        </div>

      </div>

      <ConfirmDialog
        open={konfirmasiRegenerate}
        title="Buat ulang link akses?"
        message="Link yang lama langsung tidak berlaku. Siapa pun yang memakai link lama harus menerima link baru dari Anda."
        confirmLabel="Ya, buat ulang"
        variant="warning"
        onConfirm={handleRegenerateLink}
        onCancel={() => setKonfirmasiRegenerate(false)}
      />
    </div>
  );
};