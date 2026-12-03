import { MS } from './03-util.js';

/**
 * Anggaran kontak baru per sesi.
 *
 * Faktor yang paling ditekankan whitepaper WhatsApp ("Stopping Abuse", 2019)
 * dan panduan vendor adalah BERAPA BANYAK PENERIMA yang belum pernah
 * berinteraksi dengan kita, bukan total pesan. Guard lama hanya membatasi
 * total pesan per menit/jam/hari, sehingga blast ke 1.000 nomor asing dan
 * 1.000 balasan ke pelanggan diperlakukan sama.
 *
 * Klasifikasi penerima, diperiksa berurutan:
 * 1. "dikenal (inbox)"   = pernah mengirim pesan ke sesi ini.
 * 2. "dikenal (tctoken)" = server WhatsApp memberi token kontak tepercaya
 *                          (trusted contact token) untuk nomor ini, mis. dari
 *                          percakapan di HP sebelum sesi ditautkan. Pernah KITA
 *                          kirimi saja tidak memberi token.
 *    Keduanya tidak memakai anggaran kontak baru.
 * 3a. "riwayat"          = pernah kita kirimi dan berstatus delivered/read dalam
 *                          90 hari. Membuktikan nomor aktif, BUKAN bahwa penerima
 *                          mengenal kita, jadi tidak bebas: batas ×3 seperti
 *                          batch bertanda `longgar`, ikut dicabut bersama
 *                          kelonggaran, dan tidak masuk sampel rasio balasan.
 * 3b. "ditandai"         = belum dikenal sistem, tetapi batch-nya ditandai user
 *                          "penerima sudah mengenal nomor ini" (`optIn`).
 *                          Mode sesi: `longgar` = batas ×3, `batasUmum` = tidak
 *                          memakai anggaran (hanya batas umum sesi).
 * 4. "kontak baru"       = selain di atas; batas dasar.
 *
 * Semua kontak baru (ditandai atau tidak) masuk SATU wadah pemakaian 24 jam.
 * Yang berbeda hanya batas yang berlaku untuk pesan itu. Satu nomor dihitung
 * sekali per 24 jam, walau dikirimi beberapa pesan.
 *
 * Kelonggaran tanda dicabut (pesan bertanda diperlakukan seperti kontak baru
 * biasa) selama 24 jam setelah sanksi 463/475, dan selama rasio balasan
 * sedang memotong anggaran. Penghentian total (lonjakan blokir, nomor awal
 * warm-up) berlaku untuk semua kontak baru, bertanda atau tidak.
 *
 * Anggaran = batas preset × faktor umur nomor × faktor reputasi × faktor blokir.
 * Kontak baru yang membalas dalam 72 jam mengembalikan kreditnya, jadi kampanye
 * yang ditanggapi baik tumbuh sendiri. Lihat docs/rancangan-penguatan-antiban.md §4.
 */

export interface KontakBaruConfig {
  enabled?: boolean;
  /** Batas kontak baru per 24 jam sebelum dikali faktor. */
  maxPerHari?: number;
  /** Batas kontak baru per jam sebelum dikali faktor. */
  maxPerJam?: number;
  /** Rasio balasan kontak baru (dikirimi 1-7 hari lalu) yang dianggap sehat. */
  minRasioBalasan?: number;
  /** false = rasio rendah hanya diperingatkan, anggaran tidak dipotong. */
  rasioMenahan?: boolean;
  /** Kenaikan jumlah kontak yang memblokir kita dalam 24 jam yang menghentikan kontak baru. */
  ambangBlokir?: number;
  /** Jumlah kontak baru minimal (dikirimi 1-7 hari lalu) sebelum rasio balasan dinilai. */
  minSampelRasio?: number;
}

export const DEFAULT_KONTAK_BARU_CONFIG: Required<KontakBaruConfig> = {
  enabled: true,
  maxPerHari: 80,
  maxPerJam: 15,
  minRasioBalasan: 0.1,
  rasioMenahan: true,
  ambangBlokir: 5,
  minSampelRasio: 20,
};

