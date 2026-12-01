// Normalisasi nomor telepon — SATU-SATUNYA tempat logika ini tinggal.
// Dipakai bots/whatsapp.js (normalizeJid), core/scheduled.js, dan server.js
// (validasi sebelum cek 409). Aturan:
//   - buang semua non-digit (termasuk spasi, -, dan leading +)
//   - diawali 0  -> ganti 0 dengan 62 (contoh 0812... -> 62812...)
//   - diawali 62 -> pakai apa adanya
//   - selain itu, bila panjang digit >= 9 -> pakai apa adanya
//   - selain itu -> tidak valid (null)
function normalizePhone(input) {
  if (input == null) return null;
  const digits = String(input).trim().replace(/[^0-9]/g, '');
  if (!digits) return null;
  let out = digits;
  if (out.startsWith('0')) out = '62' + out.slice(1);
  if (out.length < 9 || out.length > 15) return null;
  // Setelah konversi 0->62, nomor Indonesia minimal 62 + 8 digit.
  // Nomor non-62 dengan panjang >= 9 tetap diterima (internasional).
  return out;
}

function isValidPhone(input) {
  return normalizePhone(input) !== null;
}

module.exports = { normalizePhone, isValidPhone };
