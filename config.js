/* Konfigurasi KKP Control — ubah berkas ini setelah deploy, tanpa membangun ulang aplikasi.
   API_URL : URL Web App Google Apps Script (Deploy > Manage deployments), berakhiran /exec.
   POLL_MS : selang pemeriksaan perubahan data (ms), minimum 15000. Makin kecil makin "real-time",
             tetapi makin banyak memakai kuota runtime Apps Script. Disarankan 30000-60000. */
window.KKP_CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfycbx1jgY3EVZkKfXdqIbfXR1EwKJRbgjjd03Di4S_z6peiWfq5Y64VAPwxs55nupdkkep/exec',
  POLL_MS: 15000,
  // Identitas pada laporan PDF. Kosongkan 'kop' bila tidak ingin memakai kop surat; laporan lalu
  // memakai judul KKP Control. Setiap elemen = satu baris kop (otomatis huruf kapital).
  LAPORAN: {
    kop: [],        // contoh: ['KEMENTERIAN ...', 'DIREKTORAT JENDERAL ...', 'DIREKTORAT ...']
    kota: ''        // contoh: 'Jakarta' (dicetak di atas tanggal pada kolom tanda tangan)
  }
};
