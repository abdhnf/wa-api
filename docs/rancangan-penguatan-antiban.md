# Rancangan: Penguatan Anti-Ban dan Kalibrasi Ulang Preset

Dokumen ini berisi hasil audit ulang logika anti-ban dan preset di wa-api, perbandingannya
dengan apa yang diketahui tentang cara WhatsApp mendeteksi akun bulk/otomatis, dan rancangan
perbaikannya. **Status: Fase 1-4 sudah diimplementasikan (1 Des 2026); lihat §9 untuk
penyimpangan dari rancangan.** Angka-angka baru di bagian 4 adalah titik awal
untuk didiskusikan, bukan ambang resmi WhatsApp. WhatsApp tidak pernah memublikasikan ambang
numerik.

---

## 0. Ringkasan

Masalah terbesar bukan angka preset yang kurang ketat, melainkan **guard yang terlihat aktif
di panel padahal tidak menahan apa pun**:

| # | Temuan | Dampak |
|---|---|---|
| A1 | Kuota warm-up hanya dicatat, tidak pernah menahan pengiriman | Nomor baru bisa mengirim sampai 1.500 pesan pada hari pertama |
| A2 | Batas per jam jebol oleh batas jeda 60 detik | Setelah kuota jam habis, pengiriman tetap jalan ±1 pesan/menit |
| A3 | Skor risiko (health monitor) tidak pernah menghentikan antrean | Risiko `critical` hanya tampil di panel |
| A4 | Reply ratio tidak melihat balasan dari kontak `@lid` | Di DB dev, 0 kontak tercatat pernah membalas, padahal inbox penuh balasan |

Faktor yang menurut semua referensi paling menentukan, yaitu **jumlah penerima baru yang
belum menyimpan nomor kita**, belum punya guard sama sekali.

---

## 1. Apa yang sebenarnya dinilai WhatsApp

### 1.1 Sumber resmi

**Whitepaper WhatsApp "Stopping Abuse: How WhatsApp Fights Bulk Messaging and Automated
Behavior" (6 Feb 2019).** Ini satu-satunya dokumen resmi yang menyebut sinyal deteksi secara
konkret:

- Deteksi terjadi di tiga tahap: **saat registrasi, saat mengirim, dan dari umpan balik
  negatif** (laporan dan blokir). *"over 75% of those accounts did not have any recent user
  report"*: sebagian besar ban terjadi tanpa ada yang melapor, murni dari perilaku.
- Konten tidak terlihat (E2E). Yang dianalisis adalah **frekuensi dan pola aktivitas**:
  *"Normal users operate relatively slowly on WhatsApp, tapping messages one at a time."*
- **Umur akun dan ledakan volume**: *"an account that registered five minutes before attempting
  to send 100 messages in 15 seconds is almost certain to be engaged in abuse."*
- **Penerima yang tidak menyimpan nomor pengirim**: *"a new account might message dozens of
  recipients who do not have the sender's account in their contacts. This could be the
  beginning of a spam attack"*. Riwayat akun dipakai untuk membedakannya dari perilaku wajar.
- **Indikator mengetik**: *"If an account continually sends messages without triggering the
  typing indicator, it can be a signal of abuse, and we will ban the account."*
- **Reputasi jaringan**: *"if an active computer network has recently been used by known
  abusers, we have more reason to believe a new account on that network is likely to be
  abusive."*
- **Grup**: membuat banyak grup atau menambahkan banyak orang ke grup dengan cepat langsung
  di-ban, meski volumenya rendah.
- **Laporan dan blokir**: penerima dari nomor asing langsung ditawari tombol "report" dan
  "block". Laporan atas *pesan pertama dari nomor tak dikenal* diberi kepercayaan lebih tinggi.

**WhatsApp Messaging Guidelines (versi 23 Sep 2026).** Melarang *"unofficial clients, bulk
messaging, auto-messaging, … or automation"* serta *"repeated unwanted contact"*.
Penegakannya berdasarkan informasi akun dan *"messages reported by other users"*, lewat
pemrosesan otomatis dan tim peninjau manusia.

> Konsekuensi yang tidak bisa dihindari kode: Baileys adalah klien tidak resmi. Semua langkah
> di dokumen ini **menurunkan** risiko, tidak menghilangkannya. Satu-satunya jalur tanpa risiko
> ban karena klien tidak resmi adalah WhatsApp Business Platform (Cloud API).

### 1.2 Panduan komunitas dan vendor

Panduan ini tidak resmi; angkanya hasil pengamatan dan saling berbeda.

