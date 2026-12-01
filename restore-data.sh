#!/usr/bin/env bash
# restore-data.sh — Memulihkan data opsional dari backup lokal server lama
#
# Cara pakai:
#   bash restore-data.sh [/data/workspace/all-in-one] [folder-backup]
#
# Folder backup default: ./backup-data (di folder repo) atau
# $HOME/backup-data. Isi folder backup: file-file data hasil ekstrak dari
# tarball backup server lama, contoh:
#   backup-data/site.json
#   backup-data/malang-areas.json
#   backup-data/ai-settings.json   (opsional — berisi nomor admin)
#   backup-data/settings.json      (opsional — nama bot & pesan sambutan)
#   backup-data/scheduled.json    (opsional — jadwal pesan)
#
# Yang TIDAK bisa dipulihkan (sengaja tidak disertakan di repo):
#   - data/wa-auth/ ......... kredensial sesi WhatsApp. TIDAK BOLEH dimigrasi:
#     menyalinnya sama dengan membocorkan kunci akun WhatsApp, dan Baileys
#     akan menolak / memutus sesi dari perangkat lain. Solusi: scan QR sekali
#     di panel baru (lihat README.md).
#   - data/sessions.json .... token login panel server lama (hash sesi).
#     Login ulang dengan kata sandi panel di server baru.
#   - data/ai-memory/ ....... riwayat chat pelanggan (data pribadi).
#   - data/admin-send-log.json, data/recent-chats.json, data/app.log:
#     riwayat/log server lama, tidak perlu dipindahkan.
#
# Bila folder backup tidak ada, script ini hanya memberi tahu dan keluar 0.
set -u

PROJECT_DIR="${1:-/data/workspace/all-in-one}"
BACKUP_DIR="${2:-}"

if [ -z "$BACKUP_DIR" ]; then
  if [ -d "./backup-data" ]; then
    BACKUP_DIR="./backup-data"
  elif [ -d "$HOME/backup-data" ]; then
    BACKUP_DIR="$HOME/backup-data"
  else
    echo "restore-data: folder backup tidak ditemukan (./backup-data atau \$HOME/backup-data)."
    echo "  Data tampilan default dari repo tetap dipakai. Lead & chat mulai kosong."
    echo "  Untuk memulihkan site.json / malang-areas.json / nomor admin dari server"
    echo "  lama, ekstrak tarball backup lalu jalankan:"
    echo "    bash restore-data.sh $PROJECT_DIR <folder-hasil-ekstrak>"
    exit 0
  fi
fi

if [ ! -d "$BACKUP_DIR" ]; then
  echo "restore-data: folder backup '$BACKUP_DIR' tidak ada." >&2
  exit 1
fi

mkdir -p "$PROJECT_DIR/data"

restore_one() {
  local src="$BACKUP_DIR/$1"
  local dst="$PROJECT_DIR/data/$1"
  if [ -f "$src" ]; then
    if [ -f "$dst" ]; then
      echo "restore-data: $1 sudah ada di server baru — dilewati (tidak ditimpa)."
    else
      cp -a "$src" "$dst"
      echo "restore-data: $1 dipulihkan."
    fi
  fi
}

restore_one "site.json"
restore_one "malang-areas.json"
restore_one "ai-settings.json"
restore_one "settings.json"
restore_one "scheduled.json"

echo "restore-data: selesai."
echo "  Ingat: sesi WhatsApp (wa-auth) TIDAK dipulihkan — scan QR sekali di panel."
