/**
 * Service Worker cho Hệ Thống Hồ Sơ Một Cửa (PWA)
 */

const CACHE_NAME = "hsmc-cache-v1.6.1-r2";
const ASSETS_TO_CACHE = [
  "/",
  "/index.html",
  "/core.js?v=1.6.1",
  "/charts.js?v=1.6.1",
  "/app.js?v=1.6.1",
  "/manifest.json",
  "/icons/icon16.png",
  "/icons/icon48.png",
  "/icons/icon128.png",
  "/icons/icon192.png",
  "/icons/icon512.png"
];

// Cài đặt Service Worker và lưu cache tĩnh
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE).catch((err) => {
        console.warn("[SW] Cache non-critical fail:", err);
      });
    }).then(() => self.skipWaiting())
  );
});

// Kích hoạt và dọn dẹp cache cũ
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Chiến lược Fetch: Network-First (luôn ưu tiên bản mới nhất từ máy chủ, fallback cache khi offline)
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === "basic") {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      })
      .catch(() => caches.match(event.request))
  );
});

// Nhấn vào thông báo -> mở hoặc focus vào cửa sổ ứng dụng
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      if (clientList.length > 0) {
        let client = clientList[0];
        for (let i = 0; i < clientList.length; i++) {
          if (clientList[i].focused) {
            client = clientList[i];
            break;
          }
        }
        return client.focus();
      }
      return clients.openWindow("/");
    })
  );
});
