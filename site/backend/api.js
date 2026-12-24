// SPDX-License-Identifier: MIT OR Apache-2.0
// Hosted build: takes the place of web/js/api.js. The desktop app asks its
// local server; here the same questions are answered inside the browser, from
// IndexedDB. Nothing is sent anywhere.

import { db } from './db.js';

const PHOTO = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'];
const VIDEO = ['mov', 'mp4', 'm4v'];
const FOLDER = 'Imported';

const extension = (name) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();
const kindOf = (name) => (PHOTO.includes(extension(name)) ? 'photo' : VIDEO.includes(extension(name)) ? 'video' : null);
const safeName = (name) => name.replace(/[\u0000-\u001f/\\:]/g, ' ').trim() || 'file';

// ----------------------------------------------------------------- library

const items = new Map();
const originals = new Map();
const urls = new Map();
let revision = 0;
let pending = 0;
let loading;

function register({ file, thumb, preview, strip, ...item }) {
  items.set(item.path, item);
  originals.set(item.path, file);
  const set = (variant, blob) => blob && urls.set(`${item.key}/${variant}`, URL.createObjectURL(blob));
  set('original', file);
  set('thumb', thumb);
  set('preview', preview);
  set('strip', strip);
  // Clips play as they are: there is no ffmpeg to make a lighter copy.
  if (item.kind === 'video') urls.set(`${item.key}/proxy`, urls.get(`${item.key}/original`));
  revision++;
}

function forget(path) {
  const item = items.get(path);
  if (!item) return;
  for (const variant of ['original', 'thumb', 'preview', 'strip']) {
    const url = urls.get(`${item.key}/${variant}`);
    if (url) URL.revokeObjectURL(url);
  }
  for (const variant of ['original', 'thumb', 'preview', 'strip', 'proxy']) urls.delete(`${item.key}/${variant}`);
  items.delete(path);
  originals.delete(path);
  revision++;
}

function load() {
  loading ??= db.all('media').then((list) => {
    list.sort((a, b) => a.added - b.added).forEach(register);
    revision++;
  });
  return loading;
}

/** Tells the editor that the library changed, without waiting for its next poll. */
const announce = () => import('./media.js').then((m) => m.pollLibrary()).catch(() => {});

function unused(name) {
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? name : `${stem} ${i}${ext}`;
    if (!items.has(`${FOLDER}/${candidate}`)) return candidate;
  }
}

async function importFile(file) {
  await load();
  const kind = kindOf(file.name);
  if (!kind) throw new Error(`${file.name} is not a supported photo or video`);
  pending++;
  announce();
  try {
    const { readPhoto, readVideo } = await import('./ingest.js');
    const made = await (kind === 'photo' ? readPhoto(file) : readVideo(file));
    const name = unused(safeName(file.name));
    const path = `${FOLDER}/${name}`;
    await db.put('media', path, {
      path, name, folder: FOLDER, kind,
      key: crypto.randomUUID().replaceAll('-', ''),
      size: file.size, modified: file.lastModified, added: Date.now(),
      width: 0, height: 0, alpha: false, trim: null,
      duration: 0, fps: 0, rotation: 0, audio: false, hdr: false,
      ready: true, proxy: kind === 'video', error: null,
      ...made.meta,
      file, thumb: made.thumb, preview: made.preview, strip: made.strip,
    });
    // Read it back: the stored copy stays readable if the file on disk moves.
    register(await db.get('media', path));
    // Ask the browser not to clear this site's storage when space runs low.
    navigator.storage?.persist?.().catch(() => {});
    return { path };
  } finally {
    pending--;
    announce();
  }
}

/** The stored file behind a library path, for the video export. */
export const originalOf = (path) => originals.get(path);

export const mediaUrl = (item, variant) => urls.get(`${item.key}/${variant}`) ?? '';

// --------------------------------------------------------------- documents

const documents = (kind) => {
  const key = (name) => `${kind}/${name}`;
  return {
    async list() {
      const all = await db.all('documents');
      return all.filter((d) => d.kind === kind)
        .map(({ name, modified }) => ({ name, modified }))
        .sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
    },
    async load(name) {
      const found = await db.get('documents', key(name));
      if (!found) throw new Error(`can’t read “${name}”`);
      return found.data;
    },
    async save(name, data) {
      await db.put('documents', key(name), { kind, name, data, modified: Date.now() });
      return null;
    },
    async rename(name, to) {
      if (await db.get('documents', key(to))) throw new Error(`“${to}” already exists`);
      const found = await db.get('documents', key(name));
      if (!found) throw new Error(`can’t read “${name}”`);
      await db.put('documents', key(to), { ...found, name: to, modified: Date.now() });
      await db.remove('documents', key(name));
      return null;
    },
    async remove(name) {
      await db.remove('documents', key(name));
      return null;
    },
  };
};

// ------------------------------------------------------------------- fonts

const fontUrls = new Map();
const describe = ({ family, weight, italic, file }) => ({ family, weight, italic, file });

async function userFonts() {
  const list = await db.all('fonts');
  for (const font of list) if (!fontUrls.has(font.file)) fontUrls.set(font.file, URL.createObjectURL(font.bytes));
  return list.map(describe).sort((a, b) => a.family.localeCompare(b.family) || a.weight - b.weight || a.italic - b.italic);
}

