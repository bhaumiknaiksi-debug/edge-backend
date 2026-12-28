'use strict';

// NSE session start 09:15 IST (UTC+05:30); India does not use daylight savings.
// Uses date parts in Asia/Kolkata rather than constructing a fake "local" Date.
const NSE_FO_HOLIDAYS_2026 = new Set([
  '2026-01-26','2026-03-03','2026-03-26','2026-03-31','2026-04-03',
  '2026-04-14','2026-05-01','2026-05-28','2026-06-26','2026-09-14',
  '2026-10-02','2026-10-20','2026-11-10','2026-11-24','2026-12-25'
]);

// Official NSE Equity & Equity Derivatives weekday trading holidays for 2027
// (NSE Circular NSE/FAOP/78112 & NSE/CMTR/78111, Dec 22, 2026).
// Note: Oct 29, 2027 is regular closed with special Muhurat session only.
const NSE_FO_HOLIDAYS_2027 = new Set([
  '2027-01-26', // Republic Day
  '2027-03-10', // Id-Ul-Fitr (Ramadan Eid)
  '2027-03-22', // Holi
  '2027-03-26', // Good Friday
  '2027-04-14', // Dr. Baba Saheb Ambedkar Jayanti
  '2027-04-15', // Shri Ram Navami
  '2027-04-19', // Shri Mahavir Jayanti
  '2027-05-17', // Bakri Id
  '2027-06-16', // Muharram
  '2027-10-29'  // Diwali Laxmi Pujan (regular session closed; Muhurat session only)
]);

const DEFAULT_NSE_HOLIDAYS = new Set([...NSE_FO_HOLIDAYS_2026, ...NSE_FO_HOLIDAYS_2027]);

function istDateString(now = new Date()) {
  const fields = {};
  for (const part of new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now)) {
    if (part.type !== 'literal') fields[part.type] = part.value;
  }
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function calendarDteIST(expiryDateStr, now = new Date()) {
  if (typeof expiryDateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expiryDateStr)) return null;
  const expiryUtc = Date.parse(`${expiryDateStr}T00:00:00Z`);
  const todayUtc = Date.parse(`${istDateString(now)}T00:00:00Z`);
  if (!Number.isFinite(expiryUtc) || !Number.isFinite(todayUtc)) return null;
  return Math.max(0, Math.round((expiryUtc - todayUtc) / 86400000));
}

function nextMarketOpenIST(now = new Date(), holidays = DEFAULT_NSE_HOLIDAYS) {
  const fields = {};
  for (const part of new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now)) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  const today = Date.UTC(fields.year, fields.month - 1, fields.day);
  for (let offset = 0; offset < 30; offset++) {
    const utcDate = new Date(today + offset * 86400000);
    const iso = utcDate.toISOString().slice(0, 10);
    const dow = utcDate.getUTCDay();
    if (dow === 0 || dow === 6 || holidays.has(iso)) continue;
    // 09:15 IST corresponds to 03:45 UTC.
    const openUTC = utcDate.getTime() + 3 * 3600000 + 45 * 60000;
    if (openUTC > now.getTime()) return new Date(openUTC);
  }
  return null;
}

module.exports = {
  NSE_FO_HOLIDAYS_2026,
  NSE_FO_HOLIDAYS_2027,
  DEFAULT_NSE_HOLIDAYS,
  istDateString,
  calendarDteIST,
  nextMarketOpenIST
};
