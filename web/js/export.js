// SPDX-License-Identifier: MIT OR Apache-2.0
// Full-resolution export.
//
// Photo slides are drawn here and sent as JPEG. For slides with video, the
// still parts between the clips are drawn as transparent PNGs, and the server
// has ffmpeg put the moving pictures in between. See docs/ARCHITECTURE.md.

import { api, mediaUrl } from './api.js';
import { cubeFile, lutKey } from './color.js';
import { glassMap, glassMargin, hasGlass } from './glass.js';
import { bounds, overlaps, toWorld, visibleSource } from './geometry.js';
import { applyLut, blurredSurface, library, loadImage, makeCanvas, Surface, SurfaceCache } from './media.js';
import { heightOf, nameOf, W } from './model.js';
import { stop } from './playback.js';
import { drawEffectsLayer, drawMaskLayer, drawShadowOf, drawSlide, drawStrip, hasEffects, isVideo, isVisible, mediaGeometry } from './render.js';
import { save, store } from './store.js';
import { button, dialog, h } from './ui.js';

// ----------------------------------------------------------------- sources

const originals = new SurfaceCache(900e6);

async function original(item) {
  const key = item.key;
  if (!originals.get(key)) {
    const img = await loadImage(mediaUrl(item, 'original'));
    originals.set(key, new Surface(img, img.naturalWidth, img.naturalHeight));
  }
  return originals.get(key);
}

/** Loads what slide `i` needs and returns the `env` to draw it with. */
export async function sourcesFor(project, i, margin) {
  const slide = slideArea(project, i);
  const area = { ...slide, x: slide.x - margin, w: W + 2 * margin };
  const loaded = new Map();
  for (const el of project.elements) {
    if (el.hidden || !el.src || !isVisible(el, area)) continue;
    const item = library.byPath.get(el.src);
    if (isVideo(el)) {
      // A clip on the next slide that only shimmers through glass: a still will do.
      if (item && !overlaps(bounds(el), slide)) {
        const img = await loadImage(mediaUrl(item, 'preview'));
        loaded.set(el.src, new Surface(img, img.naturalWidth, img.naturalHeight));
      }
      continue;
    }
    if (item && !loaded.has(el.src)) loaded.set(el.src, await original(item));
  }
  const backgrounds = [project.background, ...project.slides.map((s) => s.bg)];
  for (const bg of backgrounds) {
    const item = bg?.type === 'blur' && library.byPath.get(bg.src);
    for (let i = 0; item && !blurredSurface(item, bg.blur ?? 60) && i < 200; i++) await new Promise((r) => setTimeout(r, 30));
  }
  return {
    placeholders: false,
    item: (path) => library.byPath.get(path),
    image: (path, width) => loaded.get(path)?.pick(width),
    picture(el, width) {
      const source = loaded.get(el.src)?.pick(width);
      return source && lutKey(el.adjust) ? applyLut(source, source.width, source.height, el.adjust) : source;
    },
  };
}

export const slideArea = (project, i) => ({ x: i * W, y: 0, w: W, h: heightOf(project) });

const toBlob = (canvas, type, quality) =>
  new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The browser ran out of memory while exporting.'))), type, quality);
  });

// ------------------------------------------------------------------ slides

export const visibleVideos = (project, area) => project.elements
  .map((el, index) => ({ el, index }))
  .filter(({ el }) => isVideo(el) && !el.hidden && overlaps(bounds(el), area) && library.byPath.get(el.src));

/** Renders slide `i` as a canvas, exactly as it's exported. */
export async function renderSlide(project, i) {
  const env = await sourcesFor(project, i, glassMargin(project, i));
  // Not an opaque context: those get coloured (LCD) edges on text.
  const canvas = makeCanvas(W, heightOf(project));
  drawSlide(canvas.getContext('2d'), project, env, i, 1);
  return canvas;
}

