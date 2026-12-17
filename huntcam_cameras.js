'use strict';
const crypto = require('node:crypto');
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const fail = status => {throw Object.assign(new Error('Camera request rejected'), {httpStatus: status});};
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
const display = value => typeof value === 'string' && value.trim() ? value.trim().slice(0,60) : '';
function label(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 60 || /[\x00-\x1f\x7f]/.test(value)) fail(400);
  return value.trim();
}
function qrDeviceId(value) {
  if (typeof value !== 'string' || value.length > 1024) fail(400);
  const code = value.trim();
  if (validId(code)) return code;
  if (code.startsWith('{')) {
    let data; try {data = JSON.parse(code);} catch {fail(400);}
    if (data.type !== 'huntcam' || Object.keys(data).some(k => !['type', 'device_id'].includes(k)) || !validId(data.device_id)) fail(400);
    return data.device_id;
  }
  let url; try {url = new URL(code);} catch {fail(400);}
  if (url.protocol !== 'huntcam:' || url.hostname !== 'camera' || url.search || url.hash ||
      !/^\/[A-Za-z0-9_-]{1,80}$/.test(url.pathname)) fail(400);
  return url.pathname.slice(1);
}

// WS control ping is answered by existing CM5 websocket clients. It does not
// claim a successful image capture, GNSS fix, radio receipt or OTA update.
function createCameraProbe({connections, timeoutMs = 4000, now = Date.now}) {
  const last = new Map(), pending = new Map();
  async function ping(ws) {
    const nonce = Buffer.from('hc-camera-' + crypto.randomBytes(12).toString('hex'));
    const start = now();
    return new Promise(resolve => {
      let done = false;
      const finish = ok => {
        if (done) return; done = true;
        clearTimeout(timer); ws.removeListener('pong', pong); ws.removeListener('close', closed);
        resolve({role: ws.role, responded: ok, round_trip_ms: ok ? Math.max(0, now() - start) : null});
      };
      const pong = data => {if (Buffer.isBuffer(data) && data.equals(nonce)) finish(true);};
      const closed = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      ws.on('pong', pong); ws.once('close', closed);
      try {ws.ping(nonce, error => {if (error) finish(false);});} catch {finish(false);}
    });
  }
  return async d => {
    if (pending.has(d.device_id)) return pending.get(d.device_id);
    const at = now();
    if (last.has(d.device_id) && at - last.get(d.device_id) < 10000) fail(429);
    last.set(d.device_id, at);
    const sockets = connections(d).filter(ws => ['sensor', 'video'].includes(ws.role) && ws.readyState === 1);
    const task = Promise.all(sockets.map(ping)).then(results => ({
      tested_at_ms: now(), connected: results.some(x => x.responded), channels: results,
    }));
    pending.set(d.device_id, task);
    try {return await task;} finally {pending.delete(d.device_id);}
  };
}

