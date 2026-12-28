'use strict';
const assert = require('node:assert/strict');
const { NSE_FO_HOLIDAYS_2027, DEFAULT_NSE_HOLIDAYS, istDateString, calendarDteIST, nextMarketOpenIST } = require('./marketClock');

const holiday = new Set(['2026-10-20']);
assert.equal(nextMarketOpenIST(new Date('2026-10-08T02:00:00Z'), holiday)?.toISOString(), '2026-10-08T03:45:00.000Z');
assert.equal(nextMarketOpenIST(new Date('2026-10-08T04:00:00Z'), holiday)?.toISOString(), '2026-10-09T03:45:00.000Z');
assert.equal(nextMarketOpenIST(new Date('2026-10-09T07:30:00Z'), holiday)?.toISOString(), '2026-10-12T03:45:00.000Z');
assert.equal(nextMarketOpenIST(new Date('2026-10-19T04:00:00Z'), holiday)?.toISOString(), '2026-10-21T03:45:00.000Z');
assert.equal(nextMarketOpenIST(new Date('2026-10-07T23:30:00Z'), holiday)?.toISOString(), '2026-10-08T03:45:00.000Z');

// 2027 NSE calendar checks (10 verified weekday closures)
assert.equal(NSE_FO_HOLIDAYS_2027.size, 10);
assert.equal(nextMarketOpenIST(new Date('2026-12-31T10:30:00Z'))?.toISOString(), '2027-01-01T03:45:00.000Z'); // Jan 1 2027 is open
assert.equal(nextMarketOpenIST(new Date('2027-01-25T10:30:00Z'))?.toISOString(), '2027-01-27T03:45:00.000Z'); // skips Republic Day Jan 26
assert.equal(nextMarketOpenIST(new Date('2027-04-13T10:30:00Z'))?.toISOString(), '2027-04-16T03:45:00.000Z'); // skips Apr 14 & Apr 15
assert.ok(DEFAULT_NSE_HOLIDAYS.has('2027-10-29'));

// IST DTE should match calendar date difference regardless of UTC midnight boundary
// 2026-12-28T20:00:00Z is 2026-12-29T01:30:00+05:30 (already expiry day in IST)
assert.equal(istDateString(new Date('2026-12-28T20:00:00Z')), '2026-12-29');
assert.equal(calendarDteIST('2026-12-29', new Date('2026-12-28T20:00:00Z')), 0);
assert.equal(calendarDteIST('2026-12-29', new Date('2026-12-28T10:00:00+05:30')), 1);
assert.equal(calendarDteIST('2026-12-29', new Date('2026-12-29T10:00:00+05:30')), 0);
assert.equal(calendarDteIST('2026-12-28', new Date('2026-12-29T10:00:00+05:30')), 0);
console.log('EDGE next market open and 2027 timezone tests PASS');
