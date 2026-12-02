// Cheesy Pizza server: serves the site and a JSON API over MongoDB.
require('dotenv').config({ quiet: true });
const path = require('path');
const express = require('express');
const { Store, COLLECTIONS } = require('./db');
const { seedData } = require('./seed-data');
const push = require('./push');
const { invoicePage } = require('./invoice');
const otp = require('./otp');
const upiAlerts = require('./upi-alerts');
const backups = require('./backups');
const logins = require('./logins');
const { addSampleVisitors } = require('./sample-visitors');
const { publicCopy } = require('./watermark');
const fs = require('fs');
const Models = require('./models');
const { RiderLoc, Staff } = require('./models');

const ROOT = path.join(__dirname, '..');
const DEFAULT_URI = 'mongodb://localhost:27017/ChessyPizza';
const MAX_IMAGE = 3 * 1024 * 1024; // photos are shrunk in the browser first
const MAX_VIDEO = 15 * 1024 * 1024; // short clips for the famous visitors slides; one MongoDB document holds up to 16 MB

async function openStore(uri = process.env.MONGODB_URI || DEFAULT_URI) {
  const store = await new Store().connect(uri);
  store.uri = uri.replace(/\/\/[^@/]*@/, '//***@'); // hide credentials in logs
  if (!(await store.isSeeded())) await store.seed(seedData());
  else await store.addExtraMenus(seedData().state.extras);
  try {
    const moved = await store.migrateRunningNos();
    if (moved) console.log('Order numbers switched to running numbers:', JSON.stringify(moved));
  } catch (e) { console.error('Order number switch failed:', e.message); }
  try {
    const n = await addSampleVisitors(store);
    if (n) console.log('Sample famous visitors added to', n, 'outlet(s)');
  } catch (e) { console.error('Sample famous visitors failed:', e.message); }
  return store;
}

