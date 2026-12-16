// SPDX-License-Identifier: MIT OR Apache-2.0
// Bottom bar: slide thumbnails with add, duplicate, delete and reorder.

import { currentSlide, invalidate, showSlide } from './canvas.js';
import { addSlide, MAX_SLIDES } from './commands.js';
import { icon } from './icons.js';
import { library, makeCanvas } from './media.js';
import { deleteSlide, duplicateSlide, heightOf, moveSlide, W } from './model.js';
import { liveEnv } from './playback.js';
import { drawStrip } from './render.js';
import { edit, on, store } from './store.js';
import { h, iconButton, menu, toast } from './ui.js';

const root = document.getElementById('slidebar');
const HEIGHT = 58;
const DRAG = 'application/x-openscroll-slide';
const list = h('div.slides', { role: 'list' });
let timer;

export function initSlidebar(...extra) {
  root.append(list, ...extra);
  on('change', drawThumbnails);
  library.listeners.add(drawThumbnails);
}

/** Redraws the thumbnails soon; calls in quick succession are combined. */
export function drawThumbnails() {
  clearTimeout(timer);
  timer = setTimeout(render, 120);
}

const full = () => toast(`Instagram carousels have at most ${MAX_SLIDES.value} slides.`);
const add = (index) => {
  if (!addSlide(index)) return full();
  render();
  return showSlide(index);
};

const env = { ...liveEnv, placeholders: true };
// Thumbnails never start a video; they show its poster.
env.picture = (el, width) => liveEnv.picture(el.kind === 'video' ? { ...el, kind: 'photo' } : el, width);

function render() {
  if (!store.project) return;
  const { project } = store;
  const H = heightOf(project);
  const scale = (HEIGHT * devicePixelRatio) / H;
  const n = project.slides.length;
  while (list.children.length > n + 1) list.lastChild.previousSibling.remove();
  if (!list.lastChild?.classList.contains('add')) {
    list.append(h('button.add', { type: 'button', title: 'Add slide', 'aria-label': 'Add slide', onclick: () => add(store.project.slides.length) }, icon('plus')));
  }
  while (list.children.length < n + 1) list.lastChild.before(cell(list.children.length - 1));
  for (let i = 0; i < n; i++) {
    const c = list.children[i].querySelector('canvas');
    const [w, ht] = [Math.round(W * scale), Math.round(H * scale)];
    if (c.width !== w || c.height !== ht) Object.assign(c, { width: w, height: ht });
    c.style.width = `${(HEIGHT * W) / H}px`;
    drawStrip(c.getContext('2d'), project, env, { x: i * W, y: 0, scale });
  }
  markCurrent();
}

export function markCurrent() {
  if (!store.project) return;
  const at = currentSlide();
  [...list.children].forEach((c, i) => c.setAttribute('aria-current', i === at));
}

function cell(i) {
  const c = makeCanvas(1, 1);
  c.style.height = `${HEIGHT}px`;
  const el = h('button.slide', {
    type: 'button', draggable: true, title: `Slide ${i + 1}`, 'aria-label': `Slide ${i + 1}`,
    onclick: () => showSlide(i),
    oncontextmenu: (e) => {
      e.preventDefault();
      slideMenu({ x: e.clientX, y: e.clientY }, i);
    },
    onkeydown: (e) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return;
      e.stopPropagation();
      remove(i);
    },
    ondragstart: (e) => {
      e.dataTransfer.setData(DRAG, String(i));
      e.dataTransfer.effectAllowed = 'move';
    },
    ondragover: (e) => {
      if (!e.dataTransfer.types.includes(DRAG)) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      el.dataset.drop = e.clientX < r.left + r.width / 2 ? 'before' : 'after';
    },
    ondragleave: () => delete el.dataset.drop,
    ondrop: (e) => {
      const from = Number(e.dataTransfer.getData(DRAG));
      let to = i + (el.dataset.drop === 'after' ? 1 : 0);
      delete el.dataset.drop;
      if (to > from) to -= 1;
      edit((p) => moveSlide(p, from, to));
      showSlide(to);
    },
  }, c, h('span', {}, i + 1));
  return el;
}

function remove(i) {
  if (store.project.slides.length < 2) {
    toast('A carousel needs at least one slide.');
    return;
  }
  edit((p) => deleteSlide(p, i));
  invalidate();
}

export function slideMenu(anchor, i = currentSlide()) {
  const n = store.project.slides.length;
  const move = (to) => {
    edit((p) => moveSlide(p, i, to));
    showSlide(to);
  };
  menu(anchor, [
    ['Insert slide before', () => add(i)],
    ['Insert slide after', () => add(i + 1)],
    ['Duplicate slide', () => {
      if (n >= MAX_SLIDES.value) return full();
      edit((p) => duplicateSlide(p, i));
      return showSlide(i + 1);
    }],
    null,
    ['Move left', () => move(i - 1), { disabled: i === 0 }],
    ['Move right', () => move(i + 1), { disabled: i === n - 1 }],
    null,
    ['Delete slide', () => remove(i), { danger: true, disabled: n < 2 }],
  ]);
}

export const slideMenuButton = () => iconButton('more', 'Slide actions', (e) => slideMenu(e.currentTarget));
