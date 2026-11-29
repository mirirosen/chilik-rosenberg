import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { createRequire } from 'node:module';
const { fixture: offlineFixture, CONFIG } = createRequire(import.meta.url)('../../../../functions/test/helpers/offline-system.js');
const offlineSystem = () => offlineFixture({ paymentConfig: { ...CONFIG, orderLookupVerified: true, orderFilterParameter: 'order_id' } });
const mocked = vi.hoisted(() => ({ auth: { currentUser: null, authStateReady: vi.fn() }, signIn: vi.fn() }));
vi.mock('../../src/utils/firebase', () => ({ auth: mocked.auth }));
vi.mock('firebase/auth', () => ({ signInAnonymously: mocked.signIn }));
const booking = { name: 'Test', email: 'private@example.com', phone: '0501234567', dateOfBirth: '1990-01-01', tourDate: '2026-10-08', participants: 2, paymentMethod: 'bit', notes: 'private note', agreeToTerms: true };
async function service() { return import('../../src/utils/paymentService'); }
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('VITE_PAYMENT_API_BASE', 'https://api.example.test'); vi.stubGlobal('crypto', webcrypto);
  mocked.auth.currentUser = { uid: 'owner', getIdToken: vi.fn().mockResolvedValue('fake-id-token') };
  mocked.auth.authStateReady.mockResolvedValue(); sessionStorage.clear();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ bookingId: 'BK-' + 'a'.repeat(24), status: 'pending', paymentStatus: 'pending', totalPrice: 500, pricePerPerson: 250 }) }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it('idempotency storage has only digest/random key, scopes owner and preserves exact retry', async () => {
  const s = await service(); const one = await s.makeIdempotencyKey(booking), retry = await s.makeIdempotencyKey(booking);
  expect(retry).toBe(one); expect(sessionStorage.length).toBe(2);
  const stored = sessionStorage.key(0) + sessionStorage.getItem(sessionStorage.key(0));
  for (const secret of ['private', '1990', '0501234567', '@example']) expect(stored.includes(secret)).toBe(false);
  mocked.auth.currentUser.uid = 'other'; await expect(s.makeIdempotencyKey(booking)).rejects.toThrow('booking-session-unavailable');
});
it('status lookup never creates a replacement anonymous owner when session was lost', async () => {
  mocked.auth.currentUser = null; const s = await service();
  await expect(s.getPaymentStatus('BK-' + 'a'.repeat(24))).rejects.toThrow('booking-session-unavailable');
  expect(mocked.signIn).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
});
it('request carries bearer owner token and stable idempotency key', async () => {
  const s = await service(); const key = await s.makeIdempotencyKey(booking); await s.createBooking(booking, key);
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer fake-id-token', 'x-idempotency-key': key });
});
it('request timeout aborts fetch and rejects instead of checking forever', async () => {
  vi.useFakeTimers(); fetch.mockImplementation((_, options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('abort')))));
  const s = await service(); const pending = s.getPaymentStatus('BK-' + 'a'.repeat(24));
  const assertion = expect(pending).rejects.toThrow('booking-request-interrupted');
  await vi.advanceTimersByTimeAsync(15001); await assertion;
});
it('token acquisition timeout also settles and never sends a later request', async () => {
  vi.useFakeTimers(); mocked.auth.currentUser.getIdToken.mockImplementation(() => new Promise(() => {}));
  const s = await service(); const pending = s.getPaymentStatus('BK-' + 'a'.repeat(24));
  const assertion = expect(pending).rejects.toThrow('booking-request-interrupted'); await vi.advanceTimersByTimeAsync(15001); await assertion;
  expect(fetch).not.toHaveBeenCalled();
});
it('HTTP404 remains distinguishable from provider pending', async () => {
  fetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({ error: 'not-found' }) }); const s = await service();
  await expect(s.getPaymentStatus('BK-' + 'a'.repeat(24))).rejects.toMatchObject({ message: 'not-found', status: 404 });
});
it('plain HTTP non-demo API configuration cannot transmit customer data', async () => {
  vi.stubEnv('VITE_PAYMENT_API_BASE', 'http://untrusted.example.test'); const s = await service();
  await expect(s.makeIdempotencyKey(booking)).rejects.toThrow('booking-api-not-configured'); expect(fetch).not.toHaveBeenCalled();
});