/** The layers and the description of a video slide. `put` receives each file. */
export async function describeVideoSlide(project, i, put) {
  const H = heightOf(project);
  // Glass at the edge needs a bit of the next slide; the server cuts it off.
  const margin = glassMargin(project, i);
  const area = { x: i * W - margin, y: 0, w: W + 2 * margin, h: H };
  const env = await sourcesFor(project, i, margin);
  const videos = visibleVideos(project, slideArea(project, i));
  const view = { x: area.x, y: 0, scale: 1 };
  // Not an opaque context: those get coloured (LCD) edges on text.
  const canvas = makeCanvas(area.w, H);
  const ctx = canvas.getContext('2d');
  const clear = () => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, area.w, H);
  };
  const onStrip = (f) => {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, -area.x, 0);
    f();
    ctx.restore();
  };
  const send = async (file) => {
    await put(file, await toBlob(canvas, 'image/png'));
    return file;
  };

  const layers = [];
  const still = async (from, to, video) => {
    const some = project.elements.slice(from, to).some((el) => !el.hidden && isVisible(el, area));
    if (from > 0 && !some && !video?.shadow) return;
    clear();
    drawStrip(ctx, project, env, view, { from, to, background: from === 0, glass: from === 0 });
    if (video) onStrip(() => drawShadowOf(ctx, video, env, 1));
    layers.push({ type: 'static', file: await send(`still${layers.length}.png`) });
  };

  // Glass over a clip can't be drawn here. ffmpeg bends the picture below it,
  // and the element's own drawing follows in the next still.
  const panes = project.elements.map((el, index) => ({ el, index }))
    .filter(({ el, index }) => hasGlass(el) && index > videos[0].index && isVisible(el, area));
  let from = 0;
  for (const { el, index } of [...videos, ...panes].sort((a, b) => a.index - b.index)) {
    if (hasGlass(el)) {
      await still(from, index);
      from = index;
      const map = glassMap(canvas, project, el, area.x);
      if (!map) continue;
      const { picture, ...where } = map;
      const file = `glass${layers.length}.png`;
      await put(file, await toBlob(picture, 'image/png'));
      layers.push({ type: 'glass', map: file, ...where });
      continue;
    }
    await still(from, index, el);
    from = index + 1;
    const item = library.byPath.get(el.src);
    const { place } = mediaGeometry(el, item);
    const n = layers.length;
    clear();
    onStrip(() => drawMaskLayer(ctx, el, item));
    const mask = await send(`mask${n}.png`);
    let fx = null;
    if (hasEffects(el)) {
      clear();
      onStrip(() => drawEffectsLayer(ctx, el, item));
      fx = await send(`fx${n}.png`);
    }
    let lut = null;
    if (lutKey(el.adjust)) {
      lut = `lut${n}.cube`;
      await put(lut, cubeFile(el.adjust));
    }
    const c = toWorld(el, place);
    const v = el.video;
    layers.push({
      type: 'video', path: el.src, mask, fx, lut,
      timing: { start: v.start, end: Math.min(v.end, item.duration), speed: v.speed, repeat: v.loop, muted: v.muted, volume: v.volume },
      place: {
        cx: c.x - area.x, cy: c.y, scale: place.scale, angle: el.rot + place.rot,
        flip_x: place.flipX, flip_y: place.flipY, visible: visibleSource(place, el.crop, item.width, item.height),
      },
    });
  }
  // `from` is past the last video here, even when that was the first element.
  await still(Math.max(from, 1), Infinity);
  return { width: area.w, height: H, margin, layers };
}

export const hasVideo = (project, i) => visibleVideos(project, slideArea(project, i)).length > 0;

// ------------------------------------------------------------------ export

/** Renders and writes every slide. Returns the server's final report. */
export async function runExport(project, name, { onProgress = () => {}, signal, limits, reveal = true } = {}) {
  const n = project.slides.length;
  const { id } = await api.export.start(name, n);
  const cancel = () => api.export.cancel(id).catch(() => {});
  signal?.addEventListener('abort', cancel);
  const check = () => signal?.throwIfAborted();
  const polling = setInterval(() => api.export.progress(id).then((p) => onProgress(p.slides)).catch(() => {}), 300);
  const encoding = [];
  let failure = null;
  try {
    for (let i = 0; i < n; i++) {
      check();
      if (failure) throw failure;
      if (!hasVideo(project, i)) {
        const canvas = await renderSlide(project, i);
        await api.export.photo(id, i + 1, await toBlob(canvas, 'image/jpeg', limits?.jpeg_quality ?? 0.95), signal);
        continue;
      }
      // The hosted build has no ffmpeg: there the browser encodes the slide itself.
      if (api.export.film) {
        await api.export.film(id, i + 1, project, i, { limits, signal });
        continue;
      }
      const spec = await describeVideoSlide(project, i, (file, body) => api.export.layer(id, i + 1, file, body, signal));
      // Encode at most two slides at once; ffmpeg itself uses every core.
      if (encoding.length >= 2) await Promise.race(encoding);
      const job = api.export.video(id, i + 1, spec, signal)
        .catch((e) => { failure ??= e; })
        .finally(() => encoding.splice(encoding.indexOf(job), 1));
      encoding.push(job);
    }
    await Promise.all(encoding);
    check();
    if (failure) throw failure;
    return await api.export.finish(id, reveal);
  } catch (e) {
    if (!signal?.aborted) await cancel();
    throw e;
  } finally {
    clearInterval(polling);
    signal?.removeEventListener('abort', cancel);
    originals.clear();
  }
}