/** Pengali batas kontak baru untuk batch bertanda pada mode `longgar`. */
export const KALI_DITANDAI = 3;
/** Mode perlakuan batch yang ditandai "penerima sudah mengenal nomor ini". */
export type ModeKontakDitandai = 'longgar' | 'batasUmum';
export const MODE_KONTAK_DITANDAI_BAWAAN: ModeKontakDitandai = 'longgar';
/** Lama kelonggaran tanda dicabut setelah sanksi 463/475. */
const LAMA_CABUT_KELONGGARAN_MS = MS.DAY;
/** Hasil "tidak punya tctoken" disimpan sebentar agar tidak dicek ulang tiap pesan. */
const CACHE_TANPA_TOKEN_MS = 15 * MS.MIN;

export type SumberDikenal = 'inbox' | 'tctoken';
export type KategoriPenerima = SumberDikenal | 'riwayat' | 'ditandai' | 'baru';
/** Lama riwayat delivered/read yang dihitung (harus sama dengan HARI_RIWAYAT_KIRIM di db/pesan.ts). */
export const JENDELA_RIWAYAT_MS = 90 * MS.DAY;

const JENDELA_KREDIT_MS = 72 * MS.HOUR;
/** Kontak baru baru dinilai untuk rasio balasan setelah diberi waktu membalas. */
const MASA_TUNGGU_BALASAN_MS = MS.DAY;
const JENDELA_REPUTASI_MS = 7 * MS.DAY;
const LAMA_STOP_BLOKIR_MS = MS.DAY;

interface CatatanKirim {
  nomor: string;
  pada: number;
  dibalasPada?: number;
  /** Penerima berriwayat kirim: tidak dinilai untuk rasio balasan kontak baru. */
  riwayat?: boolean;
}

export interface KonteksKontakBaru {
  /** 0..1 dari WarmUp: nomor muda mendapat anggaran lebih kecil. */
  faktorUmur: number;
  /** Sisa ms sampai hari warm-up berikutnya, untuk jadwal lanjut otomatis. */
  msKeHariBerikut: number;
  /** Batas pengganti (mis. batch broadcast tanpa opt-in). */
  batas?: { maxPerHari: number; maxPerJam: number };
  /** Batch ditandai user: "penerima sudah mengenal nomor ini". */
  ditandai?: boolean;
  /** Mode perlakuan batch bertanda (setelan sesi). */
  modeDitandai?: ModeKontakDitandai;
  /**
   * Bypass darurat berlaku untuk pesan ini (sudah dicek cakupan & waktunya
   * oleh pemanggil). Melewati kuota per jam/hari dan potongan rasio balasan,
   * TIDAK melewati penghentian total (lonjakan blokir, awal warm-up) maupun
   * pembatasan resmi WhatsApp 463/475.
   */
  bypass?: boolean;
}

export interface FaktorAnggaran {
  umur: number;
  reputasi: number;
  blokir: number;
  rasioBalasan: number | null;
  sampel: number;
  peringatan: string | null;
}

export class KontakBaruGuard {
  private config: Required<KontakBaruConfig>;
  private dikenal = new Set<string>();
  /** Nomor ber-tctoken aktif → berlaku sampai (ms). Tidak disimpan: dicek ulang dari Baileys. */
  private dikenalToken = new Map<string, number>();
  /** Nomor yang terakhir dicek tidak punya tctoken → kapan dicek. */
  private tanpaToken = new Map<string, number>();
  private kelonggaranDicabutSampai: number | null = null;
  /** Nomor berriwayat delivered/read → waktu kirim terakhir (ms). Diisi dari DB oleh pemanggil. */
  private riwayat = new Map<string, number>();
  /** Nomor yang terakhir dicek tidak berriwayat → kapan dicek. */
  private tanpaRiwayat = new Map<string, number>();
  private kirim: CatatanKirim[] = [];
  private riwayatBlokir: { pada: number; jumlah: number }[] = [];
  private blokirStopSampai: number | null = null;
  private sanksi: { pada: number; kode: string }[] = [];

  constructor(config: KontakBaruConfig = {}) {
    this.config = { ...DEFAULT_KONTAK_BARU_CONFIG, ...config };
  }

  isDikenal(nomor: string): boolean {
    return this.sumberDikenal(nomor) !== null;
  }

  /** Dari mana nomor ini dikenal; null = belum dikenal sistem. */
  sumberDikenal(nomor: string, now = Date.now()): SumberDikenal | null {
    if (this.dikenal.has(nomor)) return 'inbox';
    const sampai = this.dikenalToken.get(nomor);
    if (sampai !== undefined) {
      if (sampai > now) return 'tctoken';
      this.dikenalToken.delete(nomor);
    }
    return null;
  }

