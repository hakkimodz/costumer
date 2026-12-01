// Konfigurasi panel Bot WhatsApp — hanya WhatsApp, tanpa bot lain.
require('dotenv').config();

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  publicUrl: process.env.PUBLIC_URL || '',
};
