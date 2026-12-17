'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const {createDogManager,createDogHandler}=require('../huntcam_dogs');
const {createCameraManager}=require('../huntcam_cameras');
const {dogName,createDeviceMonitor}=require('../huntcam_settings');
const Timestamp={fromMillis:ms=>({toMillis:()=>ms})};
function fixture() {
  const records=new Map();let time=1000000;
  const merge=(a,b)=>{const out={...a};for(const[k,v]of Object.entries(b))out[k]=v&&typeof v==='object'&&!Array.isArray(v)&&!v.toMillis?merge(a?.[k],v):v;return out;};
  const snapshot=path=>({id:path.split('/').pop(),ref:doc(path),exists:records.has(path),data:()=>records.get(path)});
  const doc=path=>({path,id:path.split('/').pop(),get:async()=>snapshot(path),collection:name=>query(path+'/'+name),set:async(data,opts)=>records.set(path,opts?.merge?merge(records.get(path),data):data)});
  const query=(path,limit=Infinity)=>({path,limit:n=>query(path,n),doc:id=>doc(path+'/'+id),get:async()=>({docs:[...records.keys()].filter(p=>p.startsWith(path+'/')&&p.slice(path.length+1).indexOf('/')<0).sort().slice(0,limit).map(snapshot)})});
  const db={collection:name=>query(name),runTransaction:async fn=>{const writes=[];const result=await fn({get:async ref=>{assert.equal(writes.length,0,'all transaction reads precede writes');return ref.get();},set:(ref,data,opts)=>writes.push([ref,data,opts])});for(const[ref,data,opts]of writes)await ref.set(data,opts);return result;}};
  const devices=new Map([['sisu',{device_id:'sisu',owner_uid:'owner',dog_name:'Sisu'}],['spare',{device_id:'spare',owner_uid:'owner',dog_name:'Sisu'}],['foreign',{device_id:'foreign',owner_uid:'other',dog_name:'Other'}]]);
  let cameras;
  const dogs=createDogManager({db,Timestamp,devices,now:()=>time,cameraList:uid=>cameras.list(uid)});
  cameras=createCameraManager({db,devices,dogManager:dogs,now:()=>time});
  return{records,db,devices,dogs,cameras,advance:ms=>time+=ms,now:()=>time};
}
test('existing dog data and thresholds migrate once; registered cameras are grouped without demos',async()=>{
  const f=fixture();f.records.set('users/owner/dogs/existing',{name:'Sisu',device_id:'sisu',detectionThreshold:0.742,custom:'kept'});
  f.records.set('users/owner',{email:'kept',huntcam_preferences:{map_type:'ortokuva'}});
  const result=await f.dogs.list('owner');assert.equal(result.dogs.length,1);assert.equal(result.dogs[0].id,'existing');
  assert.deepEqual(result.dogs[0].device_ids,['sisu','spare']);
  assert.equal(f.records.get('users/owner/dogs/existing').detectionThreshold,0.742);
  assert.equal(f.records.get('users/owner').huntcam_preferences.map_type,'ortokuva');
  assert(!JSON.stringify(result).includes('foreign'));assert.equal(result.dogs[0].gps_fresh,false);
  assert.equal((await f.dogs.list('owner')).dogs.length,1);
});
test('empty own registry creates only its actual dog; other-user data is never read into it',async()=>{
  const f=fixture();f.records.set('users/other/dogs/private',{name:'Private'});
  const own=await f.dogs.list('owner');assert.equal(own.dogs.length,1);assert.equal(own.dogs[0].name,'Sisu');assert.equal(own.dogs[0].breed,'');
  assert.equal((await f.dogs.list('nobody')).dogs.length,0);
  assert.equal(f.records.get('users/other/dogs/private').name,'Private');
});
test('legacy profiles with an absent or null name never write undefined device labels',async()=>{
  const f=fixture();f.records.set('users/owner/dogs/legacy',{device_id:'sisu',name:null,detectionThreshold:0.8});
  const result=await f.dogs.list('owner');assert.equal(result.dogs.find(d=>d.id==='legacy').name,'Sisu');
  assert.equal(f.records.get('users/owner').huntcam_preferences.device_names.sisu.dog_name,'Sisu');
  assert.equal(f.records.get('users/owner/dogs/legacy').detectionThreshold,0.8);
  f.records.set('users/owner/dogs/unnamed',{breed:'kept'});
  await f.cameras.update('owner','spare',{dog_id:'unnamed'});
  assert.equal(f.records.get('users/owner/dogs/unnamed').name,'Koira');
  assert.equal(f.records.get('users/owner').huntcam_preferences.device_names.spare.dog_name,'Koira');
});
test('create retries are idempotent and reject reused request IDs with different contents',async()=>{
  const f=fixture();const body={name:'Uusi',breed:'Karjalankarhukoira',status:'rest',device_ids:[],request_id:'request_1234567890123456'};
  const first=await f.dogs.create('owner',body);const second=await f.dogs.create('owner',body);
  assert.equal(first.created_id,second.created_id);assert.equal(second.dogs.length,2);
  await assert.rejects(f.dogs.create('owner',{...body,name:'Different'}),e=>e.httpStatus===409);
  for(const patch of [{name:''},{name:'X',owner_uid:'other'},{device_ids:['foreign']},{status:'fake'},{device_ids:['sisu','sisu']}])
    await assert.rejects(f.dogs.update('owner',first.created_id,patch),e=>[400,404].includes(e.httpStatus));
});
test('camera transfer is atomic; name changes sync to future alerts while preserving history',async()=>{
  const f=fixture();const first=(await f.dogs.list('owner')).dogs[0];
  f.records.set('detections/history',{dog_name:'Sisu'});
  const other=await f.dogs.create('owner',{name:'Toinen',device_ids:['spare'],request_id:'request_2345678901234567'});
  let list=await f.dogs.list('owner');assert.deepEqual(list.dogs.find(d=>d.id===first.id).device_ids,['sisu']);
  await f.dogs.update('owner',other.created_id,{name:'Ronski',device_ids:['sisu','spare']});
  list=await f.dogs.list('owner');assert.equal(list.dogs.find(d=>d.id===first.id).device_ids.length,0);
  const prefs=f.records.get('users/owner').huntcam_preferences;
  assert.equal(prefs.device_dog_ids.sisu,other.created_id);assert.equal(prefs.device_names.sisu.dog_name,'Ronski');
  assert.equal(dogName(f.records.get('users/owner'),'sisu','Sisu'),'Ronski');
  assert.equal(f.records.get('detections/history').dog_name,'Sisu');
});
test('camera-page rename keeps linked dog and all its cameras consistent',async()=>{
  const f=fixture();const dog=(await f.dogs.list('owner')).dogs[0];
  await f.cameras.update('owner','sisu',{dog_name:'Uusi Sisu',camera_name:'Pääkamera',active:true});
  const result=await f.dogs.list('owner');assert.equal(result.dogs[0].id,dog.id);assert.equal(result.dogs[0].name,'Uusi Sisu');
  assert.equal(result.cameras.find(c=>c.device_id==='spare').dog_name,'Uusi Sisu');
  assert.equal(result.cameras.find(c=>c.device_id==='sisu').camera_name,'Pääkamera');
  await f.cameras.update('owner','spare',{dog_id:null});
  assert.deepEqual((await f.dogs.list('owner')).dogs[0].device_ids,['sisu']);
});
test('removal archives only the own dog, unlinks cameras, preserves detections and never resurrects it',async()=>{
  const f=fixture();const id=(await f.dogs.list('owner')).dogs[0].id;
  f.records.set('detections/history',{dog_name:'Sisu'});
  await f.dogs.remove('owner',id);assert.equal((await f.dogs.list('owner')).dogs.length,0);
  assert.equal(f.records.get('users/owner/dogs/'+id).archived,true);
  assert.equal(f.records.get('users/owner').huntcam_preferences.device_dog_ids.sisu,null);
  assert.equal(dogName(f.records.get('users/owner'),'sisu','Sisu'),'Kamera');
  assert.equal(f.records.get('detections/history').dog_name,'Sisu');
  await f.dogs.remove('owner',id);
  await assert.rejects(f.dogs.update('other',id,{name:'stolen'}),e=>e.httpStatus===404);
  await assert.rejects(f.dogs.remove('other',id),e=>e.httpStatus===404);
});
test('select uses only cameras linked to the dog and cannot retain another dogs camera',async()=>{
  const f=fixture();const newDog=await f.dogs.create('owner',{name:'No camera',device_ids:[],request_id:'request_3456789012345678'});
  await assert.rejects(f.dogs.select('owner',newDog.created_id),e=>e.httpStatus===409);
  await f.dogs.update('owner',newDog.created_id,{device_ids:['spare']});
  await f.dogs.select('owner',newDog.created_id);assert.equal(f.records.get('users/owner').huntcam_preferences.active_device_id,'spare');
});
test('dog GPS state needs actual bounded fix age and expires independently of online presence',async()=>{
  const f=fixture();const monitor=createDeviceMonitor({db:f.db,Timestamp,devices:f.devices,enabled:false,now:f.now});
  const device=f.devices.get('sisu');monitor.location(device,{latitude:60,longitude:25});await monitor.flush(device);
  assert.equal((await f.dogs.list('owner')).dogs[0].gps_fresh,false);
  monitor.location(device,{latitude:60,longitude:25,gps_fix_age_ms:1000});await monitor.flush(device);
  assert.equal((await f.dogs.list('owner')).dogs[0].gps_fresh,true);
  f.advance(46000);assert.equal((await f.dogs.list('owner')).dogs[0].gps_fresh,false);
  monitor.location(device,{latitude:0,longitude:0,gps_fix_age_ms:0});await monitor.flush(device);
  assert.equal((await f.dogs.list('owner')).dogs[0].gps_fresh,false);
});
test('stored id/ref fields cannot redirect privileged writes outside the own dog collection',async()=>{
  const f=fixture();f.records.set('users/owner/dogs/own',{name:'Sisu',device_id:'sisu',id:'evil',ref:{path:'users/other/dogs/target'}});
  f.records.set('users/other/dogs/target',{name:'untouched'});
  await f.dogs.list('owner');await f.dogs.update('owner','own',{name:'Own renamed'});
  assert.equal(f.records.get('users/other/dogs/target').name,'untouched');
  assert.equal(f.records.get('users/owner/dogs/own').name,'Own renamed');
});
test('real HTTP dog CRUD requires user authentication and isolates the same dog ID by owner',async t=>{
  const f=fixture(),handler=createDogHandler({manager:f.dogs,verifyIdToken:async token=>{if(token!=='owner-token')throw Error();return{uid:'owner'};},log:{error(){}}});
  const server=require('node:http').createServer((req,res)=>handler(req,res,new URL(req.url,'http://localhost')));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base=`http://127.0.0.1:${server.address().port}/api/dogs`,headers={Authorization:'Bearer owner-token','Content-Type':'application/json'};
  assert.equal((await fetch(base)).status,401);assert.equal((await fetch(base,{headers:{Authorization:'Bearer device-secret'}})).status,401);
  const cors=await fetch(base,{method:'OPTIONS'});assert.equal(cors.status,204);assert.equal(cors.headers.get('access-control-allow-origin'),'*');
  const body={name:'New',device_ids:[],request_id:'request_4567890123456789'};
  const created=await(await fetch(base,{method:'POST',headers,body:JSON.stringify(body)})).json();assert(created.created_id);
  assert.equal((await fetch(base+'/'+created.created_id,{method:'PATCH',headers,body:'{"breed":"Karjalankarhukoira"}'})).status,200);
  assert.equal((await fetch(base+'/missing',{method:'DELETE',headers})).status,404);
  assert.equal((await fetch(base,{method:'POST',headers,body:'x'.repeat(9000)})).status,400);
  assert.equal((await fetch(base+'/'+created.created_id,{method:'DELETE',headers})).status,200);
});
