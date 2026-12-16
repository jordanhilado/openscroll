// SPDX-License-Identifier: MIT OR Apache-2.0
// Pure geometry: frames, crops, hit testing, resizing and snapping.

export const rad = (deg) => (deg * Math.PI) / 180;
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

export function rotate(x, y, deg) {
  const [s, c] = [Math.sin(rad(deg)), Math.cos(rad(deg))];
  return { x: x * c - y * s, y: x * s + y * c };
}

/** A point in the element's own axes, relative to its centre. */
export function toLocal(el, p) {
  const c = center(el);
  return rotate(p.x - c.x, p.y - c.y, -el.rot);
}

export function toWorld(el, local) {
  const c = center(el);
  const p = rotate(local.x, local.y, el.rot);
  return { x: p.x + c.x, y: p.y + c.y };
}

/** Axis-aligned bounds after rotation. */
export function bounds(el) {
  if (!el.rot) return { x: el.x, y: el.y, w: el.w, h: el.h };
  const [s, c] = [Math.abs(Math.sin(rad(el.rot))), Math.abs(Math.cos(rad(el.rot)))];
  const w = el.w * c + el.h * s;
  const h = el.w * s + el.h * c;
  const m = center(el);
  return { x: m.x - w / 2, y: m.y - h / 2, w, h };
}

export function union(boxes) {
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x, y,
    w: Math.max(...boxes.map((b) => b.x + b.w)) - x,
    h: Math.max(...boxes.map((b) => b.y + b.h)) - y,
  };
}

export const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** How far an element paints outside its box: shadow and text background. */
export function paintMargin(el) {
  const s = el.shadow;
  const shadow = s ? s.blur * 1.5 + Math.max(Math.abs(s.x), Math.abs(s.y)) : 0;
  return shadow + (el.bg ? Math.max(el.bg.padX, el.bg.padY) : 0) + (el.type === 'text' ? el.style.size * 0.4 : 0);
}

export function hit(el, p, slop = 0) {
  const l = toLocal(el, p);
  if (Math.abs(l.x) > el.w / 2 + slop || Math.abs(l.y) > el.h / 2 + slop) return false;
  const round = (el.type === 'media' && el.mask === 'circle') || (el.type === 'shape' && el.shape === 'ellipse');
  return !round || (l.x / (el.w / 2 + slop)) ** 2 + (l.y / (el.h / 2 + slop)) ** 2 <= 1;
}

// ------------------------------------------------------------------ frames

/**
 * Splits a media frame into the box it paints and the window the picture shows
 * through, both relative to the element's centre. "Contain" shrinks the box to
 * the picture, so corners, borders and shadows hug the photo itself.
 */
export function frameBoxes(el, iw, ih) {
  let { w, h } = el;
  if (el.fit === 'contain' && el.mask !== 'polaroid') {
    const sideways = Math.round(el.crop.rot / 90) % 2 !== 0;
    const ratio = sideways ? ih / iw : iw / ih;
    if (w / h > ratio) w = h * ratio;
    else h = w / ratio;
  }
  const box = { x: -w / 2, y: -h / 2, w, h };
  if (el.mask !== 'polaroid') return { box, window: box };
  const m = Math.min(w, h) * 0.06;
  return { box, window: { x: box.x + m, y: box.y + m, w: w - 2 * m, h: h - m - Math.min(w, h) * 0.2 } };
}

/**
 * Places the whole picture so that it covers the window. Returns the picture's
 * centre (relative to the element's centre), scale, angle and the pan range.
 * The editor and the video export both use exactly this.
 */
export function placePicture(window, crop, iw, ih) {
  const [s, c] = [Math.abs(Math.sin(rad(crop.rot))), Math.abs(Math.cos(rad(crop.rot)))];
  // The window's extent along the picture's own axes.
  const ew = window.w * c + window.h * s;
  const eh = window.w * s + window.h * c;
  const scale = Math.max(ew / iw, eh / ih) * Math.max(1, crop.zoom);
  const slack = { x: iw * scale - ew, y: ih * scale - eh };
  const pan = rotate((0.5 - crop.x) * slack.x, (0.5 - crop.y) * slack.y, crop.rot);
  return {
    x: window.x + window.w / 2 + pan.x,
    y: window.y + window.h / 2 + pan.y,
    scale, slack, extent: { w: ew, h: eh },
    rot: crop.rot, flipX: crop.flipX, flipY: crop.flipY,
  };
}

/** The part of the picture the window shows, in source pixels. */
export function visibleSource(place, crop, iw, ih) {
  const w = place.extent.w / place.scale;
  const h = place.extent.h / place.scale;
  const x = crop.x * (iw - w);
  const y = crop.y * (ih - h);
  return [crop.flipX ? iw - w - x : x, crop.flipY ? ih - h - y : y, w, h];
}

