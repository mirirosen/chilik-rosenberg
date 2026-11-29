'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { fixture, INPUT, KEY, NOW, CONFIG } = require('./helpers/offline-system');
const lookupConfig = { ...CONFIG, orderLookupVerified: true, orderFilterParameter: 'order_id' };

test('resubmission across checkout expiry verifies a delayed capture before allowing a replacement', async () => {
  for (const scheduledExpiry of [false, true]) {
    const f = fixture({ paymentConfig: lookupConfig });
    const first = await f.call('createPayment', { body: INPUT }), id = first.body.bookingId;
    f.record(id);
    f.advance(16 * 60000);
    if (scheduledExpiry) await f.api.expirePaymentHolds();
    const replay = await f.call('createPayment', { body: INPUT });
    assert.equal(replay.statusCode, 409);
    assert.equal(replay.body.error, 'payment-already-completed');
    assert.ok(['paid', 'pending_review'].includes(f.booking(id).paymentStatus));
    assert.ok(f.requests.some(r => r.url.includes('report.tranzila.com')));
    assert.equal([...f.db.data.keys()].filter(p => p.startsWith('bookings/')).length, 1);
    assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
  }
});

test('unknown verification at expiry never authorizes replacement, even with a different key', async () => {
  const f = fixture(); // The order lookup is deliberately not configured.
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  for (const key of [KEY, 'f'.repeat(32)]) {
    const result = await f.call('createPayment', { body: INPUT, key });
    assert.equal(result.statusCode, 503);
    assert.equal(result.body.error, 'payment-verification-pending');
    assert.equal(result.body.replacementAllowed, undefined);
  }
  assert.equal([...f.db.data.keys()].filter(p => p.startsWith('bookings/')).length, 1);
  assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
});

test('a late capture blocks an issued replacement key on the server without another status lookup', async () => {
  for (const endpoint of ['createPayment', 'createBooking']) {
    const f = fixture({ paymentConfig: lookupConfig });
    const id = (await f.call(endpoint, { body: INPUT })).body.bookingId;
    f.advance(16 * 60000); await f.api.expirePaymentHolds();
    const closed = await f.call('paymentStatus', { method: 'GET', query: { id } });
    assert.equal(closed.statusCode, 503);
    assert.equal(closed.body.replacementAllowed, undefined);
    f.record(id);
    assert.equal((await f.call('tranzilaWebhook', { query: { id }, body: { index: 42 } })).body.paymentStatus, 'pending_review');
    const result = await f.call(endpoint, { body: INPUT, key: 'f'.repeat(32) });
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.error, 'payment-already-completed');
    assert.equal([...f.db.data.keys()].filter(p => p.startsWith('bookings/')).length, 1);
    assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
  }
});

test('paid predecessors, including cancelled paid bookings, block a new key before checkout', async () => {
  for (const cancel of [false, true]) {
    const f = fixture({ paymentConfig: lookupConfig });
    const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
    f.record(id); await f.call('tranzilaWebhook', { query: { id }, body: { index: 42 } });
    if (cancel) await f.call('updateBookingStatus', { token: 'admin', body: { bookingId: id, status: 'cancelled' } });
    const result = await f.call('createPayment', { body: INPUT, key: 'f'.repeat(32) });
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.error, 'payment-already-completed');
    assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
  }
});

test('a failed handshake that never issued a checkout still allows a new key and attempt', async () => {
  const f = fixture({ paymentConfig: lookupConfig });
  f.failHandshake();
  assert.equal((await f.call('createPayment', { body: INPUT })).statusCode, 503);
  const first = [...f.db.data.values()].find(b => b.bookingId && b.requestFingerprint);
  assert.equal(first.paymentStatus, 'failed');
  assert.equal(first.paymentUrl, undefined); assert.equal(first.paymentTerminal, undefined);
  const closed = await f.call('paymentStatus', { method: 'GET', query: { id: first.bookingId } });
  assert.equal(closed.body.replacementAllowed, true);
  f.failHandshake(false);
  const replacement = await f.call('createPayment', { body: INPUT, key: 'f'.repeat(32) });
  assert.equal(replacement.statusCode, 201);
  assert.notEqual(replacement.body.bookingId, first.bookingId);
  assert.deepEqual(f.booking(replacement.body.bookingId).paymentPredecessors, [first.bookingId]);
  assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 2);
});

