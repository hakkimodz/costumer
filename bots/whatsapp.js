// Bot WhatsApp — @whiskeysockets/baileys (satu-satunya bot di panel ini).
// SATU AKUN SAJA: sesi tersimpan di data/wa-auth. Tidak ada multi-akun.
//
// Interface: { name, label, start(ctx), stop(), status(), requestPairingCode(phone), getQrDataUrl(), getPairing() }
// QR ditampilkan lewat ctx.setQr(qrString) + QR data URL agar bisa dipindai dari dashboard.
// QR SERBA LIVE: setiap QR dicatat waktu dibuat + masa berlaku (60 detik).
// Bila QR kedaluwarsa, watchdog otomatis memicu pembuatan QR baru (reconnect
// Baileys) dan GET /api/whatsapp/qr juga memicunya bila dipanggil saat QR
// sudah kedaluwarsa — panel tidak pernah disuguhi QR mati.
// Login alternatif: kode pairing via sock.requestPairingCode(phone).
// Gagal koneksi / logout TIDAK BOLEH crash proses.
//
// PENJAWAB PESAN: AI Customer Service (core/ai.js) — SETIAP pesan masuk
// (chat 1-1) diteruskan ke AI dan balasannya dikirim ke pelanggan.
// TIDAK ADA balasan template / aturan / perintah / welcome canned.
// Satu-satunya pengecualian: perintah diagnostik tersembunyi ".ping"
// (tidak pernah diiklankan ke pelanggan).
// Pesan grup diabaikan (AI hanya melayani chat 1-1).
// Fitur panel lain yang dilayani modul ini: kirim pesan (sendTo), broadcast,
// pesan terjadwal (checkScheduled, data/scheduled.json), daftar chat terbaru
// (hanya chat yang terlihat sejak server jalan — Baileys di sini tanpa
// in-memory store, jadi TIDAK ada riwayat lengkap yang disimpan).
const fs = require('fs');
const path = require('path');
const store = require('../core/store');
const { normalizePhone } = require('../core/phone');
const scheduled = require('../core/scheduled');
const ai = require('../core/ai');

let makeWASocket;
let useMultiFileAuthState;
let DisconnectReason;
let fetchLatestBaileysVersion;
let fetchLatestWaWebVersion;
let Browsers;
let QRCode = null;

try {
  const baileys = require('@whiskeysockets/baileys');
  makeWASocket = baileys.default;
  useMultiFileAuthState = baileys.useMultiFileAuthState;
  DisconnectReason = baileys.DisconnectReason;
  fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
  fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion;
  Browsers = baileys.Browsers;
} catch (e) {
  makeWASocket = null;
}
try { QRCode = require('qrcode'); } catch (e) { QRCode = null; }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Satu akun: auth di data/wa-auth ----------
const AUTH_DIR = path.join(__dirname, '..', 'data', 'wa-auth');
const SERVICE_STARTED_AT = Date.now(); // uptime bot = sejak service start, stabil
let sock = null;
let running = false;
let state = 'stopped'; // stopped | connecting | waiting-qr | pairing | connected | reconnecting | error
let detail = 'Belum dijalankan';
let startedAt = null;
let connectedAt = null;
let connectedAs = null;
let ctxRef = null;
let retryCount = 0;
let retryTimer = null;
let manualStop = false;
let lastErrorCode = null;
let lastErrorMessage = null;
let currentQr = null;
let qrDataUrl = null;
let pairingCode = null;
let pairingExpiresAt = null;
let pendingPairingPhone = null;
const MAX_RETRIES = 5;
const RETRY_DELAY_MS = 5000;

// ---------- QR: masa berlaku + auto-refresh ----------
// Kode QR WhatsApp hanya berlaku sebentar (di sini diasumsikan 60 detik).
// Setiap QR yang diterima dicatat waktu dibuat & kedaluwarsanya; watchdog
// (timer) otomatis meminta QR baru saat yang lama habis, dan endpoint
// /api/whatsapp/qr melakukan hal yang sama bila dipanggil saat QR kedaluwarsa.
// PENTING: tibanya QR baru = refresh BERHASIL, jadi penghitung percobaan
// refresh direset di sana — kalau tidak, bot akan error sendiri setelah
// beberapa menit menunggu scan padahal QR terus terbit normal.
const QR_TTL_MS = 60 * 1000;
let qrCreatedAt = null; // epoch ms saat QR diterima
let qrExpiresAt = null; // epoch ms kedaluwarsa QR
let qrRefreshTimer = null;
let qrRefreshing = false;
let qrRefreshAttempts = 0;
let qrGeneration = 0; // token: janji QR lama tidak boleh menimpa QR baru / bangkit setelah clearQr
let refreshInProgress = false; // true selama refreshQr: close handler tidak boleh scheduleRetry
let pairingError = null; // error terakhir doPairingRequest (disurface ke API, bukan cuma log)
const MAX_QR_REFRESH_ATTEMPTS = 5;

function clearQrWatchdog() {
  if (qrRefreshTimer) { clearTimeout(qrRefreshTimer); qrRefreshTimer = null; }
}

function scheduleQrWatchdog() {
  clearQrWatchdog();
  if (!qrExpiresAt) return;
  const delay = Math.max(1000, qrExpiresAt - Date.now());
  qrRefreshTimer = setTimeout(() => {
    if (state === 'waiting-qr' && currentQr && qrExpiresAt && Date.now() >= qrExpiresAt) {
      refreshQr('kedaluwarsa').catch(() => {});
    }
  }, delay);
  if (qrRefreshTimer.unref) qrRefreshTimer.unref();
}

