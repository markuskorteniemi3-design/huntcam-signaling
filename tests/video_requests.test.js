'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createVideoRequestHandler} = require('../huntcam_video_requests');

test('real HTTP video request: Test Mode CORS, bearer ownership, expiry and idempotent request', async t => {
  const rows = new Map([
    ['own', {owner_uid:'owner', video_long_state:'ready', video_long_url:''}],
    ['other', {owner_uid:'other', video_long_state:'ready'}],
    ['expired', {owner_uid:'owner', expired:true, video_3m_state:'ready', video_3m_url:'private-expired'}],
    ['uploaded', {owner_uid:'owner', video_long_state:'uploaded', video_long_url:'own-video'}],
    ['unavailable', {owner_uid:'owner'}],
  ]);
  let reads = 0;
  const db = {collection: name => ({doc: id => ({
    get: async () => { reads++; return {exists:rows.has(id), data:()=>rows.get(id)}; },
    update: async patch => { Object.assign(rows.get(id), patch); },
  })})};
  const handler = createVideoRequestHandler({db,verifyIdToken:async token => {
    if (token !== 'valid-owner') throw Error('unauthorized'); return {uid:'owner'};
  },videoExpired:data => data.expired === true});
  const server = require('node:http').createServer((req,res) => {
    const [id,kind] = req.url.slice(1).split('/');
    handler(req,res,id,kind === '3m' ? 'video_3m' : 'video_long').catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const origin of ['https://app.flutterflow.io', 'https://different-test.example']) {
    const result = await fetch(base+'/own/long',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Headers':'authorization'}});
    assert.equal(result.status,204);
    assert.equal(result.headers.get('access-control-allow-origin'),'*');
    assert.equal(result.headers.get('access-control-allow-headers'),'Authorization');
    assert.equal(result.headers.get('access-control-allow-credentials'),null);
  }
  assert.equal(reads,0);
  const post = (id, token='valid-owner', kind='long') => fetch(`${base}/${id}/${kind}`,{method:'POST',headers:{Authorization:'Bearer '+token}});
  assert.equal((await post('own','device-secret')).status,401);
  assert.equal(reads,0);
  assert.equal((await post('other')).status,404);
  assert.equal(rows.get('other').video_long_requested,undefined);
  assert.equal((await post('missing')).status,404);
  assert.deepEqual(await (await post('own')).json(),{state:'ready',url:''});
  assert.equal(rows.get('own').video_long_requested,true);
  assert.equal((await post('own')).status,200);
  assert.deepEqual(await (await post('expired','valid-owner','3m')).json(),{state:'expired',url:''});
  assert.equal(rows.get('expired').video_3m_requested,undefined);
  assert.deepEqual(await (await post('uploaded')).json(),{state:'uploaded',url:'own-video'});
  assert.equal(rows.get('uploaded').video_long_requested,undefined);
  assert.deepEqual(await (await post('unavailable')).json(),{state:'unavailable',url:''});
  assert.equal((await fetch(base+'/own/long')).status,405);
});
