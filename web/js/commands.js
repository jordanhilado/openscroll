// SPDX-License-Identifier: MIT OR Apache-2.0
// Everything that can be done to the selection, shared by the keyboard, menus
// and panels.

import * as geo from './geometry.js';
import { library } from './media.js';
import * as model from './model.js';
import { currentSlide, slideOfSelection, viewCenter } from './canvas.js';
import { fitTextBox } from './richtext.js';
import { commit, edit, select, selected, store } from './store.js';

const { W } = model;
const CLIP = 'openscroll/elements';
let clipboard = null;

export function addElements(elements, { selectThem = true } = {}) {
  for (const el of elements) if (el.type === 'text') fitTextBox(el);
  store.project.elements.push(...elements);
  if (selectThem) select(elements.map((e) => e.id), { single: true });
  commit();
}

export function removeSelected() {
  const gone = new Set(selected().filter((e) => !e.lock).map((e) => e.id));
  if (!gone.size) return;
  store.project.elements = store.project.elements.filter((e) => !gone.has(e.id));
  select([]);
  commit();
}

export function duplicate() {
  const els = selected();
  if (els.length) addElements(model.cloneElements(els, 40, 40));
}

// ---------------------------------------------------------------- clipboard

export function copySelected(e) {
  const els = selected();
  if (!els.length) return false;
  const text = els.map((el) => (el.type === 'text' ? model.plainText(el) : '')).filter(Boolean).join('\n');
  clipboard = { els: model.clone(els), slide: Math.floor(geo.center(geo.union(els.map(geo.bounds))).x / W), pastes: 0 };
  e?.clipboardData.setData(CLIP, JSON.stringify(clipboard));
  e?.clipboardData.setData('text/plain', text);
  e?.preventDefault();
  return true;
}

export function paste(e) {
  let clip = clipboard;
  if (e) {
    const data = e.clipboardData.getData(CLIP);
    const text = e.clipboardData.getData('text/plain');
    // Another window may have copied something newer.
    if (data) {
      const other = JSON.parse(data);
      if (JSON.stringify(other.els) !== JSON.stringify(clip?.els)) clip = other;
    } else if (text.trim()) {
      const at = viewCenter();
      const el = model.text({}, text.trim().slice(0, 2000), { size: 56 });
      fitTextBox(el);
      addElements([{ ...el, x: at.x - el.w / 2, y: at.y - el.h / 2 }]);
      return;
    }
  }
  if (!clip) return;
  clip.pastes = (clip.pastes ?? 0) + 1;
  clipboard = clip;
  // Same spot on the slide in view; a little aside if that's where it came from.
  const slides = currentSlide() - clip.slide;
  const nudge = slides === 0 ? 40 * clip.pastes : 0;
  addElements(model.cloneElements(clip.els.flatMap(model.normalizeElement), slides * W + nudge, nudge));
}

// -------------------------------------------------------------- arrangement

export function nudge(dx, dy) {
  for (const el of selected()) {
    if (el.lock) continue;
    el.x += dx;
    el.y += dy;
  }
  commit();
}

export function arrange(step) {
  edit((p) => { p.elements = model.reorder(p.elements, store.selection, step); });
}

export function group() {
  const els = selected();
  if (els.length < 2) return;
  const id = model.uid();
  edit((p) => {
    for (const el of els) el.group = id;
    // A group is one unit in z-order, at the height of its topmost member.
    const top = p.elements.indexOf(els.at(-1));
    const rest = p.elements.filter((el) => !els.includes(el));
    rest.splice(top - els.length + 1, 0, ...els);
    p.elements = rest;
  });
}

export function ungroup() {
  edit(() => { for (const el of selected()) el.group = null; });
}

export const isGrouped = () => selected().some((e) => e.group);

export function toggleFlag(flag) {
  const els = selected();
  const on = !els.every((e) => e[flag]);
  edit(() => { for (const el of els) el[flag] = on; });
}

/** Groups move as one, so align and distribute treat each as a single box. */
function units() {
  const map = new Map();
  for (const el of selected()) {
    if (el.lock) continue;
    const key = el.group ?? el.id;
    map.set(key, [...(map.get(key) ?? []), el]);
  }
  return [...map.values()].map((els) => ({ els, box: geo.union(els.map(geo.bounds)) }));
}

