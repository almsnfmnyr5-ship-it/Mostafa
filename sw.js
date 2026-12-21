/* Service Worker: مزامنة مبيعات الكروت المخزنة محلياً مع Firebase في الخلفية
   تعمل عند عودة الإنترنت حتى لو كان التطبيق مغلقاً (Background Sync) */
const DB_NAME = 'offline-sales-db';

function openIDB() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'cardId' });
      if (!d.objectStoreNames.contains('synced')) d.createObjectStore('synced', { keyPath: 'cardId' });
      if (!d.objectStoreNames.contains('config')) d.createObjectStore('config', { keyPath: 'key' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
function reqP(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

let _syncing = null;   /* قفل: يمنع تشغيل sync و periodicsync معاً */
function fetchT(url, opts, ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms || 20000);
  return fetch(url, Object.assign({}, opts, { signal: c.signal })).finally(() => clearTimeout(t));
}

function syncSales() {
  if (_syncing) return _syncing;
  _syncing = _doSync().finally(() => { _syncing = null; });
  return _syncing;
}

async function _doSync() {
  const db = await openIDB();
  const cfg = await reqP(db.transaction('config', 'readonly').objectStore('config').get('cfg'));
  const items = await reqP(db.transaction('queue', 'readonly').objectStore('queue').getAll());
  if (!cfg || !cfg.databaseURL || items.length === 0) return;
  let failed = false;
  for (const item of items) {
    const base = `network_cards/${item.netCode}/${item.catKey}/${item.cardId}`;
    const updates = {};
    updates[base + '/status'] = 'sold';
    updates[base + '/soldAt'] = item.soldAt || Date.now();
    updates[base + '/soldBy'] = item.distPhone;
    updates[base + '/soldTo'] = item.consumerPhone;
    if (item.cardPrice !== undefined) updates[base + '/soldPrice'] = item.cardPrice;
    if (item.role) updates[base + '/soldRole'] = item.role;
    try {
      /* الكتابة متكررة الأمان (idempotent): soldAt ثابت من وقت البيع الأصلي */
      const resp = await fetchT(cfg.databaseURL + '/.json', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates)
      }, 20000);
      if (resp.ok) {
        const tx = db.transaction(['queue', 'synced'], 'readwrite');
        tx.objectStore('queue').delete(item.cardId);
        tx.objectStore('synced').put({ cardId: item.cardId, distPhone: item.distPhone, at: Date.now() });
        await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
      } else { failed = true; }
    } catch (e) { failed = true; }
  }
  if (failed) throw new Error('retry');   /* يعيد المتصفح المحاولة تلقائياً */
}

const SHELL = 'app-shell-v5';
self.addEventListener('install', e => {
  /* تخزين ملفات التطبيق الأساسية كل ملف على حدة: فشل ملف واحد لا يمنع تخزين الباقي */
  const files = ['./', 'index.html', 'manifest.json', 'icon-192.png', 'icon-512.png', 'icon-maskable-192.png', 'icon-maskable-512.png'];
  e.waitUntil(
    caches.open(SHELL)
      .then(c => Promise.all(files.map(f => c.add(f).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k !== SHELL).map(k => caches.delete(k)))).then(() => self.clients.claim())
));
/* الكاش أولاً ثم التحديث في الخلفية (Stale-While-Revalidate):
   التطبيق يفتح فوراً من الجهاز دون انتظار الشبكة (لا يحتاج VPN ولا يتعلق عند ضعف/حجب الاتصال)،
   وفي نفس الوقت يتحدث الكاش بالنسخة الأحدث عند توفر الإنترنت. */
const CDN_HOSTS = ['www.gstatic.com', 'cdn.jsdelivr.net', 'cdnjs.cloudflare.com'];
function raceTimeout(p, ms) {
  return new Promise(resolve => { const t = setTimeout(() => resolve(null), ms); p.then(v => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(null); }); });
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const cacheable = url.origin === self.location.origin || CDN_HOSTS.indexOf(url.hostname) !== -1;
  if (!cacheable) return;
  const isNav = req.mode === 'navigate';
  const update = () => fetch(req).then(resp => {
    if (resp && (resp.ok || resp.type === 'opaque')) { const copy = resp.clone(); caches.open(SHELL).then(c => c.put(req, copy)).catch(() => {}); }
    return resp;
  });
  e.respondWith(
    caches.match(req).then(cached => {
      if (cached) { e.waitUntil(update().catch(() => {})); return cached; }
      /* لا توجد نسخة محفوظة: نجرب الشبكة، وعند الفشل أو التأخر نرجع لصفحة التطبيق المحفوظة */
      const net = update();
      if (isNav) {
        return raceTimeout(net, 6000).then(r => r || caches.match('index.html').then(i => i || net));
      }
      return net.catch(() => caches.match(req).then(r => r || Response.error()));
    })
  );
});
self.addEventListener('sync', e => { if (e.tag === 'sync-offline-sales') e.waitUntil(syncSales()); });
self.addEventListener('periodicsync', e => { if (e.tag === 'periodic-offline-sales') e.waitUntil(syncSales().catch(() => {})); });
self.addEventListener('message', e => { if (e.data === 'sync-now') e.waitUntil(syncSales().catch(() => {})); });