function createCameraManager({db, devices, connections = () => [], probe, dogManager = null, now = Date.now}) {
  const own = (uid, id) => {
    const d = devices.get(id);
    if (!d || d.owner_uid !== uid) fail(404);
    return d;
  };
  async function list(uid) {
    const user = (await db.collection('users').doc(uid).get()).data() || {};
    const prefs = object(user.huntcam_preferences), names = object(prefs.device_names);
    const registered = [...devices.values()].filter(d => d.owner_uid === uid).sort((a,b) => a.device_id.localeCompare(b.device_id));
    const active = registered.some(d => d.device_id === prefs.active_device_id) ? prefs.active_device_id : registered[0]?.device_id || null;
    return {active_device_id: active, cameras: registered.map(d => {
      const status = object(object(user.huntcam_devices)[d.device_id]), custom = object(names[d.device_id]);
      const roles = [...new Set(connections(d).filter(ws => ws.readyState === 1 && ['sensor','video'].includes(ws.role)).map(ws => ws.role))];
      const camera = {device_id: d.device_id, camera_name: display(custom.camera_name) || d.device_id,
        dog_id: typeof object(prefs.device_dog_ids)[d.device_id] === 'string' ? object(prefs.device_dog_ids)[d.device_id] : null,
        dog_name: Object.hasOwn(object(prefs.device_dog_ids),d.device_id) && object(prefs.device_dog_ids)[d.device_id] === null ? '' : display(custom.dog_name) || display(d.dog_name), active: active === d.device_id,
        online: roles.length > 0, sensor_connected: roles.includes('sensor'), video_connected: roles.includes('video'),
        last_seen_at_ms: Number(status.last_seen_at_ms) || null};
      if (Number.isFinite(status.battery_percent) && status.battery_percent >= 0 && status.battery_percent <= 100 && Number.isFinite(status.battery_measured_at_ms)) {
        camera.battery_percent = status.battery_percent; camera.battery_measured_at_ms = status.battery_measured_at_ms;
        camera.battery_fresh = now() >= status.battery_measured_at_ms && now() - status.battery_measured_at_ms <= 180000;
      }
      if (typeof status.firmware_version === 'string') camera.firmware_version = status.firmware_version;
      if (Number.isFinite(status.signal_dbm)) camera.signal_dbm = status.signal_dbm;
      if (Number.isFinite(status.signal_measured_at_ms)) camera.signal_measured_at_ms = status.signal_measured_at_ms;
      if (typeof status.network_type === 'string') camera.network_type = status.network_type;
      if (Number.isFinite(status.telemetry_at_ms)) camera.telemetry_at_ms = status.telemetry_at_ms;
      if (Number.isFinite(status.gps_fix_at_ms)) camera.gps_fix_at_ms = status.gps_fix_at_ms;
      camera.gps_fresh = Number.isFinite(status.gps_fix_at_ms) && now() >= status.gps_fix_at_ms && now()-status.gps_fix_at_ms <= 45000;
      return camera;
    })};
  }
  async function update(uid, id, patch) {
    own(uid, id);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
        Object.keys(patch).some(k => !['camera_name','dog_name','dog_id','active'].includes(k))) fail(400);
    if(Object.hasOwn(patch,'dog_id') && (Object.hasOwn(patch,'dog_name') ||
        (patch.dog_id !== null && (typeof patch.dog_id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(patch.dog_id))))) fail(400);
    const prefs = {}, names = {};
    for (const key of ['camera_name','dog_name']) if (Object.hasOwn(patch,key)) names[key] = label(patch[key]);
    if (Object.keys(names).length) prefs.device_names = {[id]: names};
    if (Object.hasOwn(patch,'active')) {
      if (patch.active !== true) fail(400);
      prefs.active_device_id = id;
    }
    if(dogManager) {await dogManager.cameraUpdate(uid,id,{...patch,...names});return list(uid);}
    if(Object.hasOwn(patch,'dog_id'))fail(400);
    await db.collection('users').doc(uid).set({huntcam_preferences: prefs}, {merge: true});
    return list(uid);
  }
  async function resolve(uid, code) {
    const id = qrDeviceId(code); own(uid, id);
    return {camera: (await list(uid)).cameras.find(d => d.device_id === id)};
  }
  async function test(uid, id) {return probe(own(uid,id));}
  return {list, update, resolve, test};
}

function createCameraHandler({manager, verifyIdToken, log = console}) {
  const send = (res, status, value) => {
    res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
    res.end(status === 204 ? '' : JSON.stringify(value));
  };
  async function body(req) {
    let size = 0; const chunks = [];
    for await (const chunk of req) {size += chunk.length; if (size > 4096) fail(400); chunks.push(chunk);}
    try {return JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {fail(400);}
  }
  return async (req, res, url) => {
    if (url.pathname !== '/api/cameras' && !url.pathname.startsWith('/api/cameras/')) return false;
    res.setHeader('Access-Control-Allow-Origin','*');
    res.setHeader('Access-Control-Allow-Methods','GET, POST, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
    if (req.method === 'OPTIONS') {send(res,204,{}); return true;}
    let uid;
    try {
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
      if (!token) throw Error();
      uid = (await verifyIdToken(token[1])).uid;
      if (!uid) throw Error();
    } catch {send(res,401,{error:'Unauthorized'}); return true;}
    try {
      if (url.pathname === '/api/cameras') {
        if (req.method !== 'GET') fail(405);
        send(res,200,await manager.list(uid));
      } else if (url.pathname === '/api/cameras/resolve') {
        if (req.method !== 'POST') fail(405);
        const data = await body(req); send(res,200,await manager.resolve(uid,data?.code));
      } else {
        const match = /^\/api\/cameras\/([A-Za-z0-9_-]{1,80})(\/probe)?$/.exec(url.pathname);
        if (!match) fail(404);
        if (match[2]) {
          if (req.method !== 'POST') fail(405);
          send(res,200,await manager.test(uid,match[1]));
        } else {
          if (req.method !== 'PATCH') fail(405);
          send(res,200,await manager.update(uid,match[1],await body(req)));
        }
      }
    } catch (error) {
      const status = error.httpStatus || 503;
      if (status === 503) log.error('Camera API unavailable:',error.code || error.name);
      send(res,status,{error:status === 404 ? 'Camera not found on your account' : status === 429 ? 'Wait before testing again' : status === 400 ? 'Invalid camera request' : status === 405 ? 'Method not allowed' : 'Camera service unavailable'});
    }
    return true;
  };
}
module.exports = {createCameraProbe, createCameraManager, createCameraHandler, qrDeviceId};
