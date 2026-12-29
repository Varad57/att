'use strict';

const { ensureSchema } = require('./db');

const MONTH_PATTERN = /^\d{4}-\d{2}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Return { year, month, daysInMonth, startDate, endDate } for a YYYY-MM string.
 */
function getMonthRange(monthStr) {
  if (typeof monthStr !== 'string' || !MONTH_PATTERN.test(monthStr)) {
    throw new Error('Invalid month format, expected YYYY-MM');
  }
  const [yearStr, monStr] = monthStr.split('-');
  const year = Number(yearStr);
  const month = Number(monStr);
  if (month < 1 || month > 12) {
    throw new Error('Invalid month number');
  }
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const paddedMon = String(month).padStart(2, '0');
  const paddedLast = String(daysInMonth).padStart(2, '0');
  return {
    year,
    month,
    monthStr: `${year}-${paddedMon}`,
    daysInMonth,
    startDate: `${year}-${paddedMon}-01`,
    endDate: `${year}-${paddedMon}-${paddedLast}`
  };
}

/**
 * Return all Sunday YYYY-MM-DD dates in the given YYYY-MM month.
 */
function getSundaysInMonth(monthStr) {
  const { year, month, daysInMonth } = getMonthRange(monthStr);
  const paddedMon = String(month).padStart(2, '0');
  const sundays = [];
  for (let day = 1; day <= daysInMonth; day += 1) {
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (dt.getUTCDay() === 0) {
      sundays.push(`${year}-${paddedMon}-${String(day).padStart(2, '0')}`);
    }
  }
  return sundays;
}

function mapHolidayRow(row) {
  const dateVal =
    row.holiday_date instanceof Date
      ? row.holiday_date.toISOString().slice(0, 10)
      : String(row.holiday_date).slice(0, 10);
  return {
    date: dateVal,
    label: String(row.label || 'Holiday')
  };
}

/**
 * Create a holiday store backed by the MySQL `holidays` table.
 */
function createHolidayStore(db) {
  async function init() {
    await ensureSchema(db);
  }

  async function listByMonth(monthStr) {
    const { startDate, endDate } = getMonthRange(monthStr);
    const [rows] = await db.query(
      'SELECT holiday_date, label FROM holidays WHERE holiday_date >= ? AND holiday_date <= ? ORDER BY holiday_date ASC',
      [startDate, endDate]
    );
    return (rows || []).map(mapHolidayRow);
  }

  async function addHoliday(dateStr, label = 'National Holiday') {
    if (typeof dateStr !== 'string' || !DATE_PATTERN.test(dateStr)) {
      const err = new Error('Invalid date format, expected YYYY-MM-DD');
      err.statusCode = 400;
      throw err;
    }
    const cleanLabel = String(label || '').trim() || 'Holiday';
    await db.query(
      'INSERT INTO holidays (holiday_date, label) VALUES (?, ?) ON DUPLICATE KEY UPDATE label = VALUES(label)',
      [dateStr, cleanLabel]
    );
    return { date: dateStr, label: cleanLabel };
  }

  async function markSundays(monthStr) {
    const sundays = getSundaysInMonth(monthStr);
    if (sundays.length === 0) {
      return [];
    }
    const placeholders = sundays.map(() => '(?, ?)').join(', ');
    const params = sundays.flatMap((date) => [date, 'Sunday']);
    await db.query(
      `INSERT INTO holidays (holiday_date, label) VALUES ${placeholders} ON DUPLICATE KEY UPDATE label = VALUES(label)`,
      params
    );
    return sundays.map((date) => ({ date, label: 'Sunday' }));
  }

  async function removeHoliday(dateStr) {
    if (typeof dateStr !== 'string' || !DATE_PATTERN.test(dateStr)) {
      const err = new Error('Invalid date format, expected YYYY-MM-DD');
      err.statusCode = 400;
      throw err;
    }
    await db.query('DELETE FROM holidays WHERE holiday_date = ?', [dateStr]);
  }

  return {
    init,
    listByMonth,
    addHoliday,
    markSundays,
    removeHoliday
  };
}

module.exports = {
  MONTH_PATTERN,
  DATE_PATTERN,
  getMonthRange,
  getSundaysInMonth,
  createHolidayStore
};
