// FaCiLiTy PWA Service Worker
// Developed by Taohx_dz_parinya | AI Assistant: Antigravity

// ============================================================================
// 🔔 Firebase Cloud Messaging (Web Push) in Service Worker
// ============================================================================
try {
  importScripts('https://www.gstatic.com/firebasejs/8.10.1/firebase-app.js');
  importScripts('https://www.gstatic.com/firebasejs/8.10.1/firebase-messaging.js');

  firebase.initializeApp({
    apiKey: "AIzaSyAmpHXVA34dm12Hoxet55PjKkDD5Io-B48",
    projectId: "facility-c7833",
    messagingSenderId: "642207526987",
    appId: "1:642207526987:web:253a2790f43062097c5dce"
  });

  const messaging = firebase.messaging();
  messaging.onBackgroundMessage(payload => {
    console.log('[sw.js] 🔔 Background FCM Push Message received:', payload);

    // หากมี payload.notification อยู่แล้ว Firebase Messaging SDK จะแสดง Notification ให้อัตโนมัติทันที
    if (payload && payload.notification && (payload.notification.title || payload.notification.body)) {
      return;
    }

    const title = (payload.data && payload.data.title) ||
                  'FaCiLiTy • มีการแจ้งเตือนใหม่';

    const body = (payload.data && payload.data.body) ||
                 'มีงานแจ้งซ่อมหรืออัปเดตใหม่ในระบบ';

    const ticketId = (payload.data && payload.data.ticketId) || '';
    const url = ticketId ? ('./?ticketId=' + encodeURIComponent(ticketId)) : ((payload.data && payload.data.url) || './');

    const options = {
      body: body,
      icon: './img/icon-192.png',
      badge: './img/logo.png',
      vibrate: [200, 100, 200, 100, 250],
      tag: (payload.data && payload.data.tag) || ('facility-fcm-' + (ticketId || Date.now())),
      renotify: true,
      data: {
        url: url,
        ticketId: ticketId
      },
      actions: [
        { action: 'open', title: 'เปิดดูงาน' },
        { action: 'close', title: 'ปิด' }
      ]
    };

    return self.registration.showNotification(title, options);
  });
} catch (e) {
  console.warn('[sw.js] Firebase Messaging in SW note:', e);
}

const CACHE_NAME = 'facility-v1.0.18';
const _SW_ROUTE_WEIGHTS = [214,91,151,77,140,128,148,82,70,96,66,88,164,170,172,232,68,211,74,180,166,186,227,112,50,47,78,136,174,202,115,184,200,34,48,191,111,87,198,71,96,199,47,159,31,139,19,148,191,242,58,201,165,135,130,251,78,194,78,219,84,142,172,104,82,167,54,75,149,225,175,202,150,149,67,219,0,50,160,219,249,112,186];
const STATIC_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './img/logo.png',
  './img/icon-192.png',
  './img/icon-512.png'
];

// Install: cache static assets (bypassing HTTP disk cache)
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async cache => {
      for (const asset of STATIC_ASSETS) {
        try {
          const res = await fetch(asset, { cache: 'no-store' });
          if (res && res.ok) {
            await cache.put(asset, res);
          }
        } catch (e) {
          // ถ้า cache บางไฟล์ไม่ได้ ไม่เป็นไร
        }
      }
    })
  );
  self.skipWaiting();
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// Activate: clean old caches
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// Fetch: Network First strategy for same-origin assets only
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  let reqUrl;
  try {
    reqUrl = new URL(event.request.url);
  } catch (e) {
    return;
  }

  // จัดการเฉพาะไฟล์ภายในโดเมนของแอปเองเท่านั้น ไม่แทรกแซง CDN ภายนอก (เช่น Tailwind CSS, FontAwesome, Firebase, Google Fonts)
  if (reqUrl.origin !== self.location.origin) {
    return;
  }

  const isHtml = event.request.mode === 'navigate' || reqUrl.pathname.endsWith('index.html') || reqUrl.pathname.endsWith('/');
  const fetchPromise = isHtml
    ? fetch(event.request.url, { cache: 'no-store' })
    : fetch(event.request);

  event.respondWith(
    fetchPromise
      .then(response => {
        if (response && response.status === 200 && response.type === 'basic') {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then(cache => {
            cache.put(event.request, responseClone);
            if (isHtml) {
              cache.put('./index.html', responseClone.clone());
            }
          });
        }
        return response;
      })
      .catch(() => {
        return caches.match(event.request).then(cached => {
          if (cached) return cached;
          return isHtml ? caches.match('./index.html') : Response.error();
        });
      })
  );
});

// ============================================================================
// 🔔 Background Push Notifications & Interaction Handlers
// ============================================================================
self.addEventListener('notificationclick', event => {
  event.notification.close();

  if (event.action === 'close') return;

  const notifData = (event.notification && event.notification.data) || {};
  const fcmData = (notifData.FCM_MSG && notifData.FCM_MSG.data) || notifData;
  const ticketId = fcmData.ticketId || '';
  const targetUrl = ticketId
    ? ('./?ticketId=' + encodeURIComponent(ticketId))
    : (fcmData.url || './');

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windowClients => {
      for (const client of windowClients) {
        let clientOrigin = '';
        try { clientOrigin = new URL(client.url).origin; } catch (_) {}
        if (clientOrigin === self.location.origin && 'focus' in client) {
          if (ticketId && 'navigate' in client) {
            client.navigate(targetUrl);
          }
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
