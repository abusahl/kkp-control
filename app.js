'use strict';
const VERSI_APP = '3.0.0+2adcd85b';

;
/* ============================================================================
   KKP-CONTROL PWA — lapisan jaringan
   Menggantikan google.script.run dengan fetch ke Google Apps Script (doPost).

   Kontrak API (body text/plain berisi JSON agar tanpa preflight CORS):
     {fn:'login',  identitas, pin}            -> {ok, data:{token,user}}
     {fn:'logout', token}
     {fn:'api',    token, aksi, payload}      -> {ok, data} | {ok:false, error}
       aksi 'batch': payload.items[{aksi,payload}] (maks 8) -> data.hasil[]
       aksi 'denyut': penanda perubahan murah untuk polling
       payload._idem: kunci idempotensi untuk aksi tulis (8-64 karakter A-Za-z0-9-)
   ========================================================================== */

const CFG = window.KKP_CONFIG || {};
const API_URL = String(CFG.API_URL || '');
const API_SIAP = /^https:\/\/script\.google\.com\/.+\/exec$/.test(API_URL);
const POLL_MS = Math.max(15000, Number(CFG.POLL_MS) || 45000);
const CACHE_MAKS_UMUR = 24 * 3600 * 1000;   // data tersimpan lebih tua dari ini tidak dipakai lagi

class ErrJaringan extends Error {
  constructor(pesan, putus) { super(pesan); this.jaringan = true; this.putus = !!putus; }
}
const tidur = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

function buatIdem() {
  try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) { /* lanjut */ }
  const h = function (n) { let s = ''; while (s.length < n) s += Math.random().toString(16).slice(2); return s.slice(0, n); };
  return h(8) + '-' + h(4) + '-' + h(4) + '-' + h(4) + '-' + h(12);
}

// Aksi baca (di-cache) dan aksi tulis yang didukung idempotensi di server.
const AKSI_BACA = { dashboard: 1, daftarTransaksi: 1, rekap: 1, daftarMutasi: 1, daftarKartu: 1, daftarUser: 1, daftarLog: 1 };
const AKSI_IDEM = {
  ajukanRequest: 1, tandaiTransaksi: 1, unggahStruk: 1, hapusDraft: 1, batalkanRequest: 1, putusanRequest: 1,
  ubahStatus: 1, ubahStatusMassal: 1, perbaruiTrx: 1, setStatusKartu: 1, imporEstatement: 1, cocokkanManual: 1,
  lepasCocok: 1, simpanKartu: 1
};
// Hanya tiga aksi lapangan yang boleh antre saat offline. Keputusan Registrar (setuju, STOP, status)
// sengaja wajib online agar selalu memakai keadaan terbaru di server.
const ANTRE_AKSI = { ajukanRequest: 'Pre-Request', tandaiTransaksi: 'Tandai transaksi', unggahStruk: 'Unggah struk' };

// ---------- penyimpanan lokal (IndexedDB, cadangan memori) ----------
const DB = (function () {
  const mem = { cache: new Map(), outbox: new Map() };
  let dbp = null, rusak = false;
  function buka() {
    if (rusak) return Promise.reject(new Error('IDB tidak tersedia'));
    if (!dbp) {
      dbp = new Promise(function (res, rej) {
        try {
          const r = indexedDB.open('kkp-control', 1);
          r.onupgradeneeded = function () {
            const d = r.result;
            if (!d.objectStoreNames.contains('cache')) d.createObjectStore('cache');
            if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'id' });
          };
          r.onsuccess = function () { res(r.result); };
          r.onerror = function () { rej(r.error); };
        } catch (e) { rej(e); }
      }).catch(function (e) { rusak = true; throw e; });
    }
    return dbp;
  }
  function jalan(store, mode, fn) {
    return buka().then(function (db) {
      return new Promise(function (res, rej) {
        const t = db.transaction(store, mode);
        let req;
        try { req = fn(t.objectStore(store)); } catch (e) { rej(e); return; }
        t.oncomplete = function () { res(req ? req.result : undefined); };
        t.onerror = t.onabort = function () { rej(t.error); };
      });
    });
  }
  return {
    get: function (store, k) { return jalan(store, 'readonly', function (s) { return s.get(k); }).catch(function () { return mem[store].get(k); }); },
    set: function (store, k, v) {
      return jalan(store, 'readwrite', function (s) { return store === 'outbox' ? s.put(v) : s.put(v, k); })
        .catch(function () { mem[store].set(store === 'outbox' ? v.id : k, v); });
    },
    del: function (store, k) { return jalan(store, 'readwrite', function (s) { return s.delete(k); }).catch(function () { mem[store].delete(k); }); },
    semua: function (store) { return jalan(store, 'readonly', function (s) { return s.getAll(); }).catch(function () { return Array.from(mem[store].values()); }); },
    kosongkan: function (store) { return jalan(store, 'readwrite', function (s) { return s.clear(); }).catch(function () { mem[store].clear(); }); }
  };
})();

// ---------- status koneksi ----------
function setOnline(v) {
  if (S.online === v) return;
  S.online = v;
  if (typeof renderBanner === 'function') renderBanner();
  if (typeof renderHeader === 'function' && S.token) renderHeader();
  if (v && S.token) { kirimAntrean(); poll(); }
}

// ---------- fetch dengan batas waktu, percobaan ulang, dan pembukaan respons ----------
async function kirim(fn, body, o) {
  o = o || {};
  if (!API_SIAP) throw new Error('Alamat API belum diatur. Isi API_URL pada berkas config.js.');
  const maks = o.maks || 3;
  const batasWaktu = o.timeout || (o.tulis ? 70000 : 35000);
  if (!o.senyap) muat(1, !!o.blok);
  let galat = null;
  try {
    for (let i = 0; i < maks; i++) {
      if (navigator.onLine === false) { setOnline(false); throw new ErrJaringan('Tidak ada koneksi internet.', true); }
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const tm = ctrl ? setTimeout(function () { ctrl.abort(); }, batasWaktu) : 0;
      try {
        const res = await fetch(API_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // "simple request": tanpa preflight
          body: JSON.stringify(Object.assign({ fn: fn }, body)),
          signal: ctrl ? ctrl.signal : undefined,
          credentials: 'omit', cache: 'no-store', redirect: 'follow'
        });
        const teks = await res.text();
        clearTimeout(tm);
        let r;
        try { r = JSON.parse(teks); }
        catch (e) { throw new ErrJaringan('Server sedang sibuk dan mengirim respons tak terduga. Coba lagi sebentar.', false); }
        setOnline(true);
        return r;
      } catch (e) {
        clearTimeout(tm);
        if (e instanceof ErrJaringan) galat = e;
        else if (e && e.name === 'AbortError') galat = new ErrJaringan('Server terlalu lama merespons.', false);
        else galat = new ErrJaringan('Tidak dapat terhubung ke server. Periksa koneksi internet Anda.', true);
        if (galat.putus && navigator.onLine === false) break;
        if (i < maks - 1) await tidur(700 * (i + 1));
      }
    }
    if (galat && galat.putus) setOnline(false);
    throw galat;
  } finally {
    if (!o.senyap) muat(-1, !!o.blok);
  }
}

// Membuka {ok,data}; sesi habis -> keluar ke layar login.
function buka(r) {
  if (r && r.ok) return r.data;
  const pesan = (r && r.error) || 'Terjadi kesalahan pada server.';
  if (pesan === 'SESI_HABIS') sesiHabis();
  throw new Error(pesan);
}
async function apiCall(aksi, payload, o) {
  return buka(await kirim('api', { token: S.token, aksi: aksi, payload: payload || {} }, o));
}

// ---------- cache data: stale-while-revalidate ----------
function stabil(o) {
  if (o === null || typeof o !== 'object') return JSON.stringify(o);
  if (Array.isArray(o)) return '[' + o.map(stabil).join(',') + ']';
  return '{' + Object.keys(o).sort().map(function (k) { return JSON.stringify(k) + ':' + stabil(o[k]); }).join(',') + '}';
}
function kunciCache(aksi, payload) { return (S.user ? S.user.id_user : '-') + '|' + aksi + '|' + stabil(payload || {}); }

async function cacheAmbil(kunci) {
  let e = S.mem.get(kunci);
  if (!e) { e = await DB.get('cache', kunci); if (e) S.mem.set(kunci, e); }
  return e && Date.now() - e.t < CACHE_MAKS_UMUR ? e : null;
}
function cacheSimpan(kunci, d) {
  const e = { t: Date.now(), d: d };
  S.mem.set(kunci, e);
  return DB.set('cache', kunci, e);
}
async function cacheLengkap(item, bolehUsang) {
  for (let i = 0; i < item.length; i++) {
    const e = await cacheAmbil(kunciCache(item[i].aksi, item[i].payload));
    if (!e) return false;
    if (!bolehUsang && e.t < S.epochUsang) return false;
  }
  return true;
}
function bersihkanCache() { S.mem.clear(); return DB.kosongkan('cache'); }

// Muatan baca yang dibutuhkan tiap halaman (harus sama persis dengan yang dipanggil tampilannya).
function pTransaksi() { const f = S.filter; return { q: f.q, status: f.status, periode: f.periode, id_kartu: f.id_kartu, lingkup: f.lingkup || lingkupAwal() }; }
function pRekap() { return { periode: S.rekap.periode, id_kartu: S.rekap.id_kartu, lingkup: S.rekap.lingkup || lingkupAwal() }; }
function pRekon() { return { id_kartu: S.rekonKartu }; }
function itemBaca(v) {
  const it = [{ aksi: 'dashboard', payload: {} }];
  if (v === 'transaksi') it.push({ aksi: 'daftarTransaksi', payload: pTransaksi() });
  else if (v === 'persetujuan') it.push({ aksi: 'daftarTransaksi', payload: { status: 'Draft Request', lingkup: 'KELOLA' } });
  else if (v === 'rekon') it.push({ aksi: 'daftarMutasi', payload: pRekon() });
  else if (v === 'rekap') it.push({ aksi: 'rekap', payload: pRekap() });
  else if (v === 'kartu' && S.user.role === 'ADMIN') it.push({ aksi: 'daftarKartu', payload: {} });
  else if (v === 'pengguna') it.push({ aksi: 'daftarUser', payload: {} });
  else if (v === 'audit') it.push({ aksi: 'daftarLog', payload: {} });
  return it;
}

// Satu permintaan jaringan untuk seluruh data satu halaman (+ penanda versi).
async function ambilBatch(item, o) {
  const semua = item.concat([{ aksi: 'denyut', payload: {} }]);
  const r = await kirim('api', { token: S.token, aksi: 'batch', payload: { items: semua } }, o || {});
  const hasil = buka(r).hasil;
  let berubah = false;
  for (let i = 0; i < item.length; i++) {
    const h = hasil[i];
    if (!h || !h.ok) throw new Error((h && h.error) || 'Gagal memuat data.');
    const kunci = kunciCache(item[i].aksi, item[i].payload);
    const lama = await cacheAmbil(kunci);
    if (!lama || JSON.stringify(lama.d) !== JSON.stringify(h.data)) berubah = true;
    await cacheSimpan(kunci, h.data);
  }
  const dn = hasil[hasil.length - 1];
  if (dn && dn.ok && dn.data) S.versi = dn.data.v;
  return { berubah: berubah };
}

// Pembacaan tunggal untuk panggilan di dalam tampilan (cache dulu, jaringan bila usang/tidak ada).
async function bacaData(aksi, payload) {
  const kunci = kunciCache(aksi, payload);
  const e = await cacheAmbil(kunci);
  if (e && (e.t >= S.epochUsang || !S.online)) return e.d;
  try {
    const d = await apiCall(aksi, payload, {});
    await cacheSimpan(kunci, d);
    return d;
  } catch (err) {
    if (err.jaringan && e) return e.d;
    throw err;
  }
}

// Penulisan: aksi + data segar halaman aktif dalam SATU permintaan. Aksi lapangan antre saat offline.
async function tulisData(aksi, payload) {
  const p = Object.assign({}, payload);
  const idem = !!AKSI_IDEM[aksi];
  if (idem && !p._idem) p._idem = buatIdem();
  const bisaAntre = !!ANTRE_AKSI[aksi];
  if (bisaAntre && !S.online) return antrekan(aksi, p);
  const segar = itemBaca(S.view);
  const items = [{ aksi: aksi, payload: p }].concat(segar, [{ aksi: 'denyut', payload: {} }]);
  try {
    const r = await kirim('api', { token: S.token, aksi: 'batch', payload: { items: items } }, { tulis: true, blok: true, maks: idem ? 3 : 1 });
    const hasil = buka(r).hasil;
    const w = hasil[0];
    if (!w || !w.ok) throw new Error((w && w.error) || 'Perubahan gagal disimpan.');
    // Semua data tersimpan lama kini usang; simpan hanya data segar halaman aktif.
    S.epochUsang = Date.now();
    for (let i = 0; i < segar.length; i++) {
      const h = hasil[i + 1];
      if (h && h.ok) await cacheSimpan(kunciCache(segar[i].aksi, segar[i].payload), h.data);
    }
    const dn = hasil[hasil.length - 1];
    if (dn && dn.ok && dn.data) S.versi = dn.data.v;
    return w.data;
  } catch (e) {
    if (e.jaringan) {
      if (bisaAntre) return antrekan(aksi, p);
      throw new Error('Koneksi terputus saat menyimpan' + (idem ? '. Coba lagi setelah online.' : '. Periksa data terlebih dahulu sebelum mengulang, karena perubahan mungkin sudah tersimpan.'));
    }
    throw e;
  }
}

function panggil(aksi, payload) {
  return AKSI_BACA[aksi] ? bacaData(aksi, payload) : tulisData(aksi, payload);
}