// Minta QR baru dengan me-restart koneksi Baileys (socket lama ditutup,
// socket baru dibuat — WhatsApp lalu menerbitkan QR segar). Dipakai oleh
// watchdog maupun oleh GET /api/whatsapp/qr saat QR sudah kedaluwarsa.
async function refreshQr(reason) {
  if (qrRefreshing) return { ok: false, refreshing: true };
  if (state === 'connected') return { ok: false, error: 'WhatsApp sudah terhubung, tidak perlu QR baru.' };
  if (qrRefreshAttempts >= MAX_QR_REFRESH_ATTEMPTS) {
    state = 'error';
    running = false;
    detail = 'QR gagal diperbarui setelah beberapa percobaan. Restart bot dari panel.';
    log('error', detail);
    return { ok: false, error: detail };
  }
  qrRefreshing = true;
  refreshInProgress = true;
  qrRefreshAttempts += 1;
  log('warn', `QR WhatsApp ${reason || 'kedaluwarsa'} — mengambil QR baru (percobaan ${qrRefreshAttempts}/${MAX_QR_REFRESH_ATTEMPTS})...`);
  // refreshInProgress dilepas saat QR baru tiba / terhubung, atau timeout 20 detik.
  setTimeout(() => { refreshInProgress = false; }, 20000).unref?.();
  try {
    if (sock) {
      const oldSock = sock;
      // Tunggu event close socket lama sebelum start() — hindari race dua socket.
      const closed = new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        const handler = (update) => {
          if (update && update.connection === 'close') { clearTimeout(timer); resolve(); }
        };
        try { oldSock.ev.on('connection.update', handler); } catch (e) { /* abaikan */ }
        setTimeout(() => { try { oldSock.ev.off && oldSock.ev.off('connection.update', handler); } catch (e) {} }, 3100);
      });
      try { const r = oldSock.end(); if (r && typeof r.then === 'function') await r; } catch (e) { /* abaikan */ }
      await closed;
      sock = null;
    }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    // JANGAN reset retryCount di sini — hanya direset saat berhasil
    // terhubung, restart manual, atau QR baru tiba (lihat setQr).
    await start(ctxRef);
    if (state === 'connecting') {
      state = 'waiting-qr';
      detail = 'QR kedaluwarsa, mengambil QR baru...';
    }
    return { ok: true, pending: true };
  } catch (e) {
    log('error', `Gagal mengambil QR baru: ${e && e.message ? e.message : e}`);
    return { ok: false, error: e && e.message ? e.message : String(e) };
  } finally {
    qrRefreshing = false;
  }
}

function qrSecondsLeft() {
  if (!qrExpiresAt) return null;
  return Math.max(0, Math.ceil((qrExpiresAt - Date.now()) / 1000));
}

// Info QR lengkap untuk GET /api/whatsapp/qr (live, bukan cache basi).
function getQrInfo() {
  const now = Date.now();
  // Pairing kedaluwarsa saat dibaca -> kembalikan null/expired, jangan kode mati.
  if (pairingCode && pairingExpiresAt && now > pairingExpiresAt) clearPairing();
  const expired = !!(currentQr && qrExpiresAt && now >= qrExpiresAt);
  return {
    qr: currentQr,
    qrDataUrl,
    pairingCode,
    pairingExpiresAt,
    pairingError,
    pairingExpired: !!(pairingExpiresAt && now > pairingExpiresAt),
    state,
    qrCreatedAt: qrCreatedAt ? new Date(qrCreatedAt).toISOString() : null,
    expiresAt: qrExpiresAt ? new Date(qrExpiresAt).toISOString() : null,
    ttlSeconds: QR_TTL_MS / 1000,
    secondsLeft: qrExpiresAt ? qrSecondsLeft() : null,
    expired,
    refreshing: qrRefreshing,
  };
}

// Pastikan QR yang dikembalikan masih segar. Bila QR saat ini kedaluwarsa,
// picu refresh lalu tunggu (maks timeoutMs) sampai QR baru tiba. Dipanggil
// oleh GET /api/whatsapp/qr — panel selalu menerima QR baru, bukan QR lama.
async function ensureFreshQr(timeoutMs) {
  const waitMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 12000;
  const info = getQrInfo();
  if (!info.qr || !info.expired) return { ...info, refreshed: false };
  if (state !== 'waiting-qr') return { ...info, refreshed: false };
  await refreshQr('kedaluwarsa');
  const started = Date.now();
  while (Date.now() - started < waitMs) {
    await sleep(250);
    const cur = getQrInfo();
    if (cur.state === 'connected') return { ...cur, refreshed: true };
    if (cur.qr && !cur.expired) return { ...cur, refreshed: true };
  }
  return { ...getQrInfo(), refreshed: false };
}

// ---------- Chat terbaru (tanpa store Baileys) ----------
// Baileys dijalankan tanpa in-memory store (syncFullHistory: false), jadi
// TIDAK ada riwayat chat lengkap. Yang dicatat: chat yang terlihat sejak
// server berjalan (pesan masuk + pesan keluar via bot), PERSISTEN di
// data/recent-chats.json (tahan restart) + backfill dari memori AI.
// Jangan pernah mengarang chat di luar daftar ini.
const recentChats = new Map(); // jid -> {jid, name, lastMessage, lastTime, direction}
const MAX_RECENT_CHATS = 30;

const RECENT_CHATS_FILE = path.join(__dirname, '..', 'data', 'recent-chats.json');
// Muat daftar chat terakhir yang tersimpan (tahan restart) + backfill dari
// memori AI (chat pelanggan asli yang pernah dilayani bot) supaya "Chat
// Terakhir" tidak kosong setelah restart. TIDAK PERNAH mengarang chat:
// hanya entri dari file tersimpan / memori AI yang benar-benar ada.
function loadRecentChats() {
  try {
    const saved = store.loadJson(RECENT_CHATS_FILE, []);
    if (Array.isArray(saved)) {
      for (const c of saved) {
        if (c && typeof c.jid === 'string') {
          recentChats.set(c.jid, {
            jid: c.jid,
            name: String(c.name || String(c.jid).split('@')[0]),
            lastMessage: String(c.lastMessage || '').slice(0, 200),
            lastTime: String(c.lastTime || new Date(0).toISOString()),
            direction: c.direction || 'in',
          });
        }
      }
    }
  } catch (_) {}
  try {
    if (ai && typeof ai.listMemories === 'function') {
      for (const entry of ai.listMemories()) {
        const jid = entry && entry.jid;
        if (!jid || recentChats.has(jid)) continue;
        const mem = ai.loadMemory(jid);
        const msgs = Array.isArray(mem.messages) ? mem.messages : [];
        if (!msgs.length) continue;
        const last = msgs[msgs.length - 1];
        recentChats.set(jid, {
          jid,
          name: (mem.profile && mem.profile.namaAsli) || mem.nickname || mem.pushName || String(jid).split('@')[0],
          lastMessage: String((last && last.content) || '').slice(0, 200),
          lastTime: (last && last.time) || mem.updatedAt || new Date(0).toISOString(),
          direction: last && last.role === 'user' ? 'in' : 'out',
        });
      }
    }
  } catch (_) {}
  trimRecentChats();
}
function saveRecentChats() {
  try { store.saveJson(RECENT_CHATS_FILE, getRecentChats()); } catch (_) {}
}

