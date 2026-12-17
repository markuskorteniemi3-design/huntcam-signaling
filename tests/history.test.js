'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createNotificationHistory, createNotificationHandler} = require('../huntcam_history');
const {createPushBridge} = require('../huntcam_push');
const {createDeviceMonitor} = require('../huntcam_settings');
class Stamp {constructor(ms) {this.ms = ms;} toMillis() {return this.ms;}}
const Timestamp = {fromMillis: ms => new Stamp(ms)};
const value = x => x instanceof Stamp ? x.ms : x;
function fixture() {
  let time = 1700000000000;
  const records = new Map();
  function snapshot(path) {
    return {id: path.split('/').pop(), ref: doc(path), exists: records.has(path),
      data: () => records.get(path), createTime: Timestamp.fromMillis(1600000000000)};
  }
  function doc(path) {
    return {path, id: path.split('/').pop(), get: async () => snapshot(path),
      set: async (data, options) => records.set(path, options?.merge ? {...records.get(path), ...data} : data)};
  }
  class Query {
    constructor(path, filters = [], order = [], after = null, max = Infinity) {
      Object.assign(this, {path, filters, order, after, max});
    }
    where(...f) {return new Query(this.path, [...this.filters, f], this.order, this.after, this.max);}
    orderBy(...o) {return new Query(this.path, this.filters, [...this.order, o], this.after, this.max);}
    startAfter(...after) {return new Query(this.path, this.filters, this.order, after, this.max);}
    limit(max) {return new Query(this.path, this.filters, this.order, this.after, max);}
    doc(id) {return doc(this.path + '/' + id);}
    async get() {
      const prefix = this.path + '/';
      let docs = [...records.keys()].filter(p => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map(snapshot).filter(d => this.filters.every(([k, op, v]) => op === '=='
          ? value(d.data()[k]) === value(v) : op === '>' ? value(d.data()[k]) > value(v) : false));
      const order = this.order.length ? this.order : [['__name__', 'asc']];
      const fields = d => order.map(([field]) => field === '__name__' ? d.id : value(d.data()[field]));
      function compare(a, b) {
        for (let i = 0; i < order.length; i++) {
          const c = a[i] < b[i] ? -1 : a[i] > b[i] ? 1 : 0;
          if (c) return order[i][1] === 'desc' ? -c : c;
        }
        return 0;
      }
      docs.sort((a, b) => compare(fields(a), fields(b)));
      if (this.after) {
        const values = this.after.length === 1 && this.after[0]?.data
          ? fields(this.after[0]) : this.after.map(value);
        docs = docs.filter(d => compare(fields(d), values) > 0);
      }
      return {docs: docs.slice(0, this.max)};
    }
  }
  function writes() {
    const pending = [];
    const tx = {
      get: async ref => {assert.equal(pending.length, 0, 'Reads must precede writes'); return snapshot(ref.path);},
      set: (ref, data, opts) => pending.push(['set', ref.path, data, opts]),
      update: (ref, data) => pending.push(['update', ref.path, data]),
      create: (ref, data) => pending.push(['create', ref.path, data]),
      async commit() {
        for (const [kind, path] of pending) if (kind === 'create') assert(!records.has(path));
        for (const [kind, path, data, opts] of pending) {
          if (kind === 'set' && opts?.merge || kind === 'update') records.set(path, {...records.get(path), ...data});
          else records.set(path, data);
        }
      },
    };
    return tx;
  }
  const db = {collection: path => new Query(path), batch: writes,
    getAll: async (...refs) => refs.map(ref => snapshot(ref.path)),
    async runTransaction(fn) {const tx = writes(); const result = await fn(tx); await tx.commit(); return result;}};
  const history = createNotificationHistory({db, Timestamp, FieldPath: {documentId: () => '__name__'}, now: () => time});
  const payload = (at = time) => ({notification_title: 'HuntCam – Hirvi', notification_text: 'Sisu: Hirvi havaittu.',
    initial_page_name: 'HavainnonYksityiskohdat', parameter_data: JSON.stringify({observationRef: 'detections/obs'}),
    user_refs: 'users/owner', timestamp: Timestamp.fromMillis(at)});
  async function add(id, category = 'animal', at = time, uid = 'owner') {
    await db.runTransaction(tx => history.record(tx, uid, id, payload(at), {category}));
  }
  return {db, records, history, payload, add, now: () => time, advance: ms => time += ms};
}
test('ordered pagination resolves equal timestamps without gaps or other-owner data', async () => {
  const f = fixture();
  for (let i = 0; i < 13; i++) await f.add('item_' + String(i).padStart(3, '0'));
  await f.add('private', 'animal', f.now(), 'other');
  let cursor, found = [];
  do {
    const page = await f.history.list('owner', {cursor, limit: 3});
    found.push(...page.items.map(x => x.id)); cursor = page.cursor;
  } while (cursor);
  assert.equal(new Set(found).size, 13); assert.equal(found.length, 13);
  assert.equal(found[0], 'item_012'); assert.equal(found.at(-1), 'item_000');
  assert(!found.includes('private'));
});
test('filters scan bounded pages and continue across nonmatching records', async () => {
  const f = fixture();
  await f.add('old_battery', 'battery', f.now() - 1000);
  for (let i = 0; i < 205; i++) await f.add('new_' + i, 'animal');
  const first = await f.history.list('owner', {category: 'battery'});
  assert.equal(first.items.length, 0); assert(first.has_more);
  const second = await f.history.list('owner', {category: 'battery', cursor: first.cursor});
  assert.deepEqual(second.items.map(x => x.id), ['old_battery']); assert(!second.has_more);
});
test('read state is owner-scoped, idempotent and survives queue imports', async () => {
  const f = fixture(); await f.add('entry');
  assert.equal((await f.history.list('owner')).items[0].read, false);
  await assert.rejects(f.history.markRead('other', 'entry'), e => e.httpStatus === 404);
  await f.history.markRead('owner', 'entry');
  const original = f.records.get('users/owner/huntcam_notification_history/entry').read_at;
  f.advance(1000); await f.history.markRead('owner', 'entry');
  assert.equal(f.records.get('users/owner/huntcam_notification_history/entry').read_at, original);
  await f.db.runTransaction(tx => f.history.record(tx, 'owner', 'entry', f.payload()));
  assert.equal((await f.history.list('owner')).items[0].read, true);
});
test('clearing hides old entries, preserves evidence and shows later notifications', async () => {
  const f = fixture(); await f.add('old');
  f.records.set('detections/obs', {kept: true});
  f.records.set('users/owner', {email: 'kept', huntcam_preferences: {animal_alerts_enabled: true}});
  f.advance(1); await f.history.clear('owner');
  assert.equal((await f.history.list('owner')).items.length, 0);
  assert(f.records.has('users/owner/huntcam_notification_history/old'));
  assert.deepEqual(f.records.get('detections/obs'), {kept: true});
  assert.equal(f.records.get('users/owner').email, 'kept');
  assert.equal(f.records.get('users/owner').huntcam_preferences.animal_alerts_enabled, true);
  f.advance(1); await f.add('new');
  assert.deepEqual((await f.history.list('owner')).items.map(x => x.id), ['new']);
});
test('legacy import handles multiple pages and imports only recipient-specific actual events', async () => {
  const f = fixture();
  for (let i = 0; i < 202; i++) f.records.set('ff_push_notifications/huntcam_' + String(i).padStart(3, '0'), f.payload(f.now() - i));
  f.records.set('ff_push_notifications/private', {...f.payload(), user_refs: 'users/other'});
  f.records.set('ff_push_notifications/broadcast', {...f.payload(), user_refs: ''});
  await f.history.importExisting('owner');
  const entries = [...f.records.keys()].filter(k => k.startsWith('users/owner/huntcam_notification_history/'));
  assert.equal(entries.length, 202);
  const page = await f.history.list('owner');
  assert.equal(page.items.length, 50); assert(!('location' in page.items[0]));
  assert(!('battery_percent' in page.items[0]));
});
test('history remains after a sender queue document disappears', async () => {
  const f = fixture(); f.records.set('ff_push_notifications/huntcam_old', f.payload());
  await f.history.list('owner'); f.records.delete('ff_push_notifications/huntcam_old');
  const restarted = createNotificationHistory({db: f.db, Timestamp});
  assert.equal((await restarted.list('owner')).items[0].id, 'huntcam_old');
});
test('push creation records exactly one history entry and suppression creates none', async () => {
  const f = fixture();
  const bridge = createPushBridge({db: f.db, Timestamp, enabled: true, now: f.now, recordHistory: f.history.record});
  const data = {owner_uid: 'owner', device_id: 'camera', event_id: 'one', animal_type: 'Hirvi', image_url: 'photo'};
  f.records.set('detections/one', data);
  f.records.set('huntcam_push_outbox/one', {pending: true, owner_uid: 'owner', device_id: 'camera'});
  assert.equal(await bridge.deliver('one'), 'queued'); assert.equal(await bridge.deliver('one'), 'inactive');
  const page = await f.history.list('owner'); assert.equal(page.items.length, 1);
  assert.equal(page.items[0].observation_id, 'one');
  f.records.set('users/owner', {huntcam_preferences: {animal_alerts_enabled: false}});
  f.records.set('detections/two', {...data, event_id: 'two'});
  f.records.set('huntcam_push_outbox/two', {pending: true, owner_uid: 'owner', device_id: 'camera'});
  assert.equal(await bridge.deliver('two'), 'suppressed');
  assert.equal((await f.history.list('owner')).items.length, 1);
});
test('health history uses measured battery and real connection state, never invented GPS', async () => {
  const f = fixture(); const device = {owner_uid: 'owner', device_id: 'camera', dog_name: 'Sisu'};
  const monitor = createDeviceMonitor({db: f.db, Timestamp, enabled: true, now: f.now,
    devices: new Map([['camera', device]]), recordHistory: f.history.record});
  monitor.connected(device, true); monitor.battery(device, {battery_percent: 12});
  await monitor.flush(device);
  let page = await f.history.list('owner', {category: 'battery'});
  assert.equal(page.items[0].battery_percent, 12); assert(!('location' in page.items[0]));
  assert.equal(page.items[0].dog_name, 'Sisu');
  monitor.connected(device, false); f.advance(121000); await monitor.flush(device);
  page = await f.history.list('owner', {category: 'connection'});
  assert.equal(page.items.length, 1); assert.equal(page.items[0].device_id, 'camera');
});
test('invalid request parameters are rejected instead of broadening the history query', async () => {
  const f = fixture();
  for (const args of [{cursor: 'bad!'}, {cursor: Buffer.from('{"t":1,"n":"../other"}').toString('base64url')},
    {category: 'anything'}, {limit: 10000}, {limit: NaN}])
    await assert.rejects(f.history.list('owner', args), e => e.httpStatus === 400);
  await assert.rejects(f.history.markRead('owner', '../other'), e => e.httpStatus === 400);
});
test('actual HTTP history API requires Firebase user identity and supports clear/read/CORS', async t => {
  const f = fixture(); await f.add('entry'); await f.add('private', 'animal', f.now(), 'other');
  const handler = createNotificationHandler({history: f.history,
    verifyIdToken: async token => {if (token !== 'owner-token') throw Error('auth'); return {uid: 'owner'};},
    log: {error() {}}});
  const server = require('node:http').createServer(async (req, res) => {
    const handled = await handler(req, res, new URL(req.url, 'http://localhost'));
    if (!handled) {res.writeHead(404); res.end();}
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/notifications`;
  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(base, {headers: {Authorization: 'Bearer cm5-secret'}})).status, 401);
  const preflight = await fetch(base, {method: 'OPTIONS', headers: {Origin: 'https://app.flutterflow.io'}});
  assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  const headers = {Authorization: 'Bearer owner-token'};
  const response = await fetch(base + '?owner_uid=other', {headers});
  const page = await response.json(); assert.deepEqual(page.items.map(x => x.id), ['entry']);
  assert.equal((await fetch(base + '/private/read', {method: 'POST', headers})).status, 404);
  assert.equal((await fetch(base + '/entry/read', {method: 'POST', headers})).status, 200);
  assert.equal((await (await fetch(base, {headers})).json()).items[0].read, true);
  assert.equal((await fetch(base + '?cursor=bad!', {headers})).status, 400);
  assert.equal((await fetch(base, {method: 'PUT', headers})).status, 405);
  assert.equal((await fetch(base, {method: 'DELETE', headers})).status, 200);
  assert.equal((await (await fetch(base, {headers})).json()).items.length, 0);
  assert.equal((await f.history.list('other')).items.length, 1);
});
