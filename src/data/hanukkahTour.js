// Tour-evening dates, inclusive. The holiday starts at sunset and its final day ends before the next evening.
// Verified: https://www.hebcal.com/holidays/chanukah-2026 (and -2027, -2028).
// This labels the tour only; availability and private-calendar blocks remain authoritative.
const evenings = [['2026-12-04', '2026-12-11'], ['2027-12-24', '2027-12-31'], ['2028-12-12', '2028-12-19']];
export function isHanukkahTourDate(date) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    && evenings.some(([first, last]) => date >= first && date <= last);
}
export function hanukkahTourCopy(language = 'he') {
  return String(language).startsWith('en')
    ? { headline: 'Hanukkah in Bnei Brak: a menorah tour', badge: 'Menorah tour' }
    : { headline: 'בחנוכה: סיור חנוכיות בבני ברק', badge: 'סיור חנוכיות' };
}
