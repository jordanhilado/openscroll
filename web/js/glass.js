// SPDX-License-Identifier: MIT OR Apache-2.0
// Liquid glass: panes that blur and bend what lies below them.
//
// A shader works out the distance to the pane's edge and from it how far each
// pixel is bent. It draws the glass for the canvas, and the same bending as a
// picture for ffmpeg, which applies it to moving clips.

import { bounds, center, rad } from './geometry.js';
import { makeCanvas } from './media.js';
import { heightOf, stripWidth, W } from './model.js';
import { layout } from './richtext.js';

export const newGlass = () => ({ blur: 6, bend: 60, tint: 12, color: '#ffffff' });

export const hasGlass = (el) => el.type === 'text' && !el.hidden && !!el.bg?.glass && el.runs.some((r) => r.t.trim());

const MAX_PANES = 64;
// A little blur hides that ffmpeg bends by whole pixels.
const sigmaOf = (glass) => Math.max(1.2, glass.blur);

/** The rounded boxes a pane is made of, from the top left of the text. */
export function panesOf(el, l = layout(el)) {
  const { mode, padX, padY, radius } = el.bg;
  let boxes;
  if (mode === 'box') {
    boxes = [{ x: -padX, y: -padY, w: l.w + 2 * padX, h: l.h + 2 * padY }];
  } else {
    const lines = l.lines.filter((line) => line.w >= 1).map((line) => {
      const h = Math.min(line.bottom - line.top, line.h);
      return { x: line.x - padX, y: line.y + (line.h - h) / 2 - padY, w: line.w + 2 * padX, h: h + 2 * padY };
    });
    // Boxes across neighbouring lines let them run into one another.
    const joints = lines.slice(1).flatMap((b, i) => {
      const a = lines[i];
      const x = Math.max(a.x, b.x);
      const w = Math.min(a.x + a.w, b.x + b.w) - x;
      return b.y <= a.y + a.h && w > 1 ? [{ x, y: a.y, w, h: b.y + b.h - a.y }] : [];
    });
    boxes = [...lines, ...joints].slice(0, MAX_PANES);
  }
  return boxes.map((b) => ({ ...b, r: Math.min(radius, b.w / 2, b.h / 2) }));
}

/** How far beyond a slide's edge its glass needs to see, in strip pixels. */
export function glassMargin(project, i) {
  let margin = 0;
  for (const el of project.elements) {
    if (!hasGlass(el)) continue;
    const reach = Math.ceil(3 * sigmaOf(el.bg.glass) + el.bg.glass.bend);
    const b = bounds(el);
    const [x0, x1] = [b.x - el.bg.padX * 1.5, b.x + b.w + el.bg.padX * 1.5];
    const crosses = (x) => x0 < x + reach && x1 > x - reach;
    if ((i > 0 && crosses(i * W)) || (i < project.slides.length - 1 && crosses((i + 1) * W))) margin = Math.max(margin, reach);
  }
  return margin;
}

/**
 * Where the glass of `el` lands on a canvas with the given strip transform.
 * The region includes what the blur takes in, but nothing outside the strip.
 */
function setup(m, canvas, project, el) {
  const panes = panesOf(el);
  if (!panes.length) return null;
  const { glass } = el.bg;
  const scale = m.a;
  const c = center(el);
  const [cos, sin] = [Math.cos(rad(el.rot)), Math.sin(rad(el.rot))];
  const xs = [];
  const ys = [];
  for (const b of panes) {
    for (const x of [b.x, b.x + b.w]) {
      for (const y of [b.y, b.y + b.h]) {
        const [u, v] = [x - el.w / 2, y - el.h / 2];
        xs.push(m.e + (c.x + u * cos - v * sin) * scale);
        ys.push(m.f + (c.y + u * sin + v * cos) * scale);
      }
    }
  }
  const reach = 3 * sigmaOf(glass) * scale + 1;
  const x = Math.floor(Math.max(Math.min(...xs) - reach, 0, m.e));
  const y = Math.floor(Math.max(Math.min(...ys) - reach, 0, m.f));
  const right = Math.ceil(Math.min(Math.max(...xs) + reach, canvas.width, m.e + stripWidth(project) * scale));
  const bottom = Math.ceil(Math.min(Math.max(...ys) + reach, canvas.height, m.f + heightOf(project) * scale));
  if (right - x < 2 || bottom - y < 2) return null;
  const thinnest = Math.min(...panes.map((b) => Math.min(b.w, b.h)));
  return {
    x, y, w: right - x, h: bottom - y, panes, glass, scale, cos, sin, el,
    // Strip position of the region's corner, from the element's centre.
    origin: [(x - m.e) / scale - c.x, (y - m.f) / scale - c.y],
    edge: Math.max(4, Math.min(thinnest / 2, 14 + glass.bend * 0.5)),
  };
}

