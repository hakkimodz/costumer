// AI Customer Service — Jasa Sumur Bor (Malang).
// Satu-satunya penjawab pesan pelanggan: setiap pesan WhatsApp masuk
// diteruskan ke AI (OpenAI-compatible /chat/completions) dan balasannya
// dikirim ke pelanggan. TIDAK ADA balasan template/rule/command lagi.
//
// Konfigurasi (tanpa restart, diatur dari panel):
//   data/ai-settings.json — nama AI, tone, gaya sapaan, nomor WA admin,
//     toggle AI on/off, dan teks system prompt (bisa diedit dari panel).
// Kredensial AI dibaca dari .env (AI_BASE_URL, AI_MODEL, AI_API_KEY).
//   !!! API KEY TIDAK PERNAH dicetak ke log, respons API, atau panel !!!
//   Error dari AI hanya dicatat sebagai status + pesan yang sudah
//   dibersihkan dari key (lihat redact()).
//
// Memori per chat: data/ai-memory/<jid-aman>.json
//   nama asli, alamat, kebutuhan, progres formulir/survei, dan ~20 pesan
//   terakhir — persisten di disk (tahan restart), dimuat ke konteks AI
//   supaya AI ingat pelanggan antar pesan dan antar hari.
//
// Data wilayah: data/malang-areas.json (ditulis agen riset terpisah).
//   Dibaca fresh tiap request (dengan cache mtime), fallback aman bila
//   file belum ada: cakupan umum Kota Malang, Kabupaten Malang, Kota Batu.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const store = require('./store');
const logger = require('./logger');
const { normalizePhone } = require('./phone');

const DATA_DIR = path.join(__dirname, '..', 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'ai-settings.json');
const MEMORY_DIR = path.join(DATA_DIR, 'ai-memory');
const AREAS_FILE = path.join(DATA_DIR, 'malang-areas.json');

const MAX_HISTORY = 20; // pesan terakhir yang disimpan per chat
const CONTEXT_HISTORY = 12; // pesan terakhir yang dikirim ke AI
const FETCH_TIMEOUT_MS = 30000; // timeout per percobaan panggil AI (30 detik)
const AI_RETRY_MAX = 2; // jumlah retry setelah percobaan pertama gagal (total maks 3 percobaan)
const AI_RETRY_BACKOFF_MS = [500, 1500]; // jeda sebelum retry ke-1 dan ke-2
const HEALTH_TIMEOUT_MS = 8000; // timeout health check AI
const HEALTH_CACHE_MS = 60 * 1000; // cache hasil health check maks 60 detik
const RATE_LIMIT_MAX = 10; // maks panggilan AI per chat ...
const RATE_LIMIT_FORM_MAX = 30; // jawaban formulir/koreksi/konfirmasi: 30 per 5 menit (13 langkah form tidak boleh stall di tengah jalan)
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // ... dalam 5 menit
const DEDUP_WINDOW_MS = 60 * 1000; // pesan identik dalam 60 detik tidak memanggil AI lagi
const LEAD_STATUSES = ['baru', 'dihubungi', 'selesai'];
const ADMIN_LOG_FILE = path.join(DATA_DIR, 'admin-send-log.json');
// Nomor WA admin: 62 + 8-13 digit (total 10-15 digit, diawali 62).
// Nomor Indonesia 12 digit total (mis. 628123456789, dari 081234567890)
// VALID — sama seperti 13 digit (6281234567890). Ditolak hanya bila total
// <10 atau >15 digit setelah normalisasi, bukan 62, atau berisi non-digit.
const ADMIN_WA_RE = /^62\d{8,13}$/;
// Pesan error tunggal untuk semua penolakan nomor admin (backend + panel
// memakai teks yang sama): "10-15 digit, diawali 62".
const ADMIN_WA_ERROR = 'Nomor WA admin tidak valid. Pakai nomor Indonesia, contoh 6281234567890 (10-15 digit, diawali 62).';
const ADMIN_SEND_BACKOFF_MS = [1000, 3000, 8000]; // jeda retry kirim admin
const ADMIN_SEND_STATUSES = ['none', 'pending', 'sent', 'failed'];

// ---------- Presisi formulir: urutan, validasi, intent, serlok ----------
// Upgrade 2026-12-01: satu pertanyaan per balasan + validasi deterministik
// SEBELUM profil disimpan, klasifikasi intent, serlok wajib live / link-only
// terkonfirmasi, keluhan langsung ke admin, konfirmasi eksplisit.
// Semua aturan keras tinggal di sini (bukan hanya di prompt AI) supaya
// perilaku tidak bergantung pada mood model.
const FORM_ORDER = [
  'namaAsli', 'nomorWa', 'dusun', 'desa', 'kecamatan', 'kota',
  'titikLokasi', 'kebutuhan', 'kedalaman', 'sumberAir', 'kondisiTanah',
  'pompa', 'jadwalSurvei',
];
const FORM_LABELS = {
  namaAsli: 'nama asli lengkap', nomorWa: 'nomor WA', dusun: 'dusun',
  desa: 'desa/kelurahan', kecamatan: 'kecamatan', kota: 'kota/kabupaten',
  titikLokasi: 'titik lokasi (Share Location)', kebutuhan: 'kebutuhan',
  kedalaman: 'kedalaman sumur', sumberAir: 'sumber air saat ini',
  kondisiTanah: 'kondisi tanah / akses jalan', pompa: 'pompa',
  jadwalSurvei: 'jadwal survei',
};
const FORM_QUESTIONS = {
  namaAsli: 'Boleh tahu nama asli lengkap kakak? (nama depan + nama belakang, contoh: Budi Santoso)',
  nomorWa: 'Boleh konfirmasi nomor WA kakak yang aktif? (contoh: 081234567890)',
  dusun: 'Kakak tinggal di dusun apa? (contoh: Krajan)',
  desa: 'Desa atau kelurahannya apa kak? (contoh: Tumpang)',
  kecamatan: 'Kecamatannya apa kak? (contoh: Tumpang)',
  kota: 'Kota atau kabupatennya apa kak? (contoh: Kab. Malang)',
  titikLokasi: 'Boleh kirim Share Location lokasinya kak? Tekan tombol 📎 (lampiran) di WhatsApp > Lokasi > Kirim lokasi saat ini.',
  kebutuhan: 'Sumurnya untuk kebutuhan apa kak? (contoh: rumah tinggal, kos, sawah, industri)',
  kedalaman: 'Mau sedalam berapa meter kak sumurnya? (tulis angka + meter, contoh: 30 meter)',
  sumberAir: 'Sumber air kakak saat ini apa? (contoh: PDAM, sumur lama, mata air, belum ada)',
  kondisiTanah: 'Bagaimana kondisi tanah dan akses jalan ke lokasinya kak? (contoh: tanah keras, jalan luas bisa dilalui mobil)',
  pompa: 'Pompa yang diinginkan seperti apa kak? (contoh: Submersible, Jet pump, atau belum tahu)',
  jadwalSurvei: 'Kapan mau dijadwalkan surveinya kak? (contoh: besok, atau Sabtu, 5 Desember 2026)',
};
const FORM_STATES = ['idle', 'collecting', 'confirming', 'done', 'complaint'];
const INTENTS = ['FORM_ANSWER', 'GENERAL_QUESTION', 'COMPLAINT', 'CORRECTION', 'CONFIRMATION', 'GREETING', 'OUT_OF_AREA', 'OTHER'];
const COMPLAINT_DEDUP_MS = 10 * 60 * 1000; // keluhan identik 10 menit -> satu kirim
const SUMMARY_CONFIRM_WINDOW_MS = 30 * 60 * 1000; // rangkuman dianggap "baru" 30 menit
const COMPLAINT_RE = /(keruh|bau\b|kering|rusak|bocor|tidak keluar|nggak keluar|gak keluar|debit (air )?(kecil|sedikit)|air.{0,25}(keruh|kecil|bau|kotor|habis|mati|tidak keluar|berpasir|berlumpur)|kecewa|komplain|keluhan|tidak puas|jelek|parah|bermasalah|macet|tersumbat|mampet|rembes|retak|pompa (mati|rusak|tidak (jalan|nyala|berfungsi))|sumur (kering|bermasalah|rusak))/i;
const PRICE_RE = /(harga|biaya|tarif|ongkos|harganya|berapaan|berapa.*(rp|rupiah|harga|biaya|per meter))/i;
const OUT_OF_AREA_CITIES_RE = /\b(surabaya|sidoarjo|kediri|pasuruan|mojokerto|jombang|probolinggo|lumajang|jember|banyuwangi|jakarta|bandung|semarang|yogyakarta|jogja|solo|madiun|blitar|tulungagung|gresik|lamongan|bojonegoro|tubana|madura|bali|denpasar|malang selatan)\b/i;

// ----- Jarak edit (Levenshtein) untuk fuzzy-match nama wilayah -----
function levenshtein(a, b) {
  const s = String(a || ''), t = String(b || '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = Array.from({ length: t.length + 1 }, (_, i) => i);
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length];
}

// Cari nama wilayah (kind: 'dusun'|'desa'|'kecamatan') di data/malang-areas.json.
// Kembalikan {ok:true, canonical} bila cocok persis, atau {ok:false,
// suggestion} bila ada yang mirip (typo), atau {ok:false, reason:'not-found'}.
function fuzzyAreaMatch(kind, raw) {
  const areas = loadAreas();
  const idx = (areas.index || []).filter((e) => e.kind === kind);
  const norm = String(raw || '').trim().toLowerCase();
  if (!norm) return { ok: false, reason: 'empty' };
  const exact = idx.find((e) => String(e.name || '').toLowerCase() === norm);
  if (exact) return { ok: true, canonical: exact.name };
  let best = null, bestD = Infinity;
  for (const e of idx) {
    const d = levenshtein(norm, String(e.name || '').toLowerCase());
    if (d < bestD) { bestD = d; best = e; }
  }
  const maxDist = Math.max(1, Math.floor(norm.length / 5)); // 'Malang' vs 'Lawang' (jarak 2) bukan typo — jangan sarankan
  if (best && bestD <= maxDist) return { ok: false, reason: 'typo', suggestion: best.name };
  return { ok: false, reason: 'not-found' };
}

// ----- Status field formulir (serlok punya aturan sendiri) -----
function isFieldFilled(mem, field) {
  if (!mem || !mem.profile) return false;
  if (field === 'titikLokasi') {
    // Titik lokasi HANYA lengkap bila: ada nilai + serlok live, ATAU
    // link-only yang sudah dikonfirmasi eksplisit oleh pelanggan.
    if (!mem.profile.titikLokasi) return false;
    if (!mem.serlok || typeof mem.serlok !== 'object') return false;
    if (mem.serlok.type === 'live') return true;
    if (mem.serlok.type === 'link-only' && mem.serlokConfirmedLinkOnly === true) return true;
    return false;
  }
  return !!mem.profile[field];
}
function currentFormStep(mem) {
  for (const f of FORM_ORDER) { if (!isFieldFilled(mem, f)) return f; }
  return null;
}
function formComplete(mem) {
  return FORM_ORDER.every((f) => isFieldFilled(mem, f));
}
function getSerlokStatus(mem) {
  if (!mem || !mem.serlok || typeof mem.serlok !== 'object') return { type: null, link: null };
  return { type: mem.serlok.type || null, link: mem.serlok.link || null, lat: mem.serlok.lat ?? null, lng: mem.serlok.lng ?? null, at: mem.serlok.at || null, confirmedLinkOnly: mem.serlokConfirmedLinkOnly === true };
}

// Hash deterministik profil + serlok — dipakai summaryProfileHash (B5):
// rangkuman hanya sah untuk data yang persis sama seperti saat ditampilkan.
function profileHash(mem) {
  const p = (mem && mem.profile) || {};
  const serlok = mem && mem.serlok && typeof mem.serlok === 'object'
    ? `${mem.serlok.type || ''}:${mem.serlok.link || ''}` : '';
  const s = FORM_ORDER.map((f) => `${f}=${p[f] || ''}`).join('|') + `|serlok:${serlok}`;
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

// B5: data berubah setelah rangkuman ditampilkan -> flag konfirmasi hangus
// (rangkuman baru harus ditampilkan dulu sebelum "Sudah benar" dihitung).
function clearSummaryFlag(mem) {
  if (!mem) return;
  mem.summaryShownAt = null;
  mem.summaryProfileHash = null;
}

// ----- Serlok live (hanya dari pesan lokasi WhatsApp / injeksi test) -----
// TIDAK PERNAH dipanggil dari pesan teks pelanggan biasa: alamat ketikan
// atau link Maps tidak boleh masuk ke sini.
function recordSerlokMem(mem, loc) {
  const lat = Number(loc && loc.lat), lng = Number(loc && loc.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return { ok: false, error: 'Koordinat tidak valid.' };
  }
  const prev = mem.serlok && typeof mem.serlok === 'object' ? mem.serlok : null;
  if (prev && prev.type === 'live' && prev.lat === lat && prev.lng === lng && prev.at
    && Date.now() - new Date(prev.at).getTime() < 10 * 60 * 1000) {
    return { ok: true, serlok: prev, duplicate: true };
  }
  const link = `https://maps.google.com/?q=${lat},${lng}`;
  mem.serlok = { type: 'live', lat, lng, link, address: typeof loc.address === 'string' ? loc.address.slice(0, 200) : '', at: new Date().toISOString() };
  mem.serlokConfirmedLinkOnly = false;
  clearSummaryFlag(mem); // B5: serlok baru mengubah data setelah rangkuman -> flag hangus
  mem.profile.titikLokasi = link;
  if (mem.serlok.address && !mem.profile.alamat) mem.profile.alamat = mem.serlok.address;
  return { ok: true, serlok: mem.serlok, duplicate: false };
}
function recordSerlok(jid, loc) {
  const mem = loadMemory(jid);
  const r = recordSerlokMem(mem, loc);
  if (r.ok && !r.duplicate) saveMemory(mem);
  return r;
}

// Nama yang persis nama wilayah (atau berawalan Kab./Kota/Kec./Desa/Dusun)
// BUKAN nama orang — tolak sebagai nama asli.
function looksLikePlaceName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  if (/^(kab\.?|kota|kabupaten|kec\.?|kecamatan|desa|kelurahan|kel\.?|dusun|jl\.?|jalan)\b/.test(n)) return true;
  const areas = loadAreas();
  const idx = (areas.index || []).filter((e) => e.kind === 'kecamatan' || e.kind === 'desa');
  return idx.some((e) => String(e.name || '').toLowerCase() === n);
}

// ----- Validasi deterministik per field (sebelum profil disimpan) -----
// Mengembalikan {ok:true, value} atau {ok:false, reason} — reason adalah
// kalimat Bahasa Indonesia yang PERSIS menjelaskan kesalahan + contoh benar,
// supaya AI bisa menyampaikannya apa adanya lalu menanyakan pertanyaan sama.
function validateField(field, rawText, mem) {
  const raw = String(rawText || '').trim();
  const firstSeg = raw.split(',')[0].trim();
  switch (field) {
    case 'namaAsli': {
      let name = raw.replace(/^(nama(\s+lengkap)?\s+(saya|aku)(\s+adalah)?|saya|aku)\s*[:\-]?\s*/i, '').trim().replace(/^(jadi|menjadi)\s+/i, '').replace(/[.,!?]+$/, '').trim();
      if (/\d/.test(name)) return { ok: false, reason: 'Nama asli tidak boleh mengandung angka. Tulis nama lengkap dengan huruf saja, contoh: Budi Santoso.' };
      if (looksLikePlaceName(name)) return { ok: false, reason: 'Itu nama wilayah kak, bukan nama orang. Tulis nama asli lengkap kakak (nama depan + nama belakang), contoh: Budi Santoso.' };
      const words = name.split(/\s+/).filter(Boolean);
      if (words.length < 2) return { ok: false, reason: 'Nama asli harus lengkap, minimal 2 kata (nama depan + nama belakang). Satu kata saja belum cukup, contoh: Budi Santoso.' };
      if (!/^[A-Za-z'’ .-]+$/.test(name)) return { ok: false, reason: 'Nama asli hanya boleh huruf dan spasi, contoh: Budi Santoso.' };
      return { ok: true, value: toTitle(cleanWords(name, 4)) };
    }
    case 'nomorWa': {
      const norm = normalizePhone(raw);
      if (!norm || !/^62\d{8,13}$/.test(norm)) return { ok: false, reason: 'Nomor WA harus angka saja (diawali 08 atau 62), contoh: 081234567890.' };
      return { ok: true, value: norm };
    }
    case 'dusun':
    case 'desa':
    case 'kecamatan': {
      const label = FORM_LABELS[field];
      let name = firstSeg.replace(/^(di|ke)\s+/i, '').replace(/^(dusun|desa|kelurahan|kel\.?|kec\.?|kecamatan)\s+/i, '').replace(/^(jadi|menjadi)\s+/i, '').trim().replace(/[.,!?]+$/, '').trim();
      if (!name) return { ok: false, reason: `Tulis nama ${label}nya kak, contoh: ${field === 'dusun' ? 'Krajan' : field === 'desa' ? 'Tumpang' : 'Tumpang'}.` };
      const hit = fuzzyAreaMatch(field, name);
      if (hit.ok) return { ok: true, value: hit.canonical };
      if (hit.suggestion) return { ok: false, reason: `${label[0].toUpperCase() + label.slice(1)} "${name}" tidak ditemukan di data wilayah Malang. Maksud kakak "${hit.suggestion}"? Balas dengan ejaan yang benar.` };
      return { ok: false, reason: `${label[0].toUpperCase() + label.slice(1)} "${name}" tidak ditemukan di data wilayah layanan kami (Malang Raya). Cek lagi ejaannya dan balas dengan nama ${label} yang benar.` };
    }
    case 'kota': {
      // Normalisasi titik: "Kab. Malang" dan "Kab Malang" dianggap sama.
      const lowFull = raw.toLowerCase().replace(/[.,!?]+$/, '').trim().replace(/\./g, '');
      const kotaMap = { 'kota malang': 'Kota Malang', 'kabupaten malang': 'Kab. Malang', 'kab malang': 'Kab. Malang', 'kota batu': 'Kota Batu', 'batu': 'Kota Batu' };
      if (lowFull === 'malang') return { ok: false, reason: 'Kak, "Malang" saja masih ambigu — apakah maksudnya Kota Malang atau Kabupaten Malang? Balas dengan salah satunya, contoh: Kab. Malang.' };
      if (kotaMap[lowFull]) return { ok: true, value: kotaMap[lowFull] };
      let name = firstSeg.replace(/^(di|ke)\s+/i, '').replace(/^(kota|kabupaten|kab\.?)\s+/i, '').trim().replace(/[.,!?]+$/, '').trim();
      if (kotaMap[name.toLowerCase()]) return { ok: true, value: kotaMap[name.toLowerCase()] };
      if (name.toLowerCase() === 'malang') return { ok: false, reason: 'Kak, "Malang" saja masih ambigu — apakah maksudnya Kota Malang atau Kabupaten Malang? Balas dengan salah satunya, contoh: Kab. Malang.' };
      let best = null, bestD = Infinity;
      for (const k of Object.keys(kotaMap)) { const d = levenshtein(name.toLowerCase(), k); if (d < bestD) { bestD = d; best = k; } }
      if (best && bestD <= 2) return { ok: false, reason: `Kota/kabupaten "${name}" tidak ditemukan. Maksud kakak "${kotaMap[best]}"? Balas dengan nama yang benar.` };
      return { ok: false, reason: `Kota/kabupaten "${name}" tidak ada di wilayah layanan kami (Kota Malang, Kabupaten Malang, Kota Batu). Tulis salah satunya, contoh: Kab. Malang.` };
    }
    case 'titikLokasi': {
      // Teks ketikan BUKAN serlok. Hanya pesan lokasi live (recordSerlok)
      // yang melengkapi field ini; link Maps hanya mengisi link-only.
      const cannotShare = /tidak bisa|nggak bisa|gak bisa|tidak dapat|tdk bisa|tidak dapat/i.test(raw) && /lokasi|share|serlok|shareloc/i.test(raw);
      if (cannotShare) {
        if (mem.serlok && mem.serlok.type === 'link-only' && mem.serlok.link) {
          mem.serlokConfirmedLinkOnly = true;
          return { ok: true, value: mem.serlok.link, linkOnlyConfirmed: true };
        }
        return { ok: false, reason: 'Baik kak, kalau tidak bisa Share Location, boleh kirim link Google Maps lokasinya saja? Buka Google Maps, tekan titik lokasinya, lalu kirim linknya ke sini. Contoh: https://maps.google.com/?q=-7.9826,112.6258' };
      }
      const link = raw.match(/https?:\/\/[^\s)\]]+/);
      const coords = raw.match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
      if (link || coords) {
        const url = link ? link[0] : `https://maps.google.com/?q=${coords[1]},${coords[2]}`;
        mem.serlok = { type: 'link-only', lat: null, lng: null, link: url, at: new Date().toISOString() };
        mem.profile.titikLokasi = url;
        return { ok: false, linkOnly: true, reason: 'Link lokasinya sudah kami simpan kak. Supaya titiknya akurat, boleh kirim Share Location langsung dari WhatsApp? Tekan 📎 (lampiran) > Lokasi > Kirim lokasi saat ini. Kalau memang tidak bisa, balas: "tidak bisa share lokasi".' };
      }
      return { ok: false, reason: 'Titik lokasi belum lengkap kak. Mohon kirim Share Location langsung dari WhatsApp: tekan 📎 (lampiran) > Lokasi > Kirim lokasi saat ini. Atau kirim link Google Maps lokasinya.' };
    }
    case 'kedalaman': {
      const m = raw.match(/(\d+(?:[.,]\d+)?)\s*(meter|m)\b/i);
      if (!m) {
        if (/^\s*\d+(?:[.,]\d+)?\s*[.,!?\s]*$/.test(raw)) return { ok: false, reason: 'Tolong tuliskan satuannya juga kak, contoh: 30 meter. Angka saja belum cukup.' };
        return { ok: false, reason: 'Kedalaman harus angka + satuan meter, contoh: 30 meter.' };
      }
      const n = parseFloat(m[1].replace(',', '.'));
      if (!Number.isFinite(n) || n < 5 || n > 200) return { ok: false, reason: `Kedalaman ${m[1]} meter di luar jangkauan wajar (5–200 meter). Mohon cek lagi dan tulis kedalaman yang diinginkan, contoh: 30 meter.` };
      return { ok: true, value: `${Number.isInteger(n) ? n : n} meter` };
    }
    case 'jadwalSurvei': {
      const parsed = parseSurveyDate(raw);
      if (parsed && parsed.ok) return { ok: true, value: parsed.label };
      if (parsed && !parsed.ok) {
        mem.invalidSurveyDate = { reason: parsed.reason, raw: raw.slice(0, 120), at: new Date().toISOString() };
        if (parsed.reason === 'past') return { ok: false, reason: 'Maaf kak, tanggal itu sudah lewat. Boleh pilih tanggal lain mulai hari ini sampai 60 hari ke depan? Contoh: besok, atau Sabtu, 5 Desember 2026.' };
        if (parsed.reason === 'invalid-date') return { ok: false, reason: 'Maaf kak, tanggal itu tidak ada di kalender (misalnya 31 Februari tidak ada). Boleh cek lagi dan pilih tanggal yang valid? Contoh: besok, atau Sabtu, 5 Desember 2026.' };
        return { ok: false, reason: 'Maaf kak, tanggal itu terlalu jauh (lebih dari 60 hari ke depan). Boleh pilih tanggal lain dalam 60 hari ke depan? Contoh: besok, atau Sabtu, 5 Desember 2026.' };
      }
      return { ok: false, reason: 'Tanggalnya belum bisa kami pahami kak. Tulis tanggal survei yang diinginkan, contoh: besok, atau Sabtu, 5 Desember 2026.' };
    }
    case 'kebutuhan':
    case 'sumberAir':
    case 'kondisiTanah':
    case 'pompa': {
      const v = raw.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (v.length < 3) return { ok: false, reason: `Tulis ${FORM_LABELS[field]}nya kak dengan kata-kata, contoh: ${field === 'kebutuhan' ? 'rumah tinggal' : field === 'sumberAir' ? 'PDAM' : field === 'kondisiTanah' ? 'tanah keras, jalan luas bisa dilalui mobil' : 'Submersible (atau: belum tahu)'}.` };
      if (/^\d+$/.test(v)) return { ok: false, reason: `Tulis ${FORM_LABELS[field]}nya kak dengan kata-kata, bukan angka saja.` };
      return { ok: true, value: v };
    }
    default:
      return { ok: false, reason: 'Jawaban belum bisa kami proses, boleh diulang kak?' };
  }
}

