'use strict';
const { validateBooking, fingerprint, identifiers, transition, fault, viaProvider, paymentCompleted, closedUnpaid } = require('./booking-core');
const { APPROVED_WEEK_POLICY, validatePolicy, weekStartDate, assertWeeklyCounter, assertWeeklyAvailability } = require('./weekly-availability');
const { enqueueConfirmedBookingWhatsApp } = require('./whatsapp-outbox');
const { safePaymentAttempt } = require('./payment-attempt');
const APP_ID = 'hilik-rosenberg-v1';
const FULL_CODES = ['capacity-exceeded', 'tour-unavailable'];
// Daily tour cap. Throws tour-unavailable/capacity-exceeded when there is no room.
function assertTourRoom(td, sd, date, participants) {
  td = td || {}; sd = sd || {};
  if ((sd.blocked || []).includes(date) || (sd.soldOut || []).includes(date)) throw fault('tour-unavailable');
  const max = td.useGlobalMax === false ? td.customMax : sd.globalMaxParticipants ?? 30;
  const current = td.currentRegistrations ?? 0;
  if (!Number.isInteger(max) || max < 1 || !Number.isInteger(current) || current < 0) throw fault('capacity-requires-reconciliation');
  if (current + participants > max) throw fault('capacity-exceeded');
}
function createBookingService(db, Timestamp, { weeklyPolicy = APPROVED_WEEK_POLICY } = {}) {
  const tourRef = date => db.doc(`artifacts/${APP_ID}/public/data/tourDates/${date}`);
  const bookingRef = id => db.doc(`bookings/${id}`);
  const settingsRef = () => db.doc(`artifacts/${APP_ID}/public/data/settings/global`);
  const weekRef = key => db.doc(`bookingWeeks/${key}`);
  const calendarWeekRef = key => db.doc(`calendarAvailability/${key}`);
  // The owner + canonical request fingerprint links attempts across random keys,
  // including bookings created before retry metadata was introduced. A caller
  // cannot bypass the relationship by omitting browser-supplied retry fields.
  async function assertNoCompletedPredecessor(tx, booking) {
    const matches = await tx.get(db.collection('bookings').where('ownerUid', '==', booking.ownerUid).where('requestFingerprint', '==', booking.requestFingerprint));
    const previous = matches.docs.map(doc => doc.data()).filter(b => b.bookingId !== booking.bookingId && viaProvider(b));
    if (previous.some(paymentCompleted)) throw Object.assign(fault('payment-already-completed'), { status: 409, drainBookingIds: previous.filter(b => b.closureDrainIncomplete).map(b => b.bookingId) });
    return previous;
  }
  function jobs(tx, booking, revision, now, kinds = ['email', 'calendar']) {
    for (const kind of kinds) {
      if (kind === 'email' && !booking.email) continue;
      const id = `${booking.bookingId}-${revision}-${kind}`;
      const emailSnapshot = kind === 'email' ? { bookingId: booking.bookingId, revision, status: booking.status, email: booking.email, tourDate: booking.tourDate, participants: booking.participants, totalPrice: booking.totalPrice } : null;
      tx.create(db.doc(`integrationJobs/${id}`), { ...(emailSnapshot ? { emailSnapshot } : {}), kind, bookingId: booking.bookingId, tourDate: booking.tourDate, revision, event: booking.status, language: booking.language || 'he', status: 'pending', attempts: 0, nextAttemptAt: now, createdAt: now, updatedAt: now });
    }
  }
  // Creating a booking never reserves capacity (bank transfer, bit or card).
  // Availability is still checked so an already full tour is rejected early,
  // but tour/week counters change only when payment is confirmed (see change()).
  // options.providerCheckout is set only by payment-flow for card/Bit checkout.
  // Without it Bit stays a legacy manual request.
  async function create(uid, key, input, nowMs = Date.now(), { providerCheckout = false, verifiedPredecessors = {} } = {}) {
    const data = validateBooking(input, new Date(nowMs)), id = identifiers(uid, key), ref = bookingRef(id), digest = fingerprint(data);
    return db.runTransaction(async tx => {
      const [existing, tour, settings] = await Promise.all([tx.get(ref), tx.get(tourRef(data.tourDate)), tx.get(settingsRef())]);
      if (existing.exists) {
        const b = existing.data();
        if (b.requestFingerprint !== digest || b.ownerUid !== uid) throw fault('idempotency-conflict');
        if (b.status === 'cancelled' && ['paid', 'pending_review'].includes(b.paymentStatus)) throw Object.assign(fault('payment-already-completed'), { status: 409 });
        if (b.status === 'cancelled' || ['expired', 'failed'].includes(b.paymentStatus)) throw Object.assign(fault('booking-closed'), { replacementAllowed: !viaProvider(b) });
        return { ...b, reused: true };
      }
      let weekKey = null;
      if (weeklyPolicy?.enabled === true) {
        validatePolicy(weeklyPolicy, true);
        weekKey = weekStartDate(data.tourDate, weeklyPolicy);
        const [calendar, counter] = await Promise.all([tx.get(calendarWeekRef(weekKey)), tx.get(weekRef(weekKey))]);
        assertWeeklyAvailability(calendar.data(), counter.data(), { policy: weeklyPolicy, weekStart: weekKey, tourDate: data.tourDate, maxParticipants: settings.data()?.globalMaxParticipants ?? 30, participants: data.participants, nowMs });
      }
      assertTourRoom(tour.data(), settings.data(), data.tourDate, data.participants);
      const predecessors = providerCheckout ? await assertNoCompletedPredecessor(tx, { bookingId: id, ownerUid: uid, requestFingerprint: digest }) : [];
      // Only payment-flow may supply these verified revisions, after checking
      // every predecessor's processor report. Re-read in this transaction so a
      // capture, reopened attempt or concurrent replacement invalidates the proof.
      if (predecessors.some(b => !closedUnpaid(b) || verifiedPredecessors[b.bookingId] !== b.revision)) {
        throw Object.assign(fault('payment-verification-pending'), { status: 503, predecessorIds: predecessors.map(b => b.bookingId) });
      }
      const now = Timestamp.fromMillis(nowMs), bitCheckout = providerCheckout === true && data.paymentMethod === 'bit', credit = data.paymentMethod === 'credit' || bitCheckout;
      // holdExpiresAt is only the card checkout window (abandoned checkouts are
      // closed by expirePaymentHolds); no seat is held during it.
      const booking = { ...data, ...(bitCheckout ? { paymentProvider: 'tranzila' } : {}), ...(predecessors.length ? { paymentPredecessors: predecessors.map(b => b.bookingId) } : {}), ...(weekKey ? { weekStart: weekKey } : {}), bookingId: id, ownerUid: uid, requestFingerprint: digest, schemaVersion: 2, capacityReserved: false, revision: 1, status: credit ? 'payment_pending' : 'pending', paymentStatus: credit ? 'creating' : 'pending', holdExpiresAt: credit ? Timestamp.fromMillis(nowMs + 15 * 60000) : null, createdAt: now, updatedAt: now };
      tx.create(ref, booking);
      // Availability is unchanged, so no calendar job is due at creation.
      jobs(tx, booking, 1, now, credit ? [] : ['email']);
      return booking;
    });
  }
  // Every caller must authorize the actor before entering. Provider events additionally
  // require an independently verified receipt with a unique provider transaction key.
  async function change(id, event, actor, receipt = null, nowMs = Date.now(), guards = {}) {
    return db.runTransaction(async tx => {
      const ref = bookingRef(id), snap = await tx.get(ref);
      if (!snap.exists) throw fault('not-found');
      const b = snap.data();
      if (event === 'initiation_failed') {
        if (!guards.initiationLease) throw fault('invalid-initiation-lease');
        if (b.initiationLease !== guards.initiationLease || b.paymentStatus !== 'creating') return b;
      }
      // Share the same transactional query as create(): callbacks and new keys
      // serialize on all attempts for this owner and canonical customer request,
      // including replacements issued before this safeguard existed.
      const matches = event === 'paid' && b.ownerUid && /^[a-f0-9]{64}$/.test(b.requestFingerprint || '') ? await tx.get(db.collection('bookings').where('ownerUid', '==', b.ownerUid).where('requestFingerprint', '==', b.requestFingerprint)) : null;
      const peers = matches ? matches.docs.map(doc => doc.data()).filter(other => other.bookingId !== id && viaProvider(other)) : [];
      const capturedPeers = peers.filter(paymentCompleted);
      // A second booking's capture is money owed back, never another reservation.
      const mayReserve = ['confirm', 'paid'].includes(event) && !capturedPeers.length && b.capacityReserved === false && b.status !== 'cancelled';
      const weeklyEnabled = mayReserve && weeklyPolicy?.enabled === true;
      const weekKey = b.weekStart || peers.find(other => other.capacityReserved && other.weekStart)?.weekStart || (weeklyEnabled || (weeklyPolicy?.enabled === true && peers.some(other => other.capacityReserved)) ? weekStartDate(b.tourDate, weeklyPolicy) : null);
      const tr = tourRef(b.tourDate), tour = await tx.get(tr);
      const weeklyRef = weekKey ? weekRef(weekKey) : null;
      const weekly = weeklyRef ? await tx.get(weeklyRef) : null;
      const settings = mayReserve ? await tx.get(settingsRef()) : null;
      const calendar = weeklyEnabled ? await tx.get(calendarWeekRef(weekKey)) : null;
      const deliveryRef = receipt ? db.doc(`paymentWebhookDeliveries/${fingerprint(receipt.transactionKey)}`) : null;
      const delivery = deliveryRef ? await tx.get(deliveryRef) : null;
      if (['paid', 'decline'].includes(event) && (!receipt || receipt.verified !== true || receipt.bookingId !== id || receipt.amount !== b.totalPrice || receipt.currency !== 'ILS' || !receipt.transactionKey)) throw fault('unverified-provider-event');
      let paymentAttempt;
      if (receipt?.paymentAttempt != null) {
        if (!['paid', 'decline'].includes(event) || actor !== 'provider:tranzila') throw fault('unverified-provider-event');
        const safe = safePaymentAttempt(receipt.paymentAttempt);
        if (Object.keys(safe).length) paymentAttempt = safe;
      }
      // Original charge references come only from the independently verified
      // provider receipt. Keep an explicit whitelist in the private ledger,
      // never the booking/status response, notifications or integration jobs.
      let providerTransaction;
      if (receipt?.providerTransaction != null) {
        const p = receipt.providerTransaction;
        if (event !== 'paid' || actor !== 'provider:tranzila' || p.provider !== 'tranzila' || !/^[a-zA-Z0-9_-]+$/.test(p.terminal || '') || typeof p.transactionIndex !== 'string' || !/^[1-9]\d{0,11}$/.test(p.transactionIndex) || typeof p.authorizationNumber !== 'string' || !/^\d{1,32}$/.test(p.authorizationNumber) || /^0+$/.test(p.authorizationNumber) || receipt.transactionKey !== `${p.terminal}:${p.transactionIndex}` || (b.paymentTerminal && b.paymentTerminal !== p.terminal)) throw fault('unverified-provider-event');
        providerTransaction = { provider: 'tranzila', terminal: p.terminal, transactionIndex: p.transactionIndex, authorizationNumber: p.authorizationNumber };
      }
      if (delivery?.exists) {
        if (delivery.data().bookingId !== id) throw fault('provider-transaction-reused');
        const original = delivery.data().providerTransaction;
        if (original && providerTransaction && ['provider', 'terminal', 'transactionIndex', 'authorizationNumber'].some(key => original[key] !== providerTransaction[key])) throw fault('provider-transaction-reference-conflict');
        // A decline and a later verified capture can share one transaction ID.
        if (delivery.data().event === event || delivery.data().event === 'paid') return b;
      }
      // Room check for the reservation, inside this transaction: the daily tour
      // cap plus the weekly quota (incl. calendar external participants) when enabled.
      let room = { available: false, code: null };
      if (mayReserve) {
        try {
          if (weeklyEnabled) {
            validatePolicy(weeklyPolicy, true);
            assertWeeklyAvailability(calendar.data(), weekly?.data(), { policy: weeklyPolicy, weekStart: weekKey, tourDate: b.tourDate, maxParticipants: settings.data()?.globalMaxParticipants ?? 30, participants: b.participants, nowMs });
          }
          assertTourRoom(tour.data(), settings.data(), b.tourDate, b.participants);
          room = { available: true, code: null };
        } catch (error) {
          if (!error.code) throw error;
          room = { available: false, code: error.code };
        }
      }
      let patch;
      try {
        patch = event === 'paid' && ['paid', 'pending_review'].includes(b.paymentStatus)
          ? { additionalPaymentReview: true, paymentReviewReason: 'multiple-approved-transactions' }
          : transition(b, event, nowMs, { capacityAvailable: room.available });
      } catch (error) {
        // A stale calendar or an unreconciled counter is not "full": report the real cause.
        if (error.code === 'capacity-full-at-confirmation' && room.code && !FULL_CODES.includes(room.code)) throw fault(room.code);
        throw error;
      }
      if (!patch) return b;
      const peerChanges = [];
      if (event === 'paid' && peers.length) {
        const related = booking => [...new Set([...(booking.relatedPaymentBookings || []), id, ...peers.map(other => other.bookingId)])].filter(otherId => otherId !== booking.bookingId);
        patch.relatedPaymentBookings = related(b);
        if (capturedPeers.length) {
          Object.assign(patch, { additionalPaymentReview: true, refundStatus: 'manual_review_required', paymentReviewReason: 'duplicate-payment-across-attempts' });
          if (!paymentCompleted(b)) Object.assign(patch, { status: 'payment_review', paymentStatus: 'pending_review', capacityReserved: false });
        }
        for (const other of peers) {
          // Legacy lifecycle/capacity cannot safely transition here. Keep the
          // real receipt, link the sibling, disable reuse and request manual
          // reconciliation without guessing how to release its counters.
          if (!paymentCompleted(other) && (other.schemaVersion !== 2 || typeof other.capacityReserved !== 'boolean')) {
            peerChanges.push({ booking: other, patch: { relatedPaymentBookings: related(other), paymentCapturedBy: id, paymentUrl: null, initiationLease: null, initiationLeaseUntil: null, paymentReconciliationRequired: true } });
            continue;
          }
          const peerPatch = paymentCompleted(other)
            ? { relatedPaymentBookings: related(other), additionalPaymentReview: true }
            : { ...(transition(other, 'cancel', nowMs) || {}), relatedPaymentBookings: related(other), paymentCapturedBy: id, paymentUrl: null, initiationLease: null, initiationLeaseUntil: null };
          peerChanges.push({ booking: other, patch: peerPatch });
        }
      }
      if (patch.paymentReviewReason === 'overbooked-at-payment' && room.code) patch.capacityCheckCode = room.code;
      const current = tour.data()?.currentRegistrations || 0;
      const release = (b.capacityReserved && patch.capacityReserved === false ? b.participants : 0) + peerChanges.reduce((sum, other) => sum + (other.booking.capacityReserved && other.patch.capacityReserved === false ? other.booking.participants : 0), 0);
      const reserve = !b.capacityReserved && patch.capacityReserved === true ? b.participants : 0;
      if (reserve && weekKey && !b.weekStart) patch.weekStart = weekKey;
      if (release && current < release) throw fault('capacity-requires-reconciliation');
      if (release && weeklyRef && (weekly?.data()?.reconciled !== true || !Number.isInteger(weekly.data().currentRegistrations) || weekly.data().currentRegistrations < release)) throw fault('capacity-requires-reconciliation');
      const now = Timestamp.fromMillis(nowMs), revision = b.revision + 1, updated = { ...b, ...patch, revision, updatedAt: now };
      const held = booking => booking.capacityReserved && booking.status !== 'confirmed' ? booking.participants : 0;
      const confirmed = booking => booking.capacityReserved && booking.status === 'confirmed' ? booking.participants : 0;
      const heldDelta = held(updated) - held(b) + peerChanges.reduce((sum, other) => sum + held({ ...other.booking, ...other.patch }) - held(other.booking), 0);
      const confirmedDelta = confirmed(updated) - confirmed(b) + peerChanges.reduce((sum, other) => sum + confirmed({ ...other.booking, ...other.patch }) - confirmed(other.booking), 0);
      let weeklyPatch;
      // Unreserved bookings never touch the weekly counter (cancel, expire, review).
      if (weeklyRef && (release || reserve || heldDelta || confirmedDelta)) {
        const counter = assertWeeklyCounter(weekly?.data());
        weeklyPatch = { currentRegistrations: counter.currentRegistrations - release + reserve, heldParticipants: counter.heldParticipants + heldDelta, confirmedParticipants: counter.confirmedParticipants + confirmedDelta, updatedAt: now };
        assertWeeklyCounter({ ...counter, ...weeklyPatch });
      }
      // All reads above; no Firestore reads after the first write.
      if (deliveryRef) {
        const record = { bookingId: id, event, ...(providerTransaction ? { providerTransaction } : {}), ...(paymentAttempt ? { paymentAttempt } : {}), updatedAt: now };
        if (delivery?.exists) tx.update(deliveryRef, record);
        else tx.create(deliveryRef, { ...record, createdAt: now });
      }
      if (release || reserve) tx.set(tr, { date: b.tourDate, currentRegistrations: current - release + reserve, updatedAt: now }, { merge: true });
      if (weeklyPatch) tx.set(weeklyRef, weeklyPatch, { merge: true });
      for (const other of peerChanges) {
        const peerRevision = Number.isInteger(other.booking.revision) ? other.booking.revision + 1 : 1;
        tx.update(bookingRef(other.booking.bookingId), { ...other.patch, revision: peerRevision, updatedAt: now });
        tx.create(db.doc(`bookingAudit/${other.booking.bookingId}-${peerRevision}`), { bookingId: other.booking.bookingId, event: 'related-payment-captured', actor, capturedBookingId: id, fromStatus: other.booking.status, toStatus: other.patch.status || other.booking.status, createdAt: now });
        if (other.patch.status || other.patch.paymentStatus) jobs(tx, { ...other.booking, ...other.patch }, peerRevision, now);
      }
      tx.update(ref, { ...patch, revision, updatedAt: now });
      tx.create(db.doc(`bookingAudit/${id}-${revision}`), { bookingId: id, event, actor, fromStatus: b.status, toStatus: updated.status, createdAt: now });
      // Verified money for a full tour: keep the payment record and alert the owner.
      if (patch.paymentReviewReason === 'overbooked-at-payment') tx.create(db.doc(`adminNotices/${id}-${revision}`), { type: 'overbooked-at-payment', bookingId: id, tourDate: b.tourDate, participants: b.participants, totalPrice: b.totalPrice, paymentMethod: b.paymentMethod, capacityCheckCode: room.code, status: 'open', createdAt: now, updatedAt: now });
      if (capturedPeers.length) tx.create(db.doc(`adminNotices/${id}-${revision}`), { type: 'duplicate-payment-across-attempts', bookingId: id, relatedBookingIds: capturedPeers.map(other => other.bookingId), refundBookingId: id, totalPrice: b.totalPrice, status: 'open', createdAt: now, updatedAt: now });
      const legacyPeers = peerChanges.filter(other => other.patch.paymentReconciliationRequired);
      if (legacyPeers.length) tx.create(db.doc(`adminNotices/${id}-${revision}-legacy-siblings`), { type: 'legacy-payment-sibling-reconciliation', bookingId: id, relatedBookingIds: legacyPeers.map(other => other.booking.bookingId), status: 'open', createdAt: now, updatedAt: now });
      // First real confirmation only. Pending requests, browser return parameters,
      // late captures under review, repeated callbacks and cancellation never send.
      if (b.status !== 'confirmed' && updated.status === 'confirmed') enqueueConfirmedBookingWhatsApp(tx, db, updated, now);
      if (patch.status || patch.paymentStatus) jobs(tx, updated, revision, now);
      return updated;
    });
  }
  return { create, change, bookingRef, tourRef, assertNoCompletedPredecessor };
}
module.exports = { createBookingService, assertTourRoom };
