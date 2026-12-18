// SPDX-License-Identifier: MIT OR Apache-2.0
// The one renderer. The editor, the preview and the export all call drawStrip().
//
// Where pictures come from is up to the caller, through `env`:
//   item(path)          library item, or undefined if the file is missing
//   picture(el, width)  something drawable for a media element, colours applied
//   image(path, width)  something drawable for a sticker
//   placeholders        draw empty frames (editor only)

import { drawGlass, drawGlassLight, glassMargin, hasGlass, panesOf } from './glass.js';
import { blurredSurface, emojiSurface, grainTile, makeCanvas } from './media.js';
import { heightOf, stripWidth, W } from './model.js';
import { bounds, center, frameBoxes, overlaps, paintMargin, placePicture, rad } from './geometry.js';
import { fontOf, layout, spaced } from './richtext.js';

// Shadows are drawn by shapes parked this far outside the canvas.
const FAR = 20000;

export const isVideo = (el) => el.type === 'media' && el.kind === 'video' && !!el.src;

/**
 * Draws the strip. `view` is { x, y, scale }: the strip point at the canvas
 * origin and device pixels per strip pixel. `from`/`to` limit which elements
 * are drawn, and `background: false` leaves the backdrop transparent. Without
 * `glass`, panes show only their own colour and light.
 */
export function drawStrip(ctx, project, env, view, { from = 0, to = Infinity, background = true, glass = true } = {}) {
  const { width, height } = ctx.canvas;
  const area = { x: view.x, y: view.y, w: width / view.scale, h: height / view.scale };
  ctx.save();
  ctx.setTransform(view.scale, 0, 0, view.scale, -view.x * view.scale, -view.y * view.scale);
  ctx.imageSmoothingQuality = 'high';
  ctx.beginPath();
  ctx.rect(0, 0, stripWidth(project), heightOf(project));
  ctx.clip();
  if (background) drawBackgrounds(ctx, project, env, area);
  project.elements.slice(from, to).forEach((el) => {
    if (el.hidden || !isVisible(el, area)) return;
    if (glass && hasGlass(el)) drawGlass(ctx, project, el);
    drawElement(ctx, el, env, view.scale, project);
  });
  ctx.restore();
}

let wide;
/** Draws slide `i` so that it fills the canvas. */
export function drawSlide(ctx, project, env, i, scale) {
  const margin = glassMargin(project, i);
  if (!margin) {
    drawStrip(ctx, project, env, { x: i * W, y: 0, scale });
    return;
  }
  // Glass at the edge also shows a bit of the next slide.
  const m = Math.ceil(margin * scale);
  wide ??= makeCanvas(1, 1).getContext('2d');
  Object.assign(wide.canvas, { width: ctx.canvas.width + 2 * m, height: ctx.canvas.height });
  drawStrip(wide, project, env, { x: i * W - m / scale, y: 0, scale });
  ctx.drawImage(wide.canvas, -m, 0);
}

export function isVisible(el, area) {
  const b = bounds(el);
  const m = paintMargin(el);
  return overlaps({ x: b.x - m, y: b.y - m, w: b.w + 2 * m, h: b.h + 2 * m }, area);
}

// ------------------------------------------------------------- backgrounds

function drawBackgrounds(ctx, project, env, area) {
  const H = heightOf(project);
  fillBackground(ctx, project.background, { x: 0, y: 0, w: stripWidth(project), h: H }, env);
  project.slides.forEach((s, i) => {
    const box = { x: i * W, y: 0, w: W, h: H };
    if (s.bg && overlaps(box, area)) fillBackground(ctx, s.bg, box, env);
  });
}