  /** Perlu menanyakan tctoken ke engine: belum dikenal dan belum dicek baru-baru ini. */
  perluCekToken(nomor: string, now = Date.now()): boolean {
    if (this.sumberDikenal(nomor, now)) return false;
    const dicek = this.tanpaToken.get(nomor);
    return dicek === undefined || now - dicek >= CACHE_TANPA_TOKEN_MS;
  }

  /** Simpan hasil cek tctoken. `berlakuSampai` null = tidak punya token aktif. */
  catatToken(nomor: string, berlakuSampai: number | null, now = Date.now()): void {
    if (!nomor) return;
    if (berlakuSampai !== null && berlakuSampai > now) {
      this.dikenalToken.set(nomor, berlakuSampai);
      this.tanpaToken.delete(nomor);
    } else {
      this.dikenalToken.delete(nomor);
      this.tanpaToken.set(nomor, now);
      if (this.tanpaToken.size > 20_000) {
        for (const [n, t] of this.tanpaToken) if (now - t >= CACHE_TANPA_TOKEN_MS) this.tanpaToken.delete(n);
      }
    }
  }

  /** Pernah kita kirimi dan delivered/read dalam 90 hari. */
  adaRiwayat(nomor: string, now = Date.now()): boolean {
    const t = this.riwayat.get(nomor);
    return t !== undefined && now - t < JENDELA_RIWAYAT_MS;
  }

  /** Perlu menanyakan riwayat ke DB: belum dikenal, belum berriwayat, belum dicek baru-baru ini. */
  perluCekRiwayat(nomor: string, now = Date.now()): boolean {
    if (this.sumberDikenal(nomor, now) || this.adaRiwayat(nomor, now)) return false;
    const dicek = this.tanpaRiwayat.get(nomor);
    return dicek === undefined || now - dicek >= CACHE_TANPA_TOKEN_MS;
  }

  /** Simpan hasil cek riwayat. `terakhir` null = tidak ada kiriman delivered/read dalam 90 hari. */
  catatRiwayat(nomor: string, terakhir: number | null, now = Date.now()): void {
    if (!nomor) return;
    if (terakhir !== null && now - terakhir < JENDELA_RIWAYAT_MS) {
      this.riwayat.set(nomor, terakhir);
      this.tanpaRiwayat.delete(nomor);
    } else {
      this.riwayat.delete(nomor);
      this.tanpaRiwayat.set(nomor, now);
      if (this.tanpaRiwayat.size > 20_000) {
        for (const [n, t] of this.tanpaRiwayat) if (now - t >= CACHE_TANPA_TOKEN_MS) this.tanpaRiwayat.delete(n);
      }
    }
  }

  /**
   * Kelonggaran batch bertanda berlaku? Tidak bila baru kena 463/475 atau
   * rasio balasan sedang memotong anggaran.
   */
  statusKelonggaran(faktor: FaktorAnggaran, now = Date.now()): { aktif: boolean; alasan: string | null; dicabutSampai: number | null } {
    const dicabutSampai = this.kelonggaranDicabutSampai && this.kelonggaranDicabutSampai > now ? this.kelonggaranDicabutSampai : null;
    if (dicabutSampai) return { aktif: false, alasan: 'Kelonggaran dicabut 24 jam: WhatsApp membatasi kontak baru (463/475)', dicabutSampai };
    if (faktor.reputasi < 1) return { aktif: false, alasan: 'Kelonggaran dicabut: rasio balasan kontak baru rendah', dicabutSampai: null };
    return { aktif: true, alasan: null, dicabutSampai: null };
  }

  /** Nomor ini mengirim pesan ke kita: jadi dikenal, dan kredit kontak barunya kembali. */
  tandaiDikenal(nomor: string): void {
    if (!nomor) return;
    this.dikenal.add(nomor);
    const now = Date.now();
    for (const c of this.kirim) {
      if (c.nomor === nomor && !c.dibalasPada && now - c.pada <= JENDELA_REPUTASI_MS) c.dibalasPada = now;
    }
  }

  /** Muat kontak dikenal dari riwayat inbox saat sesi dimuat. */
  muatDikenal(nomor: Iterable<string>): void {
    for (const n of nomor) if (n) this.dikenal.add(n);
  }