// Trim berdasarkan lastTime (B12 w4): buang yang PALING LAMA, bukan
// berdasarkan urutan insert Map. (Sebelumnya: loadRecentChats membuang
// firstKey = entri TERBARU karena backfill newest-first, dan recordChat
// membuang key yang pertama di-insert padahal Map.set pada key lama tidak
// menggerakkannya — keduanya bisa membuang chat terbaru.)
function trimRecentChats() {
  while (recentChats.size > MAX_RECENT_CHATS) {
    let oldestKey = null;
    let oldestTime = null;
    for (const [k, v] of recentChats) {
      if (oldestTime === null || String(v.lastTime || '') < oldestTime) {
        oldestTime = String(v.lastTime || '');
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    recentChats.delete(oldestKey);
  }
}

// Hapus satu chat dari daftar "Chat Terakhir" (B11 w4): dipakai route
// DELETE /api/ai/chats/:jid supaya chat yang dihapus tidak tetap tampil
// sampai restart. Mengembalikan true bila entri memang ada.
function removeRecentChat(jid) {
  if (!jid) return false;
  const had = recentChats.delete(jid);
  if (had) saveRecentChats();
  return had;
}

function recordChat(jid, text, direction, name) {
  if (!jid) return;
  const prev = recentChats.get(jid) || {};
  recentChats.set(jid, {
    jid,
    name: name || prev.name || String(jid).split('@')[0],
    lastMessage: String(text || '').slice(0, 200),
    lastTime: new Date().toISOString(),
    direction: direction || prev.direction || 'in',
  });
  trimRecentChats(); // buang yang paling lama berdasar lastTime (B12 w4)
  saveRecentChats();
}

function getRecentChats() {
  return [...recentChats.values()].sort((a, b) => (a.lastTime < b.lastTime ? 1 : -1));
}

// Muat daftar tersimpan + backfill memori AI saat modul dimuat (tahan restart).
loadRecentChats();

// ---------- Pesan welcome (B13 w4) ----------
// welcomeMessage dari settings.json dikirim SEKALI pada pesan masuk pertama
// per JID (chat 1-1 saja). JID yang sudah disambut dicatat persisten di
// data/welcomed.json (tulis atomik via store.saveJson) supaya tidak
// terkirim dua kali walau server restart. TIDAK PERNAH dikirim untuk pesan
// keluar/sistem, dan tidak dikirim bila welcomeMessage kosong.
// GOODBYE TIDAK DIPAKAI: bot 1-1 customer-service tidak punya pemicu
// "leave" (bukan grup), jadi goodbyeMessage hanya disimpan di settings,
// tidak pernah dibaca bot — penghapusan field dari panel UI adalah tugas
// terpisah (worker C).
const WELCOMED_FILE = path.join(__dirname, '..', 'data', 'welcomed.json');
let welcomedSet = null;
function loadWelcomed() {
  welcomedSet = new Set();
  try {
    const saved = store.loadJson(WELCOMED_FILE, []);
    if (Array.isArray(saved)) {
      for (const j of saved) if (typeof j === 'string' && j) welcomedSet.add(j);
    }
  } catch (_) {}
  return welcomedSet;
}
function hasBeenWelcomed(jid) {
  if (!welcomedSet) loadWelcomed();
  return welcomedSet.has(jid);
}
function markWelcomed(jid) {
  if (!welcomedSet) loadWelcomed();
  welcomedSet.add(jid);
  try { store.saveJson(WELCOMED_FILE, [...welcomedSet]); } catch (_) {}
  return true;
}
// Kirim welcome bila JID ini belum pernah disambut dan welcomeMessage
// terkonfigurasi. Gagal kirim tidak boleh mengganggu balasan AI.
async function maybeSendWelcome(jid) {
  try {
    if (!jid || !isConnected() || !sock) return false;
    if (hasBeenWelcomed(jid)) return false;
    const settings = require('../core/settings');
    const wm = (settings.getSettings().welcomeMessage || '').trim();
    if (!wm) return false;
    await sock.sendMessage(jid, { text: wm });
    markWelcomed(jid);
    recordChat(jid, wm, 'out');
    log('info', `Pesan welcome terkirim ke ${jid}.`);
    return true;
  } catch (e) {
    return false;
  }
}

function uptimeStr() {
  const base = SERVICE_STARTED_AT;
  const s = Math.floor((Date.now() - base) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h} jam ${m} menit ${sec} detik`;
  if (m > 0) return `${m} menit ${sec} detik`;
  return `${sec} detik`;
}

function setQr(qr) {
  qrGeneration += 1;
  const gen = qrGeneration;
  currentQr = qr || null;
  qrDataUrl = null;
  if (qr) {
    clearPairing(); // QR baru diterbitkan -> kode pairing lama tidak berlaku lagi
    qrCreatedAt = Date.now();
    qrExpiresAt = qrCreatedAt + QR_TTL_MS;
    // QR baru tiba = refresh berhasil: reset penghitung percobaan.
    qrRefreshAttempts = 0;
    retryCount = 0;
    refreshInProgress = false;
    scheduleQrWatchdog();
    if (QRCode) {
      QRCode.toDataURL(qr).then((url) => {
        // Token generasi: janji lambat dari QR lama tidak boleh menimpa QR baru.
        if (gen === qrGeneration && currentQr === qr) qrDataUrl = url;
      }).catch(() => { if (gen === qrGeneration) qrDataUrl = null; });
    }
  } else {
    qrCreatedAt = null;
    qrExpiresAt = null;
    clearQrWatchdog();
  }
  if (ctxRef && typeof ctxRef.setQr === 'function') {
    try { ctxRef.setQr(qr); } catch (e) { /* abaikan */ }
  }
}

function clearQr() {
  qrGeneration += 1; // batalkan janji QR data URL yang masih berjalan
  currentQr = null;
  qrDataUrl = null;
  qrCreatedAt = null;
  qrExpiresAt = null;
  clearQrWatchdog();
  if (ctxRef && typeof ctxRef.setQr === 'function') {
    try { ctxRef.setQr(null); } catch (e) { /* abaikan */ }
  }
}

function clearPairing() {
  pairingCode = null;
  pairingExpiresAt = null;
  pendingPairingPhone = null;
  pairingError = null;
}

function log(level, msg) {
  if (ctxRef && ctxRef.logger && typeof ctxRef.logger[level] === 'function') {
    ctxRef.logger[level]('whatsapp', msg);
  }
}

// Resolusi versi WA Web: PIN versi yang terbukti bagus 2.3000.1056658690
// (dari fetchLatestWaWebVersion) agar tidak ada pick non-deterministik yang
// bisa memicu 405 lagi. Hanya bila koneksi gagal dengan 405, percobaan
// berikutnya memakai fetchLatestWaWebVersion sebagai fallback.
const PINNED_WA_VERSION = [2, 3000, 1056658690];
let useFetchedWaVersion = false;
async function resolveWaVersion() {
  if (!useFetchedWaVersion) {
    return { version: [...PINNED_WA_VERSION], source: 'pinned-2.3000.1056658690' };
  }
  const tried = [];
  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const r = await fetchLatestWaWebVersion();
      tried.push('waweb:' + (r && r.version ? r.version.join('.') : '?') + '/latest=' + (r && r.isLatest));
      if (r && Array.isArray(r.version)) return { version: r.version, source: 'fetchLatestWaWebVersion(fallback-setelah-405)', tried };
    } catch (e) { tried.push('waweb:error:' + (e && e.message ? e.message : e)); }
  }
  return { version: [...PINNED_WA_VERSION], source: 'pinned-2.3000.1056658690(fallback-gagal)', tried };
}
// Format argumen log Baileys: String(objek) menghasilkan "[object Object]"
// yang menyembunyikan error aslinya (mis. "failed to decrypt message").
// Error -> message + baris stack pertama; objek -> JSON; sisanya String().
// Pesan identik yang membanjir (mis. decrypt gagal tiap ~5 detik) hanya
// dicatat 1x per 60 detik supaya log tidak tenggelam.
const baileysLogSeen = new Map(); // pesan -> epoch ms terakhir dicatat
function formatBaileysArg(a) {
  if (a instanceof Error) return (a.stack || a.message || String(a)).split('\n').slice(0, 3).join(' | ').slice(0, 500);
  if (a !== null && typeof a === 'object') {
    try {
      const j = JSON.stringify(a);
      if (j && j !== '{}') return j.slice(0, 500);
    } catch (e) { /* lanjut ke fallback */ }
    return Object.prototype.toString.call(a);
  }
  return String(a);
}
function baileysLogger() {
  const noop = () => {};
  const emit = (level, args) => {
    let msg = args.map(formatBaileysArg).join(' ');
    const now = Date.now();
    let effLevel = level;
    let windowMs = 60 * 1000;
    // B6 w5: 'init queries' Baileys gagal berulang dan tidak bisa ditindak
    // (29x, stack panjang) — demote ke WARN, satu baris, tanpa stack.
    if (/init queries/.test(msg)) {
      effLevel = 'warn';
      msg = "Baileys 'init queries' gagal (diabaikan — koneksi tetap berjalan).";
    }
    // B4 w5: gagal decrypt sesi Signal basi (satu JID, tiap pesan fromMe
    // yang di-sync) — bukan error yang bisa ditindak; demote ke WARN
    // dengan dedup 10 menit supaya tidak mendominasi log in-memory
    // (MAX_LINES=200). Sesi auth TIDAK dihapus (butuh persetujuan user).
    const dj = msg.match(/"remoteJid":"([^"]+)"/);
    if (/failed to decrypt message/.test(msg) && dj) {
      effLevel = 'warn';
      windowMs = 10 * 60 * 1000;
    }
    // Kunci dedup menormalisasi ID pesan yang selalu berubah, supaya satu
    // sesi rusak yang gagal decrypt tiap ~5 detik tidak membanjiri log
    // (pesan aslinya tetap dicatat 1x per jendela dedup).
    // Kunci dedup: tiap pesan gagal decrypt punya id unik, jadi kunci HARUS
    // berdasar JID + arah, bukan isi penuh — kalau tidak, tiap pesan lolos
    // sebagai "berbeda" dan banjir tetap terjadi (terbukti: 142 baris/24 mnt
    // sebelum throttle JID ini). Non-decrypt tetap pakai kunci isi penuh.
    let key;
    if (/failed to decrypt message/.test(msg) && dj) {
      key = 'decrypt:' + dj[1] + ':' + (/\"fromMe\":true/.test(msg) ? 'fromMe' : 'toMe');
    } else {
      key = msg.replace(/"id":"[^"]*"/g, '"id":"*"');
    }
    const last = baileysLogSeen.get(key);
    if (last && now - last < windowMs) return; // banjir: lewati duplikat dalam jendela
    baileysLogSeen.set(key, now);
    if (baileysLogSeen.size > 200) {
      const first = baileysLogSeen.keys().next().value;
      baileysLogSeen.delete(first);
    }
    log(effLevel, msg);
  };
  const base = {
    level: 'warn',
    trace: noop, debug: noop, info: noop,
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
    child: () => base,
  };
  return base;
}

function extractCodeAndMessage(err) {
  if (!err) return { code: null, message: '' };
  const code = (err.output && err.output.statusCode) || err.statusCode || null;
  const message = err.message ? String(err.message) : String(err);
  return { code, message };
}

let logoutInProgress = false;
function scheduleRetry() {
  if (manualStop) return;
  if (refreshInProgress || logoutInProgress) return; // sedang refresh QR / logout: jangan retry
  if (retryCount >= MAX_RETRIES) {
    state = 'error';
    running = false;
    detail = `Gagal terhubung setelah ${MAX_RETRIES} percobaan (code: ${lastErrorCode}). Coba restart dari dashboard.`;
    log('error', detail + (lastErrorMessage ? ` Error: ${lastErrorMessage}` : ''));
    return;
  }
  retryCount += 1;
  state = 'reconnecting';
  detail = `Mencoba terhubung ulang (${retryCount}/${MAX_RETRIES}) dalam 5 detik...`;
  log('warn', detail + (lastErrorCode != null ? ` (code: ${lastErrorCode})` : ''));
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { start(ctxRef).catch(() => {}); }, RETRY_DELAY_MS);
}

async function doPairingRequest(phone) {
  const clean = normalizePhone(phone);
  if (!clean) throw new Error('Nomor telepon tidak valid. Gunakan format internasional tanpa +, contoh 6281234567890 atau 081234567890.');
  if (!sock) throw new Error('Socket WhatsApp belum dibuat. Jalankan bot dulu, lalu minta kode pairing.');
  if (state === 'connected') throw new Error('WhatsApp sudah terhubung, tidak perlu kode pairing.');
  pairingError = null;
  const code = await sock.requestPairingCode(clean);
  pairingCode = String(code || '').replace(/-/g, '').toUpperCase();
  pairingExpiresAt = Date.now() + 60 * 1000;
  state = 'pairing';
  detail = 'Kode pairing tersedia — masukkan di WhatsApp (Perangkat Tertaut > Tautkan dengan nomor telepon).';
  log('info', `Kode pairing diminta untuk ${clean}. Kode berlaku 60 detik.`);
  return { code: pairingCode, expiresAt: pairingExpiresAt };
}

// ---------- Kirim pesan / broadcast (hanya bila terhubung) ----------
// TIDAK ADA pengiriman palsu: bila tidak terhubung, fungsi-fungsi ini throw
// dan route API mengembalikan 409 — pesan tidak pernah "berhasil" fiktif.

function isConnected() {
  return state === 'connected' && !!sock;
}

function normalizeJid(to) {
  const s = String(to || '').trim();
  if (!s) return null;
  if (s.includes('@')) return s; // sudah JID (…@s.whatsapp.net / …@g.us)
  const digits = normalizePhone(s);
  if (!digits) return null;
  return digits + '@s.whatsapp.net';
}

async function sendTo(to, message) {
  if (!isConnected()) throw new Error('WhatsApp belum terhubung. Pesan tidak dikirim.');
  const text = String(message || '').trim();
  if (!text) throw new Error('message wajib diisi.');
  const jid = normalizeJid(to);
  if (!jid) throw new Error('Nomor tujuan tidak valid. Gunakan format internasional tanpa +, contoh 6281234567890.');
  await sock.sendMessage(jid, { text });
  recordChat(jid, text, 'out');
  return { jid };
}

async function broadcast(numbers, message) {
  if (!isConnected()) throw new Error('WhatsApp belum terhubung. Broadcast dibatalkan — tidak ada pesan yang dikirim.');
  const list = Array.isArray(numbers) ? numbers : [];
  const results = [];
  for (const n of list) {
    let ok = false;
    try {
      await sendTo(n, message);
      results.push({ number: String(n), ok: true });
      log('info', `Broadcast terkirim ke ${n}.`);
      ok = true;
    } catch (e) {
      results.push({ number: String(n), ok: false, error: e && e.message ? e.message : String(e) });
      log('warn', `Broadcast gagal ke ${n}: ${e && e.message ? e.message : e}`);
    }
    if (ok) await sleep(1000); // jeda hanya setelah sukses, bukan pada nomor gagal
  }
  return results;
}

// ---------- Pesan terjadwal ----------
// Dipanggil server tiap 30 detik. Hanya mengirim bila terhubung; item 'once'
// dinonaktifkan setelah terkirim, item basi (ISO >24 jam, HH:MM >5 menit)
// dinonaktifkan tanpa dikirim (lihat core/scheduled.js).
async function checkScheduledInner() {
  let items = [];
  try {
    items = scheduled.getScheduled();
  } catch (e) {
    return { checked: 0, sent: 0, error: e && e.message ? e.message : String(e) };
  }
  const nowInfo = scheduled.jakartaNow();
  // Tandai item basi / nomor tidak valid BAHKAN saat terputus, supaya tidak
  // dicoba selamanya dan tidak menumpuk.
  for (const item of items) {
    if (!item || item.enabled === false) continue;
    if (!normalizePhone(item.to)) {
      try { scheduled.markStale(item.id); } catch (e) { /* abaikan */ }
      log('warn', `Pesan terjadwal ke ${item.to} nomornya tidak valid — dinonaktifkan.`);
      continue;
    }
    try {
      if (scheduled.isDue(item, nowInfo).reason === 'stale-once') {
        try { scheduled.markStale(item.id); } catch (e) { /* abaikan */ }
        // HH:MM 'once' basi setelah 5 menit, ISO 'once' setelah 24 jam.
        const staleSpec = scheduled.parseTimeSpec(item.time);
        const staleWindow = staleSpec && staleSpec.kind === 'hhmm' ? '5 menit' : '24 jam';
        log('warn', `Pesan terjadwal ke ${item.to} terlewat > ${staleWindow} — dinonaktifkan tanpa dikirim.`);
      }
    } catch (e) { /* abaikan */ }
  }
  if (!isConnected()) return { checked: items.length, sent: 0, skipped: 'not-connected' };
  let sent = 0;
  for (const item of items) {
    if (!item || item.enabled === false) continue;
    if (!normalizePhone(item.to)) continue; // sudah ditandai basi di atas
    let verdict;
    try {
      verdict = scheduled.isDue(item, nowInfo);
    } catch (e) {
      continue;
    }
    if (verdict.reason === 'stale-once') continue; // sudah ditandai basi di atas
    if (!verdict.due) continue;
    try {
      await sendTo(item.to, item.message);
      try { scheduled.markSent(item.id); } catch (e) { /* abaikan */ }
      sent += 1;
      log('info', `Pesan terjadwal terkirim ke ${item.to} (${item.repeat}).`);
    } catch (e) {
      log('error', `Gagal mengirim pesan terjadwal ke ${item.to}: ${e && e.message ? e.message : e}`);
    }
  }
  return { checked: items.length, sent };
}

// Penjaga tumpang tindih: checkScheduled dipanggil tiap 30 detik; bila satu
// putaran masih mengirim (sendTo lambat >30 detik), putaran berikutnya harus
// menunggu — tanpa penjaga ini, item yang sama bisa terkirim 2x (keduanya
// melihat due sebelum markSent pertama mendarat).
let checkingScheduled = false;
async function checkScheduled() {
  if (checkingScheduled) return { checked: 0, sent: 0, skipped: 'already-running' };
  checkingScheduled = true;
  try {
    return await checkScheduledInner();
  } finally {
    checkingScheduled = false;
  }
}

async function start(ctx) {
  ctxRef = ctx || ctxRef;
  manualStop = false;

  if (!makeWASocket || !useMultiFileAuthState) {
    state = 'error';
    running = false;
    lastErrorCode = null;
    lastErrorMessage = 'Modul @whiskeysockets/baileys belum terinstall. Jalankan npm install.';
    detail = lastErrorMessage;
    log('error', detail);
    return;
  }

  if (sock && (state === 'connecting' || state === 'waiting-qr' || state === 'pairing' || state === 'connected' || state === 'reconnecting')) {
    return; // sudah berjalan / sedang connecting
  }
  if (sock) {
    try { sock.end(); } catch (e) { /* abaikan */ }
    sock = null;
  }

  state = 'connecting';
  detail = 'Menghubungkan ke WhatsApp...';
  startedAt = Date.now();
  try {
    const resolved = await resolveWaVersion();
    const version = resolved.version;
    log('info', `Menggunakan versi WA Web ${version ? version.join('.') : '(default library)'} (sumber: ${resolved.source}).`);

    const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
      version,
      auth: authState,
      logger: baileysLogger(),
      printQRInTerminal: false,
      browser: Browsers ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '20.0.04'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    // Bila pairing diminta sebelum socket siap, kirim sekarang.
    if (pendingPairingPhone) {
      const phone = pendingPairingPhone;
      pendingPairingPhone = null;
      setTimeout(() => {
        doPairingRequest(phone).catch((e) => {
          pairingError = e && e.message ? e.message : String(e);
          log('error', `Gagal meminta kode pairing: ${pairingError}`);
        });
      }, 500);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update || {};

      if (qr) {
        state = 'waiting-qr';
        running = true; // socket aktif & menunggu scan — running=true
        detail = 'Menunggu scan QR WhatsApp dari dashboard.';
        setQr(qr);
        log('info', `QR WhatsApp tersedia — scan dari dashboard (berlaku ${QR_TTL_MS / 1000} detik, lalu auto-refresh).`);
        // (QR ASCII terminal sengaja dihapus: membanjiri log; QR hanya via qrDataUrl.)
      }

      if (connection === 'open') {
        retryCount = 0;
        qrRefreshAttempts = 0;
        refreshInProgress = false;
        state = 'connected';
        running = true;
        connectedAt = Date.now();
        connectedAs = (sock && sock.user && sock.user.id) || null;
        lastErrorCode = null;
        lastErrorMessage = null;
        detail = 'WhatsApp terhubung.';
        clearQr();
        clearPairing();
        log('info', `WhatsApp terhubung.${connectedAs ? ' Sebagai: ' + connectedAs : ''}`);
        // Terhubung (kembali): kirim order pelanggan yang antre (pending)
        // — mis. formulir lengkap saat WhatsApp sempat putus. Sekali tiap
        // order; gagal kirim tetap pending (tidak spam).
        try {
          const p = ai.flushPendingAdminOrders();
          if (p && typeof p.catch === 'function') p.catch((e) => log('warn', 'Flush pesanan pending gagal: ' + (e && e.message ? e.message : e)));
        } catch (e) { /* abaikan — flush tidak boleh mengganggu koneksi */ }
      }

      if (connection === 'close') {
        const { code, message } = extractCodeAndMessage(lastDisconnect && lastDisconnect.error);
        lastErrorCode = code;
        lastErrorMessage = message;
        // 405 = versi WA Web ditolak: percobaan berikutnya pakai versi live
        // dari fetchLatestWaWebVersion sebagai fallback dari versi pinned.
        if (code === 405 || (message && message.includes('405'))) useFetchedWaVersion = true;
        // 408 "QR refs attempts ended" = server WhatsApp menutup SESI QR
        // (batas refresh QR per sesi habis) — ini BUKAN kegagalan koneksi
        // dan tidak boleh menghabiskan jatah retry: socket baru mendapat
        // sesi QR baru. Reset penghitung sebelum scheduleRetry.
        const qrRefsEnded = code === 408 && message && message.includes('QR refs');
        if (qrRefsEnded) {
          retryCount = 0;
          log('warn', 'Sesi QR berakhir (QR refs attempts ended) — memulai sesi QR baru.');
        } else if (!manualStop) {
          // manualStop = stop() disengaja (panel Stop / restart bot /
          // shutdown server): jangan log sebagai gangguan koneksi.
          log('warn', `Koneksi WhatsApp terputus (code: ${code}).${message ? ' Error: ' + message : ''}`);
        }
        try { if (sock) sock.end(); } catch (e) { /* abaikan */ }
        sock = null;
        running = false;
        connectedAt = null;
        connectedAs = null;
        clearQr();
        clearPairing();
        if (manualStop) {
          state = 'stopped';
          detail = 'Dihentikan';
          return;
        }
        if (refreshInProgress || logoutInProgress) {
          // Sedang refresh QR / logout: jangan scheduleRetry, biarkan
          // refreshQr / logout yang melanjutkan; state tetap waiting-qr.
          state = 'waiting-qr';
          detail = logoutInProgress ? 'Logout — sesi dihapus, menunggu login baru.' : 'QR kedaluwarsa, mengambil QR baru...';
          return;
        }
        const loggedOut = DisconnectReason && code === DisconnectReason.loggedOut;
        if (loggedOut) {
          // Sesi logout: jangan hapus auth otomatis — kembali menunggu QR
          // agar pengguna bisa scan ulang. Jangan crash.
          retryCount = 0;
          state = 'waiting-qr';
          detail = 'Sesi WhatsApp logout. Scan ulang QR dari dashboard.';
          log('warn', 'Sesi WhatsApp logout — menunggu scan QR ulang.');
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => { start(ctxRef).catch(() => {}); }, 2000);
        } else {
          scheduleRetry();
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      try {
        if (!messages || !messages.length) return;
        if (type && type !== 'notify') return;
        for (const m of messages) {
          if (!m || !m.message) continue;
          if (m.key && m.key.fromMe) continue; // abaikan pesan sendiri
          if (m.key && m.key.remoteJid === 'status@broadcast') continue;
          const jid = m.key.remoteJid;
          if (!jid || !sock) continue;
          // AI hanya melayani chat 1-1; pesan grup diabaikan.
          if (jid.endsWith('@g.us')) continue;
          // Ambil teks pesan. Bentuk pesan Baileys bisa terbungkus
          // (ephemeral / view-once / document-with-caption) dan bentuknya
          // bermacam-macam — semua dibaca defensif, jangan pernah crash
          // karena bentuk pesan yang tidak dikenal.
          let msgContent = null;
          let nonTextKind = null; // jenis pesan non-teks yang dikenali
          try {
            msgContent = m.message || null;
            // Buka bungkus ephemeral / view-once / document-with-caption.
            for (let i = 0; i < 3 && msgContent; i++) {
              if (msgContent.ephemeralMessage && msgContent.ephemeralMessage.message) {
                msgContent = msgContent.ephemeralMessage.message;
              } else if (msgContent.viewOnceMessage && msgContent.viewOnceMessage.message) {
                msgContent = msgContent.viewOnceMessage.message;
              } else if (msgContent.viewOnceMessageV2 && msgContent.viewOnceMessageV2.message) {
                msgContent = msgContent.viewOnceMessageV2.message;
              } else if (msgContent.documentWithCaptionMessage && msgContent.documentWithCaptionMessage.message) {
                msgContent = msgContent.documentWithCaptionMessage.message;
              } else break;
            }
          } catch (e) { msgContent = null; }
          let text = '';
          let incomingLocation = null; // {lat, lng, address} bila pesan ini berisi lokasi
          try {
            if (msgContent) {
              text = msgContent.conversation
                || (msgContent.extendedTextMessage && msgContent.extendedTextMessage.text)
                || (msgContent.imageMessage && msgContent.imageMessage.caption)
                || (msgContent.videoMessage && msgContent.videoMessage.caption)
                || '';
              if (!text) {
                // Pesan non-teks: kenali jenisnya untuk balasan AI-aware.
                if (msgContent.stickerMessage) nonTextKind = 'stiker';
                else if (msgContent.audioMessage) nonTextKind = 'pesan suara';
                else if (msgContent.imageMessage) nonTextKind = 'gambar';
                else if (msgContent.videoMessage) nonTextKind = 'video';
                else if (msgContent.documentMessage) nonTextKind = 'dokumen';
                else if (msgContent.contactMessage) nonTextKind = 'kontak';
                else if (msgContent.pollCreationMessage || msgContent.pollCreationMessageV2 || msgContent.pollCreationMessageV3) nonTextKind = 'polling';
                else if (msgContent.reactionMessage) nonTextKind = 'reaksi';
                else if (msgContent.locationMessage) nonTextKind = null; // lokasi ditangani di bawah
                else nonTextKind = 'pesan non-teks';
              }
              // Lokasi (biasa / live): simpan terstruktur sebagai serlok LIVE
              // di memori AI SEBELUM generateReply, supaya field titikLokasi
              // terisi sebagai serlok live — bukan sekadar teks/link ketikan.
              const locMsg = msgContent.locationMessage || msgContent.liveLocationMessage;
              if (locMsg && typeof locMsg.degreesLatitude === 'number' && typeof locMsg.degreesLongitude === 'number') {
                incomingLocation = { lat: locMsg.degreesLatitude, lng: locMsg.degreesLongitude, address: typeof locMsg.address === 'string' ? locMsg.address : '' };
                text = (text ? text + '\n' : '') + `[Pelanggan membagikan titik lokasi: ${incomingLocation.lat},${incomingLocation.lng} — https://maps.google.com/?q=${incomingLocation.lat},${incomingLocation.lng}]`;
              }
            }
          } catch (e) { text = ''; nonTextKind = nonTextKind || 'pesan non-teks'; }
          // Pesan non-teks (gambar tanpa caption, stiker, pesan suara,
          // video tanpa caption, dokumen): JANGAN diabaikan diam-diam.
          // Kirim SATU balasan lewat AI dengan teks sintetis supaya AI
          // meminta pelanggan menuliskan kebutuhan / membagikan lokasi
          // dengan kata-kata — dan tercatat di memori seperti pesan biasa.
          // Kontak / polling / reaksi bukan percakapan: tetap diabaikan.
          if (!text && nonTextKind && ['gambar', 'stiker', 'pesan suara', 'video', 'dokumen', 'pesan non-teks'].includes(nonTextKind)) {
            text = `[Pelanggan mengirim ${nonTextKind} tanpa teks — minta mereka menuliskan kebutuhan atau membagikan titik lokasi dengan kata-kata]`;
          }
          if (!text || typeof text !== 'string') continue;
          const t = text.trim();
          if (!t) continue;
          const user = m.pushName || jid.split('@')[0];
          recordChat(jid, t, 'in', m.pushName || undefined);

          const send = async (replyText) => {
            await sock.sendMessage(jid, { text: replyText }).catch(() => {});
            recordChat(jid, replyText, 'out');
          };

          // Diagnostik tersembunyi (tidak pernah diiklankan ke pelanggan).
          const firstLower = (t.split(/\s+/)[0] || '').toLowerCase();
          if (firstLower === '.ping') {
            await send('Pong! WhatsApp aktif.');
            continue;
          }

          // Welcome sekali per JID (B13 w4) — sebelum balasan AI, hanya
          // pada pesan masuk pertama dari JID itu.
          await maybeSendWelcome(jid);

          // Semua pesan lain -> AI Customer Service.
          // Lokasi live yang SAMA dalam 10 menit: jangan spam balasan AI.
          if (incomingLocation) {
            try {
              const rec = ai.recordSerlok(jid, incomingLocation);
              if (rec && rec.duplicate) continue;
            } catch (e) { /* abaikan — generateReply tetap jalan */ }
          }
          try {
            await sock.sendPresenceUpdate('composing', jid).catch(() => {});
          } catch (e) { /* abaikan */ }
          try {
            const result = await ai.generateReply(jid, t, user, incomingLocation ? { location: incomingLocation } : undefined);
            if (result.source === 'disabled') {
              log('info', `AI dimatikan — pesan dari ${jid} tidak dibalas.`);
              continue;
            }
            if (result.reply) await send(result.reply);
            if (result.source === 'fallback') {
              log('warn', `AI gagal membalas ${jid} (fallback terkirim).${result.error ? ' ' + result.error : ''}`);
            }
          } catch (e) {
            log('error', `Gagal memproses pesan dari ${jid}: ${e && e.message ? e.message : e}`);
            try { await send(ai.fallbackReply(ai.loadSettings())); } catch (_) { /* abaikan */ }
          }
        }
      } catch (e) {
        log('error', `Gagal memproses pesan: ${e && e.message ? e.message : e}`);
      }
    });
  } catch (err) {
    const { code, message } = extractCodeAndMessage(err);
    state = 'error';
    running = false;
    lastErrorCode = code;
    lastErrorMessage = message || String(err);
    detail = `Gagal start${code != null ? ' (code: ' + code + ')' : ''}: ${lastErrorMessage}`;
    sock = null;
    log('error', `Gagal memulai bot WhatsApp: ${lastErrorMessage}${code != null ? ' (code: ' + code + ')' : ''}`);
    // Jangan throw — proses utama harus tetap hidup.
  }
}