function fillBackground(ctx, bg, box, env) {
  ctx.fillStyle = bg.type === 'gradient' ? linear(ctx, box, bg) : bg.color ?? '#888888';
  ctx.fillRect(box.x, box.y, box.w, box.h);
  if (bg.type !== 'blur') return;
  const item = env.item(bg.src);
  const surface = item && blurredSurface(item, bg.blur ?? 60);
  if (!surface) return;
  const c = surface.full;
  const k = Math.max(box.w / c.width, box.h / c.height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();
  ctx.drawImage(c, box.x + (box.w - c.width * k) / 2, box.y + (box.h - c.height * k) / 2, c.width * k, c.height * k);
  ctx.fillStyle = `rgba(0,0,0,${(bg.dim ?? 0) / 100})`;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.restore();
}

/** `angle` 0 runs top to bottom, 90 left to right. Stops are [offset, color, alpha]. */
function linear(ctx, box, { from, to, fromAlpha = 1, toAlpha = 1, angle = 0 }) {
  const [dx, dy] = [Math.sin(rad(angle)), Math.cos(rad(angle))];
  const half = (Math.abs(dx) * box.w + Math.abs(dy) * box.h) / 2;
  const c = center(box);
  const g = ctx.createLinearGradient(c.x - dx * half, c.y - dy * half, c.x + dx * half, c.y + dy * half);
  // Canvas blends stops unpremultiplied, so equal colours fade without greying.
  g.addColorStop(0, rgba(from, fromAlpha));
  g.addColorStop(1, rgba(to, toAlpha));
  return g;
}

export function rgba(hex, alpha = 1) {
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
}

// ---------------------------------------------------------------- elements

/** Runs `draw` with the origin at the element's centre, in its own axes. */
function inAxes(ctx, el, draw) {
  ctx.save();
  const c = center(el);
  ctx.translate(c.x, c.y);
  ctx.rotate(rad(el.rot));
  draw();
  ctx.restore();
}

function drawElement(ctx, el, env, scale, project) {
  const strip = ctx.getTransform();
  if (el.type === 'media' && !el.src && !env.placeholders) return;
  if (el.type === 'media') drawShadowOf(ctx, el, env, scale);
  if (el.opacity >= 1 || el.type === 'sticker') {
    ctx.globalAlpha = el.opacity;
    inAxes(ctx, el, () => drawBody(ctx, el, env, scale, project, strip));
    ctx.globalAlpha = 1;
    return;
  }
  // See-through elements are flattened first, so that their parts don't show
  // through each other.
  const layer = borrowLayer(ctx);
  inAxes(layer, el, () => drawBody(layer, el, env, scale, project, strip));
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = el.opacity;
  ctx.drawImage(layer.canvas, 0, 0);
  ctx.restore();
}

let spare;
function borrowLayer(ctx) {
  const { width, height } = ctx.canvas;
  spare ??= makeCanvas(1, 1).getContext('2d');
  if (spare.canvas.width !== width || spare.canvas.height !== height) {
    Object.assign(spare.canvas, { width, height });
  } else {
    spare.setTransform(1, 0, 0, 1, 0, 0);
    spare.clearRect(0, 0, width, height);
  }
  spare.imageSmoothingQuality = 'high';
  spare.setTransform(ctx.getTransform());
  return spare;
}

function drawBody(ctx, el, env, scale, project, strip) {
  if (el.type === 'media') drawMedia(ctx, el, env, scale);
  else if (el.type === 'sticker') drawSticker(ctx, el, env, scale);
  else if (el.type === 'shape') drawShape(ctx, el, scale);
  else drawText(ctx, el, scale, project, strip);
}

function setShadow(ctx, shadow, scale) {
  ctx.shadowColor = rgba(shadow.color, shadow.opacity);
  ctx.shadowBlur = shadow.blur * scale;
  ctx.shadowOffsetX = shadow.x * scale;
  ctx.shadowOffsetY = shadow.y * scale;
}

/** Draws only the shadow of whatever `draw` paints. */
function shadowOnly(ctx, shadow, scale, draw) {
  ctx.save();
  const m = ctx.getTransform();
  m.e -= FAR;
  ctx.setTransform(m);
  setShadow(ctx, shadow, scale);
  ctx.shadowOffsetX += FAR;
  draw();
  ctx.restore();
}

// ------------------------------------------------------------------- media

/** Geometry of a media element, or null while its size is unknown. */
export function mediaGeometry(el, item) {
  if (!item?.width) return null;
  const { box, window } = frameBoxes(el, item.width, item.height);
  return { box, window, place: placePicture(window, el.crop, item.width, item.height) };
}

function roundRect(path, b, r) {
  path.roundRect(b.x, b.y, b.w, b.h, Math.min(r, b.w / 2, b.h / 2));
}

/** The frame's outline in the element's axes. */
export function outline(el, b) {
  const path = new Path2D();
  if (el.mask === 'circle') {
    path.ellipse(b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2, 0, 0, Math.PI * 2);
  } else if (el.mask === 'arch') {
    const ry = Math.min(b.w / 2, b.h);
    const r = Math.min(el.radius, b.w / 2, b.h - ry);
    path.moveTo(b.x, b.y + ry);
    path.ellipse(b.x + b.w / 2, b.y + ry, b.w / 2, ry, 0, Math.PI, 0);
    path.arcTo(b.x + b.w, b.y + b.h, b.x, b.y + b.h, r);
    path.arcTo(b.x, b.y + b.h, b.x, b.y + ry, r);
    path.closePath();
  } else {
    roundRect(path, b, el.radius);
  }
  return path;
}

const boxOf = (el) => ({ x: -el.w / 2, y: -el.h / 2, w: el.w, h: el.h });

export function drawShadowOf(ctx, el, env, scale) {
  if (!el.shadow || !el.src) return;
  const g = mediaGeometry(el, env.item(el.src));
  ctx.globalAlpha = el.opacity;
  inAxes(ctx, el, () => shadowOnly(ctx, el.shadow, scale, () => {
    ctx.fillStyle = '#000';
    ctx.fill(outline(el, g?.box ?? boxOf(el)));
  }));
  ctx.globalAlpha = 1;
}

function drawMedia(ctx, el, env, scale) {
  const item = el.src ? env.item(el.src) : undefined;
  const g = mediaGeometry(el, item);
  if (!g) {
    drawPlaceholder(ctx, el, scale, el.src && env.ready !== false);
    return;
  }
  ctx.save();
  ctx.clip(outline(el, g.box));
  const { place: p } = g;
  const [w, h] = [item.width * p.scale, item.height * p.scale];
  const picture = env.picture(el, w * scale);
  if (picture) {
    ctx.save();
    if (el.mask === 'polaroid') {
      ctx.beginPath();
      ctx.rect(g.window.x, g.window.y, g.window.w, g.window.h);
      ctx.clip();
    }
    ctx.translate(p.x, p.y);
    ctx.rotate(rad(p.rot));
    ctx.scale(p.flipX ? -1 : 1, p.flipY ? -1 : 1);
    ctx.drawImage(picture, -w / 2, -h / 2, w, h);
    ctx.restore();
  } else {
    ctx.fillStyle = '#8a8d91';
    ctx.fillRect(g.box.x, g.box.y, g.box.w, g.box.h);
  }
  drawEffects(ctx, el, g);
  ctx.restore();
}

export const hasEffects = (el) => !!(el.adjust.vignette || el.adjust.grain || el.mask === 'polaroid' || el.border?.width);

/** Everything on top of the picture but inside the frame. Expects a clip or mask. */
function drawEffects(ctx, el, { box, window: b }) {
  const { vignette, grain } = el.adjust;
  if (vignette) {
    ctx.save();
    ctx.translate(b.x + b.w / 2, b.y + b.h / 2);
    ctx.scale(b.w / 2, b.h / 2);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, Math.SQRT2);
    for (let i = 0; i <= 8; i++) {
      const t = Math.max(0, (i / 8 - 0.3) / 0.7);
      g.addColorStop(i / 8, `rgba(0,0,0,${(t * t * (3 - 2 * t) * 0.85 * vignette) / 100})`);
    }
    ctx.fillStyle = g;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }
  if (grain) {
    ctx.save();
    ctx.globalAlpha *= grain / 100;
    ctx.fillStyle = ctx.createPattern(grainTile(), 'repeat');
    ctx.translate(b.x, b.y);
    ctx.scale(1.5, 1.5);
    ctx.fillRect(0, 0, b.w / 1.5, b.h / 1.5);
    ctx.restore();
  }
  if (el.mask === 'polaroid') {
    ctx.beginPath();
    ctx.rect(box.x - 2, box.y - 2, box.w + 4, box.h + 4);
    ctx.rect(b.x, b.y, b.w, b.h);
    ctx.fillStyle = '#fbfaf7';
    ctx.fill('evenodd');
  }
  if (el.border?.width) {
    // Twice the width, as the outer half falls outside the clip.
    ctx.strokeStyle = el.border.color;
    ctx.lineWidth = el.border.width * 2;
    ctx.stroke(outline(el, box));
  }
}

