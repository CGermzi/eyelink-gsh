// Service worker: makes EyeLink installable and shows push notifications while the app is closed.
importScripts('config.js');
if (self.CONFIG && self.CONFIG.FIREBASE) {
  importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
    'https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
  firebase.initializeApp(self.CONFIG.FIREBASE);
  firebase.messaging();   // FCM shows the notification and opens the referral link on tap
}
