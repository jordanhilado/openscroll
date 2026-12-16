// SPDX-License-Identifier: MIT OR Apache-2.0
// A phone-sized, swipeable preview of the finished carousel.

import { icon } from './icons.js';
import { heightOf, W } from './model.js';
import { bounds, overlaps } from './geometry.js';
import { library } from './media.js';
import { liveEnv, play, stop, tick } from './playback.js';
import { drawStrip, isVideo } from './render.js';
import { store } from './store.js';
import { h, iconButton } from './ui.js';

const WIDTH = 390;

export function openPreview(first = 0) {
  const { project } = store;
  const H = heightOf(project);
  const n = project.slides.length;
  const width = Math.min(WIDTH, innerWidth - 40, ((innerHeight - 210) * W) / H);
  const height = (width * H) / W;
  const scale = (width / W) * devicePixelRatio;
  const env = { ...liveEnv, placeholders: false };
  let slide = -1;
  let sound = false;
  let dirty = true;

  const canvases = project.slides.map(() => h('canvas', { style: { width: `${width}px`, height: `${height}px` } }));
  for (const c of canvases) Object.assign(c, { width: Math.round(W * scale), height: Math.round(H * scale) });
  const scroller = h('div.feed-scroller', { tabIndex: 0, 'aria-label': 'Carousel', style: { width: `${width}px`, height: `${height}px` } }, canvases);
  const counter = h('div.feed-counter');
  const dots = h('div.feed-dots', {}, project.slides.map(() => h('i')));
  const soundButton = iconButton('muted', 'Sound on or off', () => {
    sound = !sound;
    soundButton.replaceChildren(icon(sound ? 'volume' : 'muted'));
    play(videosOn(slide), { sound, restart: false });
  });
  const phone = h('div.feed', { style: { width: `${width}px` } },
    h('div.feed-head', {}, h('i'), h('span', {}, store.name)),
    h('div.feed-post', {}, scroller, n > 1 && counter),
    h('div.feed-foot', {}, h('span', {}, '♡'), dots, h('span')));
  const box = h('dialog.preview', { 'aria-label': 'Preview' },
    iconButton('close', 'Close preview', () => box.close()),
    iconButton('chevron', 'Previous slide', () => go(slide - 1), { className: 'icon-button prev' }),
    phone,
    iconButton('chevron', 'Next slide', () => go(slide + 1), { className: 'icon-button next' }),
    project.elements.some((e) => isVideo(e) && !e.hidden) && h('div.preview-sound', {}, soundButton, h('span', {}, 'Sound')));

  const go = (i) => scroller.scrollTo({ left: Math.max(0, Math.min(n - 1, i)) * width, behavior: 'smooth' });
  const videosOn = (i) => project.elements.filter((e) => isVideo(e) && !e.hidden && overlaps(bounds(e), { x: i * W, y: 0, w: W, h: H }));

  function arrive() {
    const at = Math.round(scroller.scrollLeft / width);
    if (at === slide) return;
    const before = slide < 0 ? [] : videosOn(slide);
    slide = at;
    const here = videosOn(slide);
    stop(before.filter((e) => !here.includes(e)));
    // A clip that continues from the last slide keeps running.
    play(here.filter((e) => !before.includes(e)), { sound });
    counter.textContent = `${slide + 1}/${n}`;
    [...dots.children].forEach((d, i) => d.classList.toggle('on', i === slide));
    dirty = true;
  }

  function frame() {
    if (!box.isConnected) return;
    if (tick() || dirty) {
      dirty = false;
      const left = scroller.scrollLeft / width;
      canvases.forEach((c, i) => {
        if (Math.abs(i - left) < 1.6) drawStrip(c.getContext('2d'), project, env, { x: i * W, y: 0, scale });
      });
    }
    requestAnimationFrame(frame);
  }

  const redraw = () => { dirty = true; };
  scroller.addEventListener('scroll', () => {
    redraw();
    arrive();
  });
  // Dragging with a mouse swipes, as a finger would.
  let drag = null;
  scroller.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    drag = { x: e.clientX, left: scroller.scrollLeft, slide };
    scroller.setPointerCapture(e.pointerId);
    scroller.style.scrollSnapType = 'none';
  });
  scroller.addEventListener('pointermove', (e) => {
    if (drag) scroller.scrollLeft = drag.left - (e.clientX - drag.x);
  });
  scroller.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const d = e.clientX - drag.x;
    const to = drag.slide - (Math.abs(d) > width * 0.15 ? Math.sign(d) : 0);
    drag = null;
    go(to);
    setTimeout(() => { scroller.style.scrollSnapType = ''; }, 450);
  });
  box.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'ArrowRight') go(slide + 1);
    else if (e.key === 'ArrowLeft') go(slide - 1);
    else return;
    e.preventDefault();
  });
  // Pictures finish loading while the preview is open.
  library.listeners.add(redraw);
  const refresh = setInterval(redraw, 250);
  box.addEventListener('close', () => {
    clearInterval(refresh);
    library.listeners.delete(redraw);
    stop();
    box.remove();
  });
  document.body.append(box);
  box.showModal();
  scroller.scrollLeft = first * width;
  arrive();
  scroller.focus();
  frame();
}
