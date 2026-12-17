'use strict';
const crypto = require('node:crypto');

const map = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const name = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 60) : '';
function preferences(user = {}) {
  const p = map(user.huntcam_preferences);
  return {
    animal: p.animal_alerts_enabled !== false,
    battery: p.battery_alerts_enabled !== false,
    disconnect: p.disconnect_alerts_enabled !== false,
    threshold: Number.isFinite(p.low_battery_percent) ? Math.min(50, Math.max(5, p.low_battery_percent)) : 20,
    delay: Number.isFinite(p.disconnect_seconds) ? Math.min(600, Math.max(60, p.disconnect_seconds)) : 120,
    targets: Array.isArray(p.target_animals) ? p.target_animals.filter(x => typeof x === 'string') : null,
    names: map(p.device_names),
  };
}
const aliases = {brown_bear: 'karhu', bear: 'karhu', moose: 'hirvi', wild_boar: 'villisika', wolf: 'susi'};
const species = value => aliases[String(value).toLowerCase()] || String(value).toLowerCase();
function allowsAnimal(user, animal) {
  const p = preferences(user);
  return p.animal && (p.targets === null || p.targets.some(value => species(value) === species(animal)));
}
function dogName(user, deviceId, fallback) {
  const p = map(user.huntcam_preferences);
  if(Object.hasOwn(map(p.device_dog_ids),deviceId) && p.device_dog_ids[deviceId] === null)
    return name(map(preferences(user).names[deviceId]).camera_name) || 'Kamera';
  return name(map(preferences(user).names[deviceId]).dog_name) || name(fallback) || 'Koira';
}
function batteryReading(data, now) {
  const pct = data.battery_percent;
  if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100)
    throw new Error('Invalid battery measurement');
  const measured = data.measured_at_ms ?? now;
  if (typeof measured !== 'number' || !Number.isFinite(measured) ||
      measured > now + 30000 || measured < now - 180000)
    throw new Error('Stale battery measurement');
  return {battery_percent: pct, battery_measured_at_ms: measured};
}
function telemetryReading(data, now) {
  const result = {};
  if (Object.hasOwn(data,'battery_percent')) Object.assign(result,batteryReading(data,now));
  for (const key of ['firmware_version','network_type','signal_dbm']) {
    if (!Object.hasOwn(data,key)) continue;
    const value = data[key];
    if (key === 'signal_dbm' ? !Number.isFinite(value) || value < -140 || value > -20
        : typeof value !== 'string' || !value.trim() || value.length > 60 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid device metadata');
    if (key === 'network_type' && !['2G','3G','4G','5G','WiFi','Ethernet'].includes(value)) throw new Error('Invalid network type');
    result[key] = value;
  }
  if (!Object.keys(result).length) throw new Error('Missing device telemetry');
  const at = data.measured_at_ms ?? now;
  if (!Number.isFinite(at) || at > now + 30000 || at < now - 180000) throw new Error('Stale device telemetry');
  if (Object.hasOwn(result,'signal_dbm')) result.signal_measured_at_ms = at;
  result.telemetry_at_ms = at;
  return result;
}

// Device status is based on authenticated CM5 connections, never phone presence.
// No percentage is estimated from runtime or invented if there is no sensor.
function createDeviceMonitor({db, Timestamp, devices, enabled, collection = 'ff_push_notifications',
    now = Date.now, recordHistory = null}) {
  const booted = now();
  const status = new Map();
  let busy = false;
  function state(d) {
    if (!status.has(d.device_id)) status.set(d.device_id, {connected: false, lastSeen: 0});
    return status.get(d.device_id);
  }
  function seen(d) { const s = state(d); s.lastSeen = now(); }
  function connected(d, value) {
    const s = state(d); s.connected = value;
    if (value) seen(d);
  }
  function battery(d, data) {
    Object.assign(state(d), batteryReading(data, now())); seen(d);
  }
  function report(d, data) {
    const values = telemetryReading(data,now());
    Object.assign(state(d),values); seen(d);
    return values;
  }
  function location(d,data) {
    const lat=data.latitude,lng=data.longitude,age=data.gps_fix_age_ms;
    if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)throw new Error('Invalid GPS');
    const known=Number.isFinite(age)&&age>=0&&age<=365*24*3600000&&!(lat===0&&lng===0);
    Object.assign(state(d),{gps_fix_at_ms:known?now()-age:null});seen(d);
  }
  async function flush(d) {
    const s = state(d), clock = now();
    const userRef = db.collection('users').doc(d.owner_uid);
    return db.runTransaction(async tx => {
      const user = (await tx.get(userRef)).data() || {};
      const p = preferences(user);
      const old = map(map(user.huntcam_devices)[d.device_id]);
      const last = Math.max(s.lastSeen, Number(old.last_seen_at_ms) || 0);
      const online = s.connected || (last > 0 && clock - last < 45000);
      const next = {...old, device_id: d.device_id,
        dog_name: name(d.dog_name) || 'Koira', camera_name: d.device_id,
        // Supported notification payloads; actual inference classes depend on CM5's model.
        alert_animals: ['Karhu', 'Hirvi', 'Villisika', 'Susi'],
        online, last_seen_at_ms: last};
      if (s.battery_percent !== undefined) {
        next.battery_percent = s.battery_percent;
        next.battery_measured_at_ms = s.battery_measured_at_ms;
      }
      for (const key of ['firmware_version','network_type','signal_dbm','signal_measured_at_ms','telemetry_at_ms','gps_fix_at_ms'])
        if (s[key] !== undefined) next[key] = s[key];
      const notices = [];
      const label = dogName(user, d.device_id, d.dog_name);
      if (online) next.offline_alerted = false;
      if (!online && last > 0 && clock - last >= p.delay * 1000 &&
          clock - booted >= p.delay * 1000 && !old.offline_alerted && enabled && p.disconnect) {
        notices.push(['offline', last, 'HuntCam – Yhteyskatkos',
          `${label}: kameran yhteys on katkennut.`]);
        next.offline_alerted = true;
      }
      const pct = next.battery_percent, at = next.battery_measured_at_ms;
      const fresh = typeof pct === 'number' && pct >= 0 && pct <= 100 &&
        typeof at === 'number' && clock - at >= 0 && clock - at <= 180000;
      if (fresh && pct >= p.threshold + 5) {
        next.battery_alerted = false;
        next.battery_low_since_ms = 0;
      }
      if (fresh && pct <= p.threshold) {
        next.battery_low_since_ms = old.battery_low_since_ms || at;
        if (!old.battery_alerted && enabled && p.battery) {
          notices.push(['battery', next.battery_low_since_ms, 'HuntCam – Akku vähissä',
            `${label}: akun varaustaso ${Math.round(pct)} %.`]);
          next.battery_alerted = true;
        }
      }
      // Complete every transaction read before creating notifications/status.
      const queued = [];
      for (const [kind, episode, title, text] of notices) {
        const id = 'health_' + crypto.createHash('sha256')
          .update(`${d.owner_uid}|${d.device_id}|${kind}|${episode}`).digest('hex');
        const ref = db.collection(collection).doc(id);
        const exists = (await tx.get(ref)).exists;
        if (!exists) queued.push([ref, {notification_title: title, notification_text: text,
          notification_sound: 'default', notification_image_url: '',
          initial_page_name: 'ASETUKSETHallinta', parameter_data: '{}',
          user_refs: 'users/' + d.owner_uid, timestamp: Timestamp.fromMillis(clock)}, id, {
            category: kind === 'offline' ? 'connection' : 'battery',
            device_id: d.device_id, dog_name: label,
            ...(kind === 'battery' ? {battery_percent: pct} : {}),
          }]);
      }
      for (const [ref, payload, id, details] of queued) {
        tx.create(ref, payload);
        if (recordHistory) recordHistory(tx, d.owner_uid, id, payload, details);
      }
      if (JSON.stringify(next) !== JSON.stringify(old))
        tx.set(userRef, {huntcam_devices: {[d.device_id]: next}}, {merge: true});
      return next;
    });
  }
  async function sweep() {
    if (busy) return;
    busy = true;
    try {
      for (const d of devices.values()) {
        try { await flush(d); }
        catch (error) { console.error('Device status retry:', error.code || error.name); }
      }
    } finally { busy = false; }
  }
  return {connected, seen, battery, report, location, sweep, flush};
}
module.exports = {preferences, allowsAnimal, dogName, batteryReading, telemetryReading, createDeviceMonitor};