/** Things worth knowing before exporting. */
function problems(project, status) {
  const list = [];
  const shown = project.elements.filter((e) => !e.hidden);
  const missing = shown.filter((e) => e.src && !library.byPath.get(e.src));
  const unreadable = shown.filter((e) => library.byPath.get(e.src)?.error);
  const empty = shown.filter((e) => e.type === 'media' && !e.src);
  const videos = shown.filter(isVideo);
  const long = videos.filter((e) => (e.video.end - e.video.start) / e.video.speed > status.limits.max_video_seconds);
  if (missing.length) list.push(`${missing.length} missing ${missing.length === 1 ? 'file' : 'files'} will be left out: ${missing.map(nameOf).join(', ')}`);
  if (unreadable.length) list.push(`${unreadable.length} unreadable ${unreadable.length === 1 ? 'file' : 'files'} will be left out.`);
  if (empty.length) list.push(`${empty.length} empty ${empty.length === 1 ? 'frame' : 'frames'} won’t show.`);
  if (long.length) list.push(`Videos are cut at ${status.limits.max_video_seconds} seconds, Instagram’s limit for one slide.`);
  return { list, blocked: videos.length > 0 && !status.ffmpeg };
}

export function openExport(status) {
  stop();
  const project = JSON.parse(JSON.stringify(store.project));
  const n = project.slides.length;
  const films = project.slides.filter((_, i) => hasVideo(project, i)).length;
  const { list, blocked } = problems(project, status);
  const abort = new AbortController();
  let running = false;
  const body = h('div.export');
  const box = dialog('Export', body, { onClose: () => running && abort.abort() });

  const start = async () => {
    running = true;
    const cells = project.slides.map((_, i) => h('i', { title: `Slide ${i + 1}` }));
    const bar = h('progress', { max: n, value: 0, 'aria-label': 'Export progress' });
    const label = h('p', { role: 'status' }, 'Rendering slides…');
    body.replaceChildren(label, bar, h('div.cells', {}, cells), h('div.actions', {}, button('Cancel', () => box.close())));
    const onProgress = (slides) => {
      const total = slides.reduce((a, b) => a + b, 0);
      bar.value = total;
      const done = slides.filter((s) => s >= 1).length;
      label.textContent = `${done} of ${n} slides done`;
      slides.forEach((s, i) => cells[i].style.setProperty('--done', s));
    };
    try {
      await save();
      const result = await runExport(project, store.name, { onProgress, signal: abort.signal, limits: status.limits });
      running = false;
      body.replaceChildren(
        h('p', {}, `Saved ${result.files.length} ${result.files.length === 1 ? 'file' : 'files'}, numbered in posting order.`),
        h('p.path', {}, result.folder),
        // The hosted build has things to add: what was left out, and the download itself.
        ...(result.notes?.length ? [h('ul.warn', {}, result.notes.map((t) => h('li', {}, t)))] : []),
        h('div.actions', {},
          result.download && h('a.button', { href: result.download.url, download: result.download.name }, 'Download again'),
          button('Done', () => box.close(), { className: 'button primary' })));
    } catch (e) {
      running = false;
      if (abort.signal.aborted) return;
      body.replaceChildren(h('p.warn', {}, 'The export didn’t finish, and nothing was saved.'), h('pre', {}, e.message),
        h('div.actions', {}, button('Close', () => box.close()), button('Try again', start, { className: 'button primary' })));
    }
  };

  const summary = [films < n && `${n - films} ${n - films === 1 ? 'photo' : 'photos'} (JPEG)`, films && `${films} ${films === 1 ? 'video' : 'videos'} (MP4)`].filter(Boolean).join(' and ');
  body.append(...[
    h('p', {}, `${n} ${n === 1 ? 'slide' : 'slides'} at ${W} × ${heightOf(project)} px: ${summary}.`),
    blocked && (status.noVideo
      ? h('div.warn', {}, h('p', {}, status.noVideo))
      : h('div.warn', {}, h('p', {}, 'Video slides need ffmpeg, which isn’t installed. Install it, then try again:'), h('pre', {}, status.ffmpegHint))),
    list.length > 0 && h('ul.warn', {}, list.map((t) => h('li', {}, t))),
    h('div.actions', {}, button('Cancel', () => box.close()), button('Export', start, { className: 'button primary', disabled: blocked })),
  ].filter(Boolean));
  box.querySelector('.primary').focus();
}