// ---------- antrean pengiriman offline (outbox) ----------
function ringkasAntrean(aksi, p) {
  if (aksi === 'ajukanRequest') return (p.merchant || '') + ', ' + rp(p.nominal_estimasi);
  if (aksi === 'unggahStruk') return (p.idTrx || '') + ', ' + rp(p.nominal_struk) + ', ' + (p.merchant || '');
  return p.idTrx || '';
}
async function hitungAntrean() {
  if (!S.user) { S.antrean = 0; return 0; }
  const a = await DB.semua('outbox');
  S.antrean = a.filter(function (x) { return x.user === S.user.id_user; }).length;
  return S.antrean;
}
async function antrekan(aksi, p) {
  const item = {
    id: p._idem || buatIdem(), aksi: aksi, payload: p, user: S.user.id_user, dibuat: Date.now(),
    status: 'menunggu', galat: '', duplikat: false, ringkas: ringkasAntrean(aksi, p)
  };
  item.payload._idem = item.id;
  await DB.set('outbox', null, item);
  await hitungAntrean();
  renderBanner(); renderHeader();
  return { antre: true, id: item.id };
}
async function kirimAntrean() {
  if (S.menyinkron || !S.token || !S.online) return;
  S.menyinkron = true;
  let sukses = 0, ditolak = 0;
  try {
    const semua = (await DB.semua('outbox')).filter(function (x) { return x.user === S.user.id_user && x.status === 'menunggu'; })
      .sort(function (a, b) { return a.dibuat - b.dibuat; });
    for (let i = 0; i < semua.length; i++) {
      const it = semua[i];
      let r;
      try { r = await kirim('api', { token: S.token, aksi: it.aksi, payload: it.payload }, { tulis: true, senyap: true }); }
      catch (e) { if (e.jaringan) break; throw e; }
      if (r.ok) {
        if (r.data && r.data.duplikat) { it.status = 'gagal'; it.duplikat = true; it.galat = r.data.pesan || 'Kemungkinan data ganda.'; await DB.set('outbox', null, it); ditolak++; }
        else { await DB.del('outbox', it.id); sukses++; }
      } else if (r.error === 'SESI_HABIS') { sesiHabis(); break; }
      else { it.status = 'gagal'; it.galat = r.error || 'Ditolak server.'; await DB.set('outbox', null, it); ditolak++; }
    }
  } catch (e) { /* galat tak terduga: antrean tetap utuh */ }
  finally { S.menyinkron = false; }
  await hitungAntrean();
  renderBanner(); if (S.token) renderHeader();
  if (sukses) { S.epochUsang = Date.now(); toast(sukses + ' perubahan dari antrean berhasil dikirim.'); segarkanSenyap(); }
  if (ditolak) toast(ditolak + ' perubahan ditolak server. Buka Antrean untuk melihat alasannya.', 'err');
}
async function hapusAntrean(id) { await DB.del('outbox', id); await hitungAntrean(); renderBanner(); renderHeader(); formAntrean(); }
async function kirimUlangAntrean(id) {
  const semua = await DB.semua('outbox');
  const it = semua.filter(function (x) { return x.id === id; })[0];
  if (!it) return;
  await DB.del('outbox', id);
  if (it.duplikat) it.payload.abaikanDuplikat = true;       // pengguna memilih "Tetap kirim"
  it.id = buatIdem(); it.payload._idem = it.id; it.status = 'menunggu'; it.galat = ''; it.duplikat = false;
  await DB.set('outbox', null, it);
  await hitungAntrean(); renderBanner(); renderHeader();
  tutupModal();
  kirimAntrean();
}
async function hapusAntreanPengguna() {
  const semua = await DB.semua('outbox');
  for (let i = 0; i < semua.length; i++) if (S.user && semua[i].user === S.user.id_user) await DB.del('outbox', semua[i].id);
  S.antrean = 0;
}
async function formAntrean() {
  const semua = (await DB.semua('outbox')).filter(function (x) { return x.user === S.user.id_user; }).sort(function (a, b) { return a.dibuat - b.dibuat; });
  const waktu = function (t) { try { return new Date(t).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
  const isi = semua.length ? semua.map(function (it) {
    const gagal = it.status === 'gagal';
    return '<div class="panel mb-2 ' + (gagal ? 'border-buoy/40' : '') + '"><div class="flex items-start justify-between gap-3"><div class="min-w-0">' +
      '<div class="font-medium">' + esc(ANTRE_AKSI[it.aksi] || it.aksi) + '</div><div class="text-sm text-slate-600 break-words">' + esc(it.ringkas) + '</div>' +
      '<div class="text-xs text-slate-500 mt-0.5">Disimpan ' + esc(waktu(it.dibuat)) + '</div></div>' +
      '<span class="inline-block px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ' + (gagal ? 'bg-rose-100 text-rose-900' : 'bg-amber-100 text-amber-900') + '">' + (gagal ? 'Ditolak' : 'Menunggu') + '</span></div>' +
      (gagal ? '<p class="text-sm text-buoy mt-2">' + esc(it.galat) + '</p>' : '') +
      '<div class="flex gap-2 mt-3">' + (it.duplikat ? btn('Tetap kirim', "kirimUlangAntrean('" + esc(it.id) + "')", 'p', 'flex-1') : '') +
      btn('Hapus', "hapusAntrean('" + esc(it.id) + "')", 's', 'flex-1') + '</div></div>';
  }).join('') : kosong('Tidak ada perubahan yang menunggu dikirim.');
  modal('<p class="text-sm text-slate-600 mb-3">Perubahan yang dibuat saat offline dikirim otomatis begitu koneksi kembali. Limit dan status diperiksa server saat pengiriman.</p>' + isi +
    (semua.some(function (x) { return x.status === 'menunggu'; }) ? btn('Kirim sekarang', 'kirimAntreanManual()', 'p', 'w-full mt-2') : ''), 'Antrean pengiriman');
}
async function kirimAntreanManual() {
  if (!S.online) { toast('Masih offline. Perubahan akan dikirim otomatis saat koneksi kembali.', 'err'); return; }
  tutupModal(); await kirimAntrean();
}

// ---------- polling perubahan (near real-time) ----------
function intervalPoll() { return Date.now() - S.aktifTerakhir > 120000 ? POLL_MS * 3 : POLL_MS; }
async function poll() {
  if (!S.token || document.hidden || S.polling || !S.online) return;
  S.polling = true;
  try {
    const r = await kirim('api', { token: S.token, aksi: 'denyut', payload: {} }, { senyap: true, maks: 1, timeout: 15000 });
    if (r.ok) {
      const v = r.data.v;
      if (S.versi !== null && v !== S.versi) { S.versi = v; S.epochUsang = Date.now(); segarkanSenyap(); }
      else S.versi = v;
      if (S.antrean) kirimAntrean();
    } else if (r.error === 'SESI_HABIS') sesiHabis();
  } catch (e) { /* senyap: percobaan berikutnya akan menyusul */ }
  finally { S.polling = false; }
}
function mulaiPolling() {
  if (S.pollAktif) return;
  S.pollAktif = true;
  const jadwal = function () { S.pollTimer = setTimeout(function () { poll().then(jadwal, jadwal); }, intervalPoll()); };
  jadwal();
}
function hentikanPolling() { S.pollAktif = false; clearTimeout(S.pollTimer); S.pollTimer = null; }

// Memanaskan Apps Script (menghindari cold start saat login pertama).
function hangatkan() {
  if (!API_SIAP) return;
  try { fetch(API_URL + '?ping=1', { mode: 'no-cors', cache: 'no-store', credentials: 'omit' }).catch(function () { /* abaikan */ }); } catch (e) { /* abaikan */ }
}

;


/* ============================================================================
   KKP-CONTROL v2 — Klien (browser), multi-kartu
   ========================================================================== */

// ---------- Konstanta tampilan ----------
const STATUS_URUT = ['Draft Request', 'Disetujui', 'Pending Struk', 'Struk Terunggah', 'Cocok e-Statement', 'Masuk Paket SPJ', 'Lunas', 'Ditolak', 'Dibatalkan'];
const WARNA_STATUS = {
  'Draft Request': 'bg-amber-100 text-amber-900',
  'Disetujui': 'bg-sky-100 text-sky-900',
  'Pending Struk': 'bg-orange-100 text-orange-900',
  'Struk Terunggah': 'bg-indigo-100 text-indigo-900',
  'Cocok e-Statement': 'bg-teal-100 text-teal-900',
  'Masuk Paket SPJ': 'bg-violet-100 text-violet-900',
  'Lunas': 'bg-emerald-100 text-emerald-900',
  'Ditolak': 'bg-rose-100 text-rose-900',
  'Dibatalkan': 'bg-slate-200 text-slate-700',
  'COCOK': 'bg-emerald-100 text-emerald-900',
  'SELISIH': 'bg-amber-100 text-amber-900',
  'TANPA STRUK': 'bg-rose-100 text-rose-900',
  'KREDIT (ABAIKAN)': 'bg-slate-200 text-slate-700'
};
const TITIK_STATUS = {
  'Draft Request': 'bg-amber-500', 'Disetujui': 'bg-sky-500', 'Pending Struk': 'bg-orange-500', 'Struk Terunggah': 'bg-indigo-500',
  'Cocok e-Statement': 'bg-teal-500', 'Masuk Paket SPJ': 'bg-violet-500', 'Lunas': 'bg-emerald-500', 'Ditolak': 'bg-rose-400', 'Dibatalkan': 'bg-slate-400'
};
const NAV = {
  ADMIN: [['beranda', 'Beranda', 'home'], ['transaksi', 'Transaksi', 'list'], ['rekap', 'Rekap', 'chart'], ['pengguna', 'Pengguna', 'users'], ['kartu', 'Kartu', 'card'], ['audit', 'Audit', 'shield']],
  REGISTRAR: [['beranda', 'Beranda', 'home'], ['transaksi', 'Transaksi', 'list'], ['persetujuan', 'Setujui', 'check'], ['rekon', 'Rekon', 'sync'], ['rekap', 'Rekap', 'chart'], ['kartu', 'Kartu', 'card']],
  USER: [['beranda', 'Beranda', 'home'], ['transaksi', 'Transaksi', 'list'], ['rekap', 'Rekap', 'chart']]
};
const LABEL_ROLE = { ADMIN: 'Admin', REGISTRAR: 'Registrar', USER: 'Pengguna' };
const IKON = {
  home: 'M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 22V12h6v10',
  list: 'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01',
  chart: 'M18 20V10 M12 20V4 M6 20v-6',
  users: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M23 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75',
  card: 'M3 4h18a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M1 10h22',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
  check: 'M22 11.08V12a10 10 0 1 1-5.93-9.14 M22 4L12 14.01l-3-3',
  sync: 'M23 4v6h-6 M1 20v-6h6 M3.51 9a9 9 0 0 1 14.85-3.36L23 10 M1 14l4.64 4.36A9 9 0 0 0 20.49 15',
  out: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9',
  plus: 'M12 5v14 M5 12h14',
  camera: 'M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  lock: 'M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z M7 11V7a5 5 0 0 1 10 0v4',
  stop: 'M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86z M12 8v4 M12 16h.01',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71 M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8 M10 9H8'
};
const ik = function (n, c) { return '<svg class="' + (c || 'w-5 h-5') + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + IKON[n] + '"/></svg>'; };

// ---------- State ----------
const S = {
  token: null, user: null, view: 'beranda', dash: null, kategori: [],
  trxMap: {}, trxHal: 1, filter: { q: '', status: '', periode: '', id_kartu: '', lingkup: '' }, periodeList: [],
  rekap: { periode: '', id_kartu: '', lingkup: '' }, rekonKartu: '',
  userMap: {}, kartuAdmin: {}, mut: null, sibuk: 0, blok: 0,
  // PWA
  online: navigator.onLine !== false, versi: null, epochUsang: 0, antrean: 0, mem: new Map(), navId: 0,
  sudahRender: false, polling: false, pollAktif: false, pollTimer: null, menyinkron: false, sedangSenyap: false,
  ulangSenyap: false, tertunda: false, update: false, swReg: null, aksiAwal: '', aktifTerakhir: Date.now()
};
const VIEWS = { beranda: vBeranda, transaksi: vTransaksi, persetujuan: vPersetujuan, rekon: vRekon, rekap: vRekap, kartu: vKartu, pengguna: vPengguna, audit: vAudit };

// ---------- Utilitas ----------
const $ = function (s) { return document.querySelector(s); };
const esc = function (s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
};
const rp = function (n) {
  const v = Math.round(Number(n) || 0);
  return (v < 0 ? '-Rp ' : 'Rp ') + Math.abs(v).toLocaleString('id-ID');
};
const BLN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
function tglIndo(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s || '');
  return m ? Number(m[3]) + ' ' + BLN[Number(m[2]) - 1] + ' ' + m[1] : (s || '-');
}
function hariIniLokal() { return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }); }
function fmtInput(el) { const d = el.value.replace(/\D/g, ''); el.value = d ? Number(d).toLocaleString('id-ID') : ''; }
function angka(id) { return Number((document.getElementById(id).value || '').replace(/\D/g, '')) || 0; }
function nilai(id) { const e = document.getElementById(id); return e ? e.value.trim() : ''; }
function kb(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB'; }
function batas(v) { return Math.max(0, Math.min(100, v)); }

// Akses cepat ke data kartu & peran
const kartuList = function () { return S.dash ? S.dash.kartu : []; };
const kartuById = function (id) { return kartuList().filter(function (k) { return k.id_kartu === id; })[0]; };
const kartuPakai = function () { return kartuList().filter(function (k) { return k.status === 'AKTIF'; }); };
const kartuTerlihat = function () { return kartuList().filter(function (k) { return k.status !== 'NONAKTIF'; }); };
const banyakKartu = function () { return kartuTerlihat().length > 1; };
const bisaPakai = function () { return S.user.role === 'USER' || S.user.role === 'REGISTRAR'; };
const kelolaAda = function () { return !!(S.dash && S.dash.kelola.length); };
const lingkupAwal = function () { return S.user.role === 'REGISTRAR' ? (kelolaAda() ? 'KELOLA' : 'SAYA') : ''; };

function toast(msg, tipe) {
  const e = document.createElement('div');
  e.setAttribute('role', tipe === 'err' ? 'alert' : 'status');
  e.className = 'pointer-events-auto max-w-md rounded-lg px-4 py-3 text-sm font-medium text-white shadow-lg ' + (tipe === 'err' ? 'bg-buoy' : 'bg-tide-800');
  e.textContent = msg;
  $('#toast').appendChild(e);
  setTimeout(function () { e.remove(); }, tipe === 'err' ? 7000 : 3500);
}
// d = +1/-1. blok=true memasang penghalang sentuh (hanya untuk penulisan agar tidak terkirim ganda).
function muat(d, blok) {
  S.sibuk = Math.max(0, S.sibuk + d);
  if (blok) S.blok = Math.max(0, S.blok + d);
  const b = $('#bar'), k = $('#blok');
  if (b) b.classList.toggle('hidden', S.sibuk === 0);
  if (k) k.classList.toggle('hidden', S.blok === 0);
}

// ---------- Modal ----------
function modal(isi, judul, lebar) {
  $('#modal').innerHTML =
    '<div class="fixed inset-0 z-40 flex items-end md:items-center justify-center" role="dialog" aria-modal="true" aria-label="' + esc(judul) + '">' +
    '<div class="absolute inset-0 bg-tide-900/55" onclick="tutupModal()"></div>' +
    '<div class="relative bg-white w-full ' + (lebar || 'md:max-w-lg') + ' rounded-t-2xl md:rounded-2xl max-h-[92dvh] overflow-y-auto overscroll-contain p-5 aman-bawah shadow-2xl">' +
    '<div class="flex items-start justify-between gap-4 mb-4"><h3 class="font-semibold text-lg leading-snug">' + esc(judul) + '</h3>' +
    '<button onclick="tutupModal()" class="shrink-0 w-11 h-11 -mt-2 -mr-2 flex items-center justify-center rounded-full text-slate-400 hover:text-slate-700 hover:bg-tide-50 text-3xl leading-none" aria-label="Tutup">&times;</button></div>' +
    isi + '<div class="h-4"></div></div></div>';
  document.body.classList.add('modal-buka');
}
function tutupModal() {
  $('#modal').innerHTML = '';
  document.body.classList.remove('modal-buka');
  if (S.tertunda) { S.tertunda = false; setTimeout(segarkanSenyap, 250); }   // muat ulang yang tertahan saat modal terbuka
}

function tanya(judul, pesan, labelYa, bahaya) {
  return new Promise(function (res) {
    $('#modal2').innerHTML =
      '<div class="fixed inset-0 z-50 flex items-center justify-center p-4" role="alertdialog" aria-modal="true">' +
      '<div class="absolute inset-0 bg-tide-900/60"></div>' +
      '<div class="relative bg-white rounded-2xl p-5 w-full max-w-sm shadow-2xl">' +
      '<h3 class="font-semibold text-lg">' + esc(judul) + '</h3><p class="text-sm text-slate-600 mt-2">' + esc(pesan) + '</p>' +
      '<div class="flex gap-2 mt-5"><button class="btn btn-s flex-1" onclick="window.__tq(false)">Batal</button>' +
      '<button class="btn ' + (bahaya ? 'btn-d' : 'btn-p') + ' flex-1" onclick="window.__tq(true)">' + esc(labelYa || 'Ya') + '</button></div></div></div>';
    window.__tq = function (v) { $('#modal2').innerHTML = ''; res(v); };
  });
}
function mintaTeks(judul, label, labelAksi, bahaya) {
  return new Promise(function (res) {
    $('#modal2').innerHTML =
      '<div class="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true">' +
      '<div class="absolute inset-0 bg-tide-900/60"></div>' +
      '<div class="relative bg-white rounded-2xl p-5 w-full max-w-sm shadow-2xl">' +
      '<h3 class="font-semibold text-lg">' + esc(judul) + '</h3>' +
      '<label class="lbl mt-3" for="mtTeks">' + esc(label) + '</label><textarea id="mtTeks" class="fld" rows="3" maxlength="250"></textarea>' +
      '<div class="flex gap-2 mt-4"><button class="btn btn-s flex-1" onclick="window.__mt(false)">Batal</button>' +
      '<button class="btn ' + (bahaya ? 'btn-d' : 'btn-p') + ' flex-1" onclick="window.__mt(true)">' + esc(labelAksi || 'Kirim') + '</button></div></div></div>';
    setTimeout(function () { const e = document.getElementById('mtTeks'); if (e) e.focus(); }, 50);
    window.__mt = function (ok) {
      const v = (document.getElementById('mtTeks').value || '').trim();
      if (ok && !v) { toast('Isi terlebih dahulu.', 'err'); return; }
      $('#modal2').innerHTML = '';
      res(ok ? v : null);
    };
  });
}

// ---------- Komponen kecil ----------
const pill = function (s) { return '<span class="inline-block px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ' + (WARNA_STATUS[s] || 'bg-slate-100 text-slate-700') + '">' + esc(s) + '</span>'; };
const btn = function (label, fn, jenis, ekstra) { return '<button class="btn btn-' + (jenis || 'p') + ' ' + (ekstra || '') + '" onclick="' + fn + '">' + label + '</button>'; };
const kosong = function (teks) { return '<div class="panel text-center text-sm text-slate-500 py-8">' + esc(teks) + '</div>'; };
const panelError = function (msg) { return '<div class="panel border-buoy/40"><p class="text-buoy font-medium">Gagal memuat halaman</p><p class="text-sm mt-1">' + esc(msg) + '</p>' + btn('Coba lagi', 'segarkan()', 's', 'mt-3') + '</div>'; };
const tagKartu = function (label) { return '<span class="inline-block text-[11px] leading-5 px-1.5 rounded bg-tide-50 text-tide-700 border border-tide-100 max-w-full truncate align-middle">' + esc(label) + '</span>'; };
function daftarkan(arr) { (arr || []).forEach(function (t) { S.trxMap[t.id_trx] = t; }); }

function segmen(opsi, aktif, fnPrefix) {
  return '<div class="inline-flex rounded-lg border border-tide-200 bg-white p-0.5 text-sm" role="group">' +
    opsi.map(function (o) {
      const on = o[0] === aktif;
      return '<button onclick="' + fnPrefix + "('" + o[0] + "')" + '" aria-pressed="' + on + '" class="px-3 py-2.5 min-h-[44px] rounded-md font-medium ' + (on ? 'bg-tide-800 text-white' : 'text-tide-800 hover:bg-tide-50') + '">' + o[1] + '</button>';
    }).join('') + '</div>';
}

function bar(label, nilaiBar, maks, sub, warna) {
  return '<div class="mb-3"><div class="flex justify-between gap-3 text-sm"><span class="font-medium truncate">' + esc(label) + '</span><span class="angka shrink-0">' + rp(nilaiBar) + '</span></div>' +
    '<div class="h-2 rounded-full bg-tide-50 mt-1 overflow-hidden"><div class="h-2 rounded-full ' + (warna || 'bg-tide-500') + '" style="width:' + (maks > 0 ? Math.max(1, nilaiBar / maks * 100) : 0) + '%"></div></div>' +
    (sub ? '<div class="text-xs text-slate-500 mt-0.5">' + sub + '</div>' : '') + '</div>';
}

// ============================================================================
// SESI & LOGIN
// ============================================================================
// Token disimpan di localStorage agar aplikasi terpasang tetap masuk saat dibuka kembali
// (masa berlaku sesungguhnya ditentukan server: 6 jam sejak aktivitas terakhir).
const KUNCI_SESI = 'kkp_sesi_v3';
function simpanSesi() { try { localStorage.setItem(KUNCI_SESI, JSON.stringify({ token: S.token, user: S.user, t: Date.now() })); } catch (e) { /* diabaikan */ } }
function hapusSesi() { try { localStorage.removeItem(KUNCI_SESI); } catch (e) { /* diabaikan */ } }
function muatSesi() {
  try {
    const o = JSON.parse(localStorage.getItem(KUNCI_SESI) || 'null');
    if (o && o.token && o.user && o.user.id_user && Date.now() - o.t < 7 * 86400000) return o;
  } catch (e) { /* diabaikan */ }
  return null;
}

const KUNCI_VIEW = 'kkp_view_v3';
function viewSah(v) {
  return !!(v && VIEWS[v] && S.user && NAV[S.user.role].some(function (n) { return n[0] === v; }));
}
function simpanView(v) {
  try { sessionStorage.setItem(KUNCI_VIEW, v); } catch (e) { /* diabaikan */ }
  if (location.hash !== '#' + v) {
    try { history.replaceState(null, '', '#' + v); } catch (e) { location.hash = v; }
  }
}

function mulai() {
  const o = muatSesi();
  if (o) {
    S.token = o.token; S.user = o.user;
    const q = new URLSearchParams(location.search);       // pintasan dari ikon aplikasi: ?view=...&aksi=request
    const vQuery = q.get('view');
    const vHash = String(location.hash || '').replace(/^#/, '');
    let vStore = '';
    try { vStore = sessionStorage.getItem(KUNCI_VIEW) || ''; } catch (e) { /* diabaikan */ }
    if (viewSah(vQuery)) S.view = vQuery;
    else if (viewSah(vHash)) S.view = vHash;
    else if (viewSah(vStore)) S.view = vStore;
    S.aksiAwal = q.get('aksi') || '';
    if (q.has('view') || q.has('aksi') || q.has('source')) {
      try { history.replaceState(null, '', location.pathname + (S.view && S.view !== 'beranda' ? '#' + S.view : '')); } catch (e) { /* diabaikan */ }
    }
    bukaShell();
  } else renderLogin();
  lepasSplash();
}

function renderLogin(pesan) {
  tutupModal();
  $('#root').innerHTML =
    '<main class="layar flex flex-col justify-center px-5 py-10 max-w-md mx-auto aman-atas aman-bawah">' +
    '<div class="mb-8"><div class="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-tide-900 text-white mb-4">' + ik('card', 'w-7 h-7') + '</div>' +
    '<h1 class="text-2xl font-bold leading-tight">KKP Control</h1>' +
    '<p class="text-slate-600 mt-1">Kendali pemakaian Kartu Kredit Pemerintah: limit, struk, dan rekonsiliasi untuk semua kartu dalam satu tempat.</p></div>' +
    (API_SIAP ? '' : '<div class="rounded-lg bg-red-50 border border-red-200 text-red-900 text-sm p-3 mb-4" role="alert"><b>API belum dikonfigurasi.</b> Isi <code>API_URL</code> pada berkas <code>config.js</code> dengan URL Web App Apps Script (berakhiran <code>/exec</code>).</div>') +
    '<form class="panel space-y-4" onsubmit="aksiLogin(event)">' +
    (pesan ? '<div class="rounded-lg bg-amber-50 border border-amber-200 text-amber-900 text-sm p-3" role="alert">' + esc(pesan) + '</div>' : '') +
    '<div><label class="lbl" for="lgId">ID atau email</label><input id="lgId" class="fld" autocomplete="username" autocapitalize="none" enterkeyhint="next" required></div>' +
    '<div><label class="lbl" for="lgPin">PIN</label><input id="lgPin" class="fld" type="password" inputmode="numeric" autocomplete="current-password" enterkeyhint="go" required></div>' +
    '<div id="lgErr" class="text-sm text-buoy font-medium hidden" role="alert"></div>' +
    '<button id="lgBtn" class="btn btn-p w-full" type="submit">Masuk</button></form>' +
    '<p class="text-xs text-slate-500 mt-4">Lupa PIN? Minta Admin untuk mereset. Akun NONAKTIF tidak dapat masuk.</p>' +
    '<div id="instalLogin" class="mt-4"></div></main>';
  tampilInstalLogin();
}

async function aksiLogin(ev) {
  ev.preventDefault();
  const tombol = $('#lgBtn'), err = $('#lgErr');
  err.classList.add('hidden');
  tombol.disabled = true;
  tombol.textContent = 'Memeriksa…';
  try {
    const r = await kirim('login', { identitas: nilai('lgId'), pin: document.getElementById('lgPin').value }, { maks: 2, timeout: 40000, blok: true });
    if (!r || !r.ok) throw new Error((r && r.error) || 'Gagal masuk.');
    S.token = r.data.token; S.user = r.data.user; S.view = 'beranda'; S.trxHal = 1;
    S.filter = { q: '', status: '', periode: '', id_kartu: '', lingkup: '' };
    S.rekap = { periode: '', id_kartu: '', lingkup: '' }; S.rekonKartu = '';
    S.epochUsang = Date.now(); S.versi = null;
    simpanSesi();
    bukaShell();
  } catch (e) {
    tombol.disabled = false; tombol.textContent = 'Masuk';
    err.textContent = e.message; err.classList.remove('hidden');
  }
}

// Keluar di sisi klien. Antrean offline sengaja dibiarkan agar tidak hilang saat sesi habis.
function keluarLokal(pesan) {
  if (!S.token && !S.user) { if (pesan) renderLogin(pesan); return; }
  hapusSesi();
  try { sessionStorage.removeItem(KUNCI_VIEW); } catch (e) { /* diabaikan */ }
  if (location.hash) { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* diabaikan */ } }
  hentikanPolling();
  S.token = null; S.user = null; S.dash = null; S.trxMap = {}; S.versi = null; S.antrean = 0;
  bersihkanCache();
  document.body.classList.remove('modal-buka');
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', '#0f2a37');
  renderLogin(pesan);
}
function sesiHabis() { keluarLokal('Sesi berakhir. Silakan masuk kembali.'); }
async function keluar() {
  if (S.antrean) {
    const ya = await tanya('Keluar dengan antrean?', S.antrean + ' perubahan belum terkirim akan dihapus bila Anda keluar. Lanjutkan?', 'Keluar dan hapus', true);
    if (!ya) return;
    await hapusAntreanPengguna();
  }
  const t = S.token;
  tutupModal();
  keluarLokal();
  kirim('logout', { token: t }, { senyap: true, maks: 1, timeout: 10000 }).catch(function () { /* abaikan */ });
}

// ============================================================================
// KERANGKA APLIKASI
// ============================================================================
function bukaShell() {
  $('#root').innerHTML =
    '<div class="layar pb-[calc(8.5rem+env(safe-area-inset-bottom))] md:pb-10">' +
    '<header id="hdr" class="sticky top-0 z-30"></header>' +
    '<div id="banner"></div>' +
    '<nav id="nav" class="fixed bottom-0 inset-x-0 z-30 bg-white border-t border-tide-100 aman-bawah md:static md:border-0 md:bg-transparent md:mt-3" aria-label="Menu utama"></nav>' +
    '<main id="konten" class="max-w-5xl mx-auto px-4 py-4" aria-live="polite"></main>' +
    '<div id="fab"></div></div>';
  renderHeader(); renderBanner();
  mulaiPolling();
  hitungAntrean().then(function () { renderBanner(); renderHeader(); if (S.antrean) kirimAntrean(); });
  pindah(S.view || 'beranda');
}

function ringkasKartu() {
  const k = kartuTerlihat();
  if (!k.length) return 'Belum ada kartu aktif';
  const hold = k.filter(function (x) { return x.status === 'HOLD'; }).length;
  if (k.length === 1) return k[0].label + (hold ? ' di-HOLD' : ' aktif');
  return k.length + ' kartu' + (hold ? ', ' + hold + ' di-HOLD' : ' aktif');
}
function inisial(nama) {
  const p = String(nama || '?').trim().split(/\s+/);
  return ((p[0] || '?').charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
}

function renderHeader() {
  const h = $('#hdr');
  if (!h || !S.user) return;
  const k = kartuTerlihat();
  const semuaHold = k.length > 0 && k.every(function (x) { return x.status === 'HOLD'; });
  h.className = 'sticky top-0 z-30 aman-atas text-white transition-colors ' + (semuaHold ? 'bg-buoy' : 'bg-tide-900');
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.setAttribute('content', semuaHold ? '#b8321f' : '#0f2a37');
  h.innerHTML =
    '<div class="max-w-5xl mx-auto pl-4 pr-2 sm:pr-4 py-2 flex items-center justify-between gap-1 sm:gap-2">' +
    '<div class="min-w-0 flex-1"><div class="font-semibold leading-tight flex items-center gap-2">KKP Control' +
    '<span class="inline-block w-2 h-2 rounded-full ' + (S.online ? 'bg-emerald-400' : 'bg-amber-300') + '" title="' + (S.online ? 'Online' : 'Offline') + '" role="img" aria-label="' + (S.online ? 'Online' : 'Offline') + '"></span></div>' +
    '<div class="text-xs text-white/75 truncate">' + (S.dash ? esc(ringkasKartu()) : 'Memuat…') + '</div></div>' +
    (S.antrean ? '<button onclick="formAntrean()" class="ikon-btn relative" aria-label="Antrean pengiriman: ' + S.antrean + ' perubahan">' + ik('list') +
      '<span class="absolute top-1 right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-amber-400 text-tide-900 text-[11px] font-bold flex items-center justify-center">' + S.antrean + '</span></button>' : '') +
    '<button onclick="segarkanPaksa()" class="ikon-btn" aria-label="Muat ulang data">' + ik('sync') + '</button>' +
    '<button onclick="formProfil()" class="flex items-center gap-2 rounded-full bg-white/10 hover:bg-white/20 active:bg-white/25 h-11 pl-1 pr-1 sm:pr-4 shrink-0" aria-label="Menu akun">' +
    '<span class="w-9 h-9 rounded-full bg-white/20 flex items-center justify-center text-sm font-semibold">' + esc(inisial(S.user.nama)) + '</span>' +
    '<span class="hidden sm:block text-sm truncate max-w-[10rem]">' + esc(S.user.nama) + '</span></button></div>';
}

function renderNav() {
  const nav = $('#nav');
  if (!nav) return;
  const item = NAV[S.user.role].map(function (n) {
    const aktif = n[0] === S.view;
    return '<button onclick="pindah(\'' + n[0] + '\')" aria-current="' + (aktif ? 'page' : 'false') + '" class="flex-1 md:flex-none min-h-[58px] md:min-h-[44px] flex flex-col md:flex-row items-center justify-center gap-0.5 md:gap-2 py-1.5 md:px-4 md:rounded-full text-[11px] md:text-sm font-medium ' +
      (aktif ? 'text-tide-800 md:bg-tide-800 md:text-white' : 'text-slate-500 active:bg-tide-50 md:text-tide-800 md:bg-white md:border md:border-tide-100') + '">' +
      ik(n[2], 'w-6 h-6 md:w-5 md:h-5') + '<span>' + n[1] + '</span></button>';
  }).join('');
  nav.innerHTML = '<div class="flex md:gap-2 md:max-w-5xl md:mx-auto md:px-4 md:overflow-x-auto">' + item + '</div>';
}

// Tombol aksi mengambang untuk pemakai kartu (USER dan REGISTRAR).
function renderFab() {
  const f = $('#fab');
  if (!f) return;
  const tampil = !!S.user && bisaPakai() && (S.view === 'beranda' || S.view === 'transaksi') && kartuPakai().length > 0;
  f.innerHTML = tampil
    ? '<button onclick="formRequest()" class="fixed right-4 z-20 bottom-[calc(5rem+env(safe-area-inset-bottom))] md:bottom-8 md:right-8 h-14 pl-4 pr-5 rounded-full bg-tide-700 active:bg-tide-800 text-white shadow-lg shadow-tide-900/30 flex items-center gap-2 font-semibold" aria-label="Ajukan Pre-Request">' + ik('plus', 'w-6 h-6') + '<span>Pre-Request</span></button>'
    : '';
}

function tampilSkeleton() {
  const k = $('#konten');
  if (!k) return;
  const blok = '<div class="rounded-xl bg-white border border-tide-100 p-4 animate-pulse"><div class="h-3 w-1/3 bg-tide-100 rounded"></div><div class="h-7 w-2/3 bg-tide-100 rounded mt-3"></div><div class="h-3 w-full bg-tide-50 rounded mt-4"></div><div class="h-3 w-4/5 bg-tide-50 rounded mt-2"></div></div>';
  k.innerHTML = '<div class="space-y-4" role="status" aria-busy="true" aria-label="Memuat">' + blok + blok + blok + '</div>';
}

// Menggambar halaman dari data yang sudah ada di cache.
async function renderView(v) {
  S.dash = await panggil('dashboard');
  S.kategori = S.dash.kategori;
  renderHeader(); renderFab();
  await VIEWS[v]();
}

// Navigasi: data cache langsung tampil (stale-while-revalidate); bila belum ada, satu permintaan batch.
async function pindah(v) {
  S.view = v;
  simpanView(v);
  const tok = ++S.navId;
  S.sudahRender = false;
  renderNav(); renderFab();
  const item = itemBaca(v);
  const timer = setTimeout(function () { if (tok === S.navId && !S.sudahRender) tampilSkeleton(); }, 180);
  try {
    let dariCache = await cacheLengkap(item, false);
    if (!dariCache) {
      try { await ambilBatch(item, {}); }
      catch (e) {
        if (e.jaringan && await cacheLengkap(item, true)) dariCache = true;     // offline: pakai data terakhir
        else throw e;
      }
    }
    if (tok !== S.navId) return;
    await renderView(v);
    if (tok !== S.navId) return;
    S.sudahRender = true;
    window.scrollTo(0, 0);
    if (dariCache && S.online) {
      ambilBatch(item, { senyap: true })
        .then(function (r) { if (r.berubah && tok === S.navId) segarkanSenyap(); })
        .catch(function () { /* senyap */ });
    }
    if (S.aksiAwal === 'request' && bisaPakai()) { S.aksiAwal = ''; setTimeout(formRequest, 250); }
  } catch (e) {
    if (e.message !== 'SESI_HABIS' && tok === S.navId && $('#konten')) $('#konten').innerHTML = panelError(e.message);
  } finally { clearTimeout(timer); }
}

// Menyegarkan halaman aktif tanpa kedip dan tanpa kehilangan posisi gulir.
async function segarkanSenyap() {
  if (!S.token || !S.dash || !S.user) return;
  const ae = document.activeElement;
  const mengetik = ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && $('#konten') && $('#konten').contains(ae);
  if (document.body.classList.contains('modal-buka') || mengetik) { S.tertunda = true; return; }
  if (S.sedangSenyap) { S.ulangSenyap = true; return; }
  S.sedangSenyap = true;
  const v = S.view, item = itemBaca(v);
  try {
    if (!(await cacheLengkap(item, false))) await ambilBatch(item, { senyap: true });
    if (v !== S.view) return;
    const y = window.scrollY;
    await renderView(v);
    window.scrollTo(0, y);
  } catch (e) {
    if (e.message !== 'SESI_HABIS' && !e.jaringan) toast(e.message, 'err');
  } finally {
    S.sedangSenyap = false;
    if (S.ulangSenyap) { S.ulangSenyap = false; segarkanSenyap(); }
  }
}
function segarkan() { return segarkanSenyap(); }

// ============================================================================
// BERANDA
// ============================================================================
function heroKartu(k) {
  const l = k.limit, P = l.plafon || 1;
  const b = batas(l.belumLunas / P * 100);
  const r = batas(Math.min(100 - b, l.requestAktif / P * 100));
  const s = batas(100 - b - r);
  const hari = k.siklus.sisaHari;
  const chip = k.status === 'HOLD'
    ? '<span class="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-buoy text-white">HOLD</span>'
    : (k.status === 'NONAKTIF' ? '<span class="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-200 text-slate-700">Nonaktif</span>'
      : '<span class="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-900">Aktif</span>');
  return '<section class="rounded-2xl bg-white border ' + (k.status === 'HOLD' ? 'border-buoy/60' : 'border-tide-100') + ' p-5 ' + (k.status === 'NONAKTIF' ? 'opacity-70' : '') + '" aria-label="' + esc(k.label) + '">' +
    '<div class="flex items-start justify-between gap-3"><div class="min-w-0"><div class="font-semibold truncate">' + esc(k.label) + '</div>' +
    '<div class="text-xs text-slate-500 truncate">Registrar: ' + esc(k.registrar) + (k.kelola ? ' (Anda)' : '') + '</div></div>' + chip + '</div>' +
    (k.status === 'HOLD' ? '<div class="mt-3 rounded-lg bg-red-50 border border-red-200 text-red-900 text-sm p-3" role="alert"><span class="font-medium">Penggunaan dihentikan:</span> ' + esc(k.alasan || 'alasan tidak tercatat') + '</div>' : '') +
    '<div class="text-sm text-slate-600 mt-3">Sisa limit virtual</div>' +
    '<div class="angka text-3xl font-semibold ' + (l.sisa < 0 ? 'text-buoy' : 'text-tide-900') + '">' + rp(l.sisa) + '</div>' +
    '<div class="text-sm text-slate-500">dari plafon ' + rp(l.plafon) + '</div>' +
    '<div class="h-4 rounded-md bg-tide-50 overflow-hidden flex mt-3" role="img" aria-label="Komposisi limit ' + esc(k.label) + '">' +
    '<div class="bg-tide-600" style="width:' + b + '%"></div><div class="bg-amber-400" style="width:' + r + '%"></div><div class="' + (l.sisa < 0 ? 'bg-buoy' : 'bg-kelp') + '" style="width:' + s + '%"></div></div>' +
    '<dl class="grid grid-cols-2 gap-3 mt-3 text-sm">' +
    '<div><dt class="flex items-center gap-1.5 text-slate-500"><span class="w-2.5 h-2.5 rounded-sm bg-tide-600"></span>Belum lunas</dt><dd class="angka font-medium">' + rp(l.belumLunas) + '</dd></div>' +
    '<div><dt class="flex items-center gap-1.5 text-slate-500"><span class="w-2.5 h-2.5 rounded-sm bg-amber-400"></span>Request aktif</dt><dd class="angka font-medium">' + rp(l.requestAktif) + '</dd></div></dl>' +
    '<div class="mt-4 pt-3 border-t border-tide-50 flex items-center justify-between gap-3 text-sm"><div class="text-slate-600">Tagihan ' + esc(k.siklus.periode) + ', jatuh tempo <span class="font-medium text-tide-900">' + tglIndo(k.siklus.jatuhTempo) + '</span></div>' +
    '<div class="text-right shrink-0"><span class="angka text-lg font-semibold ' + (hari <= 3 ? 'text-buoy' : 'text-tide-800') + '">' + (hari >= 0 ? hari : 0) + '</span> <span class="text-xs text-slate-500">hari</span></div></div></section>';
}

function vBeranda() {
  const d = S.dash, role = S.user.role;
  let h = '';
  const kartu = kartuList();
  if (!kartu.length) {
    h += '<div class="panel mb-4"><p class="font-medium">Belum ada kartu terdaftar.</p><p class="text-sm text-slate-600 mt-1">' +
      (role === 'ADMIN' ? 'Tambahkan kartu pertama di menu Kartu.' : 'Hubungi Admin untuk mendaftarkan kartu.') + '</p>' +
      (role === 'ADMIN' ? btn('Buka menu Kartu', "pindah('kartu')", 'p', 'mt-3') : '') + '</div>';
  } else {
    h += '<div class="grid gap-4 ' + (kartu.length > 1 ? 'md:grid-cols-2' : '') + ' mb-4">' + kartu.map(heroKartu).join('') + '</div>';
  }

  if (bisaPakai()) {
    h += '<div class="mb-4">' + btn(ik('plus') + 'Ajukan Pre-Request', 'formRequest()', 'p', 'w-full md:w-auto') + '</div>';
    h += '<h2 class="font-semibold mb-2">Perlu tindakan Anda</h2>';
    if (d.tugas.length) { daftarkan(d.tugas); h += '<div class="space-y-2 mb-4">' + d.tugas.map(itemTrx).join('') + '</div>'; }
    else h += '<div class="mb-4">' + kosong('Tidak ada transaksi Anda yang menunggu struk.') + '</div>';
  }

  if (role === 'REGISTRAR') {
    h += '<h2 class="font-semibold mb-2">Menunggu persetujuan Anda <span class="text-slate-500 font-normal">(' + d.antrean.length + ')</span></h2>';
    if (!kelolaAda()) {
      h += '<div class="mb-4">' + kosong('Anda belum ditetapkan sebagai Registrar untuk kartu mana pun. Hubungi Admin.') + '</div>';
    } else if (d.antrean.length) {
      daftarkan(d.antrean);
      h += '<div class="space-y-2 mb-4">' + d.antrean.slice(0, 5).map(itemPersetujuan).join('') + '</div>';
      if (d.antrean.length > 5) h += '<div class="mb-4">' + btn('Lihat semua antrean', "pindah('persetujuan')", 's') + '</div>';
    } else h += '<div class="mb-4">' + kosong('Tidak ada Pre-Request yang menunggu.') + '</div>';
    if (d.mutasiTanpaStruk > 0) {
      h += '<div class="panel mb-4 border-amber-300 bg-amber-50"><div class="font-medium text-amber-900">' + d.mutasiTanpaStruk + ' mutasi bank belum punya struk</div>' +
        '<p class="text-sm text-amber-900/80 mt-1">Cocokkan manual atau tindak lanjuti ke pengguna terkait.</p>' + btn('Buka rekonsiliasi', "pindah('rekon')", 's', 'mt-3') + '</div>';
    }
  }

  if (role === 'ADMIN') {
    h += '<div class="panel mb-4 flex items-center justify-between"><div><div class="font-medium">Pengguna terdaftar</div>' +
      '<div class="text-sm text-slate-600">' + d.jumlahUser.aktif + ' aktif, ' + d.jumlahUser.nonaktif + ' nonaktif</div></div>' + btn('Kelola', "pindah('pengguna')", 's') + '</div>';
  }

  const labelHitung = { SAYA: 'Transaksi saya', KELOLA: 'Transaksi pada kartu yang saya pegang', SEMUA: 'Semua transaksi' }[d.lingkupHitung];
  const total = STATUS_URUT.reduce(function (a, st) { return a + (d.hitung[st] || 0); }, 0);
  h += '<h2 class="font-semibold mb-2">' + labelHitung + ' <span class="text-slate-500 font-normal">(' + total + ')</span></h2>' +
    '<div class="panel p-0 divide-y divide-tide-50 overflow-hidden">' +
    STATUS_URUT.map(function (st) {
      return '<button onclick="lihatStatus(\'' + st + '\')" class="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-tide-50">' +
        '<span class="flex items-center gap-2.5"><span class="w-2.5 h-2.5 rounded-full ' + TITIK_STATUS[st] + '"></span>' + st + '</span>' +
        '<span class="angka font-semibold">' + (d.hitung[st] || 0) + '</span></button>';
    }).join('') + '</div>';

  $('#konten').innerHTML = h;
}
function lihatStatus(st) {
  S.filter = { q: '', status: st, periode: '', id_kartu: '', lingkup: S.dash.lingkupHitung === 'KELOLA' ? 'KELOLA' : (S.user.role === 'REGISTRAR' ? 'SAYA' : '') };
  pindah('transaksi');
}

// ============================================================================
// DAFTAR TRANSAKSI & DETAIL
// ============================================================================
function itemTrx(t) {
  const pemilik = S.user.role !== 'USER' ? esc(t.nama_user) + ', ' : '';
  let flag = '';
  if (t.selisih) flag += '<span class="text-xs text-amber-800 bg-amber-50 rounded px-1.5 py-0.5">Selisih ' + rp(t.selisih) + '</span> ';
  if (t.status === 'Pending Struk') flag += '<span class="text-xs text-orange-800 bg-orange-50 rounded px-1.5 py-0.5">Struk belum ada</span>';
  return '<button onclick="detailTrx(\'' + esc(t.id_trx) + '\')" class="w-full min-w-0 text-left bg-white rounded-xl border border-tide-100 p-3.5 hover:border-tide-300">' +
    '<div class="flex justify-between gap-3"><div class="min-w-0"><div class="text-xs text-slate-500 truncate">' + esc(t.id_trx) + '</div>' +
    '<div class="font-medium truncate">' + esc(t.merchant) + '</div>' +
    '<div class="text-sm text-slate-600 truncate">' + pemilik + esc(t.kategori) + '</div>' +
    (banyakKartu() && t.label_kartu ? '<div class="mt-1 max-w-full">' + tagKartu(t.label_kartu) + '</div>' : '') + '</div>' +
    '<div class="text-right shrink-0"><div class="angka font-semibold">' + rp(t.nominal_efektif) + '</div><div class="mt-1">' + pill(t.status) + '</div></div></div>' +
    (flag ? '<div class="mt-2">' + flag + '</div>' : '') + '</button>';
}

function itemPersetujuan(t) {
  const sendiri = t.id_user === S.user.id_user;
  return '<div data-trx="' + esc(t.id_trx) + '" class="bg-white rounded-xl border border-tide-100 p-4">' +
    '<div class="flex justify-between gap-3"><div class="min-w-0"><div class="text-xs text-slate-500">' + esc(t.id_trx) + ', diajukan ' + esc(t.tgl_request) + '</div>' +
    '<div class="font-semibold">' + esc(t.merchant) + '</div><div class="text-sm text-slate-600">' + esc(t.nama_user) + ', ' + esc(t.kategori) + '</div>' +
    '<div class="mt-1">' + tagKartu(t.label_kartu) + (sendiri ? ' <span class="inline-block text-[11px] leading-5 px-1.5 rounded bg-amber-100 text-amber-900">Pengajuan Anda sendiri</span>' : '') + '</div></div>' +
    '<div class="angka font-semibold text-right shrink-0">' + rp(t.nominal_estimasi) + '</div></div>' +
    '<dl class="text-sm mt-2 grid grid-cols-2 gap-x-3 gap-y-1"><dt class="text-slate-500">Kode akun</dt><dd class="text-right">' + esc(t.kode_akun) + '</dd>' +
    '<dt class="text-slate-500">Surat tugas</dt><dd class="text-right break-words">' + esc(t.no_surat_tugas) + '</dd>' +
    '<dt class="text-slate-500">Rencana transaksi</dt><dd class="text-right">' + tglIndo(t.tgl_trx) + '</dd></dl>' +
    '<p class="text-sm mt-2 text-slate-700">' + esc(t.tujuan) + '</p>' +
    '<div class="flex gap-2 mt-3">' + btn('Tolak', "putusan('" + esc(t.id_trx) + "','TOLAK')", 's', 'flex-1') + btn('Setujui', "putusan('" + esc(t.id_trx) + "','SETUJU')", 'k', 'flex-1') + '</div></div>';
}

const TRX_PER_HAL = 20;
async function vTransaksi() {
  const f = S.filter, role = S.user.role;
  const lingkup = f.lingkup || lingkupAwal();
  const data = await panggil('daftarTransaksi', pTransaksi());
  S.periodeList = data.periodeList;
  daftarkan(data.daftar);
  const total = data.daftar.length;
  const totHal = Math.max(1, Math.ceil(total / TRX_PER_HAL));
  if (S.trxHal > totHal) S.trxHal = totHal;
  if (S.trxHal < 1) S.trxHal = 1;
  const awal = (S.trxHal - 1) * TRX_PER_HAL;
  const potong = data.daftar.slice(awal, awal + TRX_PER_HAL);
  const opsiStatus = '<option value="">Semua status</option>' + STATUS_URUT.map(function (s) { return '<option ' + (f.status === s ? 'selected' : '') + '>' + s + '</option>'; }).join('');
  const opsiPeriode = '<option value="">Semua periode</option>' + data.periodeList.map(function (p) { return '<option ' + (f.periode === p ? 'selected' : '') + '>' + p + '</option>'; }).join('');
  const opsiKartu = '<option value="">Semua kartu</option>' + kartuList().map(function (k) { return '<option value="' + esc(k.id_kartu) + '" ' + (f.id_kartu === k.id_kartu ? 'selected' : '') + '>' + esc(k.label) + '</option>'; }).join('');
  const paginasi = totHal > 1
    ? '<div class="flex flex-wrap items-center justify-between gap-2 mt-4">' +
      '<button type="button" onclick="halTrx(' + (S.trxHal - 1) + ')" class="btn btn-s"' + (S.trxHal <= 1 ? ' disabled' : '') + '>‹ Sebelumnya</button>' +
      '<span class="text-sm text-slate-500">Halaman ' + S.trxHal + ' dari ' + totHal + '</span>' +
      '<button type="button" onclick="halTrx(' + (S.trxHal + 1) + ')" class="btn btn-s"' + (S.trxHal >= totHal ? ' disabled' : '') + '>Berikutnya ›</button>' +
      '</div>'
    : '';
  $('#konten').innerHTML =
    '<div class="flex flex-wrap items-center justify-between gap-3 mb-3"><h2 class="text-lg font-semibold">Transaksi</h2><div class="flex gap-2">' +
    (role === 'REGISTRAR' && kelolaAda() ? btn('Aksi massal', 'formMassal()', 's') : '') +
    (bisaPakai() ? btn(ik('plus', 'w-4 h-4') + 'Pre-Request', 'formRequest()', 'p') : '') + '</div></div>' +
    (role === 'REGISTRAR' && kelolaAda() ? '<div class="mb-3">' + segmen([['KELOLA', 'Kartu yang saya pegang'], ['SAYA', 'Transaksi saya']], lingkup, 'setLingkupTrx') + '</div>' : '') +
    '<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 mb-4">' +
    '<input id="fQ" class="fld" type="search" placeholder="Cari merchant, ID, pengguna…" value="' + esc(f.q) + '" oninput="tundaCari()" aria-label="Cari transaksi">' +
    '<select id="fSt" class="fld" onchange="terapkanFilter()" aria-label="Filter status">' + opsiStatus + '</select>' +
    '<select id="fPr" class="fld" onchange="terapkanFilter()" aria-label="Filter periode">' + opsiPeriode + '</select>' +
    (kartuList().length > 1 ? '<select id="fKt" class="fld" onchange="terapkanFilter()" aria-label="Filter kartu">' + opsiKartu + '</select>' : '') + '</div>' +
    '<div class="text-sm text-slate-500 mb-2">' + total + ' transaksi' + (totHal > 1 ? ' (menampilkan ' + (awal + 1) + '–' + (awal + potong.length) + ')' : '') + '</div>' +
    (total ? '<div class="grid grid-cols-1 md:grid-cols-2 gap-2">' + potong.map(itemTrx).join('') + '</div>' + paginasi : kosong('Tidak ada transaksi yang cocok dengan filter.'));
}
function halTrx(h) {
  S.trxHal = Math.max(1, h);
  vTransaksi().then(function () { window.scrollTo(0, 0); }).catch(function (e) { toast(e.message, 'err'); });
}
function setLingkupTrx(v) { S.filter.lingkup = v; S.filter.id_kartu = ''; S.trxHal = 1; vTransaksi().catch(function (e) { toast(e.message, 'err'); }); }
let _tunda = null;
function tundaCari() { clearTimeout(_tunda); _tunda = setTimeout(terapkanFilter, 450); }
function terapkanFilter() {
  S.trxHal = 1;
  S.filter = { q: nilai('fQ'), status: nilai('fSt'), periode: nilai('fPr'), id_kartu: nilai('fKt'), lingkup: S.filter.lingkup };
  const fokus = document.activeElement && document.activeElement.id === 'fQ';
  vTransaksi().then(function () { if (fokus) { const e = $('#fQ'); if (e) { e.focus(); e.setSelectionRange(e.value.length, e.value.length); } } }).catch(function (e) { toast(e.message, 'err'); });
}

function detailTrx(id) {
  const t = S.trxMap[id];
  if (!t) return;
  const milik = bisaPakai() && t.id_user === S.user.id_user;
  const kel = S.user.role === 'REGISTRAR' && t.kelola;
  const kartu = kartuById(t.id_kartu);
  const hold = kartu && kartu.status === 'HOLD';
  const baris = function (k, v) { return '<div class="flex justify-between gap-4 py-2 border-b border-tide-50 text-sm"><dt class="text-slate-500 shrink-0">' + k + '</dt><dd class="font-medium text-right break-words min-w-0">' + v + '</dd></div>'; };
  let aksi = '';
  if (milik) {
    if (t.status === 'Draft Request') aksi += btn('Hapus draft', "hapusDraft('" + t.id_trx + "')", 'd');
    if (t.status === 'Disetujui') aksi += btn('Sudah bertransaksi', "formTandai('" + t.id_trx + "')", 's') + btn(ik('camera', 'w-4 h-4') + 'Unggah struk', "formStruk('" + t.id_trx + "')", 'p');
    if (t.status === 'Pending Struk') aksi += btn(ik('camera', 'w-4 h-4') + 'Unggah struk', "formStruk('" + t.id_trx + "')", 'p');
    if (t.status === 'Struk Terunggah') aksi += btn('Ganti struk', "formStruk('" + t.id_trx + "')", 's');
  }
  if ((milik || kel) && t.status === 'Disetujui') aksi += btn('Batalkan request', "batalkanTrx('" + t.id_trx + "')", 'd');
  if (kel) {
    if (t.status === 'Draft Request') aksi += btn('Tolak', "putusan('" + t.id_trx + "','TOLAK')", 's') + btn('Setujui', "putusan('" + t.id_trx + "','SETUJU')", 'k');
    if (t.status === 'Struk Terunggah') aksi += btn('Tandai cocok manual', "ubahStatus('" + t.id_trx + "','Cocok e-Statement')", 's');
    if (t.status === 'Cocok e-Statement') aksi += btn('Masukkan paket SPJ', "ubahStatus('" + t.id_trx + "','Masuk Paket SPJ')", 'p');
    if (t.status === 'Masuk Paket SPJ') aksi += btn('Tandai lunas', "ubahStatus('" + t.id_trx + "','Lunas')", 'k');
    if (['Pending Struk', 'Struk Terunggah', 'Cocok e-Statement', 'Masuk Paket SPJ'].indexOf(t.status) >= 0) aksi += btn('Ubah tagihan / catatan', "formPerbarui('" + t.id_trx + "')", 's');
  }
  const link = t.link_struk
    ? '<a class="text-tide-700 underline inline-flex items-center gap-1 min-h-[44px]" href="' + esc(t.link_struk) + '" target="_blank" rel="noopener">' + ik('link', 'w-4 h-4') + 'Buka di Drive</a>' : '<span class="text-slate-400">Belum ada</span>';
  modal(
    '<div class="mb-3 flex flex-wrap items-center gap-2">' + pill(t.status) + (t.label_kartu ? tagKartu(t.label_kartu) : '') + '</div><dl>' +
    baris('ID transaksi', esc(t.id_trx)) + baris('Pemohon', esc(t.nama_user) + (t.id_user === S.user.id_user ? ' (Anda)' : '')) + baris('Merchant', esc(t.merchant)) +
    baris('Kategori', esc(t.kategori)) + baris('Kode akun / MAK', esc(t.kode_akun)) + baris('Surat tugas', esc(t.no_surat_tugas)) +
    baris('Tujuan', esc(t.tujuan)) + baris('Diajukan', esc(t.tgl_request)) + baris('Tanggal transaksi', tglIndo(t.tgl_trx)) +
    baris('Periode tagihan', esc(t.periode_tagihan || '-')) +
    baris('Nominal estimasi', '<span class="angka">' + rp(t.nominal_estimasi) + '</span>') +
    baris('Nominal struk', '<span class="angka">' + (t.nominal_struk ? rp(t.nominal_struk) : '-') + '</span>') +
    baris('Nominal tagihan bank', '<span class="angka">' + (t.nominal_tagihan ? rp(t.nominal_tagihan) : '-') + '</span>') +
    (t.selisih ? baris('Selisih bank vs struk', '<span class="angka text-amber-800">' + rp(t.selisih) + '</span>') : '') +
    baris('Struk', link) +
    (t.catatan_registrar ? baris('Catatan', esc(t.catatan_registrar)) : '') + '</dl>' +
    (hold && milik && t.status === 'Disetujui' ? '<p class="text-sm text-buoy mt-3">Kartu ini sedang HOLD. Jangan bertransaksi sebelum kartu diaktifkan kembali.</p>' : '') +
    (milik && kel && t.status === 'Draft Request' ? '<p class="text-sm text-amber-800 mt-3">Ini pengajuan Anda sendiri sebagai Registrar kartu. Persetujuan sendiri ditandai di log audit.</p>' : '') +
    (aksi ? '<div class="flex flex-wrap gap-2 mt-4">' + aksi + '</div>' : ''),
    t.merchant);
}

// ---------- Tindakan pada transaksi ----------
async function jalankan(aksi, payload, pesanOk) {
  try {
    const r = await panggil(aksi, payload);
    tutupModal();
    if (r && r.antre) { toast('Tidak ada koneksi. Perubahan disimpan di antrean dan dikirim otomatis saat online.'); return r; }
    if (pesanOk) toast(pesanOk);
    navigator.vibrate && navigator.vibrate(10);
    if (aksi === 'putusanRequest' && payload && payload.idTrx) {      // kartu persetujuan hilang seketika
      document.querySelectorAll('[data-trx="' + payload.idTrx + '"]').forEach(function (e) { e.remove(); });
    }
    segarkanSenyap();      // tidak ditunggu: data segar sudah ikut dalam permintaan tulis
    return r;
  } catch (e) { toast(e.message, 'err'); return null; }
}
async function hapusDraft(id) {
  if (await tanya('Hapus draft?', 'Draft ' + id + ' akan dihapus permanen. Aksi ini tercatat di log audit.', 'Hapus', true)) jalankan('hapusDraft', { idTrx: id }, 'Draft dihapus.');
}
async function batalkanTrx(id) {
  const alasan = await mintaTeks('Batalkan request', 'Alasan pembatalan', 'Batalkan request', true);
  if (alasan) jalankan('batalkanRequest', { idTrx: id, alasan: alasan }, 'Request dibatalkan dan limit dibebaskan.');
}
async function putusan(id, v) {
  const t = S.trxMap[id];
  let catatan = '';
  if (v === 'TOLAK') {
    catatan = await mintaTeks('Tolak Pre-Request', 'Alasan penolakan (wajib)', 'Tolak', true);
    if (!catatan) return;
  } else {
    const sendiri = t.id_user === S.user.id_user;
    const ya = await tanya(sendiri ? 'Setujui pengajuan sendiri?' : 'Setujui Pre-Request?',
      (sendiri ? 'Anda menyetujui pengajuan Anda sendiri; ini ditandai di log audit. ' : t.nama_user + ' mengajukan ') + rp(t.nominal_estimasi) + ' untuk ' + t.merchant + ' pada ' + t.label_kartu + '.', 'Setujui');
    if (!ya) return;
  }
  jalankan('putusanRequest', { idTrx: id, putusan: v, catatan: catatan }, v === 'SETUJU' ? 'Pre-Request disetujui.' : 'Pre-Request ditolak.');
}
async function ubahStatus(id, baru) {
  if (await tanya('Ubah status?', id + ' akan menjadi "' + baru + '".', 'Ubah status')) jalankan('ubahStatus', { idTrx: id, statusBaru: baru }, 'Status diperbarui.');
}

function formTandai(id) {
  modal('<form onsubmit="kirimTandai(event,\'' + id + '\')" class="space-y-4"><div><label class="lbl" for="tTgl">Tanggal transaksi</label>' +
    '<input id="tTgl" type="date" class="fld" value="' + hariIniLokal() + '" max="' + hariIniLokal() + '" required></div>' +
    '<p class="text-sm text-slate-600">Status akan menjadi Pending Struk. Unggah struk segera setelah transaksi.</p>' +
    '<button class="btn btn-p w-full" type="submit">Tandai sudah bertransaksi</button></form>', 'Sudah bertransaksi');
}
function kirimTandai(ev, id) { ev.preventDefault(); jalankan('tandaiTransaksi', { idTrx: id, tgl_trx: nilai('tTgl') }, 'Status menjadi Pending Struk.'); }

function formPerbarui(id) {
  const t = S.trxMap[id];
  modal('<form onsubmit="kirimPerbarui(event,\'' + id + '\')" class="space-y-4">' +
    '<div><label class="lbl" for="pNom">Nominal tagihan bank (Rp)</label><input id="pNom" class="fld angka" inputmode="numeric" value="' + (t.nominal_tagihan ? t.nominal_tagihan.toLocaleString('id-ID') : '') + '" oninput="fmtInput(this)">' +
    '<p class="text-xs text-slate-500 mt-1">Isi bila ada selisih kurs atau biaya admin. Kosongkan/0 untuk memakai nominal struk.</p></div>' +
    '<div><label class="lbl" for="pCat">Catatan Registrar</label><textarea id="pCat" class="fld" rows="3" maxlength="250"></textarea></div>' +
    '<button class="btn btn-p w-full" type="submit">Simpan</button></form>', 'Ubah tagihan / catatan');
}
function kirimPerbarui(ev, id) { ev.preventDefault(); jalankan('perbaruiTrx', { idTrx: id, nominal_tagihan: angka('pNom'), catatan: nilai('pCat') }, 'Perubahan disimpan.'); }

function formMassal() {
  const kartu = kartuList().filter(function (k) { return k.kelola; });
  if (!kartu.length) { toast('Anda belum memegang kartu mana pun.', 'err'); return; }
  const opsiK = kartu.map(function (k) { return '<option value="' + esc(k.id_kartu) + '">' + esc(k.label) + '</option>'; }).join('');
  const opsiPr = (S.periodeList || []).map(function (p) { return '<option>' + p + '</option>'; }).join('');
  modal('<form onsubmit="kirimMassal(event)" class="space-y-4">' +
    '<div><label class="lbl" for="mKt">Kartu</label><select id="mKt" class="fld" required>' + opsiK + '</select></div>' +
    '<div><label class="lbl" for="mPr">Periode tagihan</label><select id="mPr" class="fld" required><option value="">Pilih periode</option>' + opsiPr + '</select></div>' +
    '<div><label class="lbl" for="mDari">Ubah semua transaksi dengan status</label><select id="mDari" class="fld">' +
    '<option value="Struk Terunggah|Cocok e-Statement">Struk Terunggah → Cocok e-Statement</option>' +
    '<option value="Cocok e-Statement|Masuk Paket SPJ">Cocok e-Statement → Masuk Paket SPJ</option>' +
    '<option value="Masuk Paket SPJ|Lunas">Masuk Paket SPJ → Lunas</option></select></div>' +
    '<p class="text-sm text-slate-600">Perubahan massal hanya berlaku untuk kartu terpilih dan tercatat di log audit beserta daftar ID transaksinya.</p>' +
    '<button class="btn btn-p w-full" type="submit">Jalankan</button></form>', 'Aksi massal');
}
async function kirimMassal(ev) {
  ev.preventDefault();
  const dk = nilai('mDari').split('|');
  if (!(await tanya('Jalankan perubahan massal?', 'Periode ' + nilai('mPr') + ': ' + dk[0] + ' menjadi ' + dk[1] + '.', 'Jalankan'))) return;
  const r = await jalankan('ubahStatusMassal', { id_kartu: nilai('mKt'), periode: nilai('mPr'), dari: dk[0], ke: dk[1] });
  if (r) toast(r.jumlah + ' transaksi diperbarui.');
}

// ============================================================================
// FORM PRE-REQUEST
// ============================================================================
function formRequest() {
  const pakai = kartuPakai();
  if (!pakai.length) { toast('Tidak ada kartu aktif. Semua kartu sedang HOLD atau nonaktif.', 'err'); return; }
  const opsiKat = S.kategori.map(function (k) { return '<option>' + esc(k) + '</option>'; }).join('');
  const pilihKartu = pakai.length === 1
    ? '<input type="hidden" id="rKartu" value="' + esc(pakai[0].id_kartu) + '"><div class="rounded-lg bg-tide-50 p-3 text-sm"><div class="font-medium">' + esc(pakai[0].label) + '</div></div>'
    : '<div><label class="lbl" for="rKartu">Kartu yang dipakai</label><select id="rKartu" class="fld" onchange="hitungSisaForm()" required>' +
      pakai.map(function (k) { return '<option value="' + esc(k.id_kartu) + '">' + esc(k.label) + '</option>'; }).join('') + '</select></div>';
  const lain = kartuList().filter(function (k) { return k.status === 'HOLD'; });
  modal('<form onsubmit="kirimRequest(event,false)" class="space-y-4">' + pilihKartu +
    (lain.length ? '<p class="text-xs text-slate-500 -mt-2">Sedang HOLD dan tidak bisa dipilih: ' + esc(lain.map(function (k) { return k.label; }).join(', ')) + '.</p>' : '') +
    '<div class="rounded-lg bg-tide-50 p-3 text-sm flex justify-between"><span class="text-slate-600">Sisa limit virtual kartu</span><span id="rLimit" class="angka font-semibold"></span></div>' +
    '<div><label class="lbl" for="rNom">Estimasi nominal (Rp)</label><input id="rNom" class="fld angka" inputmode="numeric" oninput="fmtInput(this);hitungSisaForm()" required>' +
    '<p id="rSisa" class="text-xs mt-1 text-slate-500"></p></div>' +
    '<div><label class="lbl" for="rKat">Kategori belanja</label><select id="rKat" class="fld" required>' + opsiKat + '</select></div>' +
    '<div class="grid grid-cols-2 gap-3"><div><label class="lbl" for="rKode">Kode akun / MAK</label><input id="rKode" class="fld" maxlength="40" required></div>' +
    '<div><label class="lbl" for="rTgl">Rencana tanggal</label><input id="rTgl" type="date" class="fld" value="' + hariIniLokal() + '" required></div></div>' +
    '<div><label class="lbl" for="rMer">Merchant</label><input id="rMer" class="fld" maxlength="80" required></div>' +
    '<div><label class="lbl" for="rTuj">Tujuan / keperluan</label><textarea id="rTuj" class="fld" rows="2" maxlength="200" required></textarea></div>' +
    '<div><label class="lbl" for="rSrt">Nomor surat tugas / nota dinas</label><input id="rSrt" class="fld" maxlength="60" required></div>' +
    '<button class="btn btn-p w-full" type="submit">Kirim ke Registrar kartu</button></form>', 'Pre-Request baru');
  hitungSisaForm();
}
function hitungSisaForm() {
  const k = kartuById(nilai('rKartu'));
  const lim = document.getElementById('rLimit'), e = document.getElementById('rSisa');
  if (!k || !lim || !e) return;
  const sisa = k.limit.sisa - angka('rNom');
  lim.textContent = rp(k.limit.sisa);
  e.textContent = 'Sisa setelah request ini: ' + rp(sisa) + (sisa < 0 ? ' (melebihi limit)' : '');
  e.className = 'text-xs mt-1 ' + (sisa < 0 ? 'text-buoy font-medium' : 'text-slate-500');
}
async function kirimRequest(ev, abaikan) {
  if (ev) ev.preventDefault();
  const data = {
    id_kartu: nilai('rKartu'), nominal_estimasi: angka('rNom'), kategori: nilai('rKat'), kode_akun: nilai('rKode'), tgl_trx: nilai('rTgl'),
    merchant: nilai('rMer'), tujuan: nilai('rTuj'), no_surat_tugas: nilai('rSrt'), abaikanDuplikat: !!abaikan
  };
  try {
    const r = await panggil('ajukanRequest', data);
    if (r.antre) { tutupModal(); toast('Tidak ada koneksi. Pre-Request disimpan di antrean dan dikirim otomatis saat online.'); return; }
    if (r.duplikat) {
      if (await tanya('Kemungkinan transaksi ganda', r.pesan + ' Tetap ajukan?', 'Tetap ajukan')) { return kirimRequest(null, true); }
      return;
    }
    tutupModal();
    toast('Pre-Request ' + r.id_trx + ' terkirim ke Registrar kartu.');
    await segarkan();
  } catch (e) { toast(e.message, 'err'); }
}

// ============================================================================
// UPLOAD STRUK (kompresi canvas)
// ============================================================================
let UP = { id: null, dataUrl: null };

function formStruk(id) {
  const t = S.trxMap[id];
  UP = { id: id, dataUrl: null };
  modal('<form onsubmit="kirimStruk(event,false)" class="space-y-4">' +
    (t.label_kartu ? '<div class="text-sm text-slate-600">Kartu: <span class="font-medium text-tide-900">' + esc(t.label_kartu) + '</span></div>' : '') +
    '<div><span class="lbl">Foto struk / invoice</span><div class="grid grid-cols-2 gap-2">' +
    '<label class="btn btn-p cursor-pointer">' + ik('camera', 'w-5 h-5') + 'Ambil foto<input id="sFile" type="file" accept="image/*" capture="environment" class="sr-only" onchange="pilihFoto(this)"></label>' +
    '<label class="btn btn-s cursor-pointer">Pilih dari galeri<input id="sFile2" type="file" accept="image/*" class="sr-only" onchange="pilihFoto(this)"></label></div>' +
    '<div id="sInfo" class="text-xs text-slate-500 mt-1">Foto dikompres otomatis (lebar maks. 1280 px, JPEG 75%).</div>' +
    '<img id="sPrev" class="hidden mt-2 rounded-lg border border-tide-100 max-h-64 mx-auto" alt="Pratinjau struk"></div>' +
    '<div class="grid grid-cols-2 gap-3"><div><label class="lbl" for="sTgl">Tanggal transaksi</label>' +
    '<input id="sTgl" type="date" class="fld" max="' + hariIniLokal() + '" value="' + esc(t.tgl_trx && t.tgl_trx <= hariIniLokal() ? t.tgl_trx : hariIniLokal()) + '" required></div>' +
    '<div><label class="lbl" for="sNom">Nominal pada struk (Rp)</label><input id="sNom" class="fld angka" inputmode="numeric" oninput="fmtInput(this)" value="' + (t.nominal_struk ? t.nominal_struk.toLocaleString('id-ID') : '') + '" required></div></div>' +
    '<p class="text-xs text-slate-500 -mt-2">Estimasi awal ' + rp(t.nominal_estimasi) + '. Nominal struk akan menggantikan estimasi.</p>' +
    '<div><label class="lbl" for="sMer">Merchant</label><input id="sMer" class="fld" maxlength="80" value="' + esc(t.merchant) + '" required></div>' +
    '<button id="sBtn" class="btn btn-p w-full" type="submit">Unggah struk</button></form>', 'Unggah struk ' + id);
}

function kompres(file, lebarMaks, kualitas) {
  return new Promise(function (resolve, reject) {
    const fr = new FileReader();
    fr.onerror = function () { reject(new Error('Gagal membaca file.')); };
    fr.onload = function () {
      const img = new Image();
      img.onerror = function () { reject(new Error('File bukan gambar yang valid.')); };
      img.onload = function () {
        let w = img.naturalWidth, h = img.naturalHeight;
        if (w > lebarMaks) { h = Math.round(h * lebarMaks / w); w = lebarMaks; }
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const x = c.getContext('2d');
        x.fillStyle = '#ffffff'; x.fillRect(0, 0, w, h);
        x.drawImage(img, 0, 0, w, h);
        const dataUrl = c.toDataURL('image/jpeg', kualitas);
        resolve({ dataUrl: dataUrl, w: w, h: h, awal: file.size, akhir: Math.round((dataUrl.length - 23) * 3 / 4) });
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}
async function pilihFoto(inp) {
  const f = inp.files && inp.files[0];
  UP.dataUrl = null;
  if (!f) return;
  const info = document.getElementById('sInfo'), prev = document.getElementById('sPrev');
  info.textContent = 'Mengompres foto…';
  try {
    const r = await kompres(f, 1280, 0.75);
    UP.dataUrl = r.dataUrl;
    prev.src = r.dataUrl; prev.classList.remove('hidden');
    info.textContent = 'Siap diunggah: ' + r.w + '×' + r.h + ' px, ' + kb(r.awal) + ' menjadi ' + kb(r.akhir) + '.';
  } catch (e) { info.textContent = ''; toast(e.message, 'err'); inp.value = ''; }
}
async function kirimStruk(ev, abaikan) {
  if (ev) ev.preventDefault();
  if (!UP.dataUrl) { toast('Pilih atau ambil foto struk terlebih dahulu.', 'err'); return; }
  const data = { idTrx: UP.id, tgl_trx: nilai('sTgl'), nominal_struk: angka('sNom'), merchant: nilai('sMer'), dataUrl: UP.dataUrl, abaikanDuplikat: !!abaikan };
  const tombol = document.getElementById('sBtn');
  if (tombol) { tombol.disabled = true; tombol.textContent = 'Mengunggah…'; }
  try {
    const r = await panggil('unggahStruk', data);
    if (r.antre) { tutupModal(); toast('Tidak ada koneksi. Struk disimpan di antrean dan dikirim otomatis saat online.'); return; }
    if (r.duplikat) {
      if (tombol) { tombol.disabled = false; tombol.textContent = 'Unggah struk'; }
      if (await tanya('Kemungkinan transaksi ganda', r.pesan + ' Tetap unggah?', 'Tetap unggah')) return kirimStruk(null, true);
      return;
    }
    tutupModal();
    toast('Struk tersimpan di Drive. Sisa limit kartu: ' + rp(r.sisaLimit));
    await segarkan();
  } catch (e) {
    if (tombol) { tombol.disabled = false; tombol.textContent = 'Unggah struk'; }
    toast(e.message, 'err');
  }
}

// ============================================================================
// PERSETUJUAN (Registrar kartu terkait)
// ============================================================================
async function vPersetujuan() {
  const data = await panggil('daftarTransaksi', { status: 'Draft Request', lingkup: 'KELOLA' });
  daftarkan(data.daftar);
  $('#konten').innerHTML = '<h2 class="text-lg font-semibold mb-1">Persetujuan Pre-Request</h2>' +
    '<p class="text-sm text-slate-600 mb-4">Hanya request pada kartu yang Anda pegang. Setujui sebelum pengguna bertransaksi, termasuk bila bank meminta OTP ke nomor Registrar.</p>' +
    (!kelolaAda() ? kosong('Anda belum ditetapkan sebagai Registrar untuk kartu mana pun.')
      : (data.daftar.length ? '<div class="grid grid-cols-1 md:grid-cols-2 gap-3">' + data.daftar.map(itemPersetujuan).join('') + '</div>' : kosong('Tidak ada Pre-Request yang menunggu persetujuan.')));
}

// ============================================================================
// REKONSILIASI e-STATEMENT (Registrar kartu terkait)
// ============================================================================
async function vRekon() {
  const r = await panggil('daftarMutasi', pRekon());
  S.mut = r;
  daftarkan(r.kandidat);
  if (!r.kartuPilihan.length) {
    $('#konten').innerHTML = '<h2 class="text-lg font-semibold mb-3">Rekonsiliasi e-Statement</h2>' + kosong('Anda belum ditetapkan sebagai Registrar untuk kartu mana pun.');
    return;
  }
  const rs = r.ringkas;
  const stat = function (label, n, warna) { return '<div><div class="angka text-2xl font-semibold ' + warna + '">' + n + '</div><div class="text-xs text-slate-500">' + label + '</div></div>'; };
  const opsiKartu = '<option value="">Semua kartu yang saya pegang</option>' + r.kartuPilihan.map(function (k) {
    return '<option value="' + esc(k.id_kartu) + '" ' + (S.rekonKartu === k.id_kartu ? 'selected' : '') + '>' + esc(k.label) + '</option>';
  }).join('');
  $('#konten').innerHTML =
    '<div class="flex flex-wrap items-center justify-between gap-2 mb-3"><h2 class="text-lg font-semibold">Rekonsiliasi e-Statement</h2><div class="flex gap-2">' +
    btn('Cocokkan ulang', 'rekonUlang()', 's') + btn('Impor e-Statement', 'formImpor()', 'p') + '</div></div>' +
    (r.kartuPilihan.length > 1 ? '<div class="mb-3"><label class="lbl" for="rkKartu">Kartu</label><select id="rkKartu" class="fld sm:max-w-sm" onchange="S.rekonKartu=this.value;segarkan()">' + opsiKartu + '</select></div>' : '') +
    '<div class="panel grid grid-cols-4 gap-2 text-center mb-4">' + stat('Cocok', rs.cocok, 'text-kelp') + stat('Selisih', rs.selisih, 'text-amber-700') + stat('Tanpa struk', rs.tanpaStruk, 'text-buoy') + stat('Diabaikan', rs.kredit, 'text-slate-500') + '</div>' +
    (r.strukMenunggu ? '<div class="rounded-lg bg-orange-50 border border-orange-200 text-orange-900 text-sm p-3 mb-4">' + r.strukMenunggu + ' transaksi berstatus Pending Struk. Pengguna perlu mengunggah struk.</div>' : '') +
    '<h3 class="font-semibold mb-2">Mutasi bank</h3>' +
    (r.mutasi.length ? '<div class="grid grid-cols-1 md:grid-cols-2 gap-2">' + r.mutasi.map(itemMutasi).join('') + '</div>' : kosong('Belum ada mutasi. Impor e-Statement atau pasang pembaca email bank.'));
}
function itemMutasi(m) {
  let aksi = '';
  if (m.kelola && m.status === 'TANPA STRUK') aksi = btn('Hubungkan ke transaksi', "formHubungkan('" + esc(m.id_mutasi) + "')", 's', 'w-full mt-2');
  if (m.kelola && (m.status === 'COCOK' || m.status === 'SELISIH') && m.id_trx) aksi = btn('Lepas pencocokan', "lepasCocok('" + esc(m.id_mutasi) + "')", 's', 'w-full mt-2');
  return '<div class="bg-white rounded-xl border border-tide-100 p-3.5"><div class="flex justify-between gap-3"><div class="min-w-0">' +
    '<div class="text-xs text-slate-500">' + tglIndo(m.tgl) + '</div><div class="font-medium break-words">' + esc(m.keterangan) + '</div>' +
    (S.mut.kartuPilihan.length > 1 && m.label_kartu ? '<div class="mt-1">' + tagKartu(m.label_kartu) + '</div>' : '') + '</div>' +
    '<div class="text-right shrink-0"><div class="angka font-semibold">' + rp(m.nominal) + '</div><div class="mt-1">' + pill(m.status) + '</div></div></div>' +
    (m.trx ? '<div class="text-sm text-slate-600 mt-2">Terhubung ke ' + esc(m.id_trx) + ': ' + esc(m.trx.merchant) + ', ' + esc(m.trx.nama_user) + ' (' + rp(m.trx.nominal) + ')</div>' : '') + aksi + '</div>';
}
function formImpor() {
  const pil = S.mut.kartuPilihan;
  const awal = S.rekonKartu || pil[0].id_kartu;
  const opsi = pil.map(function (k) { return '<option value="' + esc(k.id_kartu) + '" ' + (k.id_kartu === awal ? 'selected' : '') + '>' + esc(k.label) + '</option>'; }).join('');
  modal('<div class="space-y-3"><div><label class="lbl" for="iKartu">e-Statement milik kartu</label><select id="iKartu" class="fld">' + opsi + '</select></div>' +
    '<p class="text-sm text-slate-600">Salin tabel mutasi dari internet banking dan tempel di bawah. Satu baris per mutasi dengan format ' +
    '<span class="font-medium">Tanggal ; Keterangan ; Nominal</span> (opsional kolom DB/CR). Pemisah yang didukung: TAB, titik koma, pipa, atau CSV.</p>' +
    '<textarea id="iTeks" class="fld font-mono text-sm" rows="8" placeholder="05/12/2026 ; TOKOPEDIA JAKARTA ; 1.250.000 ; DB&#10;06/12/2026 ; PEMBAYARAN TERIMA KASIH ; 5.000.000 ; CR"></textarea>' +
    '<div><label class="lbl" for="iFile">Atau muat dari file CSV/TXT</label><input id="iFile" type="file" accept=".csv,.txt,text/plain,text/csv" class="fld" onchange="bacaFileImpor(this)"></div>' +
    '<p class="text-xs text-slate-500">Mutasi yang sudah pernah diimpor dilewati otomatis. Baris kredit (CR atau negatif) diabaikan. Pencocokan memakai rentang ±2 hari dan nominal, hanya terhadap transaksi pada kartu yang sama.</p>' +
    btn('Impor dan cocokkan', 'jalankanImpor()', 'p', 'w-full') + '</div>', 'Impor e-Statement', 'md:max-w-2xl');
}
function bacaFileImpor(inp) {
  const f = inp.files && inp.files[0];
  if (!f) return;
  const fr = new FileReader();
  fr.onload = function () { document.getElementById('iTeks').value = String(fr.result || ''); };
  fr.onerror = function () { toast('Gagal membaca file.', 'err'); };
  fr.readAsText(f);
}
async function jalankanImpor() {
  const teks = document.getElementById('iTeks').value;
  if (!teks.trim()) { toast('Tempelkan data e-Statement terlebih dahulu.', 'err'); return; }
  try {
    const r = await panggil('imporEstatement', { id_kartu: nilai('iKartu'), teks: teks });
    tutupModal();
    toast(r.baru + ' mutasi baru: ' + r.cocok + ' cocok, ' + r.selisih + ' selisih, ' + r.tanpaStruk + ' tanpa struk' + (r.duplikat ? ', ' + r.duplikat + ' duplikat dilewati' : '') + (r.barisDilewati ? ', ' + r.barisDilewati + ' baris tidak terbaca' : '') + '.');
    await segarkan();
  } catch (e) { toast(e.message, 'err'); }
}
async function rekonUlang() {
  try { const r = await panggil('rekonsiliasiUlang', { id_kartu: S.rekonKartu }); toast('Selesai: ' + r.cocok + ' cocok, ' + r.selisih + ' selisih, ' + r.tanpaStruk + ' masih tanpa struk.'); await segarkan(); }
  catch (e) { toast(e.message, 'err'); }
}
function formHubungkan(idMut) {
  const m = S.mut.mutasi.filter(function (x) { return x.id_mutasi === idMut; })[0];
  const kand = S.mut.kandidat.filter(function (t) { return t.id_kartu === m.id_kartu; });
  const opsi = kand.map(function (t) { return '<option value="' + esc(t.id_trx) + '">' + esc(t.id_trx) + ' — ' + esc(t.merchant) + ' — ' + esc(t.nama_user) + ' — ' + rp(t.nominal_struk || t.nominal_estimasi) + '</option>'; }).join('');
  modal('<div class="rounded-lg bg-tide-50 p-3 text-sm mb-3"><div class="text-slate-500">' + tglIndo(m.tgl) + (m.label_kartu ? ', ' + esc(m.label_kartu) : '') + '</div><div class="font-medium">' + esc(m.keterangan) + '</div><div class="angka font-semibold">' + rp(m.nominal) + '</div></div>' +
    (opsi ? '<form onsubmit="kirimHubungkan(event,\'' + esc(idMut) + '\')" class="space-y-3"><div><label class="lbl" for="hTrx">Transaksi pengguna (kartu yang sama)</label><select id="hTrx" class="fld" required>' + opsi + '</select></div>' +
      '<button class="btn btn-p w-full" type="submit">Hubungkan</button></form>' : '<p class="text-sm text-slate-600">Tidak ada transaksi pada kartu ini yang tersedia untuk dihubungkan. Hubungi pengguna agar melaporkan transaksi ini.</p>'),
    'Hubungkan mutasi');
}
function kirimHubungkan(ev, idMut) { ev.preventDefault(); jalankan('cocokkanManual', { idMutasi: idMut, idTrx: nilai('hTrx') }, 'Mutasi dihubungkan.'); }
async function lepasCocok(idMut) {
  if (await tanya('Lepas pencocokan?', 'Nominal tagihan transaksi akan dikosongkan kembali.', 'Lepas', true)) jalankan('lepasCocok', { idMutasi: idMut }, 'Pencocokan dilepas.');
}

// ============================================================================
// REKAP LAPORAN
// ============================================================================
function setLingkupRekap(v) { S.rekap.lingkup = v; S.rekap.id_kartu = ''; segarkan(); }
async function vRekap() {
  const role = S.user.role;
  const lingkup = S.rekap.lingkup || lingkupAwal();
  const r = await panggil('rekap', pRekap());
  const t = r.total;
  const opsi = '<option value="">Semua periode</option>' + r.periodeList.map(function (p) { return '<option ' + (r.filter === p ? 'selected' : '') + '>' + p + '</option>'; }).join('');
  const opsiKartu = '<option value="">Semua kartu</option>' + kartuList().map(function (k) { return '<option value="' + esc(k.id_kartu) + '" ' + (r.id_kartu === k.id_kartu ? 'selected' : '') + '>' + esc(k.label) + '</option>'; }).join('');
  const maks = function (arr) { return Math.max.apply(null, arr.map(function (x) { return x.nilai; }).concat([1])); };
  const maksPer = maks(r.perPeriode), maksKat = maks(r.perKategori), maksUsr = maks(r.perUser), maksKrt = maks(r.perKartu);
  const tampilUser = r.perUser.length && r.lingkup !== 'SAYA';
  $('#konten').innerHTML =
    '<div class="flex flex-wrap items-center justify-between gap-3 mb-3"><h2 class="text-lg font-semibold">Rekap laporan</h2>' +
    '<div class="flex flex-wrap gap-2">' +
    (kartuList().length > 1 ? '<select class="fld w-auto" onchange="S.rekap.id_kartu=this.value;segarkan()" aria-label="Kartu">' + opsiKartu + '</select>' : '') +
    '<select class="fld w-auto" onchange="S.rekap.periode=this.value;segarkan()" aria-label="Periode">' + opsi + '</select></div></div>' +
    '<div class="mb-3">' + btn(ik('file', 'w-5 h-5') + 'Ekspor laporan PDF', 'bukaFormLaporan()', 'p', 'w-full sm:w-auto') + '</div>' +
    (role === 'REGISTRAR' && kelolaAda() ? '<div class="mb-3">' + segmen([['KELOLA', 'Kartu yang saya pegang'], ['SAYA', 'Transaksi saya']], lingkup, 'setLingkupRekap') + '</div>' : '') +
    '<div class="panel mb-4"><div class="text-sm text-slate-600">Total realisasi</div><div class="angka text-3xl font-semibold">' + rp(t.nilai) + '</div>' +
    '<div class="text-sm text-slate-500">' + t.jumlah + ' transaksi</div>' +
    '<div class="h-3 rounded-md bg-tide-50 overflow-hidden flex mt-3"><div class="bg-kelp" style="width:' + (t.nilai ? t.lunas / t.nilai * 100 : 0) + '%"></div><div class="bg-tide-500" style="width:' + (t.nilai ? t.belumLunas / t.nilai * 100 : 0) + '%"></div></div>' +
    '<dl class="grid grid-cols-3 gap-3 mt-3 text-sm"><div><dt class="text-slate-500">Lunas</dt><dd class="angka font-medium">' + rp(t.lunas) + '</dd></div>' +
    '<div><dt class="text-slate-500">Belum lunas</dt><dd class="angka font-medium">' + rp(t.belumLunas) + '</dd></div>' +
    '<div><dt class="text-slate-500">Request aktif</dt><dd class="angka font-medium">' + rp(t.requestAktif) + '</dd></div></dl></div>' +
    '<div class="grid grid-cols-1 md:grid-cols-2 gap-4">' +
    (r.perKartu.length > 1 ? '<section class="panel md:col-span-2"><h3 class="font-semibold mb-3">Per kartu</h3>' + r.perKartu.map(function (x) {
      return bar(x.label, x.nilai, maksKrt, x.jumlah + ' transaksi, lunas ' + rp(x.lunas), 'bg-tide-600');
    }).join('') + '</section>' : '') +
    '<section class="panel"><h3 class="font-semibold mb-3">Per periode tagihan</h3>' + (r.perPeriode.length ? r.perPeriode.map(function (x) {
      return bar(x.label, x.nilai, maksPer, x.jumlah + ' transaksi, lunas ' + rp(x.lunas), 'bg-tide-500');
    }).join('') : '<p class="text-sm text-slate-500">Belum ada data.</p>') + '</section>' +
    '<section class="panel"><h3 class="font-semibold mb-3">Per kategori belanja</h3>' + (r.perKategori.length ? r.perKategori.map(function (x) {
      return bar(x.label, x.nilai, maksKat, x.jumlah + ' transaksi', 'bg-amber-500');
    }).join('') : '<p class="text-sm text-slate-500">Belum ada data.</p>') + '</section>' +
    (tampilUser ? '<section class="panel md:col-span-2"><h3 class="font-semibold mb-3">Per pengguna</h3>' + r.perUser.map(function (x) {
      return bar(x.label, x.nilai, maksUsr, x.jumlah + ' transaksi', 'bg-tide-700');
    }).join('') + '</section>' : '') + '</div>';
}

// ============================================================================
// KARTU: DAFTAR, STOP (Registrar kartu terkait), KELOLA KARTU (Admin)
// ============================================================================
async function vKartu() {
  const role = S.user.role;
  let daftar = kartuList();
  if (role === 'ADMIN') {
    daftar = await panggil('daftarKartu');
    S.kartuAdmin = {};
    daftar.forEach(function (k) { S.kartuAdmin[k.id_kartu] = k; });
  }
  $('#konten').innerHTML =
    '<div class="flex items-center justify-between gap-3 mb-3"><h2 class="text-lg font-semibold">Kartu</h2>' +
    (role === 'ADMIN' ? btn(ik('plus', 'w-4 h-4') + 'Tambah kartu', "formKartu('')", 'p') : '') + '</div>' +
    (role === 'REGISTRAR' ? '<p class="text-sm text-slate-600 mb-3">Anda dapat men-STOP atau mengaktifkan kembali kartu yang Anda pegang. Kartu lain hanya dapat dilihat.</p>' : '') +
    (daftar.length ? '<div class="grid gap-4 lg:grid-cols-2">' + daftar.map(panelKartu).join('') + '</div>' : kosong('Belum ada kartu terdaftar.'));
}

function panelKartu(k) {
  const role = S.user.role, hold = k.status === 'HOLD', nonaktif = k.status === 'NONAKTIF';
  const chip = hold ? '<span class="px-3 py-1 rounded-full text-sm font-semibold bg-buoy text-white">HOLD</span>'
    : (nonaktif ? '<span class="px-3 py-1 rounded-full text-sm font-semibold bg-slate-200 text-slate-700">NONAKTIF</span>'
      : '<span class="px-3 py-1 rounded-full text-sm font-semibold bg-emerald-100 text-emerald-900">AKTIF</span>');
  let kontrol = '';
  if (role === 'REGISTRAR' && k.kelola && !nonaktif) {
    kontrol = hold
      ? '<div class="mt-4 pt-4 border-t border-tide-50"><h4 class="font-semibold mb-1">Aktifkan kembali kartu</h4><p class="text-sm text-slate-600 mb-2">Seluruh pengguna aktif akan diberi tahu melalui email dan Telegram.</p>' +
        '<label class="lbl" for="kCat_' + esc(k.id_kartu) + '">Catatan (opsional)</label><input id="kCat_' + esc(k.id_kartu) + '" class="fld mb-3" maxlength="250">' +
        btn('Aktifkan kartu', "ubahKartu('" + esc(k.id_kartu) + "','AKTIF')", 'k', 'w-full') + '</div>'
      : '<div class="mt-4 pt-4 border-t border-tide-50"><h4 class="font-semibold mb-1 flex items-center gap-2 text-buoy">' + ik('stop') + 'STOP penggunaan kartu</h4>' +
        '<p class="text-sm text-slate-600 mb-2">Pre-Request baru untuk kartu ini terkunci dan peringatan dikirim ke semua pengguna aktif. Alasan wajib diisi.</p>' +
        '<label class="lbl" for="kAls_' + esc(k.id_kartu) + '">Alasan STOP</label><textarea id="kAls_' + esc(k.id_kartu) + '" class="fld mb-3" rows="2" maxlength="250" placeholder="Contoh: limit hampir habis, kartu hilang, menunggu pelunasan"></textarea>' +
        btn('STOP penggunaan kartu', "ubahKartu('" + esc(k.id_kartu) + "','HOLD')", 'd', 'w-full') + '</div>';
  }
  let admin = '';
  if (role === 'ADMIN') {
    admin = '<dl class="grid grid-cols-2 gap-x-3 gap-y-1 text-sm mt-3"><dt class="text-slate-500">Folder struk</dt><dd class="text-right">' + (k.id_folder_drive ? 'Folder khusus kartu' : 'Folder global') + '</dd>' +
      '<dt class="text-slate-500">Telegram</dt><dd class="text-right">' + (k.telegram_chat_id ? 'Chat khusus kartu' : 'Chat global') + '</dd>' +
      '<dt class="text-slate-500">Transaksi belum selesai</dt><dd class="text-right angka">' + k.trxTerbuka + '</dd></dl>' +
      '<div class="flex gap-2 mt-3">' + btn('Ubah kartu', "formKartu('" + esc(k.id_kartu) + "')", 's', 'flex-1') + btn('Uji notifikasi', "ujiNotif('" + esc(k.id_kartu) + "')", 's', 'flex-1') + '</div>';
  }
  return '<section class="panel ' + (nonaktif ? 'opacity-70' : '') + '"><div class="flex items-start justify-between gap-3"><div class="min-w-0">' +
    '<div class="text-sm text-slate-600">' + esc(k.nama_kartu || 'Kartu') + '</div>' +
    '<div class="angka text-xl font-semibold tracking-wide">•••• •••• •••• ' + esc(k.empat) + '</div>' +
    '<div class="text-xs text-slate-500 mt-0.5">Registrar: ' + esc(k.registrar) + (k.kelola ? ' (Anda)' : '') + '</div></div>' + chip + '</div>' +
    '<dl class="grid grid-cols-3 gap-3 mt-4 text-sm"><div><dt class="text-slate-500">Plafon</dt><dd class="angka font-medium">' + rp(k.plafon) + '</dd></div>' +
    '<div><dt class="text-slate-500">Cetak</dt><dd class="font-medium">Tgl ' + k.tgl_cetak + '</dd></div>' +
    '<div><dt class="text-slate-500">Jatuh tempo</dt><dd class="font-medium">Tgl ' + k.tgl_jatuh_tempo + '</dd></div></dl>' +
    '<div class="mt-3 text-sm flex justify-between"><span class="text-slate-500">Sisa limit virtual</span><span class="angka font-semibold ' + (k.limit.sisa < 0 ? 'text-buoy' : '') + '">' + rp(k.limit.sisa) + '</span></div>' +
    (hold ? '<div class="mt-3 rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-900"><span class="font-medium">Alasan HOLD:</span> ' + esc(k.alasan) + '<div class="text-xs mt-1 text-red-800/80">Oleh ' + esc(k.diubah_oleh) + ', ' + esc(k.diubah_pada) + '</div></div>' : '') +
    kontrol + admin + '</section>';
}

async function ubahKartu(id, status) {
  const alasan = status === 'HOLD' ? nilai('kAls_' + id) : nilai('kCat_' + id);
  if (status === 'HOLD' && alasan.length < 5) { toast('Alasan STOP wajib diisi (minimal 5 karakter).', 'err'); return; }
  const k = kartuById(id);
  const ya = await tanya(status === 'HOLD' ? 'STOP penggunaan kartu?' : 'Aktifkan kartu kembali?',
    (k ? k.label + ': ' : '') + (status === 'HOLD' ? 'Semua pengguna akan diberi tahu dan Pre-Request baru terkunci.' : 'Pengguna dapat mengajukan Pre-Request kembali.'),
    status === 'HOLD' ? 'STOP kartu' : 'Aktifkan', status === 'HOLD');
  if (ya) jalankan('setStatusKartu', { id_kartu: id, status: status, alasan: alasan }, status === 'HOLD' ? 'Kartu di-HOLD dan notifikasi dikirim.' : 'Kartu diaktifkan kembali.');
}

async function formKartu(id) {
  let users;
  try { users = await panggil('daftarUser'); } catch (e) { toast(e.message, 'err'); return; }
  const reg = users.filter(function (u) { return u.role === 'REGISTRAR' && u.status === 'AKTIF'; });
  if (!reg.length) { toast('Belum ada pengguna Registrar yang aktif. Tambahkan atau ubah peran pengguna di menu Pengguna.', 'err'); return; }
  const k = id ? S.kartuAdmin[id] : { nama_kartu: '', empat: '', plafon: 0, tgl_cetak: 20, tgl_jatuh_tempo: 5, id_registrar: reg[0].id_user, id_folder_drive: '', telegram_chat_id: '', status: 'AKTIF', trxTerbuka: 0 };
  const opsiReg = reg.map(function (u) { return '<option value="' + esc(u.id_user) + '" ' + (u.id_user === k.id_registrar ? 'selected' : '') + '>' + esc(u.nama) + ' (' + esc(u.id_user) + ')</option>'; }).join('');
  modal('<form onsubmit="kirimKartu(event,' + (id ? 'false' : 'true') + ",'" + esc(id) + '\')" class="space-y-3">' +
    '<div><label class="lbl" for="cNama">Nama kartu</label><input id="cNama" class="fld" maxlength="60" value="' + esc(k.nama_kartu) + '" placeholder="Contoh: KKP Biro Umum" required></div>' +
    '<div class="grid grid-cols-2 gap-3"><div><label class="lbl" for="cEmp">4 digit terakhir</label><input id="cEmp" class="fld angka" inputmode="numeric" maxlength="4" pattern="\\d{4}" value="' + esc(k.empat) + '" required></div>' +
    '<div><label class="lbl" for="cPlf">Plafon (Rp)</label><input id="cPlf" class="fld angka" inputmode="numeric" value="' + (k.plafon ? k.plafon.toLocaleString('id-ID') : '') + '" oninput="fmtInput(this)" required></div></div>' +
    '<p class="text-xs text-slate-500 -mt-1">Jangan memasukkan nomor kartu penuh, CVV, atau PIN.</p>' +
    '<div><label class="lbl" for="cReg">Registrar kartu</label><select id="cReg" class="fld">' + opsiReg + '</select>' +
    '<p class="text-xs text-slate-500 mt-1">Satu Registrar boleh memegang beberapa kartu, dan tetap dapat memakai kartu sebagai pengguna.</p></div>' +
    '<div class="grid grid-cols-2 gap-3"><div><label class="lbl" for="cCtk">Tanggal cetak (1–31)</label><input id="cCtk" class="fld angka" type="number" min="1" max="31" value="' + k.tgl_cetak + '" required></div>' +
    '<div><label class="lbl" for="cJt">Jatuh tempo (1–31)</label><input id="cJt" class="fld angka" type="number" min="1" max="31" value="' + k.tgl_jatuh_tempo + '" required></div></div>' +
    '<div><label class="lbl" for="cFol">ID folder Drive struk (opsional)</label><input id="cFol" class="fld" maxlength="100" value="' + esc(k.id_folder_drive) + '" placeholder="Bagian setelah /folders/ pada URL folder">' +
    '<p class="text-xs text-slate-500 mt-1">Bagikan folder ke akun pemilik skrip sebagai Editor. Kosong = subfolder kartu pada folder global.</p></div>' +
    '<div><label class="lbl" for="cTg">Telegram Chat ID (opsional)</label><input id="cTg" class="fld" maxlength="40" value="' + esc(k.telegram_chat_id) + '" placeholder="Contoh: -1001234567890">' +
    '<p class="text-xs text-slate-500 mt-1">Kosong = memakai chat global.</p></div>' +
    (id ? '<label class="flex items-start gap-2 text-sm"><input id="cNon" type="checkbox" class="mt-1" ' + (k.status === 'NONAKTIF' ? 'checked' : '') + '><span>Kartu ditutup / nonaktif <span class="text-slate-500">(hanya bila tidak ada transaksi yang belum selesai)</span></span></label>' : '') +
    '<button class="btn btn-p w-full" type="submit">Simpan kartu</button></form>', id ? 'Ubah kartu' : 'Tambah kartu');
}
async function kirimKartu(ev, baru, id) {
  ev.preventDefault();
  const non = document.getElementById('cNon');
  const data = {
    baru: baru, id_kartu: id, nama_kartu: nilai('cNama'), empat_digit_akhir: nilai('cEmp'), id_registrar: nilai('cReg'), plafon: angka('cPlf'),
    tgl_cetak: Number(nilai('cCtk')), tgl_jatuh_tempo: Number(nilai('cJt')), id_folder_drive: nilai('cFol'), telegram_chat_id: nilai('cTg'), nonaktif: non ? non.checked : false
  };
  await jalankan('simpanKartu', data, baru ? 'Kartu ditambahkan.' : 'Kartu diperbarui.');
}
async function ujiNotif(id) {
  try {
    const r = await panggil('ujiNotifikasi', { id_kartu: id });
    toast('Telegram: ' + (r.telegram ? 'terkirim' : (r.tokenTerpasang && r.chatIdTerpasang ? 'gagal' : 'token/chat ID belum diisi')) + '. Email: ' + (r.email ? 'terkirim' : 'gagal') + '.', r.telegram && r.email ? 'ok' : 'err');
  } catch (e) { toast(e.message, 'err'); }
}

// ============================================================================
// PENGGUNA (Admin)
// ============================================================================
async function vPengguna() {
  const us = await panggil('daftarUser');
  S.userMap = {};
  us.forEach(function (u) { S.userMap[u.id_user] = u; });
  const warnaRole = { ADMIN: 'bg-violet-100 text-violet-900', REGISTRAR: 'bg-sky-100 text-sky-900', USER: 'bg-slate-100 text-slate-700' };
  $('#konten').innerHTML =
    '<div class="flex items-center justify-between gap-3 mb-3"><h2 class="text-lg font-semibold">Pengguna</h2>' + btn(ik('plus', 'w-4 h-4') + 'Tambah', 'formUser()', 'p') + '</div>' +
    '<div class="grid grid-cols-1 md:grid-cols-2 gap-2">' + us.map(function (u) {
      return '<div class="bg-white rounded-xl border border-tide-100 p-3.5 ' + (u.status === 'NONAKTIF' ? 'opacity-70' : '') + '">' +
        '<div class="flex justify-between gap-3"><div class="min-w-0"><div class="font-medium truncate">' + esc(u.nama) + '</div><div class="text-xs text-slate-500 truncate">' + esc(u.id_user) + ', ' + esc(u.email) + '</div>' +
        (u.jumlahKartu ? '<div class="text-xs text-tide-700 mt-1">Memegang ' + u.jumlahKartu + ' kartu</div>' : '') + '</div>' +
        '<div class="text-right shrink-0 space-y-1"><div><span class="inline-block px-2 py-0.5 rounded-full text-xs font-medium ' + warnaRole[u.role] + '">' + LABEL_ROLE[u.role] + '</span></div>' +
        '<div><span class="inline-block px-2 py-0.5 rounded-full text-xs font-medium ' + (u.status === 'AKTIF' ? 'bg-emerald-100 text-emerald-900' : 'bg-rose-100 text-rose-900') + '">' + u.status + '</span></div></div></div>' +
        '<div class="flex gap-2 mt-3">' + btn('Ubah', "formUser('" + esc(u.id_user) + "')", 's', 'flex-1') + btn(ik('lock', 'w-4 h-4') + 'Reset PIN', "resetPin('" + esc(u.id_user) + "')", 's', 'flex-1') + '</div></div>';
    }).join('') + '</div>';
}
function formUser(id) {
  const u = id ? S.userMap[id] : { id_user: '', nama: '', email: '', telegram_id: '', role: 'USER', status: 'AKTIF' };
  const sel = function (v, o) { return o.map(function (x) { return '<option value="' + x[0] + '" ' + (v === x[0] ? 'selected' : '') + '>' + x[1] + '</option>'; }).join(''); };
  modal('<form onsubmit="kirimUser(event,' + (id ? 'false' : 'true') + ')" class="space-y-3">' +
    '<div><label class="lbl" for="uId">ID pengguna</label><input id="uId" class="fld" maxlength="20" value="' + esc(u.id_user) + '" ' + (id ? 'readonly' : '') + ' required></div>' +
    '<div><label class="lbl" for="uNama">Nama lengkap</label><input id="uNama" class="fld" maxlength="80" value="' + esc(u.nama) + '" required></div>' +
    '<div><label class="lbl" for="uEmail">Email</label><input id="uEmail" type="email" class="fld" maxlength="100" value="' + esc(u.email) + '" required></div>' +
    '<div><label class="lbl" for="uTg">ID Telegram (opsional)</label><input id="uTg" class="fld" inputmode="numeric" value="' + esc(u.telegram_id) + '"></div>' +
    '<div class="grid grid-cols-2 gap-3"><div><label class="lbl" for="uRole">Peran</label><select id="uRole" class="fld">' + sel(u.role, [['USER', 'Pengguna'], ['REGISTRAR', 'Registrar'], ['ADMIN', 'Admin']]) + '</select></div>' +
    '<div><label class="lbl" for="uSt">Status</label><select id="uSt" class="fld">' + sel(u.status, [['AKTIF', 'AKTIF'], ['NONAKTIF', 'NONAKTIF']]) + '</select></div></div>' +
    '<p class="text-xs text-slate-500">Registrar juga dapat memakai kartu sebagai pengguna. Kartu yang dipegang ditetapkan di menu Kartu.</p>' +
    (id ? '' : '<div><label class="lbl" for="uPin">PIN awal (opsional)</label><input id="uPin" class="fld" inputmode="numeric" maxlength="8" placeholder="Kosongkan untuk dibuat otomatis"></div>') +
    '<button class="btn btn-p w-full" type="submit">Simpan</button></form>', id ? 'Ubah pengguna' : 'Tambah pengguna');
}
async function kirimUser(ev, baru) {
  ev.preventDefault();
  const data = { baru: baru, id_user: nilai('uId'), nama: nilai('uNama'), email: nilai('uEmail'), telegram_id: nilai('uTg'), role: nilai('uRole'), status: nilai('uSt') };
  if (baru) data.pin = nilai('uPin');
  try {
    const r = await panggil('simpanUser', data);
    tutupModal();
    await segarkan();
    if (baru) tampilPin(r.id_user, r.pinAwal, 'Pengguna dibuat');
    else toast('Pengguna diperbarui.');
  } catch (e) { toast(e.message, 'err'); }
}
async function resetPin(id) {
  if (!(await tanya('Reset PIN?', 'PIN baru akan dibuat untuk ' + id + ' dan hanya ditampilkan sekali.', 'Reset PIN', true))) return;
  try { const r = await panggil('resetPin', { id_user: id }); tampilPin(r.id_user, r.pin, 'PIN baru'); } catch (e) { toast(e.message, 'err'); }
}
function tampilPin(id, pin, judul) {
  modal('<p class="text-sm text-slate-600">Sampaikan PIN ini kepada <span class="font-medium">' + esc(id) + '</span> melalui saluran aman. PIN tidak dapat dilihat lagi setelah jendela ini ditutup.</p>' +
    '<div class="angka text-4xl font-semibold tracking-widest text-center py-6 bg-tide-50 rounded-xl my-4 select-all">' + esc(pin) + '</div>' +
    '<p class="text-xs text-slate-500">Pengguna dianjurkan segera mengganti PIN dari menu akun.</p>' + btn('Selesai', 'tutupModal()', 'p', 'w-full mt-4'), judul);
}

// ============================================================================
// AUDIT LOG (Admin)
// ============================================================================
let LOG_DATA = [];
async function vAudit() {
  LOG_DATA = await panggil('daftarLog');
  $('#konten').innerHTML = '<div class="flex items-center justify-between gap-3 mb-1"><h2 class="text-lg font-semibold">Log aktivitas</h2></div>' +
    '<p class="text-sm text-slate-600 mb-3">300 aksi terakhir, tidak dapat diubah dari aplikasi. Data lengkap ada di sheet tersembunyi LOG_AKTIVITAS.</p>' +
    '<input id="lgQ" class="fld mb-3" type="search" placeholder="Cari aksi, pelaku, atau detail…" oninput="tampilLog()" aria-label="Cari log">' +
    '<div id="lgList"></div>';
  tampilLog();
}
function tampilLog() {
  const q = (nilai('lgQ') || '').toLowerCase();
  const d = LOG_DATA.filter(function (x) { return !q || (x.aksi + ' ' + x.actor_id + ' ' + x.sebelum + ' ' + x.sesudah).toLowerCase().indexOf(q) >= 0; }).slice(0, 150);
  $('#lgList').innerHTML = d.length ? '<div class="panel p-0 divide-y divide-tide-50 overflow-hidden">' + d.map(function (x) {
    const penting = /STOP|GAGAL|DITOLAK|NOMINAL|HAPUS|RESET|STATUS_UBAH|USER_|SENDIRI|KARTU_/.test(x.aksi);
    return '<div class="px-4 py-3 text-sm"><div class="flex flex-wrap items-center gap-x-2 gap-y-0.5"><span class="font-semibold ' + (penting ? 'text-buoy' : 'text-tide-800') + '">' + esc(x.aksi) + '</span>' +
      '<span class="text-slate-500 text-xs">' + esc(x.waktu) + '</span><span class="text-xs text-slate-500">oleh ' + esc(x.actor_id) + ' (' + esc(x.actor_role) + ')</span></div>' +
      (x.sebelum ? '<div class="text-xs text-slate-500 mt-1 break-words"><span class="font-medium">Sebelum:</span> ' + esc(x.sebelum) + '</div>' : '') +
      (x.sesudah ? '<div class="text-xs text-slate-700 mt-0.5 break-words"><span class="font-medium">Sesudah:</span> ' + esc(x.sesudah) + '</div>' : '') + '</div>';
  }).join('') + '</div>' : kosong('Tidak ada log yang cocok.');
}

// ============================================================================
// PROFIL & UBAH PIN
// ============================================================================
function formProfil() {
  modal('<div class="mb-4 flex items-center gap-3"><span class="w-12 h-12 rounded-full bg-tide-100 text-tide-800 font-semibold flex items-center justify-center shrink-0">' + esc(inisial(S.user.nama)) + '</span>' +
    '<div class="min-w-0"><div class="font-semibold truncate">' + esc(S.user.nama) + '</div><div class="text-sm text-slate-600">' + esc(S.user.id_user) + ', ' + LABEL_ROLE[S.user.role] + '</div><div class="text-sm text-slate-500 truncate">' + esc(S.user.email) + '</div></div></div>' +
    '<div class="space-y-2 mb-5">' +
    (bisaPasang() ? btn('Pasang aplikasi di layar utama', 'pasangAplikasi()', 's', 'w-full') : '') +
    (S.antrean ? btn('Antrean pengiriman (' + S.antrean + ')', 'formAntrean()', 's', 'w-full') : '') +
    btn(ik('sync', 'w-4 h-4') + 'Muat ulang data', 'tutupModal();segarkanPaksa()', 's', 'w-full') + '</div>' +
    '<form onsubmit="kirimPin(event)" class="space-y-3"><h4 class="font-medium flex items-center gap-2">' + ik('lock', 'w-4 h-4') + 'Ubah PIN</h4>' +
    '<div><label class="lbl" for="pLama">PIN lama</label><input id="pLama" type="password" inputmode="numeric" class="fld" autocomplete="current-password" required></div>' +
    '<div><label class="lbl" for="pBaru">PIN baru (4–8 digit)</label><input id="pBaru" type="password" inputmode="numeric" maxlength="8" class="fld" autocomplete="new-password" required></div>' +
    '<button class="btn btn-p w-full" type="submit">Simpan PIN baru</button></form>' +
    '<hr class="my-5 border-tide-100">' + btn(ik('out', 'w-4 h-4') + 'Keluar', 'keluar()', 's', 'w-full') +
    '<p class="text-xs text-slate-400 text-center mt-4">KKP Control ' + esc(VERSI_APP) + (standalone() ? ', mode aplikasi' : '') + '</p>', 'Akun saya');
}
async function kirimPin(ev) {
  ev.preventDefault();
  try { await panggil('ubahPin', { pinLama: document.getElementById('pLama').value, pinBaru: document.getElementById('pBaru').value }); tutupModal(); toast('PIN berhasil diubah.'); }
  catch (e) { toast(e.message, 'err'); }
}

document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { $('#modal2').innerHTML = ''; tutupModal(); } });

;
/* ============================================================================
   KKP-CONTROL PWA — service worker, pemasangan, banner status, gestur, boot
   ========================================================================== */

// ---------- Service worker & pembaruan versi ----------
function daftarSW() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  const adaKontrol = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then(function (reg) {
    if (reg.waiting && navigator.serviceWorker.controller) { S.update = true; S.swReg = reg; renderBanner(); }
    reg.addEventListener('updatefound', function () {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener('statechange', function () {
        if (w.state === 'installed' && navigator.serviceWorker.controller) { S.update = true; S.swReg = reg; renderBanner(); }
      });
    });
    setInterval(function () { reg.update().catch(function () { /* abaikan */ }); }, 3600000);
  }).catch(function () { /* aplikasi tetap berjalan tanpa service worker */ });
  let sudahMuat = false;
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (!adaKontrol || sudahMuat) return;       // pemasangan pertama tidak perlu muat ulang
    sudahMuat = true;
    location.reload();
  });
}
function terapkanUpdate() {
  const w = S.swReg && S.swReg.waiting;
  if (w) w.postMessage({ type: 'SKIP_WAITING' }); else location.reload();
}

// ---------- Pemasangan ke layar utama ----------
let _promptInstal = null;
function standalone() { return (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true; }
function perangkatIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
function instalDitunda() { try { return Date.now() < Number(localStorage.getItem('kkp_instal_tunda') || 0); } catch (e) { return false; } }
function bisaPasang() { return !standalone() && (!!_promptInstal || perangkatIOS()); }
function bisaTawarInstal() { return bisaPasang() && !instalDitunda(); }
function tundaInstal() {
  try { localStorage.setItem('kkp_instal_tunda', String(Date.now() + 14 * 86400000)); } catch (e) { /* abaikan */ }
  renderBanner(); tampilInstalLogin();
}
async function pasangAplikasi() {
  if (_promptInstal) {
    _promptInstal.prompt();
    try { const r = await _promptInstal.userChoice; if (r.outcome === 'accepted') toast('Aplikasi dipasang di layar utama.'); } catch (e) { /* abaikan */ }
    _promptInstal = null;
    renderBanner(); tampilInstalLogin();
  } else if (perangkatIOS()) panduanIOS();
}
function panduanIOS() {
  modal('<ol class="space-y-3 text-sm">' +
    '<li class="flex gap-3"><span class="shrink-0 w-7 h-7 rounded-full bg-tide-100 text-tide-800 font-semibold flex items-center justify-center">1</span><span>Buka halaman ini di <b>Safari</b>, lalu ketuk ikon <b>Bagikan</b> (kotak dengan panah ke atas) di bilah bawah.</span></li>' +
    '<li class="flex gap-3"><span class="shrink-0 w-7 h-7 rounded-full bg-tide-100 text-tide-800 font-semibold flex items-center justify-center">2</span><span>Gulir dan pilih <b>Tambahkan ke Layar Utama</b>.</span></li>' +
    '<li class="flex gap-3"><span class="shrink-0 w-7 h-7 rounded-full bg-tide-100 text-tide-800 font-semibold flex items-center justify-center">3</span><span>Ketuk <b>Tambah</b>. Ikon KKP muncul di layar utama dan dibuka layar penuh seperti aplikasi.</span></li></ol>' +
    btn('Mengerti', 'tutupModal()', 'p', 'w-full mt-5'), 'Pasang di iPhone / iPad');
}
function tampilInstalLogin() {
  const el = document.getElementById('instalLogin');
  if (!el) return;
  el.innerHTML = bisaTawarInstal()
    ? '<div class="panel flex items-center justify-between gap-3"><span class="text-sm">Pasang di layar utama untuk akses lebih cepat.</span><span class="flex gap-1 shrink-0">' +
      '<button onclick="tundaInstal()" class="px-3 min-h-[44px] text-sm text-slate-500">Nanti</button>' +
      '<button onclick="pasangAplikasi()" class="btn btn-p">Pasang</button></span></div>'
    : '';
}

// ---------- Banner status (offline, antrean, pembaruan, pasang) ----------
function renderBanner() {
  const b = document.getElementById('banner');
  if (!b) return;
  let h = '';
  if (!S.online) h += '<div class="bg-amber-100 text-amber-900 text-sm px-4 py-2.5 text-center" role="status">Offline. Menampilkan data terakhir. Pre-Request, penandaan transaksi, dan unggah struk akan masuk antrean.</div>';
  if (S.antrean) h += '<button onclick="formAntrean()" class="w-full min-h-[44px] bg-tide-50 text-tide-800 text-sm px-4 py-2 text-center font-medium border-b border-tide-100">' + S.antrean + ' perubahan menunggu dikirim. Ketuk untuk melihat.</button>';
  if (S.update) h += '<div class="bg-tide-800 text-white text-sm px-4 py-2 flex items-center justify-between gap-3"><span>Versi baru tersedia.</span><button onclick="terapkanUpdate()" class="rounded-lg bg-white/15 px-4 min-h-[44px] font-semibold">Muat ulang</button></div>';
  if (bisaTawarInstal() && S.token) h += '<div class="bg-white border-b border-tide-100 text-sm px-4 py-2 flex items-center justify-between gap-3"><span>Pasang aplikasi di layar utama untuk akses cepat.</span><span class="flex gap-1 shrink-0"><button onclick="tundaInstal()" class="px-3 min-h-[44px] text-slate-500">Nanti</button><button onclick="pasangAplikasi()" class="rounded-lg bg-tide-700 text-white px-4 min-h-[44px] font-semibold">Pasang</button></span></div>';
  b.innerHTML = h;
}

// ---------- Tarik ke bawah untuk memuat ulang ----------
function pasangTarikMuat() {
  const ind = document.createElement('div');
  ind.id = 'ptr';
  ind.setAttribute('aria-hidden', 'true');
  ind.innerHTML = ik('sync', 'w-5 h-5');
  document.body.appendChild(ind);
  let y0 = null, tarik = 0;
  const ambang = 84;
  const reset = function () { y0 = null; tarik = 0; ind.style.transform = 'translate(-50%,-64px)'; ind.classList.remove('siap'); };
  window.addEventListener('touchstart', function (e) {
    const sibukOverlay = document.body.classList.contains('modal-buka') || S.sibuk > 0 || !S.token;
    y0 = (!sibukOverlay && window.scrollY <= 0 && e.touches.length === 1) ? e.touches[0].clientY : null;
  }, { passive: true });
  window.addEventListener('touchmove', function (e) {
    if (y0 === null) return;
    const dy = e.touches[0].clientY - y0;
    if (dy > 8 && window.scrollY <= 0) {
      tarik = Math.min(dy, 150);
      ind.style.transform = 'translate(-50%,' + (tarik * 0.55 - 64) + 'px) rotate(' + (tarik * 2.4) + 'deg)';
      ind.classList.toggle('siap', tarik > ambang);
    } else if (dy <= 0) reset();
  }, { passive: true });
  window.addEventListener('touchend', function () {
    const picu = tarik > ambang;
    reset();
    if (picu) segarkanPaksa();
  }, { passive: true });
  reset();
}

// ---------- Segarkan manual ----------
async function segarkanPaksa() {
  if (!S.token) return;
  if (!S.online) { toast('Anda sedang offline. Data terakhir yang tersimpan ditampilkan.', 'err'); return; }
  S.epochUsang = Date.now();
  navigator.vibrate && navigator.vibrate(8);
  await kirimAntrean();
  await segarkanSenyap();
}

// ---------- Penanganan galat global ----------
let _galatTerakhir = 0;
function pasangPenangkapGalat() {
  const tampil = function (pesan) {
    if (Date.now() - _galatTerakhir < 4000) return;
    _galatTerakhir = Date.now();
    toast(pesan || 'Terjadi kesalahan tak terduga. Coba ulangi.', 'err');
  };
  window.addEventListener('error', function (e) { if (e && e.message && !/ResizeObserver/.test(e.message)) tampil(); });
  window.addEventListener('unhandledrejection', function (e) {
    const m = e && e.reason && e.reason.message;
    if (m === 'SESI_HABIS') return;
    tampil(m);
  });
}

// ---------- Boot ----------
function lepasSplash() {
  const s = document.getElementById('splash');
  if (!s) return;
  s.classList.add('selesai');
  setTimeout(function () { s.remove(); }, 400);
}

function pasangPendengar() {
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); _promptInstal = e; renderBanner(); tampilInstalLogin(); });
  window.addEventListener('appinstalled', function () { _promptInstal = null; toast('Aplikasi terpasang.'); renderBanner(); tampilInstalLogin(); });
  window.addEventListener('online', function () { setOnline(true); });
  window.addEventListener('offline', function () { setOnline(false); });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    poll();
    if (S.token && S.antrean) kirimAntrean();
  });
  ['pointerdown', 'keydown', 'touchstart', 'scroll'].forEach(function (n) {
    window.addEventListener(n, function () { S.aktifTerakhir = Date.now(); }, { passive: true, capture: true });
  });
}

