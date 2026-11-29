# Declined-card retry (same booking)

**Expiry is not permission to pay again.** After a checkout URL was issued, expiry
alone does not allow a new attempt. `paymentStatus` may continue returning HTTP 503
`payment-verification-pending` until a capture is applied or the case is resolved
manually. An empty complete report is not settlement finality. Replacement is
allowed only when a checkout was never issued (for example, a failed handshake)
and unpaid closure is independently verified. The current provider adapter cannot
independently close or establish finality for a delivered hosted checkout; this
deliberate fail-safe changes the earlier cancelled/expired HTTP 200 behavior.

`createPayment` with `{ retryBookingId }` lets the booking owner open a fresh Tranzila checkout
for the same open booking after a declined card (`functions/src/payment-flow.js`, `retry`).

## When a retry is allowed

1. The caller owns the booking, the booking is `payment_pending` / `awaiting_payment` and its
   checkout window is still open.
2. Fewer than 5 retries were made for this booking (`payment-retry-limit` otherwise).
3. Fewer than 10 order lookups were made for this booking. Each retry request that reaches the
   lookup counts (`paymentLookups`), including refused ones, so a looping client cannot drive
   unbounded Tranzila report calls (`payment-retry-limit` otherwise).
4. The verified Tranzila order lookup can run: the booking has a bound `paymentTerminal`, the
   provider exposes `findTransactionIndexes`, and `assertLookupReady()` passes
   (`TRANZILA_ORDER_LOOKUP_VERIFIED=true` and a valid lookup mode). Otherwise the retry is
   refused with `payment-verification-pending` (HTTP 503).
5. The lookup completes and returns **at least one row**, and every row it returns for the
   order is either
   - a verified capture: it is applied (booking becomes paid/confirmed), no new checkout is
     opened, and the response carries `applied: true`; or
   - a positively identified decline: a successful report for that exact row, terminal and
     order, amount and currency with a non-`000` three-digit `processor_response_code`.

   A new checkout opens only when every row is a positively identified decline. Any other
   result (empty lookup, lookup error, transport timeout, non-OK response, report
   `error_code`, unmatched row, unverifiable row) refuses the retry with
   `payment-verification-pending`; the UI shows the "verification pending" message and the
   customer can try again a few seconds later.

A successful retry returns `{ bookingId, paymentUrl, retried: true }`, extends the checkout
window by 15 minutes, and holds no seat.

## Verified decline recording

The adapter returns a verified `decline` receipt for a positively identified decline.
The webhook records it atomically in `paymentWebhookDeliveries` and returns HTTP 200
with the existing `awaiting_payment` status. The booking remains `payment_pending`,
keeps its checkout deadline and reservation state, and creates no notification jobs.
Duplicates are deduplicated by terminal and transaction index. Retry lookups and
reconciliation use the same receipt path, including when a callback was lost.
Declines received after expiry or capture record the attempt without changing lifecycle.
Paid receipts retain all existing capture, cancellation and authorization checks.

