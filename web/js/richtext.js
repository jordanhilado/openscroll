// SPDX-License-Identifier: MIT OR Apache-2.0
// Styled text: editing operations on runs, and line layout.
//
// A text element has a base `style` and `runs` of text, each with optional
// overrides in `s`. Positions are UTF-16 indices into the joined string, the
// same units a <textarea> uses.

// ------------------------------------------------------------------ editing

const same = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

const explode = (runs) => runs.flatMap((r) => Array.from({ length: r.t.length }, (_, i) => ({ c: r.t[i], s: r.s })));

function implode(chars) {
  const runs = [];
  for (const { c, s } of chars) {
    const last = runs.at(-1);
    if (last && same(last.s, s)) last.t += c;
    else runs.push(s && Object.keys(s).length ? { t: c, s } : { t: c });
  }
  return runs.length ? runs : [{ t: '' }];
}

/** Applies the difference between the old and new string, keeping styles in place. */
export function replaceText(runs, next, caretStyle) {
  const chars = explode(runs);
  const prev = chars.map((c) => c.c).join('');
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  let end = 0;
  while (end < prev.length - start && end < next.length - start && prev.at(-1 - end) === next.at(-1 - end)) end++;
  // New text continues the style before it, or the style of what it replaces.
  const replaced = prev.length - end > start;
  const s = caretStyle ?? (replaced ? chars[start] : chars[start - 1] ?? chars[start])?.s ?? (prev ? undefined : runs[0]?.s);
  const added = [...next.slice(start, next.length - end)].flatMap((ch) => ch.split('').map((c) => ({ c, s })));
  const out = [...chars.slice(0, start), ...added, ...chars.slice(prev.length - end)];
  return out.length ? implode(out) : [{ t: '', ...(s && { s }) }];
}

/** Sets style keys on [from, to). Values equal to the base style are dropped. */
export function styleRange(runs, base, from, to, patch) {
  return implode(
    explode(runs).map((ch, i) => {
      if (i < from || i >= to) return ch;
      const s = { ...ch.s, ...patch };
      for (const k of Object.keys(s)) if (s[k] === base[k]) delete s[k];
      return { c: ch.c, s: Object.keys(s).length ? s : undefined };
    }),
  );
}

/** The value of each style key over a range, or undefined where it varies. */
export function styleAt(el, from, to) {
  const out = { ...el.style };
  let pos = 0;
  let first = true;
  for (const r of el.runs) {
    const [a, b] = [pos, pos + r.t.length];
    pos = b;
    const touched = from === to ? (a < from && from <= b) || (from === 0 && a === 0) : a < to && b > from;
    if (!touched) continue;
    const s = { ...el.style, ...r.s };
    for (const k of Object.keys(out)) out[k] = first || out[k] === s[k] ? s[k] : undefined;
    first = false;
  }
  return out;
}

/** Sets style keys on the whole element, clearing overrides of those keys. */
export function styleAll(el, patch) {
  Object.assign(el.style, patch);
  el.runs = el.runs.map(({ t, s }) => {
    const rest = { ...s };
    for (const k of Object.keys(patch)) delete rest[k];
    return Object.keys(rest).length ? { t, s: rest } : { t };
  });
}

export function scaleText(el, k) {
  const round = (v) => Math.round(v * 10) / 10;
  el.style.size = round(el.style.size * k);
  for (const r of el.runs) if (r.s?.size) r.s.size = round(r.s.size * k);
  if (el.bg) for (const key of ['padX', 'padY', 'radius']) el.bg[key] = round(el.bg[key] * k);
  if (el.bg?.glass) for (const key of ['blur', 'bend']) el.bg.glass[key] = round(el.bg.glass[key] * k);
}

// ------------------------------------------------------------------- layout

export const fontOf = (s) => `${s.italic ? 'italic ' : ''}${s.weight} ${s.size}px "${s.font}", "Inter", sans-serif`;

let ruler;
let widths = new Map();
let layouts = new Map();

/** Call when fonts finish loading: all measurements may have changed. */
export function forgetMeasurements() {
  widths = new Map();
  layouts = new Map();
}

function measuringContext() {
  if (!ruler) {
    ruler = document.createElement('canvas').getContext('2d');
    ruler.textRendering = 'geometricPrecision';
  }
  return ruler;
}