(function boot() {
  pasangPenangkapGalat();
  pasangPendengar();
  pasangTarikMuat();
  daftarSW();
  hangatkan();
  mulai();
})();

;
/* ============================================================================
   KKP-CONTROL PWA — Laporan PDF (bulanan & rentang waktu)
   Data diambil dari aksi API 'laporan'; PDF disusun di perangkat dengan jsPDF + autotable
   yang dimuat saat dibutuhkan (vendor/pdf.js), sehingga tidak membebani pemuatan awal.
   ========================================================================== */

const PDF_LIB_URL = 'vendor/pdf.js?v=d66548eb';
const PDF_BLN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const PDF_BLN3 = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

// ---------- Pemformat (murni; dipakai juga oleh uji di Node) ----------
function pdfAngka(n) {
  const v = Math.round(Number(n) || 0);
  return (v < 0 ? '-' : '') + Math.abs(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}
function pdfRp(n) { const a = pdfAngka(n); return a.charAt(0) === '-' ? '-Rp ' + a.slice(1) : 'Rp ' + a; }
function pdfTgl(s, panjang) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? Number(m[3]) + ' ' + (panjang ? PDF_BLN : PDF_BLN3)[Number(m[2]) - 1] + ' ' + m[1] : String(s || '-');
}
function pdfWaktu(s) {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/.exec(String(s || ''));
  return m ? pdfTgl(m[1]) + ' ' + m[2] + ' WIB' : String(s || '');
}
// Font standar PDF hanya memuat karakter Latin-1; karakter lain diganti agar tidak tampil rusak.
function pdfBersih(s) {
  return String(s == null ? '' : s)
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/\u2026/g, '...').replace(/\u2192/g, '->')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ' ')
    .replace(/[^\u0009\u000A\u0020-\u007E\u00A0-\u00FF\u2022]/g, '?');
}
function pdfPersen(bagian, total) { return total > 0 ? Math.round(bagian / total * 1000) / 10 : 0; }
function pdfPersenTeks(bagian, total) { return String(pdfPersen(bagian, total)).replace('.', ',') + '%'; }