// ------------------------------------------------------------------- shader

const VERTEX = `#version 300 es
void main() {
  vec2 uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;

const BLUR = `#version 300 es
precision highp float;
uniform sampler2D picture;
uniform vec2 direction;
uniform float sigma;
out vec4 color;
void main() {
  vec2 size = vec2(textureSize(picture, 0));
  vec4 sum = vec4(0.0);
  float total = 0.0;
  int n = int(ceil(sigma * 3.0));
  for (int i = -n; i <= n; i++) {
    float k = exp(-0.5 * float(i * i) / (sigma * sigma));
    sum += k * texture(picture, (gl_FragCoord.xy + direction * float(i)) / size);
    total += k;
  }
  color = sum / total;
}`;

const GLASS = `#version 300 es
precision highp float;
uniform sampler2D picture;
uniform int mode;
uniform vec2 size;
uniform vec2 origin;
uniform vec2 turn;
uniform vec2 middle;
uniform float scale;
uniform float edge;
uniform float bend;
uniform float opacity;
uniform vec4 tint;
uniform int count;
uniform vec4 boxes[${MAX_PANES}];
uniform float radii[${MAX_PANES}];
out vec4 color;

float distanceTo(vec2 p) {
  float d = 1e6;
  for (int i = 0; i < count; i++) {
    vec2 q = abs(p - boxes[i].xy) - boxes[i].zw + radii[i];
    d = min(d, length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radii[i]);
  }
  return d;
}

