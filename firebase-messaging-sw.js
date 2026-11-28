/* .eXe push notifications: shows the evening reminder when the app is closed */
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
firebase.initializeApp({
  apiKey: "AIzaSyA6-FsI3m5dq63r5iDT7JlMIYCrbjGQJhU",
  authDomain: "exe--app.firebaseapp.com",
  projectId: "exe--app",
  storageBucket: "exe--app.firebasestorage.app",
  messagingSenderId: "945381896981",
  appId: "1:945381896981:web:4a53df647c56b36eddaf1c"
});
firebase.messaging();
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({type: 'window', includeUncontrolled: true}).then(list => {
    for (const c of list) if (c.url.includes('/EXE/') && 'focus' in c) return c.focus();
    return clients.openWindow('./');
  }));
});