Each private ledger entry may contain `paymentAttempt.processor_response_code` and
`paymentAttempt.card_brand`. Only a three-digit response code and recognized brand
enum/name are retained. The [Reports API](https://docs.tranzila.com/docs/reports/tranzila-transaction-reports-api/gettransactions)
returns `card_brand` as an enum (the published example is `2`); it is kept as a string
without guessing a brand name from another API's numbering. A recognized
`card_type_name`, if returned, is also accepted as a brand name. Missing or unsafe
brand values are omitted. The existing fixtures originally contained no brand field;
this change does not retrieve or backfill historical transactions.

No raw report, card description, card digits/masks, expiry, CVV, tokens or checkout
URL is added to the ledger metadata. The metadata is excluded from public status,
booking records, notification jobs and logs.

## A new submission after closure

The browser binds a successful create's booking ID to the existing owner-bound,
hashed form fingerprint. Only explicit server `replacementAllowed: true` proof
permits rotation. Local cancellation, the 15-minute deadline, verified declines,
and an empty complete report do **not** prove settlement finality for a delivered
checkout. `complete` means that report's pagination is complete. The integration
has no verified hosted-checkout revocation or settlement-finality operation, so a
delivered checkout remains `payment-verification-pending` when no capture is found.
An attempt whose handshake failed without issuing any URL or terminal binding can
still open a new same-tab key. An old status refresh cannot rotate it again.

If the client has not seen closure (including older stored keys without the new
booking-ID binding), HTTP 409 `booking-closed` rotates the key and retries create
once. Concurrent recovery requests converge on the same replacement key. Timeouts,
aborts, malformed responses, verification pending and all unknown outcomes retain
the key. Open declined bookings retain it and use `retryCreditPayment` on the same
booking. Paid and payment-review bookings retain their key; create replays return
`payment-already-completed`, preventing the closure recovery from making another booking.
The demo service follows the same closure/key-retention behavior.

## Closure verification limits and historical reports

Closure verification uses a separate transactional budget: at most one attempt
per minute, ten per hour, and **30 over the booking's lifetime**, shared by status,
original-key resubmission and replacement-key submission. Empty/failed checks and
recovery of saved row indexes consume slots. Hourly/cooldown resets do not reset
`closureLookupTotal`; older records seed it from their existing `closureLookups`
counter (earlier hourly windows were not recorded and cannot be reconstructed).
Spending retry's ten lifetime `paymentLookups` cannot disable this separate budget.
After the lifetime cap, request-path provider work stops and unresolved cases stay
verification-pending for manual resolution. Existing receipts and outstanding
references remain saved; independently verified webhook or scheduled reconciliation
receipts can still be applied. Reconciliation retains its own limits and feature
flag. Each discovery retains the existing row and pagination caps and independently
verifies possible receipts; each recovery attempts at most 20 saved indexes.

Historical reports are no longer rejected solely because a booking is older than
48 hours. Both lookup modes retain their request/page/result limits, order and
terminal binding, and receipt verification. An old date or empty historical report
still does not establish finality. Safe never-issued attempts can recover at 49
hours too; delivered unpaid attempts need independently proven closure before
replacement could safely be enabled. Adding that provider capability remains
outside this patch; elapsed time is not substituted for such proof.

## Report lag and linked captures

Tranzila's report may not yet list a capture made seconds before the retry. An empty report is
now refused with `payment-verification-pending`, so it no longer opens a second checkout. If a
second capture ever does happen (e.g. the old checkout page is also paid), it is routed to
`additionalPaymentReview` by the booking service, recorded and never lost, and the owner
refunds it by hand. `reconcilePayments` also picks up late captures.

Closure and same-booking retry save discovered indexes before applying any receipt
and process every row even if another row fails verification or receipt application.
Every independently verified receipt is retained. Outstanding indexes remain private
in `closurePendingIndexes`, with `closureDrainIncomplete` enabling bounded recovery
through status, original-key resubmission, new-key resubmission, or same-booking retry
even after the booking counts as paid. A partially drained report returns HTTP 503;
it never opens another checkout. Successful recovery removes only resolved indexes;
receipt-key deduplication makes replay safe. This recovery does not depend on the
separately enabled, 24-hour scheduled monitor. Once all discovered rows are drained,
paid requests stop provider discovery; later captures still depend on callbacks or
the bounded scheduled monitor.

New-key checkout creation, replay and retry also refuse unresolved delivered
predecessors, including replacement records left by earlier code. Every verified
capture uses one atomic transaction to link matching owner/fingerprint bookings
and cancel unpaid sibling attempts, releasing any legacy daily/weekly holds. A
second booking's capture is retained in the private receipt ledger with
`pending_review`, `refundStatus: manual_review_required`, linked booking IDs and an
open `duplicate-payment-across-attempts` admin notice. It cannot reserve a second
set of seats. Duplicate callbacks remain idempotent. These local cancellations
cannot revoke an older hosted checkout; if it captures later its money is also
recorded for manual refund review. This patch performs no provider voids/refunds.

An unpaid sibling with a legacy schema or unknown reservation state cannot safely
be cancelled by the current state machine. It is linked to the capture, its stored
checkout URL and initiation lease are cleared, and `paymentReconciliationRequired`
plus an open `legacy-payment-sibling-reconciliation` admin notice request manual
resolution. Its unknown hold/counters are preserved for reconciliation. This cannot
abort recording the real capture; compatible unpaid siblings are still cancelled.

**To confirm before relying on the retry:** this rule depends on Tranzila's report listing the
declined transaction as a row. Make one real declined attempt on the live terminal and check
that the order lookup returns that row with a non-`000` `processor_response_code`. If the
report omits declined rows, every retry will be refused with `payment-verification-pending`
(fail-safe: the customer retains the existing key pending verification; expiry alone
does not authorize a second payable checkout).