/** Pans by a drag given in the element's axes. */
export function panCrop(crop, place, dx, dy) {
  const d = rotate(dx, dy, -crop.rot);
  const move = (focus, delta, slack) => (slack > 0.5 ? clamp(focus - delta / slack, 0, 1) : focus);
  return { ...crop, x: move(crop.x, d.x, place.slack.x), y: move(crop.y, d.y, place.slack.y) };
}

/** Zooms while keeping the picture point under `p` (element axes) in place. */
export function zoomCrop(window, crop, iw, ih, factor, p) {
  const zoom = clamp(crop.zoom * factor, 1, 12);
  const before = placePicture(window, crop, iw, ih);
  const after = placePicture(window, { ...crop, zoom, x: 0.5, y: 0.5 }, iw, ih);
  const k = after.scale / before.scale;
  const want = { x: p.x - (p.x - before.x) * k, y: p.y - (p.y - before.y) * k };
  const d = rotate(want.x - (window.x + window.w / 2), want.y - (window.y + window.h / 2), -crop.rot);
  const focus = (delta, slack) => (slack > 0.5 ? clamp(0.5 - delta / slack, 0, 1) : 0.5);
  return { ...crop, zoom, x: focus(d.x, after.slack.x), y: focus(d.y, after.slack.y) };
}

// ---------------------------------------------------------------- resizing

export const HANDLES = [
  ['nw', -1, -1], ['n', 0, -1], ['ne', 1, -1], ['e', 1, 0],
  ['se', 1, 1], ['s', 0, 1], ['sw', -1, 1], ['w', -1, 0],
];

/** Resizes a box by dragging handle (hx, hy) to `p`, keeping the opposite side still. */
export function resizeBox(start, hx, hy, p, { keepRatio = false, fromCenter = false, min = 8 } = {}) {
  const l = toLocal(start, p);
  const anchor = fromCenter ? { x: 0, y: 0 } : { x: (-hx * start.w) / 2, y: (-hy * start.h) / 2 };
  const grow = fromCenter ? 2 : 1;
  let w = hx ? Math.max(min, (l.x - anchor.x) * hx * grow) : start.w;
  let h = hy ? Math.max(min, (l.y - anchor.y) * hy * grow) : start.h;
  if (keepRatio) {
    const k = hx && hy ? Math.max(w / start.w, h / start.h) : hx ? w / start.w : h / start.h;
    w = Math.max(min, start.w * k);
    h = Math.max(min, start.h * k);
  }
  const c = toWorld(start, fromCenter ? { x: 0, y: 0 } : { x: anchor.x + (hx * w) / 2, y: anchor.y + (hy * h) / 2 });
  return { x: c.x - w / 2, y: c.y - h / 2, w, h };
}

// ---------------------------------------------------------------- snapping

/** Lines worth snapping to: slide edges and centres, canvas thirds of height, other elements. */
export function snapTargets(slides, W, H, others) {
  const xs = [];
  for (let i = 0; i <= slides; i++) {
    xs.push(i * W);
    if (i < slides) xs.push((i + 0.5) * W);
  }
  const ys = [0, H / 2, H];
  for (const b of others) {
    xs.push(b.x, b.x + b.w / 2, b.x + b.w);
    ys.push(b.y, b.y + b.h / 2, b.y + b.h);
  }
  return { xs, ys };
}

/** The smallest move that puts one of `points` on one of `lines`. */
export function snapAxis(points, lines, distance) {
  let best = null;
  for (const p of points) {
    for (const line of lines) {
      const d = line - p;
      if (Math.abs(d) <= distance && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, line };
    }
  }
  return best;
}

export function align(boxes, target, how) {
  return boxes.map((b) => ({
    left: { x: target.x }, centerX: { x: target.x + (target.w - b.w) / 2 }, right: { x: target.x + target.w - b.w },
    top: { y: target.y }, centerY: { y: target.y + (target.h - b.h) / 2 }, bottom: { y: target.y + target.h - b.h },
  }[how]));
}

/** Equal gaps between boxes; the outermost two stay put. Returns the new positions. */
export function distribute(boxes, axis) {
  const size = axis === 'x' ? 'w' : 'h';
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[a][axis] - boxes[b][axis]);
  const first = boxes[order[0]];
  const last = boxes[order.at(-1)];
  const total = boxes.reduce((sum, b) => sum + b[size], 0);
  const gap = (last[axis] + last[size] - first[axis] - total) / (boxes.length - 1);
  const out = [];
  let at = first[axis];
  for (const i of order) {
    out[i] = at;
    at += boxes[i][size] + gap;
  }
  return out;
}