| Sumber | Rekomendasi kunci |
|---|---|
| WAHA, *How to Avoid Blocking* | Idealnya hanya membalas, jangan memulai percakapan. Urutan manusiawi: seen → mengetik → jeda sesuai panjang pesan → kirim. Jeda acak **30–60 detik**, jangan pola tetap. Maksimal 4 pesan per jam ke kontak yang membalas. Error **463 dan 475** = kuota kontak baru; jangan restart atau re-pair, perlambat saja. Hindari link yang pernah ditandai spam dan link non-HTTPS. |
| baileys-antiban (asal sebagian modul wa-api) | Throttle kontak baru: contoh **5/jam, 20/hari**, reply ratio minimal 0,3 sebelum menghubungi kontak baru. `markOnlineOnConnect: false`. Zona lambat dini hari 02.00–06.00. |
| Green-API, *Number Warming* | Nomor baru: tunggu 24 jam, isi foto dan nama profil, 2–3 hari pertama hanya menerima pesan. Hari ke-7 sekitar 12–100 pesan/hari. Hindari lonjakan. "Lampu hijau" setelah 25–30 hari tanpa masalah. Jangan kirim pesan identik ke banyak orang. |
| Vendor lain (Green-API, Whapi, Z-API) | Faktor utama adalah **jumlah penerima unik**, bukan total pesan. Rasio balasan rendah dianggap spam. Kirim hanya ke orang yang sudah menyimpan nomor atau memberi opt-in. |

Benang merah semua sumber: **siapa** yang dikirimi (kontak baru atau dikenal), **seberapa
banyak penerima unik**, **apakah mereka membalas atau malah memblokir**, dan **umur nomor**.
Kecepatan per menit hanya salah satu faktor.

---

## 2. Hasil audit

Rujukan baris mengacu ke `main` pada commit `0c04e88`.

### A. Guard yang terlihat aktif tetapi tidak menahan (kritis)

**A1. Warm-up tidak pernah menahan pengiriman.**
`resolveSession()` di `backend/src/session-manager.ts:918` (jalur paling umum: satu sesi atau
autorotate mati) hanya memanggil `catatWarmup()`. Fungsi ini selalu mencatat `decision: 'allow'`
lalu mengembalikan sesi yang diminta. Jalur lain juga tetap mengembalikan sesi yang sama saat
kuota habis: rotasi tidak diizinkan (`:941`), atau tidak ada sesi sehat (`:1022`, `:1028`).
`processQueue()` tidak memeriksa warm-up sama sekali. Kuota harian warm-up 20 → 36 → … → 680
(`antiban/05-warmup.ts:38`) hanya berfungsi sebagai petunjuk rotasi.

**A2. Batas per jam tidak ditegakkan.**
Saat kuota jam habis, `RateLimiter.getDelay()` mengembalikan jeda sampai slot terlama lewat
(≥60 detik) dengan `allowed: true`. `processQueue()` lalu memotong jeda ke 60 detik
(`session-manager.ts:1584`) dan mengirim. Akibatnya `maxPerHour: 200` berlanjut menjadi
±60 pesan/jam tambahan, bukan berhenti. Batas per hari (hard block) masih bekerja.

**A3. Skor risiko tidak pernah menghentikan antrean.**
`HealthMonitor.isPaused()` (`backend/src/health.ts:245`) dan `autoPauseAt: 'critical'` tidak
dipanggil di jalur kirim mana pun. Logout 401, beberapa 403, dan 463 berulang menaikkan skor
ke `critical`, tetapi antrean tetap mengirim.

**A4. Reply ratio tidak melihat balasan dari kontak LID.**
`BaileysEngine` meneruskan `msg.key.remoteJid` mentah ke `onIncoming()`
(`engine/BaileysEngine.ts:531`). Sejak Baileys 7 pengirim umumnya ber-`@lid`, sedangkan
pengiriman dicatat dengan JID nomor (`@s.whatsapp.net`). Bukti dari DB dev:

| | Jumlah |
|---|---|
| Pesan masuk dari `@lid` | 500 |
| Pesan masuk dari `@s.whatsapp.net` | 2 |
| Kontak `@s.whatsapp.net` di state reply-ratio yang tercatat pernah membalas (3 sesi) | **0** |

Kontak yang aktif membalas tetap terhitung tidak pernah membalas. Begitu satu kontak menerima
≥5 pesan, ia kena cooldown 24 jam (pada preset strict dan balanced). Contact graph mengalami
hal yang sama: `recordIncoming()` mencatat `@lid` sebagai `known`, padahal kiriman dicek
memakai JID nomor.

### B. Guard yang mengukur hal yang salah

**B1. Reply ratio dihitung per kontak, jadi tidak pernah aktif untuk blast.**
Guard baru menilai setelah 5 pesan ke *kontak yang sama* (`antiban/10-reply-ratio.ts:41`).
Blast mengirim 1 pesan per kontak, jadi guard ini tidak pernah menyala. Sinyal yang dinilai
WhatsApp adalah rasio **global**: banyak penerima, sedikit yang membalas. `globalSent` dan
`globalReceived` sudah dihitung, tetapi tidak dipakai untuk memutuskan. `globalReceived` pun
tercampur pesan grup dan newsletter: dari 2.180 pesan masuk di dev, 1.678 berasal dari
`@g.us` atau `@newsletter`.

