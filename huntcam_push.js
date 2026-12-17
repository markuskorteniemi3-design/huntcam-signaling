'use strict';
const {allowsAnimal, dogName} = require('./huntcam_settings');

// A durable queue bridge to FlutterFlow's deployed recipient-specific sender.
// No FCM credentials or registration tokens are sent to the camera.
function createPushBridge({db, Timestamp, enabled, collection = 'ff_push_notifications',
                           page = 'HavainnonYksityiskohdat', now = Date.now, recordHistory = null}) {
  const jobs = db.collection('huntcam_push_outbox');
  let busy = false;

  function stage(transaction, id, detection) {
    if (!enabled) return;
    if (!detection.owner_uid || !detection.device_id || !detection.event_id)
      throw new Error('Push owner or event identity missing');
    // Called ONLY in the transaction that creates a new detection document.
    transaction.create(jobs.doc(id), {
      pending: true, owner_uid: detection.owner_uid,
      device_id: detection.device_id, created_at: Timestamp.fromMillis(now()),
      not_before: Timestamp.fromMillis(now() + 10000),
    });
  }

  function payload(id, data) {
    if (typeof data.owner_uid !== 'string' || !data.owner_uid || data.owner_uid.includes('/'))
      throw new Error('Invalid push recipient');
    const title = String(data.animal_type || 'Eläin');
    const params = {
      observationRef: 'detections/' + id,
      dogName: String(data.dog_name || 'Koira'),
      animalType: title,
      deviceId: String(data.device_id || ''),
      imageUrl: String(data.image_url || ''),
      videoUrl: String(data.video_url || ''),
    };
    const at = data.detected_at?.toMillis?.();
    if (Number.isFinite(at)) params.detectedAt = String(at);
    if (Number.isFinite(data.confidence)) params.confidence = String(data.confidence);
    if (Number.isFinite(data.location?.latitude) && Number.isFinite(data.location?.longitude))
      params.observationLocation = data.location.latitude + ',' + data.location.longitude;
    return {
      notification_title: 'HuntCam – ' + title,
      notification_text: String(data.dog_name || 'Koira') + ': ' + title + ' havaittu.',
      notification_sound: 'default',
      notification_image_url: String(data.image_url || ''),
      initial_page_name: page,
      parameter_data: JSON.stringify(params),
      user_refs: 'users/' + data.owner_uid,
      timestamp: Timestamp.fromMillis(now()),
    };
  }

  async function deliver(id) {
    if (!enabled) return 'disabled';
    const jobRef = jobs.doc(id);
    const detectionRef = db.collection('detections').doc(id);
    // The deterministic ID prevents repeated queue document creation on retries.
    const noticeRef = db.collection(collection).doc('huntcam_' + id);
    return db.runTransaction(async tx => {
      const [job, observation, notice] = await Promise.all([
        tx.get(jobRef), tx.get(detectionRef), tx.get(noticeRef),
      ]);
      if (!job.exists || job.data().pending !== true) return 'inactive';
      if (!observation.exists) {
        tx.update(jobRef, {pending: false, state: 'missing_detection'});
        return 'missing';
      }
      const data = {...observation.data()};
      if (data.owner_uid !== job.data().owner_uid || data.device_id !== job.data().device_id)
        throw new Error('Push ownership mismatch');
      if (notice.exists) {
        tx.update(jobRef, {pending: false, state: 'queued'});
        return 'existing';
      }
      const user = (await tx.get(db.collection('users').doc(data.owner_uid))).data() || {};
      if (!allowsAnimal(user, data.animal_type)) {
        tx.update(jobRef, {pending:false, state:'suppressed_by_preferences'});
        return 'suppressed';
      }
      data.dog_name = dogName(user, data.device_id, data.dog_name);
      if (!data.image_url && (job.data().not_before?.toMillis?.() ?? 0) > now())
        return 'waiting_photo';
      const noticePayload = payload(id, data);
      tx.create(noticeRef, noticePayload);
      if (recordHistory) recordHistory(tx, data.owner_uid, 'huntcam_' + id, noticePayload, {
        category: 'animal', observation_id: id, device_id: data.device_id,
        dog_name: data.dog_name, location: data.location,
      });
      tx.update(jobRef, {pending: false, state: 'queued', queued_at: Timestamp.fromMillis(now())});
      return 'queued';
    });
  }

  async function sweep() {
    if (!enabled || busy) return;
    busy = true;
    try {
      const pending = await jobs.where('pending', '==', true).limit(100).get();
      for (const job of pending.docs) {
        try { await deliver(job.id); }
        catch (error) { console.error('Push queue retry:', error.code || error.name); }
      }
    } catch (error) {
      console.error('Push queue unavailable:', error.code || error.name);
    } finally { busy = false; }
  }
  return {stage, deliver, sweep, payload};
}
module.exports = {createPushBridge};
