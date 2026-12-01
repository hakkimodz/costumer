// Pesan terjadwal WhatsApp — diatur dari panel, disimpan di data/scheduled.json.
// Format: [{id, to, message, time, repeat, enabled, lastSent}]
//   to: nomor tujuan (dinormalisasi ke format internasional, contoh 62812...)
//   time: ISO datetime (contoh 2026-12-02T09:00:00+07:00), datetime-local
//         NAIF tanpa zona (diartikan Asia/Jakarta), ATAU jam "HH:MM"
//   repeat: 'once' | 'daily'
//   lastSent: ISO timestamp pengiriman terakhir (null bila belum pernah)
// Waktu "HH:MM" dan komponen jam dari ISO diartikan dalam zona Asia/Jakarta.
// Modul ini hanya menyimpan + menilai jatuh tempo; pengiriman dilakukan oleh
// bots/whatsapp.js (checkScheduled) dan HANYA bila WhatsApp terhubung.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const { normalizePhone } = require('./phone');

const SCHEDULED_FILE = path.join(__dirname, '..', 'data', 'scheduled.json');

const REPEATS = ['once', 'daily'];
const DAILY_GRACE_MINUTES = 5;
const ONCE_MAX_LATE_MS = 24 * 60 * 60 * 1000;
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000; // Asia/Jakarta = UTC+7 (tanpa DST)

function load() {
  const parsed = store.loadJson(SCHEDULED_FILE, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((s) => s && typeof s.to === 'string' && typeof s.message === 'string' && typeof s.time === 'string');
}

function getScheduled() {
  return load();
}

function saveAll(list) {
  store.saveJson(SCHEDULED_FILE, list);
  return list;
}

// Uraikan spesifikasi waktu: "HH:MM", ISO dengan zona, atau ISO/datetime-local
// NAIF (tanpa zona -> diartikan sebagai waktu dinding Asia/Jakarta).
// Kembalikan {kind:'hhmm',...} atau {kind:'iso', date: Date(instan UTC)}.
// null bila tidak valid.
// Bangun Date dari komponen kalender; tolak tanggal mustahil (mis. 31 Feb)
// yang oleh konstruktor Date digeser diam-diam ke bulan berikutnya
// (new Date(Date.UTC(2027,1,31)) -> 3 Mar 2027). offsetMs = selisih zona
// dari UTC (positif bila zona di timur UTC, mis. +07:00 -> +7 jam).
function buildValidatedDate(y, mo, d, hh, mm, ss, offsetMs) {
  const utc = new Date(Date.UTC(y, mo, d, hh, mm, ss));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== mo || utc.getUTCDate() !== d
    || utc.getUTCHours() !== hh || utc.getUTCMinutes() !== mm || utc.getUTCSeconds() !== ss) return null;
  return new Date(utc.getTime() - (offsetMs || 0));
}

// Kunci duplikat dari INSTAN ternormalisasi (bukan string mentah): "09:00"
// vs "9:00" dan instan sama dengan offset berbeda dihitung duplikat.
// (B9 w5: cek duplikat lama membandingkan s.time === time mentah.)
function scheduleKey(to, message, time, repeat) {
  const spec = parseTimeSpec(time);
  if (!spec) return null;
  const instant = spec.kind === 'hhmm'
    ? 'hhmm:' + String(spec.hh).padStart(2, '0') + ':' + String(spec.mm).padStart(2, '0')
    : 'iso:' + spec.date.getTime();
  return [to, message, instant, repeat].join('\0');
}

