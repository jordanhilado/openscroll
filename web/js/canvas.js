// SPDX-License-Identifier: MIT OR Apache-2.0
// The editing canvas: view, pointer interaction and everything drawn on top of
// the artwork (handles, guides, slide numbers, overlays).

import * as geo from './geometry.js';
import { library, pollLibrary } from './media.js';
import { cloneElements, heightOf, slideOf, stripWidth, W } from './model.js';
import { anyPlaying, forgetExcept, isPlaying, liveEnv, play, setOnFrame, stop, tick } from './playback.js';
import { drawStrip, isVideo, mediaGeometry, outline } from './render.js';
import { fitTextBox, scaleText } from './richtext.js';
import { commit, on, only, revert, select, selected, store, touch } from './store.js';
import { drawTextCursor, editing, focusTextEditor, startEditing, stopEditing, textPointerDown, textPointerMove } from './textedit.js';
import { isMac } from './ui.js';

const ACCENT = '#ffb829';
const GUIDE = '#ff3d8b';
const HANDLE = 9;

const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');
export const view = { x: 0, y: 0, zoom: 0.3 };
export const options = { safe: false, grid: false, snap: true, ...JSON.parse(localStorage.getItem('openscroll.view') ?? '{}') };

let crop = null; // id of the frame being cropped
let drag = null; // the pointer interaction in progress
let guides = [];
let hover = null;
let dropTarget = null;
let spaceDown = false;
let dirty = true;
let hooks = { openMedia() {}, contextMenu() {}, viewChanged() {} };

export const invalidate = () => { dirty = true; };
export const cropping = () => store.project.elements.find((e) => e.id === crop);

export function setOption(key, value) {
  options[key] = value;
  localStorage.setItem('openscroll.view', JSON.stringify(options));
  invalidate();
}

// -------------------------------------------------------------------- view

const dpr = () => window.devicePixelRatio || 1;
const toStrip = (e) => {
  const r = canvas.getBoundingClientRect();
  return { x: view.x + (e.clientX - r.left) / view.zoom, y: view.y + (e.clientY - r.top) / view.zoom };
};

function clampView() {
  const [vw, vh] = [canvas.clientWidth / view.zoom, canvas.clientHeight / view.zoom];
  const [sw, sh] = [stripWidth(store.project), heightOf(store.project)];
  // Always keep some of the strip in sight.
  view.x = geo.clamp(view.x, -vw * 0.75, sw - vw * 0.25);
  view.y = geo.clamp(view.y, -vh * 0.75, sh - vh * 0.25);
  if (sh + 120 / view.zoom < vh) view.y = (sh - vh) / 2;
}

export function zoomAt(factor, cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2) {
  const zoom = geo.clamp(view.zoom * factor, 0.03, 4);
  const p = { x: view.x + cx / view.zoom, y: view.y + cy / view.zoom };
  Object.assign(view, { zoom, x: p.x - cx / zoom, y: p.y - cy / zoom });
  viewChanged();
}

function viewChanged() {
  clampView();
  invalidate();
  hooks.viewChanged();
}

/** Fits the given strip range into view. */
export function zoomTo(x, w) {
  const H = heightOf(store.project);
  const [cw, ch] = [canvas.clientWidth, canvas.clientHeight];
  if (!cw || !ch) return;
  view.zoom = geo.clamp(Math.min((cw - 60) / w, (ch - 90) / H), 0.03, 4);
  view.x = x + w / 2 - cw / view.zoom / 2;
  view.y = H / 2 - ch / view.zoom / 2;
  viewChanged();
}

export const zoomToFit = () => zoomTo(0, stripWidth(store.project));
export const currentSlide = () =>
  geo.clamp(Math.floor((view.x + canvas.clientWidth / view.zoom / 2) / W), 0, store.project.slides.length - 1);

export function showSlide(index) {
  const span = canvas.clientWidth / view.zoom;
  if (span < W * 0.8) zoomTo(index * W, W);
  view.x = (index + 0.5) * W - canvas.clientWidth / view.zoom / 2;
  viewChanged();
}

export const viewCenter = () => ({
  x: geo.clamp(view.x + canvas.clientWidth / view.zoom / 2, 0, stripWidth(store.project)),
  y: geo.clamp(view.y + canvas.clientHeight / view.zoom / 2, 0, heightOf(store.project)),
});

