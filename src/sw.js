// The cockpit's service worker (docs/cockpit.md, On the phone). It caches one thing, the offline page, and touches only
// page loads: everything else, every API call and every live update included, goes to the network as if it were not
// here. A page load that cannot reach the Mac (Tailscale off, the Mac asleep) shows the offline page with Retry,
// instead of an error page a home-screen app has no way out of.
const CACHE = 'orch-offline-v1';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(['/offline.html'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => caches.match('/offline.html')));
});
