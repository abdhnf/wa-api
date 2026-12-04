/**
 * Email pemberitahuan: antrean pesan tertahan karena sesi WhatsApp terputus.
 *
 * Dikirim sekali per kejadian putus oleh penjaga antrean (session-manager.ts):
 * langsung bila sesi butuh tindakan (logout, reconnect dihentikan), atau
 * setelah 30 menit bila sesi masih mencoba menyambung ulang.
 */
import { WARNA, FONT, escapeHtml, BRAND } from './dasar.js';

export interface DataEmailAntreanTertahan {
  namaPenerima?: string;
  namaSesi: string;
  sessionId: string;
  /** connecting | disconnected | logged_out */
  status: string;
  butuhTindakan: boolean;
  sejak: Date;
  menunggu: number;
  jumlahBroadcast: number;
  tautanPanel: string;
  brand?: string;
}

function keteranganStatus(d: DataEmailAntreanTertahan): { judul: string; isi: string } {
  if (d.status === 'logged_out') {
    return {
      judul: 'Sesi keluar dari WhatsApp',
      isi: 'Perangkat ini dikeluarkan dari WhatsApp (logout). Pindai ulang QR di halaman Sessions supaya antrean bisa dikirim.',
    };
  }
  if (d.butuhTindakan) {
    return {
      judul: 'Sesi berhenti menyambung ulang',
      isi: 'Sistem berhenti mencoba menyambung ulang. Tekan Reconnect di halaman Sessions, atau pindai ulang QR bila diminta.',
    };
  }
  return {
    judul: 'Sesi belum tersambung kembali',
    isi: 'Sistem masih mencoba menyambung ulang. Antrean otomatis lanjut begitu sesi tersambung; periksa ponsel dan koneksi internetnya bila tidak kunjung pulih.',
  };
}

function formatWaktu(d: Date): string {
  return d.toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'short' }) + ' WIB';
}

/** Email antrean tertahan — versi HTML. */
export function templateAntreanTertahan(d: DataEmailAntreanTertahan): string {
  const brand = escapeHtml(d.brand || BRAND.nama);
  const k = keteranganStatus(d);
  const sapaan = d.namaPenerima ? `Halo ${escapeHtml(d.namaPenerima)},` : 'Halo,';
  const broadcast = d.jumlahBroadcast > 0 ? ` dari ${d.jumlahBroadcast} broadcast` : '';

  return `<!DOCTYPE html>
<html lang="id">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Antrean tertahan</title></head>
<body style="margin:0;padding:0;background-color:${WARNA.shell};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${WARNA.shell};">
<tr><td align="center" style="padding:32px 16px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
    <tr>
      <td align="center" style="padding-bottom:20px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td width="48" height="48" align="center" valign="middle"
              style="width:48px;height:48px;background-color:${WARNA.pine};border-radius:6px;color:#ffffff;font-family:${FONT};font-size:18px;font-weight:bold;">WA</td>
          <td style="padding-left:12px;font-family:${FONT};font-size:15px;font-weight:bold;color:${WARNA.ink};">${brand}</td>
        </tr></table>
      </td>
    </tr>
    <tr>
      <td style="background-color:${WARNA.surface};border:1px solid ${WARNA.line};border-radius:6px;padding:32px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
          <tr><td style="font-family:${FONT};font-size:21px;font-weight:bold;color:${WARNA.ink};padding-bottom:6px;">${d.menunggu} pesan tertahan</td></tr>
          <tr><td style="font-family:${FONT};font-size:12px;color:${WARNA.inkMuted};padding-bottom:24px;">Sesi ${escapeHtml(d.namaSesi)} tidak tersambung</td></tr>
          <tr><td style="font-family:${FONT};font-size:14px;line-height:1.65;color:${WARNA.inkSoft};padding-bottom:20px;">
            ${sapaan}<br>
            Sejak ${escapeHtml(formatWaktu(d.sejak))}, sesi <strong>${escapeHtml(d.namaSesi)}</strong> tidak tersambung ke WhatsApp.
            Ada ${d.menunggu} pesan${broadcast} yang menunggu di antrean. Pesan tidak dibuang; semuanya dikirim setelah sesi tersambung lagi.
          </td></tr>
          <tr>
            <td style="background-color:${WARNA.clayWash};border:1px solid ${WARNA.clayLine};border-radius:6px;padding:14px;font-family:${FONT};font-size:13px;line-height:1.6;color:${WARNA.clayDeep};">
              <strong>${escapeHtml(k.judul)}.</strong> ${escapeHtml(k.isi)}
            </td>
          </tr>
          <tr><td style="padding-top:24px;">
            <a href="${escapeHtml(d.tautanPanel)}" style="display:inline-block;background-color:${WARNA.pine};color:#ffffff;text-decoration:none;font-family:${FONT};font-size:14px;font-weight:bold;padding:12px 20px;border-radius:6px;">Buka panel</a>
          </td></tr>
          <tr><td style="font-family:${FONT};font-size:11px;color:${WARNA.inkFaint};padding-top:16px;">ID sesi: ${escapeHtml(d.sessionId)}</td></tr>
        </table>
      </td>
    </tr>
    <tr><td align="center" style="padding-top:20px;font-family:${FONT};font-size:11px;line-height:1.7;color:${WARNA.inkFaint};">
      Email ini dikirim otomatis sekali per kejadian putus. Jangan membalas pesan ini.
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`;
}

/** Email antrean tertahan — versi teks polos. */
export function templateAntreanTertahanTeks(d: DataEmailAntreanTertahan): string {
  const brand = d.brand || BRAND.nama;
  const k = keteranganStatus(d);
  const broadcast = d.jumlahBroadcast > 0 ? ` dari ${d.jumlahBroadcast} broadcast` : '';
  return [
    `${brand} — ${d.menunggu} pesan tertahan`,
    '',
    d.namaPenerima ? `Halo ${d.namaPenerima},` : 'Halo,',
    `Sejak ${formatWaktu(d.sejak)}, sesi ${d.namaSesi} tidak tersambung ke WhatsApp.`,
    `Ada ${d.menunggu} pesan${broadcast} yang menunggu di antrean. Pesan tidak dibuang;`,
    'semuanya dikirim setelah sesi tersambung lagi.',
    '',
    `${k.judul}. ${k.isi}`,
    '',
    `Buka panel: ${d.tautanPanel}`,
    `ID sesi: ${d.sessionId}`,
    '',
    '---',
    'Email ini dikirim otomatis sekali per kejadian putus. Jangan membalas pesan ini.',
    brand,
  ].join('\r\n');
}