function pdfNamaBerkas(d) {
  const m = d.meta;
  const waktu = m.mode === 'bulanan' ? 'Bulanan_' + m.bulan + (m.dasar === 'periode' ? '_PeriodeTagihan' : '') : 'Rentang_' + m.dari + '_sd_' + m.sampai;
  const k = m.id_kartu ? '_Kartu' + ((/(\d{4})$/.exec(m.label_kartu) || [])[1] || '') : '';
  return 'Laporan-KKP_' + waktu + k + '.pdf';
}
function pdfPeriodeTeks(m) {
  if (m.mode === 'bulanan') {
    const p = m.bulan.split('-').map(Number);
    return 'Bulan ' + PDF_BLN[p[1] - 1] + ' ' + p[0];
  }
  return pdfTgl(m.dari, true) + ' s.d. ' + pdfTgl(m.sampai, true);
}

// ---------- Penyusun PDF ----------
// jsPDF = kelas jsPDF (dengan plugin autotable terpasang). d = respons API 'laporan'.
// opsi: {kop: [baris...], kota: '', rinci: true, rekon: true}
function bangunPdf(jsPDF, d, opsi) {
  opsi = opsi || {};
  const m = d.meta, T = d.total;
  const doc = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait', compress: true });
  const LEBAR = 210, TINGGI = 297, KIRI = 15, KANAN = 15, ISI = LEBAR - KIRI - KANAN;
  const ATAS_LANJUT = 19, BAWAH = 18;
  const W = {
    ink: [15, 42, 55], t8: [23, 63, 75], t7: [27, 82, 96], t6: [31, 99, 112], t1: [213, 233, 235], t0: [238, 246, 247],
    amber: [217, 119, 6], kelp: [47, 143, 91], buoy: [184, 50, 31], abu: [81, 99, 107], garis: [190, 208, 213], zebra: [246, 250, 251]
  };
  const banyakKartu = d.kartu.length > 1;
  let y = 0;

  const warna = function (tipe, c) { if (tipe === 'fill') doc.setFillColor(c[0], c[1], c[2]); else if (tipe === 'text') doc.setTextColor(c[0], c[1], c[2]); else doc.setDrawColor(c[0], c[1], c[2]); };
  const tulis = function (str, x, yy, o) {
    o = o || {};
    doc.setFont('helvetica', o.gaya || 'normal'); doc.setFontSize(o.ukuran || 9); warna('text', o.warna || W.ink);
    doc.text(pdfBersih(str), x, yy, { align: o.rata || 'left', maxWidth: o.lebar });
  };
  const sesuaikan = function (str, lebarMaks, ukuran, gaya) {      // kecilkan huruf bila tidak muat
    doc.setFont('helvetica', gaya || 'bold');
    let u = ukuran;
    doc.setFontSize(u);
    while (u > 7 && doc.getTextWidth(pdfBersih(str)) > lebarMaks) { u -= 0.5; doc.setFontSize(u); }
    return u;
  };
  const ruang = function (perlu) { if (y + perlu > TINGGI - BAWAH) { doc.addPage(); y = ATAS_LANJUT; } };
  let hurufBagian = 0;
  const judulBagian = function (teks, perluRuang) {
    ruang(perluRuang || 38);
    const huruf = String.fromCharCode(65 + hurufBagian++);
    warna('fill', W.t7); doc.roundedRect(KIRI, y - 4.2, 6, 6, 1, 1, 'F');
    tulis(huruf, KIRI + 3, y + 0.1, { gaya: 'bold', ukuran: 9, warna: [255, 255, 255], rata: 'center' });
    tulis(teks, KIRI + 9, y + 0.2, { gaya: 'bold', ukuran: 10.5, warna: W.ink });
    warna('draw', W.t1); doc.setLineWidth(0.3); doc.line(KIRI, y + 3, LEBAR - KANAN, y + 3);
    y += 7;
  };
  const bersihSel = function (c) { return (c && typeof c === 'object') ? Object.assign({}, c, { content: pdfBersih(c.content) }) : pdfBersih(c); };
  const bersihBaris = function (arr) { return arr ? arr.map(function (r) { return r.map(bersihSel); }) : arr; };
  const tabel = function (o) { o.head = bersihBaris(o.head); o.body = bersihBaris(o.body); o.foot = bersihBaris(o.foot); doc.autoTable(o); };
  const gayaTabel = function (lebarKolom, extra) {
    const hasil = Object.assign({
      theme: 'grid', startY: y, tableWidth: ISI, margin: { left: KIRI, right: KANAN, top: ATAS_LANJUT, bottom: BAWAH },
      styles: { font: 'helvetica', fontSize: 7.8, cellPadding: { top: 1.7, bottom: 1.7, left: 2, right: 2 }, textColor: W.ink, lineColor: W.garis, lineWidth: 0.1, valign: 'middle', overflow: 'linebreak' },
      headStyles: { fillColor: W.t7, textColor: [255, 255, 255], fontStyle: 'bold', lineColor: W.t7, halign: 'left' },
      footStyles: { fillColor: W.t1, textColor: W.ink, fontStyle: 'bold' },
      alternateRowStyles: { fillColor: W.zebra }, rowPageBreak: 'avoid', showHead: 'everyPage', showFoot: 'lastPage',
      columnStyles: lebarKolom
    }, extra || {});
    const asli = hasil.didParseCell;
    hasil.didParseCell = function (h) {        // judul dan baris jumlah mengikuti perataan kolomnya
      const cs = lebarKolom[h.column.index];
      const sendiri = h.cell.raw && typeof h.cell.raw === 'object' && h.cell.raw.styles && h.cell.raw.styles.halign;
      if (cs && cs.halign && !sendiri && (h.section === 'head' || h.section === 'foot')) h.cell.styles.halign = cs.halign;
      if (asli) asli(h);
    };
    return hasil;
  };
  const selesaiTabel = function (gap) { y = doc.lastAutoTable.finalY + (gap == null ? 7 : gap); };
  // Batang tersegmen (lunas hijau, belum lunas biru) di dalam sel tabel.
  const batangSel = function (baris, maks) {
    return function (h) {
      if (h.section !== 'body' || h.column.index !== h.table.columns.length - 1) return;
      const b = baris[h.row.index];
      if (!b || !(maks > 0)) return;
      const x = h.cell.x + 1.5, w = h.cell.width - 3, yy = h.cell.y + h.cell.height / 2 - 1.3;
      warna('fill', W.t1); doc.rect(x, yy, w, 2.6, 'F');
      const lw = w * Math.min(b.lunas, b.nilai) / maks, bw = w * Math.max(b.nilai - b.lunas, 0) / maks;
      if (lw > 0) { warna('fill', W.kelp); doc.rect(x, yy, lw, 2.6, 'F'); }
      if (bw > 0) { warna('fill', W.t6); doc.rect(x + lw, yy, bw, 2.6, 'F'); }
    };
  };

  // ===== Halaman 1: kop =====
  y = 14;
  const kop = (opsi.kop || []).filter(function (x) { return String(x).trim(); });
  if (kop.length) {
    kop.forEach(function (baris, i) {
      const terakhir = i === kop.length - 1;
      tulis(String(baris).toUpperCase(), LEBAR / 2, y, { gaya: 'bold', ukuran: terakhir ? 12 : 10, rata: 'center', warna: W.ink });
      y += terakhir ? 5.2 : 4.6;
    });
    warna('draw', W.ink); doc.setLineWidth(0.9); doc.line(KIRI, y - 1.5, LEBAR - KANAN, y - 1.5);
    doc.setLineWidth(0.25); doc.line(KIRI, y - 0.2, LEBAR - KANAN, y - 0.2);
    y += 7;
  } else {
    warna('fill', W.ink); doc.roundedRect(KIRI, y - 5, 9, 6.4, 1, 1, 'F');
    warna('fill', [238, 243, 243]); doc.rect(KIRI + 1, y - 2.4, 7, 1.3, 'F');
    warna('fill', W.kelp); doc.rect(KIRI + 1, y - 0.2, 4, 0.7, 'F'); warna('fill', [245, 158, 11]); doc.rect(KIRI + 5.3, y - 0.2, 1.3, 0.7, 'F');
    tulis('KKP Control', KIRI + 12, y, { gaya: 'bold', ukuran: 12 });
    tulis('Pengendalian Kartu Kredit Pemerintah', LEBAR - KANAN, y, { ukuran: 8.5, warna: W.abu, rata: 'right' });
    warna('draw', W.t7); doc.setLineWidth(0.7); doc.line(KIRI, y + 3.2, LEBAR - KANAN, y + 3.2);
    y += 12;
  }

  // ===== Judul =====
  tulis('LAPORAN PENGGUNAAN KARTU KREDIT PEMERINTAH', LEBAR / 2, y, { gaya: 'bold', ukuran: 14.5, rata: 'center' });
  y += 6.2;
  tulis(m.mode === 'bulanan' ? 'Laporan Bulanan' : 'Laporan Rentang Waktu', LEBAR / 2, y, { ukuran: 10, rata: 'center', warna: W.t7, gaya: 'bold' });
  y += 5.6;
  tulis(pdfPeriodeTeks(m), LEBAR / 2, y, { gaya: 'bold', ukuran: 12, rata: 'center' });
  y += 8;

  // ===== Keterangan laporan =====
  const lingkupTeks = { SEMUA: 'Seluruh transaksi semua kartu (Admin)', KELOLA: 'Transaksi pada kartu yang dipegang Registrar', SAYA: 'Transaksi milik penyusun laporan' }[m.lingkup] || m.lingkup;
  const kartuTeks = m.id_kartu ? m.label_kartu : (d.kartu.length ? d.kartu.length + ' kartu: ' + d.kartu.map(function (k) { return k.label; }).join('; ') : 'Tidak ada kartu pada lingkup ini');
  const ket = [
    ['Kartu', kartuTeks],
    ['Dasar penanggalan', m.dasar === 'periode' ? 'Periode tagihan kartu (siklus cetak tagihan)' : 'Tanggal transaksi'],
    ['Lingkup data', lingkupTeks],
    ['Disusun oleh', m.pembuat.nama + ' (' + ({ ADMIN: 'Admin', REGISTRAR: 'Registrar', USER: 'Pengguna' }[m.pembuat.role] || m.pembuat.role) + '), ' + pdfWaktu(m.dibuat)]
  ];
  ket.forEach(function (k) {
    const baris = doc.splitTextToSize(pdfBersih(k[1]), ISI - 42);
    tulis(k[0], KIRI, y, { ukuran: 8.5, warna: W.abu });
    tulis(':', KIRI + 38, y, { ukuran: 8.5, warna: W.abu });
    doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); warna('text', W.ink);
    doc.text(baris, KIRI + 41, y);
    y += 4.4 * baris.length + 0.6;
  });
  y += 3;

  // ===== Ringkasan (kotak indikator) =====
  const kotak = [
    ['Total realisasi', pdfRp(T.nilai), T.jumlah + ' transaksi', W.t7],
    ['Sudah lunas', pdfRp(T.lunas), pdfPersenTeks(T.lunas, T.nilai) + ' dari realisasi', W.kelp],
    ['Belum lunas', pdfRp(T.belumLunas), pdfPersenTeks(T.belumLunas, T.nilai) + ' dari realisasi', W.t6],
    ['Request berjalan', pdfRp(T.requestAktif), T.requestJumlah + ' request (estimasi)', W.amber]
  ];
  const lk = (ISI - 3 * 4) / 4;
  kotak.forEach(function (k, i) {
    const x = KIRI + i * (lk + 4);
    warna('fill', W.t0); doc.roundedRect(x, y, lk, 22, 1.5, 1.5, 'F');
    warna('fill', k[3]); doc.rect(x, y + 1.5, 1.3, 19, 'F');
    tulis(k[0], x + 4, y + 5.6, { ukuran: 7.5, warna: W.abu });
    const u = sesuaikan(k[1], lk - 7, 12.5, 'bold');
    tulis(k[1], x + 4, y + 12.4, { gaya: 'bold', ukuran: u });
    tulis(k[2], x + 4, y + 18, { ukuran: 7.2, warna: W.abu });
  });
  y += 27;
  // batang komposisi lunas / belum lunas
  warna('fill', W.t1); doc.roundedRect(KIRI, y, ISI, 3.6, 1.2, 1.2, 'F');
  if (T.nilai > 0) {
    const wl = ISI * T.lunas / T.nilai;
    if (wl > 0.1) { warna('fill', W.kelp); doc.roundedRect(KIRI, y, Math.max(wl, 2.4), 3.6, 1.2, 1.2, 'F'); }
    if (T.belumLunas > 0) { warna('fill', W.t6); doc.rect(KIRI + wl, y, ISI - wl, 3.6, 'F'); if (wl <= 0.1) { doc.roundedRect(KIRI, y, ISI, 3.6, 1.2, 1.2, 'F'); } }
  }
  y += 8;
  const catatKecil = [];
  if (T.jumlah === 0 && T.requestJumlah === 0 && T.batalTolak === 0) catatKecil.push('Tidak ada transaksi pada periode dan lingkup laporan ini.');
  if (T.batalTolak > 0) catatKecil.push(T.batalTolak + ' transaksi ditolak/dibatalkan tidak dihitung dalam realisasi.');
  if (T.selisih !== 0) catatKecil.push('Selisih nominal tagihan bank terhadap struk: ' + pdfRp(T.selisih) + '.');
  catatKecil.forEach(function (c) { tulis(c, KIRI, y, { ukuran: 7.8, warna: W.abu, gaya: 'italic' }); y += 4; });
  y += 4;

  // ===== A. Per kartu =====
  if (d.kartu.length) {
    judulBagian('Rekapitulasi per kartu', 50);
    const body = d.kartu.map(function (k) {
      return [k.label + (k.status !== 'AKTIF' ? ' (' + k.status + ')' : ''), k.registrar, pdfAngka(k.plafon), String(k.jumlah), pdfAngka(k.nilai), pdfAngka(k.lunas), pdfAngka(k.sisaLimit)];
    });
    const foot = d.kartu.length > 1 ? [['Jumlah', '', '', String(d.kartu.reduce(function (a, k) { return a + k.jumlah; }, 0)), pdfAngka(T.nilai), pdfAngka(T.lunas), '']] : undefined;
    tabel(gayaTabel({ 0: { cellWidth: 38 }, 1: { cellWidth: 27 }, 2: { halign: 'right', cellWidth: 23 }, 3: { halign: 'right', cellWidth: 12 }, 4: { halign: 'right', cellWidth: 25 }, 5: { halign: 'right', cellWidth: 25 }, 6: { halign: 'right', cellWidth: 30 } }, {
      head: [['Kartu', 'Registrar', 'Plafon (Rp)', 'Trx', 'Realisasi (Rp)', 'Lunas (Rp)', 'Sisa limit saat cetak (Rp)']], body: body, foot: foot,
      didParseCell: function (h) {
        if (h.section === 'head' && h.column.index >= 2) h.cell.styles.halign = 'right';
        if (h.section === 'body' && h.column.index === 6 && d.kartu[h.row.index].sisaLimit < 0) h.cell.styles.textColor = W.buoy;
      }
    }));
    selesaiTabel();
  }

  // ===== B. Rincian per bulan / minggu =====
  if (d.rincian.baris.length) {
    judulBagian(d.rincian.jenis === 'minggu' ? 'Rincian per minggu' : 'Rincian per bulan', 45);
    const maks = Math.max.apply(null, d.rincian.baris.map(function (b) { return b.nilai; }).concat([1]));
    const brs = d.rincian.baris;
    tabel(gayaTabel({ 0: { cellWidth: 40 }, 1: { halign: 'right', cellWidth: 12 }, 2: { halign: 'right', cellWidth: 28 }, 3: { halign: 'right', cellWidth: 26 }, 4: { halign: 'right', cellWidth: 26 }, 5: { cellWidth: 48 } }, {
      head: [[d.rincian.jenis === 'minggu' ? 'Minggu' : 'Bulan', 'Trx', 'Realisasi (Rp)', 'Lunas (Rp)', 'Belum lunas (Rp)', 'Komposisi (hijau = lunas)']],
      body: brs.map(function (b) { return [b.label, String(b.jumlah), pdfAngka(b.nilai), pdfAngka(b.lunas), pdfAngka(b.nilai - b.lunas), '']; }),
      foot: [['Jumlah', String(T.jumlah), pdfAngka(T.nilai), pdfAngka(T.lunas), pdfAngka(T.belumLunas), '']],
      didParseCell: function (h) { if (h.section === 'head' && h.column.index >= 1 && h.column.index <= 4) h.cell.styles.halign = 'right'; },
      didDrawCell: batangSel(brs, maks)
    }));
    selesaiTabel();
  }

  // ===== C. Per kategori =====
  if (d.perKategori.length) {
    judulBagian('Rekapitulasi per kategori belanja', 45);
    const maks = d.perKategori[0].nilai || 1;
    tabel(gayaTabel({ 0: { cellWidth: 48 }, 1: { halign: 'right', cellWidth: 12 }, 2: { halign: 'right', cellWidth: 30 }, 3: { halign: 'right', cellWidth: 16 }, 4: { cellWidth: 74 } }, {
      head: [['Kategori', 'Trx', 'Realisasi (Rp)', '%', 'Proporsi']],
      body: d.perKategori.map(function (b) { return [b.label, String(b.jumlah), pdfAngka(b.nilai), pdfPersenTeks(b.nilai, T.nilai), '']; }),
      didParseCell: function (h) { if (h.section === 'head' && h.column.index >= 1 && h.column.index <= 3) h.cell.styles.halign = 'right'; },
      didDrawCell: batangSel(d.perKategori.map(function (b) { return { nilai: b.nilai, lunas: b.lunas }; }), maks)
    }));
    selesaiTabel();
  }

  // ===== D. Per pengguna =====
  if (d.perUser.length) {
    judulBagian('Rekapitulasi per pengguna', 40);
    tabel(gayaTabel({ 0: { cellWidth: 58 }, 1: { halign: 'right', cellWidth: 14 }, 2: { halign: 'right', cellWidth: 34 }, 3: { halign: 'right', cellWidth: 30 }, 4: { halign: 'right', cellWidth: 30 }, 5: { halign: 'right', cellWidth: 14 } }, {
      head: [['Pengguna', 'Trx', 'Realisasi (Rp)', 'Lunas (Rp)', 'Belum lunas (Rp)', '%']],
      body: d.perUser.map(function (b) { return [b.label, String(b.jumlah), pdfAngka(b.nilai), pdfAngka(b.lunas), pdfAngka(b.nilai - b.lunas), pdfPersenTeks(b.nilai, T.nilai)]; }),
      didParseCell: function (h) { if (h.section === 'head' && h.column.index >= 1) h.cell.styles.halign = 'right'; }
    }));
    selesaiTabel();
  }

  // ===== E. Status =====
  if (d.perStatus.length) {
    judulBagian('Status penyelesaian transaksi', 40);
    const warnaStatus = { 'Lunas': W.kelp, 'Ditolak': W.buoy, 'Dibatalkan': W.abu, 'Draft Request': W.amber, 'Disetujui': W.amber, 'Pending Struk': W.amber };
    tabel(gayaTabel({ 0: { cellWidth: 70 }, 1: { halign: 'right', cellWidth: 30 }, 2: { halign: 'right', cellWidth: 40 }, 3: { cellWidth: 40 } }, {
      head: [['Status', 'Jumlah', 'Nilai (Rp)', 'Dihitung sebagai']],
      body: d.perStatus.map(function (b) {
        const ket2 = ['Draft Request', 'Disetujui'].indexOf(b.status) >= 0 ? 'Request berjalan' : (['Ditolak', 'Dibatalkan'].indexOf(b.status) >= 0 ? 'Tidak dihitung' : 'Realisasi');
        return [b.status, String(b.jumlah), pdfAngka(b.nilai), ket2];
      }),
      didParseCell: function (h) {
        if (h.section === 'head' && (h.column.index === 1 || h.column.index === 2)) h.cell.styles.halign = 'right';
        if (h.section === 'body' && h.column.index === 0) { h.cell.styles.fontStyle = 'bold'; h.cell.styles.textColor = warnaStatus[d.perStatus[h.row.index].status] || W.t7; }
      }
    }));
    selesaiTabel();
  }

  // ===== F. Rekonsiliasi =====
  if (d.rekon && opsi.rekon !== false) {
    judulBagian('Rekonsiliasi e-Statement pada periode laporan', 40);
    tabel(gayaTabel({ 0: { halign: 'center' }, 1: { halign: 'center' }, 2: { halign: 'center' }, 3: { halign: 'center' } }, {
      head: [['Cocok dengan struk', 'Selisih nominal', 'Mutasi tanpa struk', 'Kredit/pembayaran (diabaikan)']],
      body: [[String(d.rekon.cocok), String(d.rekon.selisih), String(d.rekon.tanpaStruk), String(d.rekon.kredit)]],
      headStyles: { fillColor: W.t7, textColor: [255, 255, 255], fontStyle: 'bold', halign: 'center', lineColor: W.t7 },
      bodyStyles: { fontSize: 11, fontStyle: 'bold', halign: 'center' }, alternateRowStyles: {},
      didParseCell: function (h) { if (h.section === 'body' && h.column.index === 2 && d.rekon.tanpaStruk > 0) h.cell.styles.textColor = W.buoy; }
    }));
    selesaiTabel(3);
    if (d.rekon.tanpaStruk > 0) { tulis('Mutasi bank tanpa struk senilai ' + pdfRp(d.rekon.nilaiTanpaStruk) + ' memerlukan tindak lanjut (hubungi pengguna atau cocokkan manual).', KIRI, y + 1, { ukuran: 8, warna: W.buoy, gaya: 'italic' }); y += 4; }
    y += 5;
  }

  // ===== Catatan =====
  const catatan = [
    'Realisasi mencakup transaksi berstatus Pending Struk sampai Lunas. Draft Request dan Disetujui dilaporkan sebagai request berjalan (nominal estimasi); Ditolak dan Dibatalkan tidak dihitung.',
    'Nilai transaksi memakai nominal tagihan bank bila sudah ada; bila belum, nominal pada struk; bila belum, nominal estimasi.',
    m.dasar === 'periode' ? 'Transaksi dikelompokkan menurut periode tagihan kartu (siklus cetak tagihan), sehingga dapat mencakup tanggal transaksi di luar bulan kalender yang sama.' : 'Transaksi dikelompokkan menurut tanggal transaksi.',
    'Sisa limit pada Bagian A adalah posisi saat laporan dicetak, bukan posisi akhir periode.'
  ];
  if (d.terpotong) catatan.push('Lampiran memuat ' + pdfAngka(d.transaksi.length) + ' dari ' + pdfAngka(d.jumlahBaris) + ' transaksi (dibatasi agar dokumen tetap ringan). Seluruh angka ringkasan memakai semua data.');
  const tinggiCatatan = catatan.reduce(function (a, c) { return a + doc.splitTextToSize(pdfBersih(c), ISI - 6).length * 3.7 + 1; }, 0);
  ruang(tinggiCatatan + 12 + 48);        // catatan dan tanda tangan selalu satu halaman
  tulis('Catatan', KIRI, y, { gaya: 'bold', ukuran: 9 }); y += 4.6;
  catatan.forEach(function (c, i) {
    const baris = doc.splitTextToSize(pdfBersih(c), ISI - 6);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7.8); warna('text', W.abu);
    doc.text(String(i + 1) + '.', KIRI + 1, y);
    doc.text(baris, KIRI + 6, y);
    y += baris.length * 3.7 + 1;
  });
  y += 6;

  // ===== Tanda tangan =====
  ruang(46);
  const tglCetak = pdfTgl(m.dibuat.slice(0, 10), true);
  tulis((opsi.kota ? opsi.kota + ', ' : '') + tglCetak, LEBAR - KANAN - 30, y, { ukuran: 9, rata: 'center' });
  y += 6;
  const kol = [KIRI + 30, LEBAR - KANAN - 30];
  tulis('Disusun oleh,', kol[0], y, { ukuran: 9, rata: 'center' });
  tulis('Mengetahui,', kol[1], y, { ukuran: 9, rata: 'center' });
  y += 4.6;
  const peran = { ADMIN: 'Admin KKP Control', REGISTRAR: 'Registrar KKP', USER: 'Pengguna KKP' }[m.pembuat.role] || 'Penyusun';
  tulis(peran, kol[0], y, { ukuran: 8.5, rata: 'center', warna: W.abu });
  tulis('Registrar KKP', kol[1], y, { ukuran: 8.5, rata: 'center', warna: W.abu });
  y += 24;
  const namaReg = m.registrar.length === 1 ? m.registrar[0] : '';
  [[m.pembuat.nama, kol[0]], [namaReg || '(..............................)', kol[1]]].forEach(function (n) {
    tulis(n[0], n[1], y, { gaya: 'bold', ukuran: 9.5, rata: 'center' });
    if (n[0].charAt(0) !== '(') { const w = Math.min(doc.getTextWidth(pdfBersih(n[0])), 56); warna('draw', W.ink); doc.setLineWidth(0.3); doc.line(n[1] - w / 2, y + 1.2, n[1] + w / 2, y + 1.2); }
  });
  y += 5;
  if (m.registrar.length > 1) tulis('Registrar: ' + m.registrar.join(', '), kol[1], y, { ukuran: 7.5, rata: 'center', warna: W.abu });

  // ===== Lampiran: daftar rinci =====
  if (opsi.rinci !== false && d.transaksi.length) {
    y += 12;
    if (y > TINGGI - BAWAH - 50) { doc.addPage(); y = ATAS_LANJUT; }
    tulis('LAMPIRAN. DAFTAR RINCI TRANSAKSI', KIRI, y, { gaya: 'bold', ukuran: 11 });
    tulis(pdfPeriodeTeks(m) + ' | ' + pdfAngka(d.jumlahBaris) + ' transaksi', LEBAR - KANAN, y, { ukuran: 8.5, warna: W.abu, rata: 'right' });
    warna('draw', W.t1); doc.setLineWidth(0.3); doc.line(KIRI, y + 2.6, LEBAR - KANAN, y + 2.6);
    y += 6;
    const taksiran = ['Draft Request', 'Disetujui', 'Ditolak', 'Dibatalkan'];
    const warnaStatus = { 'Lunas': W.kelp, 'Ditolak': W.buoy, 'Dibatalkan': W.abu, 'Draft Request': W.amber, 'Disetujui': W.amber, 'Pending Struk': W.amber };
    const potong = function (s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '...' : s; };
    const body = d.transaksi.map(function (t, i) {
      const empat = (/(\d{4})$/.exec(t.label_kartu || '') || [])[1];
      const tgl = pdfTgl(t.tgl_trx) + '\n' + t.id_trx + (banyakKartu && empat ? '\nKartu ' + empat : '');
      return [String(i + 1), tgl, potong(t.merchant, 46) + '\n' + potong(t.tujuan, 62), potong(t.nama_user, 26), potong(t.kategori, 28) + '\nKode ' + potong(t.kode_akun, 18),
        pdfAngka(t.nominal) + (taksiran.indexOf(t.status) >= 0 ? '\n(estimasi)' : ''), t.status];
    });
    tabel(gayaTabel({ 0: { cellWidth: 8, halign: 'center' }, 1: { cellWidth: 28 }, 2: { cellWidth: 44 }, 3: { cellWidth: 24 }, 4: { cellWidth: 28 }, 5: { halign: 'right', cellWidth: 24 }, 6: { cellWidth: 24 } }, {
      startY: y, styles: { font: 'helvetica', fontSize: 7.2, cellPadding: { top: 1.4, bottom: 1.4, left: 1.6, right: 1.6 }, textColor: W.ink, lineColor: W.garis, lineWidth: 0.1, valign: 'top', overflow: 'linebreak' },
      head: [['No', 'Tanggal / ID', 'Merchant / Tujuan', 'Pemohon', 'Kategori / Kode akun', 'Nominal (Rp)', 'Status']],
      body: body,
      foot: [[{ content: 'Total realisasi periode (status Pending Struk sampai Lunas)', colSpan: 5, styles: { halign: 'left' } }, { content: pdfAngka(T.nilai), styles: { halign: 'right' } }, '']],
      didParseCell: function (h) {
        if (h.section === 'head' && h.column.index === 5) h.cell.styles.halign = 'right';
        if (h.section === 'body') {
          const t = d.transaksi[h.row.index];
          if (h.column.index === 6) { h.cell.styles.fontStyle = 'bold'; h.cell.styles.textColor = warnaStatus[t.status] || W.t7; }
          if (h.column.index === 5 && taksiran.indexOf(t.status) >= 0) h.cell.styles.textColor = W.abu;
        }
      }
    }));
  }

  // ===== Kepala & kaki setiap halaman =====
  const n = doc.getNumberOfPages();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i);
    if (i > 1) {
      tulis('Laporan Penggunaan Kartu Kredit Pemerintah', KIRI, 11, { ukuran: 8, warna: W.abu });
      tulis(pdfPeriodeTeks(m), LEBAR - KANAN, 11, { ukuran: 8, warna: W.abu, rata: 'right' });
      warna('draw', W.t1); doc.setLineWidth(0.3); doc.line(KIRI, 13, LEBAR - KANAN, 13);
    }
    warna('draw', W.t1); doc.setLineWidth(0.3); doc.line(KIRI, TINGGI - 14, LEBAR - KANAN, TINGGI - 14);
    tulis('KKP Control | Dicetak ' + pdfWaktu(m.dibuat) + ' oleh ' + m.pembuat.nama, KIRI, TINGGI - 9.5, { ukuran: 7.5, warna: W.abu });
    tulis('Halaman ' + i + ' dari ' + n, LEBAR - KANAN, TINGGI - 9.5, { ukuran: 7.5, warna: W.abu, rata: 'right' });
  }
  doc.setProperties({
    title: 'Laporan Penggunaan KKP - ' + pdfPeriodeTeks(m), subject: 'Laporan penggunaan Kartu Kredit Pemerintah', author: pdfBersih(m.pembuat.nama),
    creator: 'KKP Control', keywords: 'KKP, kartu kredit pemerintah, laporan'
  });
  try { doc.setLanguage('id'); } catch (e) { /* versi lama */ }
  const blob = doc.output('blob');
  return { blob: blob, nama: pdfNamaBerkas(d), halaman: n, ukuran: blob.size, doc: doc };
}