function resize() {
  const [w, h] = [canvas.parentElement.clientWidth, canvas.parentElement.clientHeight];
  Object.assign(canvas.style, { width: `${w}px`, height: `${h}px` });
  Object.assign(canvas, { width: Math.round(w * dpr()), height: Math.round(h * dpr()) });
  if (store.project) viewChanged();
}

// ----------------------------------------------------------------- drawing

export const stats = { frames: 0, time: 0 };

function frame() {
  requestAnimationFrame(frame);
  if (!store.project) return;
  if (tick()) dirty = true;
  if (!dirty) return;
  dirty = false;
  const t = performance.now();
  draw();
  stats.frames++;
  stats.time += performance.now() - t;
}

const px = () => 1 / view.zoom; // one screen pixel in strip units

function stripTransform() {
  const s = view.zoom * dpr();
  ctx.setTransform(s, 0, 0, s, -view.x * s, -view.y * s);
}

export function draw() {
  const { project } = store;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#101112';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawStrip(ctx, project, liveEnv, { x: view.x, y: view.y, scale: view.zoom * dpr() });
  ctx.save();
  stripTransform();
  drawSlideMarks();
  if (options.grid) drawGridCrop();
  if (options.safe) drawSafeZones();
  const c = cropping();
  if (c) drawCrop(c);
  else drawSelection();
  drawPlayButtons();
  if (dropTarget) strokeElement(dropTarget, 4 * px(), ACCENT);
  drawGuides();
  if (drag?.kind === 'marquee') drawMarquee();
  ctx.restore();
}

