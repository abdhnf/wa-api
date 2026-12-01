/**
 * Tabel antrean pesan bersama untuk Live Monitor dan Command Center.
 *
 * Satu komponen supaya kedua halaman menampilkan kolom, istilah, dan hitung
 * mundur jeda yang sama. Tabel tidak pernah dilipat menjadi kartu: di layar
 * sempit ia digeser ke kanan-kiri dengan lebar minimum yang dijaga.
 */
import React, { useEffect, useState } from 'react';
import { Clock, FileText, Hourglass, Image as ImageIcon, Loader2, MapPin, Users } from 'lucide-react';
import { MessageStatusBadge, JamStatus } from '../lib/messageStatus';
import { STATUS_AKTIF, adaYangBerjalan, type BarisAntrean } from '../lib/antrean';

const STATUS_MENUNGGU = new Set(['queued', 'pending']);
const STATUS_GAGAL = new Set(['failed', 'invalid_number', 'not_registered', 'cancelled']);


/**
 * Jam yang berdetak selama `aktif`. Diperbarui tiap 250 ms supaya bilah
 * progres jeda bergerak halus; angka detiknya tetap dibulatkan per detik.
 */
function useJamBerjalan(aktif: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!aktif) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [aktif]);
  return now;
}

const detik = (ms: number) => `${(ms / 1000).toFixed(1)} dtk`;

const MODE: Record<string, { label: string; Icon: typeof FileText; warna: string }> = {
  text: { label: 'Teks', Icon: FileText, warna: 'text-ink-muted' },
  media: { label: 'Media', Icon: ImageIcon, warna: 'text-sea' },
  location: { label: 'Lokasi', Icon: MapPin, warna: 'text-sea' },
};

/** Kolom Jeda: hitung mundur saat pacing, status kerja saat dikirim, total saat selesai. */
const SelJeda: React.FC<{ row: BarisAntrean; now: number }> = ({ row, now }) => {
  const total = row.jitterDelayMs ?? 0;

  if (row.status === 'pacing') {
    if (total > 0 && row.pacingSince) {
      const sisa = row.pacingSince + total - now;
      if (sisa > 0) {
        const progres = Math.min(100, Math.max(0, ((total - sisa) / total) * 100));
        return (
          <span className="inline-flex items-center gap-2" aria-live="polite">
            <span className="inline-flex items-center gap-1.5 font-mono text-honey-deep font-semibold tabular-nums">
              <Clock size={12} className="animate-spin [animation-duration:2.5s] shrink-0" aria-hidden />
              {String(Math.ceil(sisa / 1000)).padStart(2, '\u2007')} dtk
              <span className="font-normal text-ink-faint">/ {Math.round(total / 1000)}</span>
            </span>
            <span className="h-1 w-6 rounded-full bg-line overflow-hidden shrink-0" aria-hidden>
              <span className="block h-full bg-honey transition-[width] duration-200 ease-linear" style={{ width: `${progres}%` }} />
            </span>
          </span>
        );
      }
    }
    // Jeda selesai tapi status belum berganti: simulasi mengetik / cek akhir.
    return (
      <span className="inline-flex items-center gap-1.5 text-honey-deep">
        <Loader2 size={12} className="animate-spin shrink-0" aria-hidden />
        mengetik…
      </span>
    );
  }

  if (row.status === 'sending') {
    return (
      <span className="inline-flex items-center gap-1.5 text-sea">
        <Loader2 size={12} className="animate-spin shrink-0" aria-hidden />
        mengirim…
      </span>
    );
  }

  if (STATUS_MENUNGGU.has(row.status)) {
    return (
      <span className="inline-flex items-center gap-1.5 text-ink-faint">
        <Hourglass size={12} className="shrink-0" aria-hidden />
        menunggu
      </span>
    );
  }

  return <span className="font-mono text-ink-faint">{total > 0 ? detik(total) : '-'}</span>;
};

interface QueueTableProps {
  rows: BarisAntrean[];
  /** serverNow - Date.now() saat data diterima; menyelaraskan hitung mundur dengan jam server. */
  serverOffsetMs?: number;
  /** Diisi = tampilkan kolom Sesi (Command Center). */
  sesi?: (sessionId: string) => { name?: string; phone?: string } | undefined;
  /** Klik chip batch, mis. untuk memfilter tabel ke batch itu. */
  onBatchClick?: (batchId: string) => void;
  /** Isi kolom Aksi per baris. */
  aksi?: (row: BarisAntrean) => React.ReactNode;
  aksiLabel?: string;
  kosong: React.ReactNode;
}

const tanggal = new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'short', year: '2-digit' });
const jamMenit = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' });
const lengkap = new Intl.DateTimeFormat('id-ID', { dateStyle: 'full', timeStyle: 'medium' });

/** Status + jam kejadiannya dalam satu baris; badge selebar teksnya. */
const SelStatus: React.FC<{ row: BarisAntrean }> = ({ row }) => (
  <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
    <MessageStatusBadge status={row.status} iconSize={12} statusTimes={row.statusTimes} />
    <JamStatus status={row.status} statusTimes={row.statusTimes} className="tabular-nums" />
  </span>
);

