'use strict';
const crypto = require('node:crypto');
const map = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const fail = (status,code) => {throw Object.assign(new Error(code),{httpStatus:status,errorCode:code});};
const idOk = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(id);
const profileName = (value,fallback='Koira') => typeof value==='string'&&value.trim() ? value
  : typeof fallback==='string'&&fallback.trim() ? fallback.trim().slice(0,60) : 'Koira';
const text = (v,max=60,empty=false) => {
  if(typeof v!=='string'||(!empty&&!v.trim())||v.trim().length>max||/[\x00-\x1f\x7f]/.test(v))fail(400,'invalid_dog');
  return v.trim();
};
function createDogManager({db,Timestamp,devices,cameraList,now=Date.now}) {
  const userRef = uid => db.collection('users').doc(uid);
  const collection = uid => userRef(uid).collection('dogs');
  const ownDevices = uid => [...devices.values()].filter(d=>d.owner_uid===uid);
  const deviceIds = data => Array.isArray(data.device_ids) ? data.device_ids : data.device_id ? [data.device_id] : [];
  async function read(tx,uid) {
    const user = (await tx.get(userRef(uid))).data()||{};
    const snapshot = await tx.get(collection(uid).limit(201));
    if(snapshot.docs.length>200)fail(409,'dog_limit');
    return {user,rows:snapshot.docs.map(doc=>({...doc.data(),id:doc.id,ref:doc.ref}))};
  }
  async function ensure(uid) {
    const first = (await userRef(uid).get()).data()||{};
    if(first.huntcam_dogs_initialized===true)return;
    await db.runTransaction(async tx=>{
      const {user,rows}=await read(tx,uid);
      if(user.huntcam_dogs_initialized===true)return;
      const prefs=map(user.huntcam_preferences), linked={}, names={}, changed=new Map();
      const active=rows.filter(d=>d.archived!==true).sort((a,b)=>a.id.localeCompare(b.id));
      const hadProfiles=active.length>0;
      for(const device of ownDevices(uid)) {
        const preferred=map(prefs.device_dog_ids)[device.device_id];
        let dog=active.find(d=>d.id===preferred)||active.find(d=>deviceIds(d).includes(device.device_id));
        const label=map(map(prefs.device_names)[device.device_id]).dog_name||device.dog_name;
        if(!dog&&typeof label==='string'&&label.trim()) {
          const matches=active.filter(d=>typeof d.name==='string'&&d.name.toLocaleLowerCase()===label.trim().toLocaleLowerCase());
          if(matches.length===1)dog=matches[0];
        }
        if(!dog&&!hadProfiles&&typeof label==='string'&&label.trim()) {
          if(active.length>=200)fail(409,'dog_limit');
          const id='imported_'+crypto.createHash('sha256').update(device.device_id).digest('hex').slice(0,24);
          const old=rows.find(d=>d.id===id);
          if(old?.archived===true){linked[device.device_id]=null;continue;}
          dog={id,ref:collection(uid).doc(id),name:label.trim().slice(0,60),breed:'',status:'ready',created_time:Timestamp.fromMillis(now())};
          active.push(dog);
        }
        linked[device.device_id]=dog?.id||null;
        if(dog){dog.name=profileName(dog.name,label);names[device.device_id]={dog_name:dog.name};}
      }
      for(const dog of active) {
        const ids=Object.keys(linked).filter(id=>linked[id]===dog.id).sort();
        changed.set(dog.id,{...dog,name:profileName(dog.name),device_ids:ids,device_id:ids[0]||''});
      }
      for(const dog of changed.values()) {
        const {id,ref,...data}=dog;tx.set(ref,data,{merge:true});
      }
      tx.set(userRef(uid),{huntcam_dogs_initialized:true,huntcam_preferences:{device_dog_ids:linked,device_names:names}},{merge:true});
    });
  }
  function validate(uid,patch,creating=false) {
    if(!patch||typeof patch!=='object'||Array.isArray(patch)||!Object.keys(patch).length||
        Object.keys(patch).some(k=>!['name','breed','status','device_ids','request_id'].includes(k)))fail(400,'invalid_dog');
    if(!creating&&Object.hasOwn(patch,'request_id'))fail(400,'invalid_dog');
    const out={};
    if(creating||Object.hasOwn(patch,'name'))out.name=text(patch.name);
    if(Object.hasOwn(patch,'breed'))out.breed=text(patch.breed,100,true);
    if(Object.hasOwn(patch,'status')) {
      if(!['ready','hunting','rest'].includes(patch.status))fail(400,'invalid_dog');out.status=patch.status;
    }
    if(Object.hasOwn(patch,'device_ids')) {
      if(!Array.isArray(patch.device_ids)||patch.device_ids.length>20||new Set(patch.device_ids).size!==patch.device_ids.length)fail(400,'invalid_cameras');
      for(const id of patch.device_ids)if(!idOk(id)||devices.get(id)?.owner_uid!==uid)fail(404,'camera_not_found');
      out.device_ids=[...patch.device_ids].sort();
    }
    return out;
  }
  function commit(tx,uid,user,rows,target,values,{archive=false,cameraPatch=null}={}) {
    const prefs=map(user.huntcam_preferences), links={...map(prefs.device_dog_ids)}, names={};
    const targetOld=rows.find(d=>d.id===target.id);
    const ids=archive?[]:(values.device_ids||deviceIds(targetOld||{})).filter(id=>devices.get(id)?.owner_uid===uid);
    const next={...(targetOld||{}),...values,device_ids:ids,device_id:ids[0]||'',updated_at:Timestamp.fromMillis(now()),archived:archive};
    next.name=profileName(next.name);
    const edits=new Map([[target.id,{...target,...next}]]);
    for(const device of ownDevices(uid)) {
      const id=device.device_id;
      if(links[id]===target.id&&!ids.includes(id)) {links[id]=null;names[id]={dog_name:''};}
    }
    for(const id of ids) {
      for(const other of rows) {
        if(other.id===target.id||other.archived===true||!deviceIds(other).includes(id))continue;
        const item=edits.get(other.id)||{...other};
        item.device_ids=deviceIds(item).filter(x=>x!==id);item.device_id=item.device_ids[0]||'';
        item.updated_at=Timestamp.fromMillis(now());edits.set(other.id,item);
      }
      links[id]=target.id;names[id]={dog_name:next.name};
    }
    const prefPatch={device_dog_ids:links,device_names:names};
    if(cameraPatch) {
      const {id,patch}=cameraPatch;
      if(Object.hasOwn(patch,'camera_name')) names[id]={...names[id],camera_name:patch.camera_name};
      if(patch.active===true)prefPatch.active_device_id=id;
    }
    for(const item of edits.values()) {const {id,ref,...data}=item;tx.set(ref,data,{merge:true});}
    tx.set(userRef(uid),{huntcam_preferences:prefPatch},{merge:true});
  }
  async function list(uid) {
    await ensure(uid);
    const [snapshot,cameras]=await Promise.all([collection(uid).limit(201).get(),cameraList(uid)]);
    if(snapshot.docs.length>200)fail(409,'dog_limit');
    const available=cameras.cameras;
    return {active_device_id:cameras.active_device_id,cameras:available,dogs:snapshot.docs.filter(d=>d.data().archived!==true).map(doc=>{
      const d=doc.data(), linked=available.filter(c=>c.dog_id===doc.id);
      return {id:doc.id,name:typeof d.name==='string'?d.name:'Koira',breed:typeof d.breed==='string'?d.breed:'',
        status:['ready','hunting','rest'].includes(d.status)?d.status:'ready',device_ids:linked.map(c=>c.device_id),
        selected:linked.some(c=>c.active),online:linked.some(c=>c.online),gps_fresh:linked.some(c=>c.gps_fresh),
        gps_fix_at_ms:Math.max(0,...linked.map(c=>c.gps_fix_at_ms||0))||null};
    }).sort((a,b)=>a.name.localeCompare(b.name,'fi'))};
  }
  async function create(uid,patch) {
    const values=validate(uid,patch,true);
    if(!idOk(patch.request_id)||patch.request_id.length<16)fail(400,'invalid_request_id');
    await ensure(uid);
    const id='dog_'+crypto.createHash('sha256').update(uid+'|'+patch.request_id).digest('hex').slice(0,32);
    const hash=crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
    await db.runTransaction(async tx=>{
      const {user,rows}=await read(tx,uid), old=rows.find(d=>d.id===id);
      if(old){if(old.request_hash!==hash||old.archived===true)fail(409,'request_conflict');return;}
      if(rows.filter(d=>!d.archived).length>=200)fail(409,'dog_limit');
      commit(tx,uid,user,rows,{id,ref:collection(uid).doc(id)},
        {breed:'',status:'ready',...values,created_time:Timestamp.fromMillis(now()),request_hash:hash});
    });
    return {created_id:id,...await list(uid)};
  }
  async function update(uid,id,patch) {
    if(!idOk(id))fail(400,'invalid_dog');const values=validate(uid,patch);await ensure(uid);
    await db.runTransaction(async tx=>{
      const {user,rows}=await read(tx,uid),dog=rows.find(d=>d.id===id&&d.archived!==true);
      if(!dog)fail(404,'dog_not_found');commit(tx,uid,user,rows,dog,values);
    });return list(uid);
  }
  async function remove(uid,id) {
    if(!idOk(id))fail(400,'invalid_dog');await ensure(uid);
    await db.runTransaction(async tx=>{
      const {user,rows}=await read(tx,uid),dog=rows.find(d=>d.id===id);
      if(!dog)fail(404,'dog_not_found');if(dog.archived===true)return;
      commit(tx,uid,user,rows,dog,{}, {archive:true});
    });return list(uid);
  }
  async function select(uid,id) {
    if(!idOk(id))fail(400,'invalid_dog');await ensure(uid);
    await db.runTransaction(async tx=>{
      const {user,rows}=await read(tx,uid),dog=rows.find(d=>d.id===id&&d.archived!==true);
      if(!dog)fail(404,'dog_not_found');
      const prefs=map(user.huntcam_preferences),ids=deviceIds(dog).filter(x=>devices.get(x)?.owner_uid===uid&&map(prefs.device_dog_ids)[x]===id);
      if(!ids.length)fail(409,'dog_has_no_camera');
      const device=ids.includes(prefs.active_device_id)?prefs.active_device_id:ids[0];
      tx.set(userRef(uid),{huntcam_preferences:{active_device_id:device}},{merge:true});
    });return list(uid);
  }
  async function cameraUpdate(uid,id,patch) {
    if(devices.get(id)?.owner_uid!==uid)fail(404,'camera_not_found');await ensure(uid);
    await db.runTransaction(async tx=>{
      const {user,rows}=await read(tx,uid),prefs=map(user.huntcam_preferences);
      const previous=rows.find(d=>d.id===map(prefs.device_dog_ids)[id]&&d.archived!==true);
      let target=previous;
      if(Object.hasOwn(patch,'dog_id')) {
        target=patch.dog_id===null?null:rows.find(d=>d.id===patch.dog_id&&d.archived!==true);
        if(patch.dog_id!==null&&!target)fail(404,'dog_not_found');
      }
      if(Object.hasOwn(patch,'dog_name')) {
        if(!target) {
          if(rows.filter(d=>!d.archived).length>=200)fail(409,'dog_limit');
          const key='dog_'+crypto.randomBytes(16).toString('hex');
          target={id:key,ref:collection(uid).doc(key),name:patch.dog_name,breed:'',status:'ready',device_ids:[],created_time:Timestamp.fromMillis(now())};
        }
        target={...target,name:patch.dog_name};
      }
      if(target) {
        const ids=[...new Set([...deviceIds(target),id])].sort();
        if(ids.length>20)fail(400,'invalid_cameras');
        commit(tx,uid,user,rows,target,{name:target.name,device_ids:ids},{cameraPatch:{id,patch}});
      } else {
        const names={[id]:{dog_name:'',...(patch.camera_name?{camera_name:patch.camera_name}:{})}};
        for(const dog of rows)if(dog.archived!==true&&deviceIds(dog).includes(id)) {
          const ids=deviceIds(dog).filter(x=>x!==id);tx.set(dog.ref,{device_ids:ids,device_id:ids[0]||''},{merge:true});
        }
        tx.set(userRef(uid),{huntcam_preferences:{device_dog_ids:{[id]:null},device_names:names,
          ...(patch.active===true?{active_device_id:id}:{})}},{merge:true});
      }
    });
  }
  return {ensure,list,create,update,remove,select,cameraUpdate};
}
function createDogHandler({manager,verifyIdToken,log=console}) {
  const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(status===204?'':JSON.stringify(data));};
  async function body(req) {let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>8192)fail(400,'invalid_dog');chunks.push(chunk);}try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{fail(400,'invalid_dog');}}
  return async(req,res,url)=>{
    if(url.pathname!=='/api/dogs'&&!url.pathname.startsWith('/api/dogs/'))return false;
    res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Methods','GET, POST, PATCH, DELETE, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
    if(req.method==='OPTIONS'){send(res,204,{});return true;}
    let uid;try{const match=/^Bearer (\S+)$/.exec(req.headers.authorization||'');if(!match)throw Error();uid=(await verifyIdToken(match[1])).uid;if(!uid)throw Error();}catch{send(res,401,{error:'Unauthorized'});return true;}
    try {
      if(url.pathname==='/api/dogs') {
        if(req.method==='GET')send(res,200,await manager.list(uid));
        else if(req.method==='POST')send(res,200,await manager.create(uid,await body(req)));
        else fail(405,'method_not_allowed');
      } else {
        const match=/^\/api\/dogs\/([A-Za-z0-9_-]{1,160})(\/select)?$/.exec(url.pathname);
        if(!match)fail(404,'dog_not_found');
        if(match[2]){if(req.method!=='POST')fail(405,'method_not_allowed');send(res,200,await manager.select(uid,match[1]));}
        else if(req.method==='PATCH')send(res,200,await manager.update(uid,match[1],await body(req)));
        else if(req.method==='DELETE')send(res,200,await manager.remove(uid,match[1]));
        else fail(405,'method_not_allowed');
      }
    }catch(error){const status=error.httpStatus||503;if(status===503)log.error('Dog API unavailable:',error.code||error.name);send(res,status,{error:error.errorCode||'dog_service_unavailable'});}
    return true;
  };
}
module.exports={createDogManager,createDogHandler};
