/* Service worker mínimo: existe por dos motivos.
 *
 * 1. Android no ofrece "Instalar app" si no hay un service worker con
 *    manejador de fetch. Sin él, el icono no aparece.
 * 2. Si el servidor de casa no responde, abrir el icono mostraba la página de
 *    error del navegador. Con esto al menos abre el caparazón que quedó
 *    guardado, aunque los datos no estén.
 *
 * Regla: red primero, caché sólo como red de seguridad. Nunca se cachean las
 * respuestas de /api — son datos vivos y mostrar un precio viejo como si fuera
 * el de ahora es peor que no mostrar nada.
 */
const CACHE = 'visor-shell-v1';
const CAPARAZON = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/klinecharts.esm.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(CAPARAZON).catch(() => null))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;   // datos: siempre a la red
  if (url.pathname.startsWith('/dibujos/')) return;

  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copia = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copia)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('/index.html')))
  );
});