function parseTimeSpec(time) {
  const s = String(time || '').trim();
  const hm = s.match(/^(\d{1,2}):(\d{2})$/);
  if (hm) {
    const hh = parseInt(hm[1], 10);
    const mm = parseInt(hm[2], 10);
    if (hh > 23 || mm > 59) return null;
    return { kind: 'hhmm', hh, mm };
  }
  // ISO naif: YYYY-MM-DDTHH:MM[:SS] (atau spasi sebagai pemisah), tanpa Z/offset.
  const naive = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
  if (naive) {
    const y = parseInt(naive[1], 10);
    const mo = parseInt(naive[2], 10) - 1;
    const d = parseInt(naive[3], 10);
    const hh = parseInt(naive[4], 10);
    const mm = parseInt(naive[5], 10);
    const ss = naive[6] ? parseInt(naive[6], 10) : 0;
    if (mo < 0 || mo > 11 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return null;
    // Waktu dinding Jakarta -> instan UTC = UTC(y,mo,d,hh,mm,ss) - 7 jam.
    // (B1 w5: validasi komponen — tanggal mustahil seperti 31 Feb ditolak,
    // bukan digeser diam-diam ke 3 Mar.)
    const date = buildValidatedDate(y, mo, d, hh, mm, ss, JAKARTA_OFFSET_MS);
    if (!date || Number.isNaN(date.getTime())) return null;
    return { kind: 'iso', date, naive: true };
  }
  // ISO berzona: YYYY-MM-DDTHH:MM[:SS]Z atau ±HH:MM — komponen divalidasi
  // sama seperti naif (new Date() juga menggeser 31 Feb -> 3 Mar).
  const zoned = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/);
  if (zoned) {
    const y = parseInt(zoned[1], 10);
    const mo = parseInt(zoned[2], 10) - 1;
    const d = parseInt(zoned[3], 10);
    const hh = parseInt(zoned[4], 10);
    const mm = parseInt(zoned[5], 10);
    const ss = zoned[6] ? parseInt(zoned[6], 10) : 0;
    let offMs = 0;
    const z = zoned[7];
    if (z !== 'Z') {
      const zm = z.match(/^([+-])(\d{2}):?(\d{2})$/);
      if (!zm) return null;
      offMs = (zm[1] === '+' ? 1 : -1) * (parseInt(zm[2], 10) * 60 + parseInt(zm[3], 10)) * 60 * 1000;
    }
    const date = buildValidatedDate(y, mo, d, hh, mm, ss, offMs);
    if (!date || Number.isNaN(date.getTime())) return null;
    return { kind: 'iso', date, naive: false };
  }
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  return { kind: 'iso', date: d };
}

function jakartaNow() {
  const now = new Date();
  const datePart = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  const timePart = now.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });
  const [hh, mm] = timePart.split(':').map((x) => parseInt(x, 10));
  return { now, ymd: datePart, minutes: hh * 60 + mm };
}

