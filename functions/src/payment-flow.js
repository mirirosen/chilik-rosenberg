'use strict';
const crypto = require('crypto');
const { viaProvider, identifiers, paymentCompleted, closedUnpaid } = require('./booking-core');
const failure = code => Object.assign(new Error(code), { status: 409 });
const pendingVerification = () => Object.assign(new Error('payment-verification-pending'), { status: 503 });
const MAX_PAYMENT_RETRIES = 5;
const MAX_PAYMENT_LOOKUPS = 10;
const CLOSURE_LOOKUP_COOLDOWN_MS = 60000;
const CLOSURE_LOOKUP_WINDOW_MS = 3600000;
const MAX_CLOSURE_LOOKUPS = 10;
const MAX_CLOSURE_LIFETIME_LOOKUPS = 30;
function createPaymentFlow({ db, bookings, Timestamp, provider, urlsFor, clock = Date.now }) {
  function reportIndexes(discovery) {
    const indexes = discovery?.transactionIndexes;
    if (discovery?.complete !== true || !Array.isArray(indexes) || indexes.length > 20 || new Set(indexes).size !== indexes.length || !indexes.every(index => Number.isSafeInteger(index) && index > 0 && index < 1e12)) throw pendingVerification();
    return indexes;
  }
  async function drainReport(booking, indexes) {
    const ref = bookings.bookingRef(booking.bookingId);
    // Save references before the first receipt commits. A crash or a partial
    // verification failure must remain recoverable even after payment completes.
    await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      const outstanding = [...new Set([...(current.closurePendingIndexes || []), ...indexes])];
      tx.update(ref, { closurePendingIndexes: outstanding, closureDrainIncomplete: outstanding.length > 0 });
    });
    const resolved = new Set();
    for (const transactionIndex of indexes) {
      try {
        const receipt = await provider.verifyTransaction({ booking, transactionIndex });
        if (receipt?.verified !== true || !['paid', 'decline'].includes(receipt.event)) continue;
        await bookings.change(booking.bookingId, receipt.event, 'provider:tranzila', receipt, clock());
        resolved.add(transactionIndex);
      } catch {
        // Each row is independent. Retain successes and keep unresolved indexes
        // for bounded request-path recovery, including failures applying a receipt.
      }
    }
    const b = await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      const outstanding = (current.closurePendingIndexes || []).filter(index => !resolved.has(index));
      const patch = { closurePendingIndexes: outstanding, closureDrainIncomplete: outstanding.length > 0 };
      tx.update(ref, patch);
      return { ...current, ...patch };
    });
    if (b.closureDrainIncomplete) throw pendingVerification();
    return b;
  }
  async function assertSafePredecessors(tx, booking) {
    const previous = await bookings.assertNoCompletedPredecessor(tx, booking);
    // Also guard replays/retries of replacements left by older versions. An
    // existing replacement record is not proof its delivered predecessor closed.
    if (previous.some(b => !closedUnpaid(b) || b.paymentUrl || b.paymentTerminal)) throw pendingVerification();
  }
  async function verifyClosure(uid, bookingId) {
    const ref = bookings.bookingRef(bookingId), snap = await ref.get();
    if (!snap.exists || snap.data().ownerUid !== uid || !viaProvider(snap.data())) throw failure('not-found');
    let b = snap.data();
    if (paymentCompleted(b) && !b.closureDrainIncomplete) return b;
    // A paid sibling blocks another checkout, but must not hide this attempt's
    // late capture. Discovery uses the same bounded budget and receipt binding.
    if (!b.closureDrainIncomplete && !closedUnpaid(b) && !(b.status === 'payment_pending' && b.holdExpiresAt?.toMillis() <= clock())) throw pendingVerification();
    if (b.paymentStatus !== 'failed' && b.initiationLeaseUntil?.toMillis() > clock()) throw pendingVerification();
    // A failed handshake with no delivered URL cannot have charged the customer.
    // A checkout that was delivered always needs its independently bound report.
    if (!b.paymentTerminal) {
      if (b.paymentUrl || b.paymentStatus === 'awaiting_payment') throw pendingVerification();
    } else {
      if (!provider.findTransactionIndexes || !provider.verifyTransaction || !lookupReady()) throw pendingVerification();
      b = await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (paymentCompleted(current) && !current.closureDrainIncomplete) throw failure('payment-already-completed');
        const nowMs = clock(), windowStart = current.closureLookupWindowAt?.toMillis();
        const inWindow = Number.isFinite(windowStart) && nowMs - windowStart < CLOSURE_LOOKUP_WINDOW_MS;
        const count = inWindow ? current.closureLookups || 0 : 0;
        const total = current.closureLookupTotal ?? current.closureLookups ?? 0;
        if ((!current.closureDrainIncomplete && !closedUnpaid(current) && !(current.status === 'payment_pending' && current.holdExpiresAt?.toMillis() <= nowMs)) || current.initiationLeaseUntil?.toMillis() > nowMs || current.closureLookupNextAt?.toMillis() > nowMs || count >= MAX_CLOSURE_LOOKUPS || total >= MAX_CLOSURE_LIFETIME_LOOKUPS) throw pendingVerification();
        // Independent of retry's lifetime limit. Failed/empty checks consume a
        // slot too. Recovery of saved indexes shares the cooldown/hour/lifetime
        // limits, so unresolved rows cannot create an unlimited query path.
        tx.update(ref, { closureLookups: count + 1, closureLookupTotal: total + 1, closureLookupWindowAt: Timestamp.fromMillis(inWindow ? windowStart : nowMs), closureLookupNextAt: Timestamp.fromMillis(nowMs + CLOSURE_LOOKUP_COOLDOWN_MS) });
        return current;
      });
      let indexes = b.closurePendingIndexes?.slice(0, 20);
      if (!indexes?.length) {
        try { indexes = reportIndexes(await provider.findTransactionIndexes({ booking: b, nowMs: clock() })); }
        catch { throw pendingVerification(); }
      }
      b = await drainReport(b, indexes);
      // Drain the report before returning: later captures need their own ledger
      // entries and duplicate review even after the first completes the payment.
      if (paymentCompleted(b)) return b;
      await db.runTransaction(tx => bookings.assertNoCompletedPredecessor(tx, b));
      // `complete` proves pagination only. Neither an empty report nor declines
      // revoke a delivered hosted checkout or rule out an unreported capture.
      // This adapter has no independently verified close/void/finality API;
      // retain the key until a real capture can be applied or resolved manually.
      throw pendingVerification();
    }
    // Only a checkout never issued to the customer is independently safe here.
    await db.runTransaction(tx => bookings.assertNoCompletedPredecessor(tx, b));
    if (!closedUnpaid(b)) await bookings.change(bookingId, 'expire', 'system:expiry', null, clock());
    return db.runTransaction(async tx => {
      b = (await tx.get(ref)).data();
      if (!paymentCompleted(b) && !closedUnpaid(b)) throw pendingVerification();
      return b;
    });
  }
  async function status(booking) {
    const b = await verifyClosure(booking.ownerUid, booking.bookingId);
    return { ...b, ...(closedUnpaid(b) ? { replacementAllowed: true } : {}) };
  }
  async function create(uid, key, input) {
    // Bit goes through the same Tranzila checkout only when its flag and verified
    // allowlist are on; otherwise it is rejected before anything is created.
    // Every other method keeps the card flow exactly as before.
    const bit = input?.paymentMethod === 'bit';
    if (bit && provider.bitReady?.() !== true) throw failure('invalid-payment-method');
    provider.assertReady(); // Configuration failure creates nothing. No seat is held until payment.
    urlsFor.assertReady?.();
    const data = { ...input, paymentMethod: bit ? 'bit' : 'credit' };
    let booking;
    try { booking = await bookings.create(uid, key, data, clock(), { providerCheckout: true }); }
    catch (error) {
      if (error.drainBookingIds?.length) {
        for (const id of error.drainBookingIds) await verifyClosure(uid, id);
        throw error;
      }
      if (error.predecessorIds) {
        const verifiedPredecessors = {};
        for (const id of error.predecessorIds) {
          const previous = await verifyClosure(uid, id);
          if (paymentCompleted(previous)) throw failure('payment-already-completed');
          verifiedPredecessors[id] = previous.revision;
        }
        booking = await bookings.create(uid, key, data, clock(), { providerCheckout: true, verifiedPredecessors });
      } else if (error.message === 'booking-closed') {
        const previous = await verifyClosure(uid, identifiers(uid, key));
        if (paymentCompleted(previous)) throw failure('payment-already-completed');
        throw Object.assign(failure('booking-closed'), { replacementAllowed: true });
      } else throw error;
    }
    if (booking.closureDrainIncomplete) await verifyClosure(uid, booking.bookingId);
    if (!paymentCompleted(booking) && booking.holdExpiresAt?.toMillis() <= clock()) {
      const previous = await verifyClosure(uid, booking.bookingId);
      if (paymentCompleted(previous)) throw failure('payment-already-completed');
      throw Object.assign(failure('booking-closed'), { replacementAllowed: true });
    }
    const ref = bookings.bookingRef(booking.bookingId), lease = crypto.randomUUID();
    const state = await db.runTransaction(async tx => {
      const snap = await tx.get(ref), b = snap.data();
      await assertSafePredecessors(tx, b);
      // A replay after a capture must never be mistaken for an expired attempt
      // that the browser may replace with a new idempotency key.
      if (['paid', 'pending_review'].includes(b.paymentStatus) || b.status === 'payment_review') throw failure('payment-already-completed');
      if (b.status !== 'payment_pending' || b.holdExpiresAt.toMillis() <= clock() || !['creating', 'awaiting_payment'].includes(b.paymentStatus)) throw failure('booking-closed');
      if (b.paymentStatus === 'awaiting_payment' && b.paymentUrl) return b;
      if (b.initiationLeaseUntil?.toMillis() > clock()) throw failure('payment-initiation-in-progress');
      tx.update(ref, { initiationLease: lease, initiationLeaseUntil: Timestamp.fromMillis(clock() + 120000) });
      return null;
    });
    if (state) return { bookingId: booking.bookingId, paymentUrl: state.paymentUrl, reused: true };
    try {
      const checkout = await provider.createCheckout({ booking, urls: urlsFor(booking.bookingId) });
      await db.runTransaction(async tx => {
        const b = (await tx.get(ref)).data();
        await assertSafePredecessors(tx, b);
        if (b.initiationLease !== lease || b.paymentStatus !== 'creating' || b.status !== 'payment_pending' || b.holdExpiresAt.toMillis() <= clock()) throw failure('booking-closed');
        const terminal = checkout.paymentTerminal;
        const jobRef = /^[a-zA-Z0-9_-]+$/.test(terminal || '') ? db.doc(`paymentReconciliation/${booking.bookingId}`) : null;
        const job = jobRef ? await tx.get(jobRef) : null;
        if (job?.exists && job.data().paymentTerminal !== terminal) throw failure('booking-closed');
        const now = Timestamp.fromMillis(clock());
        tx.update(ref, { paymentUrl: checkout.paymentUrl, ...(jobRef ? { paymentTerminal: terminal } : {}), paymentStatus: 'awaiting_payment', initiationLease: null, initiationLeaseUntil: null, updatedAt: now });
        if (jobRef && !job.exists) tx.create(jobRef, { bookingId: booking.bookingId, paymentTerminal: terminal, status: 'pending', attempts: 0, nextAttemptAt: now, monitorUntil: Timestamp.fromMillis(clock() + 24 * 3600000), createdAt: now, updatedAt: now });
      });
      return { bookingId: booking.bookingId, paymentUrl: checkout.paymentUrl };
    } catch (error) {
      // No URL was delivered; handshake alone is not a charge. A failed/uncertain
      // initiation closes the booking (and releases a legacy hold). The browser
      // keeps its key on this error until a later request confirms the closure.
      await bookings.change(booking.bookingId, 'initiation_failed', 'system:initiation', null, clock(), { initiationLease: lease });
      throw error;
    }
  }
  // A declined card returns the customer while the booking is still awaiting_payment.
  // The owner may open a fresh checkout for the SAME booking right away instead of
  // waiting for the 15-minute window to expire. Payment rules are unchanged: no seat
  // is held, 'paid' still comes only from a verified provider receipt, and a second
  // capture for one booking is still routed to review by change(). The retry needs
  // the verified order lookup: without it (or without a bound terminal) it is
  // refused with payment-verification-pending. An existing verified capture is
  // applied instead of opening another checkout. A new checkout opens only when
  // the lookup returned at least one row and every row is a definite decline
  // (successful report, non-000 processor response). An empty lookup (the report
  // may lag a capture made seconds earlier) and any transport, report or
  // verification error refuse the retry. Lookups are capped per booking so a
  // looping client cannot drive unbounded provider report calls.
  async function retry(uid, bookingId) {
    provider.assertReady();
    urlsFor.assertReady?.();
    if (!/^BK-[a-f0-9]{24}$/.test(bookingId || '')) throw Object.assign(new Error('invalid-booking-reference'), { status: 400 });
    const ref = bookings.bookingRef(bookingId), snap = await ref.get();
    if (!snap.exists || snap.data().ownerUid !== uid || !viaProvider(snap.data())) throw Object.assign(new Error('not-found'), { status: 404 });
    const open = b => b.status === 'payment_pending' && b.paymentStatus === 'awaiting_payment' && b.holdExpiresAt?.toMillis() > clock();
    let b = snap.data();
    if (b.closureDrainIncomplete) {
      b = await verifyClosure(uid, bookingId);
      if (paymentCompleted(b)) return { bookingId, status: b.status, paymentStatus: b.paymentStatus, applied: true };
    }
    await db.runTransaction(tx => assertSafePredecessors(tx, b));
    if (!open(b)) throw failure('booking-closed');
    if ((b.paymentRetries || 0) >= MAX_PAYMENT_RETRIES) throw failure('payment-retry-limit');
    const pending = () => Object.assign(new Error('payment-verification-pending'), { status: 503 });
    if (!b.paymentTerminal || !provider.findTransactionIndexes || !lookupReady()) throw pending();
    await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      await assertSafePredecessors(tx, current);
      if (!open(current)) throw failure('booking-closed');
      if ((current.paymentLookups || 0) >= MAX_PAYMENT_LOOKUPS) throw failure('payment-retry-limit');
      tx.update(ref, { paymentLookups: (current.paymentLookups || 0) + 1 });
    });
    let discovery;
    try { discovery = await provider.findTransactionIndexes({ booking: b, nowMs: clock() }); }
    catch { throw pending(); }
    const indexes = reportIndexes(discovery);
    b = await drainReport(b, indexes);
    if (paymentCompleted(b)) return { bookingId, status: b.status, paymentStatus: b.paymentStatus, applied: true };
    if (!indexes.length) throw pending();
    const lease = crypto.randomUUID();
    await db.runTransaction(async tx => {
      const current = (await tx.get(ref)).data();
      await assertSafePredecessors(tx, current);
      if (!open(current)) throw failure('booking-closed');
      if (current.initiationLeaseUntil?.toMillis() > clock()) throw failure('payment-initiation-in-progress');
      tx.update(ref, { initiationLease: lease, initiationLeaseUntil: Timestamp.fromMillis(clock() + 120000) });
    });
    let checkout;
    try { checkout = await provider.createCheckout({ booking: b, urls: urlsFor(bookingId) }); }
    catch (error) {
      // The previous checkout stays as it was; only the retry lease is released.
      await db.runTransaction(async tx => {
        if ((await tx.get(ref)).data().initiationLease === lease) tx.update(ref, { initiationLease: null, initiationLeaseUntil: null });
      });
      throw error;
    }
    await db.runTransaction(async tx => {
      b = (await tx.get(ref)).data();
      await assertSafePredecessors(tx, b);
      if (b.initiationLease !== lease || !open(b) || (b.paymentTerminal && b.paymentTerminal !== checkout.paymentTerminal)) throw failure('booking-closed');
      const now = clock();
      // A new checkout window for the same unreserved booking (no seat is held).
      tx.update(ref, { paymentUrl: checkout.paymentUrl, paymentRetries: (b.paymentRetries || 0) + 1, holdExpiresAt: Timestamp.fromMillis(now + 15 * 60000), initiationLease: null, initiationLeaseUntil: null, updatedAt: Timestamp.fromMillis(now) });
    });
    return { bookingId, paymentUrl: checkout.paymentUrl, retried: true };
  }
  function lookupReady() {
    if (!provider.assertLookupReady) return false;
    try { provider.assertLookupReady(); return true; } catch { return false; }
  }
  async function notify({ bookingId, transactionIndex }) {
    provider.assertReady();
    if (!/^BK-[a-f0-9]{24}$/.test(bookingId || '') || !/^\d{1,12}$/.test(String(transactionIndex || ''))) throw failure('invalid-provider-reference');
    const snap = await bookings.bookingRef(bookingId).get();
    if (!snap.exists || !viaProvider(snap.data())) throw failure('not-found');
    // Browser notification only points to a report. No response, amount, nonce,
    // status or customer data from the callback can establish a receipt.
    const receipt = await provider.verifyTransaction({ booking: snap.data(), transactionIndex });
    if (receipt?.verified !== true || !['paid', 'decline'].includes(receipt.event)) throw Object.assign(new Error('provider-verification-pending'), { code: 'provider-verification-pending', status: 503 });
    return bookings.change(bookingId, receipt.event, 'provider:tranzila', receipt, clock());
  }
  return { create, retry, notify, status };
}
module.exports = { createPaymentFlow };