  /** Catat pengiriman. Hanya kontak baru yang belum dihitung dalam 24 jam yang memakai anggaran. */
  catatTerkirim(nomor: string): void {
    if (this.isDikenal(nomor)) return;
    const now = Date.now();
    this.bersihkan(now);
    if (this.kirim.some((c) => c.nomor === nomor && now - c.pada < MS.DAY)) return;
    this.kirim.push({ nomor, pada: now, ...(this.adaRiwayat(nomor, now) ? { riwayat: true } : {}) });
  }

  /** Jumlah terbaru kontak yang memblokir sesi ini. Lonjakan menghentikan kontak baru 24 jam. */
  catatJumlahBlokir(jumlah: number): { lonjakan: boolean; kenaikan: number } {
    if (!Number.isFinite(jumlah) || jumlah < 0) return { lonjakan: false, kenaikan: 0 };
    const now = Date.now();
    this.riwayatBlokir = this.riwayatBlokir.filter((r) => now - r.pada < MS.DAY);
    this.riwayatBlokir.push({ pada: now, jumlah });
    const kenaikan = jumlah - Math.min(...this.riwayatBlokir.map((r) => r.jumlah));
    const sudahStop = this.blokirStopSampai !== null && this.blokirStopSampai > now;
    if (kenaikan >= this.config.ambangBlokir && !sudahStop) {
      this.blokirStopSampai = now + LAMA_STOP_BLOKIR_MS;
      return { lonjakan: true, kenaikan };
    }
    return { lonjakan: false, kenaikan };
  }

  /** Sanksi resmi WhatsApp (463/475), hanya untuk statistik 7 hari di panel. */
  catatSanksi(kode: string): void {
    const now = Date.now();
    this.sanksi.push({ pada: now, kode });
    // Sanksi resmi = WhatsApp menilai kita terlalu banyak menghubungi orang
    // baru. Tanda "penerima sudah mengenal" dari user tidak lagi dipercaya.
    this.kelonggaranDicabutSampai = now + LAMA_CABUT_KELONGGARAN_MS;
  }

  faktor(ctx: Pick<KonteksKontakBaru, 'faktorUmur'>): FaktorAnggaran {
    const now = Date.now();
    this.bersihkan(now);
    // Hanya kontak yang dikirimi 1-7 hari lalu yang dinilai. Dulu kontak yang
    // baru saja dikirimi ikut dihitung, sehingga 20 kiriman dalam satu jam
    // (belum ada yang sempat membalas) langsung terbaca rasio 0% dan kuota
    // terpotong ke 1/4 di tengah kampanye.
    // Penerima berriwayat bukan kontak baru sungguhan: kalau ikut dinilai,
    // pengumuman ke pelanggan lama yang jarang membalas memotong kuota (insiden
    // prod 2 Des 2026, rasio 0% → kuota ×0,25).
    const dinilai = this.kirim.filter((c) => now - c.pada >= MASA_TUNGGU_BALASAN_MS && !c.riwayat);
    const sampel = dinilai.length;
    const dibalas = dinilai.filter((c) => c.dibalasPada).length;
    const rasioBalasan = sampel > 0 ? dibalas / sampel : null;

    let reputasi = 1;
    let peringatan: string | null = null;
    if (rasioBalasan !== null && sampel >= this.config.minSampelRasio && rasioBalasan < this.config.minRasioBalasan) {
      const nilai = rasioBalasan >= this.config.minRasioBalasan / 2 ? 0.5 : 0.25;
      peringatan = `Rasio balasan kontak baru ${(rasioBalasan * 100).toFixed(0)}% di bawah ${(this.config.minRasioBalasan * 100).toFixed(0)}%`;
      if (this.config.rasioMenahan) reputasi = nilai;
    }
    const blokir = this.blokirStopSampai !== null && this.blokirStopSampai > now ? 0 : 1;
    return { umur: Math.max(0, Math.min(1, ctx.faktorUmur)), reputasi, blokir, rasioBalasan, sampel, peringatan };
  }

  anggaran(ctx: KonteksKontakBaru): { hari: number; jam: number; faktor: FaktorAnggaran } {
    const f = this.faktor(ctx);
    const kali = f.umur * f.reputasi * f.blokir;
    const dasar = ctx.batas ?? this.config;
    const hari = Math.floor(dasar.maxPerHari * kali);
    const jam = hari > 0 ? Math.max(1, Math.floor(dasar.maxPerJam * kali)) : 0;
    return { hari, jam, faktor: f };
  }

