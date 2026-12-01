#!/usr/bin/env bash
# install.sh — Instalasi Panel Bot WhatsApp di VPS baru (Debian/Ubuntu)
#
# Cara pakai (sebagai root, dari folder repo hasil clone):
#   sudo bash install.sh [/data/workspace/all-in-one]
#
# Yang dilakukan script ini:
#   1. Instal Node.js v22.23.3 (versi persis seperti server lama) + cloudflared
#   2. Instal dependensi npm (npm ci dari package-lock.json)
#   3. Meminta semua rahasia (kunci AI, kata sandi panel, token tunnel,
#      nomor admin) lalu menulis .env (mode 600) — rahasia TIDAK dicetak ke log
#   4. Menyalin unit systemd, lalu enable + start service all-in-one & cloudflared
#   5. Menjalankan restore-data.sh bila ada folder backup lokal
#
# PENTING: Sesi WhatsApp TIDAK bisa dimigrasi — setelah instalasi, scan QR
# sekali dari panel (lihat README.md).
set -euo pipefail

NODE_VERSION="22.23.3"
CLOUDFLARED_VERSION="2026.11.2"
PROJECT_DIR="${1:-/data/workspace/all-in-one}"
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ "$(id -u)" -ne 0 ]; then
  echo "Jalankan sebagai root: sudo bash install.sh" >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "Menginstal curl + xz-utils ..."
  apt-get update -qq && apt-get install -y -qq curl xz-utils ca-certificates
fi

# ---------- 1. Node.js (versi persis server lama) ----------
if command -v node >/dev/null 2>&1 && [ "$(node -v)" = "v${NODE_VERSION}" ]; then
  echo "Node.js v${NODE_VERSION} sudah terpasang."
else
  echo "Menginstal Node.js v${NODE_VERSION} ..."
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64)  NODE_ARCH="x64" ;;
    aarch64) NODE_ARCH="arm64" ;;
    *) echo "Arsitektur $ARCH tidak didukung script ini." >&2; exit 1 ;;
  esac
  TMP_NODE="$(mktemp -d)"
  curl -fsSL -o "$TMP_NODE/node.tar.xz" \
    "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
  tar -xJf "$TMP_NODE/node.tar.xz" -C "$TMP_NODE"
  cp -a "$TMP_NODE/node-v${NODE_VERSION}-linux-${NODE_ARCH}/." /usr/local/
  rm -rf "$TMP_NODE"
  echo "Node.js terpasang: $(node -v) | npm $(npm -v)"
fi

# ---------- 2. cloudflared (bila belum ada) ----------
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "Menginstal cloudflared ${CLOUDFLARED_VERSION} ..."
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64)  CF_DEB="cloudflared-linux-amd64.deb" ;;
    aarch64) CF_DEB="cloudflared-linux-arm64.deb" ;;
    *) echo "Arsitektur $ARCH tidak didukung untuk cloudflared." >&2; exit 1 ;;
  esac
  TMP_CF="$(mktemp -d)"
  curl -fsSL -o "$TMP_CF/$CF_DEB" \
    "https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/$CF_DEB"
  dpkg -i "$TMP_CF/$CF_DEB" || apt-get install -f -y -qq
  rm -rf "$TMP_CF"
  echo "cloudflared terpasang: $(cloudflared --version)"
fi

# ---------- 3. Salin kode proyek ----------
echo "Menyalin proyek ke $PROJECT_DIR ..."
mkdir -p "$PROJECT_DIR"
cp -a "$REPO_DIR/server.js" "$REPO_DIR/core" "$REPO_DIR/bots" \
      "$REPO_DIR/public" "$REPO_DIR/package.json" "$REPO_DIR/package-lock.json" \
      "$PROJECT_DIR/"
mkdir -p "$PROJECT_DIR/data"
# Data tampilan & wilayah (aman, tanpa rahasia) — bila ada di repo
[ -f "$REPO_DIR/data/site.json" ] && cp -a "$REPO_DIR/data/site.json" "$PROJECT_DIR/data/"
[ -f "$REPO_DIR/data/malang-areas.json" ] && cp -a "$REPO_DIR/data/malang-areas.json" "$PROJECT_DIR/data/"
# Gambar latar TIDAK ada di repo (biner) — lihat public/naruto-bg.jpg.README

# ---------- 4. Dependensi npm ----------
echo "Menginstal dependensi npm ..."
cd "$PROJECT_DIR"
npm ci --omit=dev 2>/dev/null || npm install --omit=dev

# ---------- 5. Minta rahasia & tulis .env (mode 600) ----------
echo ""
echo "=== Isi konfigurasi (.env) ==="
echo "Tekan Enter untuk memakai nilai default di dalam [kurung]."
echo "Rahasia yang Anda ketik tidak akan ditampilkan kembali."
echo ""

read -r -p "Port panel [3000]: " INPUT_PORT
PORT="${INPUT_PORT:-3000}"

read -r -p "URL publik panel, mis. https://bot.agenaimuse.my.id [kosong]: " INPUT_URL
PUBLIC_URL="${INPUT_URL:-}"

read -r -p "AI base URL [https://token.fajriag.ai.id/v1]: " INPUT_AI_URL
AI_BASE_URL="${INPUT_AI_URL:-https://token.fajriag.ai.id/v1}"

read -r -p "Model AI [deepseek-v4.1-flash-1017-free]: " INPUT_MODEL
AI_MODEL="${INPUT_MODEL:-deepseek-v4.1-flash-1017-free}"

