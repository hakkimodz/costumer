// Loader bot — panel ini WhatsApp-only, SATU AKUN: bots/whatsapp.js.
// Semua fungsi mendelegasikan ke satu instance bot (data/wa-auth).
const whatsapp = require('./whatsapp');

let ctxRef = null;
let currentQr = null;

function wrapCtx(ctx) {
  if (!ctx) return ctx;
  const originalSetQr = typeof ctx.setQr === 'function' ? ctx.setQr.bind(ctx) : null;
  return {
    ...ctx,
    setQr: (qr) => {
      currentQr = qr || null;
      if (originalSetQr) {
        try { originalSetQr(qr); } catch (e) { /* abaikan */ }
      }
    },
  };
}

function safeStatus() {
  try {
    return whatsapp.status();
  } catch (e) {
    return {
      name: 'whatsapp',
      label: 'WhatsApp',
      running: false,
      state: 'error',
      detail: String(e && e.message ? e.message : e),
    };
  }
}

// B14 w5: aksi start/stop/restart sebelumnya selalu mengembalikan status
// mentah tanpa penanda gagal, sehingga API selalu ok:true. Tambahkan
// ok:false bila bot.state === 'error' supaya server.js bisa mengembalikan
// 500, bukan sukses palsu.
function withOk(st) {
  const s = st || {};
  return { ...s, ok: s.state !== 'error' };
}

async function startAll(ctx) {
  ctxRef = wrapCtx(ctx);
  try {
    await whatsapp.start(ctxRef);
  } catch (err) {
    const logger = ctx && ctx.logger;
    if (logger && typeof logger.error === 'function') {
      logger.error('whatsapp', `Gagal memulai bot WhatsApp: ${err && err.message ? err.message : err}`);
    }
  }
  return getStatus();
}

// ---------- Kontrol (akun tunggal) ----------

async function startBot() {
  if (!ctxRef) return { name: 'whatsapp', running: false, state: 'error', detail: 'startAll belum dipanggil (ctx belum tersedia)', ok: false };
  try { await whatsapp.start(ctxRef); } catch (err) {
    const logger = ctxRef && ctxRef.logger;
    if (logger && typeof logger.error === 'function') logger.error('whatsapp', `Gagal memulai bot: ${err && err.message ? err.message : err}`);
  }
  return withOk(safeStatus());
}

async function stopBot() {
  try { await whatsapp.stop(); } catch (err) {
    const logger = ctxRef && ctxRef.logger;
    if (logger && typeof logger.error === 'function') logger.error('whatsapp', `Gagal menghentikan bot: ${err && err.message ? err.message : err}`);
  }
  return withOk(safeStatus());
}

async function restartBot() {
  try {
    if (typeof whatsapp.restart === 'function') await whatsapp.restart();
    else { await whatsapp.stop(); await whatsapp.start(ctxRef); }
  } catch (err) {
    const logger = ctxRef && ctxRef.logger;
    if (logger && typeof logger.error === 'function') logger.error('whatsapp', `Gagal merestart bot: ${err && err.message ? err.message : err}`);
  }
  return withOk(safeStatus());
}

function getStatus() {
  return [safeStatus()];
}

// ---------- QR live ----------

function getQrInfo() {
  try {
    if (typeof whatsapp.getQrInfo === 'function') return whatsapp.getQrInfo() || {};
  } catch (e) { /* abaikan */ }
  let st = 'unknown';
  try { const s = whatsapp.status(); if (s && s.state) st = s.state; } catch (e) { /* abaikan */ }
  return { qr: null, state: st };
}

function getQr() {
  return getQrInfo();
}

async function ensureFreshQr(timeoutMs) {
  if (typeof whatsapp.ensureFreshQr === 'function') return whatsapp.ensureFreshQr(timeoutMs);
  return getQrInfo();
}

// ---------- Koneksi / kirim ----------

function isConnected() {
  try {
    if (typeof whatsapp.isConnected === 'function') return whatsapp.isConnected();
    const s = whatsapp.status();
    return !!(s && s.state === 'connected');
  } catch (e) {
    return false;
  }
}

async function sendMessage(to, message) {
  return whatsapp.sendTo(to, message);
}

async function broadcast(numbers, message) {
  return whatsapp.broadcast(numbers, message);
}

// Hapus satu chat dari "Chat Terakhir" (B11 w4) — dipakai route DELETE
// /api/ai/chats/:jid di server.js.
function removeRecentChat(jid) {
  try {
    if (typeof whatsapp.removeRecentChat === 'function') return whatsapp.removeRecentChat(jid);
  } catch (e) { /* abaikan */ }
  return false;
}

function getChats() {
  let chats = [];
  try {
    if (typeof whatsapp.getRecentChats === 'function') chats = whatsapp.getRecentChats();
  } catch (e) { /* abaikan */ }
  let st = null;
  try { st = whatsapp.status(); } catch (e) { /* abaikan */ }
  return {
    connected: isConnected(),
    connectedAs: (st && st.connectedAs) || null,
    state: (st && st.state) || 'unknown',
    chats,
    note: 'Baileys berjalan tanpa in-memory store (syncFullHistory: false). Daftar ini persisten (data/recent-chats.json) + di-backfill dari memori AI pelanggan, jadi tetap tampil setelah restart. Riwayat lengkap tidak disimpan dan tidak dibuat-buat.',
  };
}

// Periksa & kirim pesan terjadwal yang jatuh tempo.
async function checkScheduled() {
  try {
    if (typeof whatsapp.checkScheduled === 'function') {
      const r = await whatsapp.checkScheduled();
      return r || { checked: 0, sent: 0 };
    }
  } catch (e) { /* abaikan */ }
  return { checked: 0, sent: 0 };
}

function setQr(qr) {
  currentQr = qr || null;
  if (ctxRef && typeof ctxRef.setQr === 'function') {
    try { ctxRef.setQr(qr); } catch (e) { /* abaikan */ }
  }
}

async function requestPairingCode(phone) {
  return whatsapp.requestPairingCode(phone);
}

async function logoutBot() {
  if (typeof whatsapp.logout === 'function') return whatsapp.logout();
  await whatsapp.stop();
  return { ok: true, state: 'waiting-qr' };
}

function normalizePhone(input) {
  if (typeof whatsapp.normalizePhone === 'function') return whatsapp.normalizePhone(input);
  return null;
}

function stopAll() {
  try { return Promise.resolve(whatsapp.stop()); } catch (e) { return Promise.resolve(); }
}

module.exports = {
  startAll, startBot, stopBot, restartBot, logoutBot,
  getStatus, getQr, getQrInfo, ensureFreshQr, setQr,
  requestPairingCode, stopAll, isConnected, sendMessage, broadcast, getChats,
  removeRecentChat,
  checkScheduled, normalizePhone,
};
