// SPDX-License-Identifier: MIT OR Apache-2.0
// The project document: element factories and pure operations on slides.
//
// Units are output pixels. Slides sit side by side on one strip, so slide n
// starts at x = n * W. An element belongs to the slide under its centre.

export const VERSION = 1;
export const W = 1080;
export const FORMATS = {
  '4:5': { h: 1350, label: 'Portrait 4:5' },
  '1:1': { h: 1080, label: 'Square 1:1' },
  '3:4': { h: 1440, label: 'Tall 3:4' },
  '9:16': { h: 1920, label: 'Full 9:16' },
};

export const uid = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 12);
export const clone = (value) => JSON.parse(JSON.stringify(value));
export const heightOf = (project) => FORMATS[project.format].h;
export const stripWidth = (project) => project.slides.length * W;
export const newSlide = () => ({ id: uid(), bg: null });

export function newProject(slides = 3) {
  return {
    version: VERSION,
    format: '4:5',
    background: { type: 'solid', color: '#ffffff' },
    slides: Array.from({ length: slides }, newSlide),
    elements: [],
  };
}

const base = (type, box) => ({
  id: uid(),
  type,
  name: '',
  x: 0,
  y: 0,
  w: 400,
  h: 400,
  rot: 0,
  opacity: 1,
  radius: 0,
  shadow: null,
  border: null,
  lock: false,
  hidden: false,
  group: null,
  ...box,
});

export const softShadow = () => ({ color: '#000000', opacity: 0.35, blur: 40, x: 0, y: 14 });
export const newCrop = () => ({ zoom: 1, x: 0.5, y: 0.5, rot: 0, flipX: false, flipY: false });

export const media = (box, src = null, kind = 'photo') => ({
  ...base('media', box),
  src,
  kind,
  fit: 'cover',
  mask: 'rect',
  crop: newCrop(),
  adjust: {},
  video: null,
});

export const newVideo = (duration) => ({
  start: 0, end: duration, speed: 1, loop: true, muted: true, volume: 1, poster: 0,
});

export const sticker = (box, src) => ({ ...base('sticker', box), src, emoji: null });
export const emoji = (box, char) => ({ ...base('sticker', box), src: null, emoji: char });

export const shape = (box, kind, fill) => ({
  ...base('shape', box),
  shape: kind, // rect, ellipse, line or gradient
  fill: fill ?? { type: 'solid', color: '#111111' },
});

export const TEXT_STYLE = {
  font: 'Inter', size: 64, weight: 600, italic: false, color: '#111111',
  spacing: 0, upper: false, thickness: 0, strokeWidth: 0, strokeColor: '#000000',
};

export const text = (box, string, style = {}, extra = {}) => ({
  ...base('text', box),
  runs: [{ t: string }],
  style: { ...TEXT_STYLE, ...style },
  align: 'left',
  leading: 1.15,
  auto: true,
  bg: null,
  ...extra,
});

export const newTextBackground = () => ({ mode: 'lines', color: '#111111', padX: 24, padY: 10, radius: 14 });

export const plainText = (el) => el.runs.map((r) => r.t).join('');

export function nameOf(el) {
  if (el.name) return el.name;
  if (el.type === 'text') return plainText(el).replace(/\s+/g, ' ').trim().slice(0, 40) || 'Empty text';
  if (el.type === 'sticker') return el.emoji ?? el.src.split('/').pop();
  if (el.type === 'shape') return { rect: 'Rectangle', ellipse: 'Circle', line: 'Line', gradient: 'Gradient' }[el.shape];
  return el.src ? el.src.split('/').pop() : 'Empty frame';
}

// ------------------------------------------------------------------ slides

export const slideOf = (project, el) =>
  Math.min(project.slides.length - 1, Math.max(0, Math.floor((el.x + el.w / 2) / W)));

/** Opens up room at `index` and returns the new slide. */
export function insertSlide(project, index, slide = newSlide()) {
  for (const el of project.elements) if (el.x + el.w / 2 >= index * W) el.x += W;
  project.slides.splice(index, 0, slide);
  return slide;
}

