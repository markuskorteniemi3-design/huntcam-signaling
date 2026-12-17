'use strict';

const categories = new Set(['all', 'animal', 'error', 'battery', 'connection', 'system', 'vhf']);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const millis = value => {
  const ms = value?.toMillis?.() ?? (typeof value === 'number' ? value : null);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : null;
};
function badRequest(message) { return Object.assign(new Error(message), {httpStatus: 400}); }
function cursorFor(doc) {
  return Buffer.from(JSON.stringify({t: millis(doc.data().created_at), n: doc.id})).toString('base64url');
}
function parseCursor(value) {
  if (!value) return null;
  try {
    if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) throw 0;
    const c = JSON.parse(Buffer.from(value, 'base64url').toString());
    if (!Number.isSafeInteger(c.t) || c.t < 0 || c.t > 253402300799999 || !validId(c.n)) throw 0;
    return c;
  } catch { throw badRequest('Invalid cursor'); }
}
function parameters(payload) {
  try {
    const p = JSON.parse(payload.parameter_data || '{}');
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch { return {}; }
}
function classify(id, payload) {
  if (id.startsWith('huntcam_') && payload.initial_page_name === 'HavainnonYksityiskohdat') return 'animal';
  const title = text(payload.notification_title, 240);
  if (/vhf/i.test(title)) return 'vhf';
  if (/akku|battery/i.test(title)) return 'battery';
  if (/yhteys|connection|offline/i.test(title)) return 'connection';
  if (/virhe|häiriö|error|warning/i.test(title)) return 'error';
  return 'system';
}
function location(value) {
  let lat, lon;
  if (typeof value === 'string') [lat, lon] = value.split(',').map(Number);
  else { lat = value?.latitude; lon = value?.longitude; }
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
    ? {latitude: lat, longitude: lon} : null;
}

function createNotificationHistory({db, Timestamp, FieldPath, queue = 'ff_push_notifications', now = Date.now}) {
  const imported = new Map();
  const collectionFor = uid => {
    if (typeof uid !== 'string' || !uid || uid.includes('/') || uid.length > 128) throw badRequest('Invalid user');
    return db.collection(`users/${uid}/huntcam_notification_history`);
  };
  function record(tx, uid, id, payload, details = {}) {
    if (!validId(id)) throw badRequest('Invalid notification');
    const at = millis(payload.timestamp);
    if (at === null) throw badRequest('Missing notification time');
    const p = parameters(payload);
    const observation = text(details.observation_id, 160) ||
      (typeof p.observationRef === 'string' && /^detections\/[A-Za-z0-9_-]{1,160}$/.test(p.observationRef)
        ? p.observationRef.slice('detections/'.length) : '');
    const category = categories.has(details.category) && details.category !== 'all'
      ? details.category : classify(id, payload);
    const entry = {
      category, title: text(payload.notification_title, 240), message: text(payload.notification_text, 4000),
      created_at: Timestamp.fromMillis(at),
      device_id: text(details.device_id || p.deviceId, 128),
      dog_name: text(details.dog_name || p.dogName, 60),
      observation_id: category === 'animal' ? observation : '',
    };
    const point = location(details.location || p.observationLocation);
    if (point) entry.location = point;
    const pct = details.battery_percent;
    if (typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100) entry.battery_percent = pct;
    // Merge preserves read_at across retries, legacy imports and process restarts.
    tx.set(collectionFor(uid).doc(id), entry, {merge: true});
  }
  async function importExisting(uid) {
    if (imported.has(uid)) return imported.get(uid);
    const task = (async () => {
      let after;
      for (;;) {
        let query = db.collection(queue).where('user_refs', '==', 'users/' + uid).limit(200);
        if (after) query = query.startAfter(after);
        const page = await query.get();
        if (!page.docs.length) return;
        const valid = page.docs.filter(doc => validId(doc.id));
        const existing = valid.length ? await db.getAll(...valid.map(doc => collectionFor(uid).doc(doc.id))) : [];
        const present = new Set(existing.filter(doc => doc.exists).map(doc => doc.id));
        const batch = db.batch();
        let writes = 0;
        for (const doc of page.docs) {
          if (!validId(doc.id) || present.has(doc.id)) continue;
          const payload = {...doc.data()};
          if (millis(payload.timestamp) === null && doc.createTime) payload.timestamp = doc.createTime;
          if (millis(payload.timestamp) === null) continue;
          record(batch, uid, doc.id, payload);
          writes++;
        }
        if (writes) await batch.commit();
        if (page.docs.length < 200) return;
        after = page.docs[page.docs.length - 1];
      }
    })();
    imported.set(uid, task);
    try { await task; }
    catch (error) { imported.delete(uid); throw error; }
  }
  function serialize(doc) {
    const d = doc.data();
    const entry = {id: doc.id, category: d.category, title: d.title, message: d.message,
      created_at_ms: millis(d.created_at), read: millis(d.read_at) !== null,
      device_id: d.device_id || '', dog_name: d.dog_name || '', observation_id: d.observation_id || ''};
    if (location(d.location)) entry.location = location(d.location);
    if (Number.isFinite(d.battery_percent)) entry.battery_percent = d.battery_percent;
    return entry;
  }
  async function list(uid, {category = 'all', cursor, limit = 50} = {}) {
    if (!categories.has(category)) throw badRequest('Invalid category');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest('Invalid limit');
    const after = parseCursor(cursor);
    collectionFor(uid);
    await importExisting(uid);
    const user = (await db.collection('users').doc(uid).get()).data() || {};
    const cleared = millis(user.huntcam_notification_history_cleared_at);
    let query = collectionFor(uid).orderBy('created_at', 'desc')
      .orderBy(FieldPath?.documentId?.() || '__name__', 'desc');
    if (cleared !== null) query = query.where('created_at', '>', Timestamp.fromMillis(cleared));
    if (after) query = query.startAfter(Timestamp.fromMillis(after.t), after.n);
    // Filter a bounded, ordered page in memory, avoiding a required composite index.
    const scanLimit = category === 'all' ? limit : 200;
    const page = await query.limit(scanLimit + 1).get();
    const items = [];
    let index = 0;
    for (; index < Math.min(scanLimit, page.docs.length); index++) {
      const doc = page.docs[index];
      if (category === 'all' || doc.data().category === category) items.push(serialize(doc));
      if (items.length >= limit) { index++; break; }
    }
    const hasMore = index > 0 && index < page.docs.length;
    return {items, cursor: hasMore ? cursorFor(page.docs[index - 1]) : null, has_more: hasMore};
  }
  async function markRead(uid, id) {
    if (!validId(id)) throw badRequest('Invalid notification');
    const ref = collectionFor(uid).doc(id);
    await db.runTransaction(async tx => {
      const doc = await tx.get(ref);
      if (!doc.exists) throw Object.assign(new Error('Not found'), {httpStatus: 404});
      if (millis(doc.data().read_at) === null) tx.update(ref, {read_at: Timestamp.fromMillis(now())});
    });
  }
  async function clear(uid) {
    collectionFor(uid);
    const at = Timestamp.fromMillis(now());
    // A view watermark avoids deleting detections, push jobs or a concurrent new notification.
    await db.collection('users').doc(uid).set({huntcam_notification_history_cleared_at: at}, {merge: true});
    return {cleared_at_ms: millis(at)};
  }
  return {record, list, markRead, clear, importExisting};
}

function createNotificationHandler({history, verifyIdToken, log = console}) {
  const send = (res, status, data) => {
    res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
    res.end(status === 204 ? '' : JSON.stringify(data));
  };
  return async function handle(req, res, url) {
    if (url.pathname !== '/api/notifications' && !url.pathname.startsWith('/api/notifications/')) return false;
    // No ambient cookies: every data request requires a verified Firebase bearer token.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    if (req.method === 'OPTIONS') { send(res, 204, {}); return true; }
    let uid;
    try {
      const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
      if (!match) throw new Error('Missing token');
      uid = (await verifyIdToken(match[1])).uid;
      if (!uid) throw new Error('Missing user');
    } catch { send(res, 401, {error: 'Unauthorized'}); return true; }
    try {
      if (url.pathname === '/api/notifications') {
        if (req.method === 'GET') {
          const rawLimit = url.searchParams.get('limit');
          const limit = rawLimit === null ? 50 : (/^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN);
          send(res, 200, await history.list(uid, {category: url.searchParams.get('category') || 'all',
            cursor: url.searchParams.get('cursor') || null, limit}));
        } else if (req.method === 'DELETE') send(res, 200, await history.clear(uid));
        else send(res, 405, {error: 'Method not allowed'});
      } else {
        const read = /^\/api\/notifications\/([A-Za-z0-9_-]{1,160})\/read$/.exec(url.pathname);
        if (!read) send(res, 404, {error: 'Not found'});
        else if (req.method !== 'POST') send(res, 405, {error: 'Method not allowed'});
        else { await history.markRead(uid, read[1]); send(res, 200, {ok: true}); }
      }
    } catch (error) {
      const status = error.httpStatus || 503;
      if (status === 503) log.error('Notification history unavailable:', error.code || error.name);
      send(res, status, {error: status === 400 ? 'Invalid request' : status === 404 ? 'Not found' : 'History temporarily unavailable'});
    }
    return true;
  };
}

module.exports = {createNotificationHistory, createNotificationHandler, parseCursor, classify};