function createApp(store) {
  const app = express();
  app.set('trust proxy', true); // Render's proxy passes the caller's IP, used to limit email codes
  app.use(express.json({ limit: '5mb' }));

  /* ----- whole app state ----- */
  app.get('/api/state', async (req, res) => res.json(await store.readState()));
  app.get('/api/version', async (req, res) => res.json({ version: await store.version() }));

  // Save changes: { upsert: { orders: [...], customers: {phone: {...}} }, delete: { menu: ['p1'] } }
  app.post('/api/sync', async (req, res) => {
    const body = req.body || {};
    for (const part of ['upsert', 'delete']) {
      const bad = Object.keys(body[part] || {}).filter(k => !COLLECTIONS.includes(k));
      if (bad.length) return res.status(400).json({ error: 'Unknown collection: ' + bad.join(', ') });
    }
    // What this save changes, to alert phones: new online orders for the outlet's Admin apps,
    // order progress for the customer who placed it, and offers that just went live
    const up = body.upsert || {};
    const orders = [].concat(up.orders || []).filter(o => o && o.id);
    const offers = [].concat(up.offers || []).filter(o => o && o.id);
    let before = null;
    if (push.pushEnabled() && (orders.length || offers.length)) {
      before = { orders: new Map(), offers: new Map() };
      if (orders.length) (await store.readCollection('orders', { _id: { $in: orders.map(o => String(o.id)) } })).forEach(o => before.orders.set(o.id, { status: o.status, check: o.pay && o.pay.check }));
      if (offers.length) (await store.readCollection('offers', { _id: { $in: offers.map(o => String(o.id)) } })).forEach(o => before.offers.set(o.id, !!o.active));
    }
    let r;
    try {
      r = await store.applyChanges(body);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    res.json(r);
    if (before) {
      const withNo = o => ({ ...o, no: r.renumbered[o.id] || o.no });
      const fresh = orders.filter(o => !before.orders.has(o.id) && o.source === 'online' && o.status === 'placed').map(withNo);
      const moved = orders.filter(o => before.orders.has(o.id) && before.orders.get(o.id).status !== o.status).map(withNo);
      const checked = orders.filter(o => before.orders.has(o.id) && o.pay && ['ok', 'failed'].includes(o.pay.check) && before.orders.get(o.id).check !== o.pay.check).map(withNo);
      const live = offers.filter(o => o.active && !before.offers.get(o.id));
      const fail = e => console.error('Push alert failed:', e.message);
      push.notifyNewOrders(fresh).catch(fail);
      push.notifyOrderUpdates(moved).catch(fail);
      push.notifyNewOffers(live).catch(fail);
      push.notifyPayments(checked).catch(fail);
    }
  });

  upiAlerts.routes(app, store, Models);
  backups.routes(app, store, Models);
  logins.routes(app, store, Models); // login limits per outlet, one device per staff member

  /* ----- push alerts for the Admin app ----- */
  app.get('/api/push/status', (req, res) => res.json({ enabled: push.pushEnabled() }));
  // A phone signs up when staff log in, so the PIN is checked here
  app.post('/api/push/register', async (req, res) => {
    const { token, staffId, pin, outletId } = req.body || {};
    if (!token || !outletId || !(await store.checkStaffPin(staffId, pin))) return res.status(403).json({ error: 'Not allowed' });
    await push.saveToken(String(token), outletId, staffId);
    res.json({ ok: true });
  });
  app.post('/api/push/refresh', async (req, res) => {
    const { old, token, outletId } = req.body || {};
    if (!old || !token) return res.status(400).json({ error: 'Missing token' });
    res.json({ ok: await push.refreshToken(String(old), String(token), outletId) });
  });
  // Customer app phones: offers for everyone, updates for the orders this phone placed
  app.post('/api/push/customer', async (req, res) => {
    const { token, old, orders } = req.body || {};
    if (!token || typeof token !== 'string' || token.length > 4096) return res.status(400).json({ error: 'Missing token' });
    const added = await push.saveCustomerToken(token, old, [].concat(orders || []).filter(x => typeof x === 'string').slice(0, 10));
    res.json({ ok: true });
    // The app signs up for an order as it saves it, so give the save a few seconds to land
    if (added.length && push.pushEnabled()) setTimeout(() => store.readCollection('orders', { _id: { $in: added } })
      .then(list => push.notifyAppPaid(token, list)).catch(e => console.error('Push alert failed:', e.message)), 5000);
  });
  // Owner or manager sends their own notification to every customer phone; their PIN confirms it
  app.get('/api/push/stats', async (req, res) => res.json({ enabled: push.pushEnabled(), customers: await push.customerCount() }));
  app.post('/api/push/broadcast', async (req, res) => {
    const { staffId, pin, title, body, image } = req.body || {};
    if (!(await store.checkStaffPin(staffId, pin))) return res.status(403).json({ error: 'Wrong PIN' });
    const who = await Staff.findById(String(staffId), { role: 1 }).lean();
    if (!who || !['owner', 'oowner', 'manager'].includes(who.role)) return res.status(403).json({ error: 'Only the owner or a manager can send notifications' });
    const t = String(title || '').trim().slice(0, 65), b = String(body || '').trim().slice(0, 240);
    if (!t || !b) return res.status(400).json({ error: 'Write a title and a message' });
    if (!push.pushEnabled()) return res.status(503).json({ error: 'Notifications are not set up on the server' });
    const img = typeof image === 'string' && /^api\/images\/[\w.-]+$/.test(image) ? `${req.protocol}://${req.get('host')}/${image}`
      : typeof image === 'string' && /^https:\/\/\S+$/.test(image) ? image : undefined;
    res.json({ ok: true, sent: await push.notifyBroadcast(t, b, img) });
  });
  app.post('/api/push/unregister', async (req, res) => {
    if ((req.body || {}).token) await push.removeToken(req.body.token);
    res.json({ ok: true });
  });

  /* ----- email codes for customer sign-up ----- */
  app.get('/api/otp/status', (req, res) => res.json({ enabled: otp.otpEnabled() }));
  app.post('/api/otp/send', async (req, res) => {
    const r = await otp.sendCode((req.body || {}).email, req.ip);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    res.json({ ok: true });
  });
  app.post('/api/otp/verify', (req, res) => {
    const { email, code } = req.body || {};
    res.json({ ok: otp.checkCode(email, code) });
  });

  /* ----- live delivery tracking: riders send their position, customers read it ----- */
  app.post('/api/rider/loc', async (req, res) => {
    const { orders, lat, lng, acc, speed, name } = req.body || {};
    const ids = [].concat(orders || []).filter(x => typeof x === 'string').slice(0, 10);
    if (!ids.length || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: 'Send orders, lat and lng' });
    // Only orders that are out for delivery right now
    const out = await store.readCollection('orders', { _id: { $in: ids }, status: 'out' });
    const set = { lat, lng, acc: Number(acc) || 0, speed: Number.isFinite(speed) ? speed : null, name: String(name || '').slice(0, 40), ts: Date.now() };
    await Promise.all(out.map(o => RiderLoc.updateOne({ _id: String(o.id) }, { $set: set }, { upsert: true })));
    res.json({ ok: true, tracking: out.length });
  });
  app.get('/api/track/:id', async (req, res) => {
    const l = await RiderLoc.findById(String(req.params.id)).lean();
    res.json(l && Date.now() - l.ts < 2 * 3600e3 ? { lat: l.lat, lng: l.lng, acc: l.acc, speed: l.speed, name: l.name, ts: l.ts } : {});
  });

  /* ----- PIN checks (PIN hashes never leave the server) ----- */
  app.post('/api/auth/customer', async (req, res) => {
    const { phone, pin } = req.body || {};
    res.json({ ok: await store.checkCustomerPin(phone, pin) });
  });
  app.post('/api/auth/staff', async (req, res) => {
    const { id, pin } = req.body || {};
    res.json({ ok: await store.checkStaffPin(id, pin) });
  });

  /* ----- menu photos: { data: 'data:image/jpeg;base64,...' } -> { url } ----- */
  app.post('/api/images', async (req, res) => {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String((req.body || {}).data || ''));
    if (!m) return res.status(400).json({ error: 'Send a JPEG, PNG or WebP image' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_IMAGE) return res.status(413).json({ error: 'Image is too big' });
    res.json({ url: 'api/images/' + await store.saveImage(m[1], buf) });
  });
  /* ----- short video clips for the famous visitors slides: the raw file as the body -> { url } ----- */
  app.post('/api/videos', express.raw({ type: () => true, limit: MAX_VIDEO + 1024 }), async (req, res) => {
    const type = String(req.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (!/^video\/(?:mp4|webm|quicktime)$/.test(type)) return res.status(400).json({ error: 'Send an MP4, WebM or MOV video' });
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) return res.status(400).json({ error: 'The video is empty' });
    if (buf.length > MAX_VIDEO) return res.status(413).json({ error: 'Video is too big' });
    res.json({ url: 'api/images/' + await store.saveImage(type, buf) });
  });
  /* ----- public copies of photos for the customer site: logo printed across, at most 900px.
     The customer site asks for p/img/… and p/api/images/…; the till, admin and shop TV keep the originals. ----- */
  const PHOTO = /\.(?:jpe?g|png|webp)$/i, IMG_DIR = path.join(ROOT, 'img');
  const sendPublic = (res, v) => { if (!res.get('Cache-Control')) res.set('Cache-Control', 'public, max-age=86400'); res.set('Content-Disposition', 'inline').type(v.type).send(v.data); };
  async function sendPublicFile(rel, res, next) {
    const file = path.join(IMG_DIR, rel);
    if (!PHOTO.test(rel) || !file.startsWith(IMG_DIR + path.sep)) return res.status(404).end();
    let st; try { st = await fs.promises.stat(file); } catch { return res.status(404).end(); }
    try {
      sendPublic(res, await publicCopy('f:' + rel + ':' + st.mtimeMs, async () => ({ data: await fs.promises.readFile(file) })));
    } catch (e) { next(e); }
  }
  app.get('/p/img/*file', (req, res, next) => sendPublicFile([].concat(req.params.file).join('/'), res, next));
  app.get('/p/api/images/:id', async (req, res, next) => {
    try {
      let video = false;
      const v = await publicCopy('i:' + req.params.id, async () => {
        const img = await store.getImage(req.params.id);
        if (!img) return null;
        if (!/^image\//.test(img.type)) { video = true; return null; }
        return { type: img.type, data: Buffer.isBuffer(img.data) ? img.data : Buffer.from(img.data.buffer) };
      });
      if (video) return res.redirect(302, '/api/images/' + encodeURIComponent(req.params.id));
      if (!v) return res.status(404).end();
      sendPublic(res, v);
    } catch (e) { next(e); }
  });
  /* Who gets a clean original of a food photo. Everyone else (a customer's browser, a link opened in a new tab,
     a copied address, a download tool) gets the logo-marked copy from the same address.
     - the customer site fetches the clean picture for the screen with the X-Cheesy-Clean header
     - pages of the till, admin and shop TV (by the page that asks: /staff, /admin, /display, /famous-visitors)
     - the Admin app, and a browser showing the Outlet POS (it sets the cp_pos cookie)
     A photo opened as a page of its own is always the marked copy. */
  // Only the live public site does this (cheesypizza.online); a shop computer or test server serves plain photos.
  // PUBLIC_IMAGE_HOSTS (comma separated) changes the list.
  const WM_HOSTS = String(process.env.PUBLIC_IMAGE_HOSTS || 'cheesypizza.online,www.cheesypizza.online').toLowerCase().split(',').map(h => h.trim()).filter(Boolean);
  const wmHost = req => WM_HOSTS.includes(String(req.hostname || '').toLowerCase());
  const PROTECT = /^(?!intro-|logo|cheesy-)[^/]+\.jpe?g$|^hero-pizza\.webp$|^gang\/photo\.webp$|^cut\/[^/]+\.webp$/i; // cut/: the food cut out for the shop TV
  const STAFF_PAGE = /^\/(?:staff|admin|display|famous-visitors)(?:\/|$)/;
  function cleanOK(req) {
    if (req.get('Sec-Fetch-Dest') === 'document') return false;
    if (req.get('X-Cheesy-Clean') === '1' || /CheesyApp\/admin/.test(req.get('User-Agent') || '')) return true;
    if (/(?:^|;\s*)cp_pos=1(?:;|$)/.test(req.get('Cookie') || '')) return true;
    try { return STAFF_PAGE.test(new URL(req.get('Referer') || '').pathname); } catch { return false; }
  }
  // the same address answers differently, so browsers must not reuse one answer for the other
  const noReuse = res => res.set('Cache-Control', 'no-store').set('Vary', 'Referer, Cookie, X-Cheesy-Clean, Sec-Fetch-Dest');
  app.get('/img/*file', (req, res, next) => {
    const rel = [].concat(req.params.file).join('/');
    if (!wmHost(req) || !PROTECT.test(rel)) return next();
    noReuse(res);
    if (req.get('Sec-Fetch-Dest') === 'document') return res.redirect(302, '/p/img/' + rel);
    if (!cleanOK(req)) return sendPublicFile(rel, res, next);
    const file = path.join(IMG_DIR, rel);
    if (!file.startsWith(IMG_DIR + path.sep)) return res.status(404).end();
    res.sendFile(file, { cacheControl: false, etag: false, lastModified: false }, e => e && (e.status === 404 ? res.status(404).end() : next(e)));
  });

  app.get('/api/images/:id', async (req, res) => {
    const img = await store.getImage(req.params.id);
    if (img && wmHost(req) && /^image\//.test(img.type)) {
      noReuse(res);
      if (req.get('Sec-Fetch-Dest') === 'document') return res.redirect(302, '/p/api/images/' + encodeURIComponent(req.params.id));
      if (!cleanOK(req)) {
        const v = await publicCopy('i:' + req.params.id, async () => ({ type: img.type, data: Buffer.isBuffer(img.data) ? img.data : Buffer.from(img.data.buffer) }));
        return sendPublic(res, v);
      }
    }
    if (!img) return res.status(404).end();
    const data = Buffer.isBuffer(img.data) ? img.data : Buffer.from(img.data.buffer); // a BSON Binary from MongoDB
    if (!res.get('Cache-Control')) res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('Accept-Ranges', 'bytes').type(img.type);
    // videos are fetched in parts (Safari and most TVs will not play a video without this)
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.get('Range') || ''));
    if (m && (m[1] || m[2])) {
      let a = m[1] ? +m[1] : data.length - +m[2], b = m[1] && m[2] ? Math.min(+m[2], data.length - 1) : data.length - 1;
      if (a < 0) a = 0;
      if (a > b || a >= data.length) return res.status(416).set('Content-Range', `bytes */${data.length}`).end();
      return res.status(206).set('Content-Range', `bytes ${a}-${b}/${data.length}`).send(data.subarray(a, b + 1));
    }
    res.send(data);
  });

  /* ----- demo data ----- */
  app.post('/api/demo/claim', async (req, res) => res.json({ ok: await store.claimDemo() }));
  // (the old /api/reset, which wiped the live shop back to the demo data, is removed)

  /* ----- read-only lookups ----- */
  app.get('/api/config', async (req, res) => res.json(await store.readConfig()));
  for (const name of ['menu', 'outlets', 'offers', 'combos', 'sizes', 'addons']) {
    app.get('/api/' + name, async (req, res) => res.json(await store.readCollection(name)));
  }
  app.get('/api/orders', async (req, res) => {
    const filter = {};
    for (const [q, field] of [['outlet', 'outletId'], ['date', 'date'], ['status', 'status'], ['phone', 'customer.phone']]) {
      if (req.query[q]) filter[field] = String(req.query[q]);
    }
    res.json(await store.readCollection('orders', filter));
  });
  app.get('/api/customers/:phone', async (req, res) => {
    const c = (await store.readCollection('customers', { _id: String(req.params.phone) }))[req.params.phone];
    if (!c) return res.status(404).json({ error: 'Not found' });
    res.json(c);
  });

  /* ----- invoice page for the WhatsApp "View Invoice" link ----- */
  app.get('/b/:id', async (req, res) => {
    const o = (await store.readCollection('orders', { _id: String(req.params.id).slice(0, 40) }))[0];
    if (!o) return res.status(404).type('html').send('<p style="font:16px system-ui;text-align:center;margin-top:60px">Invoice not found</p>');
    const [outlets, sizes, addons] = await Promise.all([store.readCollection('outlets'), store.readCollection('sizes'), store.readCollection('addons')]);
    res.set('Cache-Control', 'no-store').type('html').send(invoicePage(o, outlets.find(x => x.id === o.outletId), { sizes, addons }));
  });

  /* ----- site ----- */
  app.use('/img', express.static(path.join(ROOT, 'img')));
  app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
  // The previous home page, kept for reference; nothing on the site links to it
  // Home 2 is the earlier home page design inside the current app (index.html picks it from the path); kept out of search
  app.get('/home2', (req, res) => { res.set('X-Robots-Tag', 'noindex'); res.sendFile(path.join(ROOT, 'index.html')); });
  // Full-screen slideshow for the TV in the shop; nothing on the site links to it
  app.get('/display', (req, res) => res.sendFile(path.join(ROOT, 'display.html')));
  // the 15 second promo film (?v=1 tall for phones); tools/promo-video.js records it into MP4s
  app.get('/promo', (req, res) => res.sendFile(path.join(ROOT, 'promo.html')));
  // the menu as a book whose pages turn by themselves, with today's items and prices
  app.get('/menu-book', (req, res) => res.sendFile(path.join(ROOT, 'menu-book.html')));
  // The same slideshow with only the famous visitors (celebrity) slides
  app.get('/famous-visitors', (req, res) => res.sendFile(path.join(ROOT, 'display.html')));
  // The whole menu on one screen, for a TV in the shop (1920x1080)
  app.get(['/menu-board', '/menu-tv'], (req, res) => { res.set('X-Robots-Tag', 'noindex'); res.sendFile(path.join(ROOT, 'menu-board.html')); });
  // Staff login for one outlet: /staff/<outlet> opens the till's login screen for that outlet only
  // Direct APK downloads from our own domain (phones that can't fetch from GitHub).
  // Streams the newest build from the android-latest release.
  const APKS = { '/admin.apk': 'cheesy-pizza-admin.apk', '/app.apk': 'cheesy-pizza.apk' };
  app.get(Object.keys(APKS), async (req, res) => {
    const name = APKS[req.path];
    try {
      const r = await fetch('https://github.com/bhattsamp/Cheesy_Pizza/releases/download/android-latest/' + name, { redirect: 'follow' });
      if (!r.ok || !r.body) return res.status(502).send('Could not get the app right now. Please try again.');
      res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
      if (r.headers.get('content-length')) res.set('Content-Length', r.headers.get('content-length'));
      require('stream').Readable.fromWeb(r.body).pipe(res);
    } catch (e) { console.error('APK download', e.message); res.status(502).send('Could not get the app right now. Please try again.'); }
  });
  app.get(['/admin', '/staff', '/staff/:outlet'], (req, res) => { res.set('X-Robots-Tag', 'noindex'); res.sendFile(path.join(ROOT, 'index.html')); });

  app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Server error' }); });
  return app;
}