  canSend(nomor: string, ctx: KonteksKontakBaru): { allowed: boolean; reason?: string; retryInMs: number; kategori: KategoriPenerima; metrics: Record<string, unknown> } {
    const now = Date.now();
    const sumber = this.sumberDikenal(nomor, now);
    const berriwayat = !sumber && this.adaRiwayat(nomor, now);
    // Tanda batch lebih diutamakan: mode `batasUmum` hanya berlaku untuk batch bertanda.
    const kategoriAwal: KategoriPenerima = sumber ?? (ctx.ditandai ? 'ditandai' : berriwayat ? 'riwayat' : 'baru');
    if (!this.config.enabled) return { allowed: true, retryInMs: 0, kategori: kategoriAwal, metrics: { enabled: false } };
    if (sumber) return { allowed: true, retryInMs: 0, kategori: sumber, metrics: { dikenal: true, sumber } };

    const { hari, jam, faktor } = this.anggaran(ctx);
    const mode = ctx.modeDitandai ?? MODE_KONTAK_DITANDAI_BAWAAN;
    const kelonggaran = ctx.ditandai || berriwayat ? this.statusKelonggaran(faktor, now) : null;
    const longgar = Boolean(kelonggaran?.aktif);
    const kategori = kategoriAwal;
    const dasar = { kategori, ditandai: Boolean(ctx.ditandai), riwayat: berriwayat, mode: ctx.ditandai ? mode : null, kelonggaranAktif: longgar, alasanTanpaKelonggaran: kelonggaran?.alasan ?? null };

    // Nomor yang sudah dihitung dalam 24 jam tidak memakai anggaran lagi.
    if (this.kirim.some((c) => c.nomor === nomor && now - c.pada < MS.DAY)) {
      return { allowed: true, retryInMs: 0, kategori, metrics: { ...dasar, sudahDihitung: true, hari, jam } };
    }

    const terpakai = this.kirim.filter((c) => now - c.pada < MS.DAY && !this.berkredit(c));
    const terpakaiJam = terpakai.filter((c) => now - c.pada < MS.HOUR);

    // Penghentian total berlaku untuk SEMUA kontak baru, bertanda atau tidak,
    // termasuk saat bypass darurat: di kondisi ini kiriman ke nomor asing
    // paling mungkin berujung blokir permanen.
    if (hari === 0) {
      let reason = 'Kontak baru belum diizinkan';
      let retryInMs = MS.HOUR;
      if (faktor.blokir === 0) {
        reason = 'Kontak baru dihentikan 24 jam: lonjakan jumlah kontak yang memblokir';
        retryInMs = (this.blokirStopSampai ?? now) - now;
      } else if (faktor.umur === 0) {
        reason = 'Kontak baru belum diizinkan: nomor masih awal masa warm-up';
        retryInMs = ctx.msKeHariBerikut;
      }
      if (ctx.bypass) reason += ' (bypass darurat tidak berlaku)';
      return { allowed: false, reason, retryInMs, kategori, metrics: { ...dasar, bypass: Boolean(ctx.bypass), hari, jam, terpakaiHari: terpakai.length, terpakaiJam: terpakaiJam.length, ...faktor } };
    }

    if (ctx.bypass) {
      // WhatsApp sendiri sudah membatasi kontak baru (463/475): mengirim lebih
      // banyak sekarang memperpanjang atau memperberat sanksinya.
      const sanksiSampai = this.kelonggaranDicabutSampai && this.kelonggaranDicabutSampai > now ? this.kelonggaranDicabutSampai : null;
      const metricsBypass = { ...dasar, bypass: true, hari, jam, terpakaiHari: terpakai.length, terpakaiJam: terpakaiJam.length, ...faktor };
      if (sanksiSampai) {
        return {
          allowed: false,
          reason: 'Bypass darurat tidak berlaku: WhatsApp sedang membatasi kontak baru (463/475)',
          retryInMs: sanksiSampai - now,
          kategori,
          metrics: metricsBypass,
        };
      }
      return { allowed: true, retryInMs: 0, kategori, metrics: metricsBypass };
    }

    // Mode batas umum: batch bertanda tidak dibatasi anggaran kontak baru.
    if (longgar && ctx.ditandai && mode === 'batasUmum') {
      return { allowed: true, retryInMs: 0, kategori, metrics: { ...dasar, hari: null, jam: null, terpakaiHari: terpakai.length, terpakaiJam: terpakaiJam.length, ...faktor } };
    }

    const kali = longgar ? KALI_DITANDAI : 1;
    const batasHari = hari * kali;
    const batasJam = jam * kali;
    const metrics = { ...dasar, kali, hari: batasHari, jam: batasJam, terpakaiHari: terpakai.length, terpakaiJam: terpakaiJam.length, ...faktor };
    const label = !longgar ? 'Kuota kontak baru' : ctx.ditandai ? 'Kuota kontak bertanda' : 'Kuota kontak berriwayat';

    if (terpakai.length >= batasHari) {
      const tertua = Math.min(...terpakai.map((c) => c.pada));
      return {
        allowed: false,
        reason: `${label} harian habis (${terpakai.length}/${batasHari})`,
        retryInMs: tertua + MS.DAY - now,
        kategori,
        metrics,
      };
    }
    if (terpakaiJam.length >= batasJam) {
      const tertua = Math.min(...terpakaiJam.map((c) => c.pada));
      return {
        allowed: false,
        reason: `${label} per jam habis (${terpakaiJam.length}/${batasJam})`,
        retryInMs: tertua + MS.HOUR - now,
        kategori,
        metrics,
      };
    }
    return { allowed: true, retryInMs: 0, kategori, metrics };
  }

