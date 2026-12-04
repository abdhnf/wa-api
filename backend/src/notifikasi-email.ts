/**
 * Notifikasi email untuk peristiwa akun.
 *
 * Dipisahkan dari password-reset.ts karena peruntukannya berbeda: modul ini
 * mengirim pemberitahuan setelah akun dibuat, bukan tautan pemulihan.
 *
 * ATURAN PENTING: kegagalan kirim email TIDAK BOLEH menggagalkan pendaftaran.
 * Akun sudah terbentuk di database sebelum fungsi ini dipanggil; kalau SMTP
 * sedang mati, pengguna tetap harus bisa masuk. Karena itu semua galat di sini
 * ditelan dan hanya dicatat di log.
 */

import { kirimEmail, konfigurasiLengkap } from './mailer.js';
import { ambilBasisPanel } from './panel-url.js';
import {
  templateRegistrasiBerhasil,
  templateRegistrasiBerhasilTeks,
  templateAntreanTertahan,
  templateAntreanTertahanTeks,
  type DataEmailAntreanTertahan,
} from './mail-templates.js';

export interface HasilKirimNotifikasi {
  terkirim: boolean;
  alasan?: string;
}

/**
 * Kirim email selamat datang setelah pendaftaran berhasil.
 *
 * `butuhNomorWa` menentukan tujuan tombol di email: pendaftar lewat Google
 * diarahkan ke halaman onboarding, pendaftar manual langsung ke dashboard.
 */
export async function kirimEmailRegistrasi(params: {
  email: string;
  nama?: string;
  metode: 'manual' | 'google';
  kuotaBatas: number;
  kuotaPeriode: string;
  butuhNomorWa: boolean;
}): Promise<HasilKirimNotifikasi> {
  const cfg = konfigurasiLengkap();
  if (!cfg) {
    return { terkirim: false, alasan: 'SMTP belum dikonfigurasi' };
  }

  const basis = ambilBasisPanel();
  const tautanPanel = params.butuhNomorWa ? `${basis}/onboarding` : basis;

  const data = {
    namaPenerima: params.nama,
    email: params.email,
    metode: params.metode,
    kuotaBatas: params.kuotaBatas,
    kuotaPeriode: params.kuotaPeriode,
    tautanPanel,
    butuhNomorWa: params.butuhNomorWa,
  };

  try {
    const hasil = await kirimEmail({
      tujuan: params.email,
      subjek: params.butuhNomorWa
        ? 'Akun Anda dibuat — lengkapi nomor WhatsApp'
        : 'Akun Anda berhasil dibuat',
      html: templateRegistrasiBerhasil(data),
      teks: templateRegistrasiBerhasilTeks(data),
    });

    if (!hasil.ok) {
      console.warn(`[registrasi] email selamat datang gagal untuk ${params.email}: ${hasil.pesan}`);
      return { terkirim: false, alasan: hasil.pesan };
    }

    return { terkirim: true };
  } catch (err) {
    // Sengaja tidak dilempar: pendaftaran sudah selesai dan tidak boleh batal
    // hanya karena email gagal.
    const pesan = err instanceof Error ? err.message : String(err);
    console.warn(`[registrasi] email selamat datang error untuk ${params.email}: ${pesan}`);
    return { terkirim: false, alasan: pesan };
  }
}

/**
 * Beri tahu pemilik sesi bahwa antreannya tertahan karena sesi terputus.
 * Sama seperti email registrasi: galat ditelan dan hanya dicatat, karena
 * notifikasi tidak boleh mengganggu jalur antrean.
 */
export async function kirimEmailAntreanTertahan(
  params: { email: string } & Omit<DataEmailAntreanTertahan, 'tautanPanel'>,
): Promise<HasilKirimNotifikasi> {
  if (!konfigurasiLengkap()) {
    return { terkirim: false, alasan: 'SMTP belum dikonfigurasi' };
  }
  const { email, ...data } = params;
  const isi = { ...data, tautanPanel: ambilBasisPanel() };
  try {
    const hasil = await kirimEmail({
      tujuan: email,
      subjek: `${data.menunggu} pesan tertahan: sesi ${data.namaSesi} terputus`,
      html: templateAntreanTertahan(isi),
      teks: templateAntreanTertahanTeks(isi),
    });
    if (!hasil.ok) {
      console.warn(`[antrean-tertahan] email gagal untuk sesi ${data.sessionId}: ${hasil.pesan}`);
      return { terkirim: false, alasan: hasil.pesan };
    }
    return { terkirim: true };
  } catch (err) {
    const pesan = err instanceof Error ? err.message : String(err);
    console.warn(`[antrean-tertahan] email error untuk sesi ${data.sessionId}: ${pesan}`);
    return { terkirim: false, alasan: pesan };
  }
}
