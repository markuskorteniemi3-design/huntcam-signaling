'use strict';

// App origins vary between FlutterFlow Test Mode and the installed app.
// Access is established by the Firebase bearer token and stored owner_uid.
function createVideoRequestHandler({db, verifyIdToken, videoExpired}) {
  return async function handleVideoRequest(req, res, id, kind) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization');
    res.setHeader('Cache-Control', 'no-store');
    const reply = (status, body) => {
      res.writeHead(status, {'Content-Type':'application/json'});
      res.end(JSON.stringify(body));
    };
    if (req.method === 'OPTIONS') return reply(204, {});
    req.resume();
    if (req.method !== 'POST') return reply(405, {error:'Method not allowed'});
    let uid;
    try {
      const match = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
      if (!match) throw new Error('Missing bearer');
      ({uid} = await verifyIdToken(match[1]));
      if (typeof uid !== 'string' || !uid) throw new Error('Missing uid');
    } catch { return reply(401, {error:'Unauthorized'}); }
    const ref = db.collection('detections').doc(id);
    const snapshot = await ref.get();
    const data = snapshot.data();
    if (!snapshot.exists || data?.owner_uid !== uid) return reply(404, {error:'Not found'});
    if (videoExpired(data)) return reply(200, {state:'expired', url:''});
    const state = data[kind + '_state'] || 'unavailable';
    if (state === 'recording' || state === 'ready') await ref.update({[kind + '_requested']:true});
    return reply(200, {state, url:data[kind + '_url'] || ''});
  };
}
module.exports = {createVideoRequestHandler};