const move = (unit, to) => {
  const [dx, dy] = [(to.x ?? unit.box.x) - unit.box.x, (to.y ?? unit.box.y) - unit.box.y];
  for (const el of unit.els) {
    el.x += dx;
    el.y += dy;
  }
};

/** One thing aligns to its slide, several align to each other. */
export function align(how) {
  const list = units();
  if (!list.length) return;
  const target = list.length > 1
    ? geo.union(list.map((u) => u.box))
    : { x: model.slideOf(store.project, { ...list[0].box }) * W, y: 0, w: W, h: model.heightOf(store.project) };
  geo.align(list.map((u) => u.box), target, how).forEach((to, i) => move(list[i], to));
  commit();
}

export function distribute(axis) {
  const list = units();
  if (list.length < 3) return;
  geo.distribute(list.map((u) => u.box), axis).forEach((at, i) => move(list[i], { [axis]: at }));
  commit();
}

/** Makes frames cover whole slides: 1, 1.5, 2 or 3 of them. */
export function spanSlides(count) {
  const H = model.heightOf(store.project);
  edit((p) => {
    for (const el of selected()) {
      if (el.lock || (el.type !== 'media' && el.type !== 'shape')) continue;
      const slide = Math.max(0, Math.floor((el.x + 1) / W));
      ensureSlides(p, slide + Math.ceil(count));
      Object.assign(el, { x: slide * W, y: 0, w: count * W, h: H, rot: 0 });
    }
  });
}

export const MAX_SLIDES = { value: 20 };

export function ensureSlides(project, n) {
  while (project.slides.length < Math.min(n, MAX_SLIDES.value)) project.slides.push(model.newSlide());
}

// -------------------------------------------------------------------- media

/** A frame or sticker for a library item, centred on a point. */
export function elementFor(item, at) {
  const H = model.heightOf(store.project);
  const [tw, th] = item.trim ? [item.trim[2], item.trim[3]] : [1, 1];
  const [iw, ih] = [(item.width || 1) * tw, (item.height || 1) * th];
  const k = Math.min((W * 0.6) / iw, (H * 0.6) / ih);
  const box = { w: iw * k, h: ih * k };
  Object.assign(box, { x: at.x - box.w / 2, y: at.y - box.h / 2 });
  if (item.alpha) return model.sticker(box, item.path);
  const el = model.media(box, item.path, item.kind);
  if (item.kind === 'video') el.video = model.newVideo(item.duration);
  return el;
}

export function setMedia(el, item) {
  Object.assign(el, { src: item.path, kind: item.kind, crop: model.newCrop() });
  el.video = item.kind === 'video' ? model.newVideo(item.duration) : null;
}

/** Puts library items on the canvas, or the first one into `frame`. */
export function placeMedia(paths, point, frame) {
  const items = paths.map((p) => library.byPath.get(p)).filter((i) => i && !i.error);
  if (!items.length) return;
  if (frame) {
    setMedia(frame, items.shift());
    select([frame.id], { single: true });
  }
  const added = items.map((item, i) => elementFor(item, { x: point.x + i * 60, y: point.y + i * 60 }));
  if (added.length) addElements(added);
  else commit();
}

/** Click in the library: fill the selected empty frame, else add at the centre. */
export function useMedia(path) {
  const empty = selected().find((e) => e.type === 'media' && !e.src && !e.lock);
  placeMedia([path], viewCenter(), empty);
}

// ------------------------------------------------------------------- slides

export function addSlide(index = store.project.slides.length) {
  if (store.project.slides.length >= MAX_SLIDES.value) return false;
  edit((p) => model.insertSlide(p, index));
  return true;
}

export function insertLayout(build) {
  const slide = slideOfSelection();
  const elements = build(model.heightOf(store.project));
  for (const el of elements) el.x += slide * W;
  edit((p) => ensureSlides(p, slide + Math.ceil(Math.max(...elements.map((e) => e.x + e.w)) / W - slide - 0.01)));
  addElements(elements);
}