function drawSlideMarks() {
  const H = heightOf(store.project);
  const n = store.project.slides.length;
  const current = currentSlide();
  ctx.font = `600 ${12 * px()}px Inter, sans-serif`;
  ctx.textBaseline = 'alphabetic';
  for (let i = 0; i <= n; i++) {
    if (i > 0 && i < n) {
      // Light over dark, so that the line shows on any photo.
      for (const [color, offset] of [['rgba(0,0,0,.55)', 0], ['rgba(255,255,255,.85)', 5]]) {
        ctx.strokeStyle = color;
        ctx.lineWidth = px();
        ctx.setLineDash([5 * px(), 5 * px()]);
        ctx.lineDashOffset = offset * px();
        ctx.beginPath();
        ctx.moveTo(i * W, 0);
        ctx.lineTo(i * W, H);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    if (i < n) {
      ctx.fillStyle = i === current ? '#e8e9ea' : '#7b8087';
      ctx.fillText(String(i + 1), i * W + 2 * px(), -8 * px());
    }
  }
}

/** The cover as cropped to 3:4 in the profile grid. */
function drawGridCrop() {
  const H = heightOf(store.project);
  const w = Math.min(W, H * 0.75);
  const h = Math.min(H, W / 0.75);
  const [x, y] = [(W - w) / 2, (H - h) / 2];
  ctx.fillStyle = 'rgba(0,0,0,.6)';
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.rect(x, y, w, h);
  ctx.fill('evenodd');
  ctx.strokeStyle = ACCENT;
  ctx.lineWidth = 1.5 * px();
  ctx.strokeRect(x, y, w, h);
  label('Profile grid', x + 8 * px(), y + h - 10 * px());
}

/** Where the app draws its counter, tag and sound buttons over a post. */
function drawSafeZones() {
  const H = heightOf(store.project);
  const h = Math.min(H, W / 0.75);
  const top = (H - h) / 2;
  for (let i = 0; i < store.project.slides.length; i++) {
    ctx.fillStyle = 'rgba(255, 61, 139, .3)';
    ctx.strokeStyle = 'rgba(255, 61, 139, .9)';
    ctx.lineWidth = px();
    const zones = [[W - 180, top + 24, 150, 92], [24, top + h - 120, 96, 96], [W - 120, top + h - 120, 96, 96]];
    for (const [x, y, w, zh] of zones) {
      ctx.beginPath();
      ctx.roundRect(i * W + x, y, w, zh, zh / 2);
      ctx.fill();
      ctx.stroke();
    }
    if (h < H) {
      ctx.fillStyle = 'rgba(255, 61, 139, .18)';
      ctx.fillRect(i * W, 0, W, top);
      ctx.fillRect(i * W, top + h, W, H - top - h);
    }
  }
}

function label(text, x, y) {
  ctx.font = `600 ${11 * px()}px Inter, sans-serif`;
  ctx.fillStyle = ACCENT;
  ctx.fillText(text, x, y);
}

function inAxes(el, f) {
  ctx.save();
  const c = geo.center(el);
  ctx.translate(c.x, c.y);
  ctx.rotate(geo.rad(el.rot));
  f();
  ctx.restore();
}

function strokeElement(el, width, color) {
  inAxes(el, () => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.strokeRect(-el.w / 2, -el.h / 2, el.w, el.h);
  });
}

/** The box with handles: one element's own box, or the bounds of several. */
function selectionBox() {
  const els = selected();
  if (!els.length) return null;
  if (els.length === 1) return els[0];
  return { ...geo.union(els.map(geo.bounds)), rot: 0, many: true };
}

function handlesOf(box) {
  const locked = box.many ? selected().some((e) => e.lock) : box.lock;
  if (locked) return [];
  if (box.many) return geo.HANDLES.filter(([, x, y]) => x && y);
  if (box.type === 'text') return geo.HANDLES.filter(([, x, y]) => x && (y || box.h * view.zoom > 24));
  if (box.type === 'shape' && box.shape === 'line') return geo.HANDLES.filter(([, , y]) => !y);
  const tiny = Math.min(box.w, box.h) * view.zoom < 40;
  return tiny ? geo.HANDLES.filter(([, x, y]) => x && y) : geo.HANDLES;
}

const rotateHandle = (box) => ({ x: 0, y: -box.h / 2 - 26 * px() });

function drawSelection() {
  const el = editing();
  if (el) {
    strokeElement(el, 1.5 * px(), '#4b93ff');
    inAxes(el, () => drawTextCursor(ctx, el, px()));
    return;
  }
  if (hover && !store.selection.has(hover.id) && !drag) strokeElement(hover, 1.5 * px(), 'rgba(255,184,41,.8)');
  const els = selected();
  for (const e of els) strokeElement(e, (els.length > 1 ? 1 : 1.5) * px(), ACCENT);
  const box = selectionBox();
  if (!box || drag?.kind === 'move') return;
  if (box.many) strokeElement(box, 1.5 * px(), ACCENT);
  const handles = handlesOf(box);
  if (!handles.length) return;
  inAxes(box, () => {
    ctx.strokeStyle = '#1a1b1d';
    ctx.fillStyle = '#ffffff';
    ctx.lineWidth = px();
    const r = rotateHandle(box);
    ctx.beginPath();
    ctx.arc(r.x, r.y, 5.5 * px(), 0, 7);
    ctx.fill();
    ctx.stroke();
    for (const [, hx, hy] of handles) {
      const s = HANDLE * px();
      const [w, h] = hx && hy ? [s, s] : hx ? [s * 0.65, s * 1.7] : [s * 1.7, s * 0.65];
      ctx.beginPath();
      ctx.roundRect((hx * box.w) / 2 - w / 2, (hy * box.h) / 2 - h / 2, w, h, 2 * px());
      ctx.fill();
      ctx.stroke();
    }
  });
}

/** Shows the hidden part of the picture faintly around the frame. */
function drawCrop(el) {
  const item = liveEnv.item(el.src);
  const g = mediaGeometry(el, item);
  if (!g) return;
  const { place: p, window: b } = g;
  const [w, h] = [item.width * p.scale, item.height * p.scale];
  inAxes(el, () => {
    ctx.save();
    const outside = new Path2D();
    outside.rect(-1e5, -1e5, 2e5, 2e5);
    outside.rect(b.x, b.y, b.w, b.h);
    ctx.clip(outside, 'evenodd');
    ctx.translate(p.x, p.y);
    ctx.rotate(geo.rad(p.rot));
    ctx.scale(p.flipX ? -1 : 1, p.flipY ? -1 : 1);
    ctx.globalAlpha = 0.4;
    const picture = liveEnv.picture(el, w * view.zoom * dpr());
    if (picture) ctx.drawImage(picture, -w / 2, -h / 2, w, h);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = 'rgba(255,255,255,.6)';
    ctx.lineWidth = px();
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.restore();
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = 2 * px();
    ctx.stroke(outline(el, g.box));
    ctx.strokeStyle = 'rgba(255,255,255,.45)';
    ctx.lineWidth = px();
    ctx.beginPath();
    for (const t of [1 / 3, 2 / 3]) {
      ctx.moveTo(b.x + b.w * t, b.y);
      ctx.lineTo(b.x + b.w * t, b.y + b.h);
      ctx.moveTo(b.x, b.y + b.h * t);
      ctx.lineTo(b.x + b.w, b.y + b.h * t);
    }
    ctx.stroke();
  });
}

function playButton(el) {
  const r = 15 * px();
  if (Math.min(el.w, el.h) < r * 3) return null;
  const p = geo.toWorld(el, { x: -el.w / 2 + r * 1.7, y: el.h / 2 - r * 1.7 });
  return { ...p, r };
}

function drawPlayButtons() {
  if (drag || crop) return;
  for (const el of store.project.elements) {
    if (!isVideo(el) || el.hidden) continue;
    const playing = isPlaying(el);
    if (playing && hover !== el) continue;
    const b = playButton(el);
    if (!b) continue;
    ctx.fillStyle = 'rgba(16,17,18,.75)';
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r, 0, 7);
    ctx.fill();
    ctx.fillStyle = '#fff';
    const s = b.r * 0.42;
    if (playing) {
      ctx.fillRect(b.x - s, b.y - s, s * 0.7, s * 2);
      ctx.fillRect(b.x + s * 0.3, b.y - s, s * 0.7, s * 2);
    } else {
      ctx.beginPath();
      ctx.moveTo(b.x - s * 0.7, b.y - s * 1.1);
      ctx.lineTo(b.x - s * 0.7, b.y + s * 1.1);
      ctx.lineTo(b.x + s * 1.2, b.y);
      ctx.fill();
    }
  }
}