async function stop() {
  manualStop = true;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  clearQrWatchdog();
  if (sock) {
    try { sock.end(); } catch (e) { /* abaikan */ }
    sock = null;
  }
  running = false;
  state = 'stopped';
  detail = 'Dihentikan';
  lastErrorCode = null;
  lastErrorMessage = null;
  clearQr();
  clearPairing();
}

async function restart() {
  await stop();
  manualStop = false;
  retryCount = 0;
  qrRefreshAttempts = 0;
  await start(ctxRef);
}

async function requestPairingCode(phone) {
  const clean = normalizePhone(phone);
  if (!clean) {
    throw new Error('Nomor telepon tidak valid. Gunakan format internasional tanpa +, contoh 6281234567890 atau 081234567890.');
  }
  if (state === 'connected') throw new Error('WhatsApp sudah terhubung, tidak perlu kode pairing.');
  if (!sock || state === 'stopped' || state === 'error') {
    // Socket belum ada / mati: nyalakan dulu, lalu minta kode saat socket siap.
    pairingError = null;
    pendingPairingPhone = clean;
    retryCount = 0;
    await start(ctxRef);
    // Tunggu sampai kode pairing muncul atau error tercatat (maks ~10 detik),
    // supaya error doPairingRequest tersurface di respons API, bukan cuma log.
    const started = Date.now();
    while (Date.now() - started < 10000) {
      if (pairingCode && pairingExpiresAt && Date.now() <= pairingExpiresAt) {
        return { code: pairingCode, expiresAt: pairingExpiresAt };
      }
      if (pairingError) throw new Error(pairingError);
      if (state === 'connected') throw new Error('WhatsApp sudah terhubung, tidak perlu kode pairing.');
      await sleep(250);
    }
    if (pairingError) throw new Error(pairingError);
    return { pending: true, message: 'Menghubungkan dulu, kode pairing akan muncul sesaat lagi.' };
  }
  return doPairingRequest(clean);
}

