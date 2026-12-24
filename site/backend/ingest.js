// SPDX-License-Identifier: MIT OR Apache-2.0
// Hosted build only: what src/library.rs, src/photo.rs and ffmpeg do when a
// file is found, done by the browser when a file is added.

const THUMB = 360;
const PREVIEW = 1600;
const STRIP_FRAMES = 12;
const STRIP_HEIGHT = 96;

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/** `source` scaled down to fit `max` pixels. Halves first, so nothing shimmers. */
function shrink(source, sw, sh, max) {
  const k = Math.min(1, max / Math.max(sw, sh));
  const [w, h] = [Math.max(1, Math.round(sw * k)), Math.max(1, Math.round(sh * k))];
  let [current, cw, ch] = [source, sw, sh];
  const draw = (tw, th) => {
    const c = makeCanvas(tw, th);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(current, 0, 0, c.width, c.height);
    [current, cw, ch] = [c, c.width, c.height];
  };
  while (cw >= w * 2 && ch >= h * 2) draw(cw / 2, ch / 2);
  if (cw !== w || ch !== h || current === source) draw(w, h);
  return current;
}

const toBlob = (canvas, type, quality) => new Promise((resolve, reject) => {
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The browser ran out of memory.'))), type, quality);
});

/** As `measure` in src/photo.rs: is a meaningful part see-through, and where are the visible pixels? */
function measure(canvas) {
  const { width: w, height: h } = canvas;
  const { data } = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);
  let [x0, y0, x1, y1] = [w, h, 0, 0];
  let seeThrough = 0;
  for (let y = 0, i = 3; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      if (data[i] < 250) seeThrough++;
      if (data[i] > 8) {
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x >= x1) x1 = x + 1;
        if (y >= y1) y1 = y + 1;
      }
    }
  }
  if (seeThrough * 200 < w * h || x1 <= x0) return { alpha: false, trim: null };
  return { alpha: true, trim: [x0 / w, y0 / h, (x1 - x0) / w, (y1 - y0) / h] };
}

async function copies(source, sw, sh, transparent) {
  const preview = shrink(source, sw, sh, PREVIEW);
  const thumb = shrink(preview, preview.width, preview.height, THUMB);
  const save = (c) => (transparent ? toBlob(c, 'image/png') : toBlob(c, 'image/jpeg', 0.88));
  return { preview: await save(preview), thumb: await save(thumb), canvas: preview };
}

export async function readPhoto(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(/\.hei[cf]$/i.test(file.name)
      ? `This browser can’t open HEIC photos like ${file.name}. Safari can, or convert it to JPEG first.`
      : `${file.name} can’t be read as a picture.`);
  }
  try {
    const { width, height } = bitmap;
    const preview = shrink(bitmap, width, height, PREVIEW);
    const mayBeSeeThrough = /\.(png|webp)$/i.test(file.name);
    const { alpha, trim } = mayBeSeeThrough ? measure(preview) : { alpha: false, trim: null };
    const made = await copies(preview, preview.width, preview.height, alpha);
    return { meta: { width, height, alpha, trim }, thumb: made.thumb, preview: made.preview };
  } finally {
    bitmap.close();
  }
}

const waitFor = (target, event, ms, what) => new Promise((resolve, reject) => {
  const done = (f, value) => {
    clearTimeout(timer);
    target.removeEventListener(event, ok);
    target.removeEventListener('error', failed);
    f(value);
  };
  const ok = () => done(resolve);
  const failed = () => done(reject, new Error(what));
  const timer = setTimeout(failed, ms);
  target.addEventListener(event, ok);
  target.addEventListener('error', failed);
});

export async function readVideo(file) {
  const cant = `This browser can’t play ${file.name}. Chrome and Edge read most clips, or convert it to H.264 first.`;
  const url = URL.createObjectURL(file);
  const video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, preload: 'auto' });
  try {
    video.src = url;
    await waitFor(video, 'loadeddata', 30000, cant);
    const { videoWidth: width, videoHeight: height, duration } = video;
    if (!width || !height || !Number.isFinite(duration) || duration <= 0) throw new Error(cant);
    const seek = async (time) => {
      const to = Math.min(Math.max(0, time), Math.max(0, duration - 0.05));
      if (Math.abs(video.currentTime - to) < 0.001 && video.readyState >= 2) return;
      video.currentTime = to;
      await waitFor(video, 'seeked', 10000, cant);
    };

    // The poster, as ffmpeg's make_poster: a frame from near the start.
    await seek(Math.min(duration * 0.1, 1));
    const made = await copies(video, width, height, false);

    // The filmstrip of the trimmer: twelve frames side by side.
    const tile = Math.max(2, Math.round((STRIP_HEIGHT * width) / height / 2) * 2);
    const strip = makeCanvas(tile * STRIP_FRAMES, STRIP_HEIGHT);
    const ctx = strip.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    for (let i = 0; i < STRIP_FRAMES; i++) {
      await seek((i * duration) / STRIP_FRAMES);
      ctx.drawImage(video, i * tile, 0, tile, STRIP_HEIGHT);
    }

    const meta = { width, height, duration, fps: 30, rotation: 0, audio: false, hdr: false, ...await probe(file) };
    return { meta, thumb: made.thumb, preview: made.preview, strip: await toBlob(strip, 'image/jpeg', 0.8) };
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** What only the container knows, and whether the clip can be exported here. */
async function probe(file) {
  const { ALL_FORMATS, BlobSource, Input } = await import('./vendor/mediabunny.js');
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return {};
    if ('VideoDecoder' in globalThis && !(await track.canDecode())) {
      const codec = (await track.getCodec())?.toUpperCase() ?? 'this kind of';
      throw new Error(`This browser can’t decode ${codec} video, so ${file.name} couldn’t be exported. Chrome and Edge decode more, or convert it to H.264 first.`);
    }
    const sound = await input.getPrimaryAudioTrack();
    const stats = await track.computePacketStats(60).catch(() => null);
    return {
      audio: !!sound,
      hdr: await track.hasHighDynamicRange().catch(() => false),
      fps: stats?.averagePacketRate || 30,
    };
  } finally {
    input.dispose();
  }
}
