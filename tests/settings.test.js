'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {allowsAnimal, batteryReading, createDeviceMonitor} = require('../huntcam_settings');
const {createPushBridge} = require('../huntcam_push');
const Timestamp = {fromMillis: ms => ({toMillis: () => ms})};
function merge(left, right) {
  const out = {...left};
  for (const [k,v] of Object.entries(right)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && !v.toMillis
      ? merge(left?.[k] || {}, v) : v;
  }
  return out;
}
function fixture() {
  let time = 10000000;
  const records = new Map();
  const doc = path => ({path});
  const db = {collection: name => ({doc: id => doc(name+'/'+id)}),
    async runTransaction(fn) {
      const writes = [];
      const result = await fn({
        get: async ref => {
          assert.equal(writes.length,0,'Firestore requires reads before writes');
          return {exists:records.has(ref.path), data:()=>records.get(ref.path)};
        },
        set: (ref,data,opts) => writes.push(['set',ref.path,data,opts]),
        create: (ref,data) => writes.push(['create',ref.path,data]),
        update: (ref,data) => writes.push(['update',ref.path,data]),
      });
      for (const [kind,path] of writes) if(kind==='create') assert(!records.has(path));
      for (const [kind,path,data,opts] of writes)
        records.set(path, kind==='set'&&opts?.merge ? merge(records.get(path),data)
          : kind==='update' ? {...records.get(path),...data} : data);
      return result;
    }};
  const device = {device_id:'cm5-sisu-001',owner_uid:'owner',dog_name:'Sisu'};
  const options = {db,Timestamp,devices:new Map([[device.device_id,device]]),enabled:true,now:()=>time};
  const monitor = createDeviceMonitor(options);
  const notices = () => [...records.entries()].filter(([k])=>k.startsWith('ff_push_notifications/'));
  return {records,db,device,monitor,options,notices, now:()=>time,advance:ms=>time+=ms};
}
test('animal notifications honor off, an empty selection and aliases', () => {
  assert(allowsAnimal({},'Karhu'));
  assert(!allowsAnimal({huntcam_preferences:{animal_alerts_enabled:false}},'Karhu'));
  assert(!allowsAnimal({huntcam_preferences:{target_animals:[]}},'Karhu'));
  assert(allowsAnimal({huntcam_preferences:{target_animals:['Karhu']}},'brown_bear'));
  assert(!allowsAnimal({huntcam_preferences:{target_animals:['Hirvi']}},'Karhu'));
});
test('queued animal jobs read the actual owner preferences before delivery', async () => {
  const f=fixture();
  f.records.set('users/owner',{huntcam_preferences:{animal_alerts_enabled:false}});
  const bridge=createPushBridge({db:f.db,Timestamp,enabled:true,now:f.now});
  f.records.set('detections/one',{owner_uid:'owner',device_id:f.device.device_id,event_id:'one',animal_type:'Karhu',image_url:'image'});
  f.records.set('huntcam_push_outbox/one',{owner_uid:'owner',device_id:f.device.device_id,pending:true});
  assert.equal(await bridge.deliver('one'),'suppressed');
  assert.equal(f.notices().length,0);
  assert.equal(f.records.get('huntcam_push_outbox/one').pending,false);
});
test('another owner preference cannot suppress this owner and rename stays within the device', async () => {
  const f=fixture();
  f.records.set('users/other',{huntcam_preferences:{animal_alerts_enabled:false}});
  f.records.set('users/owner',{huntcam_preferences:{device_names:{[f.device.device_id]:{dog_name:'Roki'}}}});
  const bridge=createPushBridge({db:f.db,Timestamp,enabled:true,now:f.now});
  f.records.set('detections/one',{owner_uid:'owner',device_id:f.device.device_id,event_id:'one',animal_type:'Karhu',dog_name:'Sisu',image_url:'image'});
  f.records.set('huntcam_push_outbox/one',{owner_uid:'owner',device_id:f.device.device_id,pending:true});
  assert.equal(await bridge.deliver('one'),'queued');
  assert(f.notices()[0][1].notification_text.startsWith('Roki:'));
  assert.equal(f.records.get('detections/one').dog_name,'Sisu','history must not be renamed');
});
test('never-seen devices have no invented battery percentage or offline alert', async () => {
  const f=fixture(); f.advance(10000000); await f.monitor.flush(f.device);
  const state=f.records.get('users/owner').huntcam_devices[f.device.device_id];
  assert.equal(state.online,false); assert.equal(state.battery_percent,undefined);
  assert.equal(f.notices().length,0);
});
test('disconnect is delayed, sent once to the owner, and resets after recovery', async () => {
  const f=fixture(); f.monitor.connected(f.device,true); await f.monitor.flush(f.device);
  f.monitor.connected(f.device,false); f.advance(119000); await f.monitor.flush(f.device);
  assert.equal(f.notices().length,0);
  f.advance(2000); await f.monitor.flush(f.device); await f.monitor.flush(f.device);
  assert.equal(f.notices().length,1); assert.equal(f.notices()[0][1].user_refs,'users/owner');
  assert.equal(f.notices()[0][1].initial_page_name,'ASETUKSETHallinta');
  f.monitor.connected(f.device,true); await f.monitor.flush(f.device);
  f.monitor.connected(f.device,false); f.advance(121000); await f.monitor.flush(f.device);
  assert.equal(f.notices().length,2);
});
test('disconnect alerts respect their own off setting and survive server restarts', async () => {
  const f=fixture(); f.records.set('users/owner',{huntcam_preferences:{disconnect_alerts_enabled:false}});
  f.monitor.connected(f.device,true); await f.monitor.flush(f.device);
  f.monitor.connected(f.device,false); f.advance(121000); await f.monitor.flush(f.device);
  assert.equal(f.notices().length,0);
  f.records.get('users/owner').huntcam_preferences.disconnect_alerts_enabled=true;
  await f.monitor.flush(f.device); assert.equal(f.notices().length,1);
  const restarted=createDeviceMonitor(f.options); f.advance(121000);
  await restarted.flush(f.device); assert.equal(f.notices().length,1);
});
test('battery requires a real fresh bounded measurement', () => {
  const now=1000000;
  for(const value of [undefined,-1,101,NaN,'15'])
    assert.throws(()=>batteryReading({battery_percent:value},now));
  assert.throws(()=>batteryReading({battery_percent:15,measured_at_ms:now-181000},now));
  assert.equal(batteryReading({battery_percent:15},now).battery_percent,15);
});
test('battery alarms are latched until charge recovers and stale readings cannot alarm', async () => {
  const f=fixture(); f.monitor.connected(f.device,true);
  f.monitor.battery(f.device,{battery_percent:19});
  await f.monitor.flush(f.device); await f.monitor.flush(f.device);
  assert.equal(f.notices().length,1);
  f.advance(1000); f.monitor.battery(f.device,{battery_percent:26}); await f.monitor.flush(f.device);
  f.advance(1000); f.monitor.battery(f.device,{battery_percent:18}); await f.monitor.flush(f.device);
  assert.equal(f.notices().length,2);
  f.records.get('users/owner').huntcam_devices[f.device.device_id].battery_alerted=false;
  f.advance(181000); await f.monitor.flush(f.device);
  assert.equal(f.notices().length,2);
});
test('status updates preserve other preferences and devices', async () => {
  const f=fixture();
  f.records.set('users/owner',{email:'kept',huntcam_preferences:{map_type:'ortokuva'},huntcam_devices:{other:{device_id:'other'}}});
  f.monitor.connected(f.device,true); await f.monitor.flush(f.device);
  const user=f.records.get('users/owner');
  assert.equal(user.email,'kept'); assert.equal(user.huntcam_preferences.map_type,'ortokuva');
  assert.equal(user.huntcam_devices.other.device_id,'other');
});

