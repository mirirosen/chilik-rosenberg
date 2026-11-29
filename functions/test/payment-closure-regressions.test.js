'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { fixture, INPUT, KEY, CONFIG } = require('./helpers/offline-system');
const { identifiers } = require('../src/booking-core');
const { Timestamp } = require('./helpers/fake-db');
const { APPROVED_WEEK_POLICY, buildCalendarWeekSnapshots } = require('../src/weekly-availability');
const lookupConfig = { ...CONFIG, orderLookupVerified: true, orderFilterParameter: 'order_id' };
const reports = f => f.requests.filter(r => r.url.includes('report.tranzila.com'));

// Model a checkout already issued by the previous implementation. New code must
// also reconcile these records; refusing new replacements alone cannot fix them.
function legacyReplacement(f, originalId, key = 'f'.repeat(32), patch = {}) {
  const original = f.booking(originalId), id = identifiers('owner', key);
  f.db.data.set(`bookings/${id}`, { ...original, bookingId: id, revision: 1,
    status: 'payment_pending', paymentStatus: 'awaiting_payment', capacityReserved: false,
    paymentPredecessors: [originalId], holdExpiresAt: Timestamp.fromMillis(original.createdAt.toMillis() + 60 * 60000),
    ...patch });
  return id;
}

test('empty complete closure report cannot issue a replacement before a delayed capture becomes visible', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const originalId = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  // The provider reports no rows now; the capture appears after the replacement
  // request, reproducing the visibility race without a callback as a guard.
  const result = await f.call('createPayment', { body: INPUT, key: 'f'.repeat(32) });
  f.record(originalId);
  const capture = await f.call('tranzilaWebhook', { query: { id: originalId }, body: { index: 42 } });
  assert.equal(result.statusCode, 503);
  assert.equal(result.body.error, 'payment-verification-pending');
  assert.equal(result.body.paymentUrl, undefined);
  assert.equal(capture.statusCode, 200);
  assert.equal(f.booking(originalId).paymentStatus, 'pending_review');
  assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
  assert.equal([...f.db.data.keys()].filter(p => p.startsWith('bookings/')).length, 1);
});

test('late capture cancels an unpaid legacy replacement and links the real payment', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const originalId = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  const nextId = legacyReplacement(f, originalId);
  f.record(originalId);
  assert.equal((await f.call('tranzilaWebhook', { query: { id: originalId }, body: { index: 42 } })).statusCode, 200);
  assert.equal(f.booking(nextId).status, 'cancelled');
  assert.equal(f.booking(nextId).paymentCapturedBy, originalId);
  assert.ok(f.booking(originalId).relatedPaymentBookings.includes(nextId));
  assert.equal(f.booking(originalId).paymentStatus, 'pending_review');
  assert.equal(f.seats(), 0);
  assert.equal((await f.call('createPayment', { body: INPUT, key: 'f'.repeat(32) })).statusCode, 409);
  assert.equal((await f.call('createPayment', { body: { retryBookingId: nextId } })).statusCode, 409);
});

test('an unresolved legacy predecessor blocks even an already-created replacement checkout and retry', async () => {
  for (const retry of [false, true]) {
    const f = fixture({ paymentConfig: lookupConfig });
    const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
    f.advance(16 * 60000); await f.api.expirePaymentHolds();
    const nextId = legacyReplacement(f, id);
    if (retry) f.record(nextId, 43, { processor_response_code: '033' });
    const result = await f.call('createPayment', { body: retry ? { retryBookingId: nextId } : INPUT, key: 'f'.repeat(32) });
    assert.equal(result.statusCode, 503);
    assert.equal(result.body.error, 'payment-verification-pending');
    assert.equal(result.body.paymentUrl, undefined);
    assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
  }
});

