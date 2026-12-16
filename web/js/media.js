// SPDX-License-Identifier: MIT OR Apache-2.0
// The library as the browser sees it, and loading, caching and colour-adjusting
// pictures for drawing.

import { api, mediaUrl } from './api.js';
import { applyLutToPixels, lutKey, LUT_SIZE, makeLut } from './color.js';

export const library = {
  items: [],
  byPath: new Map(),
  revision: 0,
  busy: true,
  pending: 0,
  listeners: new Set(),
};

let timer;
/** Fetches library changes, and keeps going while the server is still working. */
export async function pollLibrary() {
  clearTimeout(timer);
  try {
    const s = await api.library(library.revision);
    const changed = !!s.items || s.busy !== library.busy;
    Object.assign(library, { revision: s.revision, busy: s.busy, pending: s.pending });
    if (s.items) {
      library.items = s.items;
      library.byPath = new Map(s.items.map((i) => [i.path, i]));
    }
    if (changed) library.listeners.forEach((f) => f());
    if (s.busy) timer = setTimeout(pollLibrary, 400);
  } catch {
    timer = setTimeout(pollLibrary, 3000);
  }
}

export async function rescan() {
  await api.rescan();
  await pollLibrary();
}

// ---------------------------------------------------------------- surfaces

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/**
 * A picture as a chain of half-size copies. Drawing from the closest size keeps
 * zoomed-out canvases fast and free of shimmer. Copies are sRGB canvases, so
 * wide-gamut photos are converted once and not on every frame.
 */
export class Surface {
  constructor(source, w, h) {
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, c.width, c.height);
    this.levels = [c];
    this.bytes = c.width * c.height * 5.3;
  }

  get full() {
    return this.levels[0];
  }

  /** The smallest level that is at least `width` pixels wide. */
  pick(width) {
    let i = 0;
    while (true) {
      const level = this.levels[i];
      if (level.width / 2 < width || Math.min(level.width, level.height) < 64) return level;
      if (!this.levels[i + 1]) {
        const half = makeCanvas(level.width / 2, level.height / 2);
        const ctx = half.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(level, 0, 0, half.width, half.height);
        this.levels.push(half);
      }
      i++;
    }
  }
}

/** Keeps the most recently used surfaces within a memory budget. */
export class SurfaceCache {
  constructor(budget) {
    this.budget = budget;
    this.map = new Map();
    this.bytes = 0;
  }

  get(key) {
    const s = this.map.get(key);
    if (s) {
      this.map.delete(key);
      this.map.set(key, s);
    }
    return s;
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
  }

  set(key, surface) {
    this.map.set(key, surface);
    this.bytes += surface.bytes;
    for (const [k, s] of this.map) {
      if (this.bytes <= this.budget || k === key) break;
      this.map.delete(k);
      this.bytes -= s.bytes;
    }
  }
}

const surfaces = new SurfaceCache(700e6);
const adjusted = new SurfaceCache(500e6);
const loading = new Set();
const failed = new Map();
let onLoad = () => {};
export const setOnLoad = (f) => { onLoad = f; };

export async function loadImage(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}

function request(item, variant) {
  const key = `${item.key}/${variant}`;
  const found = surfaces.get(key);
  if (found || loading.has(key) || (failed.get(key) ?? 0) > 2) return found;
  loading.add(key);
  loadImage(mediaUrl(item, variant))
    .then((img) => surfaces.set(key, new Surface(img, img.naturalWidth, img.naturalHeight)))
    .catch(() => failed.set(key, (failed.get(key) ?? 0) + 1))
    .finally(() => {
      loading.delete(key);
      onLoad();
    });
  return undefined;
}

/**
 * The best cached copy for drawing `width` device pixels wide, or undefined
 * while loading. Shows the thumbnail until the preview arrives.
 */
export function previewSurface(item, width) {
  if (!item || item.error) return undefined;
  const thumbWidth = 360 * Math.min(1, item.width / item.height);
  if (width <= thumbWidth * 1.1) return request(item, 'thumb') ?? surfaces.get(`${item.key}/preview`);
  return request(item, 'preview') ?? request(item, 'thumb');
}

/** `surface` with colour adjustments applied; cached. */
export function adjustedSurface(id, surface, adjust) {
  const lut = lutKey(adjust);
  if (!lut) return surface;
  const key = `${id}/${surface.full.width}/${lut}`;
  let out = adjusted.get(key);
  if (!out) {
    const c = surface.full;
    out = new Surface(applyLut(c, c.width, c.height, adjust), c.width, c.height);
    adjusted.set(key, out);
  }
  return out;
}

// ----------------------------------------------------------- colour tables

let gpu;
const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`;
const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D picture;
uniform sampler3D lut;
in vec2 uv;
out vec4 color;
void main() {
  vec4 c = texture(picture, vec2(uv.x, 1.0 - uv.y));
  const float n = ${LUT_SIZE}.0;
  vec3 rgb = texture(lut, c.rgb * (n - 1.0) / n + 0.5 / n).rgb;
  color = vec4(rgb * c.a, c.a);
}`;

