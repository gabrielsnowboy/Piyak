// Piyak service worker
//
// 1. Keeps a copy of Piyak's OWN app files (page, code, styles, icons) on the device,
//    so Piyak still opens on networks that block the Piyak website.
//    It never stores messages, files or anything you type — only Piyak's public code.
// 2. Lets big incoming files flow straight into the Downloads folder while they arrive,
//    so they never have to fit in memory. That data only passes through: it is never cached.
//
// Updates: whenever the website is reachable, the page is always loaded fresh from it
// and the saved copy is refreshed, so you always get the latest version.

const APP_CACHE = 'piyak-app-20261216d';   // change this name to wipe every older saved copy
const NAV_TIMEOUT_MS = 4000;               // how long to wait for the website before using the saved copy
const downloads = new Map();               // id -> { stream, name, size } — waiting for the download to start

const scopeUrl = () => self.registration.scope;              // e.g. https://…/Piyak/

// Save the page plus every file it loads (found in the page itself)
async function saveAppCopy() {
  const cache = await caches.open(APP_CACHE);
  const res = await fetch(scopeUrl(), { cache: 'no-store' });
  if (!res.ok) return;
  const html = await res.clone().text();
  await cache.put(scopeUrl(), res);
  const files = new Set(['manifest.webmanifest']);
  for (const m of html.matchAll(/(?:src|href)="([^"#:]+)"/g)) files.add(m[1]);
  await Promise.all([...files].map(async (f) => {
    try {
      const url = new URL(f, scopeUrl()).href;
      const r = await fetch(url, { cache: 'no-store' });
      if (r.ok) await putFresh(cache, new Request(url), r);
    } catch (e) { /* skip anything that fails */ }
  }));
}

// Keep only the newest version of each file (e.g. app.js?v=new replaces app.js?v=old)
async function putFresh(cache, request, response) {
  const url = new URL(request.url);
  for (const key of await cache.keys()) {
    const k = new URL(key.url);
    if (k.pathname === url.pathname && k.search !== url.search) await cache.delete(key);
  }
  await cache.put(request, response);
}

self.addEventListener('install', (event) => {
  event.waitUntil(saveAppCopy().catch(() => {}).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Remove saved copies from older versions
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== APP_CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

// The page hands us a pipe (MessagePort) for one incoming file
self.addEventListener('message', (event) => {
  const d = event.data;
  const port = event.ports && event.ports[0];
  if (!d || d.t !== 'piyak-dl' || !port) return;
  const id = String(d.id);
  let ctrl;
  const stream = new ReadableStream({
    start(c) { ctrl = c; },
    cancel() { // user cancelled in the browser's download list
      try { port.postMessage({ t: 'cancelled' }); } catch (e) {}
      downloads.delete(id);
    }
  });
  port.onmessage = (ev) => {
    const m = ev.data;
    if (m instanceof ArrayBuffer) {
      try { ctrl.enqueue(new Uint8Array(m)); } catch (e) {}
    } else if (m && m.t === 'end') {
      try { ctrl.close(); } catch (e) {}
      port.close();
    } else if (m && m.t === 'abort') {
      try { ctrl.error(new Error('cancelled')); } catch (e) {}
      downloads.delete(id);
      port.close();
    }
  };
  downloads.set(id, { stream, name: String(d.name || 'file'), size: Number(d.size) || 0 });
  setTimeout(() => downloads.delete(id), 60000); // forget it if the download never starts
  port.postMessage({ t: 'ready' });
});

function fetchWithTimeout(request, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(request).then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // A big file download that the page asked for
  const m = url.origin === self.location.origin && url.pathname.match(/\/piyak-dl\/([^/]+)\//);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const dl = downloads.get(id);
    downloads.delete(id);
    if (!dl) { event.respondWith(new Response('Not found', { status: 404 })); return; }
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(dl.name),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
      'Cache-Control': 'no-store'
    };
    if (dl.size > 0) headers['Content-Length'] = String(dl.size);
    event.respondWith(new Response(dl.stream, { headers }));
    return;
  }

  // Only Piyak's own files; anything asking explicitly for a fresh copy (like the network check) goes straight out
  if (req.method !== 'GET' || url.origin !== self.location.origin || req.cache === 'no-store') return;

  // Opening Piyak: try the website first; if it's blocked or too slow, open the saved copy
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(APP_CACHE);
      try {
        const res = await fetchWithTimeout(req, NAV_TIMEOUT_MS);
        if (res.ok) {
          cache.put(scopeUrl(), res.clone()).catch(() => {});
          event.waitUntil(saveAppCopy().catch(() => {}));   // refresh the saved copy in the background
        }
        return res;
      } catch (e) {
        const saved = await cache.match(scopeUrl());
        if (saved) return saved;
        throw e;   // never opened before on this device: let the browser show its own error
      }
    })());
    return;
  }

  // App files (code, styles, icons): versioned names, so a saved copy is always the right one
  event.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    const saved = await cache.match(req);
    if (saved) return saved;
    const res = await fetch(req);
    if (res.ok) event.waitUntil(putFresh(cache, req, res.clone()).catch(() => {}));
    return res;
  })());
});
