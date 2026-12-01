// Penyimpanan JSON atomik + fallback .bak — dipakai semua core store.
//   atomicWrite(file, text): tulis ke file.tmp lalu fs.renameSync ke file
//     (rename di filesystem yang sama bersifat atomik), simpan satu .bak
//     dari isi lama sebelum menimpa. Semua penulisan di sini sinkron, jadi
//     dalam satu proses penulisan sudah terserialisasi (mutex implisit).
//   loadJson(file, fallback): parse JSON; bila file rusak, coba file+'.bak'
//     dan log warning; bila keduanya rusak, kembalikan fallback (jangan crash).
const fs = require('fs');
const path = require('path');

function atomicWrite(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp';
  const bak = file + '.bak';
  // Simpan satu .bak dari isi lama (bila ada).
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, bak);
  } catch (e) {
    console.warn(`[store] gagal membuat .bak untuk ${file}: ${e.message}`);
  }
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function loadJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    console.warn(`[store] ${file} rusak (${e.message}), mencoba .bak...`);
    try {
      const bak = file + '.bak';
      if (fs.existsSync(bak)) {
        const parsed = JSON.parse(fs.readFileSync(bak, 'utf8'));
        console.warn(`[store] ${file} dipulihkan dari .bak.`);
        return parsed;
      }
    } catch (e2) {
      console.warn(`[store] .bak ${file} juga rusak (${e2.message}).`);
    }
    console.warn(`[store] ${file} tidak bisa dipulihkan, memakai nilai default.`);
    return fallback;
  }
}

function saveJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
  return value;
}

module.exports = { atomicWrite, loadJson, saveJson };
