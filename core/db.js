const fs = require('fs');
const path = require('path');
const store = require('./store');

const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');

let data = {};

function ensureDir() {
  try {
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  } catch (_) {}
}

function load() {
  try {
    ensureDir();
    const parsed = store.loadJson(DB_FILE, null);
    data = parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    data = {};
  }
  return data;
}

function save() {
  try {
    ensureDir();
    store.saveJson(DB_FILE, data);
    return true;
  } catch (_) {
    return false;
  }
}

function get(key, def) {
  return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : def;
}

function set(key, val) {
  data[key] = val;
  save();
  return val;
}

function all() {
  return { ...data };
}

load();

module.exports = { load, save, get, set, all };
