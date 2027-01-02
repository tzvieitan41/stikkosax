/* StikkoSax — Offline-capable Service Worker (Network-first for fresh updates, Cache fallback offline) */
const CACHE = 'stikkosax-v0.5.0';
// Sounds, models and the wasm runtime: big, fetched on first use, kept across app updates.
// Raise the number when one of these files changes.
const BIG = 'stikkosax-big-1';
const ASSETS = [
  './',
  './index.html',
  './i18n.js',
  './sax-fingerings.js',
  './sax-svg.js',
  './notation.js',
  './midi.js',
  './melody-worker.js',
  './melody-net.js',
  './audio-synth.js',
  './stretch.js',
  './app.js',
  './manifest.webmanifest'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE && k !== BIG).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;
  // Cache-first for the big immutable files, network-first for app code
  if (/\/(sounds|models|vendor)\//.test(url.pathname)) {
    e.respondWith(
      caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(BIG).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      }))
    );
    return;
  }
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
