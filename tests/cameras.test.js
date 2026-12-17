'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {createCameraManager, createCameraHandler, createCameraProbe, qrDeviceId} = require('../huntcam_cameras');
const {telemetryReading} = require('../huntcam_settings');
function fixture() {
  const records = new Map();
  function merge(a,b) {const out={...a}; for(const [k,v] of Object.entries(b)) out[k]=v&&typeof v==='object'&&!Array.isArray(v)?merge(a?.[k],v):v;return out;}
  const db = {collection: collection => ({doc: id => ({
    get: async () => ({data: () => records.get(collection+'/'+id)}),
    set: async (data,options) => records.set(collection+'/'+id, options?.merge ? merge(records.get(collection+'/'+id),data) : data),
  })})};
  const devices = new Map([['sisu',{device_id:'sisu',owner_uid:'owner',dog_name:'Sisu',token:'never-expose-me'}],
    ['other',{device_id:'other',owner_uid:'another',dog_name:'Other',token:'also-private'}]]);
  const connections = d => d.device_id==='sisu' ? [{role:'viewer',readyState:1}] : [];
  const manager=createCameraManager({db,devices,connections,probe:async()=>({connected:false}),now:()=>1000000});
  return {records,db,devices,manager};
}
test('camera list uses the server registry, excludes secrets/other owners and phone presence',async()=>{
  const f=fixture();
  f.records.set('users/owner',{huntcam_devices:{forged:{device_id:'forged'},sisu:{online:true,battery_percent:85,battery_measured_at_ms:1}},huntcam_preferences:{active_device_id:'other'}});
  const result=await f.manager.list('owner');
  assert.equal(result.cameras.length,1);assert.equal(result.cameras[0].device_id,'sisu');
  assert.equal(result.cameras[0].online,false);assert.equal(result.cameras[0].battery_fresh,false);
  assert(!JSON.stringify(result).includes('never-expose'));assert(!JSON.stringify(result).includes('token'));
  assert.equal(result.active_device_id,'sisu');
  assert.equal((await f.manager.list('unregistered')).cameras.length,0);
});
test('camera edits preserve preferences and other device names, and never rename old observations',async()=>{
  const f=fixture();f.records.set('users/owner',{email:'kept',huntcam_preferences:{map_type:'topographic',device_names:{old:{camera_name:'kept'},sisu:{dog_name:'Sisu'}}}});
  f.records.set('detections/old',{dog_name:'Original'});
  const result=await f.manager.update('owner','sisu',{camera_name:'Sisun kamera',dog_name:'Sisu II',active:true});
  assert.equal(result.cameras[0].camera_name,'Sisun kamera');assert.equal(result.cameras[0].dog_name,'Sisu II');
  const data=f.records.get('users/owner');assert.equal(data.email,'kept');assert.equal(data.huntcam_preferences.map_type,'topographic');
  assert.equal(data.huntcam_preferences.device_names.old.camera_name,'kept');assert.equal(f.records.get('detections/old').dog_name,'Original');
  for(const patch of [{camera_name:''},{camera_name:'x'.repeat(61)},{owner_uid:'evil'},{online:true},{active:false},{}])
    await assert.rejects(f.manager.update('owner','sisu',patch),e=>e.httpStatus===400);
  for(const method of [()=>f.manager.update('owner','other',{camera_name:'no'}),()=>f.manager.test('owner','other')])
    await assert.rejects(method,e=>e.httpStatus===404);
});
test('QR resolves only pre-registered own cameras and never claims ownership or follows arbitrary URLs',async()=>{
  const f=fixture();
  for(const code of ['sisu','huntcam://camera/sisu','{"type":"huntcam","device_id":"sisu"}'])
    assert.equal((await f.manager.resolve('owner',code)).camera.device_id,'sisu');
  await assert.rejects(f.manager.resolve('owner','other'),e=>e.httpStatus===404);
  for(const code of ['https://evil.example/sisu','huntcam://camera/sisu?token=secret','{"type":"huntcam","device_id":"sisu","token":"secret"}','../sisu'])
    assert.throws(()=>qrDeviceId(code),e=>e.httpStatus===400);
  assert.equal(f.devices.get('other').owner_uid,'another');
});
test('camera probe requires a matching CM5 pong, ignores viewers and cleans up listeners',async()=>{
  const ws=new EventEmitter();Object.assign(ws,{role:'sensor',readyState:1,ping:nonce=>setImmediate(()=>ws.emit('pong',nonce))});
  const viewer={role:'viewer',readyState:1,ping(){throw Error('must not ping phone');}};
  const probe=createCameraProbe({connections:()=>[viewer,ws],timeoutMs:30});
  const result=await probe({device_id:'sisu'});assert.equal(result.connected,true);assert.equal(result.channels[0].role,'sensor');
  assert.equal(ws.listenerCount('pong'),0);assert.equal(ws.listenerCount('close'),0);
  await assert.rejects(probe({device_id:'sisu'}),e=>e.httpStatus===429);
  const silent=new EventEmitter();Object.assign(silent,{role:'video',readyState:1,ping:()=>silent.emit('pong',Buffer.from('wrong'))});
  assert.equal((await createCameraProbe({connections:()=>[silent],timeoutMs:5})({device_id:'sisu'})).connected,false);
  assert.equal(silent.listenerCount('pong'),0);
  assert.equal((await createCameraProbe({connections:()=>[viewer]})({device_id:'sisu'})).connected,false);
});
test('device metadata accepts missing battery and rejects stale or invalid measurements',()=>{
  assert.deepEqual(telemetryReading({firmware_version:'v1.2',signal_dbm:-90,network_type:'4G'},1000),
    {firmware_version:'v1.2',signal_dbm:-90,network_type:'4G',signal_measured_at_ms:1000,telemetry_at_ms:1000});
  assert.equal(telemetryReading({firmware_version:'v1.3'},1001).signal_measured_at_ms,undefined);
  for(const data of [{},{signal_dbm:-999},{network_type:'Excellent'},{firmware_version:'bad\nname'},
      {firmware_version:'v1',measured_at_ms:-200000},{battery_percent:101}]) assert.throws(()=>telemetryReading(data,1000));
  assert.equal(telemetryReading({battery_percent:0},1000).battery_percent,0);
});
test('real HTTP camera API enforces Firebase ownership, payload limits, CORS and allowed actions',async t=>{
  const f=fixture();
  const handler=createCameraHandler({manager:f.manager,verifyIdToken:async token=>{if(token!=='owner-token')throw Error();return {uid:'owner'};},log:{error(){}}});
  const server=require('node:http').createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost')));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/api/cameras`;
  assert.equal((await fetch(base)).status,401);
  assert.equal((await fetch(base,{headers:{Authorization:'Bearer device-secret'}})).status,401);
  const headers={Authorization:'Bearer owner-token','Content-Type':'application/json'};
  assert.equal((await (await fetch(base+'?owner_uid=another',{headers})).json()).cameras[0].device_id,'sisu');
  const preflight=await fetch(base,{method:'OPTIONS'});assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),'*');
  assert.equal((await fetch(base+'/other/probe',{method:'POST',headers})).status,404);
  assert.equal((await fetch(base+'/sisu',{method:'PATCH',headers,body:JSON.stringify({camera_name:'New'})})).status,200);
  assert.equal((await fetch(base+'/sisu',{method:'DELETE',headers})).status,405);
  assert.equal((await fetch(base+'/resolve',{method:'POST',headers,body:'{"code":"other"}'})).status,404);
  assert.equal((await fetch(base+'/resolve',{method:'POST',headers,body:'x'.repeat(5000)})).status,400);
});