read -r -s -p "Kunci API AI (dari dashboard token.fajriag.ai.id): " AI_API_KEY
echo ""
while [ -z "$AI_API_KEY" ]; do
  echo "Kunci API AI wajib diisi."
  read -r -s -p "Kunci API AI: " AI_API_KEY
  echo ""
done

while true; do
  read -r -s -p "Kata sandi login panel (minimal 8 karakter, pilih sendiri): " ADMIN_PASSWORD
  echo ""
  if [ "${#ADMIN_PASSWORD}" -lt 8 ]; then
    echo "Terlalu pendek — minimal 8 karakter."
    continue
  fi
  read -r -s -p "Ulangi kata sandi panel: " ADMIN_PASSWORD2
  echo ""
  if [ "$ADMIN_PASSWORD" != "$ADMIN_PASSWORD2" ]; then
    echo "Tidak sama — coba lagi."
    continue
  fi
  unset ADMIN_PASSWORD2
  break
done

read -r -p "Nama bot WhatsApp [Bot WhatsApp]: " INPUT_BOT
WHATSAPP_BOT_NAME="${INPUT_BOT:-Bot WhatsApp}"

read -r -s -p "Token tunnel Cloudflare (dari dashboard Cloudflare > Zero Trust > Tunnels): " CF_TOKEN
echo ""
while [ -z "$CF_TOKEN" ]; do
  echo "Token tunnel wajib diisi (tanpa token, panel tidak bisa diakses publik)."
  read -r -s -p "Token tunnel Cloudflare: " CF_TOKEN
  echo ""
done

echo ""
echo "Nomor WhatsApp admin penerima pesanan (format 62..., kosong = lewati,"
echo "bisa diisi nanti lewat panel). Pisahkan dengan spasi bila lebih dari satu."
read -r -p "Nomor admin [kosong]: " ADMIN_NUMBERS

cat > "$PROJECT_DIR/.env" <<EOF
PORT=$PORT
PUBLIC_URL=$PUBLIC_URL
AI_BASE_URL=$AI_BASE_URL
AI_MODEL=$AI_MODEL
AI_API_KEY=$AI_API_KEY
ADMIN_PASSWORD=$ADMIN_PASSWORD
WHATSAPP_BOT_NAME=$WHATSAPP_BOT_NAME
WHATSAPP_WELCOME_MESSAGE=
EOF
chmod 600 "$PROJECT_DIR/.env"
unset AI_API_KEY ADMIN_PASSWORD
echo ".env ditulis (mode 600)."

# Nomor admin -> data/ai-settings.json (bila diisi & file belum ada)
if [ -n "$ADMIN_NUMBERS" ] && [ ! -f "$PROJECT_DIR/data/ai-settings.json" ]; then
  ADMIN_JSON=$(printf '%s' "$ADMIN_NUMBERS" | tr ' ' '\n' | grep -E '^[0-9]{10,15}$' \
    | sed 's/^/"/; s/$/"/' | paste -sd, -)
  if [ -n "$ADMIN_JSON" ]; then
    printf '{"adminWas":[%s]}' "$ADMIN_JSON" > "$PROJECT_DIR/data/ai-settings.json"
    echo "Nomor admin disimpan ke data/ai-settings.json."
  else
    echo "Nomor admin tidak valid (harus 10-15 digit, diawali 62) — isi lewat panel."
  fi
fi

# ---------- 6. Unit systemd ----------
echo "Menyalin unit systemd ..."
cp -a "$REPO_DIR/systemd/all-in-one.service" /etc/systemd/system/all-in-one.service
# Ganti placeholder token di unit cloudflared dengan token asli (file unit
# hasil salinan ini HANYA ada di server, tidak pernah masuk repo).
sed "s|<CLOUDFLARE_TUNNEL_TOKEN>|$CF_TOKEN|g" \
  "$REPO_DIR/systemd/cloudflared.service" > /etc/systemd/system/cloudflared.service
unset CF_TOKEN
chmod 600 /etc/systemd/system/cloudflared.service
systemctl daemon-reload
systemctl enable all-in-one.service cloudflared.service

# ---------- 7. Restore data opsional ----------
if [ -x "$REPO_DIR/restore-data.sh" ]; then
  bash "$REPO_DIR/restore-data.sh" "$PROJECT_DIR"
fi

# ---------- 8. Start & verifikasi ----------
echo "Menyalakan service ..."
systemctl restart all-in-one.service cloudflared.service
sleep 5
systemctl is-active --quiet all-in-one.service && echo "all-in-one: ACTIVE" \
  || echo "PERINGATAN: all-in-one tidak aktif — cek: journalctl -u all-in-one -n 50"
systemctl is-active --quiet cloudflared.service && echo "cloudflared: ACTIVE" \
  || echo "PERINGATAN: cloudflared tidak aktif — cek: journalctl -u cloudflared -n 50"

echo ""
echo "Cek health panel:"
curl -fsS "http://localhost:${PORT}/health" || echo "Health check gagal — cek log service."
echo ""
echo "=== SELESAI ==="
echo "1. Buka panel di URL publik Anda, login dengan kata sandi panel."
echo "2. Scan QR WhatsApp sekali di panel (sesi lama TIDAK bisa dimigrasi)."
echo "3. Cek AI health + nomor admin di panel, lalu kirim pesan uji."
echo "Detail lengkap: README.md"
