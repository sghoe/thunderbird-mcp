// Pure core module: date range and sort order of message searches. No XPCOM, no imports; see attachment-source.sys.mjs.
//
// Invalid values are reported instead of being ignored: a search that drops
// an unreadable date silently returns mail from outside the wanted range.

const DAY_MS = 86400000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const given = (value) => value !== undefined && value !== null && value !== "";

// Returns { startTs, endTs, sortOrder } with timestamps in microseconds (as in
// Thunderbird's message headers; null: unbounded), or { error }.
export function parseSearchOptions({ startDate, endDate, sortOrder } = {}) {
  const start = given(startDate) ? new Date(startDate).getTime() : null;
  if (Number.isNaN(start)) return { error: `Invalid startDate: ${startDate}` };
  const end = given(endDate) ? new Date(endDate).getTime() : null;
  if (Number.isNaN(end)) return { error: `Invalid endDate: ${endDate}` };
  const order = given(sortOrder) ? String(sortOrder).trim().toLowerCase() : "desc";
  if (order !== "asc" && order !== "desc") {
    return { error: `Invalid sortOrder: "${sortOrder}". Must be one of: asc, desc` };
  }
  // A date without a time includes that whole day.
  const endOffset = end !== null && DATE_ONLY.test(String(endDate).trim()) ? DAY_MS : 0;
  return {
    startTs: start === null ? null : start * 1000,
    endTs: end === null ? null : (end + endOffset) * 1000,
    sortOrder: order,
  };
}
