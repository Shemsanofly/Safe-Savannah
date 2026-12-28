// Day-by-day figures for the charts. No DOM in this file, so the test suite can load it.

const DAY_MS = 86_400_000;
const ms = (day) => Date.parse(`${day}T00:00:00Z`);
const iso = (t) => new Date(t).toISOString().slice(0, 10);

/** One entry for each day from `from` to `to` (YYYY-MM-DD, both included). A day with no record gets `zero`. */
export function fillDays(from, to, rows, zero) {
  const map = new Map(rows.map((d) => [d.day, d]));
  const out = [];
  for (let t = ms(from); t <= ms(to); t += DAY_MS) {
    const day = iso(t);
    out.push(map.get(day) || { day, ...zero });
  }
  return out;
}

/**
 * Incidents opened per day for the Dashboard, from the `perDay` list of /api/stats. That list leaves out
 * quiet days and counts guest SOS reports apart from wildlife incidents. The result has one entry for
 * every day from `days` days before `today` up to `today`, and never drops a record that falls outside them.
 */
export function incidentDays(perDay, days, today) {
  const rows = perDay.map((d) => ({ day: d.day, incidents: d.incidents + d.sos, sos: d.sos }));
  const known = [iso(ms(today) - days * DAY_MS), today, ...rows.map((d) => d.day)].sort();
  return fillDays(known[0], known.at(-1), rows, { incidents: 0, sos: 0 });
}
