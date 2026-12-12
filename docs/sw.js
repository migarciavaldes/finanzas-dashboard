/* Service worker: cachea la aplicacion para funcionar offline e instalable.
 * Cambia CACHE_VERSION para publicar una version nueva: la pagina detectara el
 * service worker en espera y mostrara el aviso "Hay una version nueva". */

'use strict';

const CACHE_VERSION = 'v10';
const APP_SHELL = [
  './', './index.html', './manifest.webmanifest', './css/app.css',
  './js/app.js', './js/core.js', './js/xlsx.js', './js/store.js', './js/charts.js',
  './lib/xlsx.full.min.js', './lib/chart.umd.min.js',
  './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  // Sin skipWaiting automatico: la version nueva espera a que el usuario
  // acepte recargar (aviso en la pagina).
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_SHELL))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.action === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  // Cache-first: la app es estatica y todo el dato vive en IndexedDB.
  event.respondWith(
    caches.match(event.request).then((cached) =>
      cached ||
      fetch(event.request).then((response) => {
        const copy = response.clone();
        caches.open(CACHE_VERSION).then((cache) => cache.put(event.request, copy));
        return response;
      })
    )
  );
});
