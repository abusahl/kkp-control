/* KKP Control — service worker. Hanya menangani berkas aplikasi (satu origin).
   Permintaan ke Google Apps Script TIDAK pernah disentuh atau disimpan di sini;
   data tersimpan hanya di IndexedDB aplikasi dan dihapus saat keluar. */
'use strict';
const V = '2adcd85b';
const CACHE = 'kkp-shell-' + V;
const ASET = [
  "./",
  "index.html",
  "styles.css?v=2adcd85b",
  "app.js?v=2adcd85b",
  "config.js",
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/apple-touch-icon.png",
  "icons/favicon-32.png",
  "fonts/ibm-plex-sans-latin-400-normal.woff2",
  "fonts/ibm-plex-sans-latin-500-normal.woff2",
  "fonts/ibm-plex-sans-latin-600-normal.woff2",
  "fonts/ibm-plex-sans-latin-700-normal.woff2"
];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(ASET); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil((async function () {
    const nama = await caches.keys();
    await Promise.all(nama.filter(function (k) { return k.indexOf('kkp-shell-') === 0 && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    await self.clients.claim();
  })());
});

// Versi baru menunggu sampai pengguna menekan "Muat ulang" (hindari kehilangan isian formulir).
self.addEventListener('message', function (e) {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', function (e) {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') { e.respondWith(navigasi()); return; }
  if (url.pathname.slice(-10) === '/config.js') { e.respondWith(jaringanDulu(req)); return; }
  e.respondWith(cacheDulu(req));
});

async function navigasi() {
  const cache = await caches.open(CACHE);
  const ada = await cache.match('index.html') || await cache.match('./');
  if (ada) return ada;
  try { return await fetch('index.html'); }
  catch (err) { return new Response('Aplikasi belum tersimpan untuk penggunaan offline. Hubungkan ke internet lalu buka ulang.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }); }
}

async function cacheDulu(req) {
  const cache = await caches.open(CACHE);
  const ada = await cache.match(req);
  if (ada) return ada;
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) { return Response.error(); }
}

async function jaringanDulu(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await Promise.race([fetch(req, { cache: 'no-store' }), new Promise(function (_, tolak) { setTimeout(tolak, 4000); })]);
    if (res && res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const ada = await cache.match(req);
    return ada || Response.error();
  }
}