export function deleteSlide(project, index) {
  if (project.slides.length < 2) return;
  project.elements = project.elements.filter((el) => slideOf(project, el) !== index);
  for (const el of project.elements) if (el.x + el.w / 2 >= (index + 1) * W) el.x -= W;
  project.slides.splice(index, 1);
}

export function duplicateSlide(project, index) {
  const copies = cloneElements(project.elements.filter((el) => slideOf(project, el) === index), W);
  insertSlide(project, index + 1, { ...clone(project.slides[index]), id: uid() });
  project.elements.push(...copies);
}

export function moveSlide(project, from, to) {
  if (from === to || to < 0 || to >= project.slides.length) return;
  const order = project.slides.map((_, i) => i);
  order.splice(to, 0, order.splice(from, 1)[0]);
  const owners = project.elements.map((el) => slideOf(project, el));
  project.elements.forEach((el, i) => { el.x += (order.indexOf(owners[i]) - owners[i]) * W; });
  project.slides = order.map((i) => project.slides[i]);
}

/** Changes the height. Frames stretch with the canvas; text and stickers keep their size. */
export function setFormat(project, format) {
  const k = FORMATS[format].h / heightOf(project);
  project.format = format;
  for (const el of project.elements) {
    const stretches = (el.type === 'media' || (el.type === 'shape' && el.shape !== 'line')) && el.rot % 180 === 0
      && !(el.type === 'media' && ['circle', 'polaroid'].includes(el.mask));
    if (stretches) {
      el.y *= k;
      el.h *= k;
    } else {
      el.y = (el.y + el.h / 2) * k - el.h / 2;
    }
  }
}

// ---------------------------------------------------------------- elements

/** Deep copies with fresh ids; groups stay grouped among themselves. */
export function cloneElements(elements, dx = 0, dy = 0) {
  const groups = new Map();
  return elements.map((el) => {
    const copy = clone(el);
    copy.id = uid();
    copy.x += dx;
    copy.y += dy;
    if (copy.group) {
      if (!groups.has(copy.group)) groups.set(copy.group, uid());
      copy.group = groups.get(copy.group);
    }
    return copy;
  });
}

/** Moves the selected elements in z-order: -1 and 1 step, -Infinity and Infinity go all the way. */
export function reorder(elements, ids, step) {
  if (!Number.isFinite(step)) {
    const on = elements.filter((e) => ids.has(e.id));
    const off = elements.filter((e) => !ids.has(e.id));
    return step > 0 ? [...off, ...on] : [...on, ...off];
  }
  const list = [...elements];
  const order = [...list.keys()];
  if (step > 0) order.reverse();
  for (const i of order) {
    const j = i + step;
    if (ids.has(list[i].id) && list[j] && !ids.has(list[j].id)) [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/** Brings documents from disk into shape, so the rest of the app can trust them. */
export function normalize(data) {
  if (!data || !Array.isArray(data.slides) || !Array.isArray(data.elements)) throw new Error('This is not an OpenScroll project.');
  if (data.version > VERSION) throw new Error('This project was made with a newer version of OpenScroll.');
  const project = { ...newProject(1), ...data, version: VERSION };
  if (!FORMATS[project.format]) project.format = '4:5';
  project.slides = data.slides.length ? data.slides.map((s) => ({ ...newSlide(), ...s })) : [newSlide()];
  project.elements = data.elements.flatMap(normalizeElement);
  return project;
}

export function normalizeElement(el) {
  const defaults = {
    media: () => media({}), sticker: () => sticker({}, null), shape: () => shape({}, 'rect'), text: () => text({}, ''),
  }[el?.type];
  if (!defaults) return [];
  const full = { ...defaults(), ...el, id: el.id || uid() };
  for (const k of ['x', 'y', 'w', 'h', 'rot']) if (!Number.isFinite(full[k])) return [];
  if (full.type === 'media') {
    full.crop = { ...newCrop(), ...el.crop };
    if (full.kind === 'video') full.video = { ...newVideo(1), ...el.video };
  }
  if (full.type === 'text') full.style = { ...TEXT_STYLE, ...el.style };
  return [full];
}
