/**
 * Salin teks ke clipboard.
 *
 * `navigator.clipboard` hanya ada di konteks aman (https atau localhost). Panel
 * dev dibuka lewat http://IP-server, jadi di sana API itu `undefined` dan
 * tombol "Salin" dulu gagal diam-diam. Fallback memakai textarea tersembunyi +
 * `execCommand('copy')`, yang masih didukung semua browser utama.
 *
 * Mengembalikan `true` bila berhasil, supaya pemanggil hanya menampilkan
 * "Tersalin" kalau memang tersalin.
 */
export async function salinTeks(teks: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(teks);
      return true;
    }
  } catch {
    // Izin ditolak dll. — coba cara lama di bawah.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = teks;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