**B2. "Handshake" di contact graph hanyalah penundaan.**
Tidak ada pesan apa pun yang dikirim. Kontak baru diblokir, ditandai `handshake_sent`, lalu
diloloskan setelah `handshakeMinDelayMs` meskipun kontak tidak pernah merespons. Selain itu:
- `processQueue()` otomatis memasukkan setiap penerima blast ke whitelist batch-nya sendiri
  (`session-manager.ts:1342`), jadi guard ini tidak pernah menahan blast.
- Batas `maxStrangerMessagesPerDay` adalah kode mati. Penghitungnya hanya naik untuk status
  `stranger` (`antiban/11-contact-graph.ts:171`), yang tidak pernah ada saat pengiriman. Batas
  itu juga hanya dicek pada cabang `known` (`:231`).

**B3. Daftar "kontak dikenal" tidak pernah diisi.**
`registerKnownChat()` (`session-manager.ts:763`) tidak dipanggil di mana pun. Akibatnya:
- Saat terkena timelock 463, **semua** pesan ke nomor pribadi diblokir, termasuk ke pelanggan
  lama. Padahal 463 hanya membatasi kontak baru, dan pelanggan lama justru yang perlu tetap
  dilayani.
- `RateLimiter` menganggap setiap penerima "baru" sampai sekali dikirimi. Pernah dikirimi tidak
  sama dengan pernah bercakap.

**B4. Tidak ada batas kontak baru per jam atau per hari.**
Ini faktor yang paling ditekankan whitepaper dan semua vendor. Yang ada hanya batas total
pesan per menit, jam, dan hari.

**B5. Angka preset terlalu longgar untuk klien tidak resmi.**
- `maxPerDay: 1500` (`antiban/02-preset.ts:10`) tidak di-override preset mana pun, termasuk
  strict.
- Jeda antarpesan blast hanya 1,5–5 detik (strict 3–8 detik). WAHA menyarankan 30–60 detik.
- 3 pesan pertama setelah diam 30 detik dikirim dengan setengah `minDelayMs`
  (`antiban/04-rate-limiter.ts:38`), sebuah pola burst.
- Preset **broadcast** (dipakai 2 dari 3 sesi dev) justru paling longgar: 300/jam, identik
  10×, reply ratio mati, contact graph mati. Padahal blast ke kontak baru adalah profil
  berisiko tertinggi.

**B6. Tidak ada jam tenang.**
Faktor sirkadian (`antiban/07-presence.ts:9`) hanya memperpanjang durasi indikator mengetik.
Blast tetap berjalan pukul 02.00.

### C. Sinyal yang sudah tersedia tetapi belum dipakai

- **C1. Jumlah kontak yang memblokir kita** hanya masuk metrik
  (`routes/konteks.ts:197`). Kenaikan blokir adalah umpan balik negatif langsung menurut
  whitepaper, tetapi tidak memicu jeda atau penurunan laju.
- **C2. Error 475** ("capped", kuota kontak baru) tidak ditangani. Hanya 463 yang dikenali.
- **C3. Opt-out chatbot (STOP/BERHENTI) tidak berlaku untuk blast.** Orang yang sudah minta
  berhenti tetap bisa terkena blast. Ini kontak yang paling mungkin melapor.
- **C4. Cek nomor tanpa cache.** `onWhatsApp()` dipanggil untuk setiap pesan, dan error
  dianggap "nomor ada" (`engine/BaileysEngine.ts:960`). Pencarian nomor massal termasuk pola
  *scrape* yang dilarang Messaging Guidelines.
