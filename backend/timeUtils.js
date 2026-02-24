/**
 * Timezone-safe utility functions for CST (America/Chicago) time operations.
 * 
 * IMPORTANT: These functions avoid the unreliable pattern of:
 *   new Date(now.toLocaleString('en-US', { timeZone: tz }))
 * which creates a Date interpreted in the SERVER's local timezone, not the target timezone.
 * 
 * Instead, we use Intl.DateTimeFormat.formatToParts() which reliably returns
 * the correct date/time components in the specified timezone regardless of
 * what timezone the server is running in.
 */

const DEFAULT_TIMEZONE = 'America/Chicago';

/**
 * Get current date/time parts in the specified timezone.
 * @param {string} timezone - IANA timezone (default: 'America/Chicago')
 * @returns {object} - { year, month (1-indexed), day, hour (0-23), minute, second, weekday (string), dayOfWeek (0=Sun..6=Sat) }
 */
function getDateParts(timezone = DEFAULT_TIMEZONE) {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    weekday: 'long',
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const get = (type) => parts.find(p => p.type === type)?.value;

  const year = parseInt(get('year'));
  const month = parseInt(get('month'));
  const day = parseInt(get('day'));

  // Intl with hour12:false may return "24" for midnight in some environments
  let hour = parseInt(get('hour'));
  if (hour === 24) hour = 0;

  return {
    year,
    month,           // 1-indexed (1=January, 12=December)
    day,
    hour,            // 0-23
    minute: parseInt(get('minute')),
    second: parseInt(get('second')),
    weekday: get('weekday'),  // "Monday", "Tuesday", etc.
    // Calculate dayOfWeek (0=Sunday, 6=Saturday) reliably from the calendar date
    dayOfWeek: new Date(Date.UTC(year, month - 1, day, 12, 0, 0)).getUTCDay(),
  };
}

/**
 * Get a formatted timestamp string in the specified timezone (MM/DD/YYYY, HH:MM:SS)
 * @param {string} timezone - IANA timezone (default: 'America/Chicago')
 * @returns {string} - Formatted timestamp like "02/11/2026, 13:10:54"
 */
function getTimestamp(timezone = DEFAULT_TIMEZONE) {
  const p = getDateParts(timezone);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(p.month)}/${pad(p.day)}/${p.year}, ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

/**
 * Build a UTC Date object representing a calendar date (at noon UTC).
 * This is useful for date arithmetic without local timezone interference.
 * Date.UTC automatically handles overflow (e.g., day 32 of January = February 1).
 * @param {number} year
 * @param {number} month - 1-indexed (1=January)
 * @param {number} day
 * @returns {Date}
 */
function buildUTCDate(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

/**
 * Format a UTC Date object as "Weekday, Month Day, Year"
 * Use with dates created by buildUTCDate() to avoid local timezone issues.
 * @param {Date} utcDate - Date built with Date.UTC (use buildUTCDate helper)
 * @returns {string} - e.g., "Wednesday, February 11, 2026"
 */
function formatUTCDate(utcDate) {
  return utcDate.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

module.exports = {
  getDateParts,
  getTimestamp,
  buildUTCDate,
  formatUTCDate,
  DEFAULT_TIMEZONE,
};