const graphemes = globalThis.Intl?.Segmenter
  ? ((seg) => (t) => Array.from(seg.segment(t), (s) => s.segment))(new Intl.Segmenter(undefined, { granularity: 'grapheme' }))
  : (t) => [...t];

const shown = (t, s) => (s.upper ? t.toUpperCase() : t);
const spacingOf = (s) => (s.spacing / 100) * s.size;

export function measure(t, s) {
  if (!t) return 0;
  const font = fontOf(s);
  const key = `${font}|${s.spacing}|${s.upper ? 1 : 0}|${t}`;
  let w = widths.get(key);
  if (w === undefined) {
    const ctx = measuringContext();
    ctx.font = font;
    const display = shown(t, s);
    const spacing = spacingOf(s);
    w = spacing
      ? graphemes(display).reduce((sum, g) => sum + ctx.measureText(g).width + spacing, 0)
      : ctx.measureText(display).width;
    if (widths.size > 20000) widths.clear();
    widths.set(key, w);
  }
  return w;
}

function fontMetrics(s) {
  const key = `metrics|${fontOf(s)}`;
  let m = widths.get(key);
  if (!m) {
    const ctx = measuringContext();
    ctx.font = fontOf(s);
    const box = ctx.measureText('Hg');
    m = { ascent: box.fontBoundingBoxAscent, descent: box.fontBoundingBoxDescent };
    widths.set(key, m);
  }
  return m;
}

/** Characters to draw one by one when letter spacing is set, with their offsets. */
export function spaced(t, s) {
  const ctx = measuringContext();
  ctx.font = fontOf(s);
  const spacing = spacingOf(s);
  let x = 0;
  return graphemes(shown(t, s)).map((g) => {
    const at = x;
    x += ctx.measureText(g).width + spacing;
    return [g, at];
  });
}

/**
 * Breaks an element's text into lines of positioned fragments, with the origin
 * at the top left of the text box.
 */
export function layout(el) {
  const key = JSON.stringify([el.runs, el.style, el.align, el.leading, el.auto ? 0 : el.w]);
  const cached = layouts.get(el.id);
  if (cached?.key === key) return cached.value;
  const value = compute(el);
  if (layouts.size > 500) layouts.clear();
  layouts.set(el.id, { key, value });
  return value;
}

function compute(el) {
  // Pieces: runs cut at word boundaries and line breaks.
  const pieces = [];
  let pos = 0;
  for (const r of el.runs) {
    const style = { ...el.style, ...r.s };
    for (const t of r.t.match(/\n|[^\S\n]+|[^\s]+/g) ?? []) {
      pieces.push({ t, style, start: pos, end: pos + t.length, w: t === '\n' ? 0 : measure(t, style) });
      pos += t.length;
    }
  }

  const limit = el.auto ? Infinity : el.w;
  const lines = [];
  let line = { pieces: [], start: 0, w: 0 };
  const finish = (end, next) => {
    lines.push({ ...line, end });
    line = { pieces: [], start: next, w: 0 };
  };
  const add = (p) => {
    line.pieces.push(p);
    line.w += p.w;
  };
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.t === '\n') {
      finish(p.start, p.end);
      continue;
    }
    if (/^\s/.test(p.t)) {
      add(p); // spaces may hang over the edge
      continue;
    }
    // A word can consist of several pieces when its style changes midway.
    const word = [p];
    while (pieces[i + 1] && !/^\s/.test(pieces[i + 1].t)) word.push(pieces[++i]);
    const w = word.reduce((sum, q) => sum + q.w, 0);
    if (line.w + w > limit + 0.01 && line.pieces.length) finish(p.start, p.start);
    if (w <= limit + 0.01) {
      word.forEach(add);
      continue;
    }
    // Longer than the box: break between characters.
    for (const q of word) {
      let at = q.start;
      for (const g of graphemes(q.t)) {
        const gw = measure(g, q.style);
        if (line.w + gw > limit && line.pieces.length) finish(at, at);
        const last = line.pieces.at(-1);
        if (last?.broken === q) {
          last.t += g;
          last.end += g.length;
          line.w += gw;
        } else {
          add({ t: g, style: q.style, start: at, end: at + g.length, w: gw, broken: q });
        }
        at += g.length;
      }
    }
  }
  finish(pos, pos);

  let y = 0;
  for (const l of lines) {
    for (const p of l.pieces) if (p.broken) p.w = measure(p.t, p.style);
    // Trailing spaces and the last letter's spacing don't count for alignment.
    let w = l.pieces.reduce((sum, p) => sum + p.w, 0);
    for (let i = l.pieces.length - 1; i >= 0 && /^\s/.test(l.pieces[i].t); i--) w -= l.pieces[i].w;
    const last = l.pieces.findLast((p) => !/^\s/.test(p.t));
    if (last) w -= spacingOf(last.style);
    l.w = Math.max(0, w);

    const styles = l.pieces.length ? l.pieces.map((p) => p.style) : [styleOfEmpty(el, l.start)];
    const tallest = styles.reduce((a, b) => (b.size > a.size ? b : a));
    const ascent = Math.max(...styles.map((s) => fontMetrics(s).ascent));
    const descent = Math.max(...styles.map((s) => fontMetrics(s).descent));
    l.y = y;
    l.h = tallest.size * el.leading;
    l.baseline = y + (l.h - (ascent + descent)) / 2 + ascent;
    l.top = l.baseline - ascent;
    l.bottom = l.baseline + descent;
    y += l.h;
  }

  const w = el.auto ? Math.max(1, ...lines.map((l) => l.w)) : el.w;
  for (const l of lines) {
    l.x = el.align === 'center' ? (w - l.w) / 2 : el.align === 'right' ? w - l.w : 0;
    let x = l.x;
    for (const p of l.pieces) {
      p.x = x;
      x += p.w;
    }
  }
  return { lines, w, h: y, length: pos };
}

