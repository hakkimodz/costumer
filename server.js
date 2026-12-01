// Panel Bot WhatsApp — server Express WhatsApp-only, SATU AKUN.
// AI Customer Service (core/ai.js) menjawab semua pesan pelanggan.
//
// Routes:
//   GET  /                        panel
//   GET  /login.html  POST /api/auth/login   login panel (password)
//   POST /api/auth/logout  GET /api/auth/status  POST /api/auth/change-password
//   GET  /health                  kesehatan server
//   GET  /api/status              status server + bot (ringan — polling
//                                 2-3 detik aman, df di-cache 10 detik)
//   GET  /api/logs?tag=whatsapp   log (default tag whatsapp, bisa difilter per tag)
//   GET  /api/site  POST /api/site        judul/heading/teks/tema/background panel
//   GET  /api/settings  POST /api/settings  nama bot, welcome, goodbye, PUBLIC_URL
//   GET  /api/scheduled  POST /api/scheduled  DELETE /api/scheduled?id=...
//   GET  /api/ai/settings  POST /api/ai/settings   pengaturan AI Customer Service
//   GET  /api/ai/health                     health check AI (live, cache 60 dtk)
//   POST /api/ai/test {message, name, testId}      uji AI dari panel (tanpa login WA)
//   GET  /api/ai/chats             daftar memori chat AI pelanggan (+leadSummary)
//   PATCH /api/ai/chats/:jid/status {status}       ubah status lead
//   GET  /api/ai/leads.csv        download CSV semua lead
//   DELETE /api/ai/chats/:jid     hapus memori satu chat (404 bila tidak ada)
//   GET  /api/ai/admin/log        log pengiriman order ke admin
//   POST /api/ai/admin/test       kirim pesan order TEST ke nomor admin
//   POST /api/ai/chats/:jid/send-admin   kirim ulang manual order lengkap ke admin
//   GET  /api/ai/chats/:jid               detail satu chat (profil, formStep,
//                                         formState, intent, serlok, keluhan, pesan)
//   POST /api/ai/chats/:jid/send-complaint kirim ulang manual keluhan ke admin (kind KELUHAN)
//   POST /api/whatsapp/start | /stop | /restart | /logout
//   POST /api/whatsapp/pairing {phone}    minta kode pairing
//   GET  /api/whatsapp/qr                 QR + expiresAt/secondsLeft; QR kedaluwarsa
//                                         otomatis diganti QR baru (auto-refresh)
//   POST /api/whatsapp/send {to, message}       kirim 1 pesan (hanya bila terhubung)
//   POST /api/whatsapp/broadcast {numbers, message}  broadcast berurutan
//   GET  /api/whatsapp/chats              nomor terhubung + chat terbaru (terbatas)
//   POST /api/system/restart              restart proses (systemd menyalakan lagi)
//
// TIDAK ADA: template bisnis, pustaka template, perintah kustom, aturan
// auto-reply, multi-akun. Endpoint lama untuk itu mengembalikan 404 JSON.
// Throttle banjir console.error libsignal (HARUS di atas semua require:
// libsignal dipakai Baileys dan mencetak "Failed to decrypt message..." +
// stack trace penuh LANGSUNG ke console.error tiap pesan gagal decrypt —
// melewati logger Baileys + dedup aplikasi, sehingga journal
// systemd kebanjiran (~1 per 5 detik saat sesi rusak). Filter ini SEMPIT:
// hanya dua baris libsignal itu yang ditahan (1x/10 menit per jenis,
// sejalan dengan dedup baileysLogger di bots/whatsapp.js; selebihnya
// lolos); console.error lain — termasuk logger aplikasi —
// tidak disentuh.
const _origConsoleError = console.error.bind(console);
const _libsignalThrottle = new Map(); // kunci -> epoch ms terakhir diloloskan
console.error = (...args) => {
  try {
    const text = args.map((a) => (a instanceof Error ? (a.stack || a.message || '') : String(a))).join(' ');
    let tkey = null;
    if (text.startsWith('Failed to decrypt message with any known session')) tkey = 'decrypt-msg';
    else if (text.startsWith('Session error:') && text.includes('session_cipher')) tkey = 'decrypt-stack';
    if (tkey) {
      const now = Date.now();
      const last = _libsignalThrottle.get(tkey) || 0;
      if (now - last < 10 * 60 * 1000) return;
      _libsignalThrottle.set(tkey, now);
    }
  } catch (_) { /* jangan pernah memblokir log karena filter */ }
  return _origConsoleError(...args);
};

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execSync } = require('child_process');
const express = require('express');
const config = require('./core/config');
const logger = require('./core/logger');
const site = require('./core/site');
const settings = require('./core/settings');
const scheduled = require('./core/scheduled');
const ai = require('./core/ai');
const bots = require('./bots/index.js');

const app = express();
const startedAt = new Date().toISOString();

// Kirim order pelanggan ke admin: core/ai.js memanggil sender ini (di-inject
// supaya tidak ada require melingkar bots/whatsapp -> core/ai).
ai.setAdminSender(
  async (to, text) => bots.sendMessage(to, text),
  () => bots.isConnected(),
);