test('offline HTTP checkout -> report verification -> refresh -> duplicate -> admin cancel lifecycle', async () => {
  const f = fixture();
  const created = await f.call('createPayment', { body: { ...INPUT, totalPrice: 1 } });
  assert.equal(created.statusCode, 201); const id = created.body.bookingId;
  const checkout = new URL(created.body.paymentUrl);
  assert.equal(checkout.searchParams.get('sum'), '500.00'); assert.equal(checkout.searchParams.get('order_id'), id);
  for (const privateValue of [CONFIG.secret, CONFIG.appKey, INPUT.email, INPUT.phone, INPUT.dateOfBirth]) assert.ok(!created.body.paymentUrl.includes(privateValue));
  assert.equal(f.seats(), 0); assert.equal(f.jobsCount(), 0); // an open checkout holds no seat
  const retry = await f.call('createPayment', { body: { ...INPUT, totalPrice: 1 } });
  assert.equal(retry.statusCode, 200); assert.equal(retry.body.paymentUrl, created.body.paymentUrl);
  assert.equal(f.requests.filter(r => r.url.includes('handshake')).length, 1);
  const before = await f.call('paymentStatus', { method: 'GET', query: { id, payment: 'success' } });
  assert.equal(before.body.paymentStatus, 'awaiting_payment');
  const forged = await f.call('tranzilaWebhook', { body: { index: '99', Response: '000', sum: 500, paymentNonce: 'public' }, query: { id } });
  assert.equal(forged.statusCode, 503); assert.equal(f.booking(id).paymentStatus, 'awaiting_payment');
  f.record(id);
  const paid = await f.call('tranzilaWebhook', { token: null, body: { index: '42', Response: '001', sum: 1 }, query: { id } });
  assert.equal(paid.statusCode, 200); assert.equal(paid.body.paymentStatus, 'paid'); assert.equal(f.seats(), 2); assert.equal(f.jobsCount(), 3);
  const revision = f.booking(id).revision;
  await f.call('tranzilaWebhook', { token: null, body: { index: 42 }, query: { id } });
  assert.equal(f.booking(id).revision, revision); assert.equal(f.seats(), 2); assert.equal(f.jobsCount(), 3);
  assert.equal((await f.call('paymentStatus', { method: 'GET', token: 'other', query: { id } })).statusCode, 404);
  const refresh = await f.call('paymentStatus', { method: 'GET', query: { id } });
  assert.equal(refresh.body.status, 'confirmed'); assert.equal(refresh.body.paymentStatus, 'paid');
  const cancel = await f.call('updateBookingStatus', { token: 'admin', body: { bookingId: id, status: 'cancelled' } });
  assert.equal(cancel.statusCode, 200); assert.equal(cancel.body.paymentStatus, 'paid'); assert.equal(cancel.body.refundStatus, 'manual_review_required');
  assert.equal(f.seats(), 0); assert.equal(f.jobsCount(), 5);
  await f.call('updateBookingStatus', { token: 'admin', body: { bookingId: id, status: 'cancelled' } });
  assert.equal(f.seats(), 0); assert.equal(f.jobsCount(), 5);
});
test('wrong provider bindings never confirm; expiry and late capture stay review-only with blocked outbox', async () => {
  const f = fixture(), result = await f.call('createBooking', { body: INPUT }), id = result.body.bookingId;
  for (const patch of [{ amount: 1 }, { currency: '2' }, { user_defined_3: 'other-order' }, { child_terminal: 'other-terminal' }, { processor_response_code: '001' }]) {
    f.record(id, 42, patch);
    const response = await f.call('tranzilaWebhook', { query: { id }, body: { index: 42, Response: '000', sum: 500 } });
    assert.equal(response.statusCode, patch.processor_response_code ? 200 : 503);
    assert.equal(f.booking(id).paymentStatus, 'awaiting_payment'); assert.equal(f.seats(), 0);
  }
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  assert.equal(f.booking(id).paymentStatus, 'expired'); assert.equal(f.seats(), 0);
  f.record(id); await f.call('tranzilaWebhook', { query: { id }, body: { index: 42 } });
  assert.equal(f.booking(id).paymentStatus, 'pending_review'); assert.equal(f.seats(), 0);
  f.record(id, 43); await f.call('tranzilaWebhook', { query: { id }, body: { index: 43 } });
  const status = await f.call('paymentStatus', { method: 'GET', query: { id } });
  assert.equal(status.body.additionalPaymentReview, true); assert.equal(status.body.status, 'payment_review');
  for (const [path] of f.db.data) if (path.startsWith('integrationJobs/')) await f.jobs.run(f.db.doc(path), NOW + 17 * 60000);
  const jobs = [...f.db.data.entries()].filter(([path]) => path.startsWith('integrationJobs/')).map(([, data]) => data);
  assert.ok(jobs.length > 0); assert.ok(jobs.every(j => j.status === 'blocked'));
});