function drawGuides() {
  ctx.strokeStyle = GUIDE;
  ctx.lineWidth = px();
  ctx.beginPath();
  for (const g of guides) {
    if (g.x !== undefined) {
      ctx.moveTo(g.x, -1e4);
      ctx.lineTo(g.x, 1e4);
    } else {
      ctx.moveTo(-1e5, g.y);
      ctx.lineTo(1e5, g.y);
    }
  }
  ctx.stroke();
}

const marqueeBox = () => geo.union([{ ...drag.start, w: 0, h: 0 }, { ...drag.now, w: 0, h: 0 }]);

function drawMarquee() {
  const b = marqueeBox();
  ctx.fillStyle = 'rgba(255,184,41,.14)';
  ctx.strokeStyle = ACCENT;
  ctx.lineWidth = px();
  ctx.fillRect(b.x, b.y, b.w, b.h);
  ctx.strokeRect(b.x, b.y, b.w, b.h);
}

// --------------------------------------------------------------- crop mode

export function startCrop(el) {
  if (!el?.src || el.type !== 'media' || el.lock) return;
  select([el.id], { single: true });
  crop = el.id;
  touch();
}

export function endCrop() {
  if (!crop) return;
  crop = null;
  commit();
}

function zoomCropBy(factor, point) {
  const el = cropping();
  const item = liveEnv.item(el.src);
  const { window } = mediaGeometry(el, item);
  el.crop = geo.zoomCrop(window, el.crop, item.width, item.height, factor, geo.toLocal(el, point));
  touch();
}

// ----------------------------------------------------------------- pointer

const pickable = (el) => !el.hidden && !el.lock;
const elementsAt = (p) => store.project.elements.filter((e) => pickable(e) && geo.hit(e, p, 3 * px())).reverse();

function handleAt(p) {
  const box = selectionBox();
  if (!box) return null;
  const handles = handlesOf(box);
  if (!handles.length) return null;
  const l = geo.toLocal(box, p);
  const r = rotateHandle(box);
  if (Math.hypot(l.x - r.x, l.y - r.y) < 11 * px()) return { box, rotate: true };
  const near = handles
    .map(([name, hx, hy]) => ({ box, name, hx, hy, d: Math.hypot(l.x - (hx * box.w) / 2, l.y - (hy * box.h) / 2) }))
    .sort((a, b) => a.d - b.d)[0];
  return near.d < 12 * px() ? near : null;
}

