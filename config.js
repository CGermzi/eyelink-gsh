// Fill these in after deploying (see README). Loaded by the page and by the service worker.
self.CONFIG = {
  // Apps Script web app URL (Deploy > Manage deployments > Web app URL), ends in /exec
  API_URL: 'https://script.google.com/macros/s/AKfycbzynsJwtLrZ-JNMJveoKvYEygYpXpwCzQ0t285_mejHK1RwRj5cCX5IKiaKLR1xSe0UQQ/exec',
  // Firebase web config object for push notifications; leave null until Firebase is set up
  FIREBASE: {
    apiKey: 'AIzaSyCXFr8K3FuL6-Fss3WnZmIX1YdIEkn06Ug',   // public web identifiers, not secrets
    authDomain: 'eyelink-gsh.firebaseapp.com',
    projectId: 'eyelink-gsh',
    storageBucket: 'eyelink-gsh.firebasestorage.app',
    messagingSenderId: '62859110684',
    appId: '1:62859110684:web:71eb0d46cd184eb00832d9'
  },
  // Firebase Cloud Messaging "Web Push certificates" public key
  VAPID_KEY: 'BEl50tsipOu7sDDIUpwKGtg1UOQ_-UvXMb7GyOFhmxLjVyBlkHbILXexvSTEWJ7-4klzzEelne85hCBIaqv3Vl8'
};
