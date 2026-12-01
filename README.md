# Panel Bot WhatsApp — Jasa Sumur Bor (Malang)

Panel web untuk bot WhatsApp AI Customer Service "Jasa Sumur Bor" (Malang):
login panel, QR / pairing WhatsApp, AI yang menjawab pelanggan (form 14 field,
validasi wilayah Malang), broadcast ke admin, pesan terjadwal, dan log.

Repo ini adalah **snapshot kode + konfigurasi aman** dari server lama
(InstaBox VPS, dibuat 2026-12-01). Semua rahasia dan data pelanggan
**sengaja tidak ada di repo** — lihat bagian "Yang TIDAK ada di repo".

---

## 1. Prasyarat (VPS baru)

- VPS **Debian 12/13 atau Ubuntu 22.04/24.04** (bersih), akses root / sudo.
- **Node.js v22.23.3** (versi persis server lama — `install.sh` menginstalnya).
- Nama domain / subdomain untuk panel, mis. `bot.agenaimuse.my.id`.
- Akun **Cloudflare** (Zero Trust) untuk tunnel — atau ganti cara akses publik Anda.
- Kunci API AI dari **token.fajriag.ai.id** (dashboard penyedia AI).
- Nomor WhatsApp admin penerima pesanan (format `62...`).
- HP dengan WhatsApp yang akan jadi nomor bot (untuk scan QR).

## 2. Instalasi

```bash
# Di VPS baru, sebagai root:
apt-get update && apt-get install -y git curl
git clone <URL-REPO-INI> panel-bot-whatsapp
cd panel-bot-whatsapp
bash install.sh /data/workspace/all-in-one
```

`install.sh` akan:

1. Menginstal **Node.js v22.23.3** + **cloudflared 2026.11.2**.
2. Menyalin kode ke `/data/workspace/all-in-one` dan `npm ci`.
3. **Meminta rahasia** (diketik tersembunyi, tidak dicetak ke log) lalu menulis
   `.env` (mode 600):
   - `AI_API_KEY` — kunci AI dari dashboard token.fajriag.ai.id
   - `ADMIN_PASSWORD` — kata sandi login panel, **minimal 8 karakter**,
     pilih sendiri yang kuat
   - Token tunnel Cloudflare — dari dashboard Cloudflare >
     Zero Trust > Tunnels > (tunnel Anda) > Configure > Install token
   - Nomor admin (opsional, bisa diisi nanti lewat panel)
4. Menyalin unit systemd `all-in-one` + `cloudflared`, lalu
   `enable` + `start` kedua service.

## 3. Isi file `.env` (semua variabel)

| Variabel | Wajib | Keterangan / dari mana |
|---|---|---|
| `PORT` | Tidak (default `3000`) | Port HTTP panel |
| `PUBLIC_URL` | Dianjurkan | URL publik panel, mis. `https://bot.agenaimuse.my.id` |
| `AI_BASE_URL` | Ya | Endpoint AI, default `https://token.fajriag.ai.id/v1` |
| `AI_MODEL` | Ya | Model AI, default `deepseek-v4.1-flash-1017-free` |
| `AI_API_KEY` | Ya | Kunci API AI — dashboard token.fajriag.ai.id |
| `ADMIN_PASSWORD` | Ya | Kata sandi login panel, min. 8 karakter, pilihan Anda |
| `WHATSAPP_BOT_NAME` | Tidak | Nilai awal nama bot (bila `data/settings.json` belum ada) |
| `WHATSAPP_WELCOME_MESSAGE` | Tidak | Nilai awal pesan sambutan |

Nomor admin **bukan** variabel `.env` — tersimpan di
`data/ai-settings.json` (field `adminWas`) dan diatur lewat panel
(Pengaturan → Nomor Admin) atau saat `install.sh` menanyakannya.

## 4. Pulihkan data (opsional)

Bila ada backup dari server lama, ekstrak lalu jalankan:

```bash
bash restore-data.sh /data/workspace/all-in-one ./backup-data
```

Yang bisa dipulihkan: `site.json`, `malang-areas.json`, `ai-settings.json`
(nomor admin), `settings.json`, `scheduled.json`. Script tidak akan menimpa
file yang sudah ada di server baru.

## 5. Gambar latar

`public/naruto-bg.jpg` (676 KB) **tidak ada di repo** karena snapshot GitHub
hanya menerima konten UTF-8. Ambil file asli dari tarball backup server lama
(`backup-panel-20261201.tar.gz` → `all-in-one/public/naruto-bg.jpg`), salin ke
`public/`, lalu `sudo systemctl restart all-in-one`.
Tanpa file ini panel tetap jalan — hanya tanpa gambar latar.
Lihat `public/naruto-bg.jpg.README`.