app.use(express.json({ limit: '100kb' }));
// Body JSON tidak valid -> 400 JSON (bukan HTML bawaan Express).
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    logger.warn('server', 'Body JSON tidak valid dari ' + req.path);
    return res.status(400).json({ ok: false, error: 'Body JSON tidak valid.' });
  }
  return next(err);
});
// ---------- Login panel (password) ----------
// Proteksi login WAJIB bila env ADMIN_PASSWORD diset (selalu diset sejak
// fitur login dibuat). Semua route panel + /api/* butuh sesi login,
// kecuali: /health (monitoring publik), /login + /login.html + asetnya
// (naruto-bg.jpg, favicon), GET /api/auth/status, dan POST
// /api/auth/login + POST /api/auth/logout itu sendiri.
// - Sesi: token acak 32 byte; hanya hash SHA-256-nya yang disimpan di
//   data/sessions.json (mode 600), cookie httpOnly 'panel_session',
//   kedaluwarsa 7 hari, tahan restart (file persisted).
// - Kompatibilitas API: klien API tetap bisa memakai Bearer <password>
//   atau header x-admin-password (perbandingan constant-time).
// - Brute-force: 5x gagal dari satu IP -> kunci 5 menit (429). Berlaku
//   juga untuk Bearer / x-admin-password di semua route + /api/auth/status,
//   dan kunci lockout memakai prefix IPv6 /48 (IP klien bisa berganti tiap
//   koneksi di belakang Cloudflare/egress NAT). State lockout hanya di memori:
//   restart service menghapusnya.
let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_COOKIE = 'panel_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 hari
const SESSIONS_FILE = path.join(__dirname, 'data', 'sessions.json');
const MAX_LOGIN_FAILS = 5;
const LOGIN_LOCK_MS = 5 * 60 * 1000; // 5 menit
const LOGIN_FAIL_WINDOW_MS = 15 * 60 * 1000;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) {
    // Tetap bandingkan buffer sepanjang sama agar timing tidak membocorkan
    // panjang; hasilnya selalu false bila panjang berbeda.
    const n = Math.max(ba.length, bb.length);
    const pa = Buffer.alloc(n); ba.copy(pa);
    const pb = Buffer.alloc(n); bb.copy(pb);
    return crypto.timingSafeEqual(pa, pb) && false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

function clientIp(req) {
  // Header proksi (Cloudflare) hanya dipercaya bila koneksi langsung datang
  // dari loopback (cloudflared di VPS ini). Koneksi langsung lain memakai
  // alamat socket-nya sendiri, jadi header tidak bisa dipalsukan untuk
  // mengacaukan atribusi lockout / sesi.
  const remote = (req.socket && req.socket.remoteAddress) || '';
  const fromLocalProxy = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (fromLocalProxy) {
    const cfi = req.headers['cf-connecting-ip'];
    if (cfi) return String(cfi).split(',')[0].trim();
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
  }
  return req.ip || remote || 'unknown';
}

// Kunci lockout: alamat IPv6 dinormalisasi ke /48 (3 hextet pertama).
// IP klien di belakang Cloudflare/egress NAT bisa berganti tiap koneksi
// dalam satu /48, sehingga kunci alamat persis membuat lockout tidak
// pernah tercapai; /64 saja tidak cukup. IPv4 tidak diubah. Panel ini
// satu admin, jadi berbagi /48 dengan pengguna lain bisa diterima; alamat
// lengkap tetap disimpan di sesi (createSession) dan tidak berubah.
function lockoutKey(ip) {
  const v = String(ip || '').trim();
  if (v.indexOf(':') !== -1) {
    const parts = v.split(':').filter((p) => p !== '');
    if (parts.length >= 3) return parts.slice(0, 3).join(':') + '::/48';
  }
  return v || 'unknown';
}

function isHttpsReq(req) {
  return !!(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); }
      catch (_) { out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim(); }
    }
  }
  return out;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function loadSessions() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return {};
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8') || '{}');
    if (!raw || typeof raw !== 'object') return {};
    const now = Date.now();
    let changed = false;
    for (const h of Object.keys(raw)) {
      const s = raw[h];
      if (!s || typeof s.expiresAt !== 'number' || s.expiresAt <= now) { delete raw[h]; changed = true; }
    }
    if (changed) saveSessions(raw);
    return raw;
  } catch (_) {
    return {};
  }
}

function saveSessions(sessions) {
  try {
    fs.mkdirSync(path.dirname(SESSIONS_FILE), { recursive: true });
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    logger.error('server', 'Gagal menyimpan sesi: ' + e.message);
  }
}

function createSession(req) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = loadSessions();
  sessions[hashToken(token)] = {
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_TTL_MS,
    ip: clientIp(req),
    ua: String(req.headers['user-agent'] || '').slice(0, 200),
  };
  saveSessions(sessions);
  return token;
}

function destroySession(token) {
  if (!token) return;
  const sessions = loadSessions();
  if (sessions[hashToken(token)]) {
    delete sessions[hashToken(token)];
    saveSessions(sessions);
  }
}

function validSession(token) {
  if (!token) return false;
  const sessions = loadSessions();
  const s = sessions[hashToken(token)];
  if (!s) return false;
  if (s.expiresAt <= Date.now()) {
    delete sessions[hashToken(token)];
    saveSessions(sessions);
    return false;
  }
  return true;
}

// Password yang disajikan lewat header (Bearer / x-admin-password), '' bila
// tidak ada. Dipakai untuk menegakkan lockout pada jalur kredensial.
function presentedCredential(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7);
  return req.headers['x-admin-password'] || '';
}

function isAuthenticated(req) {
  if (!ADMIN_PASSWORD) return true; // tanpa password = panel terbuka (fallback lama)
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE] && validSession(cookies[SESSION_COOKIE])) return true;
  const cred = presentedCredential(req);
  if (cred && safeEqual(cred, ADMIN_PASSWORD)) return true;
  return false;
}

// Brute-force: 5x gagal (kunci lockoutKey, IPv6 dinormalisasi /48) dalam 15 menit -> kunci 5 menit.
const loginAttempts = new Map(); // ip -> { fails, firstFailAt, lockedUntil }
function loginLockedMs(ip) {
  const rec = loginAttempts.get(lockoutKey(ip));
  if (!rec) return 0;
  const now = Date.now();
  if (rec.lockedUntil) {
    if (now < rec.lockedUntil) return rec.lockedUntil - now;
    loginAttempts.delete(lockoutKey(ip));
    return 0;
  }
  if (now - rec.firstFailAt > LOGIN_FAIL_WINDOW_MS) { loginAttempts.delete(lockoutKey(ip)); return 0; }
  return 0;
}
function recordLoginFail(ip) {
  const now = Date.now();
  let rec = loginAttempts.get(lockoutKey(ip));
  if (!rec || now - rec.firstFailAt > LOGIN_FAIL_WINDOW_MS) rec = { fails: 0, firstFailAt: now, lockedUntil: 0 };
  rec.fails += 1;
  if (rec.fails >= MAX_LOGIN_FAILS) rec.lockedUntil = now + LOGIN_LOCK_MS;
  loginAttempts.set(lockoutKey(ip), rec);
  return rec;
}

