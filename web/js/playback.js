// SPDX-License-Identifier: MIT OR Apache-2.0
// Video playback in the editor and the preview.
//
// Every video element gets one <video> playing its proxy, however many slides
// it touches, so a clip that runs across an edge is always in sync with itself.

import { mediaUrl } from './api.js';
import { lutKey } from './color.js';
import { adjustedSurface, applyLut, library, previewSurface } from './media.js';

const players = new Map();
let onFrame = () => {};
export const setOnFrame = (f) => { onFrame = f; };

const MAX_PLAYERS = 12;

function playerFor(el) {
  const item = library.byPath.get(el.src);
  if (!item?.proxy) return null;
  let p = players.get(el.id);
  if (p && p.key !== item.key) {
    release(el.id);
    p = null;
  }
  if (!p) {
    const video = document.createElement('video');
    Object.assign(video, { muted: true, playsInline: true, preload: 'auto', src: mediaUrl(item, 'proxy') });
    p = { key: item.key, video, playing: false, ended: false, el, target: null, used: 0 };
    video.addEventListener('seeked', () => {
      if (p.target !== null && Math.abs(p.target - video.currentTime) > 0.02) video.currentTime = p.target;
      p.target = null;
      onFrame();
    });
    video.addEventListener('loadeddata', () => onFrame());
    video.currentTime = restTime(el);
    players.set(el.id, p);
    evict();
  }
  p.el = el;
  p.used = performance.now();
  return p;
}

function release(id) {
  const p = players.get(id);
  if (!p) return;
  p.video.pause();
  p.video.removeAttribute('src');
  p.video.load();
  players.delete(id);
}

function evict() {
  const idle = [...players].filter(([, p]) => !p.playing).sort((a, b) => a[1].used - b[1].used);
  while (players.size > MAX_PLAYERS && idle.length) release(idle.shift()[0]);
}

const restTime = (el) => Math.min(Math.max(el.video.poster || el.video.start, 0), Math.max(0, el.video.end - 0.03));

function seek(p, time) {
  // One seek at a time: scrubbing faster than the decoder just skips ahead.
  if (p.target !== null) {
    p.target = time;
    return;
  }
  if (Math.abs(p.video.currentTime - time) < 0.005) return;
  p.target = time;
  p.video.currentTime = time;
}

function applySound(p, sound) {
  const v = p.el.video;
  p.video.muted = !sound || v.muted;
  p.video.volume = Math.min(1, v.volume);
  p.video.playbackRate = Math.min(16, Math.max(0.0625, v.speed));
}

export function play(elements, { sound = true, restart = true } = {}) {
  for (const el of elements) {
    const p = playerFor(el);
    if (!p) continue;
    applySound(p, sound);
    const t = p.video.currentTime;
    if (restart || t < el.video.start || t >= el.video.end - 0.05) {
      p.target = null;
      p.video.currentTime = el.video.start;
    }
    Object.assign(p, { playing: true, ended: false, sound });
    p.video.play().catch(() => {
      // Browsers may refuse sound before the first click.
      p.video.muted = true;
      p.video.play().catch(() => { p.playing = false; });
    });
  }
  onFrame();
}

/** Stops the given elements, or all of them, and shows their poster frame. */
export function stop(elements, { rest = true } = {}) {
  const ids = elements?.map((e) => e.id) ?? [...players.keys()];
  for (const id of ids) {
    const p = players.get(id);
    if (!p) continue;
    p.playing = false;
    p.video.pause();
    if (rest) seek(p, restTime(p.el));
  }
  onFrame();
}

export const isPlaying = (el) => !!players.get(el.id)?.playing;
export const anyPlaying = () => [...players.values()].some((p) => p.playing);

/** Shows one frame, for scrubbing and trimming. */
export function scrub(el, time) {
  const p = playerFor(el);
  if (!p) return;
  if (p.playing) {
    p.playing = false;
    p.video.pause();
  }
  seek(p, time);
}

export const currentTime = (el) => players.get(el.id)?.video.currentTime ?? el.video.start;

/** Picks up changed settings, and shows the poster frame of resting videos. */
export function refresh(el) {
  const p = players.get(el.id);
  if (!p) return;
  p.el = el;
  applySound(p, p.sound);
  if (!p.playing) seek(p, restTime(el));
}

/** Keeps playing clips inside their trim. Call once per animation frame. */
export function tick() {
  let active = false;
  for (const p of players.values()) {
    if (!p.playing) continue;
    active = true;
    const { start, end, loop } = p.el.video;
    const t = p.video.currentTime;
    if (t < end - 0.02 && !p.video.ended) continue;
    if (loop) {
      p.video.currentTime = start;
      if (p.video.paused) p.video.play().catch(() => {});
    } else if (!p.video.paused) {
      p.video.pause();
      p.ended = true;
    }
  }
  return active;
}

export function forgetExcept(ids) {
  for (const id of [...players.keys()]) if (!ids.has(id)) release(id);
}

/** The `env` for drawStrip() used by the editor and the preview. */
export const liveEnv = {
  placeholders: true,
  get ready() {
    return !library.busy;
  },
  item: (path) => library.byPath.get(path),
  image: (path, width) => previewSurface(library.byPath.get(path), width)?.pick(width),
  picture(el, width) {
    const item = library.byPath.get(el.src);
    if (el.kind === 'video') {
      const video = playerFor(el)?.video;
      if (video?.readyState >= 2) {
        return lutKey(el.adjust) ? applyLut(video, video.videoWidth, video.videoHeight, el.adjust) : video;
      }
    }
    const surface = previewSurface(item, width);
    return surface && adjustedSurface(item.key, surface, el.adjust).pick(width);
  },
};