## 6. Login WhatsApp — WAJIB scan QR sekali

> **Sesi WhatsApp TIDAK bisa dimigrasi.** Folder `data/wa-auth/` berisi
> kredensial sesi yang terikat ke perangkat/server lama. Menyalinnya sama
> dengan membocorkan kunci akun, dan Baileys akan menolak sesi dari perangkat
> lain. Jadi di server baru Anda **harus login ulang satu kali**:

1. Buka panel di URL publik, login dengan kata sandi panel.
2. Di Dashboard, scan **QR WhatsApp** dengan HP nomor bot
   (atau pakai kode pairing bila tersedia).
3. Setelah terhubung, nomor bot tampil di status panel.

## 7. Checklist verifikasi

- [ ] `curl http://localhost:3000/health` → `{"ok":true,...}`
- [ ] `systemctl is-active all-in-one cloudflared` → keduanya `active`
- [ ] Login panel berhasil dengan kata sandi baru
- [ ] WhatsApp **Connected** (nomor bot tampil) setelah scan QR
- [ ] Section AI: health **terhubung** (latensi ~ratusan ms)
- [ ] Nomor admin terisi (Pengaturan → Nomor Admin Penerima Pesanan)
- [ ] Daftar lead/chat **mulai kosong** (normal — data pelanggan lama tidak migrasi)
- [ ] Kirim pesan uji dari HP lain ke nomor bot, pastikan AI menjawab
- [ ] Tes "Tes Kirim ke Admin" dari panel (sampai ke HP admin)

Perintah bantuan:

```bash
sudo systemctl status all-in-one cloudflared
sudo journalctl -u all-in-one -n 100 --no-pager
sudo journalctl -u cloudflared -n 50 --no-pager
```

## 8. Yang TIDAK ada di repo (dan kenapa)

| Tidak ada | Kenapa |
|---|---|
| `.env` (kunci AI, kata sandi panel) | Rahasia — dibuat baru saat instalasi |
| Token tunnel Cloudflare | Rahasia — diisi saat instalasi, hanya di unit systemd server |
| `data/wa-auth/` (sesi WhatsApp) | Kredensial akun — tidak bisa dimigrasi, wajib scan QR ulang |
| `data/sessions.json` (token login panel) | Token sesi server lama — login ulang di server baru |
| `data/ai-memory/`, `data/recent-chats.json`, `data/admin-send-log.json` | Data pelanggan & riwayat chat — data pribadi, tidak ikut migrasi |
| `data/ai-settings.json` (lengkap) | Berisi nomor admin & prompt — dibuat ulang lewat panel / install.sh |
| `node_modules/` | Dibangun ulang dengan `npm ci` |
| `public/naruto-bg.jpg` | File biner — ambil dari tarball backup (lihat §5) |
| `*.bak-*`, `*.log`, `backup-*.tar.gz` | File sementara / backup lokal |

## 9. Backup penuh server lama (sebelum migrasi)

Di **server lama**, buat tarball lengkap (berisi SEMUA data termasuk
`.env` dan `data/wa-auth` — simpan baik-baik, jangan diunggah ke GitHub):

```bash
cd /data/workspace
tar --exclude=node_modules --exclude=".bak-*" --exclude="*.bak" \
    -czf backup-panel-20261201.tar.gz all-in-one
ls -lh backup-panel-20261201.tar.gz
tar -tzf backup-panel-20261201.tar.gz | wc -l   # jumlah file di dalam
```

Tarball ini adalah cadangan darurat server lama. Untuk migrasi ke server baru,
pakai repo ini + `install.sh` + `restore-data.sh` (bukan restore tarball
mentah-mentah, karena `.env` dan `wa-auth` di dalamnya tidak boleh dipindah
apa adanya).

## 10. Struktur repo

```
server.js                  Entry point panel (Express + auth + API)
core/                      ai.js, config.js, db.js, logger.js, phone.js,
                           scheduled.js, settings.js, site.js, store.js
bots/                      index.js, whatsapp.js (koneksi Baileys)
public/                    index.html, login.html (+ naruto-bg.jpg.README)
data/                      site.json (tampilan), malang-areas.json (wilayah)
package.json / package-lock.json
systemd/                   all-in-one.service, cloudflared.service (token = placeholder)
.env.example               Contoh semua variabel .env (tanpa nilai asli)
install.sh                 Instalasi otomatis di VPS baru
restore-data.sh            Pulihkan data opsional dari backup lokal
```

Versi server lama: Node.js v22.23.3, npm 10.9.9, `@whiskeysockets/baileys`
^6.7.0, `express` ^4.21.2, `dotenv` ^16.4.5, `qrcode` ^1.5.4.