const LOGIN_PUBLIC_PATHS = new Set(['/login.html', '/naruto-bg.jpg', '/favicon.ico', '/robots.txt']);
function requireAuth(req, res, next) {
  if (req.path === '/health') return next();
  if (req.method === 'GET' && req.path === '/login') return next();
  if (req.path === '/api/auth/login') return next();
  if (req.path === '/api/auth/status') return next();
  if (req.path === '/api/auth/logout') return next();
  if (req.method === 'GET' && LOGIN_PUBLIC_PATHS.has(req.path)) return next();
  // Kredensial password (Bearer / x-admin-password) tunduk pada lockout
  // yang sama seperti /api/auth/login: sebelumnya jalur ini bisa ditebak
  // tanpa batas dan tetap lolos saat login terkunci. Sesi cookie saja
  // tidak dihitung (bukan tebakan password) dan tidak ikut terkunci.
  const cred = presentedCredential(req);
  if (cred) {
    const ip = clientIp(req);
    const lockedMs = loginLockedMs(ip);
    if (lockedMs > 0) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan gagal. Coba lagi dalam ' + Math.ceil(lockedMs / 1000) + ' detik.', retryAfterSeconds: Math.ceil(lockedMs / 1000) });
    }
    if (!isAuthenticated(req)) {
      const rec = recordLoginFail(ip);
      if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
        return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan gagal. Coba lagi dalam 5 menit.', retryAfterSeconds: 300 });
      }
    } else return next();
  }
  if (isAuthenticated(req)) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ ok: false, error: 'Unauthorized: silakan login dulu.', login: '/login.html' });
  }
  const nextParam = encodeURIComponent(req.originalUrl || '/');
  return res.redirect('/login.html?next=' + nextParam);
}
app.use(requireAuth);
// File statis HANYA sesudah requireAuth: index.html tidak bisa diambil
// tanpa sesi login; /login.html + naruto-bg.jpg sudah dikecualikan di atas.
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Auth panel: login / logout / status / ganti password ----------
// CATATAN: tombol "Logout" yang ada di panel saat ini adalah logout
// WhatsApp (POST /api/whatsapp/logout), BUKAN logout panel. Logout panel
// adalah POST /api/auth/logout di bawah — panel (index.html) perlu tombol
// terpisah / wiring ke endpoint ini, lalu redirect ke /login.html.
app.get('/login', (req, res) => {
  const q = req.query.next;
  const next = typeof q === 'string' && q.startsWith('/') && !q.startsWith('//') ? q : '/';
  res.redirect('/login.html?next=' + encodeURIComponent(next));
});

app.get('/api/auth/status', (req, res) => {
  // Status publik, tapi tebakan password lewat header di sini tetap
  // dihitung ke lockout — kalau tidak, endpoint ini jadi oracle tanpa batas.
  const cred = presentedCredential(req);
  if (cred) {
    const ip = clientIp(req);
    const lockedMs = loginLockedMs(ip);
    if (lockedMs > 0) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan gagal.', retryAfterSeconds: Math.ceil(lockedMs / 1000) });
    }
    if (!isAuthenticated(req)) recordLoginFail(ip);
  }
  res.json({ ok: true, authenticated: isAuthenticated(req), loginRequired: !!ADMIN_PASSWORD });
});

app.post('/api/auth/login', (req, res) => {
  const ip = clientIp(req);
  const lockedMs = loginLockedMs(ip);
  if (lockedMs > 0) {
    return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan gagal. Coba lagi dalam ' + Math.ceil(lockedMs / 1000) + ' detik.', retryAfterSeconds: Math.ceil(lockedMs / 1000) });
  }
  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (!ADMIN_PASSWORD || !password || !safeEqual(password, ADMIN_PASSWORD)) {
    const rec = recordLoginFail(ip);
    logger.warn('server', 'Login panel gagal dari ' + ip + ' (' + rec.fails + 'x).');
    if (rec.lockedUntil && Date.now() < rec.lockedUntil) {
      return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan gagal. Coba lagi dalam 5 menit.', retryAfterSeconds: 300 });
    }
    return res.status(401).json({ ok: false, error: 'Password salah.' });
  }
  loginAttempts.delete(lockoutKey(ip));
  const token = createSession(req);
  const isHttps = isHttpsReq(req);
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + token + '; HttpOnly; Path=/; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000) + '; SameSite=Lax' + (isHttps ? '; Secure' : ''));
  logger.info('server', 'Login panel berhasil dari ' + ip + '.');
  res.json({ ok: true, message: 'Login berhasil.' });
});

app.post('/api/auth/logout', (req, res) => {
  const cookies = parseCookies(req);
  destroySession(cookies[SESSION_COOKIE]);
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax' + (isHttpsReq(req) ? '; Secure' : ''));
  res.json({ ok: true, message: 'Logout berhasil.' });
});

app.post('/api/auth/change-password', (req, res) => {
  if (!isAuthenticated(req)) return res.status(401).json({ ok: false, error: 'Unauthorized: silakan login dulu.' });
  const current = req.body && typeof req.body.currentPassword === 'string' ? req.body.currentPassword : '';
  const nextPw = req.body && typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
  if (!ADMIN_PASSWORD || !safeEqual(current, ADMIN_PASSWORD)) {
    return res.status(401).json({ ok: false, error: 'Password saat ini salah.' });
  }
  if (!nextPw || nextPw.length < 8) {
    return res.status(400).json({ ok: false, error: 'Password baru minimal 8 karakter.' });
  }
  if (/[\r\n\0]/.test(nextPw)) {
    return res.status(400).json({ ok: false, error: 'Password baru tidak boleh mengandung karakter baris baru.' });
  }
  if (safeEqual(nextPw, ADMIN_PASSWORD)) {
    return res.status(400).json({ ok: false, error: 'Password baru harus berbeda dari password saat ini.' });
  }
  try {
    updateEnvFile({ ADMIN_PASSWORD: nextPw });
    ADMIN_PASSWORD = nextPw;
    // Cabut SEMUA sesi (termasuk sesi pemohon) — login ulang dengan password baru.
    saveSessions({});
    res.setHeader('Set-Cookie', SESSION_COOKIE + '=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax' + (isHttpsReq(req) ? '; Secure' : ''));
    logger.info('server', 'Password panel diubah; semua sesi dicabut.');
    res.json({ ok: true, message: 'Password diubah. Silakan login ulang dengan password baru.' });
  } catch (e) {
    logger.error('server', 'Gagal mengubah password panel: ' + e.message);
    res.status(500).json({ ok: false, error: 'Gagal menyimpan password baru.' });
  }
});

// QR state for WhatsApp, set by bots via ctx.setQr(qrString|null)
let waQr = null;
function setQr(qr) {
  waQr = qr || null;
}

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime(), time: new Date().toISOString() });
});

