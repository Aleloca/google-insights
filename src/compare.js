const DAY = 86400000;
const RATIO = new Set(['position', 'ctr']);

function parse(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
  if (!m) throw new Error(`Invalid date "${s}", expected YYYY-MM-DD`);
  return Date.UTC(+m[1], +m[2] - 1, +m[3]);
}
const fmt = (ms) => new Date(ms).toISOString().slice(0, 10);

export function previousPeriod(start, end) {
  const s = parse(start);
  const e = parse(end);
  if (e < s) throw new Error('endDate is before startDate');
  const days = Math.round((e - s) / DAY) + 1;
  return { start: fmt(s - days * DAY), end: fmt(s - DAY) };
}

export function withDeltas(curRows, prevRows, keyFields, metricFields) {
  const id = (r) => JSON.stringify(keyFields.map((k) => r[k] ?? null));
  const prev = new Map(prevRows.map((r) => [id(r), r]));
  const seen = new Set();
  const out = [];
  for (const r of curRows) {
    const p = prev.get(id(r));
    seen.add(id(r));
    const row = { ...r };
    for (const m of metricFields) {
      if (RATIO.has(m) && !p) {
        row[`prev_${m}`] = null;
        row[`delta_${m}`] = null;
        continue;
      }
      const pv = p?.[m] ?? 0;
      row[`prev_${m}`] = pv;
      row[`delta_${m}`] = (r[m] ?? 0) - pv;
    }
    out.push(row);
  }
  for (const p of prevRows) {
    if (seen.has(id(p))) continue;
    const row = {};
    for (const k of keyFields) row[k] = p[k];
    for (const m of metricFields) {
      row[`prev_${m}`] = p[m] ?? 0;
      if (RATIO.has(m)) { row[m] = null; row[`delta_${m}`] = null; continue; }
      row[m] = 0;
      row[`delta_${m}`] = -(p[m] ?? 0);
    }
    out.push(row);
  }
  return out;
}

export function totalsDelta(current, previous, metricFields) {
  const delta = {};
  for (const m of metricFields) delta[m] = (current?.[m] ?? 0) - (previous?.[m] ?? 0);
  return { current, previous, delta };
}

export function periodDays(start, end) {
  return Math.round((parse(end) - parse(start)) / DAY) + 1;
}

// Shift a YYYY-MM-DD or YYYYMMDD string by n days, preserving the format.
export function shiftDate(s, n) {
  const compact = /^\d{8}$/.test(s);
  const iso = compact ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : s;
  const out = fmt(parse(iso) + n * DAY);
  return compact ? out.replaceAll('-', '') : out;
}

const UNALIGNABLE = new Set([
  'dateHour', 'dateHourMinute', 'week', 'isoWeek', 'month', 'yearMonth', 'year', 'isoYear',
  'isoYearIsoWeek', 'nthDay', 'nthWeek', 'nthMonth', 'nthYear', 'nthHour', 'nthMinute', 'dayOfWeek', 'dayOfWeekName',
]);

export function assertComparable(dimensions) {
  const bad = dimensions.filter((d) => UNALIGNABLE.has(d));
  if (bad.length) {
    throw new Error(`compare is not supported with time dimension(s) ${bad.join(', ')}: periods cannot be aligned. Use the "date" dimension or no time dimension.`);
  }
}

// Compare rows, aligning previous-period rows by day offset when grouped by "date".
export function compareRows(cur, prev, dimensions, metrics, period) {
  assertComparable(dimensions);
  if (!dimensions.includes('date')) return withDeltas(cur, prev, dimensions, metrics);
  const days = periodDays(period.startDate, period.endDate);
  const shifted = prev.map((r) => ({ ...r, date: shiftDate(r.date, days) }));
  return withDeltas(cur, shifted, dimensions, metrics).map((r) => ({ ...r, prev_date: shiftDate(r.date, -days) }));
}