test('two legacy captures in either callback order retain both receipts with an explicit linked refund case', async () => {
  for (const originalFirst of [true, false]) {
    const f = fixture({ paymentConfig: lookupConfig });
    const originalId = (await f.call('createPayment', { body: INPUT })).body.bookingId;
    f.advance(16 * 60000); await f.api.expirePaymentHolds();
    const nextId = legacyReplacement(f, originalId);
    f.record(originalId, 42); f.record(nextId, 43);
    const order = originalFirst ? [[originalId, 42], [nextId, 43]] : [[nextId, 43], [originalId, 42]];
    await Promise.all(order.map(async ([id, index]) => {
      assert.equal((await f.call('tranzilaWebhook', { query: { id }, body: { index } })).statusCode, 200);
    }));
    const duplicate = f.booking(order[1][0]), primary = f.booking(order[0][0]);
    assert.equal(duplicate.status, 'payment_review');
    assert.equal(duplicate.paymentStatus, 'pending_review');
    assert.equal(duplicate.refundStatus, 'manual_review_required');
    assert.equal(duplicate.paymentReviewReason, 'duplicate-payment-across-attempts');
    assert.ok(duplicate.relatedPaymentBookings.includes(primary.bookingId));
    assert.ok(primary.relatedPaymentBookings.includes(duplicate.bookingId));
    assert.equal(primary.additionalPaymentReview, true);
    const receipts = [...f.db.data.values()].filter(v => v.event === 'paid' && v.providerTransaction);
    assert.equal(receipts.length, 2);
    assert.equal(new Set(receipts.map(r => r.providerTransaction.transactionIndex)).size, 2);
    assert.equal(f.seats(), originalFirst ? 0 : 2);
    assert.ok([...f.db.data.entries()].some(([p, v]) => p.startsWith('adminNotices/') && v.type === 'duplicate-payment-across-attempts' && v.status === 'open'));
    const revision = duplicate.revision;
    await f.call('tranzilaWebhook', { query: { id: duplicate.bookingId }, body: { index: order[1][1] } });
    assert.equal(f.booking(duplicate.bookingId).revision, revision);
    assert.equal(f.seats(), originalFirst ? 0 : 2);
  }
});

test('late capture releases a superseded legacy hold from daily and weekly counters exactly once', async () => {
  const policy = { ...APPROVED_WEEK_POLICY, enabled: true }, week = '2026-10-04';
  const f = fixture({ paymentConfig: lookupConfig, weeklyPolicy: policy });
  const now = Date.parse('2026-10-01T10:00:00Z');
  f.db.data.set(`bookingWeeks/${week}`, { reconciled: true, currentRegistrations: 0, heldParticipants: 0, confirmedParticipants: 0 });
  f.db.data.set(`calendarAvailability/${week}`, buildCalendarWeekSnapshots([], { policy, fromDate: week, toDate: '2026-10-18', complete: true, nowMs: now })[week]);
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  await f.bookings.change(id, 'cancel', 'admin');
  const nextId = legacyReplacement(f, id, 'f'.repeat(32), { capacityReserved: true });
  f.db.data.set(f.bookings.tourRef(INPUT.tourDate).path, { currentRegistrations: 2 });
  f.db.data.set(`bookingWeeks/${week}`, { reconciled: true, currentRegistrations: 2, heldParticipants: 2, confirmedParticipants: 0 });
  f.record(id);
  for (let i = 0; i < 2; i++) {
    assert.equal((await f.call('tranzilaWebhook', { query: { id }, body: { index: 42 } })).statusCode, 200);
    assert.equal(f.seats(), 0);
    const counter = f.db.data.get(`bookingWeeks/${week}`);
    assert.equal(counter.currentRegistrations, 0); assert.equal(counter.heldParticipants, 0); assert.equal(counter.confirmedParticipants, 0);
  }
  assert.equal(f.booking(nextId).capacityReserved, false);
  assert.equal(f.booking(id).paymentStatus, 'pending_review');
});

test('closure can discover a capture after all ten retry lookups were spent', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  for (let i = 0; i < 10; i++) assert.equal((await f.call('createPayment', { body: { retryBookingId: id } })).statusCode, 503);
  assert.equal(f.booking(id).paymentLookups, 10);
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  f.record(id);
  const result = await f.call('paymentStatus', { method: 'GET', query: { id } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.paymentStatus, 'pending_review');
  assert.equal(f.booking(id).paymentLookups, 10);
  assert.ok(reports(f).length > 10);
});