// Render's free plan sleeps the server after 15 minutes with no outside visits, and a sleeping
// server sometimes fails to wake. Visiting our own public address every 10 minutes counts as
// outside traffic, so the server never goes to sleep. Only runs on Render (RENDER_EXTERNAL_URL).
function keepAwake() {
  const base = process.env.KEEP_AWAKE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base || process.env.KEEP_AWAKE === 'off') return;
  const url = base.replace(/\/$/, '') + '/api/version';
  const ping = () => fetch(url, { signal: AbortSignal.timeout(30000) })
    .then(r => { if (!r.ok) console.warn('Keep-awake visit got', r.status); })
    .catch(e => console.warn('Keep-awake visit failed:', e.message));
  setInterval(ping, 10 * 60 * 1000).unref();
  console.log('Keep-awake is on:', url, 'every 10 minutes');
}

if (require.main === module) {
  try {
    if (push.initPush()) console.log('Push alerts for the Admin app are on');
  } catch (e) { console.error('Push alerts are off: FIREBASE_SERVICE_ACCOUNT is not a valid key:', e.message); }
  openStore().then(store => {
    const port = +process.env.PORT || 3000;
    createApp(store).listen(port, () => console.log(`Cheesy Pizza running at http://localhost:${port}  (database: ${store.uri})`));
    keepAwake();
    backups.schedule(store, Models);
  }).catch(e => { console.error('Could not connect to MongoDB:', e.message); process.exit(1); });
}

module.exports = { createApp, openStore };
