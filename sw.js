// Offline support.
// Online: always fetch the newest app files (so updates arrive in one go, never half old/half new).
// Offline or very slow network: fall back to the saved copies.
const VERSION = 'medvault-v4';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/styles.css',
  'js/app.js',
  'js/art.js',
  'js/db.js',
  'js/exams.js',
  'js/pdfview.js',
  'js/util.js',
  'js/zip.js',
  'vendor/pdfjs/pdf.min.mjs',
  'vendor/pdfjs/pdf.worker.min.mjs',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];
// Files that never change between versions: serve straight from the saved copy.
const STATIC = /\/(vendor|icons)\//;

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's own HTTP cache so a new version never saves old files.
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function networkFirst(url, key, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled && res) { settled = true; resolve(res); } };
    const fromCache = () => caches.match(key, { ignoreSearch: true });
    const timer = setTimeout(() => fromCache().then(finish), timeoutMs);
    fetch(url, { cache: 'no-cache' })
      .then((res) => {
        clearTimeout(timer);
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(key, copy)); }
        finish(res);
      })
      .catch(() => {
        clearTimeout(timer);
        fromCache().then((c) => { if (!settled) { settled = true; resolve(c || Response.error()); } });
      });
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;

  if (req.mode === 'navigate') {
    e.respondWith(networkFirst(url.href, 'index.html'));
    return;
  }
  if (STATIC.test(url.pathname)) {
    e.respondWith(caches.match(req, { ignoreSearch: true }).then((c) => c || fetch(req)));
    return;
  }
  e.respondWith(networkFirst(url.href, url.href));
});
