import { expect, it } from 'vitest';
import { isHanukkahTourDate } from '../../src/data/hanukkahTour';
it.each(['2026-12-04','2026-12-10','2026-12-11','2027-12-24','2027-12-30','2027-12-31','2028-12-12','2028-12-14','2028-12-19'])('labels the verified Hanukkah evening %s', date => expect(isHanukkahTourDate(date)).toBe(true));
it.each(['2026-12-03','2026-12-12','2026-12-17','2027-12-23','2028-01-01','2028-12-11','2028-12-20','2029-12-06','2026-12-100',null])('does not label the non-holiday/unsupported date %s', date => expect(isHanukkahTourDate(date)).toBe(false));
