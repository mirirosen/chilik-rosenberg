'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { fakeDb, Timestamp } = require('./helpers/fake-db');
const { createBookingService } = require('../src/booking-service');
const { createPaymentFlow } = require('../src/payment-flow');
const NOW = Date.parse('2026-10-01T10:00:00Z');
const input = { name: 'Test', phone: '0501234567', email: 'a@example.com', participants: 2, tourDate: '2026-10-08', dateOfBirth: '1990-01-01', agreeToTerms: true };
function setup(provider) { const db = fakeDb(), old = db.doc; db.doc = p => ({ ...old(p), async get() { const v = db.data.get(p); return { exists: !!v, data: () => v }; } }); const bookings = createBookingService(db, Timestamp); const flow = createPaymentFlow({ db, bookings, Timestamp, provider, urlsFor: id => ({ id }), clock: () => NOW }); return { db, bookings, flow }; }
test('unconfigured payment adapter does not create booking/hold', async () => {
  const { db, flow } = setup({ assertReady() { throw new Error('disabled'); } });
  await assert.rejects(flow.create('u', 'a'.repeat(32), input), /disabled/); assert.equal(db.data.size, 0);
});
test('concurrent initiation leases prevent multiple checkout URLs; retry reuses active URL', async () => {
  let calls = 0;
  const { db, flow } = setup({ assertReady() {}, async createCheckout() { calls++; return { paymentUrl: 'https://directng.tranzila.com/test/' }; } });
  const results = await Promise.allSettled([flow.create('u', 'a'.repeat(32), input), flow.create('u', 'a'.repeat(32), input)]);
  assert.ok(results.some(r => r.status === 'fulfilled')); assert.equal(calls, 1);
  const reused = await flow.create('u', 'a'.repeat(32), input); assert.equal(reused.reused, true);
  assert.equal([...db.data.keys()].filter(k => k.startsWith('bookings/')).length, 1);
});
test('handshake failure closes the booking without touching seats, closed key cannot reopen checkout', async () => {
  const { db, bookings, flow } = setup({ assertReady() {}, async createCheckout() { throw new Error('provider-unavailable'); } });
  await assert.rejects(flow.create('u', 'a'.repeat(32), input), /provider-unavailable/);
  assert.equal(db.data.get(bookings.tourRef(input.tourDate).path)?.currentRegistrations ?? 0, 0);
  const closed = [...db.data.entries()].find(([k]) => k.startsWith('bookings/'))[1];
  assert.equal(closed.status, 'cancelled'); assert.equal(closed.paymentStatus, 'failed'); assert.equal(closed.capacityReserved, false);
  await assert.rejects(flow.create('u', 'a'.repeat(32), input), /booking-closed/);
});
test('notification uses only independent provider receipt, not browser approved/amount fields', async () => {
  let approved = false;
  const { flow, bookings } = setup({ assertReady() {}, async createCheckout() { return { paymentUrl: 'https://directng.tranzila.com/test/' }; }, async verifyTransaction({ booking }) { if (!approved) throw new Error('provider-verification-pending'); return { verified: true, bookingId: booking.bookingId, transactionKey: 't:1', amount: 500, currency: 'ILS', event: 'paid' }; } });
  const b = await flow.create('u', 'a'.repeat(32), input);
  await assert.rejects(flow.notify({ bookingId: b.bookingId, transactionIndex: 1, Response: '000', sum: 500 }), /verification-pending/);
  assert.equal((await bookings.bookingRef(b.bookingId).get()).data().paymentStatus, 'awaiting_payment');
  approved = true; const paid = await flow.notify({ bookingId: b.bookingId, transactionIndex: 1 }); assert.equal(paid.paymentStatus, 'paid');
});

test('stale initiator cannot cancel checkout issued under a newer lease', async () => {
  const db = fakeDb(), bookings = createBookingService(db, Timestamp);
  let now = NOW, calls = 0, resumeFirst, started;
  const firstStarted = new Promise(resolve => { started = resolve; });
  const provider = { assertReady() {}, async createCheckout() {
    calls++;
    if (calls === 1) { started(); await new Promise(resolve => { resumeFirst = resolve; }); }
    return { paymentUrl: `https://directng.tranzila.com/test/?attempt=${calls}` };
  } };
  const flow = createPaymentFlow({ db, bookings, Timestamp, provider, urlsFor: () => ({}), clock: () => now });
  const stale = flow.create('u', 'a'.repeat(32), input).catch(error => error);
  await firstStarted; now += 121000;
  const active = await flow.create('u', 'a'.repeat(32), input);
  resumeFirst(); assert.match((await stale).message, /booking-closed/);
  const saved = db.data.get(bookings.bookingRef(active.bookingId).path);
  assert.equal(saved.paymentStatus, 'awaiting_payment'); assert.equal(saved.status, 'payment_pending');
  // An open checkout holds no seat; seats are reserved only by a verified capture.
  assert.equal(saved.capacityReserved, false);
  assert.equal(db.data.get(bookings.tourRef(input.tourDate).path)?.currentRegistrations ?? 0, 0);
});