// ============================================================================
// Antarmuka: formulir ekspor, pembuatan, unduh/bagikan
// ============================================================================
function muatPdfLib() {
  if (window.jspdf && window.jspdf.jsPDF) return Promise.resolve();
  if (S.pdfMuat) return S.pdfMuat;
  S.pdfMuat = new Promise(function (res, rej) {
    const sc = document.createElement('script');
    sc.src = PDF_LIB_URL; sc.async = true;
    sc.onload = function () { (window.jspdf && window.jspdf.jsPDF) ? res() : rej(new Error('Pustaka PDF gagal diinisialisasi.')); };
    sc.onerror = function () { S.pdfMuat = null; rej(new Error('Pustaka PDF tidak dapat dimuat. Periksa koneksi internet lalu coba lagi.')); };
    document.head.appendChild(sc);
  });
  return S.pdfMuat;
}

function tglLokalISO(d) { return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }); }
function awalBulanISO(tahun, bulan0) { return tahun + '-' + ('0' + (bulan0 + 1)).slice(-2) + '-01'; }
function akhirBulanISO(tahun, bulan0) { return tahun + '-' + ('0' + (bulan0 + 1)).slice(-2) + '-' + ('0' + new Date(tahun, bulan0 + 1, 0).getDate()).slice(-2); }

