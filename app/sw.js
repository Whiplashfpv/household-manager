const CACHE = 'household-manager-v1.1.0';
const ASSETS = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  if (new URL(e.request.url).pathname.includes('/api/')) return; // live pantry data: never cache
  // network-first so updates arrive when online; cache fallback offline
  e.respondWith(fetch(e.request).then((r) => { if (r.ok && new URL(e.request.url).origin === location.origin) { const c = r.clone(); caches.open(CACHE).then((ca) => ca.put(e.request, c)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
});

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let title = 'Household Manager';
    let body = 'You have an urgent chore reminder.';
    let message = null;
    let sub = null;
    let receivedPayload = false;
    try {
      if (e.data) {
        const d = e.data.json();
        if (d && typeof d === 'object') { message = d; receivedPayload = true; }
      }
    } catch (err) { /* fall back to fetching the message */ }
    try {
      if (!message) {
        const load = (async () => {
          sub = await self.registration.pushManager.getSubscription();
          if (!sub) return null;
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 6000);
          try {
            const r = await fetch(new URL('api/push/pending', self.registration.scope).href, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ endpoint: sub.endpoint }), signal: ctrl.signal, cache: 'no-store'
            });
            return r.ok ? await r.json() : null;
          } finally { clearTimeout(timer); }
        })();
        let timer;
        try {
          message = await Promise.race([load, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 7000); })]);
        } finally { clearTimeout(timer); }
      }
      if (message && message.test) {
        title = 'Household Manager';
        body = 'Test notification: notifications are working on this phone.';
      } else if (message && message.chore) {
        title = (message.from ? message.from + ': ' : 'Urgent: ') + message.chore;
        body = message.from ? message.from + ' sent you an urgent reminder: ' + message.chore : 'Urgent chore: ' + message.chore;
      }
    } catch (err) { /* show the generic notification */ }
    const options = {
      body: body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
      tag: message && message.id ? 'household-manager-' + message.id : 'household-manager-' + Date.now(),
      data: { url: new URL('./index.html#chores', self.registration.scope).href }
    };
    try {
      await self.registration.showNotification(title, options);
    } catch (err) {
      await self.registration.showNotification('Household Manager', { body: 'You have an urgent chore reminder.', data: options.data });
    }
    if (receivedPayload && message && message.id) {
      try {
        const current = await self.registration.pushManager.getSubscription();
        if (current) {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 2000);
          await fetch(new URL('api/push/pending', self.registration.scope).href, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: current.endpoint, id: message.id }),
            signal: ctrl.signal, cache: 'no-store'
          }).finally(() => clearTimeout(timer));
        }
      } catch (err) { /* the notification is already displayed */ }
    }
  })());
});

self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    try {
      const old = e.oldSubscription;
      if (!old) return;
      const statusUrl = (name) => new URL('api/push/' + name, self.registration.scope).href;
      const post = (name, body) => fetch(statusUrl(name), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
      const r = await post('status', { endpoint: old.endpoint });
      if (!r.ok) return;
      const st = await r.json();
      if (!st.subscribed || !st.person) return;
      let sub = e.newSubscription || await self.registration.pushManager.getSubscription();
      if (!sub) {
        const kr = await fetch(statusUrl('key'), { cache: 'no-store' });
        if (!kr.ok) return;
        const k = await kr.json();
        const raw = atob((k.publicKey + '='.repeat((4 - k.publicKey.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
        sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (c) => c.charCodeAt(0)) });
      }
      const json = sub.toJSON();
      const saved = await post('subscribe', { endpoint: sub.endpoint, person: st.person, keys: json.keys });
      if (saved.ok && old.endpoint !== sub.endpoint) await post('unsubscribe', { endpoint: old.endpoint });
    } catch (err) { /* the settings page can turn notifications on again */ }
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL('./index.html#chores', self.registration.scope).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if ('focus' in c && c.url.startsWith(self.registration.scope)) {
        try {
          c.postMessage({ type: 'open-chores' });
          return await c.focus();
        } catch (err) { /* try another window or open a new one */ }
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(url);
  })());
});