function getQrDataUrl() {
  return qrDataUrl;
}

function getPairing() {
  if (pairingCode && pairingExpiresAt && Date.now() > pairingExpiresAt) clearPairing();
  return { code: pairingCode, expiresAt: pairingExpiresAt, error: pairingError };
}

// Logout: akhiri socket, hapus sesi auth (isi data/wa-auth),
// bersihkan QR/pairing, state kembali waiting-qr. Bot lalu start ulang
// di background supaya QR baru segera tersedia.
async function logout() {
  logoutInProgress = true;
  manualStop = true;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  clearQrWatchdog();
  if (sock) {
    try { const r = sock.end(); if (r && typeof r.then === 'function') await r; } catch (e) { /* abaikan */ }
    sock = null;
  }
  // Hapus isi AUTH_DIR (bukan foldernya).
  try {
    if (fs.existsSync(AUTH_DIR)) {
      for (const f of fs.readdirSync(AUTH_DIR)) {
        try { fs.rmSync(path.join(AUTH_DIR, f), { recursive: true, force: true }); } catch (e) { /* abaikan */ }
      }
    }
  } catch (e) { log('warn', 'Gagal menghapus wa-auth: ' + e.message); }
  running = false;
  state = 'waiting-qr';
  detail = 'Logout — sesi dihapus, menunggu login baru.';
  connectedAt = null;
  connectedAs = null;
  clearQr();
  clearPairing();
  log('info', 'WhatsApp logout dari panel — sesi auth dihapus, QR baru akan dibuat.');
  logoutInProgress = false;
  // Start ulang di background agar QR baru muncul; state sudah waiting-qr
  // sehingga status langsung benar walau QR belum tiba.
  setTimeout(() => {
    manualStop = false;
    retryCount = 0;
    qrRefreshAttempts = 0;
    start(ctxRef).catch(() => {});
  }, 500);
  return { ok: true, state: 'waiting-qr' };
}