export const QueueTable: React.FC<QueueTableProps> = ({ rows, serverOffsetMs = 0, sesi, onBatchClick, aksi, aksiLabel = 'Aksi', kosong }) => {
  const now = useJamBerjalan(adaYangBerjalan(rows)) + serverOffsetMs;

  if (rows.length === 0) return <div className="p-10 text-center text-xs text-ink-faint">{kosong}</div>;

  const px = sesi ? 'px-2.5' : 'px-3';
  const th = `${px} py-2.5 font-semibold`;
  // Semua sel satu baris dan rata tengah vertikal: tinggi baris seragam.
  const td = `${px} py-2.5 align-middle whitespace-nowrap`;
  const chip = 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] leading-none h-5';

  return (
    <div className="overflow-x-auto overscroll-x-contain">
      <table className={`w-full text-left text-xs ${sesi ? 'min-w-[1000px]' : 'min-w-[880px]'}`}>
        <thead className="bg-surface-sunken text-ink-muted text-[11px] whitespace-nowrap border-b border-line">
          <tr>
            <th className={th}>Masuk antrean</th>
            {sesi && <th className={th}>Sesi</th>}
            <th className={th}>Tujuan</th>
            <th className={th}>Jenis</th>
            <th className={th}>Isi pesan</th>
            <th className={th} title="Jeda acak anti-ban sebelum pesan dikirim">Jeda</th>
            <th className={th}>Status</th>
            {aksi && <th className={`${th} text-right`}>{aksiLabel}</th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-line/70">
          {rows.map((r) => {
            const d = r.timestamp ? new Date(r.timestamp) : null;
            const mode = MODE[r.mode] ?? { label: r.mode, Icon: FileText, warna: 'text-ink-muted' };
            const isi = r.text || r.caption || r.name || r.fileName || (r.mode === 'media' ? '(media)' : '-');
            const s = sesi?.(r.sessionId);
            const aktif = STATUS_AKTIF.has(r.status);
            const galat = r.errorDetail && STATUS_GAGAL.has(r.status) ? r.errorDetail : null;
            // Kolom Sesi memakan tempat; isi pesan dipersempit supaya Status & Aksi tetap terlihat.
            const lebarIsi = sesi ? 'max-w-[104px] 2xl:max-w-[280px]' : 'max-w-[176px] 2xl:max-w-[340px]';
            return (
              <tr key={r.id} className={`transition-colors ${aktif ? 'bg-honey-wash/25' : 'hover:bg-surface-alt/40'}`}>
                <td className={`${td} text-ink-soft`}>
                  {d ? (
                    <span className="tabular-nums" title={lengkap.format(d)}>
                      {tanggal.format(d)}
                      <span className="ml-1 font-mono text-[11px] text-ink-faint">{jamMenit.format(d)}</span>
                    </span>
                  ) : '-'}
                </td>
                {sesi && (
                  <td className={td}>
                    <span className="block max-w-[84px] truncate font-semibold text-ink" title={s?.phone ? `${s.name} (+${s.phone})` : (s?.name || r.sessionId)}>
                      {s?.name || r.sessionId}
                    </span>
                  </td>
                )}
                <td className={`${td} font-mono text-[11px] text-ink tabular-nums`}>+{r.to}</td>
                <td className={td}>
                  <span className="inline-flex items-center gap-1">
                    <span className={`${chip} bg-surface-sunken border-line text-ink-soft`}>
                      <mode.Icon size={11} className={mode.warna} /> {mode.label}
                    </span>
                    {r.batchId && (
                      onBatchClick ? (
                        <button
                          type="button"
                          onClick={() => onBatchClick(r.batchId!)}
                          title={`Tampilkan hanya batch ${r.batchId}`}
                          className={`${chip} bg-clay-wash/60 border-clay-line/50 text-clay-deep font-mono hover:border-clay cursor-pointer transition`}
                        >
                          <Users size={10} className="shrink-0" />
                          <span className="max-w-[44px] truncate">{r.batchId}</span>
                        </button>
                      ) : (
                        <span title={`Batch ${r.batchId}`} className={`${chip} bg-clay-wash/60 border-clay-line/50 text-clay-deep`}>
                          <Users size={10} /> Massal
                        </span>
                      )
                    )}
                  </span>
                </td>
                <td className={td}>
                  <span className={`block ${lebarIsi} truncate text-ink-muted`} title={galat ? `${isi}\n\n${galat}` : isi}>{isi}</span>
                  {galat && (
                    <span className={`block ${lebarIsi} truncate text-[10px] text-clay leading-tight`} title={galat}>{galat}</span>
                  )}
                </td>
                <td className={td}><SelJeda row={r} now={now} /></td>
                <td className={td}><SelStatus row={r} /></td>
                {aksi && <td className={`${td} text-right`}>{aksi(r)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
