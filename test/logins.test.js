// Login limits per outlet and one device per staff member (server/logins.js), on an in-memory store.
const test = require('node:test');
const assert = require('node:assert');
const { createLogins, STALE_MS } = require('../server/logins');

function setup({ max = 0 } = {}) {
  let t = 1_000_000;
  const rows = new Map();
  const staff = {
    a: { _id: 'a', name: 'Admin', role: 'owner' },
    c1: { _id: 'c1', name: 'Cashier One', role: 'cashier' },
    c2: { _id: 'c2', name: 'Cashier Two', role: 'cashier' },
    k: { _id: 'k', name: 'Kitchen', role: 'kitchen' },
  };
  const outlets = { o1: { _id: 'o1', name: 'Main', maxLogins: max }, o2: { _id: 'o2', name: 'Second' } };
  const db = {
    list: async () => [...rows.values()].map(r => ({ ...r })),
    get: async id => rows.has(id) ? { ...rows.get(id) } : null,
    save: async d => { rows.set(d._id, { ...d }); },
    remove: async ids => ids.forEach(id => rows.delete(id)),
    staff: async id => staff[id] || null,
    outlet: async id => outlets[id] || null,
    checkPin: async (id, pin) => !!staff[id] && pin === '1234',
  };
  const L = createLogins(db, { now: () => t });
  return { L, outlets, rows, tick: ms => { t += ms; } };
}
const login = (L, id, device, outletId = 'o1') => L.login({ id, pin: '1234', outletId, device, label: device });

test('wrong PIN is refused', async () => {
  const { L } = setup();
  assert.deepEqual(await L.login({ id: 'c1', pin: '0000', outletId: 'o1', device: 'd1' }), { ok: false, reason: 'pin', error: 'Wrong PIN. Try again.' });
});

test('outlet limit: logins past the max are refused, and a logout frees a place', async () => {
  const { L } = setup({ max: 2 });
  const a = await login(L, 'c1', 'd1'), b = await login(L, 'c2', 'd2');
  assert.ok(a.ok && b.ok);
  const c = await login(L, 'k', 'd3');
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'limit');
  assert.match(c.error, /Main already has 2 of 2 logins/);
  // another outlet has no limit
  assert.equal((await login(L, 'k', 'd3', 'o2')).ok, true);
  await L.logout(a.token);
  assert.equal((await login(L, 'c1', 'd4')).ok, true);
});

test('no limit when maxLogins is blank or 0', async () => {
  const { L } = setup({ max: 0 });
  for (const [u, d] of [['c1', 'd1'], ['c2', 'd2'], ['k', 'd3']]) assert.equal((await login(L, u, d)).ok, true);
});

test('the admin is never limited and does not use a place', async () => {
  const { L } = setup({ max: 1 });
  assert.equal((await login(L, 'c1', 'd1')).ok, true);
  assert.equal((await login(L, 'a', 'd9')).ok, true);
  assert.equal((await login(L, 'a', 'd8')).ok, true, 'admin may be on two devices');
});

test('same staff member on a second device is refused; same device again is fine', async () => {
  const { L, rows } = setup();
  const first = await login(L, 'c1', 'd1');
  const dup = await login(L, 'c1', 'd2');
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'busy');
  assert.match(dup.error, /Cashier One is already logged in on another device at Main/);
  const again = await login(L, 'c1', 'd1');
  assert.equal(again.ok, true);
  assert.notEqual(again.token, first.token);
  assert.equal(rows.size, 1, 'the old login of that device is replaced');
});

test('a device away longer than the stale time stops counting, and is refused if its place was taken', async () => {
  const { L, tick } = setup({ max: 1 });
  const a = await login(L, 'c1', 'd1');
  tick(STALE_MS + 1000);
  const b = await login(L, 'c2', 'd2');
  assert.equal(b.ok, true);
  const back = await L.ping({ token: a.token, staffId: 'c1', outletId: 'o1', device: 'd1' });
  assert.equal(back.ok, false);
  assert.equal(back.reason, 'limit');
});

test('a device that comes back with room takes its place again with the same token', async () => {
  const { L, tick } = setup({ max: 1 });
  const a = await login(L, 'c1', 'd1');
  tick(STALE_MS + 1000);
  const back = await L.ping({ token: a.token, staffId: 'c1', outletId: 'o1', device: 'd1' });
  assert.deepEqual(back, { ok: true, token: a.token });
  assert.equal((await login(L, 'c2', 'd2')).reason, 'limit');
});

test('checking in keeps a login alive', async () => {
  const { L, tick } = setup({ max: 1 });
  const a = await login(L, 'c1', 'd1');
  for (let i = 0; i < 20; i++) { tick(60_000); assert.equal((await L.ping({ token: a.token, staffId: 'c1', outletId: 'o1', device: 'd1' })).ok, true); }
  assert.equal((await login(L, 'c2', 'd2')).reason, 'limit');
});

test('a device logged in before logins were tracked gets a token when it checks in', async () => {
  const { L } = setup({ max: 1 });
  const r = await L.ping({ staffId: 'c1', outletId: 'o1', device: 'd1' });
  assert.equal(r.ok, true);
  assert.ok(r.token);
  const r2 = await L.ping({ staffId: 'c2', outletId: 'o1', device: 'd2' });
  assert.equal(r2.ok, false);
});

test('moving to a full outlet is refused and the device stays where it was', async () => {
  const { L, outlets } = setup();
  outlets.o2.maxLogins = 1;
  await login(L, 'c2', 'd2', 'o2');
  const a = await login(L, 'c1', 'd1', 'o1');
  const mv = await L.ping({ token: a.token, staffId: 'c1', outletId: 'o2', device: 'd1' });
  assert.equal(mv.ok, true);
  assert.equal(mv.stay, 'o1');
  assert.match(mv.error, /Second already has 1 of 1/);
});

test('the admin lists logins and logs a device out; that device is told why', async () => {
  const { L } = setup();
  const adm = await login(L, 'a', 'd9');
  const c = await login(L, 'c1', 'd1');
  assert.equal(await L.list(c.token), null, 'cashiers cannot list');
  assert.equal(await L.kick(c.token, { outletId: 'o1' }), null, 'cashiers cannot log others out');
  const list = await L.list(adm.token);
  assert.deepEqual(list.map(x => [x.name, x.me]).sort(), [['Admin', true], ['Cashier One', false]]);
  const one = list.find(x => x.name === 'Cashier One');
  assert.equal(await L.kick(adm.token, { id: one.id }), 1);
  const p = await L.ping({ token: c.token, staffId: 'c1', outletId: 'o1', device: 'd1' });
  assert.deepEqual(p, { ok: false, reason: 'ended', error: 'Admin logged you out of this device.' });
  // now free to log in elsewhere
  assert.equal((await login(L, 'c1', 'd5')).ok, true);
});

test('the admin can log out a whole outlet, but not their own login', async () => {
  const { L } = setup();
  const adm = await login(L, 'a', 'd9');
  await login(L, 'c1', 'd1'); await login(L, 'c2', 'd2'); await login(L, 'k', 'd3', 'o2');
  assert.equal(await L.kick(adm.token, { outletId: 'o1' }), 2);
  assert.equal((await L.list(adm.token)).length, 2);
});

test('two logins at the same moment cannot both take the last place', async () => {
  const { L } = setup({ max: 1 });
  const r = await Promise.all([login(L, 'c1', 'd1'), login(L, 'c2', 'd2')]);
  assert.deepEqual(r.map(x => x.ok).sort(), [false, true]);
});