function bukaFormLaporan() {
  if (!S.online) { toast('Ekspor laporan memerlukan koneksi internet.', 'err'); return; }
  S.lap = S.lap || { mode: 'bulanan' };
  const hari = hariIniLokal();
  const kartu = kartuList();
  const opsiKartu = '<option value="">Semua kartu</option>' + kartu.map(function (k) { return '<option value="' + esc(k.id_kartu) + '">' + esc(k.label) + '</option>'; }).join('');
  const bisaRekon = S.user.role === 'ADMIN' || (S.user.role === 'REGISTRAR' && kelolaAda());
  modal('<form onsubmit="kirimLaporan(event)" class="space-y-4">' +
    '<div><span class="lbl">Jenis laporan</span><div id="lapSeg"></div></div>' +
    '<div id="lapBulanan" class="space-y-3"><div><label class="lbl" for="lpBulan">Bulan</label><input id="lpBulan" type="month" class="fld" value="' + hari.slice(0, 7) + '" required pattern="\\d{4}-\\d{2}"></div>' +
    '<div><label class="lbl" for="lpDasar">Dasar pengelompokan</label><select id="lpDasar" class="fld"><option value="tanggal">Tanggal transaksi</option><option value="periode">Periode tagihan kartu</option></select></div></div>' +
    '<div id="lapRentang" class="space-y-3 hidden"><div class="grid grid-cols-2 gap-3"><div><label class="lbl" for="lpDari">Dari tanggal</label><input id="lpDari" type="date" class="fld" value="' + hari.slice(0, 8) + '01"></div>' +
    '<div><label class="lbl" for="lpSampai">Sampai tanggal</label><input id="lpSampai" type="date" class="fld" value="' + hari + '"></div></div>' +
    '<div class="flex flex-wrap gap-2">' + [['bulanIni', 'Bulan ini'], ['bulanLalu', 'Bulan lalu'], ['tigaBulan', '3 bulan terakhir'], ['tahunIni', 'Tahun ini']].map(function (p) {
      return '<button type="button" onclick="setPresetLaporan(\'' + p[0] + '\')" class="px-3 min-h-[40px] rounded-full border border-tide-200 bg-white text-sm font-medium text-tide-800 active:bg-tide-50">' + p[1] + '</button>';
    }).join('') + '</div></div>' +
    (kartu.length > 1 ? '<div><label class="lbl" for="lpKartu">Kartu</label><select id="lpKartu" class="fld">' + opsiKartu + '</select></div>' : '<input type="hidden" id="lpKartu" value="">') +
    (S.user.role === 'REGISTRAR' && kelolaAda() ? '<div><label class="lbl" for="lpLingkup">Lingkup data</label><select id="lpLingkup" class="fld"><option value="KELOLA">Kartu yang saya pegang</option><option value="SAYA">Transaksi saya</option></select></div>' : '') +
    '<div class="space-y-2"><label class="flex items-center gap-3 min-h-[44px]"><input id="lpRinci" type="checkbox" checked><span class="text-sm">Sertakan lampiran daftar rinci transaksi</span></label>' +
    (bisaRekon ? '<label class="flex items-center gap-3 min-h-[44px]"><input id="lpRekon" type="checkbox" checked><span class="text-sm">Sertakan rekonsiliasi e-Statement</span></label>' : '') + '</div>' +
    '<button id="lpBtn" class="btn btn-p w-full" type="submit">' + ik('file', 'w-5 h-5') + 'Buat laporan PDF</button>' +
    '<p class="text-xs text-slate-500">PDF disusun di perangkat ini dari data yang boleh Anda lihat. Ukuran kertas A4 dengan nomor halaman, siap dicetak.</p></form>', 'Ekspor laporan PDF');
  setModeLaporan(S.lap.mode);
  if (S.view === 'rekap') {                       // ikuti filter yang sedang dipilih di halaman Rekap
    if (S.rekap.periode) { document.getElementById('lpBulan').value = S.rekap.periode; document.getElementById('lpDasar').value = 'periode'; }
    if (S.rekap.id_kartu && document.getElementById('lpKartu')) document.getElementById('lpKartu').value = S.rekap.id_kartu;
  }
}

