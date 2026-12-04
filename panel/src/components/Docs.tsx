import React, { useState } from 'react';
import { API_BASE, API_ORIGIN } from '../api';
import {
 Sliders, BookOpen, Terminal, Copy, Check, Smartphone, MessageSquare,
 Users as UsersIcon, Webhook, Activity, ShieldCheck, FileText, ScrollText,
 Cpu, HardDrive, Download, Settings, Layers, Sparkles, CheckCircle2, AlertTriangle, 
 Server, ShieldAlert, Zap, Lock as LockIcon, Bot
} from 'lucide-react';
import { salinTeks } from '../lib/salin';

function getUserApiKey(): string {
 if (typeof window !== 'undefined') {
 return localStorage.getItem('wa_api_key') || 'wa_live_YOUR_API_KEY';
 }
 return 'wa_live_YOUR_API_KEY';
}

// API_BASE dan API_ORIGIN diimpor dari ../api — jangan didefinisikan ulang di
// sini. Versi lokal sebelumnya selalu menempelkan :3100 pada hostname, yang
// benar di VM dev tetapi menghasilkan alamat mati di hosting (port 3100 tidak
// diekspos; API ada di /api/v1 pada domain yang sama).

interface EndpointDoc {
 method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
 path: string;
 desc: string;
 auth: string;
 curl: string;
 body?: string;
 response?: string;
}

interface GuideBlock {
 title: string;
 desc?: string;
 code?: string;
 lang?: string;
 items?: { label: string; value: string; desc?: string }[];
 callout?: { type: 'tip' | 'warning' | 'info'; text: string };
 notes?: string[];
}

interface Section {
 id: string;
 label: string;
 category: 'system' | 'api';
 icon: React.ReactNode;
 intro: string;
 endpoints?: EndpointDoc[];
 guideBlocks?: GuideBlock[];
 /** Catatan penting yang tampil di bawah daftar endpoint. */
 notes?: string[];
}