function styleOfEmpty(el, at) {
  const s = styleAt(el, at, at);
  return Object.fromEntries(Object.entries(el.style).map(([k, v]) => [k, s[k] ?? v]));
}

/** Text boxes follow their contents; keeps the aligned edge (or centre) in place. */
export function fitTextBox(el) {
  const l = layout(el);
  const [dw, dh] = [l.w - el.w, l.h - el.h];
  if (Math.abs(dw) < 0.01 && Math.abs(dh) < 0.01) return;
  // Anchor in the element's axes, then account for the rotated centre moving.
  const ax = el.align === 'center' ? 0 : el.align === 'right' ? -dw / 2 : dw / 2;
  const a = (el.rot * Math.PI) / 180;
  const cx = el.x + el.w / 2 + ax * Math.cos(a) - (dh / 2) * Math.sin(a);
  const cy = el.y + el.h / 2 + ax * Math.sin(a) + (dh / 2) * Math.cos(a);
  Object.assign(el, { w: l.w, h: l.h, x: cx - l.w / 2, y: cy - l.h / 2 });
}

// -------------------------------------------------------------------- caret

function lineAt(l, pos) {
  const i = l.lines.findIndex((line, n) => pos <= line.end && (pos < line.end || l.lines[n + 1]?.start !== pos));
  return i < 0 ? l.lines.length - 1 : i;
}

function xAt(line, pos) {
  for (const p of line.pieces) {
    if (pos <= p.end) return pos <= p.start ? p.x : p.x + measure(p.t.slice(0, pos - p.start), p.style);
  }
  const last = line.pieces.at(-1);
  return last ? last.x + last.w : line.x;
}

export function caretAt(l, pos) {
  const index = lineAt(l, pos);
  const line = l.lines[index];
  return { line: index, x: xAt(line, pos), top: line.top, bottom: line.bottom };
}

export function positionAt(l, x, y) {
  const line = l.lines.find((n) => y < n.y + n.h) ?? l.lines.at(-1);
  let best = { pos: line.start, d: Math.abs(x - xAt(line, line.start)) };
  for (const p of line.pieces) {
    let pos = p.start;
    for (const g of graphemes(p.t)) {
      pos += g.length;
      const d = Math.abs(x - (p.x + measure(p.t.slice(0, pos - p.start), p.style)));
      if (d < best.d) best = { pos, d };
    }
  }
  return best.pos;
}

/** Rectangles covering the selection, one per line. */
export function selectionRects(l, from, to) {
  return l.lines
    .filter((line) => line.start < to && line.end >= from)
    .map((line) => {
      const a = xAt(line, Math.max(from, line.start));
      const b = to > line.end ? xAt(line, line.end) + 8 : xAt(line, to);
      return { x: a, y: line.y, w: Math.max(2, b - a), h: line.h };
    });
}