test('closure checks are rate limited but recover after cooldown, across all three entry points', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  for (let i = 0; i < 20; i++) {
    const result = i % 3 === 0
      ? await f.call('paymentStatus', { method: 'GET', query: { id } })
      : await f.call('createPayment', { body: INPUT, key: i % 3 === 1 ? KEY : 'f'.repeat(32) });
    assert.equal(result.statusCode, 503);
    assert.equal(result.body.replacementAllowed, undefined);
  }
  assert.equal(reports(f).length, 1);
  f.advance(60000); f.record(id);
  assert.equal((await f.call('paymentStatus', { method: 'GET', query: { id } })).body.paymentStatus, 'pending_review');
  assert.equal(reports(f).length, 3); // discovery plus independent receipt
});

test('closure hourly budget and concurrent claims cap provider work and recover without resetting retry counters', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  const statuses = await Promise.all(Array.from({ length: 12 }, () => f.call('paymentStatus', { method: 'GET', query: { id } })));
  assert.ok(statuses.every(response => response.statusCode === 503));
  assert.equal(reports(f).length, 1);
  for (let i = 1; i < 10; i++) {
    f.advance(60000);
    assert.equal((await f.call('paymentStatus', { method: 'GET', query: { id } })).statusCode, 503);
  }
  f.advance(60000); f.record(id);
  assert.equal((await f.call('paymentStatus', { method: 'GET', query: { id } })).statusCode, 503);
  assert.equal(reports(f).length, 10);
  f.advance(50 * 60000);
  assert.equal((await f.call('paymentStatus', { method: 'GET', query: { id } })).body.paymentStatus, 'pending_review');
  assert.equal(reports(f).length, 12);
});

test('49-hour report can recover a real capture rather than permanently failing the lookup window', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(49 * 3600000); await f.api.expirePaymentHolds(); f.record(id);
  const result = await f.call('createPayment', { body: INPUT, key: 'f'.repeat(32) });
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.error, 'payment-already-completed');
  assert.equal(f.booking(id).paymentStatus, 'pending_review');
  assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
});

test('49-hour closure status retains every capture in one report and flags the duplicate', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(49 * 3600000); await f.api.expirePaymentHolds();
  f.record(id, 42); f.record(id, 43);
  const result = await f.call('paymentStatus', { method: 'GET', query: { id } });
  assert.equal(result.statusCode, 200);
  const receipts = [...f.db.data.values()].filter(v => v.bookingId === id && v.event === 'paid' && v.providerTransaction);
  assert.deepEqual(receipts.map(r => r.providerTransaction.transactionIndex).sort(), ['42', '43']);
  assert.equal(result.body.paymentStatus, 'pending_review');
  assert.equal(result.body.additionalPaymentReview, true);
  assert.equal(f.booking(id).paymentReviewReason, 'multiple-approved-transactions');
  assert.equal(reports(f).length, 3); // One discovery, two independently bound receipts.
  assert.equal(f.booking(id).closureLookups, 1);
  assert.equal(f.seats(), 0);
  const revision = f.booking(id).revision;
  await f.call('paymentStatus', { method: 'GET', query: { id } });
  assert.equal(reports(f).length, 3);
  assert.equal(f.booking(id).revision, revision);
});

