# Tugas: Pasang Agent Office 3D dan sambungkan ke OpenCode

Dokumen ini adalah instruksi untuk agen OpenCode. Kerjakan berurutan, jangan melompat, dan laporkan hasil tiap tahap.

## Tujuan

Saya ingin melihat sesi OpenCode saya sebagai karakter di kantor 3D milik repo open source
`https://github.com/vitormenoli/agent-office-3d` (lisensi MIT). Saat OpenCode bekerja, karakter
bekerja. Saat OpenCode butuh izin, karakter menunggu. Saat selesai, karakter selesai.

Repo ini awalnya dibuat untuk Claude Code (lewat hooks). Adaptor OpenCode ada di roadmap-nya tetapi
belum dibuat. Pekerjaan utama kita adalah membuat adaptor OpenCode itu.

## Aturan keselamatan (wajib)

1. Bekerja hanya di dalam folder proyek ini. Jangan ubah file di luar folder, kecuali
   `~/.agent-office-3d` yang memang dipakai aplikasi ini.
2. Saya TIDAK memakai Claude Code. Saat `npm run setup` bertanya soal memasang hooks, pilih **Skip**.
   Jangan jalankan `npm run hooks:install`.
3. Jangan menulis API key, token, atau isi `~/.agent-office-3d/config.json` ke file yang akan di-commit,
   dan jangan menampilkannya penuh di laporan.
4. Jangan menebak format data. Kalau dokumentasi atau kode belum menjawab, baca lebih dulu,
   atau tanyakan kepada saya.
5. Sebelum perintah yang menghapus atau menimpa banyak file, minta konfirmasi.
6. Jangan hapus atau ubah file `LICENSE`.
7. Aturan Git: push hanya ke `origin` (fork saya, `Mhrrdikaaa`), tidak pernah ke `upstream`.
   Jangan membuat pull request ke repo asli, dan jangan membuat repo baru atau mengubah visibilitas
   repo, tanpa persetujuan saya. Minta konfirmasi sebelum `git push`, `git push --force`, atau
   `git reset --hard`.

## Tahap 1: Persiapan

1. Cek `node -v` (butuh 20.19 atau lebih baru), `npm -v`, `git --version`, dan `opencode --version`.
   Kalau ada yang kurang, hentikan dan beri tahu saya apa yang perlu dipasang.