function status() {
  // running=true bila socket aktif dan state waiting-qr/connecting/pairing/
  // reconnecting/connected — bukan hanya saat connected.
  const isRunning = running || (!!sock && ['waiting-qr', 'connecting', 'pairing', 'reconnecting', 'connected'].includes(state));
  return {
    name: 'whatsapp',
    label: 'WhatsApp',
    running: isRunning,
    state,
    detail,
    uptime: uptimeStr(),
    processUptime: process.uptime(),
    connectedAs,
    lastErrorCode,
    lastError: lastErrorMessage,
    qrAvailable: !!currentQr,
    qrExpiresAt: qrExpiresAt ? new Date(qrExpiresAt).toISOString() : null,
    qrSecondsLeft: qrSecondsLeft(),
    qrRefreshing,
    pairingCode,
    pairingExpiresAt,
    pairingError,
  };
}

module.exports = {
  name: 'whatsapp',
  label: 'WhatsApp',
  start,
  stop,
  restart,
  logout,
  status,
  normalizePhone,
  normalizeJid,
  requestPairingCode,
  getQrDataUrl,
  getPairing,
  // Live QR
  getQrInfo,
  ensureFreshQr,
  refreshQr,
  // Kirim pesan
  isConnected,
  sendTo,
  broadcast,
  // Chat terbaru (hanya yang terlihat sejak server jalan)
  getRecentChats,
  removeRecentChat,
  // Pesan welcome (B13 w4)
  hasBeenWelcomed,
  markWelcomed,
  maybeSendWelcome,
  // Pesan terjadwal
  checkScheduled,
};
