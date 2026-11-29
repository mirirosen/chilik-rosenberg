import { IS_PREPROD } from './preview';
import { signInAnonymously } from 'firebase/auth';
import { auth } from './firebase';
const API_BASE = (import.meta.env.VITE_PAYMENT_API_BASE || '').replace(/\/$/, '');
const DEMO = import.meta.env.VITE_FIREBASE_EMULATORS === 'true';
function safeBase(base) {
  try { const url = new URL(base); return !url.username && !url.password && !url.search && !url.hash && (url.protocol === 'https:' || (DEMO && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))); } catch { return false; }
}
export const paymentsConfigured = !IS_PREPROD && safeBase(API_BASE);
let signingIn;
async function customerSession(createSession) {
  if (!auth) throw new Error('authentication-unavailable');
  await auth.authStateReady();
  if (!auth.currentUser && createSession) {
    signingIn ||= signInAnonymously(auth).finally(() => { signingIn = null; });
    await signingIn;
  }
  if (!auth.currentUser) throw new Error('booking-session-unavailable');
  return auth.currentUser;
}
export function bookingFingerprint(b) { return JSON.stringify([b.email?.trim().toLowerCase(), b.phone?.replace(/\D/g, ''), b.tourDate, Number(b.participants), b.paymentMethod, b.name?.trim(), b.notes?.trim(), b.howDidYouHear, b.dateOfBirth, b.agreeToTerms, b.language, ...(b.adultConfirmed === undefined ? [] : [b.adultConfirmed])]); }
async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(v => v.toString(16).padStart(2, '0')).join('');
}
const recordKeyFor = async booking => `chilik-booking-v3:${await digest(bookingFingerprint(booking))}`;
function readRecord(recordKey) {
  let record;
  try { record = JSON.parse(sessionStorage.getItem(recordKey) || 'null'); } catch { throw new Error('booking-session-unavailable'); }
  if (record && (!/^[a-f0-9]{32}$/.test(record.key || '') || !/^[a-f0-9]{64}$/.test(record.owner || ''))) throw new Error('booking-session-unavailable');
  return record;
}
function saveRecord(recordKey, record) {
  sessionStorage.setItem(`chilik-booking-key-v3:${record.key}`, record.owner);
  sessionStorage.setItem(recordKey, JSON.stringify(record));
}
const closedBooking = data => !['paid', 'pending_review'].includes(data.paymentStatus) && data.status !== 'payment_review' && (data.status === 'cancelled' || ['expired', 'failed', 'cancelled'].includes(data.paymentStatus));
const completedPayment = data => ['paid', 'pending_review'].includes(data.paymentStatus) || data.status === 'payment_review';
function blockReplacement(recordKey, owner) {
  const record = readRecord(recordKey);
  if (!record || record.owner !== owner) throw new Error('booking-session-unavailable');
  // Status bindings for older attempts remain attached to the same request even
  // after rotation, so a late capture also blocks an already-issued random key.
  saveRecord(recordKey, { ...record, blocked: true });
}
function rotateClosedKey(recordKey, closedKey, owner) {
  const record = readRecord(recordKey);
  if (!record || record.owner !== owner) throw new Error('booking-session-unavailable');
  if (record.blocked) throw new Error('payment-already-completed');
  // A stale status response or concurrent create recovery must not rotate the
  // replacement key again. Only the confirmed closed key may be replaced.
  if (record.key !== closedKey) return record.key;
  const replacement = { key: crypto.randomUUID().replace(/-/g, ''), owner };
  saveRecord(recordKey, replacement);
  return replacement.key;
}
export async function makeIdempotencyKey(booking) {
  if (!paymentsConfigured) throw new Error('booking-api-not-configured');
  // Look up the request BEFORE deciding whether a new anonymous login is safe.
  // Existing request recovery must stay bound to its original owner.
  const recordKey = await recordKeyFor(booking);
  let record = readRecord(recordKey);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let user;
  try { user = await abortable(customerSession(!record), controller.signal); }
  finally { clearTimeout(timer); }
  const owner = await digest(user.uid);
  if (auth.currentUser?.uid !== user.uid) throw new Error('booking-session-unavailable');
  // Another same-request caller may have saved its key while auth/digest awaited.
  record = readRecord(recordKey);
  if (record && record.owner !== owner) throw new Error('booking-session-unavailable');
  if (!record) record = { key: crypto.randomUUID().replace(/-/g, ''), owner };
  saveRecord(recordKey, record);
  return record.key;
}
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('booking-request-interrupted'));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function request(path, options = {}, expectedOwner = null) {
  if (!paymentsConfigured) throw new Error('booking-api-not-configured');
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setTimeout(abort, 15000);
  try {
    const user = await abortable(customerSession(false), controller.signal);
    if (expectedOwner && await digest(user.uid) !== expectedOwner) throw new Error('booking-session-unavailable');
    const token = await abortable(user.getIdToken(), controller.signal);
    if (auth.currentUser?.uid !== user.uid) throw new Error('booking-session-unavailable');
    controller.signal.throwIfAborted();
    const response = await fetch(`${API_BASE}/${path}`, { ...options, signal: controller.signal, cache: 'no-store', headers: { 'content-type': 'application/json', ...options.headers, Authorization: `Bearer ${token}` } });
    let data;
    try { data = await abortable(response.json(), controller.signal); }
    catch { if (response.ok) throw new Error('invalid-booking-response'); data = {}; }
    controller.signal.throwIfAborted();
    if (!response.ok) throw Object.assign(new Error(data.error || 'booking-request-failed'), { status: response.status, replacementAllowed: data.replacementAllowed === true });
    if (!data || !/^BK-[a-f0-9]{20,24}$/.test(data.bookingId || '')) throw new Error('invalid-booking-response');
    if (path !== 'createPayment' && (!['pending', 'payment_pending', 'confirmed', 'cancelled', 'payment_review'].includes(data.status) || !['pending', 'creating', 'awaiting_payment', 'paid', 'failed', 'cancelled', 'expired', 'pending_review'].includes(data.paymentStatus))) throw new Error('invalid-booking-response');
    if (path === 'createBooking' && (!Number.isFinite(data.totalPrice) || data.totalPrice <= 0 || !Number.isFinite(data.pricePerPerson) || data.pricePerPerson <= 0)) throw new Error('invalid-booking-response');
    return data;
  } catch (error) {
    if (controller.signal.aborted) throw Object.assign(new Error('booking-request-interrupted'), { aborted: true });
    throw error;
  } finally { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
}
export async function getPaymentStatus(id, { signal } = {}) {
  let binding;
  try { binding = JSON.parse(sessionStorage.getItem(`chilik-booking-ref-v3:${id}`) || 'null'); } catch { throw new Error('booking-session-unavailable'); }
  if (binding && (!/^chilik-booking-v3:[a-f0-9]{64}$/.test(binding.recordKey || '') || !/^[a-f0-9]{32}$/.test(binding.key || '') || !/^[a-f0-9]{64}$/.test(binding.owner || ''))) throw new Error('booking-session-unavailable');
  const data = await request(`paymentStatus?id=${encodeURIComponent(id)}`, { signal }, binding?.owner);
  if (data.bookingId !== id) throw new Error('invalid-booking-response');
  if (binding && completedPayment(data)) blockReplacement(binding.recordKey, binding.owner);
  if (binding && closedBooking(data) && data.replacementAllowed === true) rotateClosedKey(binding.recordKey, binding.key, binding.owner);
  return data;
}
function requestOwner(key) {
  const owner = sessionStorage.getItem(`chilik-booking-key-v3:${key}`);
  if (!/^[a-f0-9]{64}$/.test(owner || '')) throw new Error('booking-session-unavailable');
  return owner;
}
async function createWithRecovery(path, booking, key) {
  const owner = requestOwner(key), recordKey = await recordKeyFor(booking);
  const current = readRecord(recordKey);
  if (current?.owner === owner && current.blocked) throw new Error('payment-already-completed');
  const send = () => request(path, { method: 'POST', headers: { 'x-idempotency-key': key }, body: JSON.stringify(booking) }, owner);
  let data;
  try { data = await send(); }
  catch (error) {
    if (error.message === 'payment-already-completed') blockReplacement(recordKey, owner);
    // Only explicit server proof of unpaid closure permits rotation. A bare
    // booking-closed can mean an elapsed deadline or a lost initiation lease.
    if (error.message !== 'booking-closed' || error.status !== 409 || error.replacementAllowed !== true) throw error;
    key = rotateClosedKey(recordKey, key, owner);
    data = await send(); // At most one recovery per submission.
  }
  const record = readRecord(recordKey);
  if (record?.key === key && record.owner === owner) {
    sessionStorage.setItem(`chilik-booking-ref-v3:${data.bookingId}`, JSON.stringify({ recordKey, key, owner }));
    if (closedBooking(data) && data.replacementAllowed === true) rotateClosedKey(recordKey, key, owner);
  }
  return data;
}
export async function createBooking(booking, key) { return createWithRecovery('createBooking', booking, key); }
export async function createCreditPayment(booking, key) {
  const data = await createWithRecovery('createPayment', booking, key);
  if (!/^https:\/\/directng\.tranzila\.com\//.test(data.paymentUrl || '')) throw new Error('invalid-payment-url');
  return data;
}
// After a declined card: a fresh checkout for the same booking (server checks ownership).
// Without paymentUrl the server found an existing capture; the caller re-checks status.
export async function retryCreditPayment(bookingId) {
  const data = await request('createPayment', { method: 'POST', body: JSON.stringify({ retryBookingId: bookingId }) });
  if (data.paymentUrl !== undefined && !/^https:\/\/directng\.tranzila\.com\//.test(data.paymentUrl || '')) throw new Error('invalid-payment-url');
  return data;
}