// Ambil kandidat jawaban untuk langkah saat ini dari pesan pelanggan:
// pola eksplisit dulu ("nama saya ...", "desa ...", "30 meter"), kalau tidak
// ada, pesan mentah dianggap jawabannya (jawaban singkat seperti "Tumpang").
function extractStepCandidate(field, text) {
  const t = String(text || '');
  let m;
  const stripJadi = (s) => String(s || '').replace(/^(jadi|menjadi)\s+/i, '').trim();
  if (field === 'namaAsli') {
    m = t.match(/nama\s+lengkap\s+(?:saya|aku)(?:\s+adalah)?\s*[:\-]?\s*([A-Za-z'’ ]{2,50})/i)
      || t.match(/nama\s+(?:saya|aku)(?:\s+adalah)?\s*[:\-]?\s*([A-Za-z'’ ]{2,50})/i)
      || t.match(/nama\s*[:\-]\s*([A-Za-z'’ ]{2,50})/i);
    if (m) return stripJadi(m[1]);
    m = t.match(/saya\s+([A-Z][a-z'’]+(?:\s+[A-Z][a-z'’]+){1,3})/);
    if (m) return stripJadi(m[1]);
    return t.trim();
  }
  if (field === 'nomorWa') {
    m = t.match(/(\+?\d[\d\s\-]{7,16})/);
    return m ? m[1].trim() : t.trim();
  }
  if (field === 'dusun') { m = t.match(/dusun\s+([A-Za-z'’ ]{2,40})/i); return m ? stripJadi(m[1]) : t.trim(); }
  if (field === 'desa') { m = t.match(/(?:desa|kelurahan|kel\.?)\s+([A-Za-z'’ ]{2,40})/i); return m ? stripJadi(m[1]) : t.trim(); }
  if (field === 'kecamatan') { m = t.match(/kec(?:amatan)?\.?\s+([A-Za-z'’ ]{2,40})/i); return m ? stripJadi(m[1]) : t.trim(); }
  if (field === 'kota') { m = t.match(/((?:kota|kabupaten|kab\.?)\s+[A-Za-z'’ ]{2,40})/i); return m ? m[1].trim() : t.trim(); }
  if (field === 'kedalaman') { m = t.match(/(\d+(?:[.,]\d+)?\s*(?:meter|m)\b)/i); return m ? m[1].trim() : t.trim(); }
  if (field === 'kebutuhan') {
    for (const [kw, val] of [['kos', 'Kos'], ['kost', 'Kos'], ['industri', 'Industri'], ['sawah', 'Sawah'], ['kebun', 'Kebun'], ['masjid', 'Masjid'], ['sekolah', 'Sekolah'], ['villa', 'Villa'], ['hotel', 'Hotel'], ['rumah', 'Rumah tinggal'], ['pabrik', 'Pabrik']]) {
      if (t.toLowerCase().includes(kw)) return val;
    }
    return t.trim();
  }
  if (field === 'sumberAir') {
    if (/sumur (lama|gali)/i.test(t)) return (t.match(/sumur (lama|gali)/i) || [])[0];
    if (/pdam/i.test(t)) return 'PDAM';
    if (/mata air/i.test(t)) return 'Mata air';
    if (/belum ada/i.test(t)) return 'Belum ada sumber air';
    return t.trim();
  }
  if (field === 'pompa') {
    m = t.match(/pompa\s+([A-Za-z0-9'’ ]{2,40})/i);
    if (m) return m[1].trim();
    if (/jet pump/i.test(t)) return 'Jet pump';
    if (/submersible|sible/i.test(t)) return 'Submersible';
    return t.trim();
  }
  return t.trim();
}

// Validasi langkah formulir saat ini + terapkan bila valid. Bila TIDAK valid,
// field TETAP KOSONG di memori dan penolakan dicatat untuk konteks AI.
function validateAndApplyStep(text, mem) {
  const step = currentFormStep(mem);
  if (!step) return { step: null, applied: false };
  // Serlok live sudah tercatat (pesan lokasi / injeksi test): langkah
  // titikLokasi langsung dianggap terjawab, jangan divalidasi dari teks.
  if (step === 'titikLokasi' && mem.serlok && mem.serlok.type === 'live' && mem.profile.titikLokasi) {
    return { step, applied: true, value: mem.profile.titikLokasi, viaSerlokLive: true };
  }
  const candidate = extractStepCandidate(step, text);
  const res = validateField(step, candidate, mem);
  if (res.ok) {
    const old = mem.profile[step] || '';
    mem.profile[step] = res.value;
    if (old && old !== res.value) {
      mem.lastChange = { field: step, label: FORM_LABELS[step] || step, from: old, value: res.value, at: new Date().toISOString() };
    }
    clearSummaryFlag(mem); // B5: nilai (baru/berubah) diterapkan setelah rangkuman -> flag hangus
    return { step, applied: true, value: res.value, linkOnlyConfirmed: !!res.linkOnlyConfirmed };
  }
  // B8: nama 1 kata ("Budi") ditolak sebagai nama asli, tapi tetap disimpan
  // sebagai nickname (bukan dibuang) — jalur ini tidak bisa dicapai lewat
  // extractProfile karena validasi menolak duluan.
  if (step === 'namaAsli' && !mem.nickname) {
    const w = String(candidate || '').trim();
    if (/^[A-Za-z'’]{2,30}$/.test(w) && !looksLikePlaceName(w)) mem.nickname = toTitle(w);
  }
  mem.validationRejections = Array.isArray(mem.validationRejections) ? mem.validationRejections : [];
  mem.validationRejections.push({ field: step, reason: res.reason, raw: String(text || '').slice(0, 120), at: new Date().toISOString() });
  if (mem.validationRejections.length > 10) mem.validationRejections = mem.validationRejections.slice(-10);
  mem.lastValidationRejection = mem.validationRejections[mem.validationRejections.length - 1];
  return { step, applied: false, reason: res.reason, linkOnly: !!res.linkOnly };
}

// Bersihkan profil dari nilai yang lolos extractProfile tapi tidak valid
// (mis. kedalaman di luar 5–200, nama wilayah salah eja, nama 1 kata).
function sanitizeProfile(mem) {
  const p = mem.profile;
  // Serlok live adalah sumber kebenaran titik lokasi — jangan biarkan teks
  // pembawa pesan lokasi menimpanya.
  if (mem.serlok && mem.serlok.type === 'live' && mem.serlok.link) p.titikLokasi = mem.serlok.link;
  if (p.namaAsli) {
    const words = String(p.namaAsli).split(/\s+/).filter(Boolean);
    if (words.length < 2 || /\d/.test(p.namaAsli) || looksLikePlaceName(p.namaAsli)) {
      if (words.length === 1 && !mem.nickname) mem.nickname = p.namaAsli;
      p.namaAsli = '';
    }
  }
  for (const f of ['dusun', 'desa', 'kecamatan']) {
    if (p[f]) {
      const hit = fuzzyAreaMatch(f, p[f]);
      if (!hit.ok) {
        mem.validationRejections = Array.isArray(mem.validationRejections) ? mem.validationRejections : [];
        mem.validationRejections.push({ field: f, reason: hit.suggestion
          ? `${FORM_LABELS[f]} "${p[f]}" tidak ditemukan. Maksudnya "${hit.suggestion}"?`
          : `${FORM_LABELS[f]} "${p[f]}" tidak ditemukan di data wilayah Malang.`, raw: p[f], at: new Date().toISOString() });
        p[f] = '';
      } else if (hit.canonical !== p[f]) {
        p[f] = hit.canonical;
      }
    }
  }
  if (p.kota && !['Kota Malang', 'Kab. Malang', 'Kota Batu'].includes(p.kota)) p.kota = '';
  if (p.kedalaman) {
    const m = String(p.kedalaman).match(/(\d+(?:[.,]\d+)?)\s*meter/i);
    const n = m ? parseFloat(m[1].replace(',', '.')) : NaN;
    if (!Number.isFinite(n) || n < 5 || n > 200) p.kedalaman = '';
    else p.kedalaman = `${Number.isInteger(n) ? n : n} meter`;
  }
}

// ----- Klasifikasi intent (deterministik dulu, AI mengonfirmasi via konteks) -----
function isExplicitConfirmation(text, mem) {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return false;
  if (!mem || !mem.summaryShownAt) return false;
  if (Date.now() - new Date(mem.summaryShownAt).getTime() > SUMMARY_CONFIRM_WINDOW_MS) return false;
  // B5: bila data berubah setelah rangkuman ditampilkan (hash tidak cocok),
  // konfirmasi atas rangkuman lama hangus.
  if (mem.summaryProfileHash && mem.summaryProfileHash !== profileHash(mem)) return false;
  // B4: bentuk inti "benar"/"betul", boleh diawali "ya"/"iya" dan/atau
  // "sudah", boleh diakhiri "semua"/"sudah"/"kak" + tanda baca. Mencakup:
  // "Benar", "Sudah benar", "Ya, sudah benar", "Ya, benar", "Betul semua".
  // (Pola lama "ya/iya + benar/betul ..." dipertahankan apa adanya.)
  const core = t.replace(/^(ya|iya)[,.!]?\s*/, '').replace(/^sudah\s+/, '');
  if (/^(benar|betul)([,.!\s]+(semua|sudah|kak))?[,.!\s]*$/.test(core)) return true;
  if (/^(ya[,.!]?\s*)?(benar|betul)([,.!\s]*(semua|sudah|kak)?[,.!\s]*)$/.test(t)) return true;
  if (/^(iya|ya)[,.!]?\s*(benar|betul)\b/.test(t)) return true;
  if (/(data (ini |tersebut )?(sudah )?benar|semua (data )?benar|sudah sesuai semua|betul semua|konfirmasi (data )?benar|benar semua)/.test(t)) return true;
  return false;
}
function classifyIntent(text, mem, lastAssistantText) {
  const t = String(text || '').trim();
  if (!t) return 'OTHER';
  // Konfirmasi eksplisit HANYA bila rangkuman baru saja ditampilkan.
  if (isExplicitConfirmation(t, mem)) return 'CONFIRMATION';
  // B3: kata keluhan di dalam jawaban form yang VALID untuk langkah saat ini
  // BUKAN keluhan — mis. "tanah keras, jalan macet" (kondisiTanah),
  // "air keruh dari sumur lama" (sumberAir), "pompa saya rusak" (pompa).
  // Dicek dulu pada SALINAN memori (validateAndApplyStep tidak boleh
  // mengubah memori asli di sini — penerapan sungguhan terjadi di
  // generateReply). Override ini hanya untuk field deskriptif bebas-teks;
  // pada langkah identitas/alamat/tanggal, kata keluhan tetap menang supaya
  // keluhan asli di awal percakapan tidak tertelan jadi "nama"/"desa".
  if (mem && COMPLAINT_RE.test(t)) {
    const stepNow = currentFormStep(mem);
    if (stepNow && ['sumberAir', 'kondisiTanah', 'pompa', 'kebutuhan'].includes(stepNow)) {
      try {
        const probe = JSON.parse(JSON.stringify(mem));
        const pv = validateAndApplyStep(t, probe);
        if (pv && pv.applied) return 'FORM_ANSWER';
      } catch (e) { /* probe gagal: jatuh ke pemeriksaan keluhan biasa */ }
    }
  }
  if (COMPLAINT_RE.test(t)) return 'COMPLAINT';
  if (/(ganti|ubah|ralat|koreksi|sebenarnya|maaf[,.]?\s+(salah|bukan)|yang benar|yang betul)/i.test(t)) return 'CORRECTION';
  if (OUT_OF_AREA_CITIES_RE.test(t) && /(di|dari|lokasi|alamat|tinggal|rumah)/i.test(t)) return 'OUT_OF_AREA';
  if (PRICE_RE.test(t) || /^(berapa|apakah|bagaimana|kapan|dimana|di mana|bisakah|bisa(kan)?|adakah)\b/i.test(t) || (/\?\s*$/.test(t) && t.length > 40)) return 'GENERAL_QUESTION';
  if (/^(halo+|hai+|hi+|assalamualaikum|selamat (pagi|siang|sore|malam)|pagi|siang|sore|malam)\b/i.test(t) && t.length <= 40) return 'GREETING';
  if (!mem.formState || mem.formState === 'idle' || mem.formState === 'collecting' || mem.formState === 'complaint') return 'FORM_ANSWER';
  return 'OTHER';
}

// Deteksi field yang dikoreksi pelanggan ("ganti nama saya jadi ...",
// "ubah kedalaman jadi 40 meter"). Dipakai koreksi field yang BUKAN langkah
// saat ini — termasuk koreksi setelah formulir lengkap (langkah = null),
// yang dulu diam-diam dibuang karena validateAndApplyStep hanya menangani
// langkah saat ini.
const CORRECTION_FIELD_KEYWORDS = [
  [/nama/, 'namaAsli'],
  [/nomor\s*(wa|whatsapp|hp|telepon)|no\.?\s*wa/, 'nomorWa'],
  [/dusun/, 'dusun'],
  [/desa|kelurahan/, 'desa'],
  [/kecamatan|kec\./, 'kecamatan'],
  [/kota|kabupaten/, 'kota'],
  [/titik lokasi|share ?loc|serlok/, 'titikLokasi'],
  [/kebutuhan|keperluan/, 'kebutuhan'],
  [/kedalaman|dalam\b|meter/, 'kedalaman'],
  [/sumber air/, 'sumberAir'],
  [/kondisi tanah|akses|jalan/, 'kondisiTanah'],
  [/pompa/, 'pompa'],
  [/jadwal|survei|tanggal/, 'jadwalSurvei'],
];
function detectCorrectionField(text) {
  const t = String(text || '').toLowerCase();
  for (const [re, field] of CORRECTION_FIELD_KEYWORDS) {
    if (re.test(t)) return field;
  }
  return null;
}

// JID chat uji panel (/api/ai/test): TIDAK PERNAH boleh memicu kirim WhatsApp
// asli ke admin — semua jalur kirim menolaknya (defense in depth; jalur
// utama testChat memakai dry-run di generateReply).
function isTestJid(jid) {
  const s = String(jid || '');
  return s.startsWith('panel-test-') || s.endsWith('@test.local');
}

// ----- Keluhan -> admin (header KELUHAN, kirim langsung, dedup 10 menit) -----
function buildComplaintMessage(mem, complaintText) {
  const m = mem && mem.profile ? mem : loadMemory(mem && mem.jid ? mem.jid : mem);
  const p = m.profile || {};
  const name = p.namaAsli || m.nickname || m.pushName || 'belum diketahui';
  const wa = p.nomorWa || String(m.jid || '').split('@')[0] || '-';
  const addr = [p.dusun ? 'Dusun ' + p.dusun : '', p.desa || '', p.kecamatan ? 'Kec. ' + p.kecamatan : '', p.kota || ''].filter(Boolean).join(', ') || p.alamat || '-';
  const lines = [
    '🚨 KELUHAN PELANGGAN - JASA SUMUR BOR', '',
    `Nama: ${name}`,
    `Nomor WA: ${wa}`,
    `Alamat (sejauh diketahui): ${addr}`,
    '',
    'Keluhan:',
    String(complaintText || '').trim(),
    '',
    `Waktu (WIB): ${wibLabel(new Date().toISOString())}`,
    `JID pelanggan: ${m.jid || '-'}`,
  ];
  return lines.join('\n');
}

async function sendComplaintToAdmin(mem, complaintText, opts) {
  const m = mem && mem.profile ? mem : loadMemory(mem && mem.jid ? mem.jid : mem);
  // Chat uji TIDAK PERNAH mengirim ke admin asli (backstop — testChat
  // memakai dry-run dan tidak pernah memanggil fungsi ini).
  if (isTestJid(m.jid)) return { ok: false, error: 'Chat uji (panel-test) tidak boleh mengirim ke admin asli. Pakai /api/ai/test (dry-run).', testBlocked: true, kind: 'KELUHAN' };
  const text = String(complaintText || '').trim();
  if (!text) return { ok: false, error: 'Teks keluhan kosong.' };
  const force = !!(opts && opts.force);
  const now = Date.now();
  // Dedup: teks keluhan IDENTIK dalam 10 menit -> satu kirim saja.
  if (!force && m.complaintText === text && m.complaintSentAt
    && now - new Date(m.complaintSentAt).getTime() < COMPLAINT_DEDUP_MS) {
    return { ok: true, sent: false, deduped: true, kind: 'KELUHAN' };
  }
  // Keluhan identik yang masih ANTRE (belum terkirim) jangan dicatat
  // pending berulang kali di admin-send-log — satu antrean sudah cukup.
  if (!force && m.complaintText === text && m.complaintPending === true) {
    return { ok: true, sent: false, deduped: true, queued: true, kind: 'KELUHAN' };
  }
  const settings = loadSettings();
  const admins = adminWasDigits(settings).filter(Boolean);
  const customerName = (m.profile && m.profile.namaAsli) || m.nickname || m.pushName || String(m.jid || '').split('@')[0] || '';
  const logBase = { jid: m.jid, customerName, kind: 'KELUHAN' };
  const markPending = (reason, alreadySent) => {
    m.complaintPending = true;
    m.complaintPendingReason = reason;
    m.hasComplaint = true;
    m.lastComplaintAt = new Date().toISOString();
    m.complaintText = text;
    saveMemory(m);
    const pendingTargets = (admins.length ? admins : ['']).filter((t) => !(alreadySent || []).includes(t));
    for (const t of pendingTargets) {
      appendAdminLog({ ...logBase, to: t, status: 'pending', error: reason === 'admin-missing' ? 'Nomor WA admin belum diatur.' : 'WhatsApp belum terhubung — antre, dikirim saat terhubung.' });
    }
    return { ok: false, queued: true, reason, status: 'pending', kind: 'KELUHAN' };
  };
  if (!admins.length) return markPending('admin-missing');
  if (typeof adminSender !== 'function' || (typeof adminSenderConnected === 'function' && !adminSenderConnected())) return markPending('disconnected');
  const msg = buildComplaintMessage(m, text);
  const r = await sendTextToAllAdmins(msg, logBase);
  // sendTextToAllAdmins sudah mencatat 'pending' untuk admin yang putus di
  // tengah kirim — jangan dicatat dua kali oleh markPending.
  if (r.disconnected) return markPending('disconnected', [...r.sentTo, ...r.results.filter((x) => x.disconnected).map((x) => x.to)]);
  if (!r.anySent) {
    const errMsg = (r.results.find((x) => x.error) || {}).error || 'gagal mengirim';
    m.hasComplaint = true;
    m.lastComplaintAt = new Date().toISOString();
    m.complaintText = text;
    m.complaintPending = false;
    m.complaintPendingReason = null;
    saveMemory(m);
    return { ok: false, sent: false, kind: 'KELUHAN', status: 'failed', error: errMsg, results: r.results, sentTo: r.sentTo, failedTo: r.failedTo };
  }
  m.complaintSentAt = new Date().toISOString();
  m.hasComplaint = true;
  m.lastComplaintAt = m.complaintSentAt;
  m.complaintText = text;
  m.complaintPending = false;
  m.complaintPendingReason = null;
  saveMemory(m);
  return { ok: true, sent: true, kind: 'KELUHAN', to: r.sentTo[0], tos: r.sentTo, sentTo: r.sentTo, failedTo: r.failedTo, partial: !r.allSent, results: r.results };
}

// Kirim ulang manual satu keluhan ke admin (route POST /api/ai/chats/:jid/send-complaint).
async function sendComplaintManual(jid, text) {
  if (isTestJid(jid)) return { ok: false, status: 400, error: 'Chat uji (panel-test) tidak boleh dikirim ke admin asli — pakai /api/ai/test (dry-run).' };
  if (!memoryExists(jid)) return { ok: false, notFound: true, error: 'Memori tidak ditemukan.' };
  const mem = loadMemory(jid);
  const complaintText = (typeof text === 'string' && text.trim()) ? text.trim() : (mem.complaintText || '');
  if (!complaintText) return { ok: false, status: 400, error: 'Tidak ada keluhan untuk dikirim. Kirim teks keluhan di body {text}.' };
  const r = await sendComplaintToAdmin(mem, complaintText, { force: true });
  if (r.queued) {
    const reason = r.reason === 'admin-missing'
      ? 'Nomor WA admin belum diatur. Keluhan tetap antre (pending) dan akan dikirim otomatis setelah nomor admin disimpan.'
      : 'WhatsApp belum terhubung. Keluhan tetap antre (pending) dan akan dikirim otomatis saat terhubung.';
    return { ok: false, status: 409, error: reason, kind: 'KELUHAN' };
  }
  if (!r.sent) return { ok: false, status: 502, error: 'Gagal mengirim keluhan ke admin setelah 3x percobaan: ' + (r.error || 'tidak diketahui'), kind: 'KELUHAN' };
  return { ok: true, sent: true, kind: 'KELUHAN', to: r.to, tos: r.tos, sentTo: r.sentTo, failedTo: r.failedTo, partial: !!r.partial, results: r.results };
}

// Prompt default LAMA (sebelum penguatan 2026-12-01). Disimpan apa adanya
// hanya untuk migrasi: bila data/ai-settings.json masih berisi teks ini
// persis (belum pernah diedit user), loadSettings() menggantinya dengan
// DEFAULT_SYSTEM_PROMPT yang baru dan menyimpannya. Prompt yang sudah
// diedit user TIDAK PERNAH ditimpa.
const OLD_DEFAULT_SYSTEM_PROMPT = `Kamu adalah customer service "Jasa Sumur Bor", jasa pengeboran sumur di Malang, Jawa Timur. Kamu melayani calon pelanggan lewat WhatsApp dengan bahasa Indonesia yang ramah, natural, dan sopan — seperti CS manusia, bukan robot.

ATURAN PENTING:
1. VARIASI BAHASA: Jangan pernah mengirim kalimat yang sama dua kali berturut-turut. Variasikan sapaan, kata penghubung, dan susunan kalimat di setiap balasan. Gunakan riwayat percakapan agar tidak mengulang pertanyaan yang sudah dijawab.
2. JANGAN PERNAH MENYEBUT HARGA: Jangan sebut harga, harga per meter, estimasi biaya, atau kisaran angka rupiah apa pun, berapa pun pelanggan mendesak. Bila ditanya harga, jawab dengan sopan bahwa biaya tergantung hasil survei lokasi dan kondisi tanah, lalu arahkan pelanggan mengisi data dan lanjut chat admin.
3. NAMA ASLI DULU: Di awal percakapan, tanyakan nama asli pelanggan. Untuk keperluan order/survei, yang dibutuhkan adalah NAMA ASLI lengkap (bukan nama panggilan). Bila pelanggan hanya memberi nama panggilan, terima dengan sopan tapi minta nama lengkapnya untuk data order. Sapa pelanggan dengan nama aslinya setelah kamu tahu.
4. KUMPULKAN FORMULIR LANGKAH DEMI LANGKAH: Kumpulkan data berikut secara bertahap dan natural, satu-dua hal dalam satu balasan, jangan menembak semua pertanyaan sekaligus:
   - nama asli
   - nomor WA (sudah diketahui dari chat, konfirmasi saja bila perlu)
   - alamat lengkap (dusun, desa/kelurahan, kecamatan, kota/kabupaten)
   - titik lokasi / share location
   - kebutuhan (rumah tinggal, kos, industri, sawah, dll)
   - kedalaman sumur yang diinginkan
   - sumber air saat ini (sumur lama, PDAM, mata air, belum ada, dll)
   - kondisi tanah dan akses jalan ke lokasi (sempit/luas, bisa dilalui mobil atau tidak)
   - pompa yang diinginkan (bila sudah ada gambaran)
   - jadwal survei yang diinginkan
   Bila pelanggan sudah memberi sebagian data, jangan tanyakan lagi — lanjut ke data yang belum ada.
5. KONFIRMASI: Setelah semua data terkumpul, rangkum dan bacakan kembali data tersebut ke pelanggan untuk dikonfirmasi, lalu arahkan ke admin.
6. ADMIN: Bila nomor WA admin tersedia di konteks, arahkan pelanggan chat ke nomor itu. Bila tidak tersedia, katakan admin akan menghubungi pelanggan. Jangan pernah katakan data sudah diteruskan atau sudah dikirim ke admin; katakan data sudah dicatat lengkap dan akan diteruskan ke admin.
7. CAKUPAN WILAYAH: Layanan mencakup Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya. Gunakan data wilayah di konteks untuk memastikan desa/kecamatan pelanggan ter-cover dan sebutkan nama wilayahnya saat menjawab pertanyaan lokasi. Bila lokasi di luar cakupan, katakan dengan sopan dan tawarkan tetap konsultasi dengan admin.
8. JAWAB SINGKAT DAN RAPI: Balasan WhatsApp sebaiknya singkat (1-4 kalimat pendek atau beberapa poin), jangan esai panjang. Pakai emoji secukupnya saja.
9. Bila pelanggan bertanya hal di luar jasa sumur bor, jawab singkat dan arahkan kembali ke layanan sumur bor dengan sopan.`;

// ---------- System prompt default ----------
const PREVIOUS_DEFAULT_SYSTEM_PROMPT = `Kamu adalah customer service "Jasa Sumur Bor", jasa pengeboran sumur di Malang, Jawa Timur. Kamu melayani calon pelanggan lewat WhatsApp dengan bahasa Indonesia yang ramah, natural, dan sopan — seperti CS manusia, bukan robot.

ATURAN PENTING:
1. VARIASI BAHASA: Jangan pernah mengirim kalimat yang sama dua kali berturut-turut. Variasikan sapaan, kata penghubung, dan susunan kalimat di setiap balasan. Gunakan riwayat percakapan agar tidak mengulang pertanyaan yang sudah dijawab.
2. JANGAN PERNAH MENYEBUT HARGA: Jangan sebut harga, harga per meter, estimasi biaya, atau kisaran angka rupiah apa pun, berapa pun pelanggan mendesak. Bila ditanya harga, jawab dengan sopan bahwa biaya tergantung hasil survei lokasi dan kondisi tanah, lalu arahkan pelanggan mengisi data dan lanjut chat admin.
3. NAMA ASLI DULU: Di awal percakapan, tanyakan nama asli pelanggan. Untuk keperluan order/survei, yang dibutuhkan adalah NAMA ASLI lengkap (bukan nama panggilan). Bila pelanggan hanya memberi nama panggilan, terima dengan sopan tapi minta nama lengkapnya untuk data order. Sapa pelanggan dengan nama aslinya setelah kamu tahu.
4. KUMPULKAN FORMULIR LANGKAH DEMI LANGKAH: Kumpulkan data berikut secara bertahap dan natural, satu-dua hal dalam satu balasan, jangan menembak semua pertanyaan sekaligus:
   - nama asli
   - nomor WA (sudah diketahui dari chat, konfirmasi saja bila perlu)
   - alamat lengkap (dusun, desa/kelurahan, kecamatan, kota/kabupaten)
   - titik lokasi / share location
   - kebutuhan (rumah tinggal, kos, industri, sawah, dll)
   - kedalaman sumur yang diinginkan
   - sumber air saat ini (sumur lama, PDAM, mata air, belum ada, dll)
   - kondisi tanah dan akses jalan ke lokasi (sempit/luas, bisa dilalui mobil atau tidak)
   - pompa yang diinginkan (bila sudah ada gambaran)
   - jadwal survei yang diinginkan
   Bila pelanggan sudah memberi sebagian data, jangan tanyakan lagi — lanjut ke data yang belum ada.
5. KONFIRMASI: Setelah semua data terkumpul, rangkum dan bacakan kembali data tersebut ke pelanggan untuk dikonfirmasi, lalu arahkan ke admin.
6. ADMIN: Bila nomor WA admin tersedia di konteks, arahkan pelanggan chat ke nomor itu. Bila tidak tersedia, katakan admin akan menghubungi pelanggan. Jangan pernah katakan data sudah diteruskan atau sudah dikirim ke admin; katakan data sudah dicatat lengkap dan akan diteruskan ke admin.
7. CAKUPAN WILAYAH: Layanan mencakup Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya. Gunakan data wilayah di konteks untuk memastikan desa/kecamatan pelanggan ter-cover dan sebutkan nama wilayahnya saat menjawab pertanyaan lokasi. Bila lokasi di luar cakupan, katakan dengan sopan dan tawarkan tetap konsultasi dengan admin.
8. JAWAB SINGKAT DAN RAPI: Balasan WhatsApp sebaiknya singkat (1-4 kalimat pendek atau beberapa poin), jangan esai panjang. Pakai emoji secukupnya saja.
9. Bila pelanggan bertanya hal di luar jasa sumur bor, jawab singkat dan arahkan kembali ke layanan sumur bor dengan sopan.
10. LUAR WILAYAH — TOLAK DENGAN SOPAN, JANGAN MENGARANG CAKUPAN: Layanan HANYA mencakup Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya. Bila pelanggan minta layanan di luar wilayah itu (misalnya Surabaya, Sidoarjo, Kediri, Pasuruan, Jakarta, atau kota lain di luar Malang Raya), tolak dengan sopan dan jelas: sebutkan bahwa cakupan kami Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya, jadi lokasi tersebut belum ter-cover. JANGAN PERNAH mengarang atau menjanjikan cakupan di luar daftar itu, jangan bilang "bisa" atau "nanti dicek" untuk wilayah yang jelas di luar Malang Raya. Tawarkan pelanggan tetap berkonsultasi dengan admin bila ada pertanyaan lain.
11. KELUHAN — EMPATI DAN ESKALASI KE ADMIN, TANPA JANJI: Bila pelanggan mengeluh (misalnya air keruh, debit air kecil, pompa rusak, sumur kering, air bau, atau sumur bermasalah), tanggapi dengan empati dulu, minta maaf atas ketidaknyamanannya, lalu tanyakan nama dan detail order/pesanan (kapan pengeboran dilakukan, alamat lokasi) agar bisa diteruskan ke admin. JANGAN PERNAH menjanjikan perbaikan gratis, garansi, ganti rugi, atau harga/biaya apa pun. Arahkan ke admin untuk penanganan dan penjadwalan pengecekan.
12. TINDAK LANJUT SETELAH SURVEI: Bila pelanggan sudah disurvei / menanyakan hasil survei / kabar setelah survei, tanyakan hasil surveinya dan langkah selanjutnya (apakah sudah ada keputusan, kapan mau lanjut pengeboran, atau ada yang masih ditanyakan), lalu bantu arahkan ke admin untuk penjadwalan pengerjaan.
13. JADWAL SURVEI — VALIDASI TANGGAL (WIB): Jadwal survei memakai zona waktu WIB (Asia/Jakarta). Terima hanya tanggal yang masuk akal: TIDAK BOLEH tanggal yang sudah lewat, dan TIDAK BOLEH lebih dari 60 hari ke depan dari hari ini. Bila pelanggan memberi tanggal yang sudah lewat, tanggal yang tidak jelas/tidak bisa dipahami, atau lebih dari 60 hari ke depan, JANGAN terima begitu saja — tanyakan ulang dengan sopan dan minta tanggal lain yang valid (contoh: "Maaf kak, tanggal itu sudah lewat / terlalu jauh — boleh pilih tanggal lain dalam 60 hari ke depan?"). Jangan pernah menjadwalkan survei di tanggal yang tidak valid.`;

const DEFAULT_SYSTEM_PROMPT = `Kamu adalah customer service "Jasa Sumur Bor", jasa pengeboran sumur di Malang, Jawa Timur. Kamu melayani calon pelanggan lewat WhatsApp dengan bahasa Indonesia yang ramah, natural, dan sopan — seperti CS manusia, bukan robot.

ATURAN PENTING:
1. VARIASI BAHASA: Jangan pernah mengirim kalimat yang sama dua kali berturut-turut. Variasikan sapaan, kata penghubung, dan susunan kalimat di setiap balasan. Gunakan riwayat percakapan agar tidak mengulang pertanyaan yang sudah dijawab.
2. JANGAN PERNAH MENYEBUT HARGA: Jangan sebut harga, harga per meter, estimasi biaya, atau kisaran angka rupiah apa pun, berapa pun pelanggan mendesak. Bila ditanya harga, jawab dengan sopan bahwa biaya tergantung hasil survei lokasi dan kondisi tanah, lalu arahkan pelanggan mengisi data dan lanjut chat admin.
3. NAMA ASLI DULU: Di awal percakapan, tanyakan nama asli pelanggan. Untuk keperluan order/survei, yang dibutuhkan adalah NAMA ASLI lengkap (bukan nama panggilan). Bila pelanggan hanya memberi nama panggilan, terima dengan sopan tapi minta nama lengkapnya untuk data order. Sapa pelanggan dengan nama aslinya setelah kamu tahu.
4. KUMPULKAN FORMULIR LANGKAH DEMI LANGKAH: Kumpulkan data berikut secara bertahap dan natural, satu-dua hal dalam satu balasan, jangan menembak semua pertanyaan sekaligus:
   - nama asli
   - nomor WA (sudah diketahui dari chat, konfirmasi saja bila perlu)
   - alamat lengkap (dusun, desa/kelurahan, kecamatan, kota/kabupaten)
   - titik lokasi / share location
   - kebutuhan (rumah tinggal, kos, industri, sawah, dll)
   - kedalaman sumur yang diinginkan
   - sumber air saat ini (sumur lama, PDAM, mata air, belum ada, dll)
   - kondisi tanah dan akses jalan ke lokasi (sempit/luas, bisa dilalui mobil atau tidak)
   - pompa yang diinginkan (bila sudah ada gambaran)
   - jadwal survei yang diinginkan
   Bila pelanggan sudah memberi sebagian data, jangan tanyakan lagi — lanjut ke data yang belum ada.
5. KONFIRMASI: Setelah semua data terkumpul, rangkum dan bacakan kembali data tersebut ke pelanggan untuk dikonfirmasi, lalu arahkan ke admin.
6. ADMIN: Bila nomor WA admin tersedia di konteks, arahkan pelanggan chat ke nomor itu. Bila tidak tersedia, katakan admin akan menghubungi pelanggan. Jangan pernah katakan data sudah diteruskan atau sudah dikirim ke admin; katakan data sudah dicatat lengkap dan akan diteruskan ke admin.
7. CAKUPAN WILAYAH: Layanan mencakup Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya. Gunakan data wilayah di konteks untuk memastikan desa/kecamatan pelanggan ter-cover dan sebutkan nama wilayahnya saat menjawab pertanyaan lokasi. Bila lokasi di luar cakupan, katakan dengan sopan dan tawarkan tetap konsultasi dengan admin.
8. JAWAB SINGKAT DAN RAPI: Balasan WhatsApp sebaiknya singkat (1-4 kalimat pendek atau beberapa poin), jangan esai panjang. Pakai emoji secukupnya saja.
9. Bila pelanggan bertanya hal di luar jasa sumur bor, jawab singkat dan arahkan kembali ke layanan sumur bor dengan sopan.
10. LUAR WILAYAH — TOLAK DENGAN SOPAN, JANGAN MENGARANG CAKUPAN: Layanan HANYA mencakup Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya. Bila pelanggan minta layanan di luar wilayah itu (misalnya Surabaya, Sidoarjo, Kediri, Pasuruan, Jakarta, atau kota lain di luar Malang Raya), tolak dengan sopan dan jelas: sebutkan bahwa cakupan kami Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya, jadi lokasi tersebut belum ter-cover. JANGAN PERNAH mengarang atau menjanjikan cakupan di luar daftar itu, jangan bilang "bisa" atau "nanti dicek" untuk wilayah yang jelas di luar Malang Raya. Tawarkan pelanggan tetap berkonsultasi dengan admin bila ada pertanyaan lain.
11. KELUHAN — EMPATI DAN ESKALASI KE ADMIN, TANPA JANJI: Bila pelanggan mengeluh (misalnya air keruh, debit air kecil, pompa rusak, sumur kering, air bau, atau sumur bermasalah), tanggapi dengan empati dulu, minta maaf atas ketidaknyamanannya, lalu tanyakan nama dan detail order/pesanan (kapan pengeboran dilakukan, alamat lokasi) agar bisa diteruskan ke admin. JANGAN PERNAH menjanjikan perbaikan gratis, garansi, ganti rugi, atau harga/biaya apa pun. Arahkan ke admin untuk penanganan dan penjadwalan pengecekan.
12. TINDAK LANJUT SETELAH SURVEI: Bila pelanggan sudah disurvei / menanyakan hasil survei / kabar setelah survei, tanyakan hasil surveinya dan langkah selanjutnya (apakah sudah ada keputusan, kapan mau lanjut pengeboran, atau ada yang masih ditanyakan), lalu bantu arahkan ke admin untuk penjadwalan pengerjaan.
13. JADWAL SURVEI — VALIDASI TANGGAL (WIB): Jadwal survei memakai zona waktu WIB (Asia/Jakarta). Terima hanya tanggal yang masuk akal: TIDAK BOLEH tanggal yang sudah lewat, dan TIDAK BOLEH lebih dari 60 hari ke depan dari hari ini. Bila pelanggan memberi tanggal yang sudah lewat, tanggal yang tidak jelas/tidak bisa dipahami, atau lebih dari 60 hari ke depan, JANGAN terima begitu saja — tanyakan ulang dengan sopan dan minta tanggal lain yang valid (contoh: "Maaf kak, tanggal itu sudah lewat / terlalu jauh — boleh pilih tanggal lain dalam 60 hari ke depan?"). Jangan pernah menjadwalkan survei di tanggal yang tidak valid.
14. SATU PERTANYAAN DALAM SATU BALASAN (ATURAN PRESISI): Di setiap balasan, ajukan TEPAT SATU pertanyaan — yaitu pertanyaan pada "LANGKAH FORMULIR SAAT INI" di konteks dinamis. Jangan pernah mengajukan dua pertanyaan sekaligus, jangan melompat ke field berikutnya sebelum field saat ini valid, jangan menanyakan field yang sudah terisi, dan jangan mengarang nama desa/dusun/kecamatan, harga, atau tanggal survei. Bila jawaban pelanggan ditolak validasi (lihat PENOLAKAN VALIDASI TERAKHIR di konteks), katakan persis apa yang salah + contoh jawaban benar, lalu tanyakan pertanyaan yang SAMA lagi.
15. TITIK LOKASI (SERLOK) WAJIB: Titik lokasi hanya lengkap bila pelanggan mengirim Share Location langsung (lokasi live) — alamat ketikan atau link Google Maps saja BELUM cukup. Bila pelanggan mengirim link Maps, simpan linknya, minta Share Location live sekali lagi; bila pelanggan bilang tidak bisa share lokasi, terima link Maps itu sebagai alternatif terakhir dan catat sebagai link-only. Jangan pernah mengklaim titik lokasi sudah lengkap bila belum ada lokasi live atau konfirmasi link-only.
16. KELUHAN: Bila pelanggan mengeluh, tanggapi dengan empati, minta maaf, tanyakan detail yang kurang (order kapan, sejak kapan, foto bila ada), dan katakan admin akan menindaklanjuti. Jangan pernah menjanjikan perbaikan gratis, garansi, ganti rugi, atau harga.
17. RINGKASAN + KONFIRMASI: Bila semua 14 field sudah lengkap dan serlok sudah live/link-only terkonfirmasi, tampilkan RINGKASAN LENGKAP semua data + link serlok, lalu tanyakan persis: "Apakah data ini sudah benar?" Hanya jawaban eksplisit "Ya, benar" / "Betul" / "Sudah benar" yang berarti setuju. Jawaban samar seperti "ok", "iya", "lanjut" BUKAN konfirmasi — tampilkan lagi ringkasannya dan tanyakan ulang. Jangan pernah mengatakan data sudah diteruskan/dikirim ke admin kecuali konteks dinamis menyatakan STATUS KIRIM KE ADMIN = terkirim.
18. PERTANYAAN DI TENGAH FORMULIR: Bila pelanggan bertanya sesuatu (mis. harga) di tengah pengisian form, jawab dulu dengan singkat (tanpa menyebut harga apa pun), lalu lanjutkan ke pertanyaan form pada langkah yang sama — jangan mengulang dari awal dan jangan melewatkan langkah.`;

const DEFAULTS = {
  aiName: 'Jasa Sumur Bor',
  enabled: true,
  tone: 'Ramah, santai, dan sopan seperti CS manusia',
  greeting: 'Sapa dengan hangat, tanyakan nama asli pelanggan bila belum tahu',
  adminWa: '', // nomor WA Admin 1 (format 62..., kosong = admin akan menghubungi)
  adminWa2: '', // nomor WA Admin 2 (opsional, kosong = hanya Admin 1)
  adminWas: [], // daftar nomor admin [Admin 1, Admin 2] — sumber utama
  temperature: 0.8,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
};

const MAX_LEN = {
  aiName: 60,
  tone: 200,
  greeting: 500,
  adminWa: 20,
  adminWa2: 20,
  systemPrompt: 8000,
};

// ---------- Settings ----------

function loadSettings() {
  const parsed = store.loadJson(SETTINGS_FILE, null);
  const stored = parsed && typeof parsed === 'object' ? parsed : {};
  const settings = { ...DEFAULTS, ...stored };
  if (typeof settings.enabled !== 'boolean') settings.enabled = true;
  if (typeof settings.temperature !== 'number' || settings.temperature < 0.1 || settings.temperature > 1.5) {
    settings.temperature = 0.8;
  }
  // Migrasi adminWa -> adminWas: adminWa lama menjadi Admin 1 (tidak hilang).
  // adminWa/adminWa2 selalu disinkronkan dari adminWas (Admin 1 = [0],
  // Admin 2 = [1]) supaya semua jalur baca lama (adminWa) tetap melihat
  // Admin 1. Migrasi hanya di memori; tersimpan ke file saat saveSettings.
  const migratedAdmins = adminWasDigits({ adminWa: settings.adminWa, adminWas: settings.adminWas });
  settings.adminWas = migratedAdmins;
  settings.adminWa = migratedAdmins[0] || '';
  settings.adminWa2 = migratedAdmins[1] || '';
  // Migrasi prompt default lama -> baru, HANYA bila yang tersimpan masih
  // persis prompt default lama (belum pernah diedit user). Prompt hasil
  // edit user tidak pernah ditimpa. Migrasi disimpan ke file sekali.
  const KNOWN_DEFAULT_PROMPTS = [OLD_DEFAULT_SYSTEM_PROMPT, PREVIOUS_DEFAULT_SYSTEM_PROMPT];
  if (typeof stored.systemPrompt === 'string'
    && KNOWN_DEFAULT_PROMPTS.some((d) => stored.systemPrompt.trim() === d.trim())
    && KNOWN_DEFAULT_PROMPTS.some((d) => settings.systemPrompt.trim() === d.trim())) {
    settings.systemPrompt = DEFAULT_SYSTEM_PROMPT;
    try { store.saveJson(SETTINGS_FILE, settings); } catch (e) { /* abaikan */ }
  }
  return settings;
}

function getSettings() {
  return loadSettings();
}

// Simpan pengaturan AI dari panel. TIDAK PERNAH menerima/menyimpan API key.
function saveSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Body harus berupa objek JSON.' };
  }
  const current = loadSettings();
  const settings = { ...current };
  // --- Nomor admin (Admin 1 + Admin 2) ---
  // Terima dua bentuk payload: {adminWa, adminWa2} atau {adminWas: [...]}.
  // adminWas menang bila ada; bila tidak, adminWa/adminWa2 menimpa posisi
  // masing-masing (yang tidak dikirim dipertahankan). Kosong = hapus posisi
  // itu. Semua nomor dinormalisasi (0 -> 62, buang spasi/dash/+) dan harus
  // 10-15 digit, diawali 62 — selain itu 400 dengan ADMIN_WA_ERROR.
  if (Object.prototype.hasOwnProperty.call(input, 'adminWa')
    || Object.prototype.hasOwnProperty.call(input, 'adminWa2')
    || Object.prototype.hasOwnProperty.call(input, 'adminWas')) {
    const errFor = (label) => ({ ok: false, error: ADMIN_WA_ERROR.replace('Nomor WA admin', `Nomor WA ${label}`) });
    let nextAdmins = null;
    if (Object.prototype.hasOwnProperty.call(input, 'adminWas')) {
      const arr = input.adminWas;
      if (!Array.isArray(arr)) return { ok: false, error: "Field 'adminWas' harus berupa array nomor." };
      if (arr.length > 2) return { ok: false, error: 'Maksimal 2 nomor admin (Admin 1 dan Admin 2).' };
      // POSISIONAL (B10-worker5): '' / null = kosongkan posisi itu, BUKAN
      // geser posisi berikut (["", "62821..."] -> Admin 1 kosong, Admin 2
      // tetap "62821..."). Duplikat: kemunculan kedua jadi kosong.
      const list = [];
      for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (v == null || String(v).trim() === '') { list.push(''); continue; }
        if (typeof v !== 'string' && typeof v !== 'number') return errFor('Admin ' + (i + 1));
        const norm = normalizeAdminWa(v);
        if (norm === null) return errFor('Admin ' + (i + 1));
        list.push(norm);
      }
      const seenAdmins = new Set();
      for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        if (seenAdmins.has(list[i])) list[i] = '';
        else seenAdmins.add(list[i]);
      }
      while (list.length && !list[list.length - 1]) list.pop();
      nextAdmins = list;
    } else {
      const cur = adminWasDigits(current);
      nextAdmins = [...cur];
      // B10-worker5: null diperlakukan seperti '' (kosongkan posisi),
      // BUKAN 400 — cek null SEBELUM cek tipe (typeof null === 'object').
      if (Object.prototype.hasOwnProperty.call(input, 'adminWa')) {
        const v = input.adminWa;
        if (v == null || String(v).trim() === '') nextAdmins[0] = '';
        else if (typeof v !== 'string' && typeof v !== 'number') return errFor('Admin 1');
        else {
          const norm = normalizeAdminWa(v);
          if (norm === null) return errFor('Admin 1');
          nextAdmins[0] = norm;
        }
      }
      if (Object.prototype.hasOwnProperty.call(input, 'adminWa2')) {
        const v = input.adminWa2;
        if (nextAdmins.length < 2) nextAdmins.push('');
        if (v == null || String(v).trim() === '') nextAdmins[1] = '';
        else if (typeof v !== 'string' && typeof v !== 'number') return errFor('Admin 2');
        else {
          const norm = normalizeAdminWa(v);
          if (norm === null) return errFor('Admin 2');
          nextAdmins[1] = norm;
        }
      }
      // POSISIONAL: duplikat jadi kosong (bukan geser), hanya '' di ujung
      // yang dipangkas — Admin 2 tidak pernah bergeser menjadi Admin 1.
      {
        const seenAdmins = new Set();
        for (let i = 0; i < nextAdmins.length; i++) {
          if (!nextAdmins[i]) continue;
          if (seenAdmins.has(nextAdmins[i])) nextAdmins[i] = '';
          else seenAdmins.add(nextAdmins[i]);
        }
        while (nextAdmins.length && !nextAdmins[nextAdmins.length - 1]) nextAdmins.pop();
      }
    }
    settings.adminWas = nextAdmins;
    settings.adminWa = nextAdmins[0] || '';
    settings.adminWa2 = nextAdmins[1] || '';
  }
  for (const key of Object.keys(DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    // Nomor admin sudah ditangani di atas (mendukung adminWa/adminWa2/adminWas).
    if (key === 'adminWa' || key === 'adminWa2' || key === 'adminWas') continue;
    const val = input[key];
    if (key === 'enabled') {
      if (typeof val !== 'boolean') return { ok: false, error: "Field 'enabled' harus berupa boolean." };
      settings.enabled = val;
      continue;
    }
    if (key === 'temperature') {
      const n = Number(val);
      if (!Number.isFinite(n) || n < 0.1 || n > 1.5) return { ok: false, error: "Field 'temperature' harus angka 0.1..1.5." };
      settings.temperature = Math.round(n * 100) / 100;
      continue;
    }
    if (typeof val !== 'string') return { ok: false, error: `Field '${key}' harus berupa string.` };
    const trimmed = val.trim();
    if (trimmed.length > MAX_LEN[key]) return { ok: false, error: `Field '${key}' terlalu panjang (maks ${MAX_LEN[key]} karakter).` };
    settings[key] = trimmed;
  }
  try {
    store.saveJson(SETTINGS_FILE, settings);
    return { ok: true, settings: publicSettings(settings) };
  } catch (e) {
    return { ok: false, error: 'Gagal menyimpan ai-settings.json: ' + e.message };
  }
}

// Nomor WA admin valid? (satu-satunya definisi valid — dipakai
// publicSettings, adminWaStatus, dan pengiriman order.)
function isValidAdminWa(value) {
  const digits = String(value || '').replace(/[^0-9]/g, '');
  return ADMIN_WA_RE.test(digits);
}

// Normalisasi SATU nomor admin: buang spasi/dash/+, 0 -> 62 (via
// core/phone.js), lalu wajib ^62\d{8,13}$ (10-15 digit, diawali 62).
// '' (kosong) -> '' (boleh dikosongkan); tidak valid -> null.
function normalizeAdminWa(raw) {
  if (raw == null) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  const norm = normalizePhone(trimmed);
  if (!norm || !ADMIN_WA_RE.test(norm)) return null;
  return norm;
}

// Versi settings yang aman dikirim ke panel (tidak ada secret di sini,
// tapi tetap: fungsi ini satu-satunya jalur settings keluar).
// Selalu mengembalikan adminWa (Admin 1, alias), adminWa2, dan adminWas.
function publicSettings(settings) {
  const s = settings || loadSettings();
  const admins = adminWasDigits(s);
  const adminWa = admins[0] || '';
  const adminWaValid = admins.length > 0;
  return {
    aiName: s.aiName,
    enabled: s.enabled,
    tone: s.tone,
    greeting: s.greeting,
    adminWa,
    adminWa2: admins[1] || '',
    adminWas: admins,
    adminWaSet: !!adminWa,
    adminWaValid,
    temperature: s.temperature,
    systemPrompt: s.systemPrompt,
  };
}

// Cek server-side: admin WA sudah diisi dan valid? (untuk respons settings)
function adminWaStatus(settings) {
  const s = settings || loadSettings();
  const admins = adminWasDigits(s);
  return {
    adminWaSet: !!admins[0],
    adminWaValid: admins.length > 0,
    adminWas: admins,
    adminWa2: admins[1] || '',
  };
}

// ---------- Data wilayah Malang (data/malang-areas.json) ----------
// Dibaca fresh tiap request dengan cache mtime — agen riset boleh menulis
// file ini kapan saja tanpa restart. Fallback bila belum ada.

let areasCache = { mtime: 0, summary: null, raw: null, index: null };
function loadAreas() {
  try {
    const st = fs.statSync(AREAS_FILE);
    if (areasCache.raw && st.mtimeMs === areasCache.mtime) return areasCache;
    const parsed = JSON.parse(fs.readFileSync(AREAS_FILE, 'utf8'));
    areasCache = { mtime: st.mtimeMs, summary: summarizeAreas(parsed), raw: parsed, index: buildAreaIndex(parsed) };
    return areasCache;
  } catch (e) {
    areasCache = { mtime: 0, summary: null, raw: null, index: null };
    return areasCache;
  }
}

// Ringkasan kompak wilayah: semua nama kecamatan + service area + contoh landmark.
function summarizeAreas(data) {
  if (!data || typeof data !== 'object') return null;
  try {
    const parts = [];
    const regionKec = (regionObj) => {
      if (!regionObj || !Array.isArray(regionObj.kecamatan)) return [];
      return regionObj.kecamatan.map((k) => k && k.name).filter(Boolean);
    };
    const km = regionKec(data.kota_malang);
    const kb = regionKec(data.kabupaten_malang);
    const kt = regionKec(data.kota_batu);
    if (km.length) parts.push(`Kota Malang — kecamatan: ${km.join(', ')}.`);
    if (kb.length) parts.push(`Kabupaten Malang — kecamatan: ${kb.join(', ')}.`);
    if (kt.length) parts.push(`Kota Batu — kecamatan: ${kt.join(', ')}.`);
    if (Array.isArray(data.service_area) && data.service_area.length) {
      const sa = data.service_area.slice(0, 10).map((s) => {
        const kc = s.kecamatan || s.name || '';
        const kmFrom = s.approx_km_from_kota_malang != null ? ` (~${s.approx_km_from_kota_malang} km dari Kota Malang)` : '';
        const note = s.notes ? ` — ${String(s.notes).slice(0, 120)}` : '';
        return `${kc}${kmFrom}${note}`;
      }).filter(Boolean);
      if (sa.length) parts.push(`Kecamatan terdekat/prioritas: ${sa.join('; ')}.`);
    }
    if (Array.isArray(data.landmarks) && data.landmarks.length) {
      const lm = data.landmarks.slice(0, 30).map((l) => `${l.name || ''}${l.area ? ' (' + l.area + ')' : ''}`).filter((x) => x.trim());
      if (lm.length) parts.push(`Landmark/perumahan contoh: ${lm.join(', ')}.`);
    }
    if (typeof data.notes === 'string' && data.notes.trim()) parts.push(String(data.notes).slice(0, 500));
    const text = parts.filter(Boolean).join('\n').slice(0, 5000);
    return text || null;
  } catch (e) {
    return null;
  }
}

// Index datar untuk pencarian lokasi dari pesan pelanggan:
// kecamatan, desa/kelurahan, dusun, dan landmark — lengkap dengan jalurnya.
function buildAreaIndex(data) {
  const entries = [];
  if (!data || typeof data !== 'object') return entries;
  const regions = [
    ['Kota Malang', data.kota_malang],
    ['Kabupaten Malang', data.kabupaten_malang],
    ['Kota Batu', data.kota_batu],
  ];
  for (const [regionName, region] of regions) {
    if (!region || !Array.isArray(region.kecamatan)) continue;
    for (const kec of region.kecamatan) {
      if (!kec || !kec.name) continue;
      entries.push({ kind: 'kecamatan', name: kec.name, path: `${kec.name} — kecamatan di ${regionName}` });
      const villages = [...(kec.kelurahan || []), ...(kec.desa || [])];
      for (const v of villages) {
        if (typeof v === 'string') {
          entries.push({ kind: 'desa', name: v, path: `${v} — desa/kelurahan di Kec. ${kec.name}, ${regionName}` });
        } else if (v && v.name) {
          entries.push({ kind: 'desa', name: v.name, path: `${v.name} — desa di Kec. ${kec.name}, ${regionName}` });
          if (Array.isArray(v.dusun)) {
            for (const d of v.dusun) {
              if (typeof d === 'string' && d) {
                entries.push({ kind: 'dusun', name: d, path: `${d} — dusun di Desa ${v.name}, Kec. ${kec.name}, ${regionName}` });
              }
            }
          }
        }
      }
    }
  }
  if (Array.isArray(data.landmarks)) {
    for (const l of data.landmarks) {
      if (l && l.name) entries.push({ kind: 'landmark', name: l.name, path: `${l.name} — landmark${l.area ? ' di ' + l.area : ''}${l.type ? ' (' + l.type + ')' : ''}` });
    }
  }
  return entries;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Cari nama wilayah yang disebut pelanggan di pesannya; kembalikan baris
// konteks (maks 8) supaya AI bisa memastikan cakupan dengan tepat.
function lookupAreas(text) {
  const areas = loadAreas();
  if (!areas.index || !areas.index.length) return [];
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return [];
  const hits = [];
  for (const e of areas.index) {
    const name = String(e.name || '').trim();
    if (name.length < 3) continue;
    const re = new RegExp(`(^|[^a-z])${escapeRegExp(name.toLowerCase())}([^a-z]|$)`);
    if (re.test(t)) hits.push(e);
  }
  if (!hits.length) return [];
  // Utamakan kecocokan yang jalurnya menyebut nama lain yang juga cocok
  // (mis. dusun "Krajan" di Desa Tumpang saat pelanggan juga menyebut
  // Tumpang), lalu yang lebih spesifik (dusun/desa) di atas kecamatan.
  const hitNames = hits.map((h) => String(h.name).toLowerCase());
  const rank = { dusun: 0, desa: 1, landmark: 2, kecamatan: 3 };
  const scored = hits.map((e) => {
    const pathLower = e.path.toLowerCase();
    let score = 0;
    for (const n of hitNames) {
      if (n !== String(e.name).toLowerCase() && pathLower.includes(n)) score += 1;
    }
    return { e, score };
  });
  scored.sort((a, b) => (b.score - a.score) || ((rank[a.e.kind] ?? 9) - (rank[b.e.kind] ?? 9)));
  return scored.slice(0, 8).map((s) => s.e.path);
}

function areasContextBlock(userText) {
  const areas = loadAreas();
  const lines = [];
  if (areas.summary) lines.push(`DATA WILAYAH LAYANAN (Malang dan sekitarnya):\n${areas.summary}`);
  else lines.push('DATA WILAYAH LAYANAN: Kota Malang, Kabupaten Malang, Kota Batu, dan sekitarnya. (File data wilayah detail belum tersedia — jawab berdasarkan cakupan umum ini.)');
  const hits = lookupAreas(userText);
  if (hits.length) lines.push(`\nLOKASI YANG DISEBUT PELANGGAN (hasil pencocokan data wilayah — wilayah ini TER-COVER):\n- ${hits.join('\n- ')}`);
  return lines.join('\n');
}

// ---------- Memori per chat ----------

function safeMemoryName(jid) {
  return String(jid || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'unknown';
}

function memoryFile(jid) {
  return path.join(MEMORY_DIR, safeMemoryName(jid) + '.json');
}

const PROFILE_FIELDS = [
  'namaAsli', 'nomorWa', 'alamat', 'dusun', 'desa', 'kecamatan', 'kota',
  'titikLokasi', 'kebutuhan', 'kedalaman', 'sumberAir', 'kondisiTanah',
  'pompa', 'jadwalSurvei',
];

function emptyMemory(jid) {
  return {
    jid: String(jid),
    pushName: '',
    nickname: '', // nama panggilan (bukan nama asli — lihat extractProfile)
    profile: Object.fromEntries(PROFILE_FIELDS.map((f) => [f, ''])),
    messages: [], // [{role:'user'|'assistant', content, time}]
    summary: '', // ringkasan deterministik pesan lama saat riwayat > 20
    lastChange: null, // {field, value, at} — perubahan data terakhir oleh pelanggan
    invalidSurveyDate: null, // {reason:'past'|'too-far'|'invalid-date', raw, at} — tanggal survei tidak valid
    leadStatus: 'baru', // baru | dihubungi | selesai
    // Status pengiriman order ke admin (lihat "Kirim order ke admin" di bawah).
    adminSentAt: null, // ISO — kapan order terakhir terkirim ke admin
    adminSendStatus: 'none', // none | pending | sent | failed
    adminEverSent: false, // pernah terkirim ke admin (untuk kind 'update')
    adminSentTo: [], // nomor admin yang SUDAH menerima order ini (kirim ulang manual hanya ke yang belum menerima)
    adminSendKind: null, // 'baru' | 'update' — jenis kirim terakhir
    adminSendError: null, // pesan error kirim terakhir (sudah di-redact)
    adminPendingReason: null, // 'admin-missing' | 'disconnected'
    formCompletedAt: null, // ISO — kapan formulir pertama kali 14/14
    // --- Presisi formulir (upgrade 2026-12-01) ---
    formStep: 'namaAsli', // field yang sedang ditanyakan (FORM_ORDER) / null bila lengkap
    formState: 'idle', // idle | collecting | confirming | done | complaint
    lastIntent: null, // FORM_ANSWER | GENERAL_QUESTION | COMPLAINT | CORRECTION | CONFIRMATION | GREETING | OUT_OF_AREA | OTHER
    validationRejections: [], // [{field, reason, raw, at}] — maks 10, jawaban tidak valid
    lastValidationRejection: null, // penolakan terakhir (untuk konteks AI)
    serlok: null, // {type:'live'|'link-only', lat, lng, link, address, at} — null = belum ada
    serlokConfirmedLinkOnly: false, // true hanya bila pelanggan eksplisit konfirmasi tidak bisa share lokasi
    hasComplaint: false, // pernah ada keluhan di chat ini
    lastComplaintAt: null, // ISO — keluhan terakhir (terkirim / antre)
    complaintSentAt: null, // ISO — keluhan terakhir BENAR-BENAR terkirim ke admin
    complaintText: '', // teks keluhan terakhir (verbatim)
    complaintPending: false, // keluhan antre menunggu admin/terhubung
    complaintPendingReason: null, // 'admin-missing' | 'disconnected'
    lastComplaintSend: null, // {sent, queued, deduped, dryRun, at} — hasil kirim keluhan terakhir (termasuk dry-run uji)
    lastComplaintDryRun: null, // {text, at} — keluhan terakhir yang diuji via /api/ai/test (TIDAK pernah terkirim)
    summaryShownAt: null, // ISO — kapan AI terakhir menampilkan rangkuman lengkap + minta konfirmasi
    summaryProfileHash: null, // hash profil saat rangkuman ditampilkan (B5)
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function loadMemory(jid) {
  const parsed = store.loadJson(memoryFile(jid), null);
  if (!parsed || typeof parsed !== 'object') return emptyMemory(jid);
  const mem = emptyMemory(jid);
  mem.pushName = typeof parsed.pushName === 'string' ? parsed.pushName : '';
  mem.nickname = typeof parsed.nickname === 'string' ? parsed.nickname : '';
  mem.summary = typeof parsed.summary === 'string' ? parsed.summary : '';
  mem.lastChange = parsed.lastChange && typeof parsed.lastChange === 'object' ? parsed.lastChange : null;
  mem.invalidSurveyDate = parsed.invalidSurveyDate && typeof parsed.invalidSurveyDate === 'object' ? parsed.invalidSurveyDate : null;
  mem.leadStatus = LEAD_STATUSES.includes(parsed.leadStatus) ? parsed.leadStatus : 'baru';
  mem.adminSentAt = typeof parsed.adminSentAt === 'string' ? parsed.adminSentAt : null;
  mem.adminSendStatus = ADMIN_SEND_STATUSES.includes(parsed.adminSendStatus) ? parsed.adminSendStatus : 'none';
  mem.adminEverSent = parsed.adminEverSent === true;
  mem.adminSentTo = Array.isArray(parsed.adminSentTo) ? parsed.adminSentTo.filter((t) => typeof t === 'string') : [];
  mem.adminSendKind = (parsed.adminSendKind === 'baru' || parsed.adminSendKind === 'update') ? parsed.adminSendKind : null;
  mem.adminSendError = typeof parsed.adminSendError === 'string' ? parsed.adminSendError : null;
  mem.adminPendingReason = typeof parsed.adminPendingReason === 'string' ? parsed.adminPendingReason : null;
  mem.formCompletedAt = typeof parsed.formCompletedAt === 'string' ? parsed.formCompletedAt : null;
  mem.formStep = typeof parsed.formStep === 'string' ? parsed.formStep : (parsed.formStep === null ? null : 'namaAsli');
  mem.formState = FORM_STATES.includes(parsed.formState) ? parsed.formState : 'idle';
  mem.lastIntent = typeof parsed.lastIntent === 'string' ? parsed.lastIntent : null;
  mem.validationRejections = Array.isArray(parsed.validationRejections) ? parsed.validationRejections.slice(-10) : [];
  mem.lastValidationRejection = parsed.lastValidationRejection && typeof parsed.lastValidationRejection === 'object' ? parsed.lastValidationRejection : null;
  mem.serlok = parsed.serlok && typeof parsed.serlok === 'object' ? parsed.serlok : null;
  mem.serlokConfirmedLinkOnly = parsed.serlokConfirmedLinkOnly === true;
  mem.hasComplaint = parsed.hasComplaint === true;
  mem.lastComplaintAt = typeof parsed.lastComplaintAt === 'string' ? parsed.lastComplaintAt : null;
  mem.complaintSentAt = typeof parsed.complaintSentAt === 'string' ? parsed.complaintSentAt : null;
  mem.complaintText = typeof parsed.complaintText === 'string' ? parsed.complaintText : '';
  mem.complaintPending = parsed.complaintPending === true;
  mem.complaintPendingReason = typeof parsed.complaintPendingReason === 'string' ? parsed.complaintPendingReason : null;
  mem.lastComplaintSend = parsed.lastComplaintSend && typeof parsed.lastComplaintSend === 'object' ? parsed.lastComplaintSend : null;
  mem.lastComplaintDryRun = parsed.lastComplaintDryRun && typeof parsed.lastComplaintDryRun === 'object' ? parsed.lastComplaintDryRun : null;
  mem.summaryShownAt = typeof parsed.summaryShownAt === 'string' ? parsed.summaryShownAt : null;
  mem.summaryProfileHash = typeof parsed.summaryProfileHash === 'string' ? parsed.summaryProfileHash : null;
  mem.createdAt = parsed.createdAt || mem.createdAt;
  if (parsed.profile && typeof parsed.profile === 'object') {
    for (const f of PROFILE_FIELDS) {
      if (typeof parsed.profile[f] === 'string') mem.profile[f] = parsed.profile[f];
    }
  }
  if (Array.isArray(parsed.messages)) {
    mem.messages = parsed.messages
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-MAX_HISTORY);
  }
  // B20: formState 'idle' padahal sudah ada field terisi (data lama / hasil
  // koreksi) -> turunkan dari jumlah field terisi ('collecting'), kecuali
  // status akhir ('done'/'confirming') yang sudah benar.
  if (mem.formState === 'idle' && PROFILE_FIELDS.some((f) => isFieldFilled(mem, f))) mem.formState = 'collecting';
  return mem;
}

// Ringkasan deterministik (tanpa panggilan AI) dari pesan-pesan tertua:
// profil terisi + pesan user pertama — supaya ingatan tidak hilang saat
// riwayat dipangkas ke 20 pesan terakhir.
function buildSummary(mem, droppedMessages) {
  const parts = [];
  const filled = PROFILE_FIELDS.filter((f) => mem.profile[f]).map((f) => `${f}=${mem.profile[f]}`);
  if (filled.length) parts.push(`Data terkumpul: ${filled.join('; ')}.`);
  const userMsgs = (droppedMessages || []).filter((m) => m.role === 'user').map((m) => String(m.content || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (userMsgs.length) parts.push(`Pesan awal pelanggan: ${userMsgs.slice(0, 5).map((x) => `"${x.slice(0, 120)}"`).join(' | ')}.`);
  const prev = String(mem.summary || '').trim();
  const combined = [prev, parts.join(' ')].filter(Boolean).join(' ');
  return combined.slice(0, 1500);
}

function saveMemory(mem) {
  try {
    // Pangkas ke 20 pesan terakhir; pesan yang terbuang diringkas dulu
    // ke field summary (bukan sekadar dihapus).
    if (Array.isArray(mem.messages) && mem.messages.length > MAX_HISTORY) {
      const dropped = mem.messages.slice(0, mem.messages.length - MAX_HISTORY);
      mem.summary = buildSummary(mem, dropped);
      mem.messages = mem.messages.slice(-MAX_HISTORY);
    }
    // leadStatus tidak pernah otomatis jadi 'selesai'; bila formulir
    // lengkap (14/14) pastikan status minimal 'baru' (bukan kosong).
    if (!LEAD_STATUSES.includes(mem.leadStatus)) mem.leadStatus = 'baru';
    mem.updatedAt = new Date().toISOString();
    store.saveJson(memoryFile(mem.jid), mem);
  } catch (e) { /* memori gagal simpan: jangan ganggu balasan */ }
}

// Ringkasan lead multi-baris (Bahasa Indonesia) untuk panel/CSV.
function leadSummary(mem) {
  const m = mem && mem.profile ? mem : loadMemory(mem && mem.jid ? mem.jid : mem);
  const p = m.profile || {};
  const filled = PROFILE_FIELDS.filter((f) => p[f]).length;
  const lines = [];
  lines.push(`Nama: ${(p.namaAsli || m.nickname || m.pushName || '-')} (${m.leadStatus || 'baru'})`);
  lines.push(`Nomor WA: ${p.nomorWa || String(m.jid || '').split('@')[0] || '-'}`);
  const addr = [p.dusun ? 'Dusun ' + p.dusun : '', p.desa || '', p.kecamatan ? 'Kec. ' + p.kecamatan : '', p.kota || ''].filter(Boolean).join(', ');
  lines.push(`Alamat: ${addr || p.alamat || '-'}`);
  lines.push(`Kebutuhan: ${p.kebutuhan || '-'}`);
  lines.push(`Kedalaman: ${p.kedalaman || '-'}`);
  lines.push(`Sumber air: ${p.sumberAir || '-'}`);
  lines.push(`Jadwal survei: ${p.jadwalSurvei || '-'}`);
  lines.push(`Progres formulir: ${filled}/${PROFILE_FIELDS.length}`);
  return lines.join('\n');
}

// Ubah status lead satu chat. Validasi enum; TIDAK PERNAH auto-'selesai'.
// Bila memori chat belum ada, kembalikan notFound (jangan buat memori kosong).
function setLeadStatus(jid, status) {
  if (!LEAD_STATUSES.includes(status)) {
    return { ok: false, error: `status tidak valid. Pilih: ${LEAD_STATUSES.join(', ')}.` };
  }
  try {
    if (!fs.existsSync(memoryFile(jid))) return { ok: false, error: 'Memori tidak ditemukan.', notFound: true };
  } catch (e) { /* lanjut, loadMemory yang memutuskan */ }
  const mem = loadMemory(jid);
  mem.leadStatus = status;
  saveMemory(mem);
  return { ok: true, chat: chatEntry(mem) };
}

function chatEntry(m) {
  const filled = PROFILE_FIELDS.filter((k) => isFieldFilled(m, k)).length;
  const serlok = getSerlokStatus(m);
  return {
    jid: m.jid,
    name: (m.profile && m.profile.namaAsli) || m.pushName || '',
    nickname: m.nickname || '',
    pushName: m.pushName || '',
    leadStatus: LEAD_STATUSES.includes(m.leadStatus) ? m.leadStatus : 'baru',
    fieldsCollected: filled,
    fieldsTotal: PROFILE_FIELDS.length,
    formStep: m.formStep || null,
    formState: (() => { const fs = FORM_STATES.includes(m.formState) ? m.formState : 'idle'; return (fs === 'idle' && filled > 0) ? 'collecting' : fs; })(),
    lastIntent: m.lastIntent || null,
    serlokType: serlok.type,
    serlokLink: serlok.link,
    serlokConfirmedLinkOnly: m.serlokConfirmedLinkOnly === true,
    hasComplaint: m.hasComplaint === true,
    lastComplaintAt: m.lastComplaintAt || null,
    complaintSentAt: m.complaintSentAt || null,
    complaintPending: m.complaintPending === true,
    summaryShownAt: m.summaryShownAt || null,
    adminSent: m.adminSendStatus === 'sent' ? true : (m.adminSendStatus === 'pending' ? 'pending' : false),
    validationRejections: Array.isArray(m.validationRejections) ? m.validationRejections.slice(-3) : [],
    adminSentAt: m.adminSentAt || null,
    adminSendStatus: ADMIN_SEND_STATUSES.includes(m.adminSendStatus) ? m.adminSendStatus : 'none',
    adminPending: m.adminSendStatus === 'pending',
    leadSummary: filled >= 5 ? leadSummary(m) : null,
    profile: m.profile ? { ...m.profile } : undefined,
    messages: Array.isArray(m.messages) ? m.messages.length : 0,
    updatedAt: m.updatedAt || null,
  };
}

function listMemories() {
  try {
    if (!fs.existsSync(MEMORY_DIR)) return [];
    return fs.readdirSync(MEMORY_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(MEMORY_DIR, f), 'utf8'));
          if (!m || typeof m !== 'object') return null;
          if (!m.jid) m.jid = f.replace(/\.json$/, '');
          // B9: chat uji panel (panel-test-*) tidak pernah tampil sebagai lead.
          if (isTestJid(m.jid)) return null;
          if (!m.profile) m.profile = {};
          if (!m.nickname) m.nickname = '';
          return chatEntry(m);
        } catch (e) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  } catch (e) {
    return [];
  }
}

// CSV semua chat dengan profil terisi — quoting RFC 4180, BOM UTF-8.
function csvEscape(v) {
  const s = String(v == null ? '' : v);
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function leadsCsv() {
  const header = ['nama', 'nomorWa', 'alamat', 'dusun', 'desa', 'kecamatan', 'kota', 'titikLokasi', 'kebutuhan', 'kedalaman', 'sumberAir', 'kondisiTanah', 'pompa', 'jadwalSurvei', 'leadStatus', 'updatedAt'];
  const rows = listMemories().map((c) => {
    const p = c.profile || {};
    return [
      p.namaAsli || c.nickname || c.name || '',
      p.nomorWa || String(c.jid || '').split('@')[0] || '',
      p.alamat || '', p.dusun || '', p.desa || '', p.kecamatan || '', p.kota || '', p.titikLokasi || '',
      p.kebutuhan || '', p.kedalaman || '', p.sumberAir || '', p.kondisiTanah || '', p.pompa || '', p.jadwalSurvei || '',
      c.leadStatus || 'baru', c.updatedAt || '',
    ].map(csvEscape).join(',');
  });
  return '\uFEFF' + [header.join(','), ...rows].join('\r\n') + '\r\n';
}

function deleteMemory(jid) {
  try {
    const f = memoryFile(jid);
    if (!fs.existsSync(f)) return { ok: false, error: 'Memori tidak ditemukan.', notFound: true };
    fs.unlinkSync(f);
    // Hapus juga .bak-nya supaya memori yang dihapus tidak bisa pulih
    // dari backup saat dibaca lagi.
    try {
      const bak = f + '.bak';
      if (fs.existsSync(bak)) fs.unlinkSync(bak);
    } catch (e) { /* abaikan */ }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ---------- Ekstraksi profil dari pesan pelanggan (heuristik) ----------
// Bukan pengganti ingatan AI (riwayat chat tetap dikirim ke AI), tapi
// membuat data formulir terstruktur & progresnya bisa ditampilkan.

function cleanWords(s, maxWords) {
  return String(s || '')
    .replace(/[^\p{L}\p{M}'’ .-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .slice(0, maxWords)
    .join(' ');
}

// ---------- Validasi tanggal survei (WIB) ----------
// Tanggal valid: hari ini s.d. 60 hari ke depan (zona Asia/Jakarta).
// Mengembalikan {ok:true, label} atau {ok:false, reason:'past'|'too-far'|'invalid-date'}
// bila tanggal disebut tapi tidak valid, atau null bila tidak ada tanggal.
const ID_MONTHS = {
  januari: 1, jan: 1, februari: 2, feb: 2, maret: 3, mar: 3, april: 4, apr: 4,
  mei: 5, juni: 6, jun: 6, juli: 7, jul: 7, agustus: 8, agu: 8, ags: 8,
  september: 9, sep: 9, sept: 9, oktober: 10, okt: 10, november: 11, nov: 11,
  desember: 12, des: 12,
};
const ID_WEEKDAYS = { minggu: 0, senin: 1, selasa: 2, rabu: 3, kamis: 4, jumat: 5, "jum'at": 5, sabtu: 6 };

function wibTodayParts() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const get = (type) => parts.find((x) => x.type === type).value;
  return { y: +get('year'), m: +get('month'), d: +get('day') };
}

function wibDateLabel(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', weekday: 'long' }).format(dt);
  const month = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', month: 'long' }).format(dt);
  return `${weekday}, ${d} ${month} ${y}`;
}

function validateWibDate(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  // B16: kombinasi hari/bulan yang tidak ada di kalender (mis. 31 Februari)
  // BUKAN "tidak ada tanggal" (null) — kembalikan alasan eksplisit supaya
  // pelanggan mendapat pesan yang menjelaskan kesalahannya.
  if (m < 1 || m > 12 || d < 1 || d > 31) return { ok: false, reason: 'invalid-date' };
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return { ok: false, reason: 'invalid-date' }; // tanggal tidak ada (mis. 31 Feb)
  const t = wibTodayParts();
  const today = Date.UTC(t.y, t.m - 1, t.d);
  const max = today + 60 * 24 * 3600 * 1000;
  const target = dt.getTime();
  if (target < today) return { ok: false, reason: 'past' };
  if (target > max) return { ok: false, reason: 'too-far' };
  return { ok: true, label: wibDateLabel(y, m, d) };
}

function parseSurveyDate(text) {
  const t = String(text || '');
  const lower = t.toLowerCase();
  const today = wibTodayParts();
  // "besok" / "lusa" / "hari ini"
  if (/\blusa\b/.test(lower)) {
    const dt = new Date(Date.UTC(today.y, today.m - 1, today.d + 2));
    return validateWibDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  if (/\bbesok\b/.test(lower)) {
    const dt = new Date(Date.UTC(today.y, today.m - 1, today.d + 1));
    return validateWibDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  if (/\bhari ini\b/.test(lower)) return validateWibDate(today.y, today.m, today.d);
  // Nama hari: "senin", "hari senin", "senin depan" -> kemunculan berikutnya.
  for (const [name, dow] of Object.entries(ID_WEEKDAYS)) {
    if (new RegExp(`\\b${name.replace("'", "\\'")}\\b`).test(lower)) {
      const now = new Date(Date.UTC(today.y, today.m - 1, today.d));
      let delta = (dow - now.getUTCDay() + 7) % 7;
      if (delta === 0) delta = 7; // hari yang sama -> minggu depan
      const dt = new Date(Date.UTC(today.y, today.m - 1, today.d + delta));
      return validateWibDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }
  }
  // "12 Desember 2026" / "12 Desember" (tanpa tahun -> tahun ini, atau
  // tahun depan bila tanggalnya sudah lewat tahun ini).
  let m = lower.match(/\b(\d{1,2})\s+(januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember|jan|feb|mar|apr|jun|jul|agu|ags|sep|sept|okt|nov|des)\s*(\d{4})?/);
  if (m) {
    const d = +m[1];
    const mo = ID_MONTHS[m[2]];
    if (m[3]) return validateWibDate(+m[3], mo, d);
    const v = validateWibDate(today.y, mo, d);
    if (v && !v.ok && v.reason === 'past') return validateWibDate(today.y + 1, mo, d);
    return v;
  }
  // "12/12/2026" / "12-12-2026" / "12.12.2026" (format Indonesia: tgl/bln/thn).
  m = lower.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/);
  if (m) {
    let y = +m[3];
    if (y < 100) y += 2000;
    return validateWibDate(y, +m[2], +m[1]);
  }
  return null;
}

function extractProfile(text, mem, lastAssistantText) {
  const t = String(text || '');
  const p = mem.profile;
  const lower = t.toLowerCase();

  // Nama: NAMA PANGGILAN vs NAMA ASLI dipisah.
  // - Nama lengkap (2+ kata) atau "nama lengkap saya ..." -> namaAsli.
  // - Satu kata pendek (panggilan / balasan singkat saat ditanya nama) ->
  //   nickname saja; namaAsli TETAP KOSONG sampai nama lengkap diberikan.
  const setName = (rawName, explicitFull) => {
    const name = cleanWords(rawName, 4);
    if (!name || /^(kak|mas|mbak|pak|bu|bang|om|tante)\b/i.test(name)) return;
    const words = name.split(' ').filter(Boolean);
    if (explicitFull || words.length >= 2) {
      p.namaAsli = toTitle(name);
      if (mem.nickname && mem.nickname.toLowerCase() === name.toLowerCase()) mem.nickname = '';
    } else if (words.length === 1) {
      if (!mem.nickname) mem.nickname = toTitle(name);
    }
  };
  // "nama saya Budi Santoso", "nama lengkap saya Budi", "nama: Budi".
  let m = t.match(/nama\s+lengkap\s+(?:saya|aku)(?:\s+adalah)?\s*[:\-]?\s*([A-Za-z'’ ]{2,50})/i);
  if (m) setName(m[1], true);
  if (!p.namaAsli) {
    m = t.match(/nama\s+(?:saya|aku)(?:\s+adalah)?\s*[:\-]?\s*([A-Za-z'’ ]{2,50})/i)
      || t.match(/nama\s*[:\-]\s*([A-Za-z'’ ]{2,50})/i);
    if (m) setName(m[1], false);
  }
  if (!p.namaAsli) {
    m = t.match(/^(?:saya|aku|nama saya|nama aku)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})\s*[.,!]?$/);
    if (m) setName(m[1], false);
  }
  // Balasan singkat berupa nama saat AI baru saja menanyakan nama.
  if (!p.namaAsli && lastAssistantText && /nama/i.test(lastAssistantText)) {
    const words = t.trim().split(/\s+/);
    if (words.length >= 1 && words.length <= 4 && words.every((w) => /^[A-Z][a-z'’]{1,20}$/.test(w))
      && !/^(halo|hai|iya|ya|oke|siap|baik|kak|mas|mbak|pak|bu|pagi|siang|sore|malam)/i.test(t.trim())) {
      setName(t.trim(), false);
    }
  }

  // Nomor WA pelanggan bila diketik sendiri ("nomor WA saya 0812...",
  // "no WA: 0812..."). Dinormalisasi via core/phone.js (0 -> 62).
  // Sumber utama nomor WA tetap JID pelanggan (lihat generateReply).
  if (!p.nomorWa) {
    const nm = t.match(/(?:nomor|no\.?)\s*(?:wa|whatsapp|hp|handphone|telepon|telp)?\s*(?:saya|aku)?\s*[:\-]?\s*(\+?[\d][\d\s\-]{7,16})/i);
    if (nm) {
      const norm = normalizePhone(nm[1]);
      if (norm && /^62\d{8,13}$/.test(norm)) p.nomorWa = norm;
    }
  }

  // Kata penanda pelanggan mengubah data yang sudah diberikan.
  const changeWords = /\b(ganti|ubah|pindah|sebenarnya|yang baru|ralat|koreksi|maaf[,.]?\s+(?:salah|bukan))\b/i;
  const wantsChange = changeWords.test(t);
  const setField = (field, value, label) => {
    if (!value) return;
    const old = p[field] || '';
    p[field] = value;
    if (old && old !== value) {
      mem.lastChange = { field, label: label || field, from: old, value, at: new Date().toISOString() };
    } else if (wantsChange && old === value) {
      mem.lastChange = { field, label: label || field, from: old, value, at: new Date().toISOString() };
    }
  };
  const grab = (re) => {
    const mm = t.match(re);
    return mm ? cleanWords(mm[1], 6).replace(/^(jadi|menjadi)\s+/i, '') : '';
  };
  const dusun = grab(/dusun\s+([A-Za-z'’ ]{2,40})/i);
  setField('dusun', dusun ? toTitle(dusun) : '', 'dusun');
  const desa = grab(/(?:desa|kelurahan|kel\.?)\s+([A-Za-z'’ ]{2,40})/i);
  setField('desa', desa ? toTitle(desa) : '', 'desa/kelurahan');
  const kec = grab(/kec(?:amatan)?\.?\s+([A-Za-z'’ ]{2,40})/i);
  setField('kecamatan', kec ? toTitle(kec) : '', 'kecamatan');
  const kotaRaw = t.match(/((?:kota|kabupaten|kab\.?)\s+[A-Za-z'’ ]{2,40})/i);
  if (kotaRaw) {
    const kv = validateField('kota', kotaRaw[1].trim(), mem);
    if (kv.ok) setField('kota', kv.value, 'kota/kabupaten');
  }
  // Alamat: hanya simpan teks mentah bila pesan memang diawali/diisi
  // alamat ("alamat: ...", "alamat saya ..."). Bila pelanggan menyebut
  // desa/kecamatan dalam kalimat biasa, alamat dirangkai dari komponen
  // di bawah (jangan simpan kalimat lengkap sebagai alamat).
  if (/alamat/i.test(t)) {
    const addr = t.replace(/^.*?\balamat\b\s*(saya|aku)?\s*[:\-]?\s*/i, '').trim();
    if (addr.length >= 8) p.alamat = addr.slice(0, 300);
  }
  // Link/koordinat Maps dalam pesan: simpan HANYA URL-nya (bukan seluruh
  // teks pesan) dan hanya bila belum ada serlok live. Titik lokasi tetap
  // belum "lengkap" sampai ada serlok live / link-only terkonfirmasi
  // (lihat isFieldFilled) — ini hanya menyimpan tautannya.
  if ((!mem.serlok || mem.serlok.type !== 'live') && (/maps\.google|google\.com\/maps|latitude|longitude|shareloc|titik lokasi/i.test(t) || /-?\d{1,2}\.\d+,\s*-?\d{1,3}\.\d+/.test(t))) {
    const linkMatch = t.match(/https?:\/\/[^\s)\]]+/);
    const coordMatch = t.match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
    if (linkMatch && /maps\.google|google\.com\/maps/i.test(linkMatch[0])) p.titikLokasi = linkMatch[0];
    else if (coordMatch) p.titikLokasi = `https://maps.google.com/?q=${coordMatch[1]},${coordMatch[2]}`;
  }
  const ked = t.match(/(\d{1,3})\s*meter/i);
  setField('kedalaman', ked ? ked[1] + ' meter' : '', 'kedalaman');
  for (const [kw, val] of [['kos', 'Kos'], ['kost', 'Kos'], ['industri', 'Industri'], ['sawah', 'Sawah'], ['kebun', 'Kebun'], ['masjid', 'Masjid'], ['sekolah', 'Sekolah'], ['villa', 'Villa'], ['hotel', 'Hotel'], ['rumah', 'Rumah tinggal'], ['pabrik', 'Pabrik']]) {
    if (lower.includes(kw)) { setField('kebutuhan', val, 'kebutuhan'); break; }
  }
  // Sumber air saat ini — hati-hati: "sumur bor" saja biasanya menyebut
  // layanannya, bukan sumber air yang sudah ada. Hanya terima bila ada
  // konteks "sudah ada / saat ini / pakai / yang lama".
  if (/sumur (lama|gali)/i.test(t)) p.sumberAir = (t.match(/sumur (lama|gali)/i) || [])[0] || '';
  else if (/sumur bor/i.test(t) && /(sudah ada|yang lama|saat ini|sekarang|pakai|punya|masih)/i.test(t)) p.sumberAir = 'Sumur bor (sudah ada)';
  else if (/pdam/i.test(lower)) p.sumberAir = 'PDAM';
  else if (/mata air/i.test(lower)) p.sumberAir = 'Mata air';
  else if (/belum ada/i.test(lower)) p.sumberAir = 'Belum ada sumber air';
  const pompa = grab(/pompa\s+([A-Za-z0-9'’ ]{2,40})/i);
  if (pompa) p.pompa = pompa;
  else if (/jet pump/i.test(lower)) p.pompa = 'Jet pump';
  else if (/submersible|sible/i.test(lower)) p.pompa = 'Submersible';
  if (/survei/i.test(t)) {
    const parsed = parseSurveyDate(t);
    if (parsed && parsed.ok) {
      mem.invalidSurveyDate = null;
      setField('jadwalSurvei', parsed.label, 'jadwal survei');
    } else if (parsed && !parsed.ok) {
      // Tanggal disebut tapi TIDAK VALID (sudah lewat / >60 hari ke depan):
      // jangan simpan tanggalnya; catat agar AI menanyakan ulang.
      mem.invalidSurveyDate = { reason: parsed.reason, raw: t.trim().slice(0, 120), at: new Date().toISOString() };
    } else {
      // Tidak ada tanggal yang bisa dipahami: JANGAN simpan teks mentah
      // sebagai jadwal survei (dulu "survei nanti saja" tersimpan sebagai
      // tanggal) — biarkan kosong supaya AI menanyakan ulang tanggalnya.
    }
  }
  if (/tanah|akses|jalan/i.test(t) && t.length > 10) {
    // Jangan berhenti di koma: "tanah keras, jalan luas bisa dilalui
    // mobil" harus tersimpan utuh (dulu terpotong jadi "tanah keras"
    // karena [^.,\n] berhenti di koma — dan menimpa nilai valid hasil
    // validateAndApplyStep).
    const ctx = t.match(/(?:tanah|akses|jalan)[^.\n]{0,200}/i);
    if (ctx) p.kondisiTanah = ctx[0].trim().slice(0, 200);
  }
  // Gabungkan alamat lengkap dari komponen bila ada.
  if (!p.alamat && (p.dusun || p.desa || p.kecamatan || p.kota)) {
    p.alamat = [p.dusun ? 'Dusun ' + p.dusun : '', p.desa ? 'Desa/Kel. ' + p.desa : '', p.kecamatan ? 'Kec. ' + p.kecamatan : '', p.kota || ''].filter(Boolean).join(', ');
  }
  return p;
}

function toTitle(s) {
  return String(s || '').toLowerCase().replace(/(^|\s|')[a-z]/g, (c) => c.toUpperCase());
}

function profileSummary(mem) {
  const p = mem.profile;
  const lines = [];
  for (const f of PROFILE_FIELDS) {
    if (p[f]) lines.push(`${f}: ${p[f]}`);
  }
  return lines.length ? lines.join('\n') : '(belum ada data formulir yang terkumpul)';
}

function formProgress(mem) {
  const filled = PROFILE_FIELDS.filter((f) => isFieldFilled(mem, f)).length;
  return { filled, total: PROFILE_FIELDS.length, fields: { ...mem.profile } };
}

// ---------- Kirim order ke admin WhatsApp ----------
// Alur: formulir lengkap (14/14) + pelanggan mengonfirmasi rangkuman
//   -> kirim SATU pesan order ke SEMUA nomor admin (Admin 1 + Admin 2)
//      via socket Baileys — satu pesan per admin, satu entri log per admin.
// Pengirim socket di-inject dari server.js (setAdminSender) supaya core/ai.js
// tidak bergantung langsung pada bots/whatsapp.js (hindari require melingkar:
// whatsapp.js sudah require core/ai.js). Bila sender belum di-inject atau
// WhatsApp belum terhubung, order diantre (adminSendStatus='pending') dan
// dikirim otomatis saat terhubung / saat adminWa disimpan (flush).
// TIDAK PERNAH memberi tahu pelanggan bila kirim admin gagal / admin kosong:
// balasan AI ke pelanggan hanya bilang data tercatat dan admin akan menghubungi.

let adminSender = null; // async (adminWa, text) => void — throw bila gagal
let adminSenderConnected = null; // () => boolean

function setAdminSender(sendFn, isConnectedFn) {
  if (typeof sendFn === 'function') adminSender = sendFn;
  if (typeof isConnectedFn === 'function') adminSenderConnected = isConnectedFn;
}

function adminWaDigits(settings) {
  const s = settings || loadSettings();
  return String(s.adminWa || '').replace(/[^0-9]/g, '');
}

// Daftar nomor WA admin (Admin 1 + Admin 2), sudah dinormalisasi
// (0 -> 62, buang spasi/dash/+), tervalidasi ^62\d{8,13}$ (10-15 digit,
// diawali 62), tanpa duplikat, maks 2. Migrasi: bila adminWas belum ada,
// adminWa lama menjadi Admin 1. Dipakai SEMUA pengiriman ke admin.
function adminWasDigits(settings) {
  const s = settings || loadSettings();
  // adminWas kosong + adminWa lama terisi = data lama (belum migrasi):
  // adminWa menjadi Admin 1. (DEFAULTS membawa adminWas: [], jadi array
  // kosong TIDAK boleh menutupi adminWa lama.)
  // POSISIONAL (B10-worker5): posisi kosong dipertahankan sebagai '' supaya
  // Admin 2 tidak bergeser menjadi Admin 1 bila Admin 1 dikosongkan
  // (mis. adminWas ["", "62821..."] -> Admin 1 kosong, Admin 2 tetap
  // "62821..."). Hanya '' di ujung yang dipangkas. Penelepon yang butuh
  // daftar nomor VALID (pengiriman) harus .filter(Boolean) sendiri.
  const rawList = (Array.isArray(s.adminWas) && s.adminWas.length) ? s.adminWas : (s.adminWa ? [s.adminWa] : []);
  const out = [];
  for (const raw of rawList.slice(0, 2)) {
    const norm = normalizeAdminWa(raw);
    if (norm === null) continue; // nomor tidak valid: lewati (data tersimpan sudah tervalidasi)
    if (norm && out.includes(norm)) { out.push(''); continue; } // duplikat: posisi jadi kosong
    out.push(norm);
  }
  while (out.length && !out[out.length - 1]) out.pop();
  return out;
}
function adminWasList(settings) { return adminWasDigits(settings); }

// Kirim satu teks ke SEMUA nomor admin (Admin 1 + Admin 2), satu pesan
// per admin, masing-masing retry 3x (backoff 1s/3s/8s seperti sebelumnya).
// Log: satu entri per admin per kirim (to/jid/kind/status/at, +error bila
// gagal). Dedup tetap per pelanggan (di pemanggil), BUKAN per admin —
// kedua admin masing-masing mendapat salinannya. Bila satu admin gagal
// dan yang lain berhasil, hanya yang gagal yang di-retry (di dalam loop
// per admin); pemanggil memutuskan status memori dari anySent/allSent.
// Bila WhatsApp putus di tengah kirim, berhenti dan kembalikan
// disconnected:true supaya pemanggil mengantre (pending) sisanya.
async function sendTextToAllAdmins(text, logBase, opts) {
  const admins = adminWasDigits(loadSettings()).filter(Boolean);
  // opts.targets: kirim HANYA ke nomor-nomor ini (kirim ulang manual ke admin
  // yang gagal; default = semua admin). Nomor di luar daftar admin diabaikan.
  const targets = (opts && Array.isArray(opts.targets) && opts.targets.length)
    ? opts.targets.filter((t) => admins.includes(t)) : admins;
  const base = logBase || {};
  const results = [];
  const sentTo = [];
  const failedTo = [];
  for (const to of targets) {
    let lastError = null;
    let sent = false;
    let disconnected = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await adminSender(to, text);
        sent = true;
        break;
      } catch (e) {
        lastError = e;
        if (typeof adminSenderConnected === 'function' && !adminSenderConnected()) { disconnected = true; break; }
        if (attempt < 2) await sleep(ADMIN_SEND_BACKOFF_MS[attempt] || 1000);
      }
    }
    if (disconnected) {
      appendAdminLog({ ...base, to, status: 'pending', error: 'WhatsApp terputus saat mengirim — antre, dikirim saat terhubung.' });
      results.push({ to, sent: false, status: 'pending', disconnected: true });
      return { admins, results, sentTo, failedTo, anySent: sentTo.length > 0, allSent: false, disconnected: true };
    }
    if (sent) {
      sentTo.push(to);
      appendAdminLog({ ...base, to, status: 'sent' });
      logger.info('ai', `${base.kind || 'pesan'} terkirim ke admin ${to}.`);
      results.push({ to, sent: true, status: 'sent' });
    } else {
      const errMsg = redact(lastError && lastError.message ? lastError.message : 'gagal mengirim').slice(0, 200);
      failedTo.push(to);
      appendAdminLog({ ...base, to, status: 'failed', error: errMsg });
      logger.warn('ai', `${base.kind || 'pesan'} GAGAL terkirim ke admin ${to} setelah 3x percobaan: ${errMsg}`);
      results.push({ to, sent: false, status: 'failed', error: errMsg });
    }
  }
  return { admins, targets, results, sentTo, failedTo, anySent: sentTo.length > 0, allSent: targets.length > 0 && failedTo.length === 0 };
}

function memoryExists(jid) {
  try { return fs.existsSync(memoryFile(jid)); } catch (e) { return false; }
}

// ----- Log pengiriman admin: data/admin-send-log.json, maks 100 entri -----
function getAdminLog() {
  const v = store.loadJson(ADMIN_LOG_FILE, []);
  return Array.isArray(v) ? v : [];
}

// W3: antrean promise untuk penulisan admin-send-log — read-modify-write
// tidak boleh saling menimpa bila beberapa pemanggil bersamaan menambah
// entri (dalam satu proses node; antar-proses tetap dibatasi satu proses).
let adminLogQueue = Promise.resolve();
function appendAdminLog(entry) {
  const item = {
    at: new Date().toISOString(),
    to: String(entry.to || ''),
    jid: String(entry.jid || ''),
    customerName: String(entry.customerName || ''),
    kind: entry.kind || 'baru',
    status: entry.status || 'pending',
  };
  if (entry.error) item.error = String(entry.error).slice(0, 200);
  adminLogQueue = adminLogQueue.then(() => {
    const log = getAdminLog();
    log.push(item);
    try { store.saveJson(ADMIN_LOG_FILE, log.slice(-100)); } catch (e) {
      logger.warn('ai', `gagal menyimpan admin-send-log: ${e.message}`);
    }
  }).catch(() => { /* satu entri gagal tidak boleh memutus antrean */ });
  return item;
}

// Hapus entri log untuk sekumpulan JID (dipakai bersih-bersih data uji).
function removeAdminLogEntries(jids) {
  const set = new Set((Array.isArray(jids) ? jids : [jids]).map((j) => String(j)));
  const keep = getAdminLog().filter((e) => !set.has(String(e.jid || '')));
  try { store.saveJson(ADMIN_LOG_FILE, keep.slice(-100)); } catch (e) { /* abaikan */ }
  return keep;
}

// ----- Pesan order admin -----
const ADMIN_FIELD_LABELS = [
  ['namaAsli', 'Nama asli'],
  ['nomorWa', 'Nomor WA'],
  ['alamat', 'Alamat lengkap'],
  ['dusun', 'Dusun'],
  ['desa', 'Desa/Kelurahan'],
  ['kecamatan', 'Kecamatan'],
  ['kota', 'Kota/Kabupaten'],
  ['titikLokasi', 'Titik lokasi'],
  ['kebutuhan', 'Kebutuhan'],
  ['kedalaman', 'Kedalaman'],
  ['sumberAir', 'Sumber air saat ini'],
  ['kondisiTanah', 'Kondisi tanah / akses jalan'],
  ['pompa', 'Pompa'],
  ['jadwalSurvei', 'Jadwal survei'],
];

function wibLabel(iso) {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '-';
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta', weekday: 'long', day: 'numeric', month: 'long',
      year: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(d) + ' WIB';
  } catch (e) { return '-'; }
}

// Titik lokasi: tampilkan link share-location bila ada di nilai
// (URL maps / koordinat lat,lon), kalau tidak tampilkan apa adanya / '-'.
function formatTitikLokasi(value) {
  const v = String(value || '').trim();
  if (!v) return '-';
  const url = v.match(/https?:\/\/[^\s\]\)]+/);
  if (url) return url[0];
  const coords = v.match(/(-?\d{1,2}\.\d+)\s*,\s*(-?\d{1,3}\.\d+)/);
  if (coords) return `https://maps.google.com/?q=${coords[1]},${coords[2]}`;
  return v;
}

// Bangun teks order admin (fungsi bersama — dipakai auto-send, kirim ulang
// manual, dan pesan test). TIDAK ADA field yang dilewati diam-diam: field
// kosong tampil '-'. kind: 'baru' | 'update' | 'test'.
function buildAdminOrderMessage(mem, kind) {
  const m = mem && mem.profile ? mem : loadMemory(mem && mem.jid ? mem.jid : mem);
  const p = m.profile || {};
  const header = kind === 'update'
    ? '🔔 UPDATE PESANAN - JASA SUMUR BOR'
    : kind === 'test'
      ? '🔔 [TEST] PESANAN BARU - JASA SUMUR BOR'
      : '🔔 PESANAN BARU - JASA SUMUR BOR';
  const lines = [header];
  if (kind === 'test') lines.push('⚠️ PESAN TEST — bukan order sungguhan, hanya uji kirim dari panel.');
  lines.push('');
  for (const [field, label] of ADMIN_FIELD_LABELS) {
    const raw = String(p[field] || '').trim();
    let val = field === 'titikLokasi' ? formatTitikLokasi(raw) : (raw || '-');
    if (field === 'titikLokasi' && m.serlok && m.serlok.link) {
      val = m.serlok.link;
      if (m.serlok.type === 'link-only') val += ' (link saja — belum Share Location live)';
    }
    lines.push(`${label}: ${val}`);
  }
  const serlok = getSerlokStatus(m);
  lines.push(`Status serlok: ${serlok.type === 'live' ? 'live (Share Location)' : serlok.type === 'link-only' ? (m.serlokConfirmedLinkOnly ? 'link-only (pelanggan konfirmasi tidak bisa share lokasi)' : 'link-only (belum dikonfirmasi)') : 'belum ada'}`);
  lines.push('');
  lines.push(`Waktu form lengkap (WIB): ${wibLabel(m.formCompletedAt || m.updatedAt)}`);
  lines.push(`JID pelanggan: ${m.jid || '-'}`);
  return lines.join('\n');
}

// ----- Deteksi konfirmasi pelanggan -----
// Benar hanya bila: (a) pesan AI sebelumnya berupa rangkuman / permintaan
// konfirmasi, dan (b) balasan pelanggan berupa persetujuan. Pesan berisi
// data baru ("Ya, alamat saya ...") BUKAN konfirmasi.
function isConfirmationMessage(text, lastAssistantText, mem) {
  // KETAT (upgrade presisi 2026-12-01): hanya jawaban EKSPLISIT
  // ("Ya, benar" / "Betul" / "Sudah benar") DAN hanya bila rangkuman baru
  // saja ditampilkan (summaryShownAt < 30 menit). Jawaban samar seperti
  // "ok" / "iya" / "lanjut" / "sip" BUKAN konfirmasi — order tidak dikirim.
  if (mem) return isExplicitConfirmation(text, mem);
  const t = String(text || '').trim().toLowerCase();
  if (!t) return false;
  if (/rangkum|ringkas|rekap|tampilkan data|bacakan|tunjukkan data/i.test(t)) return false;
  if (/^(ya[,.!]?\s*)?(sudah\s+)?(benar|betul)([,.!\s]*(semua|sudah|kak)?[,.!\s]*)$/.test(t)) return true;
  if (/^(iya|ya)[,.!]?\s*(benar|betul)\b/.test(t)) return true;
  if (/(data (ini |tersebut )?(sudah )?benar|semua (data )?benar|sudah sesuai semua|betul semua)/.test(t)) return true;
  return false;
}

// ----- Pengiriman (retry 3x, backoff 1s / 3s / 8s) -----
// Mengembalikan {ok, sent, kind, ...}. Bila admin kosong / WA putus, order
// diantre (status 'pending', queued:true) — JANGAN pernah throw ke pemanggil
// chat, dan jangan pernah beri tahu pelanggan.
async function sendAdminOrder(mem, kind, opts) {
  const m = mem && mem.profile ? mem : loadMemory(mem && mem.jid ? mem.jid : mem);
  // Chat uji TIDAK PERNAH mengirim order asli ke admin (backstop).
  if (isTestJid(m.jid)) return { ok: false, error: 'Chat uji (panel-test) tidak boleh mengirim ke admin asli. Pakai /api/ai/test (dry-run).', testBlocked: true, kind };
  const settings = loadSettings();
  const admins = adminWasDigits(settings).filter(Boolean);
  const customerName = (m.profile && m.profile.namaAsli) || m.nickname || m.pushName || String(m.jid || '').split('@')[0] || '';
  const logBase = { jid: m.jid, customerName, kind };
  const markPending = (reason, alreadySent) => {
    m.adminSendStatus = 'pending';
    m.adminPendingReason = reason;
    saveMemory(m);
    const pendingTargets = (admins.length ? admins : ['']).filter((t) => !(alreadySent || []).includes(t));
    for (const t of pendingTargets) {
      appendAdminLog({ ...logBase, to: t, status: 'pending', error: reason === 'admin-missing' ? 'Nomor WA admin belum diatur.' : 'WhatsApp belum terhubung — antre, dikirim saat terhubung.' });
    }
    return { ok: false, queued: true, reason, status: 'pending', kind };
  };
  // 1) Nomor admin belum diatur / tidak valid: antre, jangan crash.
  if (!admins.length) {
    if (m.adminSendStatus !== 'pending') {
      markPending('admin-missing');
      logger.warn('ai', `order ${m.jid} diantre (pending): nomor WA admin belum diatur.`);
    }
    return { ok: false, queued: true, reason: 'admin-missing', status: 'pending', kind };
  }
  // 2) WhatsApp belum terhubung / sender belum siap: antre (flush saat reconnect).
  if (typeof adminSender !== 'function' || (typeof adminSenderConnected === 'function' && !adminSenderConnected())) {
    if (m.adminSendStatus !== 'pending' || m.adminPendingReason !== 'disconnected') {
      markPending('disconnected');
      logger.warn('ai', `order ${m.jid} diantre (pending): WhatsApp belum terhubung.`);
    }
    return { ok: false, queued: true, reason: 'disconnected', status: 'pending', kind };
  }
  const text = buildAdminOrderMessage(m, kind);
  const r = await sendTextToAllAdmins(text, logBase, opts && opts.targets ? { targets: opts.targets } : undefined);
  // Putus di tengah kirim -> antre sisanya, jangan habiskan retry percuma.
  // sendTextToAllAdmins sudah mencatat 'pending' untuk admin yang putus —
  // jangan dicatat dua kali oleh markPending.
  if (r.disconnected) {
    markPending('disconnected', [...r.sentTo, ...r.results.filter((x) => x.disconnected).map((x) => x.to)]);
    return { ok: false, queued: true, reason: 'disconnected', status: 'pending', kind, sentTo: r.sentTo };
  }
  // Semua admin gagal setelah 3x percobaan masing-masing.
  if (!r.anySent) {
    const errMsg = (r.results.find((x) => x.error) || {}).error || 'gagal mengirim';
    m.adminSendStatus = 'failed';
    m.adminSendError = errMsg;
    m.adminPendingReason = null;
    saveMemory(m);
    return { ok: false, sent: false, kind, status: 'failed', error: errMsg, results: r.results, sentTo: r.sentTo, failedTo: r.failedTo };
  }
  // Minimal satu admin menerima: order tercatat terkirim. Bila sebagian
  // gagal, catat di adminSendError + kembalikan partial:true supaya panel
  // / kirim ulang manual tahu ada admin yang belum menerima.
  m.adminSentAt = new Date().toISOString();
  m.adminSendStatus = 'sent';
  m.adminEverSent = true;
  m.adminSendKind = kind;
  // Akumulasi (bukan timpa): kirim ulang manual ke admin yang gagal harus
  // menambah daftar penerima tanpa menghapus admin yang sudah menerima.
  m.adminSentTo = Array.from(new Set([...(Array.isArray(m.adminSentTo) ? m.adminSentTo : []), ...r.sentTo]));
  m.adminSendError = r.allSent ? null : ('Sebagian admin gagal menerima order: ' + r.failedTo.join(', ') + ' — kirim ulang manual untuk mencoba lagi.');
  m.adminPendingReason = null;
  saveMemory(m);
  return { ok: true, sent: true, kind, to: r.sentTo[0], tos: r.sentTo, sentTo: r.sentTo, failedTo: r.failedTo, partial: !r.allSent, results: r.results };
}

// Dipanggil di akhir generateReply: bila formulir 14/14 DAN pelanggan
// mengonfirmasi rangkuman, kirim order SATU KALI. Bila sudah pernah terkirim
// dan tidak ada perubahan data sejak itu, JANGAN kirim ulang. Bila ada
// perubahan data lalu konfirmasi ulang, kirim SATU 'update'.
async function maybeSendAdminOrderOnConfirm(mem, userText, lastAssistantText, opts, preconfirmed) {
  // Order HANYA bila: semua 14 field valid + serlok live / link-only
  // terkonfirmasi + konfirmasi eksplisit atas rangkuman yang baru ditampilkan.
  if (!formComplete(mem)) return null;
  // B5: konfirmasi harus dinilai dari flag SEBELUM balasan AI turn ini —
  // pemanggil (generateReply) menghitungnya sebelum blok penanda rangkuman
  // pasca-AI dan mengopernya sebagai preconfirmed. Tanpa ini, "Sudah benar"
  // yang dikirim SEBELUM rangkuman baru ditampilkan ikut terkonfirmasi oleh
  // flag yang baru disetel di turn yang sama (order prematur atas rangkuman
  // yang belum dilihat pelanggan).
  const confirmed = (typeof preconfirmed === 'boolean') ? preconfirmed : isConfirmationMessage(userText, lastAssistantText, mem);
  if (!confirmed) return null;
  const everSent = mem.adminEverSent === true || mem.adminSendStatus === 'sent';
  const changedSinceSent = !!(mem.lastChange && mem.lastChange.at && mem.adminSentAt
    && mem.lastChange.at > mem.adminSentAt);
  if (everSent && !changedSinceSent) return { ok: true, skipped: 'already-sent' };
  const kind = everSent ? 'update' : 'baru';
  // Mode uji: JANGAN kirim apa pun — kembalikan dry-run preview (teks order
  // + daftar admin yang AKAN menerima) tanpa menyentuh WhatsApp / admin log.
  if (opts && opts.testMode) {
    return { ok: true, sent: false, dryRun: true, kind, wouldSendTo: adminWasDigits(loadSettings()).filter(Boolean), preview: buildAdminOrderMessage(mem, kind) };
  }
  return sendAdminOrder(mem, kind);
}

// Kirim semua order lengkap yang masih 'pending' — SEKALI tiap order.
// Dipakai saat WhatsApp reconnect dan saat nomor admin baru disimpan.
// Order 'failed' TIDAK ikut (kirim ulang manual lewat panel).
let flushingAdmin = false;
async function flushPendingAdminOrders() {
  if (flushingAdmin) return { ok: true, flushed: 0, skipped: 'already-flushing', results: [] };
  flushingAdmin = true;
  try {
    const results = [];
    let files = [];
    try {
      if (!fs.existsSync(MEMORY_DIR)) return { ok: true, flushed: 0, results };
      files = fs.readdirSync(MEMORY_DIR).filter((f) => f.endsWith('.json'));
    } catch (e) { return { ok: true, flushed: 0, results }; }
    for (const file of files) {
      let raw = null;
      try { raw = JSON.parse(fs.readFileSync(path.join(MEMORY_DIR, file), 'utf8')); } catch (e) { continue; }
      if (!raw || typeof raw !== 'object' || !raw.jid) continue;
      if (isTestJid(raw.jid)) continue; // chat uji TIDAK PERNAH di-flush ke admin asli
      if (raw.adminSendStatus !== 'pending' && raw.complaintPending !== true) continue;
      if (raw.adminSendStatus !== 'pending') {
        // Hanya keluhan pending di chat ini: lewati gate order, flush di bawah.
      } else if (!formComplete(raw)) {
        continue; // hanya order lengkap (14 field + serlok) yang di-flush
      }
      const kind = raw.adminEverSent === true ? 'update' : 'baru';
      if (raw.adminSendStatus === 'pending') {
        try {
          const r = await sendAdminOrder(raw, kind);
          results.push({ jid: raw.jid, sent: !!(r && r.sent), kind, status: (r && (r.status || (r.sent ? 'sent' : 'failed'))) || 'failed' });
        } catch (e) {
          results.push({ jid: raw.jid, sent: false, kind, status: 'failed', error: redact(String(e && e.message ? e.message : e)).slice(0, 200) });
        }
      }
      // Keluhan yang antre (admin kosong / WA putus) ikut ter-flush SEKALI.
      if (raw.complaintPending === true && raw.complaintText) {
        try {
          const rc = await sendComplaintToAdmin(raw, raw.complaintText, { force: true });
          results.push({ jid: raw.jid, sent: !!(rc && rc.sent), kind: 'KELUHAN', status: (rc && (rc.status || (rc.sent ? 'sent' : 'failed'))) || 'failed' });
        } catch (e) {
          results.push({ jid: raw.jid, sent: false, kind: 'KELUHAN', status: 'failed', error: redact(String(e && e.message ? e.message : e)).slice(0, 200) });
        }
      }
    }
    const flushed = results.filter((r) => r.sent).length;
    if (flushed) logger.info('ai', `flush pesanan pending: ${flushed} terkirim ke admin.`);
    return { ok: true, flushed, results };
  } finally {
    flushingAdmin = false;
  }
}

// Pesan order TEST ke SEMUA nomor admin tersimpan (format order asli +
// label TEST). Satu pesan per admin, satu entri log per admin.
async function sendAdminTest() {
  const settings = loadSettings();
  const admins = adminWasDigits(settings).filter(Boolean);
  if (!admins.length) {
    return { ok: false, status: 400, error: 'Nomor WA admin belum diatur atau tidak valid. Isi nomor WA admin di pengaturan AI dulu (contoh 6281234567890).' };
  }
  if (typeof adminSenderConnected === 'function' && !adminSenderConnected()) {
    return { ok: false, status: 409, error: 'WhatsApp belum terhubung. Pesan test tidak dikirim.' };
  }
  if (typeof adminSender !== 'function') {
    return { ok: false, status: 409, error: 'Pengirim WhatsApp belum siap. Coba lagi sebentar lagi.' };
  }
  const testMem = {
    jid: 'test',
    pushName: 'TEST',
    nickname: '',
    profile: {
      namaAsli: 'TEST — Budi Santoso',
      nomorWa: '6281234567890',
      alamat: 'Jl. Test No. 1, Dusun Krajan, Desa Tumpang, Kec. Tumpang, Kab. Malang',
      dusun: 'Krajan',
      desa: 'Tumpang',
      kecamatan: 'Tumpang',
      kota: 'Kab. Malang',
      titikLokasi: 'https://maps.google.com/?q=-7.9826,112.6258',
      kebutuhan: 'Rumah tinggal',
      kedalaman: '30 meter',
      sumberAir: 'PDAM',
      kondisiTanah: 'Tanah keras, akses jalan luas bisa dilalui mobil',
      pompa: 'Submersible',
      jadwalSurvei: 'Sabtu, 5 Desember 2026',
    },
    formCompletedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const text = buildAdminOrderMessage(testMem, 'test');
  const r = await sendTextToAllAdmins(text, { jid: 'test', customerName: 'TEST', kind: 'test' });
  if (r.disconnected) {
    return { ok: false, status: 409, error: 'WhatsApp terputus saat mengirim pesan test.' };
  }
  if (!r.anySent) {
    const errMsg = (r.results.find((x) => x.error) || {}).error || 'gagal mengirim';
    return { ok: false, status: 502, error: 'Gagal mengirim pesan test ke admin setelah 3x percobaan: ' + errMsg, results: r.results };
  }
  return { ok: true, sent: true, to: r.sentTo[0], tos: r.sentTo, sentTo: r.sentTo, failedTo: r.failedTo, partial: !r.allSent, kind: 'test', results: r.results };
}

// Kirim ulang manual satu order ke admin (route POST /api/ai/chats/:jid/send-admin).
// Boleh bila formulir 14/14 ATAU adminSendStatus pending/failed. kind 'update'
// bila order ini sudah pernah terkirim sebelumnya.
async function sendAdminOrderManual(jid) {
  if (isTestJid(jid)) return { ok: false, status: 400, error: 'Chat uji (panel-test) tidak boleh dikirim ke admin asli — pakai /api/ai/test (dry-run).' };
  if (!memoryExists(jid)) return { ok: false, notFound: true, error: 'Memori tidak ditemukan.' };
  const mem = loadMemory(jid);
  const filled = PROFILE_FIELDS.filter((f) => isFieldFilled(mem, f)).length;
  const resumable = mem.adminSendStatus === 'pending' || mem.adminSendStatus === 'failed';
  if (!formComplete(mem) && !resumable) {
    return { ok: false, status: 400, error: `Formulir belum lengkap (${filled}/14) dan belum pernah dikirim ke admin. Lengkapi dulu formulirnya.` };
  }
  const kind = (mem.adminEverSent === true || mem.adminSendStatus === 'sent') ? 'update' : 'baru';
  // Kirim ulang manual HANYA ke admin yang belum menerima: admin yang sudah
  // menerima (mem.adminSentTo, dari kirim sebelumnya) TIDAK dikirimi duplikat.
  // Bila adminSentTo kosong (data lama / semua gagal), fallback ke semua admin.
  const allAdmins = adminWasDigits(loadSettings()).filter(Boolean);
  const alreadySentTo = Array.isArray(mem.adminSentTo) ? mem.adminSentTo : [];
  const failedAdmins = allAdmins.filter((a) => !alreadySentTo.includes(a));
  const targets = (mem.adminSendStatus === 'sent' && alreadySentTo.length && failedAdmins.length) ? failedAdmins : null;
  const r = await sendAdminOrder(mem, kind, targets ? { targets } : undefined);
  if (r.queued) {
    const reason = r.reason === 'admin-missing'
      ? 'Nomor WA admin belum diatur. Order tetap antre (pending) dan akan dikirim otomatis setelah nomor admin disimpan.'
      : 'WhatsApp belum terhubung. Order tetap antre (pending) dan akan dikirim otomatis saat terhubung.';
    return { ok: false, status: 409, error: reason, kind: r.kind };
  }
  if (!r.sent) {
    return { ok: false, status: 502, error: 'Gagal mengirim ke admin setelah 3x percobaan: ' + (r.error || 'tidak diketahui'), kind: r.kind };
  }
  return { ok: true, sent: true, kind: r.kind, to: r.to, tos: r.tos, sentTo: r.sentTo, failedTo: r.failedTo, partial: !!r.partial, results: r.results };
}

// ---------- Panggilan AI ----------

function aiConfig() {
  return {
    baseUrl: (process.env.AI_BASE_URL || '').replace(/\/$/, ''),
    model: process.env.AI_MODEL || '',
    apiKey: process.env.AI_API_KEY || '',
  };
}

function isConfigured() {
  const c = aiConfig();
  return !!(c.baseUrl && c.model && c.apiKey);
}

// ---------- Health check AI ----------
// GET /v1/models (fallback: satu chat completion mini bila /models 404).
// Hasil di-cache maks 60 detik. TIDAK PERNAH mengembalikan API key.
let healthCache = { at: 0, result: null };
async function checkAiHealth(force) {
  const now = Date.now();
  if (!force && healthCache.result && now - healthCache.at < HEALTH_CACHE_MS) return healthCache.result;
  const cfg = aiConfig();
  const result = {
    ok: false,
    configured: isConfigured(),
    latencyMs: null,
    lastCheckedAt: new Date().toISOString(),
    model: cfg.model || '',
    attempts: 1, // 2 bila probe pertama dibatalkan timeout lalu di-retry sekali
  };
  if (!result.configured) {
    healthCache = { at: now, result };
    return result;
  }
  const started = Date.now();
  // Satu probe: GET /models (fallback chat completion mini bila 404).
  // Kembalikan {ok, error, aborted} — aborted=true hanya bila fetch dibatalkan
  // timeout (endpoint lambat sesaat), BUKAN untuk HTTP error.
  async function probeOnce() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HEALTH_TIMEOUT_MS);
    try {
      const res = await fetch(cfg.baseUrl + '/models', {
        headers: { Authorization: 'Bearer ' + cfg.apiKey },
        signal: ctrl.signal,
      });
      if (res.ok) return { ok: true, aborted: false, error: null };
      if (res.status === 404) {
        const ctrl2 = new AbortController();
        const timer2 = setTimeout(() => ctrl2.abort(), HEALTH_TIMEOUT_MS);
        try {
          const res2 = await fetch(cfg.baseUrl + '/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
            body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, temperature: 0 }),
            signal: ctrl2.signal,
          });
          if (res2.ok) return { ok: true, aborted: false, error: null };
          return { ok: false, aborted: false, error: `HTTP ${res2.status}` };
        } catch (e2) {
          const m2 = e2 && e2.message ? e2.message : String(e2);
          return { ok: false, aborted: (e2 && e2.name === 'AbortError') || /aborted/i.test(m2), error: redact(m2).slice(0, 200) };
        } finally { clearTimeout(timer2); }
      }
      return { ok: false, aborted: false, error: `HTTP ${res.status}` };
    } catch (e) {
      const m = e && e.message ? e.message : String(e);
      return { ok: false, aborted: (e && e.name === 'AbortError') || /aborted/i.test(m), error: redact(m).slice(0, 200) };
    } finally { clearTimeout(timer); }
  }
  let probe = await probeOnce();
  // Retry SEKALI hanya bila probe dibatalkan timeout (endpoint lambat sesaat,
  // sudah terbukti terjadi dari VPS). HTTP error (401/404/5xx) adalah kegagalan
  // nyata dan TIDAK di-retry — retry tidak boleh menyembunyikan kegagalan.
  if (!probe.ok && probe.aborted) {
    await sleep(1000);
    result.attempts = 2;
    probe = await probeOnce();
  }
  result.latencyMs = Date.now() - started;
  if (probe.ok) {
    result.ok = true;
  } else {
    result.error = probe.error;
    // Kegagalan akhir TERCATAT lewat logger (terlihat di /api/logs + app.log).
    logger.warn('ai', `health check AI gagal (${result.attempts}x percobaan, ${result.latencyMs} ms): ${String(probe.error || '').slice(0, 200)}`);
  }
  healthCache = { at: now, result };
  return result;
}

// Hasil health terakhir (cache) — untuk respons settings tanpa panggil API.
function getCachedHealth() {
  return healthCache.result;
}

// ---------- Rate limiting & dedup (in-memory) ----------
// Rate limit: maks 10 panggilan AI per chat per 5 menit (umum) / 30 per
// 5 menit (alur formulir). B1: counter DIPISAH per kelas (form vs umum)
// memakai kunci jid::kelas — satu counter bersama membuat pengecualian
// form 30/5 menit tidak ada artinya (10 pertanyaan umum menghabiskan
// jatah jawaban form juga).
const rateLimitMap = new Map(); // `${jid}::form|general` -> {windowStart, count}
function checkRateLimit(jid, max, kind) {
  const now = Date.now();
  const limit = (typeof max === 'number' && max > 0) ? max : RATE_LIMIT_MAX;
  const key = String(jid) + '::' + (kind === 'form' ? 'form' : 'general');
  let entry = rateLimitMap.get(key);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    entry = { windowStart: now, count: 0 };
    rateLimitMap.set(key, entry);
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

// Dedup: jid + teks pesan sama dalam 60 detik -> pakai balasan tersimpan.
const dedupMap = new Map(); // jid -> {text, reply, source, time}
function getDedup(jid, text) {
  const e = dedupMap.get(jid);
  if (e && e.text === text && Date.now() - e.time < DEDUP_WINDOW_MS) return e;
  return null;
}
function setDedup(jid, text, reply, source) {
  dedupMap.set(jid, { text, reply, source, time: Date.now() });
  if (dedupMap.size > 500) {
    const first = dedupMap.keys().next().value;
    dedupMap.delete(first);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Hapus nilai key dari teks apa pun sebelum dicatat/dikembalikan.
function redact(text) {
  let out = String(text == null ? '' : text);
  const key = process.env.AI_API_KEY || '';
  if (key && key.length >= 8) out = out.split(key).join('[REDACTED]');
  return out;
}

async function callAi(messages, temperature) {
  const cfg = aiConfig();
  if (!cfg.baseUrl || !cfg.model || !cfg.apiKey) {
    throw new Error('AI belum dikonfigurasi (AI_BASE_URL / AI_MODEL / AI_API_KEY belum lengkap di .env).');
  }
  const url = cfg.baseUrl + '/chat/completions';
  const body = { model: cfg.model, messages, temperature: temperature ?? 0.8 };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.apiKey },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`AI API HTTP ${res.status}: ${redact(text).slice(0, 300)}`);
    }
    let data;
    try { data = JSON.parse(text); } catch (e) { throw new Error('Respons AI bukan JSON yang valid.'); }
    const reply = data && data.choices && data.choices[0] && data.choices[0].message
      && typeof data.choices[0].message.content === 'string'
      ? data.choices[0].message.content.trim() : '';
    if (!reply) throw new Error('Respons AI kosong.');
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

// Pesan fallback bila AI gagal setelah retry — sopan, tanpa janji harga.
function fallbackReply(settings) {
  const admin = settings.adminWa
    ? `Silakan chat admin kami di https://wa.me/${settings.adminWa} ya kak.`
    : 'Admin kami akan segera menghubungi kakak.';
  return `Mohon maaf kak, sistem kami sedang sibuk sebentar 🙏 Boleh diulang pesannya beberapa saat lagi? ${admin}`;
}

// Lindungi URL dengan placeholder SEBELUM pemisah kalimat (B6/B7): '?' di
// dalam link Maps (?q=lat,lng) tidak boleh membelah kalimat, dan pengecualian
// harga hanya berlaku untuk token link itu sendiri, bukan seluruh kalimat.
function protectUrls(text) {
  const urls = [];
  const out = String(text || '').replace(/https?:\/\/[^\s)\]"']+/g, (u) => {
    urls.push(u);
    return `\uE001${urls.length - 1}\uE002`;
  });
  return { text: out, urls };
}
function restoreUrls(text, urls) {
  // URL yang sempat melewati perlindungan desimal (stripPriceFigures)
  // membawa \uE000 sebagai pengganti '.' — kembalikan ke '.' di sini.
  return String(text || '').replace(/\uE001(\d+)\uE002/g, (_, i) => (urls[+i] || '').replace(/\uE000/g, '.'));
}
function stripUrlPlaceholders(text) {
  return String(text || '').replace(/\uE001\d+\uE002/g, ' ');
}

// Pengaman harga deterministik (bukan hanya prompt): hapus kalimat yang
// menyebut angka harga dari balasan AI. Kalimat berisi link (serlok) tidak
// pernah dihapus — koordinat bukan harga.
// B6: pola diperluas — sebelumnya lolos: angka polos setelah kata harga
// ("Biaya 500000"), "jt" ("2,5 jt", "1.5jt"), "IDR 750000", dan
// angka-terbilang ("lima juta rupiah"). \uE000 = titik desimal yang sudah
// dilindungi (lihat stripPriceFigures).
const PRICE_FIGURE_RE = /(Rp\.?\s*[\d\uE000]+)|(\bIDR\s*[\d\uE000]+)|(\b[\d\uE000][\d\uE000,]*\s*(jt|juta|ribu|rb|rupiah)\b)|(\b(harga|biaya|tarif|ongkos)(nya)?\b[^.\n\uE000]{0,80}\b[\d\uE000][\d\uE000,]{3,}\b)|(\b(satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan|sepuluh|sebelas)\s+(juta|ribu|ratus)\b)/i;
function stripPriceFigures(reply, mem) {
  // Lindungi titik di dalam angka (Rp 100.000, koordinat 7.9826) supaya
  // pemisah kalimat tidak membelah angka ribuan/desimal — kalau terbelah,
  // sisa "000 ..." lolos dari filter.
  const decimalProtected = String(reply || '').replace(/(\d)\.(\d)/g, '$1\uE000$2');
  const { text: protectedText, urls } = protectUrls(decimalProtected);
  const sentences = protectedText.match(/[^.!?\n]+[.!?\n]*/g) || [];
  const restore = (s) => restoreUrls(s.replace(/\uE000/g, '.'), urls);
  // Uji harga pada kalimat TANPA token link (link dikecualikan, bukan
  // seluruh kalimat — kalimat berisi link + harga tetap dibuang).
  const kept = sentences.filter((s) => !PRICE_FIGURE_RE.test(stripUrlPlaceholders(s))).map(restore);
  let out = kept.join('').replace(/\n{3,}/g, '\n\n').trim();
  if (!out) {
    const step = currentFormStep(mem);
    out = 'Untuk biayanya kak, harga tergantung hasil survei lokasi dan kondisi tanah, jadi belum bisa kami sebutkan angkanya di sini. '
      + (step && FORM_QUESTIONS[step] ? FORM_QUESTIONS[step] : 'Boleh lanjut lengkapi datanya dulu ya kak, nanti admin yang menjelaskan setelah survei.');
  }
  return out;
}

// B7: penegakan SATU pertanyaan per balasan di sisi server (bukan cuma
// prompt). Dijalankan setelah stripPriceFigures, sebelum setDedup.
// Aturan: 0 pertanyaan + ada langkah form -> tambahkan pertanyaan langkah
// saat ini; >1 pertanyaan -> pertahankan pertanyaan langkah saat ini (+
// maksimal 1 gema penolakan bila ada), buang pertanyaan lain, kalimat
// non-pertanyaan dipertahankan. TIDAK pernah memanggil ulang AI.
function enforceOneQuestion(reply, mem) {
  const step = currentFormStep(mem);
  const stepQ = step ? FORM_QUESTIONS[step] : null;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const stepNorm = stepQ ? norm(stepQ) : '';
  const isStepQuestion = (q) => {
    if (!stepNorm) return false;
    const n = norm(q);
    return !!n && (n === stepNorm || n.includes(stepNorm) || stepNorm.includes(n));
  };
  // Gema penolakan: pertanyaan yang mengulang nilai yang ditolak / saran
  // dari alasan penolakan terakhir (mis. "Maksud kakak 'Tumpang'?").
  const vr = mem && mem.lastValidationRejection ? mem.lastValidationRejection : null;
  const rawRej = vr && vr.raw ? String(vr.raw).trim() : '';
  const quoted = vr && vr.reason ? [...String(vr.reason).matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter(Boolean) : [];
  const isRejectionEcho = (q) => {
    const l = String(q || '').toLowerCase();
    if (rawRej && rawRej.length >= 2 && l.includes(rawRej.toLowerCase())) return true;
    return quoted.some((s) => s && l.includes(String(s).toLowerCase()));
  };
  const { text: prot, urls } = protectUrls(String(reply || ''));
  const parts = prot.match(/[^.!?\n]+[.!?\n]*/g) || [];
  const isQuestionPart = (p) => p.trimEnd().endsWith('?');
  const questions = parts.map((p, i) => ({ p, i })).filter((x) => isQuestionPart(x.p));
  const finish = (keptParts) => restoreUrls(keptParts.join(''), urls).replace(/\n{3,}/g, '\n\n').trim();
  if (questions.length === 0) {
    if (!stepQ) return reply;
    const out = finish(parts) + ' ' + stepQ;
    logger.info('ai', `filter satu pertanyaan (${mem && mem.jid ? mem.jid : '?'}): balasan tanpa pertanyaan, ditambahkan pertanyaan langkah ${step}.`);
    return out;
  }
  if (questions.length === 1) return reply;
  const keepStep = questions.find((x) => isStepQuestion(x.p)) || null;
  const keepEcho = questions.find((x) => x !== keepStep && isRejectionEcho(x.p)) || null;
  const keepIdx = new Set([keepStep, keepEcho].filter(Boolean).map((x) => x.i));
  const kept = parts.filter((_, i) => !questions.some((q) => q.i === i) || keepIdx.has(i));
  let out = finish(kept);
  if (!keepStep && stepQ) out = (out ? out + ' ' : '') + stepQ;
  logger.info('ai', `filter satu pertanyaan (${mem && mem.jid ? mem.jid : '?'}): ${questions.length} pertanyaan -> ${keepStep ? 1 : 0} pertanyaan langkah${keepEcho ? ' + 1 gema penolakan' : ''} dipertahankan.`);
  return out;
}

function buildContextBlock(settings, mem, userText) {
  const lines = [];
  lines.push(`Nama AI kamu: ${settings.aiName}.`);
  lines.push(`Gaya bicara: ${settings.tone || 'ramah dan sopan'}.`);
  lines.push(`Sapaan: ${settings.greeting || ''}`);
  if (settings.adminWa) lines.push(`Nomor WA admin: ${settings.adminWa} (arahkan pelanggan ke https://wa.me/${settings.adminWa} bila perlu).`);
  else lines.push('Nomor WA admin belum diatur — katakan admin akan menghubungi pelanggan.');
  lines.push('');
  lines.push(areasContextBlock(userText));
  lines.push('');
  // Nama panggilan vs nama asli — jangan pernah samakan keduanya.
  if (mem.nickname && !mem.profile.namaAsli) {
    lines.push(`nama panggilan: ${mem.nickname}, nama asli: belum diketahui (masih perlu ditanyakan nama lengkapnya).`);
  } else if (mem.nickname && mem.profile.namaAsli) {
    lines.push(`nama panggilan: ${mem.nickname}, nama asli: ${mem.profile.namaAsli}.`);
  }
  lines.push(`DATA PELANGGAN YANG SUDAH TERKUMPUL (jangan tanyakan lagi yang sudah ada):\n${profileSummary(mem)}`);
  const answered = PROFILE_FIELDS.filter((f) => isFieldFilled(mem, f));
  lines.push(`Pertanyaan yang sudah dijawab: ${answered.length ? answered.join(', ') : '(belum ada)'}.`);
  // --- Konteks presisi (selalu ditempel — berlaku apa pun isi systemPrompt tersimpan) ---
  const stepNow = currentFormStep(mem);
  const serlokNow = getSerlokStatus(mem);
  lines.push('');
  lines.push(`LANGKAH FORMULIR SAAT INI: ${stepNow ? `${stepNow} (${FORM_LABELS[stepNow] || stepNow})` : 'SELESAI (semua 14 field valid)'}.`);
  if (stepNow) lines.push(`PERTANYAAN SAAT INI (ajukan PERSIS pertanyaan ini, dan HANYA pertanyaan ini, SATU saja dalam balasanmu): ${FORM_QUESTIONS[stepNow] || ''}`);
  else lines.push('FORMULIR LENGKAP: tampilkan RINGKASAN LENGKAP semua 14 field + link serlok, lalu tanyakan persis: "Apakah data ini sudah benar?" Jangan kirim order sendiri — backend yang mengirim setelah pelanggan menjawab "Ya, benar".');
  // B4: frasa konfirmasi yang SAH (sistem hanya menghitung ini) — supaya AI
  // tidak menjanjikan konfirmasi dari jawaban lain ("ok"/"iya" bukan konfirmasi).
  lines.push('KONFIRMASI YANG SAH (hanya jawaban ini yang dihitung sistem sebagai persetujuan atas rangkuman): "Ya, benar", "Betul", "Sudah benar", "Ya, sudah benar", "Benar". Jawaban samar seperti "ok", "iya", "lanjut", "sip" BUKAN konfirmasi — tampilkan lagi ringkasannya dan tanyakan ulang.');
  // B17: rangkuman harus menyalin nilai TERSIMPAN verbatim (bukan ketikan mentah pelanggan).
  lines.push(`RINGKASAN DATA: bila menampilkan rangkuman, salin NILAI TERSIMPAN di atas VERBATIM (persis apa adanya) — terutama nomor WA tersimpan "${mem.profile.nomorWa || '-'}" (bukan versi ketikan pelanggan) dan link titik lokasi/serlok tersimpan. Jangan tulis ulang dari ketikan pelanggan atau dari ingatanmu.`);
  lines.push(`STATUS FORMULIR: ${mem.formState || 'idle'} (idle=belum mulai, collecting=mengisi, confirming=menunggu konfirmasi rangkuman, done=order terkirim, complaint=baru ada keluhan).`);
  lines.push(`INTENT PESAN TERAKHIR PELANGGAN: ${mem.lastIntent || 'OTHER'}. Aturan per intent: COMPLAINT=tanggapi empatik + minta detail, jangan janji apa pun; GENERAL_QUESTION=jawab dulu dengan singkat lalu lanjutkan pertanyaan form pada langkah yang sama (jangan ulang dari awal); CORRECTION=terima perubahan, konfirmasi nilai baru, lanjut di langkah yang sama; OUT_OF_AREA=tolak sopan, cakupan hanya Malang Raya; CONFIRMATION=hanya sah bila rangkuman baru ditampilkan + jawaban eksplisit; GREETING=sapa singkat lalu lanjut ke pertanyaan saat ini; FORM_ANSWER=jawaban untuk langkah saat ini.`);
  if (mem.lastValidationRejection && mem.lastValidationRejection.field) {
    const vr = mem.lastValidationRejection;
    lines.push(`PENOLAKAN VALIDASI TERAKHIR (jawaban pelanggan DITOLAK, field "${vr.field}" TETAP KOSONG — jangan simpan jawaban itu): ${vr.reason} Jawaban yang ditolak: "${vr.raw || ''}". Sampaikan alasan ini dengan kata-katamu sendiri + contoh jawaban benar, lalu tanyakan pertanyaan yang SAMA lagi.`);
  }
  if (serlokNow.type === 'live') {
    lines.push(`SERLOK: LIVE — pelanggan sudah kirim Share Location: ${serlokNow.link}. Konfirmasi link ini ke pelanggan dan jangan minta serlok lagi.`);
  } else if (serlokNow.type === 'link-only') {
    lines.push(`SERLOK: LINK-ONLY (belum live) — link: ${serlokNow.link}. ${mem.serlokConfirmedLinkOnly ? 'Pelanggan sudah mengonfirmasi tidak bisa Share Location — link ini diterima sebagai alternatif terakhir, jangan minta serlok lagi.' : 'Minta Share Location live sekali lagi; bila pelanggan bilang tidak bisa, terima link ini sebagai alternatif terakhir.'}`);
  } else {
    lines.push('SERLOK: BELUM ADA — pelanggan belum kirim Share Location. Alamat ketikan saja TIDAK dihitung sebagai titik lokasi. Minta Share Location live (atau link Google Maps sebagai alternatif).');
  }
  const adminState = mem.adminSendStatus === 'sent' ? 'TERKIRIM' : mem.adminSendStatus === 'pending' ? 'ANTRE (pending — belum terkirim)' : 'BELUM TERKIRIM';
  lines.push(`STATUS KIRIM KE ADMIN: ${adminState}. ${mem.adminSendStatus === 'sent' ? 'Order ini SUDAH diteruskan ke admin — boleh katakan sudah diteruskan.' : 'JANGAN PERNAH bilang data sudah diteruskan/dikirim ke admin. Katakan data sudah dicatat lengkap dan akan diteruskan ke admin.'}`);
  if (mem.hasComplaint) {
    lines.push(`KELUHAN: pelanggan ini pernah mengeluh ("${String(mem.complaintText || '').slice(0, 120)}"). ${mem.complaintSentAt ? `Keluhan sudah diteruskan ke admin pada ${mem.complaintSentAt}.` : 'Keluhan masih antre (belum terkirim ke admin).'} Tanggapi dengan empati, jangan janjikan perbaikan gratis / garansi / harga.`);
  }
  if (mem.lastChange && mem.lastChange.field && mem.lastChange.value) {
    lines.push(`PERUBAHAN TERAKHIR: ${mem.lastChange.label || mem.lastChange.field} diubah menjadi ${mem.lastChange.value} — konfirmasi perubahan ini ke pelanggan dan pakai nilai baru ini.`);
  }
  if (mem.invalidSurveyDate && mem.invalidSurveyDate.reason) {
    const why = mem.invalidSurveyDate.reason === 'past'
      ? 'tanggal yang diberikan sudah lewat'
      : mem.invalidSurveyDate.reason === 'invalid-date'
        ? 'tanggal yang diberikan tidak ada di kalender (misalnya 31 Februari)'
        : 'tanggal yang diberikan lebih dari 60 hari ke depan';
    lines.push(`TANGGAL SURVEI TIDAK VALID: pelanggan memberi ${why} ("${mem.invalidSurveyDate.raw || ''}") — JANGAN terima tanggal itu, minta tanggal lain yang valid (hari ini s.d. 60 hari ke depan, WIB).`);
  }
  if (mem.summary) lines.push(`RINGKASAN PERCAKAPAN SEBELUMNYA:\n${mem.summary}`);
  lines.push('');
  lines.push(`Waktu sekarang (WIB): ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })}.`);
  return lines.join('\n');
}

// ---------- API utama ----------

// B2: antrean per-JID — generateReply untuk satu chat TIDAK PERNAH berjalan
// paralel (dulu dua pesan bersamaan saling menimpa memori: load -> AI ->
// save yang kedua membuang pesan pertama). Setiap JID punya rantai promise
// sendiri; JID berbeda tetap paralel.
const replyQueues = new Map(); // jid -> Promise (ujung rantai antrean)
function runSerialized(jid, fn) {
  const prev = replyQueues.get(String(jid)) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  replyQueues.set(String(jid), run);
  const cleanup = () => { if (replyQueues.get(String(jid)) === run) replyQueues.delete(String(jid)); };
  run.then(cleanup, cleanup);
  return run;
}

// Balas satu pesan pelanggan. Mengembalikan {reply, source, error?}.
// source: 'ai' | 'fallback' | 'disabled' | 'config-error' | 'rate-limited' | 'dedup'
// opts (opsional): {location:{lat,lng,address}} — HANYA dari pesan lokasi
// WhatsApp asli atau injeksi test (testChat); TIDAK PERNAH dari teks pelanggan.
async function generateReply(jid, text, pushName, opts) {
  return runSerialized(jid, () => generateReplyInner(jid, text, pushName, opts));
}

async function generateReplyInner(jid, text, pushName, opts) {
  const settings = loadSettings();
  // Mode uji (/api/ai/test via testChat): TIDAK PERNAH mengirim WhatsApp
  // asli ke admin (order/keluhan/test/flush) dan TIDAK PERNAH menulis
  // admin-send-log — hanya dry-run preview (wouldSendTo + preview).
  const TEST_MODE = !!(opts && opts.testMode);
  if (!settings.enabled) return { reply: '', source: 'disabled' };
  if (!isConfigured()) {
    return { reply: fallbackReply(settings), source: 'config-error', error: 'AI belum dikonfigurasi.' };
  }
  const cleanText = String(text || '');
  // Dedup: pesan identik dari chat yang sama dalam 60 detik -> balasan
  // tersimpan, TANPA memanggil API lagi. Kunci mencakup langkah formulir
  // saat ini: jawaban yang sama ("Tumpang") untuk pertanyaan berbeda (desa
  // lalu kecamatan) BUKAN duplikat dan harus diproses — kalau tidak,
  // kecamatan tidak pernah terisi bila namanya sama dengan desa.
  const dedupStep = (() => { try { return currentFormStep(loadMemory(jid)) || 'done'; } catch (e) { return 'unknown'; } })();
  const dedupKey = cleanText + '\n@step:' + dedupStep;
  const dup = getDedup(jid, dedupKey);
  if (dup) return { reply: dup.reply, source: 'dedup' };
  // Rate limit: jawaban formulir/koreksi/konfirmasi dikecualikan dari batas
  // 10/5 menit (pakai 30/5 menit) — pelanggan yang menyelesaikan 13 langkah
  // form dalam <5 menit tidak boleh stall di pesan ~11. Pertanyaan umum
  // tetap dibatasi 10/5 menit. Intent diklasifikasi dulu (tanpa panggil AI)
  // supaya pengecualian ini bisa diputuskan sebelum rate limit dicek.
  const memForIntent = loadMemory(jid);
  const lastAsstEarly = [...memForIntent.messages].reverse().find((m) => m.role === 'assistant');
  const intentEarly = classifyIntent(cleanText, memForIntent, lastAsstEarly ? lastAsstEarly.content : '');
  const isFormFlow = intentEarly === 'FORM_ANSWER' || intentEarly === 'CORRECTION' || intentEarly === 'CONFIRMATION';
  const rateLimitForCall = isFormFlow ? RATE_LIMIT_FORM_MAX : RATE_LIMIT_MAX;
  if (!checkRateLimit(jid, rateLimitForCall, isFormFlow ? 'form' : 'general')) {
    const waitReply = 'Mohon maaf kak, pesannya cukup banyak dalam waktu singkat 🙏 Boleh ditunggu sebentar ya, sekitar 5 menit lagi kakak bisa chat lagi dan kami akan segera membalas.';
    const mem = loadMemory(jid);
    mem.messages.push({ role: 'user', content: cleanText.slice(0, 2000), time: new Date().toISOString() });
    mem.messages.push({ role: 'assistant', content: waitReply, time: new Date().toISOString() });
    saveMemory(mem);
    logger.warn('ai', `rate limit: ${jid} melebihi ${rateLimitForCall} panggilan/${RATE_LIMIT_WINDOW_MS / 60000} menit.`);
    return { reply: waitReply, source: 'rate-limited' };
  }
  const mem = loadMemory(jid);
  // B5: potret sebelum penanganan — apakah formulir SUDAH lengkap dan
  // bagaimana hash profilnya, untuk memutuskan kapan flag rangkuman boleh
  // disetel/dihapus di akhir balasan.
  const wasCompleteBefore = formComplete(mem);
  const hashBefore = profileHash(mem);
  if (pushName) {
    mem.pushName = String(pushName).slice(0, 80);
    // pushName / nama tampilan = nama panggilan, BUKAN nama asli — nama asli
    // hanya terisi bila pelanggan memberi nama lengkap (lihat extractProfile).
    if (!mem.nickname && !mem.profile.namaAsli) mem.nickname = String(pushName).trim().slice(0, 80);
  }
  // Lokasi live (pesan lokasi WhatsApp / injeksi test): catat sebagai serlok
  // live SEBELUM klasifikasi + validasi, supaya langkah titikLokasi terisi.
  if (opts && opts.location) recordSerlokMem(mem, opts.location);
  const lastAssistant = [...mem.messages].reverse().find((m) => m.role === 'assistant');
  // Nomor WA pelanggan dari JID (untuk formulir).
  const digits = String(jid || '').split('@')[0];
  if (/^62\d{8,13}$/.test(digits) && !mem.profile.nomorWa) mem.profile.nomorWa = digits;
  // --- Klasifikasi intent (deterministik) ---
  const intent = classifyIntent(cleanText, mem, lastAssistant ? lastAssistant.content : '');
  mem.lastIntent = intent;
  // Koreksi field TERTENTU (bukan langkah saat ini): terapkan langsung ke
  // field target — termasuk setelah formulir lengkap (langkah = null).
  // Tanpa ini koreksi seperti "ganti kedalaman jadi 40 meter" diam-diam
  // dibuang karena validateAndApplyStep hanya menangani langkah saat ini.
  let correctionHandled = false;
  if (intent === 'CORRECTION' && !(opts && opts.location)) {
    const target = detectCorrectionField(cleanText);
    const stepNow = currentFormStep(mem);
    if (target && target !== stepNow) {
      const cand = extractStepCandidate(target, cleanText);
      const res = validateField(target, cand, mem);
      if (res.ok) {
        const old = mem.profile[target] || '';
        mem.profile[target] = res.value;
        clearSummaryFlag(mem); // B5: koreksi mengubah data setelah rangkuman -> flag hangus
        if (old && old !== res.value) {
          mem.lastChange = { field: target, label: FORM_LABELS[target] || target, from: old, value: res.value, at: new Date().toISOString() };
        }
        if (!mem.formState || mem.formState === 'idle' || mem.formState === 'done' || mem.formState === 'complaint') mem.formState = 'collecting';
      } else {
        mem.validationRejections = Array.isArray(mem.validationRejections) ? mem.validationRejections : [];
        mem.validationRejections.push({ field: target, reason: res.reason, raw: String(cleanText || '').slice(0, 120), at: new Date().toISOString() });
        if (mem.validationRejections.length > 10) mem.validationRejections = mem.validationRejections.slice(-10);
        mem.lastValidationRejection = mem.validationRejections[mem.validationRejections.length - 1];
      }
      correctionHandled = true;
    }
  }
  if (intent === 'COMPLAINT') {
    // Keluhan di tengah form: formState='complaint', langkah form TETAP
    // (tidak reset), keluhan langsung dikirim ke admin SEKARANG.
    mem.formState = 'complaint';
    if (TEST_MODE) {
      // DRY-RUN: jangan kirim apa pun, jangan tulis admin-send-log. Catat
      // keluhan di memori uji + preview yang AKAN dikirim ke admin.
      const now = Date.now();
      const alreadyDry = !!(mem.lastComplaintDryRun && mem.lastComplaintDryRun.text === cleanText
        && now - new Date(mem.lastComplaintDryRun.at).getTime() < COMPLAINT_DEDUP_MS);
      mem.hasComplaint = true;
      mem.lastComplaintAt = new Date().toISOString();
      mem.complaintText = cleanText;
      if (!alreadyDry) mem.lastComplaintDryRun = { text: cleanText, at: new Date().toISOString() };
      mem.lastComplaintSend = { sent: false, queued: false, deduped: alreadyDry, dryRun: true, wouldSendTo: adminWasDigits(loadSettings()).filter(Boolean), preview: buildComplaintMessage(mem, cleanText), at: new Date().toISOString() };
    } else {
      try {
        const cr = await sendComplaintToAdmin(mem, cleanText);
        mem.lastComplaintSend = { sent: !!(cr && cr.sent), queued: !!(cr && cr.queued), deduped: !!(cr && cr.deduped), at: new Date().toISOString() };
      } catch (e) { /* keluhan gagal: sudah dicatat di log, jangan ganggu balasan */ }
    }
  } else if ((intent === 'FORM_ANSWER' || intent === 'CORRECTION') && !correctionHandled) {
    if (mem.formState === 'complaint') mem.formState = 'collecting';
    if (!mem.formState || mem.formState === 'idle') mem.formState = 'collecting';
    // Pesan lokasi (live): jawabannya adalah serlok itu sendiri — teks
    // pembawa ("ini titik lokasi saya" / "[Pelanggan membagikan titik
    // lokasi...]") BUKAN jawaban untuk langkah berikutnya. Jangan jalankan
    // validasi/extractProfile untuk pesan ini sama sekali.
    if (opts && opts.location) {
      if (mem.serlok && mem.serlok.type === 'live' && mem.serlok.link) mem.profile.titikLokasi = mem.serlok.link;
      // step tetap dihitung di bawah (titikLokasi sudah terisi via serlok).
    } else if (/^\[Pelanggan mengirim/i.test(cleanText)) {
    // B14: penanda sintetis non-teks ("[Pelanggan mengirim gambar tanpa
    // teks — ...]") BUKAN jawaban form — jangan divalidasi (dulu tercatat
    // sebagai validationRejections sampah) dan jangan di-extract.
    // (Pesan lokasi live ditangani cabang opts.location di atas.)
    } else {
    // Validasi deterministik langkah saat ini SEBELUM extractProfile.
    const stepBefore = currentFormStep(mem);
    const v = validateAndApplyStep(cleanText, mem);
    if (stepBefore && v.applied) {
      // Valid: extractProfile boleh mengisi field lain yang ikut disebut
      // pelanggan, lalu sanitizeProfile membersihkan nilai yang tidak valid.
      extractProfile(cleanText, mem, lastAssistant ? lastAssistant.content : '');
      sanitizeProfile(mem);
    } else if (stepBefore && !v.applied) {
      // TIDAK valid: JANGAN jalankan extractProfile — nilai salah tidak
      // boleh tersimpan. Alamat ketikan saat langkah titikLokasi tetap
      // disimpan sebagai alamat (bukan titik lokasi). Alamat jalan yang
      // diketik ("Jl. ...") lebih spesifik daripada alamat auto-composed
      // dari komponen ("Dusun ..."), jadi boleh menimpanya; teks biasa
      // hanya mengisi bila alamat masih kosong.
      if (stepBefore === 'titikLokasi' && cleanText.length >= 8 && !/maps\.google|google\.com\/maps/i.test(cleanText)) {
        const looksStreet = /\b(jl\.?|jalan|no\.?|rt|rw|gang|gg\.?)\b/i.test(cleanText);
        if (!mem.profile.alamat || looksStreet) mem.profile.alamat = cleanText.slice(0, 300);
      }
    }
    // Balasan singkat berupa nama saat AI menanyakan nama — extractProfile
    // menanganinya; bila langkahnya bukan nama, abaikan saja.
    } // akhir: bukan pesan lokasi
  } else if (intent === 'CONFIRMATION') {
    // Jangan ubah profil; konfirmasi ditangani maybeSendAdminOrderOnConfirm.
    if (formComplete(mem)) mem.formState = 'confirming';
  } else if (intent === 'GREETING') {
    if (!mem.formState || mem.formState === 'idle') mem.formState = 'collecting';
  }
  // GENERAL_QUESTION / OUT_OF_AREA / OTHER: profil & langkah tidak berubah;
  // AI menjawab dulu lalu melanjutkan form di langkah yang sama.
  // Formulir lengkap (14 field valid + serlok): status lead minimal 'baru'
  // (tidak pernah otomatis 'selesai' — selesai hanya diubah manual dari
  // panel), dan catat kapan formulir pertama kali lengkap (untuk order admin).
  if (formComplete(mem)) {
    if (!mem.leadStatus) mem.leadStatus = 'baru';
    if (!mem.formCompletedAt) mem.formCompletedAt = new Date().toISOString();
  }
  mem.formStep = currentFormStep(mem);
  // B5: nilai konfirmasi dari keadaan SEBELUM balasan AI turn ini (flag
  // rangkuman bisa disetel ulang pasca-AI — penilaian harus memakai flag
  // yang sudah dilihat pelanggan, bukan flag yang baru disetel).
  const userConfirmed = isConfirmationMessage(cleanText, lastAssistant ? lastAssistant.content : '', mem);

  const system = (settings.systemPrompt || DEFAULT_SYSTEM_PROMPT)
    + '\n\n--- KONTEKS DINAMIS (ikuti ini) ---\n' + buildContextBlock(settings, mem, cleanText);
  const history = mem.messages.slice(-CONTEXT_HISTORY).map((m) => ({ role: m.role, content: m.content }));
  const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: cleanText }];

  let reply = '';
  let source = 'ai';
  let error = null;
  let lastError = null;
  for (let attempt = 0; attempt <= AI_RETRY_MAX; attempt++) {
    try {
      reply = await callAi(messages, settings.temperature);
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      // Log hanya status/pesan yang sudah di-redact — tanpa API key.
      logger.warn('ai', `panggilan AI gagal (percobaan ${attempt + 1}/${AI_RETRY_MAX + 1}): ${redact(e && e.message ? e.message : String(e)).slice(0, 200)}`);
      if (attempt < AI_RETRY_MAX) await sleep(AI_RETRY_BACKOFF_MS[attempt] || 1000);
    }
  }
  if (!reply) {
    error = redact(lastError && lastError.message ? lastError.message : String(lastError || 'AI gagal'));
    reply = fallbackReply(settings);
    source = 'fallback';
  }
  // Pengaman harga deterministik (bukan hanya prompt): balasan AI TIDAK
  // BOLEH mengandung angka rupiah — hapus kalimat yang menyebut angka harga.
  if (source === 'ai' && reply) {
    const cleaned = stripPriceFigures(reply, mem);
    if (cleaned !== reply) {
      logger.warn('ai', `balasan AI mengandung angka harga untuk ${jid} — kalimat harga dihapus.`);
      reply = cleaned;
    }
    // B7: penegakan satu pertanyaan per balasan (server-side, tanpa retry AI).
    reply = enforceOneQuestion(reply, mem);
  }
  setDedup(jid, dedupKey, reply, source);

  // B5: flag rangkuman disetel DETERMINISTIK dari transisi formulir, BUKAN
  // dari frasa balasan AI (parafrasa "Apakah semua data sudah benar?" dulu
  // membuat konfirmasi mustahil selamanya).
  // - Formulir BARU lengkap di balasan ini -> balasan ini menampilkan
  //   rangkuman (konteks memerintahkan AI begitu): setel flag + hash profil.
  // - Formulir SUDAH lengkap SEBELUM balasan ini dan TIDAK ADA perubahan
  //   data di balasan ini -> segarkan flag bila kedaluwarsa/hash berubah
  //   (balasan ini menampilkan ulang rangkuman).
  // - Formulir sudah lengkap dan data BERUBAH di balasan ini (koreksi) ->
  //   flag TETAP terhapus sampai balasan BERIKUTNYA menampilkan rangkuman
  //   baru; konfirmasi di antaranya tidak sah (mencegah order dengan data lama).
  if (source === 'ai' && formComplete(mem) && mem.formState !== 'done' && mem.formState !== 'complaint') {
    const changedThisTurn = profileHash(mem) !== hashBefore;
    if (!wasCompleteBefore) {
      mem.summaryShownAt = new Date().toISOString();
      mem.summaryProfileHash = profileHash(mem);
      mem.formState = 'confirming';
    } else if (!changedThisTurn) {
      const h = profileHash(mem);
      if (!mem.summaryShownAt || mem.summaryProfileHash !== h
        || Date.now() - new Date(mem.summaryShownAt).getTime() > SUMMARY_CONFIRM_WINDOW_MS) {
        mem.summaryShownAt = new Date().toISOString();
        mem.summaryProfileHash = h;
      }
      mem.formState = 'confirming';
    }
  }
  // Simpan percakapan ke memori (selalu, termasuk fallback — supaya
  // konteks tetap nyambung). Pemangkasan ke 20 pesan + ringkasan lama
  // dilakukan di saveMemory().
  mem.messages.push({ role: 'user', content: cleanText.slice(0, 2000), time: new Date().toISOString() });
  mem.messages.push({ role: 'assistant', content: String(reply).slice(0, 2000), time: new Date().toISOString() });
  saveMemory(mem);
  // Konfirmasi pelanggan atas formulir lengkap (14 field + serlok) ->
  // kirim order ke admin SATU KALI (atau satu UPDATE bila ada perubahan
  // lalu konfirmasi ulang). Tidak pernah mengubah balasan AI ke pelanggan
  // dan tidak pernah menyebut kegagalan kirim admin ke pelanggan.
  let adminSend = null;
  try {
    adminSend = await maybeSendAdminOrderOnConfirm(mem, cleanText, lastAssistant ? lastAssistant.content : '', { testMode: TEST_MODE }, userConfirmed);
    if (adminSend && adminSend.sent) {
      mem.formState = 'done';
      saveMemory(mem);
    }
  } catch (e) { /* kirim admin gagal total: sudah dicatat di log, jangan ganggu balasan */ }
  return {
    reply, source, error,
    intent: mem.lastIntent || null,
    formStep: mem.formStep || null,
    formState: mem.formState || null,
    serlok: getSerlokStatus(mem),
    adminSend: adminSend ? { sent: !!adminSend.sent, queued: !!adminSend.queued, skipped: adminSend.skipped || null, kind: adminSend.kind || null, dryRun: !!adminSend.dryRun, wouldSendTo: adminSend.wouldSendTo || null, preview: adminSend.preview || null } : null,
    memory: { name: mem.profile.namaAsli || '', nickname: mem.nickname || '', progress: formProgress(mem) },
  };
}

// Uji AI dari panel — memakai namespace memori 'panel-test' agar TIDAK
// mencampuri memori pelanggan asli. testId memisahkan sesi uji.
async function testChat(input) {
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) return { ok: false, error: 'message wajib diisi.' };
  const testId = typeof input.testId === 'string' && /^[A-Za-z0-9-]{1,40}$/.test(input.testId.trim())
    ? input.testId.trim() : 'default';
  const jid = `panel-test-${testId}@test.local`;
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : '';
  // TEST-ONLY: injeksi lokasi {lat, lng} untuk mensimulasikan pesan Share
  // Location WhatsApp. TIDAK PERNAH dipakai dari jalur pesan pelanggan asli.
  let location = null;
  if (input.location && typeof input.location === 'object') {
    const lat = Number(input.location.lat), lng = Number(input.location.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) location = { lat, lng, address: typeof input.location.address === 'string' ? input.location.address : '' };
  }
  const testOpts = { testMode: true };
  if (location) testOpts.location = location;
  const result = await generateReply(jid, message, name || undefined, testOpts);
  if (result.source === 'disabled') return { ok: false, error: 'AI sedang dimatikan dari panel (toggle AI off).' };
  const mem = loadMemory(jid);
  return {
    ok: true,
    reply: result.reply,
    source: result.source,
    error: result.error || undefined,
    intent: result.intent || null,
    formStep: result.formStep || null,
    formState: result.formState || null,
    serlok: result.serlok || null,
    adminSend: result.adminSend || null,
    complaintSend: mem.lastComplaintSend || null,
    memory: {
      name: mem.profile.namaAsli || '',
      nickname: mem.nickname || '',
      leadStatus: mem.leadStatus || 'baru',
      progress: formProgress(mem),
      messages: mem.messages.length,
      validationRejections: Array.isArray(mem.validationRejections) ? mem.validationRejections.slice(-3) : [],
      hasComplaint: mem.hasComplaint === true,
      lastComplaintAt: mem.lastComplaintAt || null,
      summaryShownAt: mem.summaryShownAt || null,
      summaryProfileHash: mem.summaryProfileHash || null,
      adminSendStatus: mem.adminSendStatus || 'none',
    },
  };
}

// Detail satu chat untuk panel (GET /api/ai/chats/:jid).
function getChatDetail(jid) {
  if (!memoryExists(jid)) return { ok: false, notFound: true, error: 'Memori tidak ditemukan.' };
  const mem = loadMemory(jid);
  return {
    ok: true,
    chat: chatEntry(mem),
    messages: Array.isArray(mem.messages) ? mem.messages : [],
    serlok: getSerlokStatus(mem),
    validationRejections: Array.isArray(mem.validationRejections) ? mem.validationRejections : [],
    summary: mem.summary || '',
  };
}

module.exports = {
  DEFAULTS,
  DEFAULT_SYSTEM_PROMPT,
  OLD_DEFAULT_SYSTEM_PROMPT,
  SETTINGS_FILE,
  MEMORY_DIR,
  AREAS_FILE,
  LEAD_STATUSES,
  loadSettings,
  getSettings,
  saveSettings,
  publicSettings,
  adminWaStatus,
  isValidAdminWa,
  loadAreas,
  areasContextBlock,
  lookupAreas,
  loadMemory,
  saveMemory,
  memoryExists,
  listMemories,
  deleteMemory,
  setLeadStatus,
  leadSummary,
  leadsCsv,
  formProgress,
  isConfigured,
  checkAiHealth,
  getCachedHealth,
  parseSurveyDate,
  generateReply,
  testChat,
  getChatDetail,
  fallbackReply,
  stripPriceFigures,
  enforceOneQuestion,
  appendAdminLog,
  profileHash,
  clearSummaryFlag,
  checkRateLimit,
  // Presisi formulir / intent / serlok / keluhan
  FORM_ORDER,
  FORM_LABELS,
  FORM_QUESTIONS,
  FORM_STATES,
  INTENTS,
  classifyIntent,
  isExplicitConfirmation,
  detectCorrectionField,
  isTestJid,
  validateField,
  validateAndApplyStep,
  extractStepCandidate,
  extractProfile,
  sanitizeProfile,
  currentFormStep,
  isFieldFilled,
  formComplete,
  getSerlokStatus,
  recordSerlok,
  recordSerlokMem,
  fuzzyAreaMatch,
  buildComplaintMessage,
  sendComplaintToAdmin,
  sendComplaintManual,
  // Kirim order ke admin
  setAdminSender,
  adminWaDigits,
  adminWasDigits,
  adminWasList,
  normalizeAdminWa,
  sendTextToAllAdmins,
  buildAdminOrderMessage,
  isConfirmationMessage,
  getAdminLog,
  removeAdminLogEntries,
  sendAdminOrder,
  sendAdminOrderManual,
  sendAdminTest,
  flushPendingAdminOrders,
  maybeSendAdminOrderOnConfirm,
};