async function addFont(file) {
  const name = safeName(file.name);
  if (!/\.(ttf|otf)$/i.test(name)) throw new Error('only .ttf and .otf fonts are supported');
  const { describeFont } = await import('./fontinfo.js');
  const info = describeFont(await file.arrayBuffer());
  if (!info) throw new Error(`${name} is not a usable font`);
  const font = { ...info, file: name, bytes: file };
  await db.put('fonts', name, font);
  const old = fontUrls.get(name);
  if (old) URL.revokeObjectURL(old);
  fontUrls.set(name, URL.createObjectURL(file));
  return describe(font);
}

/** Installed fonts can only be listed where the browser offers it, and after the visitor agrees. */
async function systemFonts() {
  if (!('queryLocalFonts' in globalThis)) return [];
  try {
    const found = await globalThis.queryLocalFonts();
    return [...new Set(found.map((f) => f.family))].filter((f) => !f.startsWith('.')).sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ status

let limits;
let video;

async function canEncodeVideo() {
  if (!('VideoEncoder' in globalThis && 'VideoDecoder' in globalThis)) return false;
  try {
    const answer = await VideoEncoder.isConfigSupported({ codec: 'avc1.640028', width: 1080, height: 1920, bitrate: 12e6, framerate: 30 });
    return !!answer.supported;
  } catch {
    return false;
  }
}

async function status() {
  limits ??= await fetch('/limits.json').then((r) => r.json());
  video ??= await canEncodeVideo();
  return {
    version: 'web',
    folder: 'browser',
    hosted: true,
    ffmpeg: video ? 'WebCodecs' : null,
    ffmpegHint: '',
    noVideo: video ? undefined
      : 'This browser can’t encode video, so slides with clips can’t be exported here. A current Chrome or Edge on a computer can, and so can the desktop app. Photos work everywhere.',
    limits,
  };
}

// ------------------------------------------------------------------ export

const jobs = new Map();
let nextJob = 0;
let lastDownload;

function jobOf(id) {
  const job = jobs.get(id);
  if (!job) throw new Error('no such export');
  return job;
}

const fileName = (slide, ext) => `${String(slide).padStart(2, '0')}.${ext}`;

const exporter = {
  async start(project, slides) {
    const id = ++nextJob;
    jobs.set(id, { name: safeName(project), progress: new Array(slides).fill(0), files: new Array(slides), notes: new Set() });
    return { id };
  },
  async progress(id) {
    return { slides: [...jobOf(id).progress], error: null, folder: null, files: [] };
  },
  async cancel(id) {
    jobs.delete(id);
    return null;
  },
  async photo(id, slide, blob) {
    const job = jobOf(id);
    job.files[slide - 1] = { name: fileName(slide, 'jpg'), blob };
    job.progress[slide - 1] = 1;
    return null;
  },
  /** Encodes a slide with clips as MP4, in this browser. */
  async film(id, slide, project, index, { limits: l, signal } = {}) {
    const job = jobOf(id);
    const { encodeSlide } = await import('./film.js');
    const { blob, note } = await encodeSlide(project, index, {
      limits: l ?? limits,
      signal,
      onProgress: (done) => { job.progress[slide - 1] = Math.min(0.99, done); },
    });
    if (note) job.notes.add(note);
    job.files[slide - 1] = { name: fileName(slide, 'mp4'), blob };
    job.progress[slide - 1] = 1;
    return null;
  },
  async finish(id) {
    const job = jobOf(id);
    const missing = job.files.findIndex((f) => !f);
    if (missing >= 0 || !job.files.length) throw new Error(`slide ${missing + 1} is missing`);
    const { zip } = await import('./zip.js');
    const archive = await zip(job.files);
    jobs.delete(id);
    if (lastDownload) URL.revokeObjectURL(lastDownload);
    lastDownload = URL.createObjectURL(archive);
    const name = `${job.name}.zip`;
    const link = Object.assign(document.createElement('a'), { href: lastDownload, download: name, hidden: true });
    document.body.append(link);
    link.click();
    link.remove();
    return {
      slides: job.progress, error: null,
      files: job.files.map((f) => f.name),
      folder: `Downloaded as “${name}”. Unzip it to get the files.`,
      download: { url: lastDownload, name },
      notes: [...job.notes],
    };
  },
};

// --------------------------------------------------------------------- api

export const api = {
  hosted: true,
  status,
  async library(since) {
    await load();
    return { revision, busy: pending > 0, pending, items: Number(since) === revision ? undefined : [...items.values()] };
  },
  rescan: async () => null,
  import: importFile,
  media: {
    async remove(path) {
      await db.remove('media', path);
      forget(path);
      return null;
    },
  },
  async samples() {
    const { makeSamples } = await import('./samples.js');
    for (const file of await makeSamples()) await importFile(file);
  },
  projects: documents('projects'),
  templates: documents('templates'),
  fonts: {
    user: userFonts,
    system: systemFonts,
    add: addFont,
    url: (font) => fontUrls.get(font.file) ?? '',
  },
  export: exporter,
};
