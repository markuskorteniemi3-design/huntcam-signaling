'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createPushBridge} = require('../huntcam_push');
const Timestamp = {fromMillis: ms => ({toMillis: () => ms})};
function fixture(enabled = true) {
  const records = new Map();
  const ref = path => ({path});
  const db = {
    collection: name => ({doc: id => ref(name + '/' + id)}),
    async runTransaction(fn) {
      const writes = [];
      const result = await fn({
        get: async r => ({exists: records.has(r.path), data: () => records.get(r.path)}),
        create: (r, value) => writes.push(['create', r.path, value]),
        update: (r, value) => writes.push(['update', r.path, value]),
      });
      // Reject a transaction before applying any write, like Firestore's atomic commit.
      for (const [kind, path] of writes)
        if (kind === 'create' && records.has(path)) throw new Error('Already exists');
      for (const [kind, path, value] of writes)
        records.set(path, kind === 'create' ? value : {...records.get(path), ...value});
      return result;
    },
  };
  const bridge = createPushBridge({db, Timestamp, enabled, now: () => 100000000});
  const data = {owner_uid: 'owner-a', device_id: 'camera-a', event_id: 'event-a',
    animal_type: 'Susi', detected_at: Timestamp.fromMillis(99999999),
    image_url: 'https://example.test/photo', confidence: 0.9};
  async function seed(id = 'id-a', d = data) {
    await db.runTransaction(async tx => {
      tx.create(ref('detections/' + id), d);
      bridge.stage(tx, id, d);
    });
  }
  return {records, bridge, data, seed, db};
}
test('disabled feature creates no jobs', async () => {
  const f = fixture(false); await f.seed();
  assert.equal(f.records.size, 1);
});
test('one owner-specific notification per observation; repeat is inactive', async () => {
  const f = fixture(); await f.seed();
  assert.equal(await f.bridge.deliver('id-a'), 'queued');
  assert.equal(await f.bridge.deliver('id-a'), 'inactive');
  const n = f.records.get('ff_push_notifications/huntcam_id-a');
  assert.equal(n.user_refs, 'users/owner-a');
  assert.equal(JSON.parse(n.parameter_data).observationRef, 'detections/id-a');
});
test('existing queue document is not recreated even if job is retried', async () => {
  const f = fixture(); await f.seed(); await f.bridge.deliver('id-a');
  f.records.get('huntcam_push_outbox/id-a').pending = true;
  assert.equal(await f.bridge.deliver('id-a'), 'existing');
});
test('ownership mismatch writes no notification', async () => {
  const f = fixture(); await f.seed(); f.data.owner_uid = 'different-owner';
  await assert.rejects(f.bridge.deliver('id-a'), /ownership mismatch/);
  assert.equal(f.records.has('ff_push_notifications/huntcam_id-a'), false);
});
test('wait for photo then send fallback after deadline', async () => {
  const f = fixture(); f.data.image_url = ''; await f.seed();
  assert.equal(await f.bridge.deliver('id-a'), 'waiting_photo');
  f.records.get('huntcam_push_outbox/id-a').not_before = Timestamp.fromMillis(1);
  assert.equal(await f.bridge.deliver('id-a'), 'queued');
});
test('disabled bridge cannot deliver an existing pending job', async () => {
  const f = fixture(false);
  assert.equal(await f.bridge.deliver('id-a'), 'disabled');
  assert.equal(f.records.size, 0);
});
test('missing recipient aborts observation and job transaction together', async () => {
  const f = fixture(); f.data.owner_uid = '';
  await assert.rejects(f.seed(), /identity missing/);
  assert.equal(f.records.size, 0);
});
test('different species/events get separate notifications', async () => {
  const f = fixture(); await f.seed();
  await f.seed('id-b', {...f.data, event_id: 'event-b', animal_type: 'Hirvi'});
  await f.bridge.deliver('id-a'); await f.bridge.deliver('id-b');
  assert.equal([...f.records.keys()].filter(k => k.startsWith('ff_push_notifications/')).length, 2);
});

// Contract tests run the ACTUALLY deployed sender source with isolated SDK mocks.
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
function deployedSender() {
  const sends = [], queries = [], updates = [];
  let captured;
  const sdk = {
    initializeApp() {},
    firestore: () => ({
      doc(user) {
        queries.push(user);
        assert.equal(user, 'users/owner-a');
        return {collection(name) {
          assert.equal(name, 'fcm_tokens');
          return {get: async () => ({docs: [{data: () => ({fcm_token: 'owner-a-phone'})}]})};
        }};
      },
      collectionGroup() { throw new Error('Broadcast MUST NOT be used'); },
    }),
    messaging: () => ({sendEachForMulticast: async message => {
      sends.push(message); return {successCount: message.tokens.length};
    }}),
  };
  const sandbox = {exports: {}, console: {log() {}}, require(name) {
    if (name === 'firebase-admin') return sdk;
    if (name === 'firebase-functions') return {https: {onCall: fn => fn}};
    if (name === 'firebase-functions/v2/firestore') return {onDocumentCreated: (opts, fn) => {
      assert.equal(opts.document, 'ff_push_notifications/{id}'); captured = fn; return fn;
    }};
    throw new Error('Unexpected import');
  }};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'deployed_sender.test_fixture.js'), 'utf8'), sandbox);
  return {sends, queries, updates,
    run: data => captured({data: {data: () => data,
      ref: {path: 'ff_push_notifications/huntcam_id-a', update: async fields => {
        Object.assign(data, fields); updates.push(fields);
      }}}}),
  };
}
test('actual deployed sender accepts our payload, sound and exact observation route', async () => {
  const f = fixture(); const actual = deployedSender();
  const payload = f.bridge.payload('id-a', f.data);
  await actual.run(payload);
  assert.equal(actual.sends.length, 1);
  const message = actual.sends[0];
  assert.equal(message.tokens[0], 'owner-a-phone');
  assert.equal(message.data.initialPageName, 'HavainnonYksityiskohdat');
  assert.equal(JSON.parse(message.data.parameterData).observationRef, 'detections/id-a');
  assert.equal(message.android.notification.sound, 'default');
  assert.equal(payload.status, 'succeeded');
  assert.equal(payload.num_sent, 1);
});
test('deployed sender skips sequential redelivery of already completed notification', async () => {
  const f = fixture(); const actual = deployedSender();
  const payload = f.bridge.payload('id-a', f.data);
  await actual.run(payload); await actual.run(payload);
  assert.equal(actual.sends.length, 1);
});
