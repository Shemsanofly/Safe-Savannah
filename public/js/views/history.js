// History & reports: summaries derived only from stored records, per-day chart with table view, CSV export.
import { api, BOOT, clear, el, fmtDuration, icon, lodgeToday, qs } from '../lib.js';
import { drawDayChart, fmtDay } from '../chart.js';
import { fillDays } from '../days.js';

const PRESETS = [
  { id: 'today', label: 'Today', days: 0 },
  { id: '7', label: 'Last 7 days', days: 6 },
  { id: '30', label: 'Last 30 days', days: 29 },
  { id: '90', label: 'Last 90 days', days: 89 },
];
const SOURCES = [
  { value: '', label: 'All sources' },
  { value: 'inference', label: 'Real detections only' },
  { value: 'simulated,synthetic', label: 'Simulated & test only' },
];

export function mount(main, ctx) {
  let range = initialRange(ctx.params);
  let controller = null;
  let summary = null;

  const presetSeg = el('div', { class: 'seg', role: 'group', 'aria-label': 'Date range' });
  const fromIn = el('input', { type: 'date', id: 'h-from', value: range.from, max: lodgeToday() });
  const toIn = el('input', { type: 'date', id: 'h-to', value: range.to, max: lodgeToday() });
  const sourceSeg = el('div', { class: 'seg', role: 'group', 'aria-label': 'Detection source' });
  const rangeErr = el('p', { class: 'field-error', hidden: true, role: 'alert' });
  const body = el('div', { 'aria-live': 'polite' });
  const actions = el('div', { class: 'page-actions' });

  main.append(
    el('div', { class: 'page-head' },
      el('div', {}, el('h1', {}, 'Reports'), el('p', { class: 'sub' }, 'How incidents were handled over a period.')),
      actions),
    el('div', { class: 'filters' },
      el('div', { class: 'chip-scroll' }, presetSeg),
      el('details', { class: 'more-filters', open: window.matchMedia('(min-width: 721px)').matches || undefined },
        el('summary', {}, icon('filter', 'icon icon-sm'), el('span', {}, 'Custom dates & source')),
        el('div', { class: 'filters-row' },
          el('div', { class: 'field' }, el('label', { for: 'h-from' }, 'From'), fromIn),
          el('div', { class: 'field' }, el('label', { for: 'h-to' }, 'To'), toIn),
          el('div', { class: 'field grow' }, el('span', { class: 'label' }, 'Source'), sourceSeg))),
      rangeErr),
    body,
  );

  function renderControls() {
    clear(presetSeg, PRESETS.map((p) => el('button', {
      type: 'button', 'aria-pressed': String(range.preset === p.id),
      onclick: () => setRange({ preset: p.id, from: lodgeToday(-p.days), to: lodgeToday() }),
    }, icon('calendar', 'icon icon-sm'), p.label)));
    clear(sourceSeg, SOURCES.map((s) => el('button', { type: 'button', 'aria-pressed': String(range.source === s.value), onclick: () => setRange({ source: s.value }) }, s.label)));
    fromIn.value = range.from;
    toIn.value = range.to;
    const listQs = qs({ from: range.from, to: range.to, source: range.source });
    clear(actions,
      el('a', { class: 'btn', href: `#/incidents${listQs}` }, icon('incident'), 'View incidents'),
      BOOT.permissions?.canExport ? el('a', { class: 'btn btn-primary', href: `/api/incidents/export.csv${listQs}`, download: '' }, icon('download'), 'Export CSV') : null);
  }

  for (const d of [fromIn, toIn]) d.addEventListener('change', () => setRange({ preset: 'custom', from: fromIn.value, to: toIn.value }));

  function setRange(patch) {
    const next = { ...range, ...patch };
    if (!next.from || !next.to || next.from > next.to) {
      rangeErr.hidden = false;
      clear(rangeErr, icon('alert', 'icon icon-sm'), 'Choose a start date on or before the end date.');
      fromIn.setAttribute('aria-invalid', 'true');
      return;
    }
    rangeErr.hidden = true;
    fromIn.removeAttribute('aria-invalid');
    range = next;
    ctx.navigate(`#/history${qs({ from: range.from, to: range.to, source: range.source, preset: range.preset })}`, { replace: true });
  }

  async function load() {
    renderControls();
    controller?.abort();
    controller = new AbortController();
    clear(body, el('div', { class: 'view-loading' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Calculating…'));
    try {
      summary = await api.get(`/api/reports/summary${qs({ from: range.from, to: range.to, source: range.source })}`, { signal: controller.signal });
      render();
    } catch (err) {
      if (err.name === 'AbortError') return;
      clear(body, el('div', { class: 'alert alert-error', role: 'alert' }, icon('alert'), el('div', { class: 'grow' }, el('strong', {}, 'Could not load the report. '), err.message),
        el('button', { type: 'button', class: 'btn btn-sm', onclick: load }, 'Try again')));
    }
  }

  function render() {
    const s = summary;
    const rangeLabel = `${fmtDay(s.range.from)} – ${fmtDay(s.range.to)}`;
    const sourceLabel = SOURCES.find((x) => x.value === (range.source || ''))?.label || 'All sources';
    const caveat = el('p', { class: 'hint report-note' }, icon('info', 'icon icon-sm'),
      ` Counts of stored records${range.source ? '' : ' (including simulated and test incidents)'}, by day in lodge time (${BOOT.timeZone}). They show how alerts were handled, not how many animals were missed.`);

    if (s.totals.incidents === 0) {
      clear(body, el('div', { class: 'panel', style: null }, el('div', { class: 'empty' }, icon('chart'),
        el('strong', {}, 'No incidents were opened in this range'),
        el('p', {}, `${rangeLabel} · ${sourceLabel}. There is nothing to summarise, so no averages are shown.`))));
      return;
    }
    const t = s.totals;
    const a = s.acknowledgement;

    const tiles = el('div', { class: 'tiles' },
      tile('incident', 'Opened', String(t.incidents), null, null),
      tile('check-circle', 'Resolved', String(t.closed), null, pct(t.closed, t.incidents)),
      tile('x', 'False alarms', String(t.falseAlerts), null, pct(t.falseAlerts, t.incidents)),
      tile('clock', 'Still open', String(t.open + t.acknowledged), null, t.open ? `${t.open} with nobody responding` : 'All have a responder', t.open ? 'urgent' : ''),
      a.count
        ? tile('user', 'Time to respond', ...durParts(a.medianSeconds), `Typical (median) · longest ${fmtDuration(a.maxSeconds)}`)
        : tile('user', 'Time to respond', '—', null, 'Nobody responded in this range'),
      s.resolution.count
        ? tile('check', 'Time to resolve', ...durParts(s.resolution.medianSeconds), 'Typical (median)')
        : tile('check', 'Time to resolve', '—', null, 'Nothing resolved in this range'),
    );

    const days = fillDays(s.range.from, s.range.to, s.perDay, { incidents: 0, falseAlerts: 0 });
    const chartBox = el('div', { class: 'chart' });
    const tableView = el('details', {}, el('summary', { class: 'small strong' }, 'Show as table'),
      el('div', { class: 'table-wrap', style: null }, el('table', { class: 'data' },
        el('caption', { class: 'sr-only' }, 'Incidents opened per day'),
        el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, `Day (${BOOT.timeZone})`), el('th', { scope: 'col', class: 'num' }, 'Incidents opened'), el('th', { scope: 'col', class: 'num' }, 'Of which false alerts'))),
        el('tbody', {}, days.map((d) => el('tr', {}, el('td', {}, fmtDay(d.day)), el('td', { class: 'num' }, d.incidents), el('td', { class: 'num' }, d.falseAlerts)))))));

    const maxZone = Math.max(...s.byZone.map((z) => z.n), 1);
    const bySource = Object.entries(s.bySource).map(([k, n]) => `${{ inference: 'Real detection', simulated: 'Simulated', synthetic: 'Test data' }[k] || k}: ${n}`).join(' · ');

    clear(body, el('div', { class: 'section' }, tiles),
      el('div', { class: 'cols-2 section' },
        el('section', { class: 'panel', 'aria-labelledby': 'perday-title' },
          el('div', { class: 'panel-head' }, el('h2', { id: 'perday-title' }, 'Incidents opened per day'), el('span', { class: 'muted small' }, `${rangeLabel} · ${sourceLabel}`)),
          el('div', { class: 'panel-body stack' }, chartBox, tableView)),
        el('section', { class: 'panel', 'aria-labelledby': 'zone-title' },
          el('div', { class: 'panel-head' }, el('h2', { id: 'zone-title' }, 'Incidents by zone')),
          el('div', { class: 'panel-body stack' },
            el('div', { class: 'bar-list' }, s.byZone.map((z) => el('div', { class: 'bar-row' },
              el('span', { class: 'strong' }, z.zone_label),
              el('span', { class: 'bar-track', 'aria-hidden': 'true' }, sized(el('span', { class: 'bar-fill' }), z.n / maxZone)),
              el('span', { class: 'num strong' }, String(z.n))))),
            el('p', { class: 'small muted' }, `By detection source — ${bySource}.`)))));
    body.append(caveat);
    chart?.disconnect();
    chart = drawDayChart(chartBox, days, {
      detail: (d) => `${d.falseAlerts} false alert${d.falseAlerts === 1 ? '' : 's'}`,
      note: (d) => (d.falseAlerts ? `${d.falseAlerts} false` : ''),
    });
  }

  let chart = null;

  load();
  return {
    onParams(p) {
      range = initialRange(p);
      load();
    },
    destroy() {
      controller?.abort();
      chart?.disconnect();
    },
  };
}