function jakartaMinutesOf(date) {
  const timePart = date.toLocaleTimeString('en-GB', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', hour12: false });
  const [hh, mm] = timePart.split(':').map((x) => parseInt(x, 10));
  return hh * 60 + mm;
}

function isDue(item, nowInfo) {
  const info = nowInfo || jakartaNow();
  const spec = parseTimeSpec(item.time);
  if (!spec) return { due: false, reason: 'invalid-time' };
  if (item.repeat === 'daily') {
    const schedMinutes = spec.kind === 'hhmm' ? spec.hh * 60 + spec.mm : jakartaMinutesOf(spec.date);
    // ISO 'daily' membawa tanggal mulai: jangan kirim sebelum tanggal itu.
    // (Sebelumnya tanggal diabaikan — jadwal 2026-12-05 ikut terkirim 12-02.)
    if (spec.kind === 'iso') {
      const startYmd = spec.date.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
      if (startYmd > info.ymd) return { due: false, reason: 'not-yet' };
    }
    let lastSentJakartaYmd = null;
    if (item.lastSent) {
      const d = new Date(item.lastSent);
      if (!Number.isNaN(d.getTime())) lastSentJakartaYmd = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    }
    if (lastSentJakartaYmd && lastSentJakartaYmd === info.ymd) return { due: false, reason: 'already-sent-today' };
    const diff = info.minutes - schedMinutes;
    if (diff < 0) return { due: false, reason: 'not-yet' };
    if (diff > DAILY_GRACE_MINUTES) return { due: false, reason: 'missed-window' };
    return { due: true, reason: 'daily' };
  }
  if (item.lastSent) return { due: false, reason: 'already-sent' };
  if (spec.kind === 'hhmm') {
    const schedMinutes = spec.hh * 60 + spec.mm;
    const diff = info.minutes - schedMinutes;
    if (diff < 0) return { due: false, reason: 'not-yet' };
    if (diff > DAILY_GRACE_MINUTES) return { due: false, reason: 'stale-once' };
    return { due: true, reason: 'once-hhmm' };
  }
  if (info.now.getTime() < spec.date.getTime()) return { due: false, reason: 'not-yet' };
  if (info.now.getTime() - spec.date.getTime() > ONCE_MAX_LATE_MS) return { due: false, reason: 'stale-once' };
  return { due: true, reason: 'once' };
}

function addScheduled(input) {
  const rawTo = input.to != null ? String(input.to).trim()
    : (input.number != null ? String(input.number).trim() : '');
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  const time = typeof input.time === 'string' ? input.time.trim() : '';
  const repeat = typeof input.repeat === 'string' ? input.repeat.trim().toLowerCase() : 'once';
  if (!rawTo) return { ok: false, error: 'to wajib diisi (nomor tujuan).' };
  const to = normalizePhone(rawTo);
  if (!to) return { ok: false, error: 'Nomor tujuan tidak valid. Gunakan format internasional, contoh 6281234567890 atau 081234567890.' };
  if (!message) return { ok: false, error: 'message wajib diisi.' };
  if (message.length > 4000) return { ok: false, error: 'message terlalu panjang (maks 4000 karakter).' };
  if (!time) return { ok: false, error: 'time wajib diisi (ISO datetime atau HH:MM).' };
  const spec = parseTimeSpec(time);
  if (!spec) return { ok: false, error: 'time tidak valid. Pakai ISO datetime (2026-12-02T09:00:00+07:00) atau HH:MM (09:00).' };
  if (!REPEATS.includes(repeat)) return { ok: false, error: "repeat harus 'once' atau 'daily'." };
  // Tolak waktu lampau untuk item 'once' (jangan simpan jadwal yang sudah lewat).
  if (repeat === 'once') {
    const now = new Date();
    if (spec.kind === 'iso' && spec.date.getTime() <= now.getTime()) {
      return { ok: false, error: 'time sudah lewat. Pilih waktu di masa depan untuk jadwal sekali (once).' };
    }
    if (spec.kind === 'hhmm') {
      const cur = jakartaNow();
      if (spec.hh * 60 + spec.mm <= cur.minutes) {
        return { ok: false, error: 'time sudah lewat hari ini. Pilih jam di masa depan untuk jadwal sekali (once).' };
      }
    }
  }
  const list = load();
  // Duplikat dihitung dari instan ternormalisasi (B9 w5): "09:00" vs "9:00"
  // dan instan sama beda offset dianggap sama.
  const dupKey = scheduleKey(to, message, time, repeat);
  if (dupKey && list.some((s) => s && s.enabled !== false && scheduleKey(s.to, s.message, s.time, s.repeat) === dupKey)) {
    return { ok: false, error: 'Jadwal duplikat: nomor, pesan, dan waktu yang sama sudah ada.' };
  }
  const item = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    to,
    message,
    time,
    repeat,
    enabled: input.enabled !== false,
    lastSent: null,
    createdAt: new Date().toISOString(),
  };
  list.push(item);
  try {
    saveAll(list);
  } catch (e) {
    return { ok: false, error: 'Gagal menyimpan scheduled.json: ' + e.message };
  }
  return { ok: true, scheduled: list, item };
}

