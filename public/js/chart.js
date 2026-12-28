// Bar chart of incidents opened per day, shared by Reports and the Dashboard.
// One series, so there is no legend: the panel title names it.
import { el } from './lib.js';

export const fmtDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
export const shortDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/**
 * Draws `days` (one entry per day, each with `day` and `incidents`) into `box`, and draws again when the box changes width.
 * `detail(d)` words a day's second figure for screen readers ("2 false alerts"); `note(d)` is its short form for the
 * tooltip ("2 false"), or '' to leave it out. Returns the observer: call disconnect() on it when the view goes away.
 */
export function drawDayChart(box, days, { detail, note }) {
  const draw = () => {
    const W = Math.max(280, box.clientWidth || 600);
    const H = 220;
    const pad = { l: 34, r: 8, t: 12, b: 28 };
    const max = Math.max(1, ...days.map((d) => d.incidents));
    const step = niceStep(max);
    const top = Math.ceil(max / step) * step;
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;
    const slot = plotW / days.length;
    const gap = Math.min(2 + slot * 0.25, 10);
    const bw = Math.max(1, slot - gap);
    const ns = 'http://www.w3.org/2000/svg';
    const svgEl = document.createElementNS(ns, 'svg');
    svgEl.setAttribute('class', 'chart-svg');
    svgEl.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svgEl.setAttribute('role', 'img');
    svgEl.setAttribute('aria-label', `Bar chart of incidents opened per day. Highest: ${max} in a day. Use the table view for exact values.`);
    const mk = (tag, attrs, text) => {
      const n = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      if (text !== undefined) n.textContent = text;
      svgEl.append(n);
      return n;
    };
    for (let v = 0; v <= top; v += step) {
      const y = pad.t + plotH - (v / top) * plotH;
      mk('line', { x1: pad.l, x2: W - pad.r, y1: y, y2: y, class: 'grid' });
      mk('text', { x: pad.l - 6, y: y + 4, 'text-anchor': 'end', class: 'axis-label' }, String(v));
    }
    const labelEvery = Math.ceil(days.length / Math.max(1, Math.floor(plotW / 64)));
    const tip = el('div', { class: 'chart-tip', hidden: true, role: 'status' });
    days.forEach((d, i) => {
      const x = pad.l + i * slot + gap / 2;
      const h = (d.incidents / top) * plotH;
      const base = pad.t + plotH;
      let bar = null;
      if (h > 0) {
        const r = Math.min(4, bw / 2, h);
        bar = mk('path', { class: 'bar', d: `M${x},${base} V${base - h + r} Q${x},${base - h} ${x + r},${base - h} H${x + bw - r} Q${x + bw},${base - h} ${x + bw},${base - h + r} V${base} Z` });
      }
      if (i % labelEvery === 0) mk('text', { x: x + bw / 2, y: H - 8, 'text-anchor': 'middle', class: 'axis-label' }, shortDay(d.day));
      const hit = mk('rect', { x: pad.l + i * slot, y: pad.t, width: slot, height: plotH, class: 'bar-hit', tabindex: '0',
        'aria-label': `${fmtDay(d.day)}: ${d.incidents} incident${d.incidents === 1 ? '' : 's'}, ${detail(d)}` });
      const show = () => {
        bar?.classList.add('is-hover');
        tip.hidden = false;
        tip.textContent = `${fmtDay(d.day)} · ${d.incidents} incident${d.incidents === 1 ? '' : 's'}${note(d) ? ` (${note(d)})` : ''}`;
        const scale = box.clientWidth / W;
        tip.style.left = `${(x + bw / 2) * scale}px`;
        tip.style.top = `${(base - h) * scale}px`;
      };
      const hide = () => {
        bar?.classList.remove('is-hover');
        tip.hidden = true;
      };
      hit.addEventListener('mouseenter', show);
      hit.addEventListener('focus', show);
      hit.addEventListener('mouseleave', hide);
      hit.addEventListener('blur', hide);
    });
    mk('line', { x1: pad.l, x2: W - pad.r, y1: pad.t + plotH, y2: pad.t + plotH, class: 'grid' });
    box.replaceChildren(svgEl, tip);
  };
  draw();
  let lastW = box.clientWidth;
  const resizeObs = new ResizeObserver(() => {
    if (Math.abs(box.clientWidth - lastW) > 4) {
      lastW = box.clientWidth;
      draw();
    }
  });
  resizeObs.observe(box);
  return resizeObs;
}

function niceStep(max) {
  if (max <= 5) return 1;
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
}