const playButtonAt = (p) => store.project.elements.findLast((el) => {
  if (!isVideo(el) || el.hidden) return false;
  const b = playButton(el);
  return b && Math.hypot(p.x - b.x, p.y - b.y) < b.r;
});

let lastClick = { time: 0, x: 0, y: 0, count: 0 };

function onPointerDown(e) {
  if (e.button === 2) return;
  canvas.focus({ preventScroll: true });
  canvas.setPointerCapture(e.pointerId);
  const p = toStrip(e);
  const again = e.timeStamp - lastClick.time < 350 && Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < 5;
  lastClick = { time: e.timeStamp, x: e.clientX, y: e.clientY, count: again ? lastClick.count + 1 : 1 };
  const clicks = lastClick.count;

  if (e.button === 1 || spaceDown) {
    drag = { kind: 'pan', x: e.clientX, y: e.clientY };
    canvas.style.cursor = 'grabbing';
    return;
  }

  const text = editing();
  if (text) {
    if (geo.hit(text, p, 8 * px())) {
      textPointerDown(p, { shift: e.shiftKey, clicks });
      drag = { kind: 'text' };
      e.preventDefault();
      focusTextEditor();
      return;
    }
    stopEditing();
  }

  const framed = cropping();
  if (framed) {
    if (geo.hit(framed, p) && clicks < 2) {
      drag = { kind: 'crop', start: p, el: framed, crop: framed.crop };
      return;
    }
    endCrop();
    if (clicks > 1) return;
  }

  const button = playButtonAt(p);
  if (button) {
    if (isPlaying(button)) stop([button], { rest: false });
    else play([button], { restart: false });
    return;
  }

  const handle = handleAt(p);
  if (handle && clicks < 2) {
    startTransform(handle, p);
    return;
  }

  const under = elementsAt(p);
  const mod = isMac ? e.metaKey : e.ctrlKey;
  let target = under[0];
  if (mod && clicks === 1 && under.length > 1) {
    // Reach through: pick the next element below the selected one.
    target = under[(under.findIndex((el) => store.selection.has(el.id)) + 1) % under.length];
  } else if (clicks > 1 || !e.shiftKey) {
    target = under.find((el) => store.selection.has(el.id)) ?? target;
  }

  if (!target) {
    if (!e.shiftKey) select([]);
    drag = { kind: 'marquee', start: p, now: p, before: e.shiftKey ? [...store.selection] : [] };
    return;
  }
  if (clicks === 2) {
    if (target.type === 'text') startEditing(target, p);
    else if (target.type === 'media' && target.src) {
      startCrop(target);
      lastClick.time = 0; // a drag straight after this isn't a triple click
    } else if (target.type === 'media') hooks.openMedia();
    return;
  }
  const wasSelected = store.selection.has(target.id);
  if (e.shiftKey) select([target.id], { toggle: true });
  else if (!wasSelected) select([target.id]);
  const moving = selected().filter((el) => !el.lock);
  if (!moving.length) return;
  drag = {
    kind: 'move', start: p, moved: false, copy: e.altKey,
    origin: moving.map((el) => ({ el, x: el.x, y: el.y })),
    box: geo.union(moving.map(geo.bounds)),
    // A plain click on one of several selected elements narrows the selection.
    narrow: wasSelected && !e.shiftKey && !mod && store.selection.size > 1 ? target.id : null,
  };
}

function snapLines(exclude) {
  const vis = { x: view.x, y: view.y, w: canvas.clientWidth / view.zoom, h: canvas.clientHeight / view.zoom };
  const others = store.project.elements
    .filter((el) => !exclude.has(el.id) && !el.hidden)
    .map(geo.bounds)
    .filter((b) => geo.overlaps(b, vis));
  return geo.snapTargets(store.project.slides.length, W, heightOf(store.project), others);
}

