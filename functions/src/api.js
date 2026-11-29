'use strict';
const { FUNCTION_REGION, BOOKING_RUNTIME, INTEGRATION_RUNTIME } = require('./deployment-config');
const { authenticate, canReadStatus } = require('./access');
const { createAdminBookingContactCard } = require('./booking-contact-card');
const { viaProvider, paymentCompleted, closedUnpaid } = require('./booking-core');
// Human-readable explanations (admin UI) for errors raised when payment is confirmed.
const ERROR_MESSAGES = Object.freeze({
  'capacity-full-at-confirmation': 'אין מספיק מקום פנוי בסיור כדי לאשר את ההזמנה. המקום לא נשמר וההזמנה נשארה ממתינה. יש לפנות מקום או לתאם מועד אחר עם הלקוח.',
  'calendar-unavailable': 'לא ניתן לאמת כרגע את התפוסה השבועית מול היומן. נסו שוב בעוד כמה דקות.',
  'capacity-requires-reconciliation': 'מוני התפוסה דורשים בדיקה ידנית לפני שינוי ההזמנה.',
});

// Firebase transport, verified identity and provider services are supplied by the
// runtime. Tests use this same handler factory without credentials or network.
function createBookingApi({ onRequest, onSchedule, db, Timestamp, bookings, jobs, paymentFlow, paymentReconciler, paymentSecrets = [], verifyIdToken, integrationSecrets = [], logger = console, enabled = false, schedulesEnabled = false, integrationSchedulesEnabled = true }) {
  const api = {};
  api.adminBookingContactCard = createAdminBookingContactCard({ onRequest, bookings, verifyIdToken, enabled });
  const region = FUNCTION_REGION;
  const origins = new Set(['https://livechilik-tours.com', 'https://www.chilik-tours.com', 'https://chilik-tours.com', 'https://hilik-site.web.app', 'https://hilik-site.firebaseapp.com', 'http://localhost:3000', 'http://localhost:5173']);
  function json(res, status, body) { return res.status(status).set('Cache-Control', 'no-store').json(body); }
  function cors(req, res) {
    const origin = req.get('origin');
    if (origin && !origins.has(origin)) { json(res, 403, { error: 'origin-not-allowed' }); return false; }
    if (origin) res.set('Access-Control-Allow-Origin', origin).set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'POST,GET,OPTIONS').set('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Idempotency-Key');
    if (req.method === 'OPTIONS') { res.status(204).end(); return false; }
    return true;
  }
  const identity = (req, needsAdmin) => authenticate(req, verifyIdToken, needsAdmin);
  // Payment-path functions (createPayment, paymentStatus, tranzilaWebhook) keep one warm
  // instance while the runtime is enabled, so checkout/return/webhook avoid cold starts.
  const warm = keepWarm => (enabled === true && keepWarm ? 1 : 0);
  // The warm payment functions run one request at a time, so the gen1-sized CPU
  // (0.1666 vCPU at 256MiB) is enough and keeps the idle min-instance cheap.
  const cpu = keepWarm => (keepWarm ? 'gcf_gen1' : 1);
  // GET ?warmup=1 (sent by the booking UI once per session) only starts the
  // instance: no auth, provider call, Firestore access, rate limit or log line.
  const isWarmup = req => req.method === 'GET' && req.query?.warmup === '1';
  function endpoint(method, action, needsAdmin = false, needsPaymentSecrets = false, keepWarm = false) {
    return onRequest({ region, serviceAccount: BOOKING_RUNTIME, invoker: enabled === true ? 'public' : 'private', minInstances: warm(keepWarm), maxInstances: 1, concurrency: 1, memory: '256MiB', cpu: cpu(keepWarm), timeoutSeconds: 60, ...(needsPaymentSecrets && paymentSecrets.length ? { secrets: paymentSecrets } : {}) }, async (req, res) => {
      if (enabled !== true) return json(res, 503, { error: 'booking-runtime-disabled' });
      if (keepWarm && isWarmup(req)) return res.status(204).set('Cache-Control', 'no-store').end();
      if (!cors(req, res)) return;
      if (req.method !== method) return json(res, 405, { error: 'method-not-allowed' });
      try { return await action(req, res, await identity(req, needsAdmin)); }
      catch (error) {
        const safe = /^(invalid-|terms-required|adult-required|idempotency-conflict|booking-closed|tour-unavailable|capacity-|calendar-unavailable|legacy-booking-|not-found|job-not-retryable)/.test(error.message);
        const status = error.status || (error.message === 'not-found' ? 404 : safe ? 409 : 500);
        logger.error('booking-api', { code: safe ? error.message : 'request-failed' });
        const message = safe ? ERROR_MESSAGES[error.message] : null;
        return json(res, status, { error: error.status || safe ? error.message : 'request-failed', ...(message ? { message } : {}), ...(error.message === 'booking-closed' && error.replacementAllowed === true ? { replacementAllowed: true } : {}) });
      }
    });
  }
  function publicBooking(b) {
    // tourDate/participants let the owner's confirmation screen show the booking summary.
    return { bookingId: b.bookingId, status: b.status, paymentStatus: b.paymentStatus, totalPrice: b.totalPrice, pricePerPerson: b.pricePerPerson, tourDate: b.tourDate, participants: b.participants, reused: b.reused === true,
      ...(b.refundStatus === 'manual_review_required' ? { refundStatus: b.refundStatus } : {}),
      ...(b.replacementAllowed === true || (!viaProvider(b) && closedUnpaid(b)) ? { replacementAllowed: true } : {}),
      ...(b.additionalPaymentReview === true ? { additionalPaymentReview: true } : {}) };
  }
  async function create(req, res, user) {
    // Bit is routed through the Tranzila checkout, which rejects it while the flag is off.
    if (['credit', 'bit'].includes(req.body?.paymentMethod)) {
      const result = await paymentFlow.create(user.uid, req.get('x-idempotency-key'), req.body);
      return json(res, result.reused ? 200 : 201, result);
    }
    const result = await bookings.create(user.uid, req.get('x-idempotency-key'), req.body);
    return json(res, result.reused ? 200 : 201, publicBooking(result));
  }
  api.createBooking = endpoint('POST', create, false, true);
  api.createPayment = endpoint('POST', async (req, res, user) => {
    // After a declined card: a fresh checkout for the caller's own open booking.
    if (req.body?.retryBookingId !== undefined) return json(res, 200, await paymentFlow.retry(user.uid, String(req.body.retryBookingId)));
    const result = await paymentFlow.create(user.uid, req.get('x-idempotency-key'), req.body);
    return json(res, result.reused ? 200 : 201, result);
  }, false, true, true);
  api.paymentStatus = endpoint('GET', async (req, res, user) => {
    const id = String(req.query.id || '');
    if (!/^BK-[a-f0-9]{20,24}$/.test(id)) return json(res, 400, { error: 'invalid-id' });
    const snap = await bookings.bookingRef(id).get();
    if (!snap.exists || !canReadStatus(snap.data(), user)) return json(res, 404, { error: 'not-found' });
    let b = snap.data();
    if (viaProvider(b) && (b.closureDrainIncomplete || (!paymentCompleted(b) && (closedUnpaid(b) || b.holdExpiresAt?.toMillis() <= Timestamp.now().toMillis())))) b = await paymentFlow.status(b);
    return json(res, 200, publicBooking(b));
  }, false, true, true);
  api.updateBookingStatus = endpoint('POST', async (req, res, user) => {
    const { bookingId, status } = req.body || {};
    if (!/^BK-[a-f0-9]{24}$/.test(bookingId || '') || !['confirmed', 'cancelled'].includes(status)) return json(res, 400, { error: 'invalid-status-request' });
    const b = await bookings.change(bookingId, status === 'confirmed' ? 'confirm' : 'cancel', user.uid);
    return json(res, 200, publicBooking(b));
  }, true);
  api.retryIntegrationJob = endpoint('POST', async (req, res) => {
    const jobId = String(req.body?.jobId || '');
    if (!/^BK-[a-f0-9]{24}-\d+-(email|calendar|whatsapp)$/.test(jobId)) return json(res, 400, { error: 'invalid-job-id' });
    await jobs.retry(db.doc(`integrationJobs/${jobId}`));
    return json(res, 200, { queued: true });
  }, true);
  api.tranzilaWebhook = onRequest({ region, serviceAccount: BOOKING_RUNTIME, invoker: enabled === true ? 'public' : 'private', minInstances: warm(true), maxInstances: 1, concurrency: 1, memory: '256MiB', cpu: cpu(true), timeoutSeconds: 60, ...(paymentSecrets.length ? { secrets: paymentSecrets } : {}) }, async (req, res) => {
    if (enabled !== true) return json(res, 503, { error: 'booking-runtime-disabled' });
    // Checked before reading any notify fields, so a warmup is never processed as a webhook.
    if (isWarmup(req)) return res.status(204).set('Cache-Control', 'no-store').end();
    if (!['POST', 'GET'].includes(req.method)) return json(res, 405, { error: 'method-not-allowed' });
    try {
      const data = req.method === 'GET' ? req.query : typeof req.body === 'object' && req.body ? req.body : {};
      const result = await paymentFlow.notify({ bookingId: String(req.query.id || data.bookingId || ''), transactionIndex: data.index });
      return json(res, 200, { received: true, paymentStatus: result.paymentStatus });
    } catch (error) {
      return json(res, error.status || 503, { error: error.code || 'provider-verification-pending' });
    }
  });
  if (enabled === true && schedulesEnabled === true && paymentReconciler) api.reconcilePayments = onSchedule({ schedule: 'every 1 minutes', region, serviceAccount: BOOKING_RUNTIME, minInstances: 0, maxInstances: 1, concurrency: 1, timeoutSeconds: 540, ...(paymentSecrets.length ? { secrets: paymentSecrets } : {}) }, () => paymentReconciler.runDue());
  if (enabled === true && schedulesEnabled === true) api.expirePaymentHolds = onSchedule({ schedule: 'every 5 minutes', region, serviceAccount: BOOKING_RUNTIME, minInstances: 0, maxInstances: 1, concurrency: 1, timeoutSeconds: 300 }, async () => {
    const due = await db.collection('bookings').where('schemaVersion', '==', 2).where('paymentStatus', 'in', ['creating', 'awaiting_payment']).where('holdExpiresAt', '<=', Timestamp.now()).limit(100).get();
    const results = await Promise.allSettled(due.docs.map(d => bookings.change(d.id, 'expire', 'system:expiry')));
    if (results.some(r => r.status === 'rejected')) throw new Error('hold-expiry-requires-review');
  });
  if (enabled === true && schedulesEnabled === true && integrationSchedulesEnabled === true) api.processIntegrationJobs = onSchedule({ schedule: 'every 1 minutes', region, serviceAccount: INTEGRATION_RUNTIME, maxInstances: 1, timeoutSeconds: 300, ...(integrationSecrets.length ? { secrets: integrationSecrets } : {}) }, async () => {
    const due = await db.collection('integrationJobs').where('status', 'in', ['pending', 'retry', 'processing']).where('nextAttemptAt', '<=', Timestamp.now()).limit(100).get();
    const results = await Promise.allSettled(due.docs.map(d => jobs.run(d.ref)));
    if (results.some(r => r.status === 'rejected')) throw new Error('integration-job-processing-failed');
  });

  return api;
}
module.exports = { createBookingApi };