it('idempotency-key setup also times out when authentication is unavailable', async () => {
  vi.useFakeTimers(); let started; const readyStarted = new Promise(resolve => { started = resolve; });
  mocked.auth.authStateReady.mockImplementationOnce(() => { started(); return new Promise(() => {}); });
  const s = await service(); const pending = s.makeIdempotencyKey(booking);
  const assertion = expect(pending).rejects.toThrow('booking-request-interrupted'); await readyStarted; await vi.advanceTimersByTimeAsync(15001); await assertion;
  expect(fetch).not.toHaveBeenCalled(); expect(sessionStorage.length).toBe(0);
});

it('lost session cannot mint a new owner/key for an existing request', async () => {
  const s = await service(); const key = await s.makeIdempotencyKey(booking); mocked.auth.currentUser = null;
  await expect(s.makeIdempotencyKey(booking)).rejects.toThrow('booking-session-unavailable');
  await expect(s.createBooking(booking, key)).rejects.toThrow('booking-session-unavailable');
  expect(mocked.signIn).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
});
it('owner switch between key creation and POST cannot duplicate booking under new owner', async () => {
  const s = await service(); const key = await s.makeIdempotencyKey(booking); mocked.auth.currentUser = { uid: 'other', getIdToken: vi.fn().mockResolvedValue('other-token') };
  await expect(s.createBooking(booking, key)).rejects.toThrow('booking-session-unavailable'); expect(fetch).not.toHaveBeenCalled();
});

it.each([async () => ({}), async () => { throw new Error('broken-json'); }])('malformed success body never confirms booking', async json => {
  const s = await service(); const key = await s.makeIdempotencyKey(booking); fetch.mockResolvedValue({ ok: true, status: 201, json });
  await expect(s.createBooking(booking, key)).rejects.toThrow('invalid-booking-response');
});
it('timeout after response headers but before JSON body never returns empty success', async () => {
  vi.useFakeTimers(); const s = await service();
  fetch.mockResolvedValue({ ok: true, status: 200, json: () => new Promise(() => {}) });
  const pending = s.getPaymentStatus('BK-' + 'a'.repeat(24)); const assertion = expect(pending).rejects.toThrow('booking-request-interrupted');
  await vi.advanceTimersByTimeAsync(15001); await assertion;
});

it('concurrent key creation for the same request converges before any POST', async () => {
  const s = await service(); const keys = await Promise.all([s.makeIdempotencyKey(booking), s.makeIdempotencyKey(booking)]);
  expect(keys[0]).toBe(keys[1]); expect(sessionStorage.length).toBe(2);
});
it('the 18+ consent is part of the request fingerprint only when present (as on live hosting)', async () => {
  const s = await service();
  expect(JSON.parse(s.bookingFingerprint(booking))).toHaveLength(11);
  expect(JSON.parse(s.bookingFingerprint({ ...booking, adultConfirmed: true })).at(-1)).toBe(true);
  expect(s.bookingFingerprint({ ...booking, adultConfirmed: true })).not.toBe(s.bookingFingerprint({ ...booking, adultConfirmed: false }));
});