// Update jadwal yang sudah ada (dipakai mode edit panel): validasi sama
// seperti addScheduled, tapi abaikan dirinya sendiri saat cek duplikat dan
// pertahankan id/createdAt/lastSent. Kembalikan {ok, scheduled, item}.
function updateScheduled(id, input) {
  const list = load();
  const idx = list.findIndex((s) => String(s.id) === String(id));
  if (idx < 0) return { ok: false, error: `Jadwal '${id}' tidak ditemukan.` };
  const rawTo = input.to != null ? String(input.to).trim()
    : (input.number != null ? String(input.number).trim() : '');
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  const time = typeof input.time === 'string' ? input.time.trim() : '';
  const repeat = typeof input.repeat === 'string' ? input.repeat.trim().toLowerCase() : 'once';
  if (!rawTo) return { ok: false, error: 'to wajib diisi (nomor tujuan).' };
  const to = normalizePhone(rawTo);
  if (!to) return { ok: false, error: 'Nomor tujuan tidak valid. Gunakan format internasional, contoh 6281234567890 atau 081234567890.' };
  if (!message) return { ok: false, error: 'message wajib diisi.' };
  if (message.length > 4000) return { ok: false, error: 'message terlalu panjang (maks 4000 karakter).' };
  if (!time) return { ok: false, error: 'time wajib diisi (ISO datetime atau HH:MM).' };
  const spec = parseTimeSpec(time);
  if (!spec) return { ok: false, error: 'time tidak valid. Pakai ISO datetime (2026-12-02T09:00:00+07:00) atau HH:MM (09:00).' };
  if (!REPEATS.includes(repeat)) return { ok: false, error: "repeat harus 'once' atau 'daily'." };
  if (repeat === 'once') {
    const now = new Date();
    if (spec.kind === 'iso' && spec.date.getTime() <= now.getTime()) {
      return { ok: false, error: 'time sudah lewat. Pilih waktu di masa depan untuk jadwal sekali (once).' };
    }
    if (spec.kind === 'hhmm') {
      const cur = jakartaNow();
      if (spec.hh * 60 + spec.mm <= cur.minutes) {
        return { ok: false, error: 'time sudah lewat hari ini. Pilih jam di masa depan untuk jadwal sekali (once).' };
      }
    }
  }
  const dupKey = scheduleKey(to, message, time, repeat);
  if (dupKey && list.some((s, i) => i !== idx && s && s.enabled !== false && scheduleKey(s.to, s.message, s.time, s.repeat) === dupKey)) {
    return { ok: false, error: 'Jadwal duplikat: nomor, pesan, dan waktu yang sama sudah ada.' };
  }
  const prev = list[idx];
  const item = { ...prev, to, message, time, repeat, enabled: input.enabled !== undefined ? input.enabled !== false : prev.enabled !== false, updatedAt: new Date().toISOString() };
  list[idx] = item;
  try {
    saveAll(list);
  } catch (e) {
    return { ok: false, error: 'Gagal menyimpan scheduled.json: ' + e.message };
  }
  return { ok: true, scheduled: list, item };
}

function deleteScheduled(id) {
  const list = load();
  const kept = list.filter((s) => String(s.id) !== String(id));
  if (kept.length === list.length) return { ok: false, error: `Jadwal '${id}' tidak ditemukan.` };
  try {
    saveAll(kept);
  } catch (e) {
    return { ok: false, error: 'Gagal menyimpan scheduled.json: ' + e.message };
  }
  return { ok: true, scheduled: kept };
}

function markSent(id, sentAt) {
  const list = load();
  const item = list.find((s) => String(s.id) === String(id));
  if (!item) return { ok: false, error: `Jadwal '${id}' tidak ditemukan.` };
  item.lastSent = sentAt || new Date().toISOString();
  if (item.repeat === 'once') item.enabled = false;
  try {
    saveAll(list);
  } catch (e) {
    return { ok: false, error: 'Gagal menyimpan scheduled.json: ' + e.message };
  }
  return { ok: true, scheduled: list, item };
}

function markStale(id) {
  const list = load();
  const item = list.find((s) => String(s.id) === String(id));
  if (!item) return { ok: false };
  item.enabled = false;
  try {
    saveAll(list);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: true, scheduled: list, item };
}

module.exports = {
  SCHEDULED_FILE,
  REPEATS,
  DAILY_GRACE_MINUTES,
  getScheduled,
  load,
  addScheduled,
  updateScheduled,
  deleteScheduled,
  markSent,
  markStale,
  parseTimeSpec,
  scheduleKey,
  isDue,
  jakartaNow,
  saveAll,
};