/** For video export: the effects alone, unclipped. */
export function drawEffectsLayer(ctx, el, item) {
  inAxes(ctx, el, () => drawEffects(ctx, el, mediaGeometry(el, item)));
}

/** For video export: the frame's shape, with the element's opacity as alpha. */
export function drawMaskLayer(ctx, el, item) {
  ctx.globalAlpha = el.opacity;
  ctx.fillStyle = '#fff';
  inAxes(ctx, el, () => ctx.fill(outline(el, mediaGeometry(el, item).box)));
  ctx.globalAlpha = 1;
}

function drawPlaceholder(ctx, el, scale, missing) {
  const b = boxOf(el);
  ctx.save();
  ctx.clip(outline(el, b));
  ctx.fillStyle = missing ? '#e9c9c4' : '#d5d7da';
  ctx.fillRect(b.x, b.y, b.w, b.h);
  const px = 1 / scale;
  ctx.strokeStyle = missing ? '#a3463a' : '#8b9097';
  ctx.lineWidth = 2 * px;
  ctx.setLineDash([7 * px, 5 * px]);
  ctx.stroke(outline(el, b));
  ctx.setLineDash([]);
  const r = Math.min(14 * px, el.w / 4, el.h / 4);
  ctx.lineWidth = 2.5 * px;
  ctx.beginPath();
  if (missing) {
    ctx.moveTo(-r, -r); ctx.lineTo(r, r);
    ctx.moveTo(r, -r); ctx.lineTo(-r, r);
  } else {
    ctx.moveTo(-r, 0); ctx.lineTo(r, 0);
    ctx.moveTo(0, -r); ctx.lineTo(0, r);
  }
  ctx.stroke();
  ctx.restore();
}

