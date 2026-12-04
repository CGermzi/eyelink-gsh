// Service worker: makes EyeLink installable and shows push notifications (our own handler, no Firebase code here:
// the page gets the Firebase token; every push is shown by us, which iPhones require).
importScripts('config.js');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(clients.claim()));

// Opens without signal: the page comes from the network when it can (so updates arrive) and from this phone when it can't;
// versioned app files (?v=…) and the Firebase/Preact libraries are kept on the phone. No patient data is cached here.
const APP_CACHE = 'eyelink-app';
const keep = (req, res) => { if (res.ok) { const c = res.clone(); caches.open(APP_CACHE).then(x => x.put(req, c)); } return res; };
// a new page names the current ?v=: older copies of the app files are deleted
const prune = res => res.text().then(t => {
  const m = t.match(/app\.js\?v=(\d+)/);
  if (m) caches.open(APP_CACHE).then(c => c.keys().then(ks => ks.forEach(k => { const v = new URL(k.url).searchParams.get('v'); if (v && v !== m[1]) c.delete(k); })));
}).catch(() => {});
self.addEventListener('fetch', e => {
  const req = e.request, u = new URL(req.url);
  if (req.method !== 'GET') return;
  const own = u.origin === location.origin;
  if (req.mode === 'navigate' || (own && /\/(index\.html)?$/.test(u.pathname))) {
    e.respondWith(fetch(req).then(r => { prune(r.clone()); return keep(req, r); }).catch(() => caches.match(req).then(r => r || caches.match(self.registration.scope))));
  } else if ((own && u.search.startsWith('?v=')) || /^https:\/\/(www\.gstatic\.com\/firebasejs\/|unpkg\.com\/)/.test(req.url)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => keep(req, r))));
  } else if (own && /\.(png|jpg|json)$/.test(u.pathname)) {   // logo, icons, toolkit pictures: from the phone, refreshed in the background
    e.respondWith(caches.match(req).then(hit => { const net = fetch(req).then(r => keep(req, r)).catch(() => hit || Response.error()); return hit || net; }));
  }
});

self.addEventListener('push', e => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch (x) {}
  const d = p.data || {}, n = p.notification || {}, urgent = d.urgent === '1';
  const link = d.link || (p.fcmOptions && p.fcmOptions.link) || self.registration.scope;
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || n.title || 'EyeLink GSH', {
      body: d.body || n.body || '', tag: d.refId || 'eyelink', renotify: true, requireInteraction: urgent,
      icon: 'icon-192.png', badge: 'icon-192.png', vibrate: urgent ? [600, 200, 600, 200, 600] : [300, 100, 300], data: { link }
    }),
    // an open EyeLink window chimes and refreshes straight away
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => ws.forEach(w => w.postMessage({ type: 'push', urgent, refId: d.refId || '' })))
  ]));
});

// tapping a notification opens (or focuses) EyeLink on that referral
self.addEventListener('notificationclick', e => {
  const link = (e.notification.data && e.notification.data.link) || self.registration.scope;
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(x => x.url.split('#')[0] === link.split('#')[0]);
    return w ? w.navigate(link).then(x => (x || w).focus()).catch(() => w.focus()) : clients.openWindow(link);
  }));
});