function moveBy(p, e) {
  let [dx, dy] = [p.x - drag.start.x, p.y - drag.start.y];
  if (!drag.moved) {
    if (Math.hypot(dx, dy) < 4 * px()) return;
    drag.moved = true;
    if (drag.copy) {
      const originals = drag.origin.map((o) => o.el);
      const copies = cloneElements(originals);
      store.project.elements.push(...copies);
      select(copies.map((c) => c.id), { single: true });
      drag.origin = copies.map((el) => ({ el, x: el.x, y: el.y }));
    }
    drag.lines = snapLines(store.selection);
  }
  if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
  guides = [];
  if (options.snap && !(isMac ? e.metaKey : e.ctrlKey)) {
    const b = { ...drag.box, x: drag.box.x + dx, y: drag.box.y + dy };
    const sx = geo.snapAxis([b.x, b.x + b.w / 2, b.x + b.w], drag.lines.xs, 6 * px());
    const sy = geo.snapAxis([b.y, b.y + b.h / 2, b.y + b.h], drag.lines.ys, 6 * px());
    if (sx && !(e.shiftKey && !dx)) {
      dx += sx.d;
      guides.push({ x: sx.line });
    }
    if (sy && !(e.shiftKey && !dy)) {
      dy += sy.d;
      guides.push({ y: sy.line });
    }
  }
  const round = (v) => Math.round(v * 2) / 2;
  for (const o of drag.origin) Object.assign(o.el, { x: round(o.x + dx), y: round(o.y + dy) });
  touch();
}

function startTransform(handle, p) {
  const els = selected();
  drag = {
    kind: handle.rotate ? 'rotate' : 'resize', ...handle, start: p,
    box: { ...handle.box },
    origin: els.map((el) => ({ el, was: JSON.parse(JSON.stringify(el)) })),
    lines: snapLines(store.selection),
  };
}

function rotateTo(p, e) {
  const c = geo.center(drag.box);
  const angle = (q) => (Math.atan2(q.y - c.y, q.x - c.x) * 180) / Math.PI;
  let turn = angle(p) - angle(drag.start);
  const base = drag.origin.length === 1 ? drag.box.rot : 0;
  let to = (((base + turn) % 360) + 360) % 360;
  if (e.shiftKey) to = Math.round(to / 15) * 15;
  else {
    const quarter = Math.round(to / 90) * 90;
    if (Math.abs(to - quarter) < 2) to = quarter;
  }
  to = Math.round(to * 10) / 10;
  turn = to - base;
  for (const { el, was } of drag.origin) {
    const m = geo.center(was);
    const q = geo.rotate(m.x - c.x, m.y - c.y, turn);
    el.x = c.x + q.x - was.w / 2;
    el.y = c.y + q.y - was.h / 2;
    el.rot = (((was.rot + turn) % 360) + 360) % 360;
  }
  touch();
}

function resizeTo(p, e) {
  const { box, hx, hy, origin } = drag;
  const one = origin.length === 1 ? origin[0] : null;
  const corner = hx && hy;
  // Text and stickers scale as a whole; Shift locks the ratio of the rest.
  const locked = !one || one.el.type === 'sticker' || one.el.type === 'text' || (one.el.type === 'media' && one.el.mask === 'polaroid');
  const keepRatio = corner && (locked ? !(e.shiftKey && one?.el.type === 'sticker') : e.shiftKey);
  guides = [];
  if (options.snap && !box.rot && !(isMac ? e.metaKey : e.ctrlKey)) {
    const sx = hx && geo.snapAxis([p.x], drag.lines.xs, 6 * px());
    const sy = hy && geo.snapAxis([p.y], drag.lines.ys, 6 * px());
    if (sx) guides.push({ x: sx.line });
    if (sy && !(keepRatio && sx)) guides.push({ y: sy.line });
    p = { x: sx ? sx.line : p.x, y: sy && !(keepRatio && sx) ? sy.line : p.y };
    if (keepRatio && (sx || sy)) {
      // Follow the snapped axis alone, or the larger one would win and miss it.
      const anchor = { x: hx > 0 ? box.x : box.x + box.w, y: hy > 0 ? box.y : box.y + box.h };
      const k = sx ? Math.abs(p.x - anchor.x) / box.w : Math.abs(p.y - anchor.y) / box.h;
      p = { x: anchor.x + hx * box.w * k, y: anchor.y + hy * box.h * k };
    }
  }
  const next = geo.resizeBox(box, hx, hy, p, { keepRatio, fromCenter: e.altKey, min: one?.el.shape === 'line' ? 2 : 8 });
  if (one?.el.type === 'text') {
    const { el, was } = one;
    Object.assign(el, JSON.parse(JSON.stringify(was)));
    if (corner) {
      scaleText(el, next.w / was.w);
      if (!el.auto) el.w = next.w;
    } else {
      el.auto = false;
    }
    Object.assign(el, { x: next.x, w: next.w, y: corner ? next.y : el.y });
    fitAt(el, hx, corner ? hy : -1, next);
  } else if (one) {
    Object.assign(one.el, next);
  } else {
    const k = next.w / box.w;
    for (const { el, was } of origin) {
      Object.assign(el, JSON.parse(JSON.stringify(was)));
      scaleElement(el, k);
      const m = geo.center(was);
      el.x = next.x + (m.x - box.x) * k - el.w / 2;
      el.y = next.y + (m.y - box.y) * k - el.h / 2;
    }
  }
  touch();
}