/* ======================================================================
   الإشعارات الخلفية (حوالة واردة) — تعمل والتطبيق مغلق
   1) Web Push: يرسله السيرفر (Cloud Function) فور وصول الحوالة.
   2) احتياطي: فحص دوري في الخلفية (Periodic Background Sync) عبر Firebase REST.
   ====================================================================== */
function trNotifOptions(t, key) {
  const amt = Number(t.amount || 0).toLocaleString();
  let body = 'استلمت ' + amt + ' ر.ي من ' + (t.senderName || 'مستخدم');
  if (t.note) body += '\nملاحظة: ' + t.note;
  return {
    title: '📩 حوالة واردة',
    options: {
      body: body,
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      tag: 'tr-' + key,
      renotify: true,
      dir: 'rtl',
      lang: 'ar',
      vibrate: [200, 100, 200, 100, 200],
      silent: false,
      timestamp: Date.now(),
      data: { url: './index.html' }
    }
  };
}
function hasVisibleClient() {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then(list => list.some(c => c.visibilityState === 'visible'))
    .catch(() => false);
}
async function getPushCfg() {
  const db = await openIDB();
  return reqP(db.transaction('config', 'readonly').objectStore('config').get('push'));
}
async function setPushCfg(obj) {
  const db = await openIDB();
  const tx = db.transaction('config', 'readwrite');
  tx.objectStore('config').put(Object.assign({ key: 'push' }, obj));
  await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
}

self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let d = {};
    try { d = e.data ? e.data.json() : {}; } catch (err) { try { d = { body: e.data.text() }; } catch (e2) {} }
    const visible = await hasVisibleClient();
    if (visible) return;   /* التطبيق مفتوح أمام المستخدم: يظهر له التنبيه داخلياً */
    const n = {
      title: d.title || '📩 حوالة واردة',
      options: {
        body: d.body || 'وصلتك حوالة جديدة',
        icon: 'icon-192.png',
        badge: 'icon-192.png',
        tag: d.tag || ('tr-' + (d.id || Date.now())),
        renotify: true,
        dir: 'rtl',
        lang: 'ar',
        vibrate: [200, 100, 200, 100, 200],
        silent: false,
        timestamp: d.ts || Date.now(),
        data: { url: d.url || './index.html' }
      }
    };
    await self.registration.showNotification(n.title, n.options);
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || './index.html';
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) { if ('focus' in c) return c.focus(); }
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  );
});

/* إعادة الاشتراك تلقائياً إذا جدّد المتصفح اشتراك الإشعارات */
self.addEventListener('pushsubscriptionchange', e => {
  e.waitUntil((async () => {
    try {
      const cfg = await getPushCfg();
      if (!cfg || !cfg.phone || !cfg.publicKey || !cfg.databaseURL) return;
      const pad = '='.repeat((4 - cfg.publicKey.length % 4) % 4);
      const raw = atob((cfg.publicKey + pad).replace(/-/g, '+').replace(/_/g, '/'));
      const key = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) key[i] = raw.charCodeAt(i);
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const id = btoa(sub.endpoint).replace(/[^A-Za-z0-9]/g, '').slice(-40);
      await fetch(cfg.databaseURL + '/pushSubscriptions/' + cfg.phone + '/' + id + '.json', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.assign(sub.toJSON(), { t: Date.now() }))
      });
    } catch (err) {}
  })());
});

/* فحص احتياطي: يجلب آخر حوالة واردة ويعرض إشعاراً إن كانت جديدة */
async function checkIncomingTransfers() {
  const cfg = await getPushCfg();
  if (!cfg || !cfg.phone || !cfg.databaseURL) return;
  const url = cfg.databaseURL + '/incomingTransfers/' + encodeURIComponent(cfg.phone) + '.json?orderBy=%22%24key%22&limitToLast=1';
  const resp = await fetchT(url, {}, 15000);
  if (!resp.ok) return;
  const val = await resp.json();
  if (!val || typeof val !== 'object') return;
  const keys = Object.keys(val);
  if (!keys.length) return;
  const latestKey = keys[keys.length - 1];
  if (cfg.lastKey === latestKey) return;
  const first = !cfg.lastKey;
  await setPushCfg(Object.assign({}, cfg, { lastKey: latestKey }));
  if (first) return;   /* أول تشغيل: نسجل آخر حوالة قديمة دون إشعار */
  if (await hasVisibleClient()) return;
  const n = trNotifOptions(val[latestKey] || {}, latestKey);
  await self.registration.showNotification(n.title, n.options);
}
self.addEventListener('periodicsync', e => { if (e.tag === 'periodic-transfer-check') e.waitUntil(checkIncomingTransfers().catch(() => {})); });
self.addEventListener('sync', e => { if (e.tag === 'check-transfers') e.waitUntil(checkIncomingTransfers()); });
self.addEventListener('message', e => { if (e.data === 'check-transfers-now') e.waitUntil(checkIncomingTransfers().catch(() => {})); });