test('delivered checkouts cannot authorize rotation from complete reports, declines or unknown reports', async () => {
  const cases = [
    [{}, false], // Complete pagination is not settlement finality.
    [{ async findTransactionIndexes() { return { complete: true, transactionIndexes: [1] }; } }, false],
    [{ assertLookupReady() { throw new Error('disabled'); } }, false],
    [{ async findTransactionIndexes() { throw new Error('timeout'); } }, false],
    [{ async findTransactionIndexes() { return { complete: false, transactionIndexes: [] }; } }, false],
    [{ async findTransactionIndexes() { return { complete: true }; } }, false],
    [{ async findTransactionIndexes() { return { complete: true, transactionIndexes: [1, 1] }; } }, false],
    [{ async findTransactionIndexes() { return { complete: true, transactionIndexes: [-1] }; } }, false],
    [{ async findTransactionIndexes() { return { complete: true, transactionIndexes: [1] }; }, async verifyTransaction() { throw new Error('timeout'); } }, false],
    [{ async findTransactionIndexes() { return { complete: true, transactionIndexes: [1] }; }, async verifyTransaction() { return { verified: false, event: 'decline' }; } }, false],
  ];
  for (const [extra, allowed] of cases) {
    const s = setup({ assertReady() {}, assertLookupReady() {},
      async createCheckout() { return { paymentUrl: 'https://directng.tranzila.com/test/', paymentTerminal: 'term' }; },
      async findTransactionIndexes() { return { complete: true, transactionIndexes: [] }; },
      async verifyTransaction({ booking }) { return { verified: true, bookingId: booking.bookingId, transactionKey: 'term:1', amount: 500, currency: 'ILS', event: 'decline' }; },
      ...extra,
    });
    const first = await s.flow.create('u', 'a'.repeat(32), input);
    await s.bookings.change(first.bookingId, 'cancel', 'admin', null, NOW);
    await assert.rejects(s.flow.create('u', 'a'.repeat(32), input), error => allowed
      ? error.message === 'booking-closed' && error.replacementAllowed === true
      : error.message === 'payment-verification-pending' && error.status === 503 && error.replacementAllowed !== true);
    assert.equal([...s.db.data.keys()].filter(k => k.startsWith('bookings/')).length, 1);
  }
});

test('a predecessor that could capture during handshake prevents even starting the replacement handshake', async () => {
  let s, originalId, calls = 0;
  s = setup({ assertReady() {}, assertLookupReady() {},
    async findTransactionIndexes() { return { complete: true, transactionIndexes: [] }; },
    async verifyTransaction({ booking }) { return { verified: true, bookingId: booking.bookingId, transactionKey: 'term:9', amount: 500, currency: 'ILS', event: 'paid' }; },
    async createCheckout() {
      calls++;
      if (calls === 2) await s.flow.notify({ bookingId: originalId, transactionIndex: 9 });
      return { paymentUrl: `https://directng.tranzila.com/test/?attempt=${calls}`, paymentTerminal: 'term' };
    },
  });
  originalId = (await s.flow.create('u', 'a'.repeat(32), input)).bookingId;
  await s.bookings.change(originalId, 'cancel', 'admin', null, NOW);
  // Existing replacement created under the previous empty-report rule, whose
  // handshake has not completed yet. New replacement creation is now refused.
  const original = (await s.bookings.bookingRef(originalId).get()).data();
  await s.bookings.create('u', 'b'.repeat(32), { ...input, paymentMethod: 'credit' }, NOW, { providerCheckout: true, verifiedPredecessors: { [originalId]: original.revision } });
  await assert.rejects(s.flow.create('u', 'b'.repeat(32), input), /payment-verification-pending/);
  assert.equal(calls, 1);
  // The report-visible capture can still arrive after refusal; preserve it and
  // cancel the legacy replacement without delivering a second payable URL.
  await s.flow.notify({ bookingId: originalId, transactionIndex: 9 });
  const replacement = [...s.db.data.values()].find(b => b.paymentPredecessors?.includes(originalId));
  assert.ok(replacement);
  assert.equal(replacement.paymentUrl, null);
  assert.equal(replacement.paymentStatus, 'cancelled');
  assert.equal(replacement.paymentCapturedBy, originalId);
  assert.equal(s.db.data.get(s.bookings.bookingRef(originalId).path).paymentStatus, 'pending_review');
});