void main() {
  // Pixels from the top left, then the same point in the text's own axes.
  vec2 at = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  vec2 s = at / scale + origin;
  vec2 p = vec2(s.x * turn.x + s.y * turn.y, s.y * turn.x - s.x * turn.y) + middle;

  float d = distanceTo(p);
  float inside = clamp(0.5 - d * scale, 0.0, 1.0);
  vec2 e = vec2(0.75, 0.0);
  vec2 slope = vec2(distanceTo(p + e.xy) - distanceTo(p - e.xy), distanceTo(p + e.yx) - distanceTo(p - e.yx));
  vec2 outward = length(slope) > 1e-4 ? normalize(slope) : vec2(0.0);

  // The rim is round like a drop: hardly bent inside, strongly at the edge.
  float t = clamp(1.0 + d / edge, 0.0, 1.0);
  float steep = 1.0 - sqrt(max(0.0, 1.0 - t * t));
  vec2 local = -outward * steep * bend;
  vec2 shift = vec2(local.x * turn.x - local.y * turn.y, local.x * turn.y + local.y * turn.x);

  if (mode == 0) {
    color = vec4(texture(picture, (at + shift * scale) / size).rgb, 1.0) * inside * opacity;
  } else if (mode == 1) {
    // Light from the top left. It fades in softly, so it never reads as a line.
    float light = dot(outward, normalize(vec2(-0.45, -1.0)));
    float shine = t * t * (3.0 - 2.0 * t) * (light > 0.0 ? 0.2 * light : -0.07 * light);
    float a = tint.a + shine * (1.0 - tint.a);
    color = vec4(tint.rgb * tint.a + shine * (1.0 - tint.a), a) * inside;
  } else {
    color = vec4((floor(shift + 0.5) + 128.0) / 255.0, inside * opacity, 1.0);
  }
}`;

let gpu;
function start() {
  const canvas = makeCanvas(1, 1);
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false });
  if (!gl) return null;
  const build = (fragment) => {
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    const places = new Map();
    return { program, at: (name) => places.get(name) ?? places.set(name, gl.getUniformLocation(program, name)).get(name) };
  };
  const [blur, glass] = [build(BLUR), build(GLASS)];
  if (!blur || !glass) return null;
  const textures = [0, 1, 2].map(() => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.LINEAR);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
    return t;
  });
  canvas.addEventListener('webglcontextlost', () => { gpu = undefined; });
  return { canvas, gl, blur, glass, textures, frame: gl.createFramebuffer(), small: makeCanvas(1, 1).getContext('2d') };
}

const MODES = { glass: 0, light: 1, map: 2 };

/** Draws one view of a pane. The canvas is shared: use it before the next call. */
function run(s, mode, backdrop) {
  if (gpu === undefined) gpu = start();
  if (!gpu) return null;
  const { canvas, gl, blur, glass, textures, frame, small } = gpu;
  if (backdrop) {
    // Wide blurs work on a reduced copy, which looks the same.
    const sigma = sigmaOf(s.glass) * s.scale;
    const k = Math.min(1, 6 / sigma);
    const [w, h] = [Math.ceil(s.w * k), Math.ceil(s.h * k)];
    Object.assign(small.canvas, { width: w, height: h });
    small.imageSmoothingQuality = 'high';
    small.drawImage(backdrop, s.x, s.y, s.w, s.h, 0, 0, w, h);
    gl.bindTexture(gl.TEXTURE_2D, textures[0]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, small.canvas);
    gl.useProgram(blur.program);
    gl.uniform1f(blur.at('sigma'), sigma * k);
    gl.viewport(0, 0, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
    for (const pass of [0, 1]) {
      gl.bindTexture(gl.TEXTURE_2D, textures[pass + 1]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, textures[pass + 1], 0);
      gl.bindTexture(gl.TEXTURE_2D, textures[pass]);
      gl.uniform2f(blur.at('direction'), pass ? 0 : 1, pass ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, textures[2]);
  }
  if (canvas.width !== s.w || canvas.height !== s.h) Object.assign(canvas, { width: s.w, height: s.h });
  gl.viewport(0, 0, s.w, s.h);
  gl.useProgram(glass.program);
  const set = (name, ...v) => gl[`uniform${v.length}f`](glass.at(name), ...v);
  gl.uniform1i(glass.at('mode'), MODES[mode]);
  gl.uniform1i(glass.at('count'), s.panes.length);
  set('size', s.w, s.h);
  set('origin', ...s.origin);
  set('turn', s.cos, s.sin);
  set('middle', s.el.w / 2, s.el.h / 2);
  set('scale', s.scale);
  set('edge', s.edge);
  set('bend', Math.min(s.glass.bend, 120));
  set('opacity', s.el.opacity);
  const n = parseInt(s.glass.color.slice(1, 7), 16);
  set('tint', (n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, s.glass.tint / 100);
  gl.uniform4fv(glass.at('boxes'), s.panes.flatMap((b) => [b.x + b.w / 2, b.y + b.h / 2, b.w / 2, b.h / 2]));
  gl.uniform1fv(glass.at('radii'), s.panes.map((b) => b.r));
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  return canvas;
}

function stamp(ctx, picture, s) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(picture, s.x, s.y);
  ctx.restore();
}

/** Blurs and bends what is on the canvas below the element. `ctx` is in strip pixels. */
export function drawGlass(ctx, project, el) {
  const s = setup(ctx.getTransform(), ctx.canvas, project, el);
  const picture = s && run(s, 'glass', ctx.canvas);
  if (picture) stamp(ctx, picture, s);
}

/** The colour and light on top of the glass. `m` is the strip's transform. */
export function drawGlassLight(ctx, project, el, m) {
  const s = setup(m, ctx.canvas, project, el);
  const picture = s && run(s, 'light');
  if (picture) stamp(ctx, picture, s);
}

/** For video export: red and green say how far to bend, blue is the pane's shape. */
export function glassMap(canvas, project, el, left) {
  const s = setup({ a: 1, e: -left, f: 0 }, canvas, project, el);
  const picture = s && run(s, 'map');
  return picture && { picture, x: s.x, y: s.y, w: s.w, h: s.h, blur: sigmaOf(s.glass) };
}