/** Re-measures resized text, keeping the corner opposite the handle in place. */
function fitAt(el, hx, hy, next) {
  const fixed = geo.toWorld({ ...el, ...next }, { x: (-hx * next.w) / 2, y: (-hy * next.h) / 2 });
  fitTextBox(el);
  const now = geo.toWorld(el, { x: (-hx * el.w) / 2, y: (-hy * el.h) / 2 });
  el.x += fixed.x - now.x;
  el.y += fixed.y - now.y;
}

export function scaleElement(el, k) {
  el.w *= k;
  el.h *= k;
  el.radius *= k;
  if (el.border) el.border.width *= k;
  if (el.shadow) for (const key of ['blur', 'x', 'y']) el.shadow[key] *= k;
  if (el.type === 'text') {
    scaleText(el, k);
    fitTextBox(el);
  }
}

function onPointerMove(e) {
  const p = toStrip(e);
  if (!drag) {
    hoverAt(p);
    return;
  }
  if (drag.kind === 'pan') {
    view.x -= (e.clientX - drag.x) / view.zoom;
    view.y -= (e.clientY - drag.y) / view.zoom;
    Object.assign(drag, { x: e.clientX, y: e.clientY });
    viewChanged();
  } else if (drag.kind === 'text') textPointerMove(p);
  else if (drag.kind === 'move') moveBy(p, e);
  else if (drag.kind === 'resize') resizeTo(p, e);
  else if (drag.kind === 'rotate') rotateTo(p, e);
  else if (drag.kind === 'crop') {
    const item = liveEnv.item(drag.el.src);
    const g = mediaGeometry({ ...drag.el, crop: drag.crop }, item);
    const d = geo.rotate(p.x - drag.start.x, p.y - drag.start.y, -drag.el.rot);
    drag.el.crop = geo.panCrop(drag.crop, g.place, d.x, d.y);
    touch();
  } else if (drag.kind === 'marquee') {
    drag.now = p;
    const b = marqueeBox();
    const inside = store.project.elements.filter((el) => pickable(el) && geo.overlaps(geo.bounds(el), b)
      // Dragging across a full-bleed photo should pick what's on it, not the photo.
      && !(el.x < b.x && el.y < b.y && el.x + el.w > b.x + b.w && el.y + el.h > b.y + b.h));
    select([...drag.before, ...inside.map((el) => el.id)]);
    invalidate();
  }
}

function onPointerUp() {
  const d = drag;
  drag = null;
  guides = [];
  canvas.style.cursor = spaceDown ? 'grab' : '';
  if (d?.kind === 'move' && !d.moved && d.narrow) select([d.narrow]);
  if (d && ['move', 'resize', 'rotate', 'crop'].includes(d.kind)) commit();
  if (d?.kind === 'text') focusTextEditor();
  invalidate();
}

/** Esc during a drag puts everything back. */
export function cancelDrag() {
  if (!drag || drag.kind === 'text') return false;
  drag = null;
  guides = [];
  revert();
  return true;
}

const CURSORS = ['ns-resize', 'nesw-resize', 'ew-resize', 'nwse-resize'];

function hoverAt(p) {
  let cursor = '';
  let next = null;
  if (spaceDown) cursor = 'grab';
  else if (editing()) cursor = geo.hit(editing(), p) ? 'text' : '';
  else if (cropping()) cursor = geo.hit(cropping(), p) ? 'move' : '';
  else {
    const h = handleAt(p);
    next = elementsAt(p)[0] ?? null;
    if (playButtonAt(p)) cursor = 'pointer';
    else if (h?.rotate) cursor = 'grab';
    else if (h) {
      const angle = (Math.atan2(h.hx, -h.hy) * 180) / Math.PI + h.box.rot;
      cursor = CURSORS[((Math.round(angle / 45) % 4) + 4) % 4];
    }
  }
  canvas.style.cursor = cursor;
  if (next !== hover) {
    hover = next;
    invalidate();
  }
}