- **C5. `markOnlineOnConnect: true`** (`engine/BaileysEngine.ts:228`) membuat nomor selalu
  "online" (pola bot, juga Baileys #2553). Pesan masuk juga tidak pernah ditandai dibaca
  sebelum dibalas chatbot. WAHA menyarankan urutan seen → mengetik → kirim.

### D. Yang sudah benar dan dipertahankan

- Indikator mengetik sebelum setiap pesan, sesuai sinyal *typing indicator* di whitepaper.
- Penanganan 463 memakai durasi resmi dari server (`fetchReachoutTimelock`) dan auto-resume.
- Guard pesan identik dihitung **per penerima**. WhatsApp tidak bisa membaca konten (E2E),
  jadi risiko konten identik datang dari laporan penerima, bukan deteksi server.
- Throttle setelah reconnect, ban recovery berjenjang, decision log, dan jeda/lanjut otomatis
  antrean.

---

## 3. Prinsip rancangan

1. **Guard harus benar-benar menahan, atau tidak ditampilkan sebagai guard.** Status di panel
   tidak boleh lebih kuat daripada perilaku sebenarnya.
2. **Ukur penerima, bukan hanya pesan.** Anggaran utama adalah *kontak baru per hari*.
   Pesan ke kontak yang sudah bercakap hampir tidak berisiko.
3. **Umpan balik negatif menghentikan, umpan balik positif melonggarkan.** Blokir, 463, dan
   475 menurunkan laju. Rasio balasan global yang sehat menaikkan anggaran kontak baru.
4. **Tahan, jangan gagalkan.** Pola yang sudah dipakai (kembalikan ke antrean dan jadwalkan
   lanjut otomatis) diteruskan untuk semua guard baru.
5. **Setiap keputusan tercatat** di `antiban_decisions`, supaya angka di bagian 4 bisa
   dikalibrasi dengan data, bukan tebakan.

---

## 4. Rancangan

### Fase 1: tutup kebocoran

Tanpa fitur baru. Bagian ini membuat guard yang ada bekerja sesuai namanya.

| Item | Perubahan | Berkas |
|---|---|---|
| A1 | Pindahkan pengecekan warm-up ke `processQueue()` (jalur blast), sejajar dengan guard lain. Saat kuota habis: tahan pesan di depan antrean dan jadwalkan lanjut otomatis pada pergantian hari. `resolveSession()` tetap memakai warm-up untuk memilih sesi. | `session-manager.ts` |
| A2 | Bedakan **jeda pacing** (≤60 detik, tetap dipotong) dari **jeda kuota** (menit/jam). `RateLimiter.getDelayReason()` mengembalikan `allowed: false` dengan `retryInMs` saat kuota jam habis, sehingga antrean ditahan lewat jalur `pauseQueue + scheduleAutoResume` yang sudah ada. | `antiban/04-rate-limiter.ts`, `session-manager.ts` |
| A3 | Sebelum mengambil pesan blast, cek `getHealth(sid).isPaused()`. Pada `critical`, jeda antrean blast **tanpa** lanjut otomatis dengan alasan yang jelas, karena butuh keputusan operator. Ambang tetap `critical` (komentar di `health.ts` sudah menjelaskan kenapa bukan `high`). | `session-manager.ts` |
| A4 | Normalisasi JID masuk ke bentuk kanonik sebelum `onIncoming()`: pakai `key.remoteJidAlt` / `senderPn` bila ada, lalu `LidResolver`. Hanya chat pribadi yang dihitung; grup dan newsletter dibuang dari reply ratio. **Migrasi state:** gabungkan entri `@lid` di `replyRatio.contacts` dan `contactGraph.contacts` ke JID nomor memakai tabel LID yang sudah ada; sisanya biarkan. | `engine/BaileysEngine.ts`, `session-manager.ts`, `antiban/10-reply-ratio.ts` |
| B3 | Isi daftar kontak dikenal dari sumber nyata: pengirim pesan masuk (setelah normalisasi A4) dan riwayat `inbound_messages` saat startup. Timelock 463 hanya memblokir yang **bukan** kontak dikenal. | `session-manager.ts`, `antiban/06-timelock.ts` |
| C2 | Kenali 475 seperti 463: jeda antrean blast, catat ke health, jangan restart atau re-pair. | `engine/BaileysEngine.ts`, `session-manager.ts` |
| C3 | Sebelum mengirim blast (pesan dengan `batchId`), cek `chatbot_optouts`. Pesan ke nomor yang opt-out ditandai `cancelled` dengan alasan "opt-out". | `session-manager.ts`, `db/chatbot.ts` |

Dampak bagi pengguna: blast pada nomor yang sedang warm-up akan **benar-benar** tertahan.
Sesi produksi (sudah *graduated*) tidak terpengaruh A1, tetapi terpengaruh A2: kuota jam
sekarang berarti berhenti.

### Fase 2: guard baru

**2.1 Anggaran kontak baru (`NewContactBudget`), guard paling penting.**

Kontak baru = belum pernah mengirim pesan ke kita dan belum pernah bercakap dua arah. Ini
definisi yang lebih ketat daripada "pernah kita kirimi".

```
anggaranHarian = presetDasar × faktorUmur × faktorReputasi

faktorUmur      = min(1, umurNomorHari / hariPenuh)          (lihat 2.3)
faktorReputasi  = dari rasio balasan global 7 hari atas kontak baru:
                    ≥ 20%  → 1.0
                    10–20% → 0.5
                    < 10%  → 0.25   + peringatan di panel
                  dan dikali 0 (stop) bila jumlah blokir naik ≥ ambang dalam 24 jam (2.2)
```

- Ada batas per jam (anggaranHarian ÷ 8, minimal 1) supaya tidak habis dalam satu ledakan.
- Pesan ke kontak dikenal **tidak** memakai anggaran ini, sehingga balasan CRM tetap lancar.
- Kontak baru yang membalas dalam 72 jam mengembalikan "kredit", sehingga kampanye yang
  ditanggapi baik tumbuh sendiri.
- Contact graph (B2) dilebur ke sini. Konsep "handshake" palsu dibuang, whitelist batch
  otomatis dihapus, dan `maxStrangerMessagesPerDay` digantikan anggaran ini.

**2.2 Umpan balik blokir (C1).**
Simpan jumlah blokir sebelumnya per sesi. Kenaikan ≥ N dalam 24 jam (usulan: 3 untuk strict,
5 untuk balanced dan broadcast) membuat anggaran kontak baru menjadi 0 selama 24 jam dan
menaikkan skor health. Pesan ke kontak dikenal tetap jalan.

**2.3 Warm-up yang realistis.**
Kurva sekarang (×1,8 per hari, tanpa batas sejak hari ke-8) jauh di atas referensi. Usulan:

- Warm-up **14 hari** (Green-API: lampu hijau setelah 25–30 hari).
- Hari 1–2: hanya kontak dikenal, 0 kontak baru.
- Kurva kontak baru naik linier sampai anggaran preset pada hari ke-14.
- *Graduated* tidak lagi berarti "tanpa batas". Batasnya tetap `maxPerDay` preset.
- Tidak aktif 72 jam masih memicu warm-up ulang, tetapi mulai dari 50% (bukan dari nol)
  supaya nomor lama yang libur akhir pekan panjang tidak lumpuh.

**2.4 Jam kirim (B6).**
Jendela kirim per preset untuk blast saja. Pesan yang jatuh di luar jendela ditahan sampai
jendela berikutnya dibuka, dengan jitter 0–20 menit agar tidak serentak. Balasan chatbot dan
inbox (antrean prioritas) tidak terkena. Zona waktu memakai pengaturan server (WIB).

**2.5 Cache cek nomor (C4).**
Simpan hasil `onWhatsApp` per nomor selama 30 hari: positif dan negatif. Error tidak lagi
dianggap "ada". Pesan ditahan dan dicoba ulang. Beban USync berkurang drastis untuk daftar
penerima yang berulang.

**2.6 Perilaku sesi (C5).**
- `markOnlineOnConnect: false`. Presence `available` dikirim hanya saat ada aktivitas kirim,
  lalu `unavailable` setelah diam beberapa menit.
- Chatbot menandai pesan masuk sebagai dibaca (`readMessages`) dengan jeda acak sebelum mulai
  mengetik.

### Fase 3: kalibrasi ulang preset

Usulan angka. Kolom "sekarang" diambil dari `antiban/02-preset.ts` dan default.

| Parameter | Strict sekarang → usulan | Balanced sekarang → usulan | Broadcast sekarang → usulan |
|---|---|---|---|
| Jeda antarpesan blast | 3–8 s → **20–60 s** | 1,5–5 s → **10–30 s** | 2–5 s → **15–45 s** |
| Burst setengah jeda | 3 → **0** | 3 → **0** | 3 → **0** |
| Maks per menit | 5 → **2** | 8 → **4** | 10 → **3** |
| Maks per jam | 100 → **40** | 200 → **120** | 300 → **120** |
| Maks per hari | 1500 → **200** | 1500 → **600** | 1500 → **800** |
| **Kontak baru per hari** (baru) | – → **20** | – → **80** | – → **200**, hanya untuk daftar opt-in |
| Kontak baru per jam (baru) | – → **5** | – → **15** | – → **30** |
| Pesan identik per penerima per jam | 2 → 2 | 3 → 2 | 10 → **2** |
| Rasio balasan global minimal (baru) | – → 20% | – → 10% | – → 5% (peringatan saja) |
| Jam kirim blast (baru) | – → 08.00–20.00 | – → 07.00–21.00 | – → 07.00–21.00 |
| Distraksi 5–20 menit | mati → mati | hidup → hidup | mati → mati |

Catatan untuk angka di atas:
- Pada jeda rata-rata 20 detik, balanced memberi ±120 pesan/jam, sehingga kuota jam dan jeda
  konsisten. Sekarang jeda 1,5–5 detik secara teori memberi >700/jam dan hanya direm oleh
  batas menit.
- **Broadcast** tetap preset dengan volume tertinggi, tetapi syaratnya diubah: hanya untuk
  penerima yang memberi opt-in. Panel meminta konfirmasi "daftar ini opt-in" saat batch dibuat
  (field `optIn` di `send-bulk`). Batch tanpa opt-in memakai anggaran kontak baru balanced.
- Semua angka harus divalidasi 2–4 minggu lewat decision log sebelum dianggap final.

### Fase 4: observabilitas

Tambahkan ke panel Live Monitor & Anti-Ban per sesi:
- Kontak baru hari ini terhadap anggaran, serta alasan anggaran dipotong (umur, reputasi, blokir).
- Rasio balasan global 7 hari dari kontak baru.
- Perubahan jumlah blokir 24 jam, serta jumlah 463 dan 475 dalam 7 hari.
- Status warm-up yang **sebenarnya menahan**, bukan lagi sekadar informasi.

---

## 5. Kompatibilitas dan risiko

- **Throughput turun.** Ini memang tujuannya, tetapi pengguna blast harus diberi tahu sebelum
  deploy. Perkiraan: kampanye 500 penerima baru pada balanced butuh ±7 hari (80 kontak
  baru/hari), bukan selesai dalam beberapa jam.
- **Sesi produksi** (menurut komentar di `02-preset.ts`, ketiganya di balanced). Fase 1 bisa
  di-deploy dulu: dampaknya kecil pada nomor *graduated*, kecuali A2 dan A4. A4 justru
  mengurangi cooldown palsu.
- **Migrasi state anti-ban** (A4, B2): entri lama di kolom `sessions.antiban_state` perlu
  diubah. Backup `wa.db` sebelum deploy, dan buat migrasi yang idempoten.
- **Klien API**: `send-bulk` mendapat field opsional `optIn`. Tanpa field itu perilakunya
  mengikuti balanced. Tidak ada field yang dihapus.
- **Risiko salah tahan**: guard baru memakai pola tahan dan lanjut otomatis, serta tombol
  Start satuan (commit `0c04e88`) untuk pengecualian manual oleh operator.

---

## 6. Di luar kode (rekomendasi operasional)

Poin-poin ini berasal dari whitepaper dan panduan vendor, dan tidak bisa diselesaikan di
gateway:

1. **Reputasi jaringan.** Semua nomor berjalan dari satu IP server. Bila satu nomor terkena
   ban, nomor lain di IP yang sama ikut dicurigai. Pisahkan nomor blast dari nomor layanan
   (CRM/chatbot), misalnya di server atau IP keluar yang berbeda.
2. **Profil nomor lengkap**: foto, nama, dan deskripsi bisnis. Nomor sebaiknya juga dipakai
   manusia sesekali dari HP.
3. **Daftar penerima harus opt-in**, dan pesan pertama menyebut identitas pengirim dan alasan
   menghubungi. Laporan atas pesan pertama dari nomor asing paling berat bobotnya.
4. **Link**: hanya HTTPS, domain sendiri; hindari pemendek link publik yang sering
   disalahgunakan.
5. **Jangan re-pair atau restart saat terkena 463/475**; tunggu timelock-nya habis.
6. **Untuk volume besar dan pengumuman resmi**, pertimbangkan WhatsApp Business Platform
   (Cloud API). Itu satu-satunya jalur yang tidak melanggar ketentuan klien tidak resmi.

---

## 7. Keputusan yang dibutuhkan

1. **Target volume per nomor**: berapa penerima baru per hari yang benar-benar dibutuhkan
   untuk blast? Jawaban ini menentukan apakah angka bagian 4 diterima atau perlu nomor
   tambahan dengan autorotate.
2. **Opt-in**: apakah semua daftar blast berasal dari orang yang memberi persetujuan? Kalau
   ya, field `optIn` dan preset broadcast bisa dipakai. Kalau tidak, broadcast sebaiknya
   dibatasi seperti balanced.
3. **Jam kirim**: apakah 07.00–21.00 WIB sesuai kebutuhan layanan?
4. **Urutan kerja**: usulan saya Fase 1 → (validasi 1–2 minggu) → Fase 2 → Fase 3 bersamaan
   dengan pengumuman ke pengguna → Fase 4.

---

## 8. Referensi

- WhatsApp, *Stopping Abuse: How WhatsApp Fights Bulk Messaging and Automated Behavior*,
  6 Feb 2019 — https://www.internetlab.org.br/wp-content/uploads/2019/10/WA_StoppingAbuse_Whitepaper_020618-Final-1.pdf
- WhatsApp, *Messaging Guidelines* — https://www.whatsapp.com/legal/messaging-guidelines?lang=en
- WAHA, *How to Avoid Blocking* — https://waha.devlike.pro/docs/overview/how-to-avoid-blocking/
- kobie3717, *baileys-antiban* (MIT) — https://github.com/kobie3717/baileys-antiban
- Green-API, *Warming up a WhatsApp number* — https://green-api.com/en/docs/faq/warming-up-whatsapp-number/
- Green-API, *Reduce the risk of WA blocking* — https://green-api.com/en/blog/reduce-the-risk-of-WA-blocking/
- Whapi, *How to not get banned* — https://support.whapi.cloud/help-desk/blocking/how-to-not-get-banned
- Baileys issue #2553 (`markOnlineOnConnect`) — dibahas di `docs/perbaikan-baileys-405-reconnect.md`

---

## 9. Status implementasi

Keputusan §7 yang belum dijawab memakai nilai usulan: jam kirim 07.00-21.00 WIB (strict
08.00-20.00), broadcast penuh hanya untuk batch `optIn`, dan semua fase dikerjakan
sekaligus. Semua nilai bisa diubah per preset atau lewat preset Custom (admin).

| Item | Berkas utama | Catatan |
|---|---|---|
| A1 warm-up menahan | `session-manager.ts` (guard 4d), `antiban/05-warmup.ts` | Warm-up ulang setelah tidak aktif 72 jam **baru sekarang benar-benar terpicu**: dulu `checkInactivity()` hanya dipanggil dari `canSend()` yang tidak pernah dipanggil. Di dev, `sess-mtts0woz` langsung masuk warm-up hari ke-8. |
| A2 kuota jam/hari | `antiban/04-rate-limiter.ts` | Kuota hari, jam, dan pesan identik mengembalikan `allowed: false` + waktu tunggu nyata. |
| A3 risiko critical | `session-manager.ts` (guard 4b, `resumeQueue`) | Lanjut manual dari panel/API = menerima risiko 1 jam (`healthDiakuiSampai`). |
| A4 reply ratio LID | `routes/konteks.ts`, `session-manager.ts` (`onIncoming`, `migrasiKunciLid`) | Sumber nomor = hasil normalisasi inbox (`fromPhone`), hanya chat pribadi `notify`. Migrasi state berjalan saat sesi dimuat. Di dev: kontak yang tercatat membalas naik dari 0 menjadi 66; entri `@lid` tanpa pemetaan dibiarkan. |
| B3 kontak dikenal | `session-manager.ts` (`registerKnownChat`), `db/inbox.ts` | Disemai dari `inbound_messages` setiap sesi dimuat. |
| C2 error 475 | `engine/BaileysEngine.ts`, `record463(sid, kode)` | |
| C3 opt-out blast | `session-manager.ts` (guard 4a) | Hanya pesan ber-`batchId`; pesan dibatalkan, bukan ditahan. |
| 2.1 anggaran kontak baru | `antiban/12-kontak-baru.ts` (baru) | **Menyimpang:** batas per jam = `maxPerJam` preset × faktor (minimal 1), bukan anggaran harian ÷ 8. |
| 2.2 lonjakan blokir | `routes/konteks.ts` (refresh 3 jam), `health.ts` | Jumlah blokir sebelumnya hanya diambil saat koneksi dibuka. Event `blocklistJump` +30 skor. |
| 2.3 warm-up 14 hari | `antiban/02-preset.ts`, `05-warmup.ts` | `growthFactor` 1,8 → 1,3. Nomor `mature` tetap lulus sejak awal. |
| 2.4 jam kirim | `antiban/03-util.ts` (`msSampaiJamKirim`), guard 4c | Zona `ANTIBAN_TZ` (default Asia/Jakarta). Lanjut otomatis dicek ulang tiap ≤1 jam (batas `scheduleAutoResume`). |
| 2.5 cache cek nomor | tabel `cek_nomor_wa`, `db/pesan.ts` | Error cek tidak lagi dianggap "nomor ada": pesan ditahan dan dicoba lagi 60 detik, tanpa menjeda antrean. |
| 2.6 presence & dibaca | `markOnlineOnConnect: false`, `tandaiAktif()`, `setPenandaBaca` di `chatbot.ts` | Tanda dibaca hanya untuk pesan yang dibalas bot, supaya pesan yang perlu ditangani operator tetap belum dibaca di HP. |
| Fase 3 preset | `antiban/02-preset.ts` | Sesuai tabel §4. |
| Fase 4 panel | `RealtimeMonitor.tsx`, `Playground.tsx`, `Docs.tsx`, README | Kartu Contact Graph dan modal whitelist dihapus, diganti kartu Anggaran Kontak Baru dan Jam Kirim. Endpoint `contact-graph` tetap ada (ditandai usang). |

**Temuan tambahan saat implementasi:**
- `POST /messages/send-bulk` menerima `priority: 'high'`, dan jalur prioritas melewati
  semua guard. Seluruh kampanye bisa lolos anti-ban hanya dengan satu field. Sekarang blast
  selalu `normal`.
- Saat anggaran kontak baru habis, **seluruh** antrean blast sesi ditahan (FIFO), termasuk
  pesan ke kontak dikenal di belakangnya. Balasan chatbot/inbox tidak terpengaruh.
  Memilah antrean per jenis penerima adalah perbaikan lanjutan yang belum dikerjakan.
- Jeda distraksi 5-20 menit masih terpotong batas pacing 60 detik (perilaku lama, tidak diubah).

**Uji:** 19 uji anti-ban baru (unit + integrasi `SessionManager` dengan engine tiruan) dan
11 uji kontrol antrean, semuanya lolos. Typecheck backend dan panel bersih. Temuan lint panel
turun dari 90 menjadi 89.

### 9.1 Anggaran jeda per pesan (2 Des 2026)

Jeda acak dan indikator mengetik dulu dihitung terpisah lalu **dijumlahkan**: blast
memakai jeda preset (dibatasi 60 detik), lalu mengetik sepanjang pesan × faktor jam (sampai
×6, batas 90 detik plus jeda berhenti) di luar batas itu. Hasilnya ±42 detik per pesan
100 karakter di siang hari, dan 1,5-4 menit untuk pesan panjang atau pagi hari. Rate
limiter juga menambah "pajak ketik" ≤3 detik, jadi mengetik terbayar dua kali.

Sekarang satu pesan blast memakai satu anggaran T:

- T = jeda preset (+ kontak baru) ÷ faktor reconnect × faktor jam + distraksi, maksimal 60 detik.
- T dibagi menjadi diam → indikator mengetik → kirim (`bagiAnggaranJeda`, `07-presence.ts`).
  Indikator tetap dikirim sebelum setiap pesan (sinyal *typing indicator* whitepaper).
- Mode `tempel` untuk blast: mengetik 1,5-4 detik + 5 ms/karakter, maksimal 6 detik.
  Mode `ketik` untuk balasan chatbot/operator, tetap dibatasi 8 detik.
- Faktor jam tidak lagi memperpanjang durasi mengetik. Faktor itu kini mengalikan T secara
  ringan: ×0,9-1,1 siang, sampai ×1,3 menjelang malam dan pagi.
- Pajak ketik di `RateLimiter.getDelay` dihapus. Rumus kecepatan mengetik diperbaiki:
  `typingWPM ± typingWPMStdDev` benar-benar 45 ± 15, bukan 45-75.
- `jitter_delay_ms` menyimpan T penuh. Perkiraan tunggu `queue.estimatedWaitSeconds`
  memakai rata-rata jeda preset dan kuota per jam, bukan lagi 3,5 detik per pesan.

Hasil simulasi (median per pesan, siang hari, panjang pesan tidak berpengaruh): strict
±39 detik, balanced ±20 detik, broadcast ±29 detik. Laju nyata tetap dibatasi kuota per
menit/jam preset dan anggaran kontak baru.

### 9.2 Kontak dikenal (tctoken) dan batch bertanda (2 Des 2026)

"Kontak baru" dulu = belum pernah mengirim pesan ke sesi **sejak ditautkan ke gateway**.
Kontak yang pernah chat di HP sebelum itu ikut dihitung baru, sehingga blast tertahan kuota
kontak baru tanpa alasan.

**Sumber "dikenal" kedua: tctoken.** Baileys menyimpan *trusted contact token* yang diberikan
server WhatsApp per kontak (`tctoken-<lid>.json` di folder auth) dan menyertakannya saat kirim
supaya tidak kena 463. Data dev `sess-mtts0woz`: 76 token aktif; 45 dari 47 kontak inbox punya
token; dari 4 nomor yang hanya kita kirimi tanpa balasan, 1 punya token (bisa dari chat di HP);
29 token dari kontak tanpa riwayat gateway. Jadi mengirim ke orang asing **tidak** memberi token.
`BaileysEngine.cekTokenKontak()` membaca token (PN → LID lewat `lidMapping`), menerapkan masa
berlaku Baileys (4 ember × 7 hari), dan hanya mengembalikan "berlaku sampai", bukan isi token.

**Urutan klasifikasi** (`antiban/12-kontak-baru.ts`):

| Urutan | Kategori | Perlakuan |
|---|---|---|
| 1 | `inbox`: pernah mengirim pesan ke sesi ini | Tidak memakai kuota kontak baru |
| 2 | `tctoken`: punya token aktif | Tidak memakai kuota; tetap boleh dikirimi saat timelock 463 |
| 3 | `ditandai`: batch `optIn` ("penerima sudah mengenal nomor ini") | Setelan sesi `kontakDitandai`: `longgar` = ×3 kuota (bawaan), `batasUmum` = tanpa kuota kontak baru |
| 4 | `baru` | Kuota dasar preset |

- Semua kontak baru (bertanda atau tidak) masuk **satu wadah** pemakaian 24 jam; hanya batas
  yang berlaku per pesan yang berbeda. Kontak tanpa tanda tidak bisa memakai kelonggaran.
- **Kelonggaran dicabut** (bertanda = kontak baru biasa) 24 jam setelah 463/475, dan selama
  rasio balasan memotong kuota. Lonjakan blokir dan awal warm-up menghentikan semua kontak baru.
- Hasil "tidak punya token" di-cache 15 menit; kegagalan engine = diperlakukan belum dikenal.
- Preset broadcast tidak lagi memakai `kontakBaruTanpaOptIn` (200/30 opt-in, 80/15 tanpa):
  dasarnya 80/15 dan batch bertanda diatur `kontakDitandai` (×3 = 240/45, atau batas umum).
- Endpoint `POST /sessions/:id/kontak-dikenal` untuk pratinjau kampanye di klien.

**Perbaikan ikutan:** rasio balasan kontak baru dulu menilai kontak yang **baru saja** dikirimi;
20 kiriman dalam satu jam langsung terbaca 0% dan kuota terpotong ke ¼ di tengah kampanye.
Kini hanya kontak yang dikirimi 1-7 hari lalu yang dinilai.

**Uji:** unit guard 19 kasus, integrasi `SessionManager` 12 kasus (engine tiruan), uji lama
antrean 17, anti-ban 25, jeda 4. Endpoint diuji pada sesi dev asli: 47/47 kontak inbox =
`inbox`, 29/29 kontak ber-token tanpa riwayat = `tctoken`, 20 nomor acak = baru.

