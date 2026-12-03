// Service worker: makes EyeLink installable and shows push notifications while the app is closed.
importScripts('config.js');
if (self.CONFIG && self.CONFIG.FIREBASE) {
  importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
    'https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
  firebase.initializeApp(self.CONFIG.FIREBASE);
  firebase.messaging();   // FCM shows the notification and opens the referral link on tap
}

// tapping a notification EyeLink showed itself (app was open when it arrived): open that referral
self.addEventListener('notificationclick', e => {
  const link = e.notification.data && e.notification.data.link;
  if (!link) return;   // Firebase's own notifications are opened by Firebase
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(x => x.url.split('#')[0] === link.split('#')[0]);
    return w ? w.navigate(link).then(x => (x || w).focus()) : clients.openWindow(link);
  }));
});
