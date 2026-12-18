// SPDX-License-Identifier: MIT OR Apache-2.0
// Built-in layouts and text presets, and reusable templates.

import { media, shape, text, cloneElements, clone, heightOf, newSlide, normalizeElement, slideOf, softShadow, W } from './model.js';
import { bounds, union } from './geometry.js';

// Frames as [x, y, w, h, options], in slides across and fractions of the height.
const THIRD = 1 / 3;
export const LAYOUTS = [
  ['Full bleed', 1, [[0, 0, 1, 1]]],
  ['Split top and bottom', 1, [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]]],
  ['Split left and right', 1, [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]]],
  ['2 × 2 grid', 1, [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]]],
  ['Three columns', 1, [[0, 0, THIRD, 1], [THIRD, 0, THIRD, 1], [2 * THIRD, 0, THIRD, 1]]],
  ['One over two', 1, [[0, 0, 1, 0.6], [0, 0.6, 0.5, 0.4], [0.5, 0.6, 0.5, 0.4]]],
  ['Inset on full bleed', 1, [[0, 0, 1, 1], [0.5, 0.54, 0.42, 0.38, { shadow: true }]]],
  ['Arch on full bleed', 1, [[0, 0, 1, 1], [0.2, 0.16, 0.6, 0.68, { mask: 'arch', shadow: true }]]],
  ['Scattered prints', 1, [
    [0.06, 0.06, 0.52, 0.44, { mask: 'polaroid', rot: -6, shadow: true }],
    [0.44, 0.28, 0.5, 0.42, { mask: 'polaroid', rot: 5, shadow: true }],
    [0.12, 0.54, 0.5, 0.42, { mask: 'polaroid', rot: 3, shadow: true }],
  ]],
  ['Panorama, 1½ slides', 2, [[0, 0, 1.5, 1], [1.5, 0, 0.5, 0.5], [1.5, 0.5, 0.5, 0.5]]],
  ['Panorama, 2 slides', 2, [[0, 0, 2, 1]]],
  ['Panorama, 3 slides', 3, [[0, 0, 3, 1]]],
  ['Bridge across two', 2, [[0, 0, 1, 1], [1, 0, 1, 1], [0.66, 0.28, 0.68, 0.44, { shadow: true }]]],
  ['Collage across two', 2, [
    [0, 0, 0.75, 0.62], [0.75, 0, 0.6, 0.45], [1.35, 0, 0.65, 0.62],
    [0, 0.62, 0.45, 0.38], [0.45, 0.62, 0.3, 0.38], [0.75, 0.45, 0.6, 0.55], [1.35, 0.62, 0.65, 0.38],
  ]],
].map(([label, slides, frames]) => ({ label, slides, frames }));

export const buildLayout = (layout) => (H) => layout.frames.map(([x, y, w, h, o = {}]) => ({
  ...media({ x: x * W, y: y * H, w: w * W, h: h * H, rot: o.rot ?? 0 }),
  mask: o.mask ?? 'rect',
  shadow: o.shadow ? softShadow() : null,
}));

export const TEXT_PRESETS = [
  ['Big title', (H) => [text({ x: 60, y: H - 360 }, 'Big title', { font: 'Anton', size: 220, weight: 400, color: '#ffffff' }, { leading: 1.05 })]],
  ['Label', () => [text({ x: 60, y: 80 }, 'Small label', { size: 34, weight: 650, color: '#ffffff', upper: true, spacing: 3 })]],
  ['Caption', (H) => [text({ x: 60, y: H - 220, w: 720 }, 'A sentence or two that says what happened here.', { font: 'Instrument Serif', size: 60, weight: 400, color: '#ffffff' }, { auto: false, leading: 1.1 })]],
  ['Stat block', (H) => {
    const group = crypto.randomUUID();
    return [
      { ...text({ x: 60, y: H - 320 }, '42.2', { font: 'Anton', size: 170, weight: 400, color: '#ffffff' }, { leading: 1.05 }), group },
      { ...text({ x: 64, y: H - 136 }, 'Kilometres', { size: 36, weight: 600, color: '#ffffff', upper: true, spacing: 2 }), group },
    ];
  }],
  ['Pill', () => [text({ x: 90, y: 120 }, 'Highlighted', { size: 44, weight: 650, color: '#111111' }, { bg: { mode: 'lines', color: '#ffffff', padX: 30, padY: 14, radius: 60 } })]],
  ['Race clock', (H) => [text({ x: 60, y: H - 270 }, '3:29:45', { font: 'DSEG7 Modern', size: 200, weight: 700, italic: true, color: '#ff7429' }, { leading: 1 })]],
].map(([label, build]) => ({ label, build }));

export const SHAPES = [
  ['Rectangle', (H) => shape({ x: 340, y: H / 2 - 200, w: 400, h: 400 }, 'rect')],
  ['Circle', (H) => shape({ x: 340, y: H / 2 - 200, w: 400, h: 400 }, 'ellipse')],
  ['Line', (H) => shape({ x: 240, y: H / 2 - 3, w: 600, h: 6 }, 'line')],
  ['Fade from bottom', (H) => shape({ x: 0, y: H * 0.55, w: W, h: H * 0.45 }, 'gradient', darkFade(0))],
  ['Fade from top', (H) => shape({ x: 0, y: 0, w: W, h: H * 0.35 }, 'gradient', darkFade(180))],
].map(([label, build]) => ({ label, build: (H) => [build(H)] }));

/** Black that fades out; angle 0 is darkest at the bottom. */
export const darkFade = (angle, alpha = 0.7) => ({ type: 'gradient', from: '#000000', fromAlpha: 0, to: '#000000', toAlpha: alpha, angle });

// --------------------------------------------------------------- templates

const emptied = (el) => (el.type === 'media' ? { ...el, src: null, kind: 'photo', video: null, name: '' } : el);

/** Photos and videos become empty frames; text, shapes and stickers stay. */
export function templateFrom(project, elements, whole) {
  const first = whole ? 0 : slideOf(project, union(elements.map(bounds)));
  const last = Math.max(...elements.map((e) => slideOf(project, e)), first);
  const slides = whole ? project.slides : project.slides.slice(first, last + 1);
  return {
    version: 1,
    kind: 'layout',
    format: project.format,
    height: heightOf(project),
    slides: clone(slides.map((s) => ({ bg: whole ? s.bg ?? project.background : null }))),
    elements: cloneElements(elements.map(emptied), -first * W),
  };
}

/** Elements of a template, stretched to the current canvas height. */
export function elementsOfTemplate(template, H) {
  const k = H / (template.height || H);
  return cloneElements(template.elements.flatMap(normalizeElement)).map((el) => {
    el.y *= k;
    if (el.type === 'media' || el.type === 'shape') el.h *= k;
    return el;
  });
}

export const slidesOfTemplate = (template) => template.slides.map((s) => ({ ...newSlide(), bg: s.bg ?? null }));

/** Saved text styles keep the look of an element, without its words. */
export const textStyleFrom = (el) => ({
  version: 1, kind: 'text', style: clone(el.style), align: el.align, leading: el.leading, bg: clone(el.bg), shadow: clone(el.shadow),
});

export function applySavedStyle(el, saved) {
  el.style = { ...el.style, ...clone(saved.style) };
  el.runs = [{ t: el.runs.map((r) => r.t).join('') }];
  Object.assign(el, { align: saved.align, leading: saved.leading, bg: clone(saved.bg), shadow: clone(saved.shadow) });
}