  getStats(ctx: KonteksKontakBaru) {
    const now = Date.now();
    const { hari, jam, faktor } = this.anggaran(ctx);
    const terpakai = this.kirim.filter((c) => now - c.pada < MS.DAY && !this.berkredit(c));
    const blokir = this.riwayatBlokir;
    return {
      enabled: this.config.enabled,
      anggaranHari: hari,
      anggaranJam: jam,
      terpakaiHari: terpakai.length,
      terpakaiJam: terpakai.filter((c) => now - c.pada < MS.HOUR).length,
      faktor,
      kontakDikenal: this.dikenal.size,
      kontakDikenalToken: [...this.dikenalToken.values()].filter((t) => t > now).length,
      kelonggaran: this.statusKelonggaran(faktor, now),
      kenaikanBlokir24Jam: blokir.length ? blokir[blokir.length - 1].jumlah - Math.min(...blokir.map((r) => r.jumlah)) : 0,
      blokirStopSampai: this.blokirStopSampai && this.blokirStopSampai > now ? this.blokirStopSampai : null,
      sanksi7Hari: {
        '463': this.sanksi.filter((s) => s.kode === '463').length,
        '475': this.sanksi.filter((s) => s.kode === '475').length,
      },
    };
  }

  updateConfig(config: Partial<KontakBaruConfig>): void {
    this.config = { ...this.config, ...config };
  }

  getConfig(): Required<KontakBaruConfig> {
    return { ...this.config };
  }

  /**
   * Daftar kontak dikenal tidak disimpan: sumbernya inbox (`inbound_messages`)
   * dan dimuat ulang saat sesi dimuat. Yang disimpan hanya yang tidak bisa
   * dihitung ulang dari tabel lain.
   */
  exportState() {
    this.bersihkan(Date.now());
    return {
      kirim: this.kirim,
      riwayatBlokir: this.riwayatBlokir,
      blokirStopSampai: this.blokirStopSampai,
      sanksi: this.sanksi,
      kelonggaranDicabutSampai: this.kelonggaranDicabutSampai,
    };
  }

  restoreState(state: any): void {
    if (!state) return;
    if (Array.isArray(state.kirim)) this.kirim = state.kirim;
    if (Array.isArray(state.riwayatBlokir)) this.riwayatBlokir = state.riwayatBlokir;
    this.blokirStopSampai = typeof state.blokirStopSampai === 'number' ? state.blokirStopSampai : null;
    if (Array.isArray(state.sanksi)) this.sanksi = state.sanksi;
    this.kelonggaranDicabutSampai = typeof state.kelonggaranDicabutSampai === 'number' ? state.kelonggaranDicabutSampai : null;
    this.bersihkan(Date.now());
  }

  private berkredit(c: CatatanKirim): boolean {
    return c.dibalasPada !== undefined && c.dibalasPada - c.pada <= JENDELA_KREDIT_MS;
  }

  private bersihkan(now: number): void {
    this.kirim = this.kirim.filter((c) => now - c.pada < JENDELA_REPUTASI_MS);
    this.sanksi = this.sanksi.filter((s) => now - s.pada < JENDELA_REPUTASI_MS);
  }
}