function setModeLaporan(mode) {
  S.lap.mode = mode;
  const seg = document.getElementById('lapSeg');
  if (seg) seg.innerHTML = segmen([['bulanan', 'Bulanan'], ['rentang', 'Rentang waktu']], mode, 'setModeLaporan');
  const b = document.getElementById('lapBulanan'), r = document.getElementById('lapRentang');
  if (b && r) { b.classList.toggle('hidden', mode !== 'bulanan'); r.classList.toggle('hidden', mode !== 'rentang'); }
}

function setPresetLaporan(p) {
  const hari = hariIniLokal(), y = Number(hari.slice(0, 4)), mo = Number(hari.slice(5, 7)) - 1;
  let dari, sampai;
  if (p === 'bulanIni') { dari = awalBulanISO(y, mo); sampai = hari; }
  else if (p === 'bulanLalu') { const t = new Date(y, mo - 1, 1); dari = awalBulanISO(t.getFullYear(), t.getMonth()); sampai = akhirBulanISO(t.getFullYear(), t.getMonth()); }
  else if (p === 'tigaBulan') { const t = new Date(y, mo - 2, 1); dari = awalBulanISO(t.getFullYear(), t.getMonth()); sampai = hari; }
  else { dari = y + '-01-01'; sampai = hari; }
  document.getElementById('lpDari').value = dari;
  document.getElementById('lpSampai').value = sampai;
}

