// Service worker: makes EyeLink installable and shows push notifications (our own handler, no Firebase code here:
// the page gets the Firebase token; every push is shown by us, which iPhones require).
importScripts('config.js');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(clients.claim()));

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