function initialRange(p) {
  const valid = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  if (valid(p.from) && valid(p.to)) return { from: p.from, to: p.to, source: p.source || '', preset: p.preset || 'custom' };
  return { from: lodgeToday(-6), to: lodgeToday(), source: p.source || '', preset: '7' };
}

const pct = (n, total) => (total ? `${Math.round((n / total) * 100)}% of incidents opened` : '');
function durParts(seconds) {
  if (seconds < 1) return ['< 1', 'second'];
  if (seconds < 10) return [seconds.toFixed(1), 'seconds'];
  if (seconds < 60) return [String(Math.round(seconds)), 'seconds'];
  if (seconds < 3600) return [(seconds / 60).toFixed(1), 'minutes'];
  return [(seconds / 3600).toFixed(1), 'hours'];
}
function tile(iconId, label, value, unit, note, tone = '') {
  return el('div', { class: `tile ${tone ? `is-${tone}` : ''}` },
    el('span', { class: 'tile-label' }, icon(iconId, 'icon icon-sm'), label),
    el('span', { class: 'tile-value' }, value, unit ? el('span', { class: 'unit' }, unit) : null),
    note ? el('span', { class: 'tile-note' }, note) : null);
}
function sized(node, frac) {
  node.style.width = `${Math.max(2, Math.round(frac * 100))}%`;
  return node;
}
