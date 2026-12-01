// Pengaturan bot WhatsApp — diatur dari panel.
// SATU AKUN: memakai data/settings.json. Hanya pengaturan WhatsApp:
// nama bot, pesan welcome, pesan goodbye, PUBLIC_URL.
// (Pesan welcome/goodbye saat ini tidak dipakai bot — semua balasan
// pelanggan ditangani AI Customer Service di core/ai.js. Field tetap
// disimpan agar pengaturan lama tidak hilang.)
// TIDAK ADA token bot lain di sini; tidak ada secret yang disimpan.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const SETTINGS_FILE = path.join(__dirname, '..', 'data', 'settings.json');

const DEFAULTS = {
  botName: 'Bot WhatsApp',
  welcomeMessage: '',
  goodbyeMessage: '',
  publicUrl: '',
};

const MAX_LEN = { botName: 80, welcomeMessage: 1000, goodbyeMessage: 1000, publicUrl: 300 };

function load() {
  const parsed = store.loadJson(SETTINGS_FILE, null);
  const stored = parsed && typeof parsed === 'object' ? parsed : {};
  const settings = { ...DEFAULTS, ...stored };
  // Fallback env (opsional) bila settings.json belum punya nilai.
  if (!stored.botName && process.env.WHATSAPP_BOT_NAME) settings.botName = process.env.WHATSAPP_BOT_NAME;
  if (!stored.welcomeMessage && process.env.WHATSAPP_WELCOME_MESSAGE) settings.welcomeMessage = process.env.WHATSAPP_WELCOME_MESSAGE;
  if (!stored.publicUrl && process.env.PUBLIC_URL) settings.publicUrl = process.env.PUBLIC_URL;
  return settings;
}

function getSettings() {
  return load();
}

function saveSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Body harus berupa objek JSON.' };
  }
  const current = load();
  const settings = { ...current };
  for (const key of Object.keys(DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const val = input[key];
    if (typeof val !== 'string') return { ok: false, error: `Field '${key}' harus berupa string.` };
    const trimmed = val.trim();
    if (trimmed.length > MAX_LEN[key]) return { ok: false, error: `Field '${key}' terlalu panjang (maks ${MAX_LEN[key]} karakter).` };
    // botName kosong = pertahankan nilai saat ini (jangan simpan string kosong).
    if (key === 'botName' && trimmed === '') continue;
    if (key === 'publicUrl' && trimmed && !/^https?:\/\/.+/.test(trimmed)) {
      return { ok: false, error: 'publicUrl harus diawali http:// atau https://.' };
    }
    settings[key] = trimmed;
  }
  try {
    store.saveJson(SETTINGS_FILE, settings);
    return { ok: true, settings };
  } catch (e) {
    return { ok: false, error: 'Gagal menyimpan settings.json: ' + e.message };
  }
}

module.exports = { DEFAULTS, SETTINGS_FILE, getSettings, load, saveSettings };
