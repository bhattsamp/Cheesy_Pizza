// Staff logins: who is logged in on which device, so the admin can cap logins per outlet and
// one staff member can't be logged in on two devices at once.
//
// - Each outlet can have maxLogins (set by the admin on the Outlets screen). When that many
//   devices are logged in at the outlet, the next login there is refused. Blank or 0 = no limit.
// - A staff member who is logged in on one device can't log in on another until they log out
//   there, the admin logs them out, or that device has been away for STALE_MS. Logging in again
//   on the same device is always fine (it replaces that device's own login).
// - The admin (role 'owner') is never limited, so the shop can't lock itself out, and can list
//   every login and log any device out.
// - Each logged-in device checks in every minute. A device that hasn't checked in for STALE_MS
//   (closed tab, phone off) no longer counts. When it comes back it takes its place again if
//   there is still room, otherwise it is sent back to the login screen with the reason.
//
// The rules live here; `db` is a small adapter (MongoDB in the server, a Map in the tests).
const crypto = require('crypto');

const STALE_MS = 15 * 60 * 1000;
const KEEP_ENDED_MS = 24 * 3600 * 1000; // a logged-out device is told why when it next checks in

const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
const limitOf = o => { const n = Math.floor(Number(o && o.maxLogins)); return n > 0 ? n : 0; };
const fmtAgo = ms => { const m = Math.round(ms / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };

function createLogins(db, { now = () => Date.now() } = {}) {
  // One change at a time, so two devices logging in together can't both take the last place
  let queue = Promise.resolve();
  const serial = fn => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  const live = s => s && !s.ended && now() - s.seen < STALE_MS;

  // Can this staff member hold a login at this outlet, not counting the login `self` and this device?
  async function room(staff, outletId, self, device) {
    if (staff.role === 'owner') return { ok: true };
    const all = (await db.list()).filter(s => live(s) && s._id !== self);
    const other = all.find(s => s.staffId === staff.id && s.device !== device);
    if (other) {
      const o = await db.outlet(other.outletId);
      return { ok: false, reason: 'busy', error: `${staff.name} is already logged in on another device${o ? ' at ' + o.name : ''} (${other.label || 'device'}, last seen ${fmtAgo(now() - other.seen)}). Log out there first, or ask the admin to log that device out.` };
    }
    const outlet = await db.outlet(outletId);
    const max = limitOf(outlet);
    if (max) {
      const here = [];
      for (const s of all) if (s.outletId === outletId && s.device !== device && s.role !== 'owner') here.push(s);
      if (here.length >= max) return { ok: false, reason: 'limit', error: `${outlet.name} already has ${here.length} of ${max} logins in use. Ask someone to log out, or ask the admin to raise the limit or log a device out.` };
    }
    return { ok: true };
  }

  const who = async id => { const s = await db.staff(String(id || '')); return s ? { id: s.id || s._id, name: s.name || 'Staff', role: s.role || 'cashier' } : null; };

  // PIN login on a device. Returns { ok, token } or { ok: false, reason, error }.
  function login({ id, pin, outletId, device, label, ip }) {
    return serial(async () => {
      if (!(await db.checkPin(id, pin))) return { ok: false, reason: 'pin', error: 'Wrong PIN. Try again.' };
      const staff = await who(id);
      if (!staff) return { ok: false, reason: 'pin', error: 'Wrong PIN. Try again.' };
      device = clip(device, 60) || crypto.randomUUID();
      outletId = clip(outletId, 60);
      const r = await room(staff, outletId, null, device);
      if (!r.ok) return r;
      // this device's own earlier login for this person is replaced
      const mine = (await db.list()).filter(s => s.device === device && s.staffId === staff.id).map(s => s._id);
      if (mine.length) await db.remove(mine);
      const t = now(), token = crypto.randomBytes(24).toString('hex');
      await db.save({ _id: token, staffId: staff.id, role: staff.role, outletId, device, label: clip(label, 60), ip: clip(ip, 60), ts: t, seen: t });
      return { ok: true, token };
    });
  }

  // A logged-in device checks in. Returns { ok: true } or { ok: false, reason, error } (send it to the login screen).
  // If it moved to another outlet, the move is checked against that outlet's limit: { ok: true, stay: outletId, error } refuses it.
  function ping({ token, staffId, outletId, device, label, ip }) {
    return serial(async () => {
      token = clip(token, 100); outletId = clip(outletId, 60); device = clip(device, 60);
      const staff = await who(staffId);
      if (!staff) return { ok: false, reason: 'gone', error: 'This staff login no longer exists.' };
      let s = token ? await db.get(token) : null;
      if (s && s.staffId !== staff.id) s = null;
      if (s && s.ended) return { ok: false, reason: 'ended', error: s.endedBy ? `${s.endedBy} logged you out of this device.` : 'You were logged out of this device.' };
      const t = now();
      if (live(s)) {
        if (s.outletId !== outletId) {
          const r = await room(staff, outletId, s._id, s.device);
          if (!r.ok) { await db.save({ ...s, seen: t }); return { ok: true, token: s._id, stay: s.outletId, error: r.error }; }
        }
        await db.save({ ...s, outletId, role: staff.role, seen: t, ip: clip(ip, 60) || s.ip });
        return { ok: true, token: s._id };
      }
      // Away too long, or logged in before logins were tracked: take a place again if there is room
      device = device || (s && s.device) || crypto.randomUUID();
      const r = await room(staff, outletId, s && s._id, device);
      if (!r.ok) { if (s) await db.remove([s._id]); return r; }
      const keep = s ? s._id : crypto.randomBytes(24).toString('hex');
      await db.save({ _id: keep, staffId: staff.id, role: staff.role, outletId, device, label: clip(label, 60) || (s && s.label) || '', ip: clip(ip, 60), ts: s ? s.ts : t, seen: t });
      return { ok: true, token: keep };
    });
  }

  function logout(token) {
    return serial(async () => { if (token) await db.remove([clip(token, 100)]); return { ok: true }; });
  }

  // The admin's own login, checked before showing or ending other logins
  async function admin(token) {
    const s = token ? await db.get(clip(token, 100)) : null;
    if (!live(s)) return null;
    const staff = await who(s.staffId);
    return staff && staff.role === 'owner' ? { ...staff, token: s._id } : null;
  }

  // Every login that counts now, with names, for the admin's Logged-in devices screen
  async function list(adminToken) {
    const me = await admin(adminToken);
    if (!me) return null;
    const all = await db.list();
    const old = all.filter(s => s.ended ? now() - s.ended > KEEP_ENDED_MS : now() - s.seen > KEEP_ENDED_MS).map(s => s._id);
    if (old.length) await db.remove(old);
    const out = [];
    for (const s of all) {
      if (!live(s)) continue;
      const st = await who(s.staffId);
      out.push({ id: s._id.slice(0, 12), staffId: s.staffId, name: st ? st.name : 'Removed staff', role: st ? st.role : s.role, outletId: s.outletId, label: s.label || '', ip: s.ip || '', since: s.ts, seen: s.seen, me: s._id === me.token });
    }
    return out.sort((a, b) => b.seen - a.seen);
  }

  // The admin logs devices out: one login (id from list), or every login at an outlet ({ outletId })
  function kick(adminToken, { id, outletId }) {
    return serial(async () => {
      const me = await admin(adminToken);
      if (!me) return null;
      const all = (await db.list()).filter(s => live(s) && s._id !== me.token);
      const hit = id ? all.filter(s => s._id.slice(0, 12) === String(id)) : outletId ? all.filter(s => s.outletId === String(outletId)) : [];
      for (const s of hit) await db.save({ ...s, ended: now(), endedBy: me.name });
      return hit.length;
    });
  }

  return { login, ping, logout, list, kick, STALE_MS };
}

// The adapter over MongoDB
function mongoLogins(store, M) {
  return createLogins({
    list: () => M.Login.find({}).lean(),
    get: id => M.Login.findById(id).lean(),
    save: d => M.Login.replaceOne({ _id: d._id }, d, { upsert: true }),
    remove: ids => M.Login.deleteMany({ _id: { $in: ids } }),
    staff: id => M.Staff.findById(id, { pinHash: 0 }).lean(),
    outlet: id => id ? M.Outlet.findById(id).lean() : null,
    checkPin: (id, pin) => store.checkStaffPin(id, pin),
  });
}

function routes(app, store, M) {
  const L = mongoLogins(store, M);
  const ipOf = req => req.ip || '';
  app.post('/api/auth/login', async (req, res) => {
    const b = req.body || {};
    res.json(await L.login({ id: b.id, pin: b.pin, outletId: b.outletId, device: b.device, label: b.label, ip: ipOf(req) }));
  });
  app.post('/api/auth/ping', async (req, res) => {
    const b = req.body || {};
    res.json(await L.ping({ token: b.token, staffId: b.staffId, outletId: b.outletId, device: b.device, label: b.label, ip: ipOf(req) }));
  });
  app.post('/api/auth/logout', async (req, res) => res.json(await L.logout((req.body || {}).token)));
  app.post('/api/auth/sessions', async (req, res) => {
    const list = await L.list((req.body || {}).token);
    if (!list) return res.status(403).json({ error: 'Only the admin can see logged-in devices' });
    res.json({ logins: list, staleMin: L.STALE_MS / 60000 });
  });
  app.post('/api/auth/kick', async (req, res) => {
    const b = req.body || {};
    const n = await L.kick(b.token, { id: b.id, outletId: b.outletId });
    if (n === null) return res.status(403).json({ error: 'Only the admin can log devices out' });
    res.json({ ok: true, ended: n });
  });
  return L;
}

module.exports = { createLogins, routes, STALE_MS };
