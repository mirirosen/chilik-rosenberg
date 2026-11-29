'use strict';
// Private ledger metadata only. Report card_brand is a provider enum; preserve
// its code rather than guessing a name from a different API's numbering.
// Accept explicit known brand names too, never free text/card descriptions.
const SAFE_BRAND = /^(?:[1-8]|visa|mastercard|diners(?: club)?|amex|american express|isracard|jcb|discover|maestro)$/i;
function safePaymentAttempt(row = {}) {
  const attempt = {};
  if (typeof row.processor_response_code === 'string' && /^\d{3}$/.test(row.processor_response_code)) attempt.processor_response_code = row.processor_response_code;
  for (const value of [row.card_brand, row.card_type_name]) {
    if (!['string', 'number'].includes(typeof value)) continue;
    const brand = String(value);
    if (SAFE_BRAND.test(brand)) { attempt.card_brand = brand; break; }
  }
  return attempt;
}
module.exports = { safePaymentAttempt };