2. Akun GitHub saya: `Mhrrdikaaa` (https://github.com/Mhrrdikaaa). Kita bekerja di **fork** saya,
   bukan di repo asli. Cek dulu apakah `gh` (GitHub CLI) terpasang dan sudah login (`gh auth status`).
3. Buat fork dan clone:
   - Jika `gh` siap: `gh repo fork vitormenoli/agent-office-3d --clone`
   - Jika tidak: minta saya menekan tombol **Fork** di halaman repo asli, lalu jalankan
     `git clone https://github.com/Mhrrdikaaa/agent-office-3d.git`
4. Masuk ke folder itu dan pastikan remote benar dengan `git remote -v`:
   - `origin` harus menunjuk ke `Mhrrdikaaa/agent-office-3d` (fork saya)
   - `upstream` harus menunjuk ke `vitormenoli/agent-office-3d` (repo asli). Tambahkan bila belum ada:
     `git remote add upstream https://github.com/vitormenoli/agent-office-3d.git`
5. Periksa identitas commit: `git config user.name` dan `git config user.email`. Jika kosong, tanyakan
   kepada saya, dan jangan mengubah konfigurasi global tanpa izin.
6. Buat cabang kerja: `git checkout -b opencode-adapter`.

## Tahap 2: Pasang dan uji tampilan

1. `npm install`
2. `npm run setup` (pilih **Skip** untuk hooks, lihat aturan 2).
3. `npm start`, lalu pastikan service jalan (default port 4317, bisa diubah lewat `AGENT_OFFICE_PORT`).
4. Buka `http://127.0.0.1:4317/#/office?demo=1` dan pastikan mode demo menampilkan kantor.
5. Di terminal lain jalankan `npm run simulate` untuk mengirim event simulasi, dan pastikan karakter bergerak.
6. Laporkan hasil tahap ini. Kalau gagal, sertakan pesan error lengkapnya.

## Tahap 3: Pelajari cara repo menerima event

Baca file berikut dan ringkas hasilnya dalam 10-15 baris:

- `docs/adapters.md` dan `docs/architecture.md`
- `docs/claude-code-integration.md` (daftar event dan field)
- `server/adapters/` (adaptor Claude Code sebagai contoh)
- `shared/protocol.ts` (atau file tipe event yang setara)
- `bin/claude-code-hook.mjs` yang dipasang ke `~/.agent-office-3d/bin/`, untuk melihat endpoint,
  header autentikasi, dan bentuk payload yang dikirim hook

Jawab pertanyaan ini dalam ringkasan:
- Endpoint HTTP atau WebSocket apa yang menerima event, dan bagaimana autentikasinya?
- Apa daftar event dan state agen yang dikenali (misalnya working, waiting, done, error)?
- Apakah ada antarmuka adaptor yang bisa ditambah tanpa mengubah inti, atau jalur terbaik adalah
  meniru payload hook Claude Code?

## Tahap 4: Tangkap event asli OpenCode

1. Jalankan server: `opencode serve --port 4096`.
2. Di terminal lain: `curl -N http://localhost:4096/event > events.txt`.
3. Di terminal ketiga, jalankan satu tugas kecil, misalnya
   `opencode run --attach http://localhost:4096 "jelaskan isi folder ini"`.
4. Hentikan `curl` setelah tugas selesai. Periksa `events.txt` dan daftar nama event yang muncul.
5. Kalau perlu, lihat spesifikasi API di `http://localhost:4096/doc`.
6. Jangan commit `events.txt`. Ringkas nama event dan field penting (id sesi, nama tool, status).

Catatan: nama endpoint dan event di atas berasal dari dokumentasi OpenCode yang saya baca, tetapi
belum diuji. Anggap itu petunjuk, dan verifikasi dengan hasil `events.txt`.

## Tahap 5: Tulis adaptor OpenCode

Buat dulu **Jalur A** (cepat, tanpa mengubah inti repo). Tawarkan **Jalur B** setelah A berjalan.

### Jalur A: skrip jembatan terpisah

- Buat folder `opencode-bridge/` dengan satu skrip Node (tanpa dependensi tambahan bila bisa).
- Skrip membaca aliran event OpenCode dari `/event`, memetakan ke event yang dikenali Agent Office
  (sesuai hasil Tahap 3), lalu mengirimkannya ke service lokal Agent Office dengan autentikasi yang benar.
- Pemetaan awal yang diharapkan (sesuaikan dengan hasil Tahap 3 dan 4):

| Kejadian di OpenCode | State di Agent Office |
|---|---|
| Sesi baru dibuat | agen masuk kantor (available) |
| Pemanggilan tool dimulai | working (tampilkan nama tool) |
| OpenCode meminta izin | waiting |
| Sesi kembali idle | done |
| Galat | error |
| Server OpenCode mati | disconnected |

- Satu sesi OpenCode = satu karakter. Beri nama tampilan dari id sesi atau judul sesi.
- Skrip harus tetap berjalan bila OpenCode belum menyala (coba sambung ulang tiap beberapa detik).
- Baca konfigurasi dari variabel lingkungan: `OPENCODE_URL` (default `http://localhost:4096`),
  `OPENCODE_SERVER_PASSWORD` (opsional), `AGENT_OFFICE_PORT`.
- Tambahkan `opencode-bridge/README.md` berisi cara menjalankan.

### Jalur B: adaptor resmi di `server/adapters/`

Hanya kerjakan setelah saya setuju. Ikuti pola adaptor yang ada, tambahkan tes, dan pastikan
`npm run check` lulus.

## Tahap 6: Uji ujung ke ujung

1. Jalankan `npm start`, `opencode serve --port 4096`, dan skrip jembatan.
2. Jalankan beberapa tugas lewat `opencode run --attach ...`, termasuk satu tugas yang memakai tool dan,
   kalau memungkinkan, satu yang meminta izin.
3. Buka `http://127.0.0.1:4317/#/office` (tanpa `?demo=1`) dan pastikan karakter muncul serta berubah state.
4. Jalankan `npm run check` untuk memastikan tidak ada yang rusak.

## Kriteria selesai

- Mode demo dan `npm run simulate` berjalan.
- Satu sesi OpenCode asli muncul sebagai karakter di kantor, dan state-nya berubah sesuai kerja OpenCode.
- Tidak ada hooks Claude Code yang terpasang, tidak ada rahasia di file yang di-commit.
- Cara menjalankan semuanya tertulis di `opencode-bridge/README.md`.
- Setelah saya setuju, perubahan di-commit di cabang `opencode-adapter` dan di-push ke fork saya
  (`origin`). Pastikan `git status` bersih dan tidak ada `events.txt` atau rahasia yang ikut ter-commit
  (cek dengan `git diff --stat` sebelum commit).

## Format laporan

Setelah tiap tahap, balas singkat dengan: apa yang dikerjakan, perintah penting yang dijalankan,
hasilnya (berhasil atau gagal), dan pertanyaan yang perlu saya jawab. Jangan lanjut ke tahap berikutnya
kalau ada yang gagal atau masih ambigu.
