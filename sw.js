// Subir el número de versión cada vez que se cambien los archivos de la app,
// para que los teléfonos descarguen la versión nueva.
const CACHE_NAME = 'salonpro-v11';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './app.css',
  './calc.js',
  './app.js',
  './modulos.js',
  './citas.js',
  './cloud.js',
  './manifest.json',
  './icon.svg'
];

// Con internet lento o inestable no se espera más de esto antes de abrir la copia guardada
const NETWORK_TIMEOUT_MS = 4000;

// Instalación del Service Worker
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    }).then(() => self.skipWaiting())
  );
});

// Activación y limpieza de cachés viejas
self.addEventListener('activate', (event) => {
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

// Red primero (para recibir siempre la versión nueva), con respaldo en caché
// si no hay conexión o la red tarda demasiado.
self.addEventListener('fetch', (event) => {
  // Solo interceptar peticiones GET
  if (event.request.method !== 'GET') return;

  // Solo nuestros archivos y las librerías de Firebase (gstatic).
  // Las llamadas a Firestore/Auth van directas a internet, sin pasar por la caché.
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin && url.hostname !== 'www.gstatic.com') return;

  const fromCache = () =>
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      if (event.request.mode === 'navigate') return caches.match('./index.html');
      return undefined;
    });

  const network = fetch(event.request).then((response) => {
    if (response && response.status === 200) {
      const copy = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
    }
    return response;
  });

  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), NETWORK_TIMEOUT_MS));

  event.respondWith(
    Promise.race([network, timeout])
      .then((response) => {
        if (response) return response;
        // La red tardó: se usa la copia guardada; si no hay copia, se sigue esperando a la red
        return fromCache().then((cached) => cached || network);
      })
      .catch(() => fromCache().then((cached) => cached || Response.error()))
  );
});