test('paid legacy replacement does not block 49-hour original capture discovery through status or resubmission', async () => {
  for (const entry of ['status', 'resubmission']) {
    const f = fixture({ paymentConfig: lookupConfig });
    const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
    f.advance(16 * 60000); await f.api.expirePaymentHolds();
    const nextId = legacyReplacement(f, id);
    f.record(nextId, 43);
    assert.equal((await f.call('tranzilaWebhook', { query: { id: nextId }, body: { index: 43 } })).statusCode, 200);
    assert.equal(f.booking(nextId).paymentStatus, 'paid');
    f.advance(49 * 3600000 - 16 * 60000);
    f.record(id, 42);
    const before = reports(f).length;
    const result = entry === 'status'
      ? await f.call('paymentStatus', { method: 'GET', query: { id } })
      : await f.call('createPayment', { body: INPUT });
    assert.equal(result.statusCode, entry === 'status' ? 200 : 409);
    if (entry === 'status') assert.equal(result.body.additionalPaymentReview, true);
    else assert.equal(result.body.error, 'payment-already-completed');
    assert.equal(reports(f).length - before, 2);
    assert.equal(f.booking(id).closureLookups, 1);
    assert.equal(f.booking(id).paymentStatus, 'pending_review');
    assert.equal(f.booking(id).refundStatus, 'manual_review_required');
    assert.equal(f.booking(id).paymentReviewReason, 'duplicate-payment-across-attempts');
    assert.ok(f.booking(id).relatedPaymentBookings.includes(nextId));
    assert.ok(f.booking(nextId).relatedPaymentBookings.includes(id));
    assert.equal(f.booking(nextId).additionalPaymentReview, true);
    const receipts = [...f.db.data.values()].filter(v => v.event === 'paid' && v.providerTransaction);
    assert.deepEqual(receipts.map(r => r.providerTransaction.transactionIndex).sort(), ['42', '43']);
    assert.ok([...f.db.data.entries()].some(([p, v]) => p.startsWith('adminNotices/') && v.type === 'duplicate-payment-across-attempts' && v.bookingId === id && v.status === 'open'));
    assert.equal((await f.call('createPayment', { body: INPUT, key: 'a'.repeat(32) })).statusCode, 409);
    assert.equal((await f.call('createPayment', { body: { retryBookingId: nextId } })).statusCode, 409);
    assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
    assert.equal(f.seats(), 2);
  }
});

test('49-hour independently closed attempt that never issued a checkout permits a new key', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  f.failHandshake();
  assert.equal((await f.call('createPayment', { body: INPUT })).statusCode, 503);
  const first = [...f.db.data.values()].find(b => b.bookingId && b.requestFingerprint), id = first.bookingId;
  assert.equal(first.paymentStatus, 'failed');
  assert.equal(first.paymentUrl, undefined); assert.equal(first.paymentTerminal, undefined);
  f.failHandshake(false);
  f.advance(49 * 3600000);
  const status = await f.call('paymentStatus', { method: 'GET', query: { id } });
  assert.equal(status.body.replacementAllowed, true);
  const next = await f.call('createPayment', { body: INPUT, key: 'f'.repeat(32) });
  assert.equal(next.statusCode, 201); assert.notEqual(next.body.bookingId, id);
});

const paidIndexes = (f, id) => [...f.db.data.values()]
  .filter(v => v.bookingId === id && v.event === 'paid' && v.providerTransaction)
  .map(v => v.providerTransaction.transactionIndex).sort();

test('partial closure drain retains later captures and recovers after payment through status and either resubmission key', async () => {
  for (const entry of ['status', 'original-key', 'new-key']) {
    const f = fixture({ paymentConfig: lookupConfig });
    const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
    f.advance(49 * 3600000); await f.api.expirePaymentHolds();
    f.record(id, 42); f.record(id, 43, { cancelfdid: 1 }); f.record(id, 44);
    const first = await f.call('paymentStatus', { method: 'GET', query: { id } });
    assert.equal(first.statusCode, 503);
    assert.deepEqual(paidIndexes(f, id), ['42', '44']);
    assert.equal(f.booking(id).additionalPaymentReview, true);
    assert.equal(f.booking(id).closureDrainIncomplete, true);
    f.record(id, 43); f.advance(60000);
    const result = entry === 'status'
      ? await f.call('paymentStatus', { method: 'GET', query: { id } })
      : await f.call('createPayment', { body: INPUT, key: entry === 'original-key' ? KEY : 'f'.repeat(32) });
    assert.equal(result.statusCode, entry === 'status' ? 200 : 409);
    if (entry !== 'status') assert.equal(result.body.error, 'payment-already-completed');
    assert.deepEqual(paidIndexes(f, id), ['42', '43', '44']);
    assert.equal(f.booking(id).closureDrainIncomplete, false);
    assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
  }
});

