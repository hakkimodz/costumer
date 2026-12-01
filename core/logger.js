const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, '..', 'data', 'app.log');
const MAX_LINES = 200;
const MAX_LOG_BYTES = 500 * 1024; // rotasi: cap tiap file log di ~500KB
const MAX_ROTATED = 5; // simpan app.log.1 .. app.log.5 (total maks ~3MB)
const ROTATE_CHECK_MS = 60 * 1000; // cek ukuran maks 1x/menit, BUKAN tiap append

const lines = []; // array of {time, level, tag, msg}

function ensureDir() {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  } catch (_) {}
}

// Backfill: saat boot, isi log in-memory dari tail data/app.log (100 baris
// terakhir) supaya panel Log tidak kosong setelah restart.
function backfill() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    const raw = fs.readFileSync(LOG_FILE, 'utf8');
    const tail = raw.split('\n').filter((l) => l.trim()).slice(-100);
    for (const line of tail) {
      // Format: [ISO] [LEVEL] [tag] msg
      const m = line.match(/^\[([^\]]+)\] \[([^\]]+)\] \[([^\]]*)\] (.*)$/);
      if (m) lines.push({ time: m[1], level: m[2].toLowerCase(), tag: m[3], msg: m[4] });
      else lines.push({ time: new Date().toISOString(), level: 'info', tag: '', msg: line });
    }
    while (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  } catch (_) {}
}

// Rotasi dengan rename (bukan baca + tulis ulang isi file): bila
// app.log > 500KB, geser app.log.4 -> .5, ..., app.log -> .1, lalu append
// berikutnya membuat app.log baru. Riwayat lama TIDAK dibuang separuh isi
// file aktif; file lama utuh tersimpan sebagai .1..5.
// Pengecekan ukuran di-throttle (maks 1x/menit) supaya log() yang padat
// tidak berubah menjadi storm stat/rename; force=true dipakai saat boot.
let lastRotateCheck = 0;
function rotateIfNeeded(force) {
  try {
    const now = Date.now();
    if (!force && now - lastRotateCheck < ROTATE_CHECK_MS) return;
    lastRotateCheck = now;
    if (!fs.existsSync(LOG_FILE)) return;
    const size = fs.statSync(LOG_FILE).size;
    if (size <= MAX_LOG_BYTES) return;
    try { fs.unlinkSync(LOG_FILE + '.' + MAX_ROTATED); } catch (_) {}
    for (let i = MAX_ROTATED - 1; i >= 1; i--) {
      try { fs.renameSync(LOG_FILE + '.' + i, LOG_FILE + '.' + (i + 1)); } catch (_) {}
    }
    fs.renameSync(LOG_FILE, LOG_FILE + '.1');
  } catch (_) {}
}

const MAX_MSG_CHARS = 4000; // cap satu entri log (mis. dump HTML Cloudflare 520/522)

// Sanitasi pesan log: SATU entri = SATU baris (B5+B7 w5). Pesan multi-baris
// (stack trace, dump HTML Cloudflare 520/522) sebelumnya ditulis mentah ke
// app.log sehingga baris-baris tanpa timestamp merusak parser backfill
// berbasis baris. Newline diganti literal "\n" agar info tetap utuh.
function sanitizeMsg(msg) {
  let s = String(msg == null ? '' : msg);
  s = s.replace(/\r\n?/g, '\n').replace(/\n/g, '\\n');
  if (s.length > MAX_MSG_CHARS) s = s.slice(0, MAX_MSG_CHARS) + ' … [dipotong]';
  return s;
}

function log(level, tag, msg) {
  const time = new Date().toISOString();
  const entry = { time, level, tag: String(tag || '').replace(/[\r\n]/g, ' '), msg: sanitizeMsg(msg) };
  lines.push(entry);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);

  const line = `[${time}] [${level.toUpperCase()}] [${entry.tag}] ${entry.msg}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);

  try {
    ensureDir();
    rotateIfNeeded(false);
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (_) {}
}

function info(tag, msg) { log('info', tag, msg); }
function warn(tag, msg) { log('warn', tag, msg); }
function error(tag, msg) { log('error', tag, msg); }

function getLogs(tag) {
  const all = lines.slice();
  if (tag == null || String(tag).trim() === '' || String(tag).trim().toLowerCase() === 'all') return all;
  const wanted = String(tag).trim().toLowerCase();
  return all.filter((e) => String(e.tag || '').toLowerCase() === wanted);
}

backfill();
rotateIfNeeded(true);

module.exports = { log, info, warn, error, getLogs };