// Exercise the actual API/service/transaction path; only provider HTTP and Firebase
// authentication are simulated. No network or Firestore connection is made.
function connectOfflineApi(f) {
  const transport = async (url, options) => {
    const parsed = new URL(url);
    const response = await f.call(parsed.pathname.slice(1), {
      method: options.method || 'GET', token: 'owner',
      body: options.body ? JSON.parse(options.body) : {},
      query: Object.fromEntries(parsed.searchParams), key: options.headers['x-idempotency-key'],
    });
    return { ok: response.statusCode < 400, status: response.statusCode, json: async () => response.body };
  };
  fetch.mockImplementation(transport);
  return transport;
}
const cardBooking = { ...booking, paymentMethod: 'credit' };
async function failedCheckout(f, s, key) {
  f.failHandshake();
  await expect(s.createCreditPayment(cardBooking, key)).rejects.toThrow('payment-provider-unavailable');
  const first = [...f.db.data.values()].find(b => b.bookingId && b.requestFingerprint);
  expect(first.paymentStatus).toBe('failed');
  expect(first.paymentUrl).toBeUndefined(); expect(first.paymentTerminal).toBeUndefined();
  f.failHandshake(false);
  return first;
}
it('a delayed capture across expiry keeps the original key and never opens a second checkout', async () => {
  const f = offlineSystem(); connectOfflineApi(f); const s = await service();
  const key = await s.makeIdempotencyKey(cardBooking), first = await s.createCreditPayment(cardBooking, key);
  f.record(first.bookingId); f.advance(16 * 60000);
  await expect(s.createCreditPayment(cardBooking, key)).rejects.toThrow('payment-already-completed');
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(key);
  expect([...f.db.data.keys()].filter(path => path.startsWith('bookings/'))).toHaveLength(1);
  expect(f.requests.filter(r => r.url.includes('handshake'))).toHaveLength(1);
});
it('empty expiry report keeps the key, then a verified late capture blocks identical resubmission', async () => {
  const f = offlineSystem(); connectOfflineApi(f); const s = await service();
  const key = await s.makeIdempotencyKey(cardBooking), first = await s.createCreditPayment(cardBooking, key);
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  await expect(s.getPaymentStatus(first.bookingId)).rejects.toThrow('payment-verification-pending');
  const replacementKey = await s.makeIdempotencyKey(cardBooking);
  expect(replacementKey).toBe(key);
  f.record(first.bookingId);
  await f.call('tranzilaWebhook', { query: { id: first.bookingId }, body: { index: 42 } });
  expect(await s.getPaymentStatus(first.bookingId)).toMatchObject({ paymentStatus: 'pending_review' });
  fetch.mockClear();
  await expect(s.createCreditPayment(cardBooking, replacementKey)).rejects.toThrow('payment-already-completed');
  expect(fetch).not.toHaveBeenCalled();
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(replacementKey);
  expect([...f.db.data.keys()].filter(path => path.startsWith('bookings/'))).toHaveLength(1);
  expect(f.requests.filter(r => r.url.includes('handshake'))).toHaveLength(1);
});
it('unverified booking-closed responses cannot rotate the key or retry create', async () => {
  const s = await service(), key = await s.makeIdempotencyKey(cardBooking);
  fetch.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'booking-closed' }) });
  await expect(s.createCreditPayment(cardBooking, key)).rejects.toThrow('booking-closed');
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(key);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('expired checkout with unavailable verification keeps its key through status and resubmission', async () => {
  const f = offlineFixture(); connectOfflineApi(f); const s = await service();
  const key = await s.makeIdempotencyKey(cardBooking), first = await s.createCreditPayment(cardBooking, key);
  f.advance(16 * 60000); await f.api.expirePaymentHolds();
  await expect(s.getPaymentStatus(first.bookingId)).rejects.toThrow('payment-verification-pending');
  await expect(s.createCreditPayment(cardBooking, key)).rejects.toThrow('payment-verification-pending');
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(key);
  expect(f.requests.filter(r => r.url.includes('handshake'))).toHaveLength(1);
  expect([...f.db.data.keys()].filter(path => path.startsWith('bookings/'))).toHaveLength(1);
});
it('same-tab identical resubmission after a failed handshake opens a new key and booking; old refreshes cannot rotate it again', async () => {
  const f = offlineSystem(); connectOfflineApi(f); const s = await service();
  const firstKey = await s.makeIdempotencyKey(cardBooking);
  const first = await failedCheckout(f, s, firstKey);
  expect(await s.getPaymentStatus(first.bookingId)).toMatchObject({ status: 'cancelled', paymentStatus: 'failed', replacementAllowed: true });
  const next = await s.createCreditPayment(cardBooking, firstKey);
  const nextKey = await s.makeIdempotencyKey(cardBooking);
  expect(nextKey).not.toBe(firstKey);
  expect(next.bookingId).not.toBe(first.bookingId);
  await s.getPaymentStatus(first.bookingId);
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(nextKey);
  expect([...f.db.data.keys()].filter(path => path.startsWith('bookings/'))).toHaveLength(2);
  expect(f.booking(next.bookingId).paymentStatus).toBe('awaiting_payment');
});
it.each(['createCreditPayment', 'createBooking'])('%s recovers from independently safe booking-closed once without a status lookup', async method => {
  const f = offlineSystem(); connectOfflineApi(f); const s = await service();
  const form = method === 'createBooking' ? { ...booking, paymentMethod: 'bank_transfer' } : cardBooking;
  const key = await s.makeIdempotencyKey(form), first = method === 'createCreditPayment'
    ? await failedCheckout(f, s, key) : await s[method](form, key);
  if (method === 'createBooking') await f.bookings.change(first.bookingId, 'cancel', 'admin');
  fetch.mockClear();
  const recovered = await s[method](form, key);
  expect(recovered.bookingId).not.toBe(first.bookingId);
  const keys = fetch.mock.calls.map(([, options]) => options.headers['x-idempotency-key']);
  expect(keys).toHaveLength(2); expect(keys[0]).toBe(key); expect(keys[1]).not.toBe(key);
  expect(await s.makeIdempotencyKey(form)).toBe(keys[1]);
});
it('recovery is bounded to one create retry even when the replacement is also closed', async () => {
  const s = await service(), key = await s.makeIdempotencyKey(cardBooking);
  fetch.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'booking-closed', replacementAllowed: true }) });
  await expect(s.createCreditPayment(cardBooking, key)).rejects.toThrow('booking-closed');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].headers['x-idempotency-key']).not.toBe(key);
});
it('a timed-out create that committed keeps the key and replays the same booking and checkout', async () => {
  vi.useFakeTimers(); const f = offlineSystem(), transport = connectOfflineApi(f), s = await service();
  const key = await s.makeIdempotencyKey(cardBooking);
  let committed; const committedResponse = new Promise(resolve => { committed = resolve; });
  fetch.mockImplementationOnce(async (url, options) => {
    const response = await transport(url, options); committed(await response.json());
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('abort')), { once: true }));
  });
  const pending = s.createCreditPayment(cardBooking, key);
  const assertion = expect(pending).rejects.toThrow('booking-request-interrupted');
  const first = await committedResponse;
  await vi.advanceTimersByTimeAsync(15001); await assertion;
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(key);
  expect(await s.createCreditPayment(cardBooking, key)).toMatchObject({ bookingId: first.bookingId, paymentUrl: first.paymentUrl });
  expect([...f.db.data.keys()].filter(path => path.startsWith('bookings/'))).toHaveLength(1);
  expect(f.requests.filter(r => r.url.includes('handshake'))).toHaveLength(1);
});
it.each(['payment-verification-pending', 'payment-initiation-in-progress', 'payment-provider-unavailable', 'unknown-error'])('an unknown create outcome (%s) retains the key without retrying create', async error => {
  const s = await service(), key = await s.makeIdempotencyKey(cardBooking);
  fetch.mockResolvedValue({ ok: false, status: 503, json: async () => ({ error }) });
  await expect(s.createCreditPayment(cardBooking, key)).rejects.toThrow(error);
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(key); expect(fetch).toHaveBeenCalledTimes(1);
});
it.each(['expired', 'failed', 'cancelled'])('confirmed %s status rotates the bound key', async paymentStatus => {
  const s = await service(), key = await s.makeIdempotencyKey(booking);
  const created = await s.createBooking(booking, key);
  fetch.mockResolvedValue({ ok: true, json: async () => ({ bookingId: created.bookingId, status: 'cancelled', paymentStatus, replacementAllowed: true }) });
  await s.getPaymentStatus(created.bookingId);
  expect(await s.makeIdempotencyKey(booking)).not.toBe(key);
});
it('an open booking and a failed/aborted status lookup retain the original key', async () => {
  const s = await service(), key = await s.makeIdempotencyKey(cardBooking);
  const f = offlineSystem(); connectOfflineApi(f);
  const created = await s.createCreditPayment(cardBooking, key);
  await s.getPaymentStatus(created.bookingId);
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(key);
  fetch.mockRejectedValue(new Error('network-error'));
  await expect(s.getPaymentStatus(created.bookingId)).rejects.toThrow('network-error');
  const controller = new AbortController(); controller.abort();
  await expect(s.getPaymentStatus(created.bookingId, { signal: controller.signal })).rejects.toThrow('booking-request-interrupted');
  expect(await s.makeIdempotencyKey(cardBooking)).toBe(key);
});
it('a replay after a capture or payment review keeps its key and cannot open another booking', async () => {
  for (const outcome of ['paid', 'payment_review', 'cancelled_paid']) {
    sessionStorage.clear();
    const s = await service(), f = offlineSystem(); connectOfflineApi(f);
    const key = await s.makeIdempotencyKey(cardBooking), first = await s.createCreditPayment(cardBooking, key);
    if (outcome === 'payment_review') { f.advance(16 * 60000); await f.api.expirePaymentHolds(); }
    f.record(first.bookingId);
    await f.call('tranzilaWebhook', { query: { id: first.bookingId }, body: { index: 42 } });
    if (outcome === 'cancelled_paid') await f.call('updateBookingStatus', { token: 'admin', body: { bookingId: first.bookingId, status: 'cancelled' } });
    await s.getPaymentStatus(first.bookingId);
    await expect(s.createCreditPayment(cardBooking, key)).rejects.toThrow('payment-already-completed');
    expect(await s.makeIdempotencyKey(cardBooking)).toBe(key);
    expect([...f.db.data.keys()].filter(path => path.startsWith('bookings/'))).toHaveLength(1);
    expect(f.requests.filter(r => r.url.includes('handshake'))).toHaveLength(1);
  }
});
it('concurrent booking-closed recoveries converge on a single replacement booking', async () => {
  const s = await service(), f = offlineSystem(); connectOfflineApi(f);
  const key = await s.makeIdempotencyKey(cardBooking);
  await failedCheckout(f, s, key);
  const results = await Promise.allSettled([s.createCreditPayment(cardBooking, key), s.createCreditPayment(cardBooking, key)]);
  expect(results.some(result => result.status === 'fulfilled')).toBe(true);
  for (const result of results.filter(result => result.status === 'rejected')) expect(result.reason.message).toBe('payment-initiation-in-progress');
  expect([...f.db.data.keys()].filter(path => path.startsWith('bookings/'))).toHaveLength(2);
  const current = await s.makeIdempotencyKey(cardBooking);
  expect(current).not.toBe(key);
  const replacementKeys = fetch.mock.calls.slice(1).map(([, options]) => options.headers['x-idempotency-key']).filter(sent => sent !== key);
  expect(new Set(replacementKeys).size).toBe(1);
});
it('a changed owner cannot rotate the original request through status or create recovery', async () => {
  const s = await service(), key = await s.makeIdempotencyKey(booking), first = await s.createBooking(booking, key);
  mocked.auth.currentUser = { uid: 'other', getIdToken: vi.fn().mockResolvedValue('other-token') };
  fetch.mockClear();
  await expect(s.getPaymentStatus(first.bookingId)).rejects.toThrow('booking-session-unavailable');
  await expect(s.createBooking(booking, key)).rejects.toThrow('booking-session-unavailable');
  expect(fetch).not.toHaveBeenCalled();
  mocked.auth.currentUser.uid = 'owner';
  expect(await s.makeIdempotencyKey(booking)).toBe(key);
});