function startGpu() {
  const canvas = makeCanvas(1, 1);
  const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'picture'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'lut'), 1);
  const texture = (target, filter) => {
    const t = gl.createTexture();
    gl.bindTexture(target, t);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(target, p, filter);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) {
      if (target === gl.TEXTURE_3D || p !== gl.TEXTURE_WRAP_R) gl.texParameteri(target, p, gl.CLAMP_TO_EDGE);
    }
    return t;
  };
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture(gl.TEXTURE_2D, gl.LINEAR));
  canvas.addEventListener('webglcontextlost', () => { gpu = undefined; });
  return { canvas, gl, texture, luts: new Map(), max: gl.getParameter(gl.MAX_TEXTURE_SIZE) };
}

/**
 * Runs a picture or video frame through its colour table. The returned canvas
 * is shared: draw it before the next call.
 */
export function applyLut(source, w, h, adjust) {
  if (gpu === undefined) gpu = startGpu();
  if (!gpu || Math.max(w, h) > gpu.max) {
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, c.width, c.height);
    const pixels = ctx.getImageData(0, 0, c.width, c.height);
    applyLutToPixels(pixels.data, makeLut(adjust));
    ctx.putImageData(pixels, 0, 0);
    return c;
  }
  const { canvas, gl, luts } = gpu;
  if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
  gl.viewport(0, 0, w, h);
  gl.activeTexture(gl.TEXTURE1);
  const key = lutKey(adjust);
  let lut = luts.get(key);
  if (lut) {
    gl.bindTexture(gl.TEXTURE_3D, lut);
  } else {
    lut = gpu.texture(gl.TEXTURE_3D, gl.LINEAR);
    const n = LUT_SIZE;
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, n, n, n, 0, gl.RGBA, gl.FLOAT, makeLut(adjust));
    luts.set(key, lut);
    if (luts.size > 32) {
      const [oldest, t] = luts.entries().next().value;
      gl.deleteTexture(t);
      luts.delete(oldest);
    }
  }
  gl.activeTexture(gl.TEXTURE0);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  return canvas;
}

// ------------------------------------------------------------- small extras

const emojis = new Map();
/** An emoji drawn large and trimmed to its visible pixels. */
export function emojiSurface(char) {
  let s = emojis.get(char);
  if (!s) {
    const size = 512;
    const c = makeCanvas(size * 2, size * 2);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.font = `${size}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(char, size, size);
    const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
    let [x0, y0, x1, y1] = [width, height, 0, 0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (data[(y * width + x) * 4 + 3] > 8) {
          [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
        }
      }
    }
    if (x1 <= x0) [x0, y0, x1, y1] = [0, 0, 1, 1];
    const t = makeCanvas(x1 - x0, y1 - y0);
    t.getContext('2d').drawImage(c, -x0, -y0);
    s = new Surface(t, t.width, t.height);
    emojis.set(char, s);
  }
  return s;
}

const blurs = new Map();
/** A small, heavily blurred copy for backgrounds; looks the same at any zoom. */
export function blurredSurface(item, amount) {
  const key = `${item.key}/${amount}`;
  let s = blurs.get(key);
  if (!s) {
    const source = request(item, 'thumb');
    if (!source) return undefined;
    const w = 160;
    const h = Math.max(1, Math.round((w * source.full.height) / source.full.width));
    const c = makeCanvas(w, h);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source.full, 0, 0, w, h);
    const pixels = ctx.getImageData(0, 0, w, h);
    const r = Math.max(1, Math.round((amount / 100) * 14));
    for (let pass = 0; pass < 3; pass++) {
      boxBlur(pixels.data, w, h, r, 4, w * 4);
      boxBlur(pixels.data, h, w, r, w * 4, 4);
    }
    ctx.putImageData(pixels, 0, 0);
    // Enlarge smoothly once, so the final stretch shows no blocks.
    s = new Surface(c, w * 4, h * 4);
    blurs.set(key, s);
  }
  return s;
}

function boxBlur(data, length, lines, r, step, stride) {
  const line = new Float32Array(length);
  for (let n = 0; n < lines; n++) {
    for (let c = 0; c < 3; c++) {
      const at = (i) => n * stride + Math.min(length - 1, Math.max(0, i)) * step + c;
      let sum = 0;
      for (let i = -r; i <= r; i++) sum += data[at(i)];
      for (let i = 0; i < length; i++) {
        line[i] = sum / (2 * r + 1);
        sum += data[at(i + r + 1)] - data[at(i - r)];
      }
      for (let i = 0; i < length; i++) data[at(i)] = line[i] + 0.5;
    }
  }
}

let grain;
/** Seamless noise: grey specks as black or white with varying alpha. */
export function grainTile() {
  if (!grain) {
    grain = makeCanvas(256, 256);
    const ctx = grain.getContext('2d');
    const pixels = ctx.createImageData(256, 256);
    let seed = 0x2f6e2b1;
    const random = () => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0;
      return ((seed ^ (seed >>> 13)) >>> 0) / 2 ** 32;
    };
    for (let i = 0; i < pixels.data.length; i += 4) {
      const v = random() + random() + random() - 1.5;
      pixels.data.fill(v > 0 ? 255 : 0, i, i + 3);
      pixels.data[i + 3] = Math.min(255, Math.abs(v) * 150);
    }
    ctx.putImageData(pixels, 0, 0);
  }
  return grain;
}