// ---------------------------------------------------------------- stickers

function drawSticker(ctx, el, env, scale) {
  let source;
  let crop = [0, 0, 1, 1];
  if (el.emoji) {
    source = emojiSurface(el.emoji).pick(el.w * scale);
  } else {
    const item = env.item(el.src);
    if (!item) {
      if (env.placeholders && env.ready !== false) drawPlaceholder(ctx, el, scale, true);
      return;
    }
    if (item.trim) crop = item.trim;
    source = env.image(el.src, (el.w / crop[2]) * scale);
  }
  if (!source) return;
  const [sx, sy, sw, sh] = [crop[0] * source.width, crop[1] * source.height, crop[2] * source.width, crop[3] * source.height];
  const k = Math.min(el.w / sw, el.h / sh);
  if (el.shadow) setShadow(ctx, el.shadow, scale);
  ctx.drawImage(source, sx, sy, sw, sh, (-sw * k) / 2, (-sh * k) / 2, sw * k, sh * k);
}

// ------------------------------------------------------------------ shapes

function drawShape(ctx, el, scale) {
  const b = boxOf(el);
  const path = new Path2D();
  if (el.shape === 'ellipse') path.ellipse(0, 0, el.w / 2, el.h / 2, 0, 0, Math.PI * 2);
  else if (el.shape === 'line') roundRect(path, b, Math.min(el.radius, el.h / 2));
  else roundRect(path, b, el.radius);
  const paint = (c) => {
    c.fillStyle = el.fill.type === 'gradient' ? linear(c, b, el.fill) : el.fill.color;
    c.fill(path);
  };
  if (el.shadow) shadowOnly(ctx, el.shadow, scale, () => paint(ctx));
  paint(ctx);
  if (el.border?.width) {
    ctx.save();
    ctx.clip(path);
    ctx.strokeStyle = el.border.color;
    ctx.lineWidth = el.border.width * 2;
    ctx.stroke(path);
    ctx.restore();
  }
}

// -------------------------------------------------------------------- text

function drawText(ctx, el, scale, project, strip) {
  const l = layout(el);
  ctx.textRendering = 'geometricPrecision';
  ctx.textBaseline = 'alphabetic';
  ctx.lineJoin = 'round';
  ctx.translate(-el.w / 2, -el.h / 2);

  const glass = hasGlass(el);
  const backdrop = el.bg && !glass && textBackground(el, l);
  if (glass) {
    if (el.shadow) drawGlassShadow(ctx, el, scale, panesOf(el, l));
    drawGlassLight(ctx, project, el, strip);
  } else if (backdrop) {
    ctx.fillStyle = el.bg.color;
    if (el.shadow) shadowOnly(ctx, el.shadow, scale, () => ctx.fill(backdrop));
    ctx.fill(backdrop);
  } else if (el.shadow) {
    shadowOnly(ctx, el.shadow, scale, () => drawGlyphs(ctx, l, scale));
  }
  drawGlyphs(ctx, l, scale);
}