async function kirimLaporan(ev) {
  ev.preventDefault();
  const mode = S.lap.mode;
  const payload = mode === 'bulanan'
    ? { mode: 'bulanan', bulan: nilai('lpBulan'), dasar: nilai('lpDasar') }
    : { mode: 'rentang', dari: nilai('lpDari'), sampai: nilai('lpSampai') };
  payload.id_kartu = nilai('lpKartu');
  payload.lingkup = document.getElementById('lpLingkup') ? nilai('lpLingkup') : lingkupAwal();
  const rinci = document.getElementById('lpRinci').checked;
  const rekon = document.getElementById('lpRekon') ? document.getElementById('lpRekon').checked : false;
  const tombol = document.getElementById('lpBtn');
  const label = tombol.innerHTML;
  tombol.disabled = true; tombol.textContent = 'Mengambil data…';
  try {
    const hasil = await Promise.all([apiCall('laporan', payload, {}), muatPdfLib()]);
    tombol.textContent = 'Menyusun PDF…';
    await new Promise(function (r) { setTimeout(r, 40); });            // beri kesempatan layar menggambar ulang
    const cfg = (window.KKP_CONFIG && window.KKP_CONFIG.LAPORAN) || {};
    const pdf = bangunPdf(window.jspdf.jsPDF, hasil[0], { kop: cfg.kop || [], kota: cfg.kota || '', rinci: rinci, rekon: rekon });
    tampilHasilLaporan(pdf, hasil[0]);
  } catch (e) {
    tombol.disabled = false; tombol.innerHTML = label;
    toast(e.message, 'err');
  }
}

function tampilHasilLaporan(pdf, d) {
  if (S.lapUrl) { try { URL.revokeObjectURL(S.lapUrl); } catch (e) { /* abaikan */ } }
  S.lapBlob = pdf.blob; S.lapNama = pdf.nama; S.lapUrl = URL.createObjectURL(pdf.blob);
  const kb2 = pdf.ukuran >= 1048576 ? (pdf.ukuran / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(pdf.ukuran / 1024)) + ' KB';
  const lebar = window.matchMedia && matchMedia('(min-width: 768px)').matches;
  modal('<div class="rounded-xl bg-emerald-50 border border-emerald-200 p-4 flex items-start gap-3"><span class="shrink-0 w-9 h-9 rounded-full bg-kelp text-white flex items-center justify-center">' + ik('check', 'w-5 h-5') + '</span>' +
    '<div class="min-w-0"><div class="font-semibold">Laporan siap</div><div class="text-sm text-slate-700 break-all">' + esc(pdf.nama) + '</div>' +
    '<div class="text-sm text-slate-600 mt-1">' + pdf.halaman + ' halaman, ' + kb2 + ', ' + pdfAngka(d.jumlahBaris) + ' transaksi</div>' +
    (d.terpotong ? '<div class="text-xs text-amber-800 mt-1">Lampiran dibatasi ' + pdfAngka(d.transaksi.length) + ' baris pertama; ringkasan memakai semua data.</div>' : '') + '</div></div>' +
    '<div class="grid grid-cols-2 gap-2 mt-4">' + btn(ik('file', 'w-5 h-5') + 'Unduh PDF', 'unduhLaporan()', 'p') + btn('Buka / bagikan', 'bagikanLaporan()', 's') + '</div>' +
    (lebar ? '<iframe src="' + S.lapUrl + '#view=FitH" title="Pratinjau laporan" class="w-full h-[55vh] mt-4 rounded-lg border border-tide-100"></iframe>' : '') +
    '<p class="text-xs text-slate-500 mt-3">Tidak ada data yang dikirim keluar perangkat. Berkas ini hanya tersimpan sementara di memori browser sampai Anda menyimpannya.</p>', 'Ekspor laporan PDF', lebar ? 'md:max-w-3xl' : '');
}

function unduhLaporan() {
  if (!S.lapUrl) return;
  const a = document.createElement('a');
  a.href = S.lapUrl; a.download = S.lapNama; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
}

async function bagikanLaporan() {
  if (!S.lapBlob) return;
  try {
    const f = new File([S.lapBlob], S.lapNama, { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: S.lapNama }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  window.open(S.lapUrl, '_blank');
}