test('verified decline webhook records only safe attempt fields, returns 200, and permits same-booking retry then capture', async () => {
  const f = fixture({ paymentConfig: { ...CONFIG, orderLookupVerified: true, orderFilterParameter: 'order_id' } });
  const created = await f.call('createPayment', { body: INPUT }), id = created.body.bookingId;
  const privateMarker = 'fixture-sensitive-value';
  f.record(id, 42, { processor_response_code: '033', authorization_number: null, card_brand: 2,
    credit_card_token: privateMarker, card_number: privateMarker, card_mask: privateMarker, cvv: privateMarker, expiration_month: privateMarker, card_description: privateMarker });
  const decline = await f.call('tranzilaWebhook', { query: { id }, body: { index: 42, processor_response_code: '000', card_brand: 'Mastercard' } });
  assert.equal(decline.statusCode, 200);
  assert.deepEqual(decline.body, { received: true, paymentStatus: 'awaiting_payment' });
  assert.equal(f.booking(id).status, 'payment_pending'); assert.equal(f.booking(id).capacityReserved, false);
  assert.equal(f.seats(), 0); assert.equal(f.jobsCount(), 0);
  const entries = () => [...f.db.data.entries()].filter(([path]) => path.startsWith('paymentWebhookDeliveries/'));
  assert.equal(entries().length, 1);
  assert.equal(entries()[0][1].event, 'decline');
  assert.deepEqual(entries()[0][1].paymentAttempt, { processor_response_code: '033', card_brand: '2' });
  assert.equal(entries()[0][1].providerTransaction, undefined);
  const revision = f.booking(id).revision;
  assert.equal((await f.call('tranzilaWebhook', { query: { id }, body: { index: 42 } })).statusCode, 200);
  assert.equal(f.booking(id).revision, revision); assert.equal(entries().length, 1);
  const retried = await f.call('createPayment', { body: { retryBookingId: id } });
  assert.equal(retried.statusCode, 200); assert.equal(retried.body.bookingId, id); assert.equal(retried.body.retried, true);
  assert.equal(f.booking(id).paymentRetries, 1); assert.equal(entries().length, 1);
  f.record(id, 43, { card_brand: 'Visa', credit_card_token: privateMarker });
  assert.equal((await f.call('tranzilaWebhook', { query: { id }, body: { index: 43 } })).statusCode, 200);
  assert.equal(f.booking(id).paymentStatus, 'paid'); assert.equal(f.seats(), 2);
  assert.deepEqual(entries().map(([, record]) => record.paymentAttempt), [
    { processor_response_code: '033', card_brand: '2' }, { processor_response_code: '000', card_brand: 'Visa' },
  ]);
  const status = await f.call('paymentStatus', { method: 'GET', query: { id } });
  const publicAndJobs = JSON.stringify([status.body, decline.body, f.booking(id), f.logs, [...f.db.data.entries()].filter(([path]) => !path.startsWith('paymentWebhookDeliveries/'))]);
  for (const field of ['processor_response_code', 'card_brand', 'paymentAttempt', privateMarker]) assert.ok(!publicAndJobs.includes(field));
  assert.ok(!JSON.stringify([...f.db.data.values()]).includes(privateMarker));
});
test('a verified decline discovered only by retry is recorded without notifications', async () => {
  const f = fixture({ paymentConfig: { ...CONFIG, orderLookupVerified: true, orderFilterParameter: 'order_id' } });
  const id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  f.record(id, 42, { processor_response_code: '005' });
  assert.equal((await f.call('createPayment', { body: { retryBookingId: id } })).body.retried, true);
  const attempts = [...f.db.data.entries()].filter(([path]) => path.startsWith('paymentWebhookDeliveries/'));
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0][1].paymentAttempt, { processor_response_code: '005' });
  assert.equal(f.booking(id).paymentStatus, 'awaiting_payment'); assert.equal(f.jobsCount(), 0);
});
test('the private ledger re-whitelists internal attempt metadata and rejects an unauthorized metadata actor', async () => {
  const f = fixture(), id = (await f.call('createPayment', { body: INPUT })).body.bookingId;
  const privateMarker = 'fixture-sensitive-value';
  const receipt = { verified: true, event: 'decline', bookingId: id, transactionKey: CONFIG.terminal + ':42', amount: 500, currency: 'ILS',
    paymentAttempt: { processor_response_code: '033', card_brand: 'Visa 1234', card_number: privateMarker, token: privateMarker, raw: { privateMarker } } };
  await assert.rejects(f.bookings.change(id, 'decline', 'admin', receipt), /unverified-provider-event/);
  await f.bookings.change(id, 'decline', 'provider:tranzila', receipt);
  const attempts = [...f.db.data.entries()].filter(([path]) => path.startsWith('paymentWebhookDeliveries/'));
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0][1].paymentAttempt, { processor_response_code: '033' });
  assert.ok(!JSON.stringify([...f.db.data.values()]).includes(privateMarker));
  assert.equal(f.booking(id).paymentStatus, 'awaiting_payment');
});
test('lost noncredit response recovers the same booking; seats are reserved only by admin confirmation', async () => {
  const f = fixture(); f.db.data.set('artifacts/hilik-rosenberg-v1/public/data/settings/global', { globalMaxParticipants: 2 });
  const first = await f.call('createBooking', { body: { ...INPUT, paymentMethod: 'bank_transfer' } });
  assert.equal(first.statusCode, 201); assert.equal(f.seats(), 0); assert.equal(first.body.status, 'pending');
  const recovered = await f.call('createBooking', { body: { ...INPUT, paymentMethod: 'bank_transfer' } });
  assert.equal(recovered.statusCode, 200); assert.equal(recovered.body.bookingId, first.body.bookingId); assert.equal(f.seats(), 0);
  const other = await f.call('createBooking', { token: 'other', body: { ...INPUT, paymentMethod: 'bank_transfer' } });
  assert.equal(other.statusCode, 201); assert.equal(f.seats(), 0);
  const confirmed = await f.call('updateBookingStatus', { token: 'admin', body: { bookingId: first.body.bookingId, status: 'confirmed' } });
  assert.equal(confirmed.statusCode, 200); assert.equal(confirmed.body.status, 'confirmed'); assert.equal(f.seats(), 2);
  const full = await f.call('updateBookingStatus', { token: 'admin', body: { bookingId: other.body.bookingId, status: 'confirmed' } });
  assert.equal(full.statusCode, 409); assert.equal(full.body.error, 'capacity-full-at-confirmation');
  assert.match(full.body.message, /אין מספיק מקום/);
  assert.equal(f.booking(other.body.bookingId).status, 'pending'); assert.equal(f.seats(), 2);
  const late = await f.call('createBooking', { token: 'other', key: 'f'.repeat(32), body: { ...INPUT, paymentMethod: 'bank_transfer' } });
  assert.equal(late.statusCode, 409); assert.equal(late.body.error, 'capacity-exceeded');
});
test('failed checkout closes the booking without seats, hides upstream details and rejects reopening the key', async () => {
  const f = fixture(); f.failHandshake();
  const result = await f.call('createPayment', { body: INPUT });
  assert.equal(result.statusCode, 503); assert.deepEqual(result.body, { error: 'payment-provider-unavailable' });
  assert.ok(!JSON.stringify([result.body, f.logs]).includes('private-upstream-error')); assert.equal(f.seats(), 0);
  const retry = await f.call('createPayment', { body: INPUT });
  assert.equal(retry.statusCode, 409); assert.equal(retry.body.error, 'booking-closed'); assert.equal(f.seats(), 0);
});