function drawGlyphs(ctx, l, scale) {
  const each = (paint) => {
    for (const line of l.lines) {
      for (const p of line.pieces) {
        if (/^\s/.test(p.t)) continue;
        ctx.font = fontOf(p.style);
        if (p.style.spacing) for (const [g, x] of spaced(p.t, p.style)) paint(p.style, g, p.x + x, line.baseline);
        else paint(p.style, p.style.upper ? p.t.toUpperCase() : p.t, p.x, line.baseline);
      }
    }
  };
  // All outlines go below all letters, so neighbours never get cut.
  each((s, t, x, y) => {
    if (!s.strokeWidth) return;
    ctx.strokeStyle = s.strokeColor;
    ctx.lineWidth = s.strokeWidth * 2 + Math.max(0, extra(s));
    ctx.strokeText(t, x, y);
  });
  each((s, t, x, y) => {
    if (s.thickness) return;
    ctx.fillStyle = s.color;
    ctx.fillText(t, x, y);
  });
  if (l.lines.some((line) => line.pieces.some((p) => p.style.thickness))) drawAdjusted(ctx, l, scale, each);
}

/** How much thicker strokes get, in strip pixels. `thickness` is a percentage of the size. */
const extra = (s) => ((s.thickness ?? 0) / 100) * s.size;

let adjusted;
/**
 * Letters with a changed thickness: a line along their edge adds to them or is
 * cut out of them. That takes a layer of its own, the size of the text.
 */
function drawAdjusted(ctx, l, scale, each) {
  const sizes = l.lines.flatMap((line) => line.pieces.map((p) => p.style.size));
  const pad = Math.max(...sizes) * 0.5;
  const [w, h] = [l.w + 2 * pad, l.h + 2 * pad];
  const k = Math.min(scale, 8192 / w, 8192 / h);
  // Upright text keeps to the pixels of the target, which leaves it sharp.
  const m = ctx.getTransform();
  const level = k === scale && !m.b && !m.c;
  const part = (v) => (level ? v - Math.floor(v) : 0);
  const [dx, dy] = [part(m.e - pad * k), part(m.f - pad * k)];

  adjusted ??= makeCanvas(1, 1).getContext('2d');
  const layer = adjusted;
  // Setting the size also clears it.
  layer.canvas.width = Math.ceil(w * k) + 1;
  layer.canvas.height = Math.ceil(h * k) + 1;
  layer.setTransform(k, 0, 0, k, pad * k + dx, pad * k + dy);
  layer.textRendering = 'geometricPrecision';
  layer.textBaseline = 'alphabetic';
  layer.lineJoin = 'miter';
  layer.miterLimit = 3;
  each((s, t, x, y) => {
    if (!s.thickness) return;
    layer.font = ctx.font;
    layer.fillStyle = s.color;
    layer.fillText(t, x, y);
    if (s.thickness < 0) return;
    layer.strokeStyle = s.color;
    layer.lineWidth = extra(s);
    layer.strokeText(t, x, y);
  });
  layer.globalCompositeOperation = 'destination-out';
  each((s, t, x, y) => {
    if (!(s.thickness < 0)) return;
    layer.font = ctx.font;
    layer.strokeStyle = '#000';
    layer.lineWidth = -extra(s);
    layer.strokeText(t, x, y);
  });
  ctx.drawImage(layer.canvas, -pad - dx / k, -pad - dy / k, layer.canvas.width / k, layer.canvas.height / k);
}

/** Around the panes only, as they would show it through. */
function drawGlassShadow(ctx, el, scale, panes) {
  const far = 1e5;
  const shape = new Path2D();
  ctx.save();
  for (const b of panes) {
    roundRect(shape, b, b.r);
    const around = new Path2D();
    around.rect(-far, -far, 2 * far, 2 * far);
    roundRect(around, b, b.r);
    ctx.clip(around, 'evenodd');
  }
  shadowOnly(ctx, el.shadow, scale, () => ctx.fill(shape));
  ctx.restore();
}

function textBackground(el, l) {
  const { mode, padX, padY, radius } = el.bg;
  const path = new Path2D();
  if (mode === 'box') {
    roundRect(path, { x: -padX, y: -padY, w: l.w + 2 * padX, h: l.h + 2 * padY }, radius);
    return path;
  }
  for (const line of l.lines) {
    if (line.w < 1) continue;
    const glyphs = line.bottom - line.top;
    const size = Math.min(glyphs, line.h);
    const y = line.y + (line.h - size) / 2;
    roundRect(path, { x: line.x - padX, y: y - padY, w: line.w + 2 * padX, h: size + 2 * padY }, radius);
  }
  return path;
}