// ---------- Helpers: .env ----------

const ENV_FILE = path.join(__dirname, '.env');
const ENV_EXAMPLE = path.join(__dirname, '.env.example');

// Tulis key=value ke .env, baris lain dipertahankan. Jika .env belum ada,
// dibuat dari .env.example (bila ada) atau dari kosong.
function updateEnvFile(updates) {
  let content = '';
  try {
    if (fs.existsSync(ENV_FILE)) content = fs.readFileSync(ENV_FILE, 'utf8');
    else if (fs.existsSync(ENV_EXAMPLE)) content = fs.readFileSync(ENV_EXAMPLE, 'utf8');
  } catch (_) {
    content = '';
  }
  const lines = content ? content.split('\n') : [];
  const seen = new Set();
  const out = [];
  for (const line of lines) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && Object.prototype.hasOwnProperty.call(updates, m[1])) {
      seen.add(m[1]);
      // Nilai null / '' -> hapus baris dari .env (jangan simpan nilai basi).
      if (updates[m[1]] === null || updates[m[1]] === '') continue;
      out.push(`${m[1]}=${updates[m[1]]}`);
    } else {
      out.push(line);
    }
  }
  for (const key of Object.keys(updates)) {
    if (!seen.has(key) && updates[key] !== null && updates[key] !== '') out.push(`${key}=${updates[key]}`);
  }
  let text = out.join('\n');
  if (!text.endsWith('\n')) text += '\n';
  fs.writeFileSync(ENV_FILE, text, { encoding: 'utf8', mode: 0o600 });
}

// ---------- Site config (tanpa restart) ----------

app.get('/api/site', (req, res) => {
  res.json({ ok: true, site: site.getSite() });
});

app.post('/api/site', (req, res) => {
  const result = site.saveSite(req.body || {});
  if (!result.ok) {
    logger.warn('server', 'POST /api/site gagal validasi: ' + result.error);
    return res.status(400).json({ ok: false, error: result.error });
  }
  logger.info('server', 'Konfigurasi website diperbarui dari panel.');
  res.json({ ok: true, site: result.site });
});

// ---------- Pengaturan WhatsApp (nama bot, welcome, goodbye, PUBLIC_URL) ----------
// Tidak ada secret/token di sini — tidak ada yang perlu di-mask.

app.get('/api/settings', (req, res) => {
  const s = settings.getSettings();
  res.json({
    ok: true,
    settings: s,
    botName: s.botName,
    welcomeMessage: s.welcomeMessage,
    goodbyeMessage: s.goodbyeMessage,
    publicUrl: s.publicUrl || config.publicUrl || '',
    port: config.port,
  });
});

app.post('/api/settings', (req, res) => {
  const result = settings.saveSettings(req.body || {});
  if (!result.ok) {
    logger.warn('server', 'POST /api/settings gagal validasi: ' + result.error);
    return res.status(400).json({ ok: false, error: result.error });
  }
  // Sinkronkan PUBLIC_URL ke .env + process.env agar /api/status konsisten.
  // Bila dikosongkan (""), hapus dari .env juga — jangan simpan nilai basi.
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'publicUrl')) {
    try {
      if (result.settings.publicUrl) {
        updateEnvFile({ PUBLIC_URL: result.settings.publicUrl });
        process.env.PUBLIC_URL = result.settings.publicUrl;
        config.publicUrl = result.settings.publicUrl;
        logger.info('server', 'Public URL diperbarui menjadi ' + result.settings.publicUrl);
      } else {
        updateEnvFile({ PUBLIC_URL: '' });
        delete process.env.PUBLIC_URL;
        config.publicUrl = '';
        logger.info('server', 'Public URL dikosongkan dan dihapus dari .env.');
      }
    } catch (e) {
      logger.error('server', 'Gagal menulis .env: ' + e.message);
    }
  }
  logger.info('server', 'Pengaturan WhatsApp diperbarui dari panel.');
  res.json({ ok: true, settings: result.settings });
});

// ---------- Pesan terjadwal WhatsApp ----------
// time: ISO datetime atau "HH:MM" (zona Asia/Jakarta); repeat: once|daily.
// Dicek server tiap 30 detik; hanya terkirim bila WhatsApp terhubung.

app.get('/api/scheduled', (req, res) => {
  res.json({ ok: true, scheduled: scheduled.getScheduled() });
});

app.post('/api/scheduled', (req, res) => {
  const result = scheduled.addScheduled(req.body || {});
  if (!result.ok) return res.status(400).json({ ok: false, error: result.error });
  logger.info('server', `Pesan terjadwal ditambah: ke ${result.item.to} jam ${result.item.time} (${result.item.repeat}).`);
  res.json({ ok: true, scheduled: result.scheduled, item: result.item });
});

app.put('/api/scheduled/:id', (req, res) => {
  const result = scheduled.updateScheduled(req.params.id, req.body || {});
  if (!result.ok) return res.status(result.error.includes('tidak ditemukan') ? 404 : 400).json({ ok: false, error: result.error });
  logger.info('server', `Pesan terjadwal diubah: ${req.params.id} ke ${result.item.to} jam ${result.item.time} (${result.item.repeat}).`);
  res.json({ ok: true, scheduled: result.scheduled, item: result.item });
});

app.delete('/api/scheduled', (req, res) => {
  if (!req.query.id) return res.status(400).json({ ok: false, error: 'id wajib diisi (query ?id=...).' });
  const result = scheduled.deleteScheduled(req.query.id);
  if (!result.ok) return res.status(404).json({ ok: false, error: result.error });
  logger.info('server', `Pesan terjadwal dihapus: ${req.query.id}`);
  res.json({ ok: true, scheduled: result.scheduled });
});

// ---------- AI Customer Service ----------
// Pengaturan AI (nama, tone, sapaan, admin WA, toggle, system prompt).
// API KEY TIDAK PERNAH dikirim ke panel dan tidak pernah diterima dari panel.

app.get('/api/ai/settings', (req, res) => {
  const s = ai.publicSettings();
  const cached = typeof ai.getCachedHealth === 'function' ? ai.getCachedHealth() : null;
  res.json({
    ok: true,
    ai: s,
    configured: ai.isConfigured(),
    adminWaSet: s.adminWaSet,
    adminWaValid: s.adminWaValid,
    adminWas: s.adminWas,
    aiHealth: cached ? { ok: cached.ok, lastCheckedAt: cached.lastCheckedAt } : { ok: null, lastCheckedAt: null },
  });
});