// Exercise the real HTTP/WebSocket server entry points with isolated SDKs.
async function serverFixture() {
  const f=fixture();
  const {EventEmitter}=require('node:events');
  const {Readable}=require('node:stream');
  const vm=require('node:vm');
  const fs=require('node:fs');
  let handler,wss;
  const server=new EventEmitter(); server.listen=()=>{};
  class WSS extends EventEmitter {constructor(){super();this.clients=new Set();wss=this;}}
  const core={deviceRegistry:()=>new Map([[f.device.device_id,f.device]]),
    authenticateDevice:(devices,id,token)=>id===f.device.device_id&&token==='cm5-secret'?f.device:null};
  const sandbox={Buffer,URL,console:{log(){},error(){}},
    process:{env:{FIREBASE_STORAGE_BUCKET:'test',HUNTCAM_PUSH_ENABLED:'true'}},
    setInterval:()=>1,clearInterval(){},setTimeout:()=>1,clearTimeout(){},
    require(id){
      if(id==='http')return {createServer:fn=>{handler=fn;return server;}};
      if(id==='ws')return {Server:WSS,OPEN:1};
      if(id==='firebase-admin/app')return {initializeApp(){},applicationDefault(){}};
      if(id==='firebase-admin/firestore')return {getFirestore:()=>f.db,Timestamp};
      if(id==='firebase-admin/storage')return {getStorage:()=>({bucket:()=>({})})};
      if(id==='firebase-admin/auth')return {getAuth:()=>({verifyIdToken:async token=>{
        if(token!=='owner-token')throw Error('auth');return {uid:'owner',exp:9999999999};
      }})};
      if(id==='./core')return core;
      if(id==='./huntcam_push')return {createPushBridge};
      if(id==='./huntcam_history')return require('../huntcam_history');
      if(id==='./huntcam_cameras')return require('../huntcam_cameras');
      if(id==='./huntcam_dogs')return require('../huntcam_dogs');
      if(id==='./huntcam_video_requests')return require('../huntcam_video_requests');
      if(id==='./huntcam_settings')return {createDeviceMonitor:opts=>createDeviceMonitor({...opts,now:f.now}),
        dogName:require('../huntcam_settings').dogName};
      return require(id);
    }};
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname,'../server.js'),'utf8'),sandbox);
  await new Promise(resolve=>setImmediate(resolve));
  async function request(headers,body,path='/api/device-status',method='POST') {
    const req=Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req,{url:path,method,headers,setTimeout(){}});
    let response;
    const res={headersSent:false,setHeader(){},writeHead(status){this.status=status;this.headersSent=true;},
      end(data){response={status:this.status,data:JSON.parse(data)};}};
    await handler(req,res);return response;
  }
  async function viewer() {
    const ws=new EventEmitter(); Object.assign(ws,{readyState:1,bufferedAmount:0,send(){},close(){this.closed=true;}});
    wss.clients.add(ws);wss.emit('connection',ws);
    const message=async data=>ws.listeners('message')[0](Buffer.from(JSON.stringify(data)),false);
    await message({type:'auth',role:'viewer',device_id:f.device.device_id,id_token:'owner-token'});
    return {ws,message};
  }
  return {...f,request,viewer};
}
test('real status endpoint rejects user tokens and unauthenticated callers', async () => {
  const f=await serverFixture();
  assert.equal((await f.request({}, {battery_percent:20})).status,401);
  assert.equal((await f.request({'x-huntcam-device':f.device.device_id,authorization:'Bearer owner-token'},
    {battery_percent:20})).status,401);
  assert.equal(f.records.get('users/owner').huntcam_devices[f.device.device_id].battery_percent,undefined);
});
test('real status endpoint stores authenticated sensor data and rejects invalid percentages', async () => {
  const f=await serverFixture();
  const headers={'x-huntcam-device':f.device.device_id,authorization:'Bearer cm5-secret'};
  assert.equal((await f.request(headers,{battery_percent:125})).status,400);
  assert.equal((await f.request(headers,{battery_percent:55})).status,200);
  assert.equal(f.records.get('users/owner').huntcam_devices[f.device.device_id].battery_percent,55);
});
test('a live viewer cannot forge camera battery telemetry', async () => {
  const f=await serverFixture();const v=await f.viewer();
  await v.message({type:'device_status',battery_percent:5});
  assert.equal(f.records.get('users/owner').huntcam_devices[f.device.device_id].battery_percent,undefined);
});
test('real server mounts the camera API with user authentication', async () => {
  const f=await serverFixture();
  assert.equal((await f.request({}, {}, '/api/cameras', 'GET')).status,401);
  assert.equal((await f.request({authorization:'Bearer cm5-secret'}, {}, '/api/cameras', 'GET')).status,401);
});
test('real device status endpoint accepts firmware metadata without inventing battery', async () => {
  const f=await serverFixture();
  const result=await f.request({'x-huntcam-device':f.device.device_id,authorization:'Bearer cm5-secret'},
    {firmware_version:'CM5-test',network_type:'4G',signal_dbm:-95});
  assert.equal(result.status,200);
  const state=f.records.get('users/owner').huntcam_devices[f.device.device_id];
  assert.equal(state.firmware_version,'CM5-test');assert.equal(state.signal_dbm,-95);
  assert.equal(state.battery_percent,undefined);
});
test('real server mounts the dog API and rejects a device token as user identity', async () => {
  const f=await serverFixture();
  assert.equal((await f.request({}, {}, '/api/dogs', 'GET')).status,401);
  assert.equal((await f.request({authorization:'Bearer cm5-secret'}, {}, '/api/dogs', 'GET')).status,401);
});

test('real server mounts owner video requests: browser preflight and device-token isolation', async () => {
  const f = await serverFixture();
  const path = '/api/detections/' + 'a'.repeat(64) + '/video-long';
  assert.equal((await f.request({origin:'https://test-mode.example'}, {}, path, 'OPTIONS')).status,204);
  assert.equal((await f.request({}, {}, path)).status,401);
  assert.equal((await f.request({authorization:'Bearer cm5-secret'}, {}, path)).status,401);
});
