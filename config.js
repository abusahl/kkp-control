/* Konfigurasi KKP Control — ubah berkas ini setelah deploy, tanpa membangun ulang aplikasi.
   API_URL : URL Web App Google Apps Script (Deploy > Manage deployments), berakhiran /exec.
   POLL_MS : selang pemeriksaan perubahan data (ms), minimum 15000. Makin kecil makin "real-time",
             tetapi makin banyak memakai kuota runtime Apps Script. Disarankan 30000-60000. */
window.KKP_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbx1jgY3EVZkKfXdqIbfXR1EwKJRbgjjd03Di4S_z6peiWfq5Y64VAPwxs55nupdkkep/exec',
  POLL_MS: 20000
};
