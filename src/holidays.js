'use strict';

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
  return {
    date: String(row.holiday_date),
    label: String(row.label || 'Holiday')
  };
}

/**
 * Create a holiday store backed by the Supabase `holidays` table.
 */
function createHolidayStore(supabase) {
  async function init() {
    // Schema is managed via supabase/schema.sql
  }

  async function listByMonth(monthStr) {
    const { startDate, endDate } = getMonthRange(monthStr);
    const { data, error } = await supabase
      .from('holidays')
      .select('holiday_date, label')
      .gte('holiday_date', startDate)
      .lte('holiday_date', endDate)
      .order('holiday_date', { ascending: true });

    if (error) {
      throw new Error(`Failed to fetch holidays: ${error.message}`);
    }
    return (data || []).map(mapHolidayRow);
  }

  async function addHoliday(dateStr, label = 'National Holiday') {
    if (typeof dateStr !== 'string' || !DATE_PATTERN.test(dateStr)) {
      const err = new Error('Invalid date format, expected YYYY-MM-DD');
      err.statusCode = 400;
      throw err;
    }
    const cleanLabel = String(label || '').trim() || 'Holiday';
    const { data, error } = await supabase
      .from('holidays')
      .upsert(
        { holiday_date: dateStr, label: cleanLabel },
        { onConflict: 'holiday_date' }
      )
      .select('holiday_date, label')
      .single();

    if (error) {
      throw new Error(`Failed to save holiday: ${error.message}`);
    }
    return mapHolidayRow(data);
  }

  async function markSundays(monthStr) {
    const sundays = getSundaysInMonth(monthStr);
    if (sundays.length === 0) {
      return [];
    }
    const rows = sundays.map((date) => ({ holiday_date: date, label: 'Sunday' }));
    const { data, error } = await supabase
      .from('holidays')
      .upsert(rows, { onConflict: 'holiday_date' })
      .select('holiday_date, label');

    if (error) {
      throw new Error(`Failed to mark Sundays: ${error.message}`);
    }
    return (data || []).map(mapHolidayRow);
  }

  async function removeHoliday(dateStr) {
    if (typeof dateStr !== 'string' || !DATE_PATTERN.test(dateStr)) {
      const err = new Error('Invalid date format, expected YYYY-MM-DD');
      err.statusCode = 400;
      throw err;
    }
    const { error } = await supabase
      .from('holidays')
      .delete()
      .eq('holiday_date', dateStr);

    if (error) {
      throw new Error(`Failed to remove holiday: ${error.message}`);
    }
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
