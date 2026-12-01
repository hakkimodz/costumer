// Konfigurasi website panel WhatsApp (judul, heading, teks, tema, background)
// — diubah dari panel, tanpa restart. Disimpan di data/site.json.
// saveSite melakukan MERGE dengan field yang sudah tersimpan: field yang
// tidak dikirim tidak ikut terhapus.
// KONTRAK UNIT (disepakati dengan frontend):
//   bgOpacity dan bgDark disimpan sebagai number 0..1 di site.json.
//   Backend MENERIMA 0..1, 0..100, string numerik, dan (bgDark) boolean
//   legacy true->0.72 / false->0, lalu menormalisasi ke 0..1.
//   bgBlur tetap px 0..50. Frontend mengirim /100 dan memuat *100.
const fs = require('fs');
const path = require('path');
const store = require('./store');

const SITE_FILE = path.join(__dirname, '..', 'data', 'site.json');

const DEFAULTS = {
  title: 'Panel Bot WhatsApp',
  heading: 'Selamat datang di Panel Bot WhatsApp',
  text: 'Bot WhatsApp berjalan di VPS — scan QR atau pakai kode pairing untuk login.',
  theme: '#25D366',
  // Background panel (dipakai public/index.html bila diaktifkan).
  bgEnabled: false, // boolean: pakai gambar background
  bgOpacity: 0.5, // number 0..1: opasitas overlay gambar
  bgBlur: 8, // number 0..50: blur background (px)
  bgDark: 0, // number 0..1: kegelapan overlay (legacy boolean true->0.72, false->0)
};

const MAX_LEN = { title: 120, heading: 200, text: 500, theme: 7 };
const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const FIELD_TYPES = {
  title: 'string',
  heading: 'string',
  text: 'string',
  theme: 'color',
  bgEnabled: 'boolean',
  bgOpacity: 'opacity',
  bgBlur: 'number',
  bgDark: 'opacity',
};

// Normalisasi nilai opacity ke 0..1. Terima number 0..1, number 0..100,
// string numerik ("69", "0.69"), dan boolean (khusus bgDark legacy:
// true->0.72, false->0; untuk bgOpacity boolean true->1, false->0).
// Kembalikan null bila tidak bisa diartikan sebagai angka.
function normalizeOpacity(val, isBgDark) {
  if (typeof val === 'boolean') return val ? (isBgDark ? 0.72 : 1) : 0;
  let num;
  if (typeof val === 'number') num = val;
  else if (typeof val === 'string' && val.trim() !== '') num = Number(val.trim());
  else return null;
  if (!Number.isFinite(num)) return null;
  if (num > 1 && num <= 100) num = num / 100;
  if (num < 0 || num > 1) return null;
  // Bulatkan ke 4 desimal agar 69 -> 0.69 persis.
  return Math.round(num * 10000) / 10000;
}

function normalizeStored(site) {
  const out = { ...site };
  // Migrasi nilai legacy yang masih tersimpan di site.json.
  const op = normalizeOpacity(out.bgOpacity, false);
  if (op !== null) out.bgOpacity = op;
  const dk = normalizeOpacity(out.bgDark, true);
  if (dk !== null) out.bgDark = dk;
  if (typeof out.bgBlur === 'string') {
    const n = Number(out.bgBlur);
    if (Number.isFinite(n)) out.bgBlur = Math.max(0, Math.min(50, n));
  }
  return out;
}

function load() {
  const parsed = store.loadJson(SITE_FILE, null);
  if (!parsed || typeof parsed !== 'object') return { ...DEFAULTS };
  return normalizeStored({ ...DEFAULTS, ...parsed });
}

function getSite() {
  return load();
}

function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Body harus berupa objek JSON.' };
  }
  const current = load();
  const site = { ...current };
  for (const key of Object.keys(DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const val = input[key];
    const kind = FIELD_TYPES[key] || 'string';
    if (kind === 'boolean') {
      if (typeof val === 'boolean') site[key] = val;
      else if (typeof val === 'string' && (val.trim().toLowerCase() === 'true' || val.trim().toLowerCase() === 'false')) site[key] = val.trim().toLowerCase() === 'true';
      else if (val === 1 || val === 0) site[key] = val === 1;
      else return { ok: false, error: `Field '${key}' harus berupa boolean (true/false).` };
    } else if (kind === 'opacity') {
      const norm = normalizeOpacity(val, key === 'bgDark');
      if (norm === null) return { ok: false, error: `Field '${key}' harus berupa angka 0..1 atau 0..100.` };
      site[key] = norm;
    } else if (kind === 'number') {
      let num;
      if (typeof val === 'number') num = val;
      else if (typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val.trim()))) num = Number(val.trim());
      else return { ok: false, error: `Field '${key}' harus berupa angka.` };
      if (key === 'bgBlur' && (num < 0 || num > 50)) return { ok: false, error: "Field 'bgBlur' harus 0..50." };
      site[key] = num;
    } else {
      if (typeof val !== 'string') return { ok: false, error: `Field '${key}' harus berupa string.` };
      const trimmed = val.trim();
      // String kosong = pertahankan nilai saat ini (jangan 400, jangan hapus).
      // Berlaku untuk theme dan title (dan heading/text demi keamanan).
      if (trimmed === '') continue;
      if (kind === 'color') {
        if (!HEX_COLOR.test(trimmed)) return { ok: false, error: "Field 'theme' harus berupa warna hex, contoh #25D366." };
        site.theme = trimmed;
      } else {
        if (trimmed.length > MAX_LEN[key]) return { ok: false, error: `Field '${key}' terlalu panjang (maks ${MAX_LEN[key]} karakter).` };
        site[key] = trimmed;
      }
    }
  }
  return { ok: true, site };
}

function saveSite(input) {
  const v = validate(input);
  if (!v.ok) return v;
  try {
    store.saveJson(SITE_FILE, v.site);
    return { ok: true, site: v.site };
  } catch (e) {
    return { ok: false, error: 'Gagal menyimpan site.json: ' + e.message };
  }
}

module.exports = { DEFAULTS, SITE_FILE, getSite, load, validate, saveSite, normalizeOpacity };
