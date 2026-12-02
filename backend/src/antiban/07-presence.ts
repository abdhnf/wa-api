import { gaussianJitter } from './03-util.js';
import type { AntiBanConfig } from './01-tipe.js';

/** Rencana indikator mengetik dan faktor jam (modeled on PresenceChoreographer) */
export class PresenceChoreographer {
  constructor(private cfg: AntiBanConfig) {}

  /**
   * Faktor jam untuk JEDA TOTAL blast (bukan durasi mengetik), dibuat ringan:
   * ×0,9–1,1 siang, naik ke ×1,3 menjelang malam dan pagi buta. Larangan kirim
   * di luar jam sudah diurus jam kirim per sesi; faktor lama (sampai ×6 untuk
   * durasi mengetik) membuat blast pagi hari 1,5–2 menit per pesan.
   */
  getCircadianMultiplier(): number {
    const hour = new Date().getHours();
    if (hour >= 9 && hour < 21) return 1.0 + 0.1 * Math.cos(2 * Math.PI * ((hour - 9) / 12));
    if (hour >= 21) return 1.15 + 0.05 * (hour - 21);
    if (hour < 6) return 1.3;
    return 1.3 - 0.1 * (hour - 6);
  }

  /**
   * Rencana indikator mengetik: array {state, durationMs}, dijalankan pemanggil.
   *
   * - `ketik` (balasan chatbot/operator): durasi mengikuti panjang pesan dan
   *   kecepatan `typingWPM` ± `typingWPMStdDev`.
   * - `tempel` (blast): admin pengumuman menempel teks, bukan mengetik ulang,
   *   jadi cukup 1,5–4 detik ditambah sedikit menurut panjang (maks 6 detik).
   *
   * Indikator tetap dikirim sebelum setiap pesan karena whitepaper WhatsApp
   * menyebut pesan tanpa indikator mengetik sebagai sinyal penyalahgunaan.
   * Durasinya TIDAK lagi ditambahkan di luar jeda acak; pemanggil memasukkannya
   * ke dalam jeda total (lihat `bagiAnggaranJeda`).
   */
  computeTypingPlan(
    messageLength: number,
    mode: 'ketik' | 'tempel' = 'ketik',
  ): { state: 'composing' | 'paused'; durationMs: number }[] {
    if (mode === 'tempel') {
      const ms = Math.min(6000, gaussianJitter(1500, 4000) + Math.min(messageLength, 400) * 5);
      return [{ state: 'composing', durationMs: ms }];
    }

    if (messageLength === 0) return [{ state: 'composing', durationMs: 600 }];
    // gaussianJitter memetakan ±3σ ke [min, max]; dulu dipanggil dengan
    // (wpm, wpm + 2·sd) sehingga 45 ± 15 WPM menjadi 45–75 WPM.
    const sd = this.cfg.typingWPMStdDev;
    const wpm = Math.max(10, Math.min(120, gaussianJitter(this.cfg.typingWPM - 3 * sd, this.cfg.typingWPM + 3 * sd)));
    const cps = (wpm * 5) / 60;
    const targetMs = Math.max(600, Math.min((messageLength / cps) * 1000, 90_000));

    const plan: { state: 'composing' | 'paused'; durationMs: number }[] = [];
    const chunks = Math.max(1, Math.ceil(messageLength / 10));
    let remaining = targetMs;
    for (let i = 0; i < chunks && remaining > 0; i++) {
      const chunkMs = Math.floor(remaining / (chunks - i));
      if (chunkMs <= 0) break;
      const isLast = i === chunks - 1;
      if (!isLast && Math.random() < 0.08) {
        plan.push({ state: 'composing', durationMs: chunkMs });
        remaining -= chunkMs;
        plan.push({ state: 'paused', durationMs: gaussianJitter(800, 3500) });
      } else {
        if (plan.length === 0 || plan[plan.length - 1].state === 'paused') {
          plan.push({ state: 'composing', durationMs: chunkMs });
        } else {
          plan[plan.length - 1].durationMs += chunkMs;
        }
        remaining -= chunkMs;
      }
    }
    if (Math.random() < 0.4) {
      plan.push({ state: 'paused', durationMs: gaussianJitter(200, 800) });
    }
    return plan;
  }

  /** 5% chance distraction pause 5-20 min. Dimatikan bila cfg.distraction = false. */
  shouldPauseForDistraction(): { pause: boolean; durationMs: number } {
    if (this.cfg.distraction === false) return { pause: false, durationMs: 0 };
    if (Math.random() < 0.05) {
      return { pause: true, durationMs: gaussianJitter(300_000, 1_200_000) };
    }
    return { pause: false, durationMs: 0 };
  }

  private clamp(v: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, v));
  }
}

/**
 * Membagi satu jeda total menjadi "diam" lalu "mengetik". Durasi mengetik
 * diambil dari DALAM anggaran, bukan ditambahkan, sehingga laju antrean hanya
 * ditentukan jeda preset. Bila rencana mengetik lebih panjang dari anggaran,
 * rencananya diperkecil proporsional dan diam menjadi 0.
 */
export function bagiAnggaranJeda(
  totalMs: number,
  rencana: { state: 'composing' | 'paused'; durationMs: number }[],
): { diamMs: number; rencana: { state: 'composing' | 'paused'; durationMs: number }[] } {
  const total = Math.max(0, Math.round(totalMs));
  const ketik = rencana.reduce((n, s) => n + s.durationMs, 0);
  if (ketik <= total) return { diamMs: total - ketik, rencana };
  const skala = ketik > 0 ? total / ketik : 0;
  return {
    diamMs: 0,
    rencana: rencana.map((s) => ({ ...s, durationMs: Math.floor(s.durationMs * skala) })),
  };
}