app.post('/api/ai/settings', async (req, res) => {
  const prevSettings = ai.loadSettings();
  const prevAdminWas = Array.isArray(prevSettings.adminWas) && prevSettings.adminWas.length
    ? prevSettings.adminWas
    : (prevSettings.adminWa ? [prevSettings.adminWa] : []);
  const result = ai.saveSettings(req.body || {});
  if (!result.ok) {
    logger.warn('server', 'POST /api/ai/settings gagal validasi: ' + result.error);
    return res.status(400).json({ ok: false, error: result.error });
  }
  logger.info('server', 'Pengaturan AI Customer Service diperbarui dari panel.');
  // Daftar nomor admin (baru/berubah) disimpan -> kirim order lengkap yang
  // masih pending, SEKALI tiap order (kind 'baru', atau 'update' bila sudah
  // pernah terkirim). Kegagalan flush tidak menggagalkan respons settings.
  let adminFlushed = 0;
  const nextAdminWas = Array.isArray(result.settings.adminWas) ? result.settings.adminWas : [];
  if (result.settings.adminWaValid && JSON.stringify(nextAdminWas) !== JSON.stringify(prevAdminWas)) {
    try {
      const flushed = await ai.flushPendingAdminOrders();
      adminFlushed = flushed.flushed || 0;
      if (adminFlushed) logger.info('server', `Nomor admin disimpan — ${adminFlushed} pesanan pending terkirim ke admin.`);
    } catch (e) {
      logger.warn('server', 'Flush pesanan pending gagal: ' + (e && e.message ? e.message : e));
    }
  }
  res.json({ ok: true, ai: result.settings, configured: ai.isConfigured(), adminWaSet: result.settings.adminWaSet, adminWaValid: result.settings.adminWaValid, adminFlushed });
});

