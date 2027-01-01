// ChaosKalender Service Worker
// WICHTIG: CACHE_NAME bei jedem Deployment hochzählen (v5, v6, ...),
// sonst bleiben alte Dateien im Cache hängen und Updates kommen nicht an.
const CACHE_NAME = 'chaoskalender-v111';
// Eigener, dauerhafter Zwischenspeicher für unveränderliche Bibliotheken (bleibt über Updates erhalten).
const LIB_CACHE = 'chaoskalender-libs-1';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== LIB_CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Netzwerk-zuerst-Strategie: versucht IMMER zuerst die aktuelle Version
// aus dem Netz zu laden. Nur wenn kein Internet da ist, wird die
// zwischengespeicherte Version als Fallback genutzt.
//
// SICHERHEIT/STABILITÄT: Es werden nur GET-Anfragen für die eigene Seite und
// für die (versionsfesten) Firebase-Skripte und Schriften zwischengespeichert.
// Alles andere – vor allem der Datenbank- und Login-Verkehr (Firestore, Auth,
// Funktionen) – läuft unberührt am Service-Worker vorbei.
const CACHEBARE_FREMDE_HOSTS = ['www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

function istCachebar(request){
  if(request.method !== 'GET') return false;
  const url = new URL(request.url);
  if(url.origin === self.location.origin) return true;
  if(url.hostname === 'www.gstatic.com') return url.pathname.startsWith('/firebasejs/');
  return CACHEBARE_FREMDE_HOSTS.includes(url.hostname);
}

// Schnellstart: Die Firebase-Skripte (feste Versionsnummer im Pfad) und
// Schrift-Dateien ändern sich nie – die kommen direkt aus dem Zwischenspeicher
// (Cache zuerst), nur beim allerersten Mal aus dem Netz.
function istUnveraenderlich(request){
  const url = new URL(request.url);
  return (url.hostname === 'www.gstatic.com' && /^\/firebasejs\/\d+\.\d+\.\d+\//.test(url.pathname))
      || url.hostname === 'fonts.gstatic.com';
}

self.addEventListener('fetch', (event) => {
  if(!istCachebar(event.request)) return; // nicht anfassen -> normales Browser-Verhalten
  if(istUnveraenderlich(event.request)){
    event.respondWith(
      caches.match(event.request).then((treffer) => treffer || fetch(event.request).then((response) => {
        if(response && response.ok){
          const clone = response.clone();
          caches.open(LIB_CACHE).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return response;
      }))
    );
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if(response && response.ok){
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

// ---- Mitteilungen (Web-Push) ----
// Der Inhalt kommt verschlüsselt an; der Browser entschlüsselt ihn automatisch.
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = { t: 'ChaosKalender', b: event.data ? event.data.text() : '' }; }
  const ziel = (typeof d.u === 'string' && d.u.startsWith(self.registration.scope)) ? d.u : self.registration.scope;
  event.waitUntil(self.registration.showNotification(String(d.t || 'ChaosKalender').slice(0, 120), {
    body: String(d.b || '').slice(0, 600),
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: String(d.tag || 'ck'),
    renotify: true,
    data: { url: ziel }
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const ziel = (event.notification.data && event.notification.data.url) || self.registration.scope;
  event.waitUntil((async () => {
    const fenster = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const f of fenster) {
      if (f.url.startsWith(self.registration.scope)) { await f.focus(); f.postMessage({ typ: 'ck-link', url: ziel }); return; }
    }
    await self.clients.openWindow(ziel);
  })());
});
