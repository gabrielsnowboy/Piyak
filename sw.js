// Piyak service worker
// 1. Lets phones install Piyak as an app (it never intercepts the page itself).
// 2. Lets big incoming files flow straight into the Downloads folder while they arrive,
//    so they never have to fit in memory. The data only passes through: it is never cached.
// It deliberately stores NOTHING: no offline cache, no messages, no files.

const downloads = new Map(); // id -> { stream, name, size } — waiting for the download to start

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Remove any cache that might exist from an older version
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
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

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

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

  // Everything else (including the page itself) is left to the browser, untouched.
  // That way, if a network blocks Piyak or needs a Wi-Fi sign-in first, the browser
  // can show its own page explaining exactly what's wrong.
});