function onWheel(e) {
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 16 : 1;
  const [dx, dy] = [e.deltaX * unit, e.deltaY * unit];
  const r = canvas.getBoundingClientRect();
  const factor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.002));
  if (cropping() && geo.hit(cropping(), toStrip(e))) zoomCropBy(factor, toStrip(e));
  else if (e.ctrlKey || e.metaKey) zoomAt(e.ctrlKey ? factor : Math.exp(-dy * 0.005), e.clientX - r.left, e.clientY - r.top);
  else {
    // A mouse wheel only has a vertical axis, but the strip is horizontal.
    const sideways = e.shiftKey || (!dx && Math.abs(dy) >= 100 && Number.isInteger(dy));
    view.x += (sideways && !dx ? dy : dx) / view.zoom;
    view.y += (sideways ? 0 : dy) / view.zoom;
    viewChanged();
  }
}

// ------------------------------------------------------------ drag and drop

/** Highlights the frame a dragged photo would go into. */
export function dropTargetAt(e, sticker) {
  const p = toStrip(e);
  const inside = p.x >= 0 && p.x <= stripWidth(store.project);
  const frameUnder = elementsAt(p).find((el) => el.type === 'media');
  const next = inside && !e.altKey && frameUnder && !(sticker && frameUnder.src) ? frameUnder : null;
  if (next !== dropTarget) {
    dropTarget = next;
    invalidate();
  }
  return { point: p, frame: next };
}

export function clearDropTarget() {
  dropTarget = null;
  invalidate();
}

// ------------------------------------------------------------------- setup

export function togglePlayback() {
  if (anyPlaying()) {
    stop();
    return;
  }
  const area = { x: view.x, y: 0, w: canvas.clientWidth / view.zoom, h: heightOf(store.project) };
  const videos = store.project.elements.filter((el) => isVideo(el) && !el.hidden);
  const chosen = videos.filter((el) => store.selection.has(el.id));
  play(chosen.length ? chosen : videos.filter((el) => geo.overlaps(geo.bounds(el), area)));
}

export function initCanvas(h) {
  hooks = { ...hooks, ...h };
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('pointerleave', () => {
    hover = null;
    invalidate();
  });
  canvas.addEventListener('wheel', onWheel, { passive: false });
  // Safari reports pinches as gestures.
  let last = 1;
  canvas.addEventListener('gesturestart', (e) => {
    e.preventDefault();
    last = 1;
  });
  canvas.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    if (cropping()) zoomCropBy(e.scale / last, toStrip(e));
    else zoomAt(e.scale / last, e.clientX - r.left, e.clientY - r.top);
    last = e.scale;
  });
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const target = elementsAt(toStrip(e))[0];
    if (target && !store.selection.has(target.id)) select([target.id]);
    hooks.contextMenu(e, target);
  });
  addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || e.target.closest('input, textarea, select, button, dialog')) return;
    e.preventDefault();
    if (e.repeat) return;
    spaceDown = true;
    canvas.style.cursor = 'grab';
  });
  addEventListener('keyup', (e) => {
    if (e.code !== 'Space') return;
    spaceDown = false;
    if (!drag) canvas.style.cursor = '';
  });
  addEventListener('blur', () => { spaceDown = false; });

  on('change', () => {
    if (crop && !cropping()?.src) crop = null;
    invalidate();
  });
  on('draw', invalidate);
  on('selection', () => {
    if (crop && !store.selection.has(crop)) endCrop();
    invalidate();
  });
  on('open', () => {
    crop = null;
    drag = null;
    forgetExcept(new Set());
  });
  library.listeners.add(invalidate);
  setOnFrame(invalidate);
  new ResizeObserver(resize).observe(canvas.parentElement);
  resize();
  requestAnimationFrame(frame);
  pollLibrary();
}

export const slideOfSelection = () => {
  const el = only();
  return el ? slideOf(store.project, el) : currentSlide();
};