const sections: Section[] = [
 // ==========================================
 // PANDUAN SISTEM (SYSTEM GUIDES)
 // ==========================================
 {
 id: 'requirements',
 label: '00. Requirements',
 category: 'system',
 icon: <Cpu size={15} />,
 intro: 'Spesifikasi prasyarat minimum dan rekomendasi arsitektur server untuk menjalankan WhatsApp API Gateway Baileys v7 secara optimal di lingkungan production.',
 guideBlocks: [
 {
 title: 'Sistem Operasi & Arsitektur CPU',
 desc: 'Gateway didesain untuk berjalan di berbagai platform Linux modern dengan kernel 5.15+ (x86_64 / amd64 maupun aarch64 / ARM64):',
 items: [
 { label: 'OS Direkomendasikan', value: 'Ubuntu 22.04 / 24.04 LTS, Debian 12 (Bookworm), Proxmox VE (LXC / QEMU VM)' },
 { label: 'OS Alternatif', value: 'CentOS Stream 9, Rocky Linux 9, AlmaLinux 9' },
 { label: 'CPU Arsitektur', value: 'x86_64 (Intel/AMD) atau ARM64 (Apple Silicon, Raspberry Pi 4/5)' },
 ]
 },
 {
 title: 'Alokasi Hardware (Resource Sizing)',
 desc: 'Kebutuhan resource berbanding lurus dengan jumlah nomor WhatsApp aktif dan volume antrean pesan harian:',
 items: [
 { label: 'Spesifikasi Minimum (1–5 Nomor)', value: '1 vCPU, 1 GB RAM, 10 GB NVMe Storage (Kapasitas hingga 5.000 pesan/hari)' },
 { label: 'Rekomendasi Skala Menengah (10–50 Nomor)', value: '2–4 vCPU, 2–4 GB RAM, 40 GB NVMe Storage (Kapasitas hingga 100.000 pesan/hari)' },
 { label: 'Skala Enterprise (50+ Nomor)', value: '4–8 vCPU, 8 GB RAM, 100 GB NVMe Storage (Dedicated VM dengan SSD high-IOPS)' },
 ],
 callout: {
 type: 'tip',
 text: 'Arsitektur Baileys Socket berjalan langsung di atas protokol WebSocket TCP tanpa browser headless (Chromium/Puppeteer), sehingga konsumsi memori per sesi sangat hemat (hanya ~30MB hingga ~50MB per nomor aktif).'
 }
 },
 {
 title: 'Runtime & Tools Prerequisite',
 desc: 'Pastikan software berikut sudah terinstal di server host sebelum menjalankan tahapan instalasi:',
 items: [
 { label: 'Node.js Runtime', value: 'v20.10.0+ LTS atau v22.x LTS (Mendukung native node:sqlite dan modern ESM)' },
 { label: 'Package Manager', value: 'pnpm (v9.0+) direkomendasikan untuk kecepatan & efisiensi ruang disk (atau npm v10+)' },
 { label: 'Database Engine', value: 'SQLite 3.40+ (Tersedia native/embedded, zero configuration, zero memory overhead)' },
 { label: 'Tools Pendukung', value: 'Git, curl, jq (opsional untuk testing JSON terminal)' },
 ],
 code: `# Verifikasi versi runtime di server Linux
node -v # Pastikan output >= v20.10.0
pnpm -v # Pastikan output >= v9.0.0
sqlite3 --version`,
 lang: 'bash'
 },
 {
 title: 'Firewall & Jaringan Port',
 desc: 'Gateway membutuhkan port listening internal dan koneksi outbound ke server WhatsApp Meta:',
 items: [
 { label: 'Port 3100 (Inbound)', value: 'Backend REST API Fastify Gateway (Dapat dibatasi localhost jika memakai Nginx)' },
 { label: 'Port 5174 (Inbound)', value: 'Frontend Web Admin Panel (Vite Preview / Production Build)' },
 { label: 'Port 443 (Outbound TCP)', value: 'Akses HTTPS ke server media, CDN, dan push notification WhatsApp' },
 { label: 'Port 5222 (Outbound TCP)', value: 'Noise Handshake Socket Baileys ke server WhatsApp (*.whatsapp.net / *.whatsapp.com)' },
 ],
 callout: {
 type: 'warning',
 text: 'Pastikan firewall VPS / Security Group tidak memblokir koneksi outbound ke port 5222 TCP, karena protokol komunikasi Baileys menggunakan port ini untuk sinkronisasi sesi.'
 }
 }
 ]
 },
 {
 id: 'installation',
 label: '01. Installation',
 category: 'system',
 icon: <Download size={15} />,
 intro: 'Pilih metode instalasi yang paling sesuai dengan lingkungan server Anda: Docker Compose (paling mudah & terisolasi), aaPanel Web GUI (tanpa banyak sentuh terminal), atau Standalone Linux VPS (PM2 / Systemd).',
 guideBlocks: [
 {
 title: 'Metode A: Docker Compose (Rekomendasi untuk Pemula / 1-Klik)',
 desc: 'Solusi paling praktis tanpa perlu menginstal Node.js, pnpm, atau compiler di host OS. Container backend Fastify dan Nginx frontend panel otomatis terhubung.',
 code: `# 1. Clone repository
git clone https://github.com/abdhnf/wa-api.git
cd wa-api

# 2. Siapkan file environment backend
cp backend/.env.example backend/.env

# 3. Jalankan seluruh container di background
docker compose up -d --build

# 4. Periksa log dan status container
docker compose ps
docker compose logs -f`,
 lang: 'bash',
 notes: [
 'Panel admin langsung dapat diakses di: http://SERVER_IP:5174',
 'Database SQLite dan token sesi Baileys otomatis tersimpan aman di folder ./data lokal.',
 'Container panel sudah memiliki reverse proxy Nginx internal yang otomatis meneruskan request /api/ ke container backend.'
 ]
 },
 {
 title: 'Metode B: aaPanel Web Manager (GUI Control Panel)',
 desc: 'Panduan deployment untuk pengguna aaPanel tanpa perlu konfigurasi systemd manual lewat terminal:',
 code: `# 1. Install Node.js Runtime di aaPanel
Buka menu App Store -> Cari"Node.js Version Manager" -> Install Node.js v20.x atau v22.x LTS.

# 2. Upload / Clone Source Code
Buka menu Files -> Masuk ke /www/wwwroot/ -> Buka Terminal di aaPanel:
git clone https://github.com/abdhnf/wa-api.git
cd wa-api

# 3. Setup Backend di aaPanel Node Project
- Buka menu Website -> Tab"Node project" -> Klik"Add Node project"
- Project directory: /www/wwwroot/wa-api/backend
- Project name: wa-backend
- Run opt: Node (pilih Node v20/v22 yang sudah diinstall)
- Run file: dist/server.js
- Port: 3100
- Catatan: Jalankan 'pnpm install && pnpm build' di folder backend terlebih dahulu sebelum submit.

# 4. Build Frontend Panel
Buka terminal aaPanel di folder /www/wwwroot/wa-api/panel:
pnpm install && pnpm build

# 5. Pasang Domain & Reverse Proxy di aaPanel
- Menu Website -> Add Website (misal: wa-api.domain.com)
- Buka tab SSL -> Pilih Let's Encrypt -> Klik Apply.
- Buka tab Config (Nginx configuration) -> Masukkan blok proxy:
 location /api/ { proxy_pass http://127.0.0.1:3100; }
 location / { root /www/wwwroot/wa-api/panel/dist; try_files $uri $uri/ /index.html; }`,
 lang: 'bash',
 notes: [
 'Dengan cara ini, frontend disajikan langsung oleh Nginx statis kecepatan tinggi, sedangkan API ditangani oleh Node.js background worker.',
 'Satu domain wa-api.domain.com langsung menangani panel web dan API tanpa bentrok port.'
 ]
 },
 {
 title: 'Metode C: Standalone Linux VPS (PM2 / Systemd)',
 desc: 'Untuk instalasi langsung di server Linux polosan (Ubuntu 22/24 LTS, Debian 12) menggunakan process manager PM2 atau daemon Systemd:',
 code: `# 1. Clone & Install Dependensi Monorepo
git clone https://github.com/abdhnf/wa-api.git
cd wa-api

# Backend setup
cd backend && cp .env.example .env
pnpm install && pnpm build

# Frontend setup
cd ../panel && cp .env.example .env
pnpm install && pnpm build

# 2. Pilihan Daemon A: Jalankan dengan PM2 (Paling Mudah)
npm install -g pm2
cd ../backend
pm2 start dist/server.js --name"wa-backend"
pm2 save && pm2 startup

# 3. Pilihan Daemon B: Jalankan dengan Systemd
sudo tee /etc/systemd/system/wa-backend.service << 'EOF'
[Unit]
Description=WhatsApp Gateway Backend
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/wa-api/backend
ExecStart=/usr/bin/node dist/server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now wa-backend`,
 lang: 'bash',
 notes: [
 'Frontend panel dist/ dapat disajikan menggunakan Nginx biasa atau Caddy server.',
 'Gunakan perintah pm2 logs wa-backend atau journalctl -u wa-backend -f untuk memantau aktivitas server.'
 ]
 }
 ]
 },
 {
 id: 'configuration',
 label: '02. Configuration',
 category: 'system',
 icon: <Settings size={15} />,
 intro: 'Panduan konfigurasi environment variable (.env), tuning database SQLite WAL, parameter Anti-Ban Engine, serta reverse proxy HTTPS Nginx.',
 guideBlocks: [
 {
 title: '1. Daftar Environment Variables Backend (.env)',
 desc: 'File konfigurasi terletak di direktori root backend. Berikut daftar variabel lengkap:',
 items: [
 { label: 'PORT', value: '3100', desc: 'Port listening Fastify HTTP API' },
 { label: 'HOST', value: '0.0.0.0', desc: 'Network interface binding (0.0.0.0 untuk semua IP LAN/Publik)' },
 { label: 'JWT_SECRET', value: 'string_random_panjang_32_char', desc: 'Kunci rahasia hashing token JWT autentikasi panel' },
 { label: 'DB_PATH', value: './data/wa.db', desc: 'Path lokasi file database SQLite' },
 { label: 'SESSIONS_DIR', value: './sessions_auth', desc: 'Folder penyimpanan kredensial multi-device Baileys' },
 { label: 'CLOUDFLARE_TURNSTILE_SECRET', value: '0x4AAAAAA...', desc: 'Opsional: Secret key Cloudflare Turnstile proteksi bot' },
 { label: 'GOOGLE_CLIENT_ID', value: 'xxx.apps.googleusercontent.com', desc: 'Opsional: OAuth 2.0 Client ID untuk SSO Google' },
 ],
 code: `# Contoh konfigurasi produksi: ~/dev/wa-server-backend/.env
PORT=3100
HOST=0.0.0.0
JWT_SECRET=wa_gateway_super_secret_jwt_key_2026_prod_secure
DB_PATH=./data/wa.db
SESSIONS_DIR=./sessions_auth
TURNSTILE_SECRET_KEY=0x4AAAAAA...
GOOGLE_CLIENT_ID=...`,
 lang: 'env'
 },
 {
 title: '2. Tuning Performa SQLite Database (WAL Mode)',
 desc: 'Engine database secara otomatis menggunakan WAL mode dan in-memory tuning untuk performa transaksi tinggi:',
 items: [
 { label: 'PRAGMA journal_mode = WAL', value: 'Menghindari write-lock contention sehingga proses read & write berjalan simultan' },
 { label: 'PRAGMA synchronous = NORMAL', value: 'Memaksimalkan write IOPS dengan integritas data ACID terjamin' },
 { label: 'PRAGMA cache_size = -20000', value: 'Alokasi RAM cache database 20 MB untuk query instan' },
 { label: 'PRAGMA mmap_size = 268435456', value: 'Memory-mapped I/O 256 MB untuk kecepatan pembacaan log & antrean' },
 ]
 },
 {
 title: '3. Konfigurasi Nginx Reverse Proxy & SSL (Domain Publik)',
 desc: 'Gunakan Nginx untuk mengekspos panel dan backend ke domain publik dengan enkripsi HTTPS Let’s Encrypt:',
 code: `server {
 listen 80;
 server_name wa.domainanda.com;
 return 301 https://$host$request_uri;
}

server {
 listen 443 ssl http2;
 server_name wa.domainanda.com;

 ssl_certificate /etc/letsencrypt/live/wa.domainanda.com/fullchain.pem;
 ssl_certificate_key /etc/letsencrypt/live/wa.domainanda.com/privkey.pem;

 # Frontend Admin Panel
 location / {
 proxy_pass http://127.0.0.1:5174;
 proxy_set_header Host $host;
 proxy_set_header X-Real-IP $remote_addr;
 proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
 }

 # Backend API Gateway
 location /api/ {
 proxy_pass http://127.0.0.1:3100/api/;
 proxy_set_header Host $host;
 proxy_set_header X-Real-IP $remote_addr;
 proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
 proxy_set_header X-Forwarded-Proto $scheme;
 proxy_read_timeout 90s;
 }
}`,
 lang: 'nginx'
 }
 ]
 },
 {
 id: 'overview',
 label: '03. Getting Started / Overview',
 category: 'system',
 icon: <Zap size={15} />,
 intro: 'Arsitektur komponen, siklus hidup sesi WhatsApp (pairing lewat QR), hierarki tingkatan akun (Role), dan panduan tes kirim pesan pertama.',
 guideBlocks: [
 {
 title: 'Kredensial Default Login Awal (Fresh Install)',
 desc: 'Saat backend pertama kali dijalankan pada database yang masih baru/kosong, sistem otomatis membuatkan akun Super Admin perdana:',
 items: [
 { label: 'Default Email', value: 'admin@example.com', desc: 'Dapat disesuaikan lewat ENV: ADMIN_EMAIL' },
 { label: 'Default Password', value: 'admin123', desc: 'Dapat disesuaikan lewat ENV: ADMIN_PASSWORD' },
 { label: 'Role & Kuota', value: 'Super Admin (Unlimited ∞)', desc: 'Hak akses penuh ke seluruh pengaturan sistem dan API key' }
 ],
 callout: {
 type: 'warning',
 text: 'PENTING: Segera login ke panel dan perbarui password akun Admin Anda melalui menu Users & API Keys!'
 }
 },
 {
 title: 'Arsitektur Sistem & Alur Komunikasi',
 desc: 'WhatsApp Gateway Baileys v7 dirancang dengan pemisahan tanggung jawab yang jelas:',
 items: [
 { label: '1. Fastify REST API (:3100)', value: 'Pintu gerbang HTTP request, otentikasi JWT / API Key, validasi skema pesan, dan pencatatan selektif log.' },
 { label: '2. Multi-Tenant Session Resolver', value: 'Memetakan request pengiriman ke nomor WhatsApp yang tepat atau memilih sesi terbaik dari pool auto-rotate.' },
 { label: '3. 8-Layer Anti-Ban Engine', value: 'Melakukan throttling jitter delay dinamis, proteksi jam tidur (circadian), warmup limit, dan reply ratio.' },
 { label: '4. Baileys Noise Socket Engine', value: 'Mengirimkan paket pesan terenkripsi end-to-end langsung ke server WhatsApp Meta.' },
 { label: '5. SQLite WAL Engine', value: 'Penyimpanan persisten lokal untuk sesi, antrean pesan, receipt delivery status, dan audit logs.' },
 ]
 },
 {
 title: 'Hierarki Akun & Hak Akses (Role)',
 desc: 'Sistem mendukung 3 tingkat pengguna dengan fungsionalitas yang terisolasi:',
 items: [
 { label: 'Super Admin (admin)', value: 'Hak akses total: pengaturan sistem, audit API log lintas akun, rotasi API key siapa saja, dan bebas batas kuota (Unlimited).' },
 { label: 'Subscription Tier (subscription)', value: 'Ditandai dengan badge khusus: akun langganan dengan alokasi custom kuota pesan harian & mingguan fleksibel.' },
 { label: 'User Free (user)', value: 'Tier dasar gratis: dibatasi kuota standar (default 100 pesan/hari, reset setiap jam 00:00 WIB).' },
 ]
 },
 {
 title: 'Siklus Hidup Sesi (Session Lifecycle)',
 desc: 'Cara menghubungkan nomor WhatsApp ke gateway:',
 items: [
 { label: 'Scan QR Code', value: 'Buka menu Sessions ➔ Buat Sesi ➔ Buka WhatsApp di HP ➔ Perangkat Tertaut ➔ Scan QR yang muncul di layar.' },
 { label: 'Jika HP meminta passkey', value: 'Sebagian akun diminta "Continue on WhatsApp Web" (passkey) setelah scan. Langkah ini belum didukung engine Baileys, sehingga pairing akan berhenti karena timeout.' },
 { label: 'Auto-Restore Saat Restart', value: 'Sesi yang sudah terhubung akan otomatis direkoneksi kembali saat server reboot tanpa perlu scan ulang.' },
 ]
 },
 {
 title: 'Pengujian Kirim Pesan Pertama (Quick Test)',
 desc: 'Gunakan perintah cURL berikut dari terminal Anda (X-API-Key personal Anda sudah otomatis terisi di bawah):',
 code: `curl -s -X POST ${API_BASE}/messages/send \\
 -H"X-API-Key: ${getUserApiKey()}" \\
 -H"Content-Type: application/json" \\
 -d '{
"sessionId":"auto",
"to":"6281234567890",
"text":"Halo! Pesan pertama berhasil dikirim melalui WhatsApp API Gateway Baileys v7 🚀"
 }' | jq .`,
 lang: 'bash',
 callout: {
 type: 'tip',
 text: 'Parameter sessionId dapat diisi dengan ID sesi spesifik (misal: sess-mttrskn5) atau gunakan nilai"auto" agar sistem secara otomatis merotasi nomor yang tersedia di akun Anda.'
 }
 }
 ]
 },
 {
 id: 'mcp',
 label: '04. MCP untuk Agen AI',
 category: 'system',
 icon: <Zap size={15} />,
 intro: 'Server MCP (mcp/) membungkus sebagian wa-api menjadi tool untuk agen AI (Claude Desktop, Cursor, VS Code, dan klien MCP lain). Ia bagian dari proyek ini dan dijalankan dari checkout proyek, bukan paket npm — jadi wajib dibangun lebih dulu di mesin yang menjalankan klien MCP.',
 guideBlocks: [
 {
 title: 'Yang dibutuhkan',
 items: [
 { label: 'Node.js', value: '>= 20', desc: 'Dipakai klien MCP untuk menjalankan dist/index.js hasil build. Tidak ada port yang dibuka; transportnya stdio.' },
 { label: 'API Key pribadi', value: 'wajib', desc: 'Ambil dari menu Users & API Keys. Kunci ini adalah identitas Anda: batas akses agen sama dengan batas akses akun Anda, tidak lebih.' },
 { label: 'WA_API_BASE_URL', value: API_ORIGIN, desc: 'Alamat wa-api yang Anda pakai. Nilai di samping sudah diisi sesuai panel yang sedang Anda buka.' },
 { label: 'WA_MCP_ACTOR', value: 'opsional', desc: 'Nama agen, dipakai sebagai label pada kolom Agen di API Logs. Isi dengan nama yang bisa Anda kenali, misal hermes-nama-anda.' },
 ]
 },
 {
 title: '1. Bangun server MCP',
 desc: 'Dijalankan sekali di mesin yang akan menjalankan klien MCP. dist/ tidak ikut masuk repository, jadi tanpa langkah ini berkas yang dirujuk klien belum ada.',
 code: `cd mcp
pnpm install
pnpm run build`,
 lang: 'bash'
 },
 {
 title: '2. Daftarkan di klien MCP',
 desc: 'Tempel blok berikut ke berkas konfigurasi klien. Claude Desktop memakai claude_desktop_config.json; Cursor dan VS Code memakai berkas mcp.json. Sesuaikan args ke lokasi checkout proyek ini, dan ganti wa_live_GANTI_DENGAN_KUNCI_ANDA dengan kunci pribadi Anda.',
 code: `{
"mcpServers": {
"wa-api": {
"command": "node",
"args": ["/path/ke/wa-api/mcp/dist/index.js"],
"env": {
"WA_API_KEY": "wa_live_GANTI_DENGAN_KUNCI_ANDA",
"WA_API_BASE_URL": "${API_ORIGIN}",
"WA_MCP_ACTOR": "hermes-nama-anda"
}
}
}
}`,
 lang: 'json',
 notes: [
 'Satu proses per pengguna, dengan kunci masing-masing. Jangan memakai kunci akun lain.',
 'Jika klien MCP berjalan di komputer lain, isi WA_API_BASE_URL dengan alamat wa-api yang dapat dijangkau dari komputer itu — nilai di blok di atas mengikuti alamat panel yang sedang Anda buka.',
 'Setelah berkas disimpan, klien MCP harus dijalankan ulang agar entri baru terbaca.',
 ]
 },
 {
 title: '3. Pastikan agen benar-benar terhubung',
 desc: 'Minta agen memanggil tool baca paling ringan. Kalau daftar sesi Anda muncul, konfigurasi sudah benar.',
 code: `Minta agen: "panggil wa_list_sessions"

Keluaran yang diharapkan: daftar sesi WhatsApp milik akun Anda,
lengkap dengan status koneksi dan jumlah antrean per sesi.`,
 lang: 'text',
 callout: {
 type: 'tip',
 text: 'Setiap panggilan agen yang membawa WA_MCP_ACTOR tercatat di menu API Logs, pada kolom Agen dan Perubahan. Di situlah Anda memeriksa apa yang sebenarnya dilakukan agen, termasuk aksi yang gagal.'
 }
 },
 {
 title: 'Tool yang tersedia',
 items: [
 { label: 'Baca (7)', value: 'wa_list_sessions, wa_get_session, wa_audit_antiban, wa_get_queue, wa_get_metrics, wa_list_messages, wa_audit_decisions', desc: 'Tidak mengubah apa pun.' },
 { label: 'Tulis (5)', value: 'wa_set_antiban_preset, wa_pause_queue, wa_resume_queue, wa_reconnect_session, wa_reset_cooldown', desc: 'Semuanya bisa dibalik. Setiap aksi tercatat sebagai baris audit yang tidak dapat dihapus pengguna biasa.' },
 { label: 'Sengaja tidak ada', value: 'kirim pesan/blast, hapus sesi, logout, kelola user, queue/clear', desc: 'Kirim pesan dan queue/clear tidak dapat dibatalkan, dan keduanya terdengar seperti perintah rutin bagi agen. Karena itu tidak didaftarkan sama sekali, bukan hanya dibatasi.' },
 ]
 },
 {
 title: 'Batas yang perlu diketahui',
 callout: {
 type: 'warning',
 text: 'WA_MCP_ACTOR hanya label, bukan autentikasi. Siapa pun yang memegang kunci dapat mengisi nama agen apa saja, sehingga kolom Agen membuktikan bahwa panggilan datang dari agen, tetapi tidak membuktikan agen mana. Pelaku sebenarnya tetap diambil server dari kunci yang terverifikasi.'
 },
 notes: [
 'Membatasi tool per agen belum tersedia: batas akses agen selalu sama dengan batas akses pemilik kunci.',
 'Kunci yang bocor berarti seluruh hak akun Anda ikut bocor. Rotasi lewat menu Users & API Keys; kunci lama langsung berhenti bekerja dan setiap klien MCP yang memakainya akan gagal sampai diperbarui.',
 ]
 },
 ]
 },

 // ==========================================
 // REFERENSI ENDPOINT API (API REFERENCE)
 // ==========================================
 {
 id: 'auth',
 label: 'Authentication',
 category: 'api',
 icon: <ShieldCheck size={15} />,
 intro: 'Semua request API menggunakan header X-API-Key atau token JWT Bearer. X-API-Key digunakan untuk integrasi sistem eksternal, sedangkan JWT untuk panel admin.',
 endpoints: [
 {
 method: 'POST',
 path: '/auth/login',
 desc: 'Login user dengan email & password. Mengembalikan token JWT dan data user.',
 auth: 'Publik',
 curl: `curl -s -X POST ${API_BASE}/auth/login \\\n -H"Content-Type: application/json" \\\n -d '{"email":"admin@abdhnf.com","password":"yourpassword"}' | jq .`,
 body: '{\n"email":"admin@abdhnf.com",\n"password":"yourpassword"\n}',
 response: '{"token":"eyJhbGciOi...","user": {"id":"usr_c26f74d6","name":"Admin","email":"admin@abdhnf.com","role":"admin","apiKey":"wa_live_..."}}',
 },
 {
 method: 'GET',
 path: '/auth/me',
 desc: 'Ambil data profil pengguna yang sedang aktif, termasuk API key dan statistik kuota.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s ${API_BASE}/auth/me \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"id":"usr_c26f74d6","name":"Admin","email":"admin@abdhnf.com","role":"admin","apiKey":"wa_live_...","quotaPerDay": 100000,"usedToday": 10,"quotaPerWeek": 700000}',
 },
 {
 method: 'POST',
 path: '/auth/rotate-key',
 desc: 'Rotasi mandiri API key oleh user yang sedang login. Kunci lama akan langsung hangus.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/auth/rotate-key \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"success": true,"apiKey":"wa_live_new_secret_..."}',
 },

 {
  method: 'POST',
  path: '/auth/blast-launch/regenerate',
  desc: 'Regenerate atau revoke Blast Access Token. Token lama langsung tidak berlaku.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/auth/blast-launch/regenerate \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"token":"blst_new_...","launchUrl":"http://localhost:8085/auth/launch?token=blst_new_..."}',
 },
 {
  method: 'POST',
  path: '/auth/register',
  desc: 'Registrasi akun baru secara mandiri. Bisa dinonaktifkan Administrator lewat /settings.',
  auth: 'Publik',
  curl: `curl -s -X POST ${API_BASE}/auth/register \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"name":"Budi","email":"budi@example.com","password":"password123"}' \\\n
 | jq .`,
  body: '{\n"name":"Budi",\n"email":"budi@example.com",\n"password":"password123"\n}',
  response: '{"success": true,"user": {"id":"usr_abc123","name":"Budi","apiKey":"wa_live_..."}}',
 },
 {
  method: 'POST',
  path: '/auth/google',
  desc: 'Login atau registrasi otomatis memakai Google OAuth. Kirim `credential` (ID token One Tap) atau `accessToken` (token dari tombol login GIS); backend memverifikasinya ke Google (tanda tangan, Client ID, email terverifikasi). Email/ID mentah di body ditolak. Domain email dapat dibatasi oleh Administrator.',
  auth: 'Publik',
  curl: `curl -s -X POST ${API_BASE}/auth/google \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"credential":"<google-id-token>"}' \\\n
 | jq .`,
  body: '{\n"credential":"<google-id-token>"\n}',
  response: '{"token":"eyJhbGciOi...","user": {"id":"usr_abc123","email":"budi@example.com","role":"user"}}',
 },
 {
  method: 'GET',
  path: '/auth/config',
  desc: 'Konfigurasi autentikasi publik: apakah Google OAuth dan pendaftaran mandiri aktif, plus client ID untuk tombol login Google.',
  auth: 'Publik',
  curl: `curl -s -X GET ${API_BASE}/auth/config \\\n
 | jq .`,
  response: '{"googleAuthEnabled": false,"googleClientId":"","registrationEnabled": true}',
 }, ],
 },
 {
 id: 'sessions',
 label: 'Sessions',
 category: 'api',
 icon: <Smartphone size={15} />,
 intro: 'Manajemen sesi WhatsApp (multi-device). Setiap sesi merepresentasikan satu akun WhatsApp yang terhubung.',
 endpoints: [
 {
 method: 'GET',
 path: '/sessions',
 desc: 'Daftar semua sesi WhatsApp beserta status koneksi, risk score, dan metrik.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s ${API_BASE}/sessions \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"sessions": [{"id":"sess-mttrskn5","name":"Akun Utama","phone":"628xxx","status":"connected","riskScore": 12,"warmupDay": 3,"messagesSentToday": 15}]}',
 },
 {
 method: 'POST',
 path: '/sessions',
 desc: 'Buat sesi baru. Mengembalikan QR code untuk di-scan.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/sessions \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"name":"Nomor CS"}' | jq .`,
 body: '{\n"name":"Nomor CS",\n"phone":"6281234567890"\n}',
 response: '{"success": true,"session": {"id":"sess-xxx","status":"connecting","qr":"data:image/png;base64,..."}}',
 },
 {
 method: 'GET',
 path: '/sessions/:id/qr',
 desc: 'Ambil QR code terbaru untuk sesi yang sedang proses pairing.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s ${API_BASE}/sessions/sess-mttrskn5/qr \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"qr":"data:image/png;base64,...","status":"connecting"}',
 },
 {
 method: 'POST',
 path: '/sessions/:id/logout',
 desc: 'Logout sesi dari WhatsApp (putuskan koneksi, kredensial pairing tetap tersimpan).',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/logout \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"success": true,"status":"disconnected"}',
 },
 {
 method: 'DELETE',
 path: '/sessions/:id',
 desc: 'Hapus sesi dan semua kredensial autentikasinya.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X DELETE ${API_BASE}/sessions/sess-mttrskn5 \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"success": true,"message":"Sesi berhasil dihapus"}',
 },

 {
  method: 'GET',
  path: '/sessions/:id',
  desc: 'Detail satu sesi: status koneksi, pemilik, risk score, dan metrik engine.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/sessions/sess-mttrskn5 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"session": {"id":"sess-mttrskn5","name":"Akun Utama","phone":"628xxx","status":"connected","riskScore": 12}}',
 },
 {
  method: 'PATCH',
  path: '/sessions/:id',
  desc: 'Rename atau ganti profil sesi tanpa memutus koneksi WhatsApp.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X PATCH ${API_BASE}/sessions/sess-mttrskn5 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"name":"Nomor CS Baru"}' \\\n
 | jq .`,
  body: '{\n"name":"Nomor CS Baru"\n}',
  response: '{"success": true,"session": {"id":"sess-mttrskn5","name":"Nomor CS Baru"}}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/reconnect',
  desc: 'Sambungkan kembali sesi yang logout tanpa perlu scan QR ulang.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/reconnect \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"status":"connecting"}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/pair',
  desc: 'Re-pair sesi: hapus auth lama dan minta QR code baru untuk dipindai.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/pair \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"name":"Akun Utama","phone":"6281234567890"}' \\\n
 | jq .`,
  body: '{\n"name":"Akun Utama",\n"phone":"6281234567890"\n}',
  response: '{"success": true,"sessionId":"sess-mttrskn5","qr":"data:image/png;base64,...","session": {"status":"connecting"}}',
 },
 {
  method: 'GET',
  path: '/sessions/:id/queue/status',
  desc: 'Status antrean pengiriman sesi: jumlah pesan menunggu, status jeda, dan hitungan per status. pauseSource menunjukkan asal jeda: manual (operator) atau guard (anti-ban); null bila tidak dijeda. Klien sebaiknya hanya menawarkan "Lanjutkan" untuk jeda manual. pauseBatchOnly=true berarti jeda hanya menahan pesan ber-batchId (jeda jam kirim); pesan satuan tetap jalan. koneksi berisi catatan selama sesi tidak tersambung (status connecting = menyambung ulang otomatis, disconnected/logged_out = butuhTindakan), null bila tersambung; tertahanKoneksi=true berarti ada pesan menunggu dan sesi sedang putus. Ini bukan jeda: antrean lanjut sendiri sekitar 15 detik setelah sesi tersambung. pindahOtomatis.aktif = switch Auto-Rotate "pindahkan antrean saat sesi putus lama" nyala; pindahOtomatis.pada = perkiraan waktu pemindahan (epoch ms). bisaDipindah = jumlah pesan blast yang bisa dipindah lewat /queue/move.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/sessions/sess-mttrskn5/queue/status \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"sessionId":"sess-mttrskn5","isPaused": true,"pauseReason":"Batas per jam tercapai","pauseAll": false,"pauseSource":"guard","pauseBatchOnly": false,"pendingCount": 4,"priorityPendingCount": 0,"autoResumeInMs": 1200000,"byStatus":{"queued":4,"sent":120},"totalMessages": 124,"koneksi": null,"tertahanKoneksi": false,"pindahOtomatis":{"aktif": false,"pada": null},"bisaDipindah": 4}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/queue/pause',
  desc: 'Jeda antrean pengiriman sesi. reason opsional. Tanpa semua, hanya antrean blast yang ditahan; semua: true ikut menahan antrean prioritas (balasan chatbot & inbox). Pesan tertentu tetap bisa dikirim lewat /messages/:id/start.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/queue/pause \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"reason":"Menunggu konfirmasi klien","semua":true}' \\\n
 | jq .`,
  body: '{\n"reason":"Menunggu konfirmasi klien",\n"semua": true\n}',
  response: '{"success": true,"paused": true,"reason":"Menunggu konfirmasi klien"}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/queue/resume',
  desc: 'Lanjutkan kembali antrean pengiriman yang dijeda.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/queue/resume \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"paused": false}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/queue/clear',
  desc: 'Batalkan pesan blast yang belum terkirim pada sesi ini, termasuk yang sedang jeda aman. semua: true ikut membatalkan antrean prioritas. Tidak bisa dibatalkan.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/queue/clear \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"cleared": 4}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/queue/move',
  desc: 'Tindakan darurat saat sesi putus: pindahkan pesan blast yang menunggu ke sesi lain sekarang juga. targetSessionId = ID sesi tujuan (harus tersambung dan milik Anda) atau "auto" (disebar per pesan lewat aturan Auto-Rotate: pool, sticky session, warm-up/timelock 463, strategi). batchId opsional = hanya blast itu. Antrean prioritas (balasan chatbot/operator) tidak ikut. Guard anti-ban sesi tujuan tetap berlaku. Pesan yang sedang diproses ikut dipindah setelah dikembalikan ke antrean. Memancarkan webhook queue.moved.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/queue/move \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"targetSessionId":"auto"}' \\\n
 | jq .`,
  body: '{\n"targetSessionId":"auto",\n"batchId":"camp_123"\n}',
  response: '{"success": true,"dari":"sess-mttrskn5","sebab":"manual","perTujuan":{"sess-b":3,"sess-c":2},"dipindah": 5,"tetap": 0,"tetapPrioritas": 1,"batchIds":["camp_123"],"catatan": null}',
 }, ],
 },
 {
 id: 'antiban',
 label: 'Anti-Ban Engine',
 category: 'api',
 icon: <Sliders size={15} />,
 intro: 'Anti-ban engine menahan antrean blast lewat: warm-up 14 hari, kuota menit/jam/hari, kuota kontak baru (penerima yang belum dikenal: belum pernah mengirim pesan dan tidak punya token kontak tepercaya WhatsApp; batch optIn dilonggarkan ×3 atau ikut batas umum sesuai setelan sesi; dipotong bila rasio balasan rendah atau ada lonjakan blokir), jam kirim (hanya untuk pesan ber-batchId; pesan satuan tetap jalan maks. 20/jam secara bawaan; bisa diabaikan per sesi), timelock 463/475, reply ratio, ban recovery, dan skor risiko critical. Balasan chatbot & inbox (antrean prioritas) hanya kena jeda mengetik. Lihat docs/rancangan-penguatan-antiban.md.',
 endpoints: [
 {
 method: 'GET',
 path: '/sessions/:id/antiban',
 desc: 'Ambil status detail anti-ban sesi: warm-up, kuota, kuota kontak baru (kontakBaru), jam kirim (jamKirim: jendela efektif, jendelaPreset, sumberJendela, buka, msSampaiBuka, bypass, pesanSatuanIkut, batasPesanSatuanPerJam, pesanSatuanLuarJam1Jam), timelock, reply ratio, dan skor risiko.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s ${API_BASE}/sessions/sess-mttrskn5/antiban \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"sessionId":"sess-mttrskn5","antiBan": {"warmup": {"day": 1,"todayLimit": 20,"todaySent": 3},"rateLimiter": {"lastMinute": 0,"lastHour": 3},"timelock": {"isActive": false},"circadianMultiplier": 1.02,"reconnectMultiplier": 1.0,"recovery": {"currentPhase":"normal"}}}',
 },

 {
  method: 'PUT',
  path: '/sessions/:id/antiban',
  desc: 'Update konfigurasi anti-ban per sesi: pilih preset (strict, balanced, broadcast) atau tuning manual per layer.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X PUT ${API_BASE}/sessions/sess-mttrskn5/antiban \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"preset":"balanced"}' \\\n
 | jq .`,
  body: '{\n"preset":"balanced"\n}',
  response: '{"success": true,"sessionId":"sess-mttrskn5","antiBan": {"preset":"balanced"}}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/antiban/reset-cooldown',
  desc: 'Reset cooldown Reply Ratio, opsional untuk satu JID tertentu saja.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/antiban/reset-cooldown \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"jid":"6281234567890@s.whatsapp.net"}' \\\n
 | jq .`,
  body: '{\n"jid":"6281234567890@s.whatsapp.net"\n}',
  response: '{"success": true,"sessionId":"sess-mttrskn5","replyRatio": {"cooldownActive": false}}',
 },
 {
  method: 'GET',
  path: '/sessions/:id/antiban/settings',
  desc: 'Setelan anti-ban ringkas untuk klien lain (mis. wa-broadcast-dashboard): preset aktif + daftar preset dengan angkanya, jam kirim (jendela efektif, sumber, buka/tutup, bypass, aturan pesan satuan), batas kirim + pemakaian, kuota kontak baru, rasio balasan, warm-up, dan izin (apa yang boleh diubah pemanggil). Status lengkap tetap di GET /sessions/:id/antiban.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s ${API_BASE}/sessions/sess-mttrskn5/antiban/settings \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"sessionId":"sess-mttrskn5","preset":"broadcast","presets":[{"id":"strict","name":"Strict / High Security","minDelayMs":20000,"maxDelayMs":60000,"maxPerDay":200,"kontakBaruPerHari":20,"jamKirim":{"mulai":8,"selesai":20},"replyRatio":true}],"jamKirim":{"jendela":{"mulai":7,"selesai":21},"jendelaPreset":{"mulai":7,"selesai":21},"sumberJendela":"preset","zona":"Asia/Jakarta","buka":false,"msSampaiBuka":8640000,"bypass":false,"pesanSatuanIkut":false,"batasPesanSatuanPerJam":20,"pesanSatuanLuarJam1Jam":0},"batasKirim":{"minDelayMs":15000,"maxDelayMs":45000,"maxPerMinute":3,"maxPerHour":120,"maxPerDay":800,"terpakai":{"jam":0,"hari":0}},"kontakBaru":{"enabled":true,"maxPerHari":200,"maxPerJam":30,"kuotaHari":100,"kuotaJam":15,"terpakaiHari":0,"terpakaiJam":0,"batasTanpaOptIn":{"maxPerHari":80,"maxPerJam":15},"dihentikanSampai":null,"peringatan":null},"replyRatio":{"enabled":false,"minRatio":0,"minMessagesBeforeEnforce":999999,"cooldownHours":0,"kontakTertahan":0},"warmup":{"phase":"growing","day":8,"totalDays":14,"todaySent":0,"todayLimit":125},"numberProfile":"mature","izin":{"ubahPreset":true,"ubahCustom":false,"ubahJamKirim":true}}',
 },
 {
  method: 'PATCH',
  path: '/sessions/:id/antiban/settings',
  desc: 'Ubah sebagian setelan anti-ban; minimal satu dari preset, config, jamKirim, kontakDitandai. kontakDitandai (boleh untuk pemilik sesi) mengatur batch optIn: "longgar" (bawaan) = penerima yang belum dikenal boleh 3× kuota kontak baru; "batasUmum" = tanpa kuota kontak baru, hanya batas kirim umum. Kelonggaran dicabut 24 jam setelah 463/475 dan selama rasio balasan memotong kuota. preset strict/balanced/broadcast boleh untuk pemilik sesi; preset custom dan config (angka mentah, bentuk sama dengan PUT /antiban) khusus admin (403). jamKirim boleh untuk pemilik sesi: bypass, jendela {mulai 0-23, selesai 0-24} atau null = ikuti preset, pesanSatuanIkut (bawaan false), batasPesanSatuanPerJam (0-1000, bawaan 20). Jeda jam kirim yang sedang berlaku dinilai ulang setelah perubahan. Respons = bentuk GET settings + success.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X PATCH ${API_BASE}/sessions/sess-mttrskn5/antiban/settings \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"jamKirim":{"jendela":{"mulai":8,"selesai":20},"batasPesanSatuanPerJam":10}}' \\\n
 | jq .jamKirim`,
  body: '{\n"jamKirim": {\n "jendela": {"mulai": 8, "selesai": 20},\n "pesanSatuanIkut": false,\n "batasPesanSatuanPerJam": 10\n }\n}',
  response: '{"jendela":{"mulai":8,"selesai":20},"jendelaPreset":{"mulai":7,"selesai":21},"sumberJendela":"sesi","zona":"Asia/Jakarta","buka":true,"msSampaiBuka":0,"bypass":false,"pesanSatuanIkut":false,"batasPesanSatuanPerJam":10,"pesanSatuanLuarJam1Jam":0}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/kontak-dikenal',
  desc: 'Cek status "dikenal" sejumlah nomor (maks 1000) bagi sesi ini, mis. untuk pratinjau kampanye. sumber: "inbox" = pernah mengirim pesan ke sesi ini, "tctoken" = punya token kontak tepercaya dari WhatsApp (mis. pernah chat di HP sebelum nomor ditautkan), null = kontak baru. Status dikenal berlaku per nomor pengirim, bukan per kontak. tokenDiperiksa=false berarti sesi tidak aktif sehingga token tidak bisa dicek. Token tidak pernah dikembalikan.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/kontak-dikenal \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"nomor":["6281234567890","089876543210"]}' | jq .ringkasan`,
  body: '{\n"nomor": ["6281234567890", "089876543210"]\n}',
  response: '{"sessionId":"sess-mttrskn5","tokenDiperiksa":true,"ringkasan":{"total":2,"dikenal":1,"inbox":0,"tctoken":1,"baru":1},"hasil":[{"nomor":"6281234567890","dikenal":true,"sumber":"tctoken"},{"nomor":"6289876543210","dikenal":false,"sumber":null}],"tidakValid":[]}',
 },
 {
  method: 'PUT',
  path: '/sessions/:id/antiban/jam-kirim-bypass',
  desc: 'Abaikan jam kirim blast untuk satu sesi (enabled=true) atau berlakukan lagi (false). Saat dinyalakan, jeda otomatis karena jam kirim langsung dilepas; jeda manual dan guard lain (kuota, kontak baru, warm-up, risiko) tetap berlaku. Disimpan per sesi dan tidak ikut berubah saat preset diganti. Boleh untuk pemilik sesi. Sama dengan PATCH /antiban/settings {"jamKirim":{"bypass":true}}.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X PUT ${API_BASE}/sessions/sess-mttrskn5/antiban/jam-kirim-bypass \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"enabled":true}' \\\n
 | jq .antiBan.jamKirim`,
  body: '{\n"enabled": true\n}',
  response: '{"jendela": {"mulai": 7,"selesai": 21},"zona":"Asia/Jakarta","msSampaiBuka": 10440000,"bypass": true}',
 },
 {
  method: 'PUT',
  path: '/sessions/:id/antiban/kontak-baru-bypass',
  desc: 'Bypass darurat kuota kontak baru, selalu berbatas waktu: jam 1-24 (wajib saat enabled=true). batchId = hanya kampanye itu (didahulukan di antrean sampai habis); kosong = semua pesan antrean normal sesi. Melewati kuota per jam/hari dan potongan rasio balasan; TIDAK melewati lonjakan blokir, 2 hari pertama warm-up, sanksi 463/475, jam kirim, batas kirim umum, dan warm-up. Antrean yang tertahan kuota langsung dinilai ulang. alasan (opsional, maks. 200) tercatat di log keputusan. enabled=false mematikan. Boleh untuk pemilik sesi; batchId harus milik Anda.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X PUT ${API_BASE}/sessions/sess-mttrskn5/antiban/kontak-baru-bypass \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"enabled":true,"jam":4,"batchId":"cmp_123","alasan":"Pengumuman darurat"}' \\\n
 | jq .bypass`,
  body: '{\n"enabled": true,\n"jam": 4,\n"batchId": "cmp_123",\n"alasan": "Pengumuman darurat"\n}',
  response: '{"aktif":true,"mulai":1764750000000,"sampai":1764764400000,"batchId":"cmp_123","alasan":"Pengumuman darurat","olehId":"usr_1","olehNama":"Admin","sisaMs":14400000,"maksJam":24}',
 },
 {
  method: 'GET',
  path: '/sessions/:id/contact-graph/batch/:batchId',
  desc: 'USANG: Contact Graph tidak lagi dipakai di jalur kirim (digantikan anggaran kontak baru). Endpoint dipertahankan untuk kompatibilitas.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/sessions/sess-mttrskn5/contact-graph/batch/batch_promo_ramadhan_2026 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"sessionId":"sess-mttrskn5","batchId":"batch_promo_ramadhan_2026","approved": ["6281234567890@s.whatsapp.net"],"count": 1}',
 },
 {
  method: 'POST',
  path: '/sessions/:id/contact-graph/batch',
  desc: 'USANG: whitelist Contact Graph tidak lagi memengaruhi pengiriman. Pakai optIn: true pada /messages/send-bulk untuk daftar penerima yang sudah memberi izin.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/sessions/sess-mttrskn5/contact-graph/batch \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"batchId":"batch_promo_ramadhan_2026","recipients": ["6281234567890","6289876543210"]}' \\\n
 | jq .`,
  body: '{\n"batchId":"batch_promo_ramadhan_2026",\n"recipients": ["6281234567890","6289876543210"]\n}',
  response: '{"success": true,"batchId":"batch_promo_ramadhan_2026","registered": 2}',
 },
 {
  method: 'DELETE',
  path: '/sessions/:id/contact-graph/batch/:batchId',
  desc: 'USANG: Contact Graph tidak lagi dipakai di jalur kirim. Endpoint dipertahankan untuk kompatibilitas.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X DELETE ${API_BASE}/sessions/sess-mttrskn5/contact-graph/batch/batch_promo_ramadhan_2026 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"batchId":"batch_promo_ramadhan_2026","revoked": 2}',
 }, ],
 },
 {
 id: 'messages',
 label: 'Messages',
 category: 'api',
 icon: <MessageSquare size={15} />,
 intro: 'Kirim pesan teks, gambar, dokumen, audio, video, dan lokasi. Dilengkapi validasi format nomor otomatis (auto-convert 08xx -> 628xx).',
 endpoints: [
 {
 method: 'POST',
 path: '/messages/send',
 desc: 'Kirim pesan teks. Mendukung parameter priority ("high" atau"normal"). Pesan yang membawa batchId selalu masuk antrean normal (priority high diabaikan) supaya tetap melewati guard anti-ban dan ikut jeda batch; aturan ini juga berlaku untuk send-media, send-location, dan retry. batchId milik pengguna lain ditolak 403. Nilai"auto" pada sessionId akan memilih sesi dari pool yang tersedia.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/messages/send \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"sessionId":"auto","to":"6281234567890","text":"Halo dari API Gateway!"}' | jq .`,
 body: '{\n"sessionId":"auto",\n"to":"6281234567890",\n"text":"Halo dari WhatsApp Gateway Baileys v7!",\n"priority":"normal"\n}',
 response: '{"success": true,"messageId":"msg_abc123","status":"pending","sessionId":"sess-mttrskn5"}',
 },
 {
 method: 'POST',
 path: '/messages/send-media',
 desc: 'Kirim media (gambar, dokumen, audio, video). Mendukung mediaUrl atau mediaBase64.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/messages/send-media \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"sessionId":"auto","to":"6281234567890","mediaType":"image","mediaUrl":"https://example.com/foto.jpg","caption":"Lihat foto ini"}' | jq .`,
 body: '{\n"sessionId":"auto",\n"to":"6281234567890",\n"mediaType":"image",\n"mediaUrl":"https://example.com/foto.jpg",\n"caption":"Bukti Pengiriman",\n"priority":"normal"\n}',
 response: '{"success": true,"messageId":"msg_def456","status":"pending"}',
 },
 {
 method: 'POST',
 path: '/messages/send-bulk',
  desc: 'Kirim ke banyak penerima sekaligus (maks 500 per request). Tiap penerima boleh punya isi sendiri: teks, media, atau lokasi. batchId opsional dari klien supaya pause/resume/clear punya sasaran stabil; dryRun=true memvalidasi tanpa memasukkan ke antrean. optIn=true menandai "penerima sudah mengenal nomor ini": penerima yang belum dikenal sistem diperlakukan sesuai setelan sesi kontakDitandai (dilonggarkan 3× atau ikut batas umum). Penerima yang sudah dikenal (pernah chat atau punya token kontak tepercaya) tidak memakai kuota kontak baru, dengan atau tanpa optIn. Blast selalu masuk antrean normal: priority high diabaikan karena jalur prioritas melewati guard anti-ban. Bentuk lama recipients[] + text tetap didukung.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/messages/send-bulk \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"sessionId":"auto","batchId":"camp_12","messages":[{"mode":"text","to":"6281234567890","text":"Halo Budi, promo khusus"},{"mode":"location","to":"6289876543210","latitude":-6.2,"longitude":106.8}]}' | jq .`,
 body: '{\n"sessionId":"auto",\n"batchId":"camp_12",\n"optIn": true,\n"messages":[\n  {"mode":"text","to":"6281234567890","text":"Halo Budi, promo khusus"},\n  {"mode":"media","to":"6289876543210","mediaType":"image","mediaUrl":"https://example.com/foto.jpg","caption":"Untuk Siti"},\n  {"mode":"location","to":"628111222333","latitude":-6.2088,"longitude":106.8456,"name":"Kantor"}\n]\n}',
 response: '{"batchId":"camp_12","totalQueued":2,"totalFailed":1,"messages":[{"id":"msg_a1b2c3","to":"6281234567890","status":"queued"}],"errors":[{"to":"628111222333","error":"Sesi WhatsApp belum terhubung"}]}',
 },

 {
  method: 'POST',
  path: '/messages/send-location',
  desc: 'Kirim pesan lokasi (latitude & longitude). Nama dan alamat lokasi bersifat opsional.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/messages/send-location \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"sessionId":"auto","to":"6281234567890","latitude":-6.2088,"longitude":106.8456,"name":"Kantor Pusat"}' \\\n
 | jq .`,
  body: '{\n"sessionId":"auto",\n"to":"6281234567890",\n"latitude":-6.2088,\n"longitude":106.8456,\n"name":"Kantor Pusat"\n}',
  response: '{"success": true,"messageId":"msg_loc789","status":"pending"}',
 }, ],
 },
 {
 id: 'status',
 label: 'Message Status',
 category: 'api',
 icon: <FileText size={15} />,
 intro: 'Lacak status pengiriman pesan secara real-time: pending, pacing, sending, sent, delivered, read, atau failed.',
 endpoints: [
 {
 method: 'GET',
 path: '/messages/status/:id',
 desc: 'Ambil status pengiriman pesan berdasarkan messageId.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s ${API_BASE}/messages/status/msg_abc123 \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"messageId":"msg_abc123","status":"read","recipient":"6281234567890","sentAt":"2026-09-10T10:00:00.000Z"}',
 },

 {
  method: 'POST',
  path: '/messages/:id/retry',
  desc: 'Masukkan kembali pesan yang gagal atau dibatalkan ke antrean. Pesan yang masih antre atau sudah terkirim ditolak (400) supaya tidak terkirim dua kali.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/messages/msg_abc123/retry \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"message": {"id":"msg_abc123","status":"queued"}}',
 },
 {
  method: 'POST',
  path: '/messages/:id/start',
  desc: 'Start satuan: kirim satu pesan yang masih antre sekarang, mendahului antrean. Berlaku walau antrean sesi atau batch-nya dijeda; pesan lain tetap tertahan. Guard anti-ban dan jeda aman tetap berlaku.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/messages/msg_abc123/start \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"antreanDijeda": true,"message": {"id":"msg_abc123","status":"queued"}}',
 },
 {
  method: 'POST',
  path: '/messages/:id/cancel',
  desc: 'Stop satuan: batalkan satu pesan yang belum terkirim (queued atau pacing). Pesan yang sudah berstatus sending ke atas ditolak.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/messages/msg_abc123/cancel \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"message": {"id":"msg_abc123","status":"cancelled"}}',
 },
 {
  method: 'GET',
  path: '/messages/status/bulk/:batchId',
  desc: 'Status seluruh pesan dalam satu batch kampanye sekaligus. Hanya batch milik sendiri (403 untuk batch pengguna lain); mediaBase64 tidak dikirim (diganti hasMedia). Untuk polling kampanye besar pakai GET /batches/:batchId/summary.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/messages/status/bulk/batch_789 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"batchId":"batch_789","total": 2,"messages": [{"id":"msg_abc123","status":"delivered","hasMedia": false}]}',
 },
 {
  method: 'GET',
  path: '/messages/stats',
  desc: 'Statistik pesan per rentang waktu, dihitung di SQL. Query: since & until (ISO 8601, bawaan 24 jam terakhir), groupBy=hour|day (hour maks. 31 hari, day maks. 366 hari), sessionId opsional, scope=all khusus admin (bawaan: pesan milik sendiri). Bucket memakai waktu pesan masuk antrean (UTC) dan status pesan saat ini; bucket kosong tetap dikirim. batches: maks. 200 kampanye terbaru dalam rentang.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -G ${API_BASE}/messages/stats \\\n
 --data-urlencode"since=2026-12-01T00:00:00Z" \\\n
 -d groupBy=hour \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"since":"2026-12-01T00:00:00.000Z","until":"2026-12-01T12:00:00.000Z","groupBy":"hour","scope":"user","total": 130,"byStatus":{"queued":4,"sent":100,"failed":2,"...":0},"buckets":[{"at":"2026-12-01T03:00:00.000Z","total":40,"sent":38,"failed":2,"...":0}],"batches":[{"batchId":"camp_12","total":120,"byStatus":{"sent":110,"queued":10,"...":0},"lastAt":"2026-12-01T09:12:00.000Z"}]}',
 },
 {
  method: 'GET',
  path: '/inbound/conversations',
  desc: 'Ringkasan percakapan masuk: satu baris per nomor (pesan terakhir dan total). chatType=private|group|broadcast|all, bawaan private: pesan grup tidak lagi tercampur ke percakapan pribadi pengirimnya dan tidak ikut terhitung di total. all = perilaku lama.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s ${API_BASE}/inbound/conversations?limit=50 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"conversations":[{"sessionId":"sess-mttrskn5","fromPhone":"6281234567890","pushName":"Budi","lastText":"Terima kasih","lastAt":"2026-12-01T09:00:00.000Z","total": 3}]}',
 },
 {
  method: 'GET',
  path: '/inbound/conversation',
  desc: 'Riwayat pesan masuk dari satu nomor pada satu sesi. Query wajib sessionId dan fromPhone; chatType sama seperti /inbound/conversations (bawaan private).',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s"${API_BASE}/inbound/conversation?sessionId=sess-mttrskn5&fromPhone=6281234567890" \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"messages":[{"id":"in_abc","fromPhone":"6281234567890","chatType":"private","text":"Halo","receivedAt":"2026-12-01T09:00:00.000Z"}]}',
 }, ],
 },
 {
 id: 'users',
 label: 'Users & Quota',
 category: 'api',
 icon: <UsersIcon size={15} />,
 intro: 'Kelola akun pengguna, hak akses peran (admin, subscription, user), kuota pesan harian & mingguan, serta rotasi API key.',
 endpoints: [
 {
 method: 'GET',
 path: '/users',
 desc: 'Daftar semua pengguna gateway (khusus role Admin).',
 auth: 'JWT (Admin)',
 curl: `curl -s ${API_BASE}/users \\\n -H"Authorization: Bearer <TOKEN_ADMIN>" | jq .`,
 response: '{"users": [{"id":"usr_c26f74d6","name":"Admin","email":"admin@abdhnf.com","role":"admin","quotaPerDay": 100000,"usedToday": 35}]}',
 },
 {
 method: 'POST',
 path: '/users',
 desc: 'Buat pengguna baru. Role:"admin","subscription", atau"user".',
 auth: 'JWT (Admin)',
 curl: `curl -s -X POST ${API_BASE}/users \\\n -H"Authorization: Bearer <TOKEN_ADMIN>" \\\n -H"Content-Type: application/json" \\\n -d '{"name":"Client Pro","email":"pro@domain.com","password":"password123","role":"subscription","quotaPerDay": 2000}' | jq .`,
 body: '{\n"name":"Client Pro",\n"email":"pro@domain.com",\n"password":"password123",\n"role":"subscription",\n"quotaPerDay": 2000\n}',
 response: '{"success": true,"user": {"id":"usr_xxx","name":"Client Pro","apiKey":"wa_live_..."}}',
 },

 {
  method: 'POST',
  path: '/users/:id/rotate-key',
  desc: 'Rotasi API key milik pengguna lain (khusus Admin). Kunci lama langsung hangus.',
  auth: 'JWT (Admin)',
  curl: `curl -s -X POST ${API_BASE}/users/usr_abc123/rotate-key \\\n
 -H"Authorization: Bearer ***" \\\n
 | jq .`,
  response: '{"success": true,"apiKey":"wa_live_new_secret_..."}',
 },
 {
  method: 'PATCH',
  path: '/users/:id',
  desc: 'Update data pengguna: nama, role, kuota harian, atau sesi yang ditugaskan.',
  auth: 'JWT (Admin)',
  curl: `curl -s -X PATCH ${API_BASE}/users/usr_abc123 \\\n
 -H"Authorization: Bearer ***" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"quotaPerDay":5000,"role":"subscription"}' \\\n
 | jq .`,
  body: '{\n"quotaPerDay":5000,\n"role":"subscription"\n}',
  response: '{"success": true,"user": {"id":"usr_abc123","quotaPerDay":5000}}',
 },
 {
  method: 'DELETE',
  path: '/users/:id',
  desc: 'Hapus akun pengguna. Akun dengan sesi aktif akan ditolak.',
  auth: 'JWT (Admin)',
  curl: `curl -s -X DELETE ${API_BASE}/users/usr_abc123 \\\n
 -H"Authorization: Bearer ***" \\\n
 | jq .`,
  response: '{"success": true,"message":"User berhasil dihapus"}',
 },
 {
  method: 'POST',
  path: '/users/:id/reset-password',
  desc: 'Reset password pengguna tanpa perlu password lama. Minimal 6 karakter.',
  auth: 'JWT (Admin)',
  curl: `curl -s -X POST ${API_BASE}/users/usr_abc123/reset-password \\\n
 -H"Authorization: Bearer ***" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"password":"newpassword123"}' \\\n
 | jq .`,
  body: '{\n"password":"newpassword123"\n}',
  response: '{"success": true,"message":"Password berhasil direset"}',
 }, ],
 },
 {
 id: 'webhooks',
 label: 'Webhooks',
 category: 'api',
 icon: <Webhook size={15} />,
 intro: 'Kirim event ke aplikasi lain. Setiap kiriman masuk antrean, ditandatangani HMAC-SHA256, dan dicoba ulang bila gagal. Cakupan bisa dibatasi per sesi, per jenis chat, dan per isi pesan.',
 endpoints: [
 {
 method: 'GET',
 path: '/webhooks',
 desc: 'Daftar webhook akun. Secret hanya ditampilkan dalam bentuk tersamarkan (whse••••ef53).',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s ${API_BASE}/webhooks \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"webhooks":[{"id":"whk_ab12cd34","url":"https://my-app.com/wa-webhook","events":["message.received"],"secret":"whse••••ef53","status":"active","sessionId":null,"chatTypes":["private"],"matchType":null,"matchValue":null}]}',
 },
 {
  method: 'POST',
  path: '/webhooks',
  desc: 'Daftarkan webhook. Secret dikembalikan HANYA di respons ini. sessionId membatasi ke satu sesi (kosong = semua); chatTypes default ["private"]; matchType + matchValue menyaring isi pesan (kosong = semua pesan).',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/webhooks \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"url":"https://my-app.com/wa-webhook","events":["message.received"],"sessionId":null,"chatTypes":["private"],"matchType":"keyword","matchValue":"harga,ongkir"}' \\\n
 | jq .`,
  body: '{\n  "url": "https://my-app.com/wa-webhook",\n  "events": ["message.received"],\n  "sessionId": null,\n  "chatTypes": ["private"],\n  "matchType": "keyword",\n  "matchValue": "harga,ongkir"\n}',
  response: '{"success":true,"webhookId":"whk_ab12cd34","status":"active","secret":"whsec_9f3a...","events":["message.received"],"sessionId":null,"chatTypes":["private"],"matchType":"keyword","matchValue":"harga,ongkir","catatan":"Simpan secret ini sekarang. Nilainya tidak akan ditampilkan lagi."}',
 },
 {
  method: 'PATCH',
  path: '/webhooks/:id',
  desc: 'Ubah URL, event, status, cakupan sesi, jenis chat, atau filter isi pesan. Secret tidak berubah. Kirim matchType: null untuk melepas filter.',
  auth: 'X-API-Key',
  curl: `curl -s -X PATCH ${API_BASE}/webhooks/whk_ab12cd34 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"matchType":"contains","matchValue":"invoice"}' | jq .`,
  body: '{\n  "matchType": "contains",\n  "matchValue": "invoice"\n}',
  response: '{"success":true,"webhook":{"id":"whk_ab12cd34","events":["message.received"],"chatTypes":["private"],"matchType":"contains","matchValue":"invoice","status":"active"}}',
 },
 {
  method: 'POST',
  path: '/webhooks/:id/rotate-secret',
  desc: 'Terbitkan secret baru. Dipakai bila salinan secret lama hilang — menghapus lalu mendaftar ulang akan ikut menghapus riwayat pengiriman.',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/webhooks/whk_ab12cd34/rotate-secret \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"success":true,"webhookId":"whk_ab12cd34","secret":"whsec_7c21...","catatan":"Perbarui secret di penerima sekarang."}',
 },
 {
  method: 'POST',
  path: '/webhooks/:id/test',
  desc: 'Kirim payload uji langsung (bukan lewat antrean) dan kembalikan status code penerima beserta cuplikan balasannya.',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/webhooks/whk_ab12cd34/test \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"success":true,"statusCode":200,"durationMs":527,"responsePreview":"{\\"ok\\":true}"}',
 },
 {
  method: 'GET',
  path: '/webhooks/:id/deliveries',
  desc: 'Riwayat percobaan pengiriman. Filter status=pending|success|failed.',
  auth: 'X-API-Key',
  curl: `curl -s "${API_BASE}/webhooks/whk_ab12cd34/deliveries?status=failed" \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"deliveries":[{"id":"whd_1a2b","event":"message.received","status":"failed","attempts":5,"lastStatusCode":404,"lastError":"HTTP 404 Not Found"}],"total":1,"page":1,"totalPages":1}',
 },
 {
  method: 'POST',
  path: '/webhooks/deliveries/:id/retry',
  desc: 'Masukkan kembali satu pengiriman yang gagal ke antrean.',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/webhooks/deliveries/whd_1a2b/retry \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"success":true,"message":"Pengiriman dimasukkan kembali ke antrean"}',
 },
 ],
 notes: [
 'Header setiap kiriman: X-WA-Webhook-Id (ID webhook pengirim, untuk memilih secret yang tepat), X-WA-Event, X-WA-Delivery (unik per pemancaran, sama dengan deliveryId di payload), X-WA-Idempotency-Key (stabil untuk kejadian yang sama), X-WA-Retry-Count (0 = percobaan pertama), X-WA-Timestamp, X-WA-Signature.',
 'Dedupe di penerima pakai X-WA-Idempotency-Key, bukan X-WA-Delivery. Kuncinya diturunkan dari isi kejadian (msg_<sesi>_<waMessageId>, ack_<sesi>_<waMessageId>_<status>, sess_<sesi>_<status>_<waktu>, stall_<sesi>_<since>, move_<sesi>_<waktu>), jadi pesan yang dikirim ulang setelah reconnect menghasilkan kunci yang sama.',
 'Secret bersifat per webhook. Bila satu penerima menerima kiriman dari beberapa webhook, petakan X-WA-Webhook-Id ke secret masing-masing. Jangan dedupe hanya dengan deliveryId — satu event bisa masuk ke beberapa webhook dengan deliveryId sama tetapi tanda tangan berbeda; kuncinya X-WA-Webhook-Id + X-WA-Delivery.',
 'Tanda tangan: sha256=HMAC_SHA256(secret, `${timestamp}.${body}`). Tolak bila selisih timestamp lebih dari 300 detik.',
 'Percobaan ulang: 1m → 5m → 30m → 2h → 6h, maksimal 5 kali. HTTP 4xx (selain 408/429) dianggap permanen.',
 'Masa simpan body: setelah pengiriman selesai, body dikosongkan setelah WEBHOOK_PAYLOAD_RETENTION_HOURS jam (default 24). Barisnya tetap ada sebagai jejak audit. Pengiriman gagal yang lebih lama dari itu tidak bisa diulang — endpoint retry membalas 409, bukan 404.',
 'session.status hanya dipancarkan untuk perubahan yang bertahan (jeda minimum 30 detik), supaya koneksi yang naik-turun tidak membanjiri penerima.',
 'queue.stalled: antrean sesi tertahan karena sesi terputus. Dipancarkan sekali per kejadian putus: langsung bila sesi butuh tindakan (logout, reconnect dihentikan), atau setelah 30 menit bila sesi masih menyambung ulang. data: {sessionId, status, reason, needsAction, since, pending, pendingPriority, batchIds}. Pemilik sesi juga mendapat email bila SMTP aktif.',
 'queue.moved: antrean blast dipindah dari sesi yang putus ke sesi lain, otomatis (switch Auto-Rotate, default mati) atau manual (/queue/move). data: {fromSessionId, cause (auto|manual), moved, byTarget, remaining, remainingPriority, batchIds, note, at}.',
 'Filter isi pesan memakai istilah yang sama dengan aturan chatbot: exact (sama persis), contains (mengandung), keyword (daftar dipisah koma, salah satu cocok sebagai kata utuh), regex (pola, tidak peka huruf besar). Tanpa filter, semua pesan diteruskan.',
 'Filter hanya dinilai untuk event yang membawa pesan (message.received). message.status, session.status, queue.stalled, dan queue.moved tetap terkirim karena tidak punya teks untuk dicocokkan. Pesan bergambar dinilai dari caption-nya; pesan tanpa teks sama sekali tidak lolos filter.',
 ],
 },
 {
 id: 'chatbot',
 label: 'Chatbot',
 category: 'api',
 icon: <Bot size={15} />,
 intro: 'Balas otomatis pesan masuk dengan aturan. Cocok untuk menu, jam buka, dan jawaban berulang — tanpa LLM, jadi hasilnya bisa diprediksi. Hanya berlaku di chat pribadi.',
 endpoints: [
 {
 method: 'GET',
 path: '/chatbot/flows',
 desc: 'Daftar aturan milik akun, urut prioritas.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s ${API_BASE}/chatbot/flows \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"flows":[{"id":"bot_1a2b3c","sessionId":null,"name":"Menu utama","enabled":true,"priority":100,"matchType":"keyword","matchValue":"menu,bantuan","replyText":"Ketik angka:\\n1. Harga\\n2. Jam buka","steps":null,"cooldownSeconds":0}]}',
 },
 {
  method: 'POST',
  path: '/chatbot/flows',
  desc: 'Tambah aturan. matchType: exact | contains | keyword | regex. sessionId kosong = semua sesi. Wajib punya replyText, replyMessage, atau steps. replyMessage = balasan teks/media/lokasi ({type:"text",text} | {type:"media",mediaUrl,mediaType,fileName?,text?} | {type:"location",location:{latitude,longitude,name?,address?}}). templateId + templateTitle menandai isi berasal dari template dashboard. {{nama}} dan {{phone}} diisi dari pengirim; spintax {a|b} dipilih per kiriman.',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/chatbot/flows \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"name":"Menu utama","matchType":"keyword","matchValue":"menu,bantuan","replyText":"Ketik 1 untuk harga, 2 untuk jam buka.","priority":100}' \\\n
 | length`,
  body: '{\n  "name": "Menu utama",\n  "matchType": "keyword",\n  "matchValue": "menu,bantuan",\n  "replyText": "Ketik 1 untuk harga, 2 untuk jam buka.",\n  "priority": 100,\n  "sessionId": null\n}',
  response: '{"success":true,"flow":{"id":"bot_1a2b3c","name":"Menu utama","enabled":true,"matchType":"keyword","matchValue":"menu,bantuan"}}',
 },
 {
  method: 'PATCH',
  path: '/chatbot/flows/:id',
  desc: 'Ubah aturan. Field yang dikirim saja yang berubah, jadi menonaktifkan cukup dengan {"enabled":false}. templateId: null melepas aturan dari template (isi terakhir tetap dipakai). Aturan hasil ubahan tetap harus punya balasan.',
  auth: 'X-API-Key',
  curl: `curl -s -X PATCH ${API_BASE}/chatbot/flows/bot_1a2b3c \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"replyText":"Ketik 1 untuk harga, 2 untuk jam buka, 3 untuk alamat."}' | jq .`,
  body: '{\n  "replyText": "Ketik 1 untuk harga, 2 untuk jam buka, 3 untuk alamat."\n}',
  response: '{"success":true,"flow":{"id":"bot_1a2b3c","replyText":"Ketik 1 untuk harga, 2 untuk jam buka, 3 untuk alamat."}}',
 },
 {
  method: 'DELETE',
  path: '/chatbot/flows/:id',
  desc: 'Hapus aturan. Percakapan yang sedang berjalan di aturan ini ikut dihentikan.',
  auth: 'X-API-Key',
  curl: `curl -s -X DELETE ${API_BASE}/chatbot/flows/bot_1a2b3c \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"success":true,"deleted":"bot_1a2b3c"}',
 },
 {
  method: 'POST',
  path: '/chatbot/test',
  desc: 'Uji aturan TANPA mengirim WhatsApp. Kembalikan balasan yang AKAN dikirim (replyMessage lengkap, flowName), termasuk langkah alur berikutnya. Kirim currentFlowId + currentStep untuk menguji jawaban menu.',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/chatbot/test \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"sessionId":"sess-abc","text":"menu"}' | jq .`,
  body: '{\n  "sessionId": "sess-abc",\n  "text": "menu"\n}',
  response: '{"optOut":false,"matched":true,"reply":"Ketik 1 untuk harga, 2 untuk jam buka.","replyMessage":{"type":"text","text":"Ketik 1 untuk harga, 2 untuk jam buka."},"flowId":"bot_1a2b3c","flowName":"Menu utama","ulang":false,"nextStep":null,"selesai":true,"totalAturanDiperiksa":3}',
 },
 {
  method: 'PUT',
  path: '/chatbot/templates/:templateId',
  desc: 'Dipanggil dashboard saat template diubah: perbarui isi (replyMessage) dan judul di semua aturan milik akun ini yang memakai templateId tersebut.',
  auth: 'X-API-Key',
  curl: `curl -s -X PUT ${API_BASE}/chatbot/templates/42 \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"title":"Brosur","replyMessage":{"type":"text","text":"Halo {{nama}}"}}' | jq .`,
  body: '{\n  "title": "Brosur",\n  "replyMessage": { "type": "text", "text": "Halo {{nama}}" }\n}',
  response: '{"success":true,"templateId":"42","updated":2}',
 },
 {
  method: 'DELETE',
  path: '/chatbot/templates/:templateId',
  desc: 'Dipanggil dashboard saat template dihapus: aturan yang memakainya dinonaktifkan (tidak dihapus) sampai diberi template pengganti.',
  auth: 'X-API-Key',
  curl: `curl -s -X DELETE ${API_BASE}/chatbot/templates/42 \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"success":true,"templateId":"42","total":2,"disabled":2}',
 },
 {
  method: 'POST',
  path: '/chatbot/sessions/resume',
  desc: 'Aktifkan bot lagi untuk satu kontak yang sedang dijeda karena operator membalas manual (jeda bawaan 24 jam).',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/chatbot/sessions/resume \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"sessionId":"sess-abc","contactPhone":"628123456789"}' | jq .`,
  body: '{\n  "sessionId": "sess-abc",\n  "contactPhone": "628123456789"\n}',
  response: '{"success":true}',
 },
 {
  method: 'GET',
  path: '/chatbot/sessions',
  desc: 'Posisi percakapan yang sedang berjalan: kontak mana ada di alur mana, dan apakah bot sedang dijeda.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s "${API_BASE}/chatbot/sessions?limit=50" \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"sessions":[{"sessionId":"sess-abc","contactPhone":"628123456789","currentStep":"harga","flowName":"Menu utama","botPausedUntil":null,"lastActivityAt":"2026-11-13 14:02:11"}]}',
 },
 {
  method: 'GET',
  path: '/chatbot/optouts',
  desc: 'Kontak yang mengirim STOP/BERHENTI. Bot tidak membalas mereka.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s ${API_BASE}/chatbot/optouts \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"optouts":[{"sessionId":"sess-abc","contactPhone":"628123456789","reason":"permintaan pengguna","createdAt":"2026-11-13 14:05:00"}]}',
 },
 {
  method: 'POST',
  path: '/chatbot/optouts',
  desc: 'Daftarkan opt-out secara manual, mis. permintaan lewat telepon.',
  auth: 'X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/chatbot/optouts \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"sessionId":"sess-abc","contactPhone":"628123456789","reason":"minta lewat telepon"}' | jq .`,
  body: '{\n  "sessionId": "sess-abc",\n  "contactPhone": "628123456789",\n  "reason": "minta lewat telepon"\n}',
  response: '{"success":true}',
 },
 {
  method: 'DELETE',
  path: '/chatbot/optouts',
  desc: 'Cabut opt-out. Kontak kembali menerima balasan bot.',
  auth: 'X-API-Key',
  curl: `curl -s -X DELETE "${API_BASE}/chatbot/optouts?sessionId=sess-abc&contactPhone=628123456789" \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
  response: '{"success":true}',
 },
 ],
 notes: [
 'Urutan pemeriksaan: opt-out → bot dijeda (takeover operator) → aturan aktif → prioritas terkecil menang.',
 'Balasan masuk antrean prioritas tinggi: tetap tercatat di tabel messages, tetap kena pacing anti-ban, dan tetap terlihat di panel.',
 'Sebelum mengirim, sistem mengirim sinyal "sedang mengetik" lebih dulu, dengan durasi mengikuti panjang balasan (maksimum 8 detik).',
 'Human takeover: begitu operator membalas manual dari nomor yang sama (tanpa batchId), bot berhenti 24 jam untuk kontak itu.',
 'Grup selalu dilewati — membalas grup otomatis adalah cara tercepat dilaporkan.',
 'Pengirim berbentuk @lid diselesaikan ke nomor aslinya lewat tabel lid_mappings. Bila belum ada pemetaan, bot diam.',
 ],
 },
 {
 id: 'logs',
 label: 'API Logs & Maintenance',
 category: 'api',
 icon: <ScrollText size={15} />,
 intro: 'Audit riwayat mutasi API, pelacakan error, dan panduan otomasi retensi log database via Linux Crontab.',
 endpoints: [
 {
 method: 'GET',
 path: '/api-logs',
 desc: 'Ambil daftar riwayat log request API dengan pagination dan filter status.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s"${API_BASE}/api-logs?page=1&limit=25&status=error" \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"logs": [{"id":"log_123","method":"POST","endpoint":"/messages/send","statusCode": 400,"durationMs": 4,"errorMessage":"Nomor tidak valid"}],"total": 1,"totalPages": 1}',
 },
 {
 method: 'DELETE',
 path: '/api-logs',
 desc: 'Hapus satu atau beberapa baris log API berdasarkan array ID.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X DELETE ${API_BASE}/api-logs \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"ids": ["log_123","log_456"]}' | jq .`,
 body: '{\n"ids": ["log_123","log_456"]\n}',
 response: '{"success": true,"message":"2 log berhasil dihapus"}',
 },
 {
 method: 'POST',
 path: '/api-logs/clear',
 desc: 'Pembersihan log lama (retensi). Parameter olderThanDays menentukan usia log yang dihapus.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/api-logs/clear \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"olderThanDays": 7}' | jq .`,
 body: '{\n"olderThanDays": 7\n}',
 response: '{"success": true,"deleted": 142,"message":"142 log lebih lama dari 7 hari berhasil dibersihkan"}',
 },
 ],
 },
 {
 id: 'usage',
 label: 'Usage & Health',
 category: 'api',
 icon: <Activity size={15} />,
 intro: 'Cek kesehatan gateway dan status penggunaan kuota pengiriman pesan akun.',
 endpoints: [
 {
 method: 'GET',
 path: '/usage',
 desc: 'Cek kuota akun. Yang ditegakkan adalah quotaLimit per quotaPeriod: lihat usedInPeriod & remainingInPeriod (null untuk admin). quotaResetAt null berarti periode lama sudah lewat dan periode baru mulai saat pesan berikutnya. Field lama tetap ada: usedToday = pesan sejak 00:00 WIB, remaining = remainingInPeriod, quotaPerDay hanya informasi (tidak ditegakkan).',
 auth: 'X-API-Key',
 curl: `curl -s ${API_BASE}/usage \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"quotaPerDay": 1000,"usedToday": 15,"remaining": 6985,"quotaLimit": 7000,"usedInPeriod": 15,"quotaPeriod":"weekly","quotaResetAt":"2026-12-07T03:00:00.000Z","remainingInPeriod": 6985}',
 },
 {
 method: 'GET',
 path: '/health',
 desc: 'Cek kesehatan server gateway tanpa autentikasi.',
 auth: 'Publik',
 curl: `curl -s ${API_BASE}/health | jq .`,
 response: '{"status":"ok","uptime": 1234.5,"sessions": 1}',
 },

 {
  method: 'GET',
  path: '/metrics',
  desc: 'Laporan metrik agregat seluruh sesi: throughput, latensi, dan distribusi status pengiriman.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/metrics \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"metrics": [{"sessionId":"sess-mttrskn5","sentToday": 15,"failedToday": 0}]}',
 },
 {
  method: 'GET',
  path: '/sessions/:id/metrics',
  desc: 'Laporan metrik satu sesi, termasuk status engine anti-ban (warmup, rate limiter, recovery phase).',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/sessions/sess-mttrskn5/metrics \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"metrics": {"sessionId":"sess-mttrskn5","sentToday": 15,"warmupDay": 3}}',
 }, ],
 },
 {
 id: 'blast-auth',
 label: 'Blast Dashboard SSO & PIN',
 category: 'api',
 icon: <LockIcon size={15} />,
 intro: 'Mekanisme One-Time Magic Launch Token dan verifikasi handshake 6-digit PIN untuk login WhatsApp Blast Dashboard tanpa password konvensional.',
 endpoints: [
 {
 method: 'POST',
 path: '/auth/blast-pin',
 desc: 'Atur atau ubah 6-digit PIN keamanan numerik akun untuk otorisasi WhatsApp Blast Dashboard.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/auth/blast-pin \\\n -H"X-API-Key: ${getUserApiKey()}" \\\n -H"Content-Type: application/json" \\\n -d '{"pin":"123456"}' | jq .`,
 body: '{\n"pin":"123456"\n}',
 response: '{"success": true,"message":"PIN keamanan Blast Dashboard berhasil disimpan!"}',
 },
 {
 method: 'POST',
 path: '/auth/blast-launch',
 desc: 'Generate link peluncuran sekali pakai (One-Time Launch Token, TTL 10 menit). Membutuhkan PIN akun sudah tersetting.',
 auth: 'JWT atau X-API-Key',
 curl: `curl -s -X POST ${API_BASE}/auth/blast-launch \\\n -H"X-API-Key: ${getUserApiKey()}" | jq .`,
 response: '{"success": true,"token":"blst_7fa8b9c...","launchUrl":"http://localhost:8085/auth/launch?token=blst_7fa8b9c...","expiresInSeconds": 600,"hasBlastPin": true}',
 },
 {
 method: 'POST',
 path: '/auth/verify-blast-launch',
 desc: 'Dipanggil halaman masuk Blast Dashboard dengan token dari link akses (persisten, berlaku sampai di-generate ulang) dan PIN 6 angka. Mengembalikan profil + API key bila PIN benar. 5 PIN salah mengunci akun ini 15 menit (429); akun suspended ditolak (403). Kuota memakai nilai efektif.',
 auth: 'Publik (token link + PIN)',
 curl: `curl -s -X POST ${API_BASE}/auth/verify-blast-launch \\\n -H"Content-Type: application/json" \\\n -d '{"token":"blst_7fa8b9c...","pin":"123456"}' | jq .`,
 body: '{\n"token":"blst_7fa8b9c...",\n"pin":"123456"\n}',
 response: '{"success": true,"user": {"id":"usr_abc","name":"Budi","email":"budi@example.com","role":"user","apiKey":"wa_live_sec_...","quotaPerWeek": 700,"quotaLimit": 700,"usedInPeriod": 12,"quotaPeriod":"weekly","quotaResetAt":"2026-12-07T03:00:00.000Z","remainingInPeriod": 688}}',
 },
 ],
 },
 {
 id: 'media',
 label: 'Media & Files',
 category: 'api',
 icon: <HardDrive size={15} />,
 intro: 'Unggah dan kelola berkas media yang dipakai saat mengirim pesan. Berkas yang diunggah menghasilkan ID yang bisa langsung dipakai sebagai mediaUrl pada endpoint kirim pesan.',
 endpoints: [
 {
  method: 'POST',
  path: '/media/upload',
  desc: 'Unggah berkas media. Menerima JSON base64 (field data atau base64) maupun binary body dengan header X-File-Name.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/media/upload \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"data":"<base64>","mimeType":"image/jpeg","fileName":"foto.jpg"}' \\\n
 | jq .`,
  body: '{\n"data":"<base64>",\n"mimeType":"image/jpeg",\n"fileName":"foto.jpg"\n}',
  response: '{"success": true,"id":"a1b2c3d4e5f6a7b8c9d0e1f2.jpg","url":"/api/v1/media/a1b2c3d4e5f6a7b8c9d0e1f2.jpg"}',
 },
 {
  method: 'GET',
  path: '/media/:id',
  desc: 'Ambil berkas media berdasarkan ID. Endpoint ini publik tanpa autentikasi agar bisa dibaca WhatsApp saat mengunduh media.',
  auth: 'Publik',
  curl: `curl -s -X GET ${API_BASE}/media/a1b2c3d4e5f6a7b8c9d0e1f2.jpg \\\n
 | jq .`,
  response: '<binary image/jpeg>',
 },
 {
  method: 'DELETE',
  path: '/media/:id',
  desc: 'Hapus berkas media dari penyimpanan server.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X DELETE ${API_BASE}/media/a1b2c3d4e5f6a7b8c9d0e1f2.jpg \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"message":"Media berhasil dihapus"}',
 },
 ],
},
 {
 id: 'queue-batches',
 label: 'Queue & Batches',
 category: 'api',
 icon: <Layers size={15} />,
  intro: 'Kontrol kampanye massal dan antrean pengiriman. batchId berasal dari klien (mis. camp_12) atau dari respons send-bulk. Hanya batch milik sendiri yang boleh dikontrol; batch milik user lain dibalas 403.',
 endpoints: [
 {
  method: 'GET',
  path: '/batches/:batchId/status',
  desc: 'Status satu batch kampanye: apakah sedang dijeda dan berapa pesan yang tersisa.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/batches/batch_789/status \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"isPaused": false, "reason": null, "activeCount": 0}',
 },
 {
  method: 'GET',
  path: '/batches/:batchId/summary',
  desc: 'Ringkasan satu kampanye untuk polling: hitungan per status atas SELURUH pesan batch (dari SQL), pending (queued+pending+pacing+sending), done (true bila semua pesan sudah final), status jeda batch, dan daftar penerima tanpa payload maks. 5.000 baris (truncated=true bila lebih). updatedAt = waktu perubahan status terakhir.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/batches/camp_12/summary \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"batchId":"camp_12","total": 3,"byStatus":{"queued":1,"pending":0,"pacing":0,"sending":0,"sent":1,"delivered":0,"read":0,"failed":1,"invalid_number":0,"not_registered":0,"cancelled":0},"pending": 1,"done": false,"truncated": false,"isPaused": false,"pauseReason": null,"recipients":[{"id":"msg_a1b2c3","to":"6281234567890","sessionId":"sess-mttrskn5","status":"sent","errorDetail": null,"createdAt":"2026-12-01T09:00:00.000Z","updatedAt":"2026-12-01T09:00:41.000Z"}]}',
 },
 {
  method: 'POST',
  path: '/batches/:batchId/pause',
  desc: 'Jeda seluruh pengiriman dalam satu batch kampanye. Parameter reason bersifat opsional.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/batches/batch_789/pause \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"reason":"Menunggu approval klien"}' \\\n
 | jq .`,
  body: '{\n"reason":"Menunggu approval klien"\n}',
  response: '{"success": true,"paused": true}',
 },
 {
  method: 'POST',
  path: '/batches/:batchId/resume',
  desc: 'Lanjutkan kembali batch kampanye yang dijeda.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/batches/batch_789/resume \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"paused": false}',
 },
 {
  method: 'POST',
  path: '/batches/:batchId/clear',
  desc: 'Batalkan dan kosongkan sisa antrean dalam satu batch kampanye.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X POST ${API_BASE}/batches/batch_789/clear \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"success": true,"cleared": 12}',
 },
 {
  method: 'GET',
  path: '/messages/:sessionId',
  desc: 'Riwayat pesan dengan paginasi dan filter (limit maks. 200, offset, status, batchId, phones). Gunakan nilai all atau auto pada sessionId untuk menggabungkan seluruh sesi. mediaBase64 tidak pernah dikirim di daftar (diganti hasMedia). fields=lite hanya mengirim field tabel antrean dan memotong teks/caption ke 200 karakter. pacingSince = awal jeda yang sedang berjalan (epoch ms); sisa jeda = pacingSince + jitterDelayMs - serverNow. serverNow (epoch ms) ikut dikirim supaya klien bisa menyelaraskan hitung mundur dengan jam server.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET"${API_BASE}/messages/all?limit=50&status=delivered&batchId=batch_789&fields=lite" \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"messages": [{"id":"msg_abc123","to":"6281234567890","status":"delivered","mode":"text","text":"Halo","hasMedia": false}],"total": 1,"serverNow": 1796160000000}',
 },
 ],
},
 {
 id: 'settings',
 label: 'Settings & Auto-Rotate',
 category: 'api',
 icon: <Settings size={15} />,
 intro: 'Konfigurasi tingkat sistem (khusus Admin) dan strategi Auto-Rotate sesi untuk pemerataan beban pengiriman antar nomor.',
 endpoints: [
 {
  method: 'GET',
  path: '/settings',
  desc: 'Ambil konfigurasi sistem: status Google OAuth, pendaftaran publik, Turnstile, dan integrasi eksternal. Khusus Admin.',
  auth: 'JWT (Admin)',
  curl: `curl -s -X GET ${API_BASE}/settings \\\n
 -H"Authorization: Bearer ***" \\\n
 | jq .`,
  response: '{"settings": {"googleAuthEnabled": false,"registrationEnabled": true,"hasClientSecret": true}}',
 },
 {
  method: 'PATCH',
  path: '/settings',
  desc: 'Update konfigurasi sistem. Client secret yang dikirim akan disimpan, nilai kosong diabaikan. Khusus Admin.',
  auth: 'JWT (Admin)',
  curl: `curl -s -X PATCH ${API_BASE}/settings \\\n
 -H"Authorization: Bearer ***" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"registrationEnabled":false}' \\\n
 | jq .`,
  body: '{\n"registrationEnabled":false\n}',
  response: '{"success": true,"message":"Pengaturan berhasil disimpan"}',
 },
 {
  method: 'GET',
  path: '/autorotate/settings',
  desc: 'Ambil konfigurasi Auto-Rotate milik akun: status aktif, strategi, dan interval rotasi.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/autorotate/settings \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"settings": {"enabled": true,"strategy":"least_loaded","rotateOnDisconnect": true,"stickySession": true,"poolSessions": [],"pindahSaatPutus": false}}',
 },
 {
  method: 'PATCH',
  path: '/autorotate/settings',
  desc: 'Update konfigurasi Auto-Rotate akun: aktifkan/nonaktifkan, pilih strategi, dan atur daftar sesi dalam pool. rotateOnLimit/rotateOnDisconnect/rotateOn463 hanya berlaku untuk pesan BARU. pindahSaatPutus (default false) memindahkan pesan yang sudah mengantre di sesi yang putus: setelah 30 menit menyambung ulang, atau langsung bila logout/reconnect dihentikan; hanya pesan Auto-Rotate (atau ke sesi tertentu bila enabled + rotateOnDisconnect).',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X PATCH ${API_BASE}/autorotate/settings \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 -H"Content-Type: application/json" \\\n
 -d '{"enabled":true,"strategy":"least_loaded"}' \\\n
 | jq .`,
  body: '{\n"enabled":true,\n"strategy":"least_loaded"\n}',
  response: '{"success": true,"message":"Pengaturan Auto-Rotate akun Anda berhasil diperbarui."}',
 },
 {
  method: 'GET',
  path: '/autorotate/status',
  desc: 'Status Auto-Rotate per sesi: mana yang masuk pool, beban terakhir, dan kapan terakhir dipakai.',
  auth: 'JWT atau X-API-Key',
  curl: `curl -s -X GET ${API_BASE}/autorotate/status \\\n
 -H"X-API-Key: ${getUserApiKey()}" \\\n
 | jq .`,
  response: '{"sessions": [{"id":"sess-mttrskn5","name":"Akun Utama","status":"connected","inPool": true}]}',
 },
 ],
},
 {
 id: 'admin',
 label: 'Admin & Audit',
 category: 'api',
 icon: <ShieldAlert size={15} />,
 intro: 'Endpoint khusus Administrator untuk audit aktivitas pengguna. Membutuhkan role admin pada token yang dipakai.',
 endpoints: [
 {
  method: 'GET',
  path: '/admin/users/:id/logs',
  desc: 'Audit log dan aktivitas satu pengguna: riwayat request, error, dan perubahan data. Khusus Super Admin / Admin.',
  auth: 'JWT (Admin)',
  curl: `curl -s -X GET ${API_BASE}/admin/users/usr_abc123/logs \\\n
 -H"Authorization: Bearer ***" \\\n
 | jq .`,
  response: '{"logs": [{"id":"log_123","method":"POST","endpoint":"/messages/send","statusCode": 202}]}',
 },
 ],
},
];

const methodColor: Record<string, string> = {
 GET: 'bg-pine-soft/10 text-pine border-pine/30',
 POST: 'bg-sky-500/10 text-sky-400 border-sky-500/30',
 PUT: 'bg-violet-500/10 text-violet-400 border-violet-500/30',
 PATCH: 'bg-honey/10 text-honey border-honey-line/30',
 DELETE: 'bg-clay/10 text-clay border-clay-line/30',
};

export const Docs: React.FC = () => {
 const [activeSection, setActiveSection] = useState('requirements');
 const [copied, setCopied] = useState<string | null>(null);

 const copyCode = async (code: string, key: string) => {
 if (!(await salinTeks(code))) return;
 setCopied(key);
 setTimeout(() => setCopied(null), 2000);
 };

 const active = sections.find(s => s.id === activeSection) || sections[0];

 const systemSections = sections.filter(s => s.category === 'system');
 const apiSections = sections.filter(s => s.category === 'api');

 return (
 <div className="flex flex-col lg:flex-row gap-6">
 {/* Sidebar Navigation */}
 <aside className="w-full lg:w-64 shrink-0">
 <div className="sticky top-20 space-y-4">
 
 {/* Header Reference */}
 <div className="bg-surface border border-line rounded-md p-3.5 space-y-1">
 <div className="flex items-center gap-2 text-pine font-bold text-xs">
 <BookOpen size={16} />
 <span>Dokumentasi Gateway</span>
 </div>
 <p className="text-[11px] text-ink-muted leading-tight">
 Panduan produksi & referensi REST API Baileys v7
 </p>
 </div>

 {/* Group 1: Panduan Sistem */}
 <div className="space-y-1">
 <div className="px-3 py-1 text-[10px] font-bold text-ink-faint uppercase tracking-wider flex items-center gap-1.5">
 <Server size={11} className="text-pine" />
 <span>Panduan Sistem & Setup</span>
 </div>
 {systemSections.map(section => (
 <button
 key={section.id}
 onClick={() => setActiveSection(section.id)}
 className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-left text-xs font-medium transition cursor-pointer ${
 activeSection === section.id
 ? 'bg-pine-wash/70 text-pine-deep border border-pine-line/60 '
 : 'text-ink-muted hover:bg-surface hover:text-ink border border-transparent'
 }`}
 >
 <span className={activeSection === section.id ? 'text-pine' : 'text-ink-faint'}>
 {section.icon}
 </span>
 <span className="truncate">{section.label}</span>
 </button>
 ))}
 </div>

 {/* Group 2: Referensi API */}
 <div className="space-y-1 pt-2 border-t border-line/80">
 <div className="px-3 py-1 text-[10px] font-bold text-ink-faint uppercase tracking-wider flex items-center gap-1.5">
 <Terminal size={11} className="text-sky-400" />
 <span>Referensi Endpoint API</span>
 </div>
 {apiSections.map(section => (
 <button
 key={section.id}
 onClick={() => setActiveSection(section.id)}
 className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-left text-xs font-medium transition cursor-pointer ${
 activeSection === section.id
 ? 'bg-sky-950/70 text-sky-300 border border-sky-800/60 '
 : 'text-ink-muted hover:bg-surface hover:text-ink border border-transparent'
 }`}
 >
 <span className={activeSection === section.id ? 'text-sky-400' : 'text-ink-faint'}>
 {section.icon}
 </span>
 <span className="truncate">{section.label}</span>
 {section.endpoints && (
 <span className="ml-auto text-[10px] px-1.5 py-0.2 rounded-md bg-surface-sunken text-ink-muted font-mono border border-line">
 {section.endpoints.length}
 </span>
 )}
 </button>
 ))}
 </div>

 </div>
 </aside>

 {/* Main Content Area */}
 <main className="flex-1 min-w-0 space-y-4">
 
 {/* Header Section Banner */}
 <div className="bg-surface border border-line rounded-md p-5 sm:p-6 space-y-2">
 <div className="flex items-center gap-2.5">
 <div className={`p-2 rounded-md border ${
 active.category === 'system'
 ? 'bg-pine-wash/80 text-pine border-pine-line/60'
 : 'bg-sky-950/80 text-sky-400 border-sky-800/60'
 }`}>
 {active.icon}
 </div>
 <div>
 <span className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-sm border ${
 active.category === 'system'
 ? 'bg-pine-wash text-pine border-pine-line/50'
 : 'bg-sky-950 text-sky-400 border-sky-800/50'
 }`}>
 {active.category === 'system' ? 'Panduan Sistem' : 'API Endpoint Reference'}
 </span>
 <h2 className="text-lg sm:text-xl font-bold text-ink mt-1">{active.label}</h2>
 </div>
 </div>
 <p className="text-xs sm:text-sm text-ink-soft leading-relaxed pt-1">
 {active.intro}
 </p>
 </div>

 {/* Render Mode 1: SYSTEM GUIDE BLOCKS */}
 {active.category === 'system' && active.guideBlocks && (
 <div className="space-y-4">
 {active.guideBlocks.map((block, idx) => (
 <div key={idx} className="bg-surface border border-line rounded-md p-5 sm:p-6 space-y-3.5">
 <h3 className="text-sm sm:text-base font-bold text-ink flex items-center gap-2">
 <span className="w-1.5 h-4 bg-pine-soft rounded-sm" />
 {block.title}
 </h3>

 {block.desc && (
 <p className="text-xs sm:text-sm text-ink-soft leading-relaxed">
 {block.desc}
 </p>
 )}

 {/* Structured Key-Value List */}
 {block.items && (
 <div className="grid grid-cols-1 gap-2 pt-1">
 {block.items.map((it, i) => (
 <div key={i} className="p-3 bg-surface-sunken border border-line rounded-md space-y-1">
 <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
 <span className="text-xs font-semibold text-pine">{it.label}</span>
 <span className="text-xs font-mono text-ink">{it.value}</span>
 </div>
 {it.desc && (
 <p className="text-[11px] text-ink-muted pt-0.5">{it.desc}</p>
 )}
 </div>
 ))}
 </div>
 )}

 {/* Code Block Snippet */}
 {block.code && (
 <div className="space-y-1 pt-1">
 <div className="flex items-center justify-between text-[11px] text-ink-muted font-mono px-1">
 <span className="flex items-center gap-1">
 <Terminal size={12} className="text-pine" />
 <span>{block.lang || 'bash'}</span>
 </span>
 <button
 onClick={() => copyCode(block.code!, `block-${idx}`)}
 className="flex items-center gap-1 text-pine hover:text-pine-deep transition cursor-pointer font-sans"
 >
 {copied === `block-${idx}` ? <Check size={12} /> : <Copy size={12} />}
 <span>{copied === `block-${idx}` ? 'Tersalin!' : 'Salin Kode'}</span>
 </button>
 </div>
 <pre className="wa-codeblock text-xs font-mono">
 {block.code}
 </pre>
 </div>
 )}

 {/* Bullet Notes / Tips */}
 {block.notes && block.notes.length > 0 && (
 <div className="p-3 bg-pine-wash/20 border border-pine-line/40 rounded-md space-y-1.5 mt-2">
 <div className="text-[11px] font-semibold text-pine flex items-center gap-1.5">
 <Sparkles size={13} />
 <span>Catatan & Tips:</span>
 </div>
 <ul className="space-y-1 pl-4 list-disc text-xs text-ink-soft">
 {block.notes.map((note, nIdx) => (
 <li key={nIdx} className="leading-relaxed">{note}</li>
 ))}
 </ul>
 </div>
 )}

 {/* Callout Box */}
 {block.callout && (
 <div className={`p-3.5 rounded-md border flex items-start gap-2.5 text-xs ${
 block.callout.type === 'warning'
 ? 'bg-honey-wash/40 border-honey-line/50 text-honey-deep'
 : block.callout.type === 'tip'
 ? 'bg-pine-wash/40 border-pine-line/50 text-pine-deep'
 : 'bg-sea-wash/40 border-sea-line/50 text-sea-deep'
 }`}>
 {block.callout.type === 'warning' ? (
 <AlertTriangle size={16} className="text-honey shrink-0 mt-0.5" />
 ) : (
 <CheckCircle2 size={16} className="text-pine shrink-0 mt-0.5" />
 )}
 <span className="leading-relaxed">{block.callout.text}</span>
 </div>
 )}
 </div>
 ))}
 </div>
 )}

 {/* Render Mode 2: API ENDPOINT REFERENCE */}
 {active.category === 'api' && active.endpoints && (
 <div className="space-y-4">
 {active.endpoints.map((ep, idx) => (
 <div key={ep.path + idx} className="bg-surface border border-line rounded-md overflow-hidden">
 {/* Endpoint Header */}
 <div className="px-5 py-3.5 border-b border-line bg-surface-sunken/60 flex flex-wrap items-center justify-between gap-3">
 <div className="flex items-center gap-2.5 flex-wrap">
 <span className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono font-bold ${methodColor[ep.method]}`}>
 {ep.method}
 </span>
 <code className="text-xs sm:text-sm text-ink font-mono font-semibold">{ep.path}</code>
 </div>
 <span className="text-[10px] px-2.5 py-0.5 rounded-sm bg-surface-sunken border border-line text-ink-muted font-mono">
 {ep.auth}
 </span>
 </div>

 {/* Endpoint Details */}
 <div className="px-5 py-4 space-y-3.5">
 <p className="text-xs sm:text-sm text-ink-soft leading-relaxed">{ep.desc}</p>

 {ep.body && (
 <div className="space-y-1">
 <span className="text-[10px] font-bold text-ink-faint uppercase tracking-wider">
 Request Body (JSON)
 </span>
 <pre className="bg-surface-sunken border border-line rounded-md p-3 text-xs text-sky-300 font-mono overflow-x-auto">
 {ep.body}
 </pre>
 </div>
 )}

 <div className="space-y-1">
 <div className="flex items-center justify-between text-[10px] font-bold text-ink-faint uppercase tracking-wider">
 <span className="flex items-center gap-1">
 <Terminal size={12} className="text-pine" />
 <span>Contoh Perintah cURL (Live Key)</span>
 </span>
 <button
 onClick={() => copyCode(ep.curl, ep.path + idx)}
 className="flex items-center gap-1 text-pine hover:text-pine-deep transition cursor-pointer font-sans"
 >
 {copied === (ep.path + idx) ? <Check size={12} /> : <Copy size={12} />}
 <span>{copied === (ep.path + idx) ? 'Tersalin!' : 'Salin cURL'}</span>
 </button>
 </div>
 <pre className="wa-codeblock text-xs font-mono">
 {ep.curl}
 </pre>
 </div>

 {ep.response && (
 <div className="space-y-1">
 <span className="text-[10px] font-bold text-ink-faint uppercase tracking-wider">
 Contoh Response (HTTP 200)
 </span>
 <pre className="bg-surface-sunken border border-line rounded-md p-3 text-xs text-pine-deep font-mono overflow-x-auto">
 {ep.response}
 </pre>
 </div>
 )}
 </div>
 </div>
 ))}
 </div>
 )}

 {/* Catatan tingkat bagian: berlaku untuk semua endpoint di atasnya. */}
 {active.category === 'api' && active.notes && active.notes.length > 0 && (
 <div className="p-3.5 bg-pine-wash/20 border border-pine-line/40 rounded-md space-y-1.5">
 <div className="text-[11px] font-semibold text-pine flex items-center gap-1.5">
 <Sparkles size={13} />
 <span>Catatan Penting:</span>
 </div>
 <ul className="space-y-1 pl-4 list-disc text-xs text-ink-soft">
 {active.notes.map((note, nIdx) => (
 <li key={nIdx} className="leading-relaxed">{note}</li>
 ))}
 </ul>
 </div>
 )}

 </main>
 </div>
 );
};

export default Docs;