// Health check AI (live, di-cache maks 60 detik di core/ai.js).
// TIDAK PERNAH mengembalikan API key.
app.get('/api/ai/health', async (req, res) => {
  try {
    const health = await ai.checkAiHealth();
    res.json({ ok: true, ...health });
  } catch (e) {
    logger.error('server', 'AI health check gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: 'AI health check gagal.' });
  }
});

// Uji AI dari panel — tanpa login WhatsApp. Memakai namespace memori
// 'panel-test-<testId>' supaya tidak mencampuri memori pelanggan asli.
app.post('/api/ai/test', async (req, res) => {
  try {
    const result = await ai.testChat(req.body || {});
    if (!result.ok) return res.status(400).json({ ok: false, error: result.error });
    res.json(result);
  } catch (e) {
    logger.error('server', 'AI test gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: 'AI test gagal: ' + (e && e.message ? e.message : e) });
  }
});

// Log pengiriman order ke admin (terbaru, maks 100 entri).
app.get('/api/ai/admin/log', (req, res) => {
  res.json({ ok: true, log: ai.getAdminLog() });
});

// Kirim pesan order TEST ke nomor admin yang tersimpan (format order asli +
// label TEST). 400 bila admin belum diatur, 409 bila WhatsApp belum terhubung.
app.post('/api/ai/admin/test', async (req, res) => {
  try {
    const result = await ai.sendAdminTest();
    if (!result.ok) return res.status(result.status || 409).json({ ok: false, error: result.error });
    res.json({ ok: true, sent: true, to: result.to, tos: result.tos || (result.to ? [result.to] : []), kind: 'test', partial: !!result.partial, results: result.results || [] });
  } catch (e) {
    logger.error('server', 'AI admin test gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: 'Gagal mengirim pesan test ke admin.' });
  }
});

// Kirim ulang manual satu order lengkap ke admin (kind 'baru' / 'update').
// 404 bila memori tidak ada; 400 bila formulir belum lengkap dan belum pernah
// dikirim; 409 bila nomor admin belum diatur / WhatsApp belum terhubung.
app.post('/api/ai/chats/:jid/send-admin', async (req, res) => {
  const jid = String(req.params.jid || '');
  if (!jid || jid.includes('/') || jid.includes('..')) {
    return res.status(400).json({ ok: false, error: 'jid tidak valid.' });
  }
  try {
    const result = await ai.sendAdminOrderManual(jid);
    if (!result.ok) {
      if (result.notFound) return res.status(404).json({ ok: false, error: 'Memori tidak ditemukan.' });
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }
    logger.info('server', `Order ${jid} dikirim ulang manual ke admin (kind: ${result.kind}).`);
    res.json({ ok: true, sent: true, kind: result.kind, to: result.to, tos: result.tos || (result.to ? [result.to] : []), partial: !!result.partial, results: result.results || [] });
  } catch (e) {
    logger.error('server', 'Kirim ulang order ke admin gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: 'Gagal mengirim order ke admin.' });
  }
});

// Detail satu chat AI: profil + formStep/formState/intent/serlok/keluhan +
// riwayat pesan + penolakan validasi (untuk panel).
app.get('/api/ai/chats/:jid', (req, res) => {
  const jid = String(req.params.jid || '');
  if (!jid || jid.includes('/') || jid.includes('..')) {
    return res.status(400).json({ ok: false, error: 'jid tidak valid.' });
  }
  const result = ai.getChatDetail(jid);
  if (!result.ok) return res.status(404).json({ ok: false, error: 'Memori tidak ditemukan.' });
  res.json({ ok: true, chat: result.chat, messages: result.messages, serlok: result.serlok, validationRejections: result.validationRejections });
});

// Kirim ulang keluhan satu chat ke admin (kind 'KELUHAN').
// Body opsional {text} — bila kosong, pakai teks keluhan terakhir yang tersimpan.
// 404 bila memori tidak ada; 400 bila tidak ada teks keluhan; 409 bila nomor
// admin belum diatur / WhatsApp belum terhubung (keluhan antre pending).
app.post('/api/ai/chats/:jid/send-complaint', async (req, res) => {
  const jid = String(req.params.jid || '');
  if (!jid || jid.includes('/') || jid.includes('..')) {
    return res.status(400).json({ ok: false, error: 'jid tidak valid.' });
  }
  try {
    const result = await ai.sendComplaintManual(jid, req.body && req.body.text);
    if (!result.ok) {
      if (result.notFound) return res.status(404).json({ ok: false, error: 'Memori tidak ditemukan.' });
      return res.status(result.status || 400).json({ ok: false, error: result.error });
    }
    logger.info('server', `Keluhan ${jid} dikirim ulang manual ke admin.`);
    res.json({ ok: true, sent: true, kind: 'KELUHAN', to: result.to, tos: result.tos || (result.to ? [result.to] : []), partial: !!result.partial, results: result.results || [] });
  } catch (e) {
    logger.error('server', 'Kirim ulang keluhan ke admin gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: 'Gagal mengirim keluhan ke admin.' });
  }
});

// Daftar memori chat AI pelanggan (ringkas, tanpa isi pesan).
app.get('/api/ai/chats', (req, res) => {
  res.json({ ok: true, chats: ai.listMemories() });
});

// CSV semua lead (download; BOM UTF-8, quoting RFC 4180).
app.get('/api/ai/leads.csv', (req, res) => {
  const csv = ai.leadsCsv();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="leads.csv"');
  res.send(csv);
});

// Ubah status lead satu chat: {status: 'baru' | 'dihubungi' | 'selesai'}.
app.patch('/api/ai/chats/:jid/status', (req, res) => {
  const jid = String(req.params.jid || '');
  if (!jid || jid.includes('/') || jid.includes('..')) {
    return res.status(400).json({ ok: false, error: 'jid tidak valid.' });
  }
  const result = ai.setLeadStatus(jid, req.body && req.body.status);
  if (!result.ok) {
    if (result.notFound) return res.status(404).json({ ok: false, error: 'Memori tidak ditemukan.' });
    return res.status(400).json({ ok: false, error: result.error });
  }
  logger.info('server', `Status lead ${jid} diubah menjadi ${result.chat.leadStatus}.`);
  res.json({ ok: true, chat: result.chat });
});

// Hapus memori satu chat AI pelanggan.
// Bila file memori tidak ada -> 404 (bukan ok:true palsu).
app.delete('/api/ai/chats/:jid', (req, res) => {
  const jid = String(req.params.jid || '');
  if (!jid || jid.includes('/') || jid.includes('..')) {
    return res.status(400).json({ ok: false, error: 'jid tidak valid.' });
  }
  const result = ai.deleteMemory(jid);
  if (!result.ok) {
    if (result.notFound) return res.status(404).json({ ok: false, error: 'Memori tidak ditemukan.' });
    return res.status(500).json({ ok: false, error: result.error });
  }
  // (B11 w4) Hapus juga dari daftar "Chat Terakhir" in-memory supaya chat
  // yang dihapus tidak tetap tampil sampai restart.
  try { if (typeof bots.removeRecentChat === 'function') bots.removeRecentChat(jid); } catch (_) {}
  logger.info('server', `Memori AI chat ${jid} dihapus dari panel.`);
  res.json({ ok: true, chats: ai.listMemories() });
});

// ---------- Status & logs ----------
// /api/status dibuat ringan untuk polling panel tiap 2-3 detik: tanpa query
// berat; output `df` di-cache 10 detik; status bot dibaca dari memori.

let diskCache = { at: 0, value: null };
function getDiskCached() {
  const now = Date.now();
  if (diskCache.value !== null && now - diskCache.at < 10000) return diskCache.value;
  let disk = null;
  try {
    disk = execSync('df -h /data 2>/dev/null || df -h / 2>/dev/null', { timeout: 3000, encoding: 'utf8' });
  } catch (_) {
    disk = null;
  }
  diskCache = { at: now, value: disk };
  return disk;
}

app.get('/api/status', (req, res) => {
  const disk = getDiskCached();
  let botStatus = [];
  try {
    botStatus = bots.getStatus() || [];
  } catch (e) {
    logger.error('server', 'getStatus gagal: ' + e.message);
  }
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  res.json({
    ok: true,
    uptime: process.uptime(),
    processUptime: process.uptime(),
    systemUptime: os.uptime(),
    memory: process.memoryUsage(),
    systemMemory: { total: totalMem, free: freeMem, used: totalMem - freeMem },
    disk,
    bots: botStatus,
    publicUrl: config.publicUrl || settings.getSettings().publicUrl || null,
    port: config.port,
    siteTitle: site.getSite().title,
    aiConfigured: ai.isConfigured(),
    aiEnabled: ai.loadSettings().enabled,
    startedAt,
  });
});

app.get('/api/logs', (req, res) => {
  const tag = req.query.tag || 'whatsapp';
  res.json({ ok: true, tag: String(tag), logs: logger.getLogs(tag).slice(-100) });
});

// ---------- WhatsApp: QR (live + auto-refresh), pairing, kontrol ----------
// QR selalu live: respons membawa qr, qrDataUrl, expiresAt (ISO), dan
// secondsLeft (sisa detik). Bila QR sudah kedaluwarsa saat endpoint dipanggil,
// server memicu pembuatan QR baru (restart koneksi Baileys) dan menunggu
// sampai QR baru tiba (maks ~12 detik) — panel menerima QR baru, bukan QR
// lama. Sementara menunggu, state = waiting-qr dengan detail
// "QR kedaluwarsa, mengambil QR baru...".

async function qrHandler(req, res) {
  let qrInfo = null;
  try {
    qrInfo = bots.getQrInfo ? bots.getQrInfo() : null;
  } catch (_) {
    qrInfo = null;
  }
  // QR kedaluwarsa saat dipanggil -> picu QR baru, tunggu sampai tiba.
  if (qrInfo && qrInfo.qr && qrInfo.expired && qrInfo.state === 'waiting-qr') {
    try {
      if (typeof bots.ensureFreshQr === 'function') qrInfo = await bots.ensureFreshQr(12000);
    } catch (e) {
      logger.error('server', 'ensureFreshQr gagal: ' + (e && e.message ? e.message : e));
    }
  }
  const qr = (qrInfo && qrInfo.qr) || null;
  let state = 'unknown';
  try {
    const st = bots.getStatus() || [];
    const wa = Array.isArray(st) ? st[0] : null;
    if (wa && wa.state) state = wa.state;
  } catch (_) {}
  if (qrInfo && qrInfo.state) state = qrInfo.state;
  const refreshing = !!(qrInfo && qrInfo.refreshing);
  let message;
  if (state === 'connected') message = 'WhatsApp sudah terhubung — tidak perlu QR.';
  else if (refreshing) message = 'QR kedaluwarsa, mengambil QR baru...';
  else if (qr) message = 'QR tersedia — scan dari panel.';
  else message = 'Belum ada QR. Pastikan bot WhatsApp sedang berjalan.';
  res.json({
    ok: !!qr,
    qr: qr || null,
    qrDataUrl: (qrInfo && qrInfo.qrDataUrl) || null,
    pairingCode: (qrInfo && qrInfo.pairingCode) || null,
    pairingExpiresAt: (qrInfo && qrInfo.pairingExpiresAt) || null,
    state,
    qrCreatedAt: (qrInfo && qrInfo.qrCreatedAt) || null,
    expiresAt: (qrInfo && qrInfo.expiresAt) || null,
    ttlSeconds: (qrInfo && qrInfo.ttlSeconds) || null,
    secondsLeft: (qrInfo && typeof qrInfo.secondsLeft === 'number') ? qrInfo.secondsLeft : null,
    expired: !!(qrInfo && qrInfo.expired),
    refreshing,
    message,
  });
}

app.get('/api/whatsapp/qr', (req, res) => qrHandler(req, res));

async function pairingHandler(req, res) {
  const phone = (req.body && req.body.phone) || '';
  if (!phone || !String(phone).trim()) {
    return res.status(400).json({ ok: false, error: 'phone wajib diisi (format internasional tanpa +, contoh 6281234567890).' });
  }
  const normalizedPhone = typeof bots.normalizePhone === 'function' ? bots.normalizePhone(String(phone).trim()) : null;
  if (!normalizedPhone) {
    return res.status(400).json({ ok: false, error: 'phone tidak valid. Gunakan format internasional, contoh 6281234567890 atau 081234567890.' });
  }
  try {
    const result = await bots.requestPairingCode(normalizedPhone);
    if (result && result.error) {
      return res.status(400).json({ ok: false, error: result.error });
    }
    if (result && result.pending) {
      return res.json({ ok: true, pending: true, message: result.message });
    }
    res.json({ ok: true, code: result.code, expiresAt: result.expiresAt });
  } catch (e) {
    logger.error('server', 'Pairing gagal: ' + (e && e.message ? e.message : e));
    res.status(400).json({ ok: false, error: e && e.message ? e.message : 'Gagal meminta kode pairing.' });
  }
}

app.post('/api/whatsapp/pairing', (req, res) => pairingHandler(req, res));

async function logoutHandler(req, res) {
  try {
    const result = typeof bots.logoutBot === 'function' ? await bots.logoutBot() : null;
    logger.info('server', 'WhatsApp logout dari panel.');
    res.json({ ok: true, state: (result && result.state) || 'waiting-qr' });
  } catch (e) {
    logger.error('server', 'Logout gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: e && e.message ? e.message : 'Gagal logout.' });
  }
}

app.post('/api/whatsapp/logout', (req, res) => logoutHandler(req, res));

function waAction(req, res, action) {
  (async () => {
    try {
      let result;
      if (action === 'start') result = await bots.startBot();
      else if (action === 'stop') result = await bots.stopBot();
      else result = await bots.restartBot();
      let status = [];
      try { status = bots.getStatus() || []; } catch (_) {}
      // (B14 w5) Jangan kembalikan ok:true palsu bila bot.state === 'error'
      // — bots/index.js menandai ok:false pada status error.
      if (result && (result.ok === false || result.state === 'error')) {
        logger.error('server', `Bot WhatsApp ${action} gagal: ${result.detail || result.state}`);
        return res.status(500).json({ ok: false, error: result.detail || `Bot WhatsApp gagal ${action} (state: ${result.state}).`, bot: result, status });
      }
      logger.info('server', `Bot WhatsApp ${action} dari panel.`);
      res.json({ ok: true, bot: result, status });
    } catch (e) {
      logger.error('server', `${action} bot WhatsApp gagal: ${e.message}`);
      res.status(500).json({ ok: false, error: e.message });
    }
  })();
}

app.post('/api/whatsapp/start', (req, res) => waAction(req, res, 'start'));
app.post('/api/whatsapp/stop', (req, res) => waAction(req, res, 'stop'));
app.post('/api/whatsapp/restart', (req, res) => waAction(req, res, 'restart'));

// ---------- WhatsApp: kirim pesan, broadcast, chats ----------
// Semua pengiriman HANYA bila WhatsApp terhubung. Bila tidak terhubung,
// kembalikan 409 dengan error jelas — TIDAK PERNAH memalsukan sukses.

function waNotConnected(res) {
  let state = 'unknown';
  try {
    const st = bots.getStatus() || [];
    const wa = Array.isArray(st) ? st[0] : null;
    if (wa && wa.state) state = wa.state;
  } catch (_) {}
  return res.status(409).json({
    ok: false,
    connected: false,
    state,
    error: 'WhatsApp belum terhubung. Scan QR atau pakai kode pairing dulu, lalu coba lagi.',
  });
}

async function sendHandler(req, res) {
  const to = (req.body && req.body.to) || '';
  const message = (req.body && req.body.message) || '';
  if (!String(to).trim()) return res.status(400).json({ ok: false, error: 'to wajib diisi (nomor tujuan).' });
  if (!String(message).trim()) return res.status(400).json({ ok: false, error: 'message wajib diisi.' });
  // Validasi nomor SEBELUM cek 409: nomor tidak valid -> 400, bukan 409.
  const normalizedTo = typeof bots.normalizePhone === 'function' ? bots.normalizePhone(String(to).trim()) : null;
  if (!normalizedTo) return res.status(400).json({ ok: false, error: 'Nomor tujuan tidak valid. Gunakan format internasional, contoh 6281234567890 atau 081234567890.' });
  if (!bots.isConnected || !bots.isConnected()) return waNotConnected(res);
  try {
    const result = await bots.sendMessage(normalizedTo, String(message));
    logger.info('server', `Pesan WhatsApp terkirim ke ${normalizedTo}.`);
    res.json({ ok: true, to: normalizedTo, jid: result.jid });
  } catch (e) {
    logger.error('server', 'Kirim pesan gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: e && e.message ? e.message : 'Gagal mengirim pesan.' });
  }
}

app.post('/api/whatsapp/send', (req, res) => sendHandler(req, res));

async function broadcastHandler(req, res) {
  const numbers = (req.body && req.body.numbers) || [];
  const message = (req.body && req.body.message) || '';
  if (!Array.isArray(numbers) || !numbers.length) {
    return res.status(400).json({ ok: false, error: 'numbers wajib berupa array nomor yang tidak kosong.' });
  }
  if (!String(message).trim()) return res.status(400).json({ ok: false, error: 'message wajib diisi.' });
  // Validasi semua nomor SEBELUM cek 409: nomor tidak valid -> 400.
  const normalizedNumbers = [];
  const invalidNumbers = [];
  for (const n of numbers) {
    const norm = typeof bots.normalizePhone === 'function' ? bots.normalizePhone(String(n)) : null;
    if (!norm) invalidNumbers.push(String(n));
    else normalizedNumbers.push(norm);
  }
  if (invalidNumbers.length) {
    return res.status(400).json({ ok: false, error: 'Nomor tidak valid: ' + invalidNumbers.join(', ') + '. Gunakan format internasional, contoh 6281234567890 atau 081234567890.' });
  }
  if (!bots.isConnected || !bots.isConnected()) return waNotConnected(res);
  try {
    const results = await bots.broadcast(normalizedNumbers, String(message));
    const sent = results.filter((r) => r.ok).length;
    logger.info('server', `Broadcast selesai: ${sent}/${results.length} terkirim.`);
    // ok hanya bila ada yang benar-benar terkirim.
    res.json({ ok: sent > 0, sent, total: results.length, results });
  } catch (e) {
    logger.error('server', 'Broadcast gagal: ' + (e && e.message ? e.message : e));
    res.status(500).json({ ok: false, error: e && e.message ? e.message : 'Broadcast gagal.' });
  }
}

app.post('/api/whatsapp/broadcast', (req, res) => broadcastHandler(req, res));

app.get('/api/whatsapp/chats', (req, res) => {
  let info = null;
  try {
    info = bots.getChats ? bots.getChats() : null;
  } catch (e) {
    logger.error('server', 'getChats gagal: ' + e.message);
    info = null;
  }
  if (!info) {
    return res.json({
      ok: true,
      connected: false,
      connectedAs: null,
      state: 'unknown',
      chats: [],
      note: 'Daftar chat tidak tersedia.',
    });
  }
  res.json({ ok: true, ...info });
});

// ---------- Restart website (via systemd Restart=always) ----------
// HARUS di atas middleware 404 /api di bawah: Express mencocokkan route
// sesuai urutan daftar; bila 404 didaftarkan dulu, route ini tidak pernah
// tercapai (bug: tombol Restart Website selalu mendapat 404).

app.post('/api/system/restart', (req, res) => {
  logger.info('server', 'Restart website diminta dari panel — proses akan keluar, systemd akan menyalakannya kembali.');
  res.json({ ok: true, message: 'Restarting... Website akan kembali online sesaat lagi.' });
  setTimeout(() => shutdown('RESTART'), 500);
});

// ---------- 404 JSON untuk /api/* (bukan HTML) ----------
app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, error: 'Endpoint API tidak ditemukan: ' + req.path });
});


const server = app.listen(config.port, () => {
  logger.info('server', `Panel Bot WhatsApp berjalan di port ${config.port}`);
  // Start bot AFTER the server is listening; kegagalan bot tidak boleh
  // crash website.
  try {
    const maybePromise = bots.startAll({
      config,
      logger,
      setQr,
      getPublicUrl: () => config.publicUrl,
    });
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch((e) => logger.error('bots', 'startAll gagal: ' + e.message));
    }
  } catch (e) {
    logger.error('bots', 'startAll gagal: ' + e.message);
  }
  // Pesan terjadwal: cek tiap 30 detik (pertama kali setelah 10 detik).
  // Hanya terkirim bila WhatsApp terhubung; item 'once' dinonaktifkan
  // setelah terkirim.
  const runScheduledCheck = () => {
    try {
      const p = bots.checkScheduled ? bots.checkScheduled() : null;
      if (p && typeof p.catch === 'function') {
        p.catch((e) => logger.error('server', 'checkScheduled gagal: ' + (e && e.message ? e.message : e)));
      }
    } catch (e) {
      logger.error('server', 'checkScheduled gagal: ' + e.message);
    }
  };
  setTimeout(runScheduledCheck, 10000);
  setInterval(runScheduledCheck, 30000).unref();
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) {
    // Sinyal kedua saat shutdown berjalan: keluar langsung.
    try { logger.info('server', `Menerima ${signal} lagi saat shutdown — keluar paksa.`); } catch (_) {}
    process.exit(0);
  }
  shuttingDown = true;
  const reason = signal === 'RESTART' ? 'Restart website diminta dari panel' : `Menerima ${signal}`;
  logger.info('server', `${reason}, mematikan server...`);
  try {
    if (bots.stopAll) bots.stopAll();
  } catch (e) {
    logger.error('bots', 'stopAll gagal: ' + e.message);
  }
  // Putuskan koneksi keep-alive panel supaya server.close() tidak menunggu
  // (sebelumnya close() sering menggantung >5 detik lalu fallback exit
  // tanpa baris 'Server berhenti.' — 14x pada 2026-12-01).
  try { if (server && typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (_) {}
  server.close(() => {
    logger.info('server', 'Server berhenti.');
    process.exit(0);
  });
  // Fallback: force exit if close hangs — tetap catat baris berhenti
  // (timer TIDAK di-unref: harus jalan sampai exit, bukan hilang bila
  // event loop keburu kosong).
  setTimeout(() => {
    logger.info('server', 'Server berhenti (fallback 5 detik — masih ada koneksi terbuka).');
    process.exit(0);
  }, 5000);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
// Jangan crash diam-diam: log dan tetap berjalan bila memungkinkan.
process.on('unhandledRejection', (reason) => {
  try { logger.error('server', 'unhandledRejection: ' + (reason && reason.stack ? reason.stack : String(reason))); } catch (_) { console.error('unhandledRejection', reason); }
});
process.on('uncaughtException', (err) => {
  try { logger.error('server', 'uncaughtException: ' + (err && err.stack ? err.stack : String(err))); } catch (_) { console.error('uncaughtException', err); }
  // Tetap berjalan; bila error fatal berulang, systemd akan me-restart bila proses keluar.
});