test('retry drains both captures before returning the final duplicate-review state', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.record(id, 41, { processor_response_code: '033' }); f.record(id, 42); f.record(id, 43);
  const result = await f.call('createPayment', { body: { retryBookingId: id } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.applied, true);
  assert.deepEqual(paidIndexes(f, id), ['42', '43']);
  assert.equal(f.booking(id).additionalPaymentReview, true);
  assert.equal(f.booking(id).paymentReviewReason, 'multiple-approved-transactions');
  assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
});

test('retry keeps processing after an unverifiable row and status recovers it while already paid and still open', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.record(id, 41, { amount: 1 }); f.record(id, 42); f.record(id, 43);
  assert.equal((await f.call('createPayment', { body: { retryBookingId: id } })).statusCode, 503);
  assert.deepEqual(paidIndexes(f, id), ['42', '43']);
  assert.equal(f.booking(id).closureDrainIncomplete, true);
  f.record(id, 41); f.advance(60000);
  const result = await f.call('paymentStatus', { method: 'GET', query: { id } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.additionalPaymentReview, true);
  assert.deepEqual(paidIndexes(f, id), ['41', '42', '43']);
  assert.equal(f.booking(id).closureDrainIncomplete, false);
});

test('delivered checkout stays verification-pending after expiry and empty complete reports never authorize replacement', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(49 * 3600000); await f.api.expirePaymentHolds();
  for (const entry of ['status', 'original-key', 'new-key']) {
    const result = entry === 'status'
      ? await f.call('paymentStatus', { method: 'GET', query: { id } })
      : await f.call('createPayment', { body: INPUT, key: entry === 'original-key' ? KEY : 'f'.repeat(32) });
    assert.equal(result.statusCode, 503);
    assert.equal(result.body.error, 'payment-verification-pending');
    assert.equal(result.body.replacementAllowed, undefined);
    assert.equal(result.body.paymentUrl, undefined);
    f.advance(60000);
  }
  assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
});

test('closure lifetime cap survives hourly resets and still accepts a later webhook capture', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  for (let i = 0; i < 30; i++) {
    assert.equal((await f.call('paymentStatus', { method: 'GET', query: { id } })).statusCode, 503);
    f.advance(3600000);
  }
  const before = reports(f).length;
  for (let i = 0; i < 3; i++) {
    assert.equal((await f.call('paymentStatus', { method: 'GET', query: { id } })).statusCode, 503);
    f.advance(24 * 3600000);
  }
  assert.equal(reports(f).length, before);
  f.record(id);
  assert.equal((await f.call('tranzilaWebhook', { query: { id }, body: { index: 42 } })).statusCode, 200);
  assert.deepEqual(paidIndexes(f, id), ['42']);
  assert.equal((await f.call('paymentStatus', { method: 'GET', query: { id } })).body.paymentStatus, 'pending_review');
});

test('legacy unpaid sibling is linked and flagged without aborting the real capture or changing its unknown hold', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  const sibling = legacyReplacement(f, id, 'f'.repeat(32), { schemaVersion: 1, capacityReserved: true });
  f.db.data.set(f.bookings.tourRef(INPUT.tourDate).path, { currentRegistrations: 2 });
  f.record(id);
  assert.equal((await f.call('tranzilaWebhook', { query: { id }, body: { index: 42 } })).statusCode, 200);
  assert.deepEqual(paidIndexes(f, id), ['42']);
  assert.ok(f.booking(id).relatedPaymentBookings.includes(sibling));
  assert.ok(f.booking(sibling).relatedPaymentBookings.includes(id));
  assert.equal(f.booking(sibling).paymentCapturedBy, id);
  assert.equal(f.booking(sibling).paymentReconciliationRequired, true);
  assert.equal(f.booking(sibling).capacityReserved, true);
  assert.equal(f.booking(sibling).paymentUrl, null);
  assert.ok([...f.db.data.entries()].some(([p, v]) => p.startsWith('adminNotices/') && v.type === 'legacy-payment-sibling-reconciliation' && v.relatedBookingIds.includes(sibling)));
  assert.equal((await f.call('createPayment', { body: INPUT, key: 'f'.repeat(32) })).statusCode, 409);
});
