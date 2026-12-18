// SPDX-License-Identifier: MIT OR Apache-2.0
// Right side: properties of the selection, or of the slide when nothing is
// selected. The panel is rebuilt when its structure changes and otherwise only
// synced, so that sliders survive being dragged.

import { mediaUrl } from './api.js';
import { cropping, currentSlide, endCrop, startCrop } from './canvas.js';
import { PRESETS, SLIDERS } from './color.js';
import { align, distribute, group, isGrouped, spanSlides, toggleFlag, ungroup } from './commands.js';
import { addFont, BUNDLED, fonts, systemFonts } from './fonts.js';
import { clamp } from './geometry.js';
import { icon } from './icons.js';
import { textStyleFrom } from './layouts.js';
import { adjustedSurface, library, makeCanvas, previewSurface } from './media.js';
import { newGlass } from './glass.js';
import { heightOf, nameOf, newCrop, newTextBackground, softShadow } from './model.js';
import { currentTime, isPlaying, play, refresh, scrub, stop } from './playback.js';
import { fitTextBox } from './richtext.js';
import { saveNamed } from './sidebar.js';
import { commit, on, selected, store, touch } from './store.js';
import { applyTextStyle, editing, focusTextEditor, textStyle } from './textedit.js';
import { ask, button, color, h, iconButton, number, report, segmented, select, slider, toast, toggle } from './ui.js';

const root = document.getElementById('inspector');
let controls = [];
let builtFor = '';

export function initInspector() {
  for (const event of ['change', 'selection', 'open']) on(event, schedule);
  library.listeners.add(schedule);
}

let queued = false;
function schedule() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    if (store.project) render();
  });
}

/** Everything that decides which controls are shown. */
function structure(els) {
  return JSON.stringify([
    els.map((e) => [e.id, e.type, e.kind, e.src, e.mask, e.shape, e.fill?.type, !!e.shadow, !!e.border, e.bg?.mode, e.auto, e.lock, e.hidden, e.group, !!library.byPath.get(e.src)?.proxy]),
    els.length ? null : [currentSlide(), store.project.background.type, store.project.slides[currentSlide()]?.bg?.type],
    cropping()?.id, fonts.user.length, fonts.system?.length,
  ]);
}

export const refreshInspector = () => schedule();

function render() {
  const els = selected();
  const key = structure(els);
  if (key === builtFor) {
    controls.forEach((c) => c.sync?.());
    return;
  }
  builtFor = key;
  controls = [];
  const top = root.scrollTop;
  root.replaceChildren(...(els.length ? selectionPanel(els) : slidePanel()));
  root.scrollTop = top;
}

const use = (control) => {
  controls.push(control);
  return control;
};
const section = (title, ...children) => h('section', {}, title && h('h3', {}, title), ...children);

/** The common value of a property, or undefined if the elements differ. */
function common(els, get) {
  const first = get(els[0]);
  return els.every((e) => get(e) === first) ? first : undefined;
}

// After undo the elements are new objects, so always look them up again.
const current = (filter = () => true) => selected().filter(filter);
const bind = (filter, get, set) => ({
  get: () => {
    const els = current(filter);
    return els.length ? common(els, get) : undefined;
  },
  set: (v) => {
    for (const el of current(filter)) if (!el.lock) set(el, v);
    touch();
  },
  done: commit,
});
const now = (b) => ({ get: b.get, set: (v) => { b.set(v); commit(); } });

// --------------------------------------------------------------- selection

function selectionPanel(els) {
  const one = els.length === 1 ? els[0] : null;
  const types = new Set(els.map((e) => e.type));
  const only = types.size === 1 ? els[0].type : null;
  const parts = [h('header', {}, h('h2', { title: one ? nameOf(one) : '' }, one ? nameOf(one) : `${els.length} elements`),
    iconButton(els.every((e) => e.hidden) ? 'hidden' : 'eye', 'Show or hide', () => toggleFlag('hidden')),
    iconButton(els.every((e) => e.lock) ? 'lock' : 'unlock', 'Lock or unlock', () => toggleFlag('lock')))];
  if (els.every((e) => e.lock)) {
    parts.push(section(null, h('p.hint', {}, 'Locked. It can’t be moved or changed until you unlock it.'), button('Unlock', () => toggleFlag('lock'))));
    return parts;
  }
  if (only === 'text') parts.push(...textSections(els));
  if (only === 'media') parts.push(...mediaSections(els, one));
  if (only === 'shape') parts.push(fillSection(els));
  parts.push(arrangeSection(els, one), styleSection(els, only));
  return parts;
}

function arrangeSection(els, one) {
  const a = (how, name, title) => iconButton(name, title, () => align(how));
  const parts = [
    h('div.row.tools', {},
      a('left', 'alignLeft', 'Align left'), a('centerX', 'alignCenterX', 'Align centre'), a('right', 'alignRight', 'Align right'),
      a('top', 'alignTop', 'Align top'), a('centerY', 'alignCenterY', 'Align middle'), a('bottom', 'alignBottom', 'Align bottom')),
  ];
  if (els.length > 1) {
    parts.push(h('div.row.tools', {},
      els.length > 2 && iconButton('distributeX', 'Space out horizontally', () => distribute('x')),
      els.length > 2 && iconButton('distributeY', 'Space out vertically', () => distribute('y')),
      button(isGrouped() ? 'Ungroup' : 'Group', isGrouped() ? ungroup : group)));
  }
  if (one) {
    const field = (label, key, min) => use(number({ label, min, ...bind(undefined, (e) => Math.round(e[key] * 10) / 10, (e, v) => {
      e[key] = v;
      if (e.type === 'text' && key === 'w') e.auto = false;
      if (e.type === 'text') fitTextBox(e);
    }) }));
    parts.push(h('div.grid2', {}, field('X', 'x'), field('Y', 'y'), field('W', 'w', 2), field('H', 'h', 2)));
    if (one.type !== 'text' && one.type !== 'sticker' && one.shape !== 'line') {
      parts.push(h('div.field', {}, h('span.label', {}, 'Span'), h('div.segmented', { role: 'group', 'aria-label': 'Fill slides' },
        [[1, '1'], [1.5, '1½'], [2, '2'], [3, '3']].map(([n, label]) =>
          h('button', { type: 'button', title: `Fill ${label} slide${n > 1 ? 's' : ''}`, onclick: () => spanSlides(n) }, label)))));
    }
  }
  parts.push(use(slider({ label: 'Rotate', min: -180, max: 180, reset: 0, ...bind(undefined, (e) => (e.rot > 180 ? e.rot - 360 : e.rot), (e, v) => { e.rot = (v + 360) % 360; }) })));
  return section('Arrange', ...parts);
}

function styleSection(els, only) {
  const parts = [use(slider({ label: 'Opacity', min: 0, max: 100, reset: 100, ...bind(undefined, (e) => Math.round(e.opacity * 100), (e, v) => { e.opacity = clamp(v, 0, 100) / 100; }) }))];
  if (only === 'media' || only === 'shape') {
    parts.push(use(slider({ label: 'Corners', min: 0, max: 300, reset: 0, ...bind(undefined, (e) => e.radius, (e, v) => { e.radius = Math.max(0, v); }) })));
  }
  const framed = (e) => e.type === 'media' || e.type === 'shape';
  if (els.some(framed)) {
    parts.push(use(toggle({ label: 'Border', ...now(bind(framed, (e) => !!e.border, (e, v) => { e.border = v ? { width: 12, color: '#ffffff' } : null; })) })));
    if (els.every((e) => framed(e) && e.border)) {
      parts.push(h('div.sub', {},
        use(slider({ label: 'Width', min: 1, max: 80, ...bind((e) => e.border, (e) => e.border.width, (e, v) => { e.border.width = v; }) })),
        use(color({ label: 'Color', ...bind((e) => e.border, (e) => e.border.color, (e, v) => { e.border.color = v; }) }))));
    }
  }
  parts.push(use(toggle({ label: 'Shadow', ...now(bind(undefined, (e) => !!e.shadow, (e, v) => { e.shadow = v ? { ...softShadow(), ...(e.type === 'text' && { blur: 18, y: 4, opacity: 0.45 }) } : null; })) })));
  if (els.every((e) => e.shadow)) {
    const s = (label, key, min, max, k = 1) => use(slider({ label, min, max, ...bind((e) => e.shadow, (e) => e.shadow[key] * k, (e, v) => { e.shadow[key] = v / k; }) }));
    parts.push(h('div.sub', {}, s('Strength', 'opacity', 0, 100, 100), s('Blur', 'blur', 0, 160), s('Sideways', 'x', -80, 80), s('Down', 'y', -80, 80),
      use(color({ label: 'Color', ...bind((e) => e.shadow, (e) => e.shadow.color, (e, v) => { e.shadow.color = v; }) }))));
  }
  return section('Style', ...parts);
}

function gradientFields(filter, get, alpha) {
  const f = (make, label, key, extra = {}, k = 1) => use(make({ label, ...extra, ...bind(filter, (e) => (get(e)[key] ?? extra.fallback ?? 0) * k, (e, v) => { get(e)[key] = v / k; }) }));
  const c = (label, key) => use(color({ label, ...bind(filter, (e) => get(e)[key], (e, v) => { get(e)[key] = v; }) }));
  return [
    c('From', 'from'), alpha && f(slider, 'Opacity', 'fromAlpha', { min: 0, max: 100, fallback: 1 }, 100),
    c('To', 'to'), alpha && f(slider, 'Opacity', 'toAlpha', { min: 0, max: 100, fallback: 1 }, 100),
    f(slider, 'Angle', 'angle', { min: 0, max: 360 }),
  ];
}

const GRADIENT = { type: 'gradient', from: '#ff9a5a', fromAlpha: 1, to: '#5b3df0', toAlpha: 1, angle: 0 };

function fillSection(els) {
  const type = common(els, (e) => e.fill.type);
  return section('Fill',
    use(segmented({ label: 'Type', options: [['solid', 'Solid'], ['gradient', 'Gradient']], ...now(bind(undefined, (e) => e.fill.type, (e, v) => {
      e.fill = v === 'solid' ? { type: 'solid', color: e.fill.to ?? '#111111' } : { ...GRADIENT, to: e.fill.color ?? '#5b3df0' };
    })) })),
    type === 'solid' && use(color({ label: 'Color', ...bind(undefined, (e) => e.fill.color, (e, v) => { e.fill.color = v; }) })),
    type === 'gradient' && gradientFields(undefined, (e) => e.fill, true));
}

// ------------------------------------------------------------------- media

const MASKS = [['rect', 'Square'], ['rounded', 'Rounded'], ['circle', 'Circle'], ['arch', 'Arch'], ['polaroid', 'Print']];

function mediaSections(els, one) {
  const filled = els.filter((e) => e.src);
  const parts = [];
  if (one && !one.src) {
    parts.push(section(null, h('p.hint', {}, 'An empty frame. Drop a photo or video on it, or click one in the library.')));
  }
  if (one?.src && !library.byPath.get(one.src) && !library.busy) {
    parts.push(section(null, h('p.hint.warn', {}, `“${one.src}” is no longer in the folder. Drop another file on the frame to replace it.`)));
  }
  if (one?.kind === 'video' && one.src) parts.push(videoSection(one));

  const isRounded = (e) => (e.mask === 'rect' && e.radius > 0 ? 'rounded' : e.mask);
  parts.push(section('Frame',
    h('div.masks', { role: 'group', 'aria-label': 'Shape' }, MASKS.map(([value, label]) => {
      const b = h(`button.mask.${value}`, {
        type: 'button', title: label, 'aria-label': label, onclick: () => {
          for (const e of current()) {
            e.mask = value === 'rounded' ? 'rect' : value;
            if (value === 'rounded') e.radius = Math.round(Math.min(e.w, e.h) * 0.08);
            else if (value === 'rect') e.radius = 0;
            if (value === 'circle') {
              const d = Math.min(e.w, e.h);
              Object.assign(e, { x: e.x + (e.w - d) / 2, y: e.y + (e.h - d) / 2, w: d, h: d });
            }
          }
          commit();
        },
      }, h('i'));
      b.sync = () => b.setAttribute('aria-pressed', common(current(), isRounded) === value);
      b.sync();
      return use(b);
    })),
    use(segmented({ label: 'Fit', options: [['cover', 'Cover'], ['contain', 'Contain']], ...now(bind(undefined, (e) => e.fit, (e, v) => { e.fit = v; })) })),
    filled.length > 0 && h('div.row.tools', {},
      one && button(cropping() ? 'Done cropping' : 'Crop', () => (cropping() ? endCrop() : startCrop(one)), { className: `button${cropping() ? ' primary' : ''}` }),
      iconButton('flipX', 'Flip left to right', () => flip('flipX')),
      iconButton('flipY', 'Flip upside down', () => flip('flipY')),
      iconButton('turn', 'Turn the picture 90°', () => {
        for (const e of current()) e.crop.rot = (Math.round(e.crop.rot / 90) * 90 + 90) % 360;
        commit();
      })),
    filled.length > 0 && use(slider({ label: 'Zoom', min: 1, max: 6, step: 0.01, reset: 1, ...bind(undefined, (e) => e.crop.zoom, (e, v) => { e.crop.zoom = clamp(v, 1, 12); }) })),
    one?.src && use(slider({ label: 'Straighten', min: -45, max: 45, step: 0.5, reset: 0, ...bind(undefined, straighten, (e, v) => {
      e.crop.rot = (Math.round(e.crop.rot / 90) * 90 + clamp(v, -45, 45) + 360) % 360;
    }) })),
    one?.src && h('div.row', {}, button('Reset crop', () => {
      one.crop = newCrop();
      commit();
    }), button('Empty frame', () => {
      for (const e of current()) Object.assign(e, { src: null, kind: 'photo', video: null, crop: newCrop() });
      commit();
    }))));
  if (filled.length) parts.push(adjustSection(filled));
  return parts;
}

const straighten = (e) => {
  const r = e.crop.rot - Math.round(e.crop.rot / 90) * 90;
  return Math.round(r * 10) / 10;
};

function flip(key) {
  for (const e of current()) {
    e.crop[key] = !e.crop[key];
    // Keep showing the same part of the picture.
    const axis = key === 'flipX' ? 'x' : 'y';
    e.crop[axis] = 1 - e.crop[axis];
  }
  commit();
}

function adjustSection(els) {
  const withSource = (e) => !!e.src;
  const looks = h('div.looks', { role: 'group', 'aria-label': 'Looks' }, Object.entries(PRESETS).map(([id, look]) => {
    const picture = makeCanvas(96, 96);
    const b = h('button.look', {
      type: 'button', title: look.label, onclick: () => {
        for (const e of current(withSource)) e.adjust = { ...e.adjust, preset: id };
        commit();
      },
    }, picture, h('span', {}, look.label));
    let drawn = null;
    b.sync = () => {
      b.setAttribute('aria-pressed', (common(current(withSource), (e) => e.adjust.preset ?? 'none')) === id);
      const item = library.byPath.get(current(withSource)[0]?.src);
      if (!item || drawn === item.key) return;
      const surface = previewSurface(item, 96);
      if (!surface) {
        setTimeout(schedule, 60);
        return;
      }
      const c = adjustedSurface(`${item.key}/look`, surface, { preset: id }).pick(96);
      const s = Math.min(c.width, c.height);
      picture.getContext('2d').drawImage(c, (c.width - s) / 2, (c.height - s) / 3, s, s, 0, 0, 96, 96);
      drawn = item.key;
    };
    b.sync();
    return use(b);
  }));
  const sliders = SLIDERS.map(([key, label, min]) => use(slider({ label, min, max: 100, reset: 0, ...bind(withSource, (e) => e.adjust[key] ?? 0, (e, v) => { e.adjust = { ...e.adjust, [key]: clamp(v, min, 100) }; }) })));
  return section('Look', looks,
    use(slider({ label: 'Amount', min: 0, max: 100, reset: 100, ...bind(withSource, (e) => e.adjust.amount ?? 100, (e, v) => { e.adjust = { ...e.adjust, amount: clamp(v, 0, 100) }; }) })),
    use(toggle({ label: 'Black and white', ...now(bind(withSource, (e) => !!e.adjust.bw, (e, v) => { e.adjust = { ...e.adjust, bw: v }; })) })),
    ...sliders,
    button('Reset adjustments', () => {
      for (const e of current(withSource)) e.adjust = {};
      commit();
    }, { disabled: !els.length }));
}

// ------------------------------------------------------------------- video

function videoSection(one) {
  const item = library.byPath.get(one.src);
  if (!item) return null;
  const isVideo = (e) => e.kind === 'video';
  const v = (get, set) => {
    const b = bind(isVideo, (e) => get(e.video), (e, value) => {
      set(e.video, value);
      refresh(e);
    });
    return b;
  };
  return section('Video',
    item.proxy ? trimmer(item) : h('p.hint', {}, 'Preparing smooth playback…'),
    use(slider({ label: 'Speed', min: 0.25, max: 4, step: 0.05, reset: 1, ...v((x) => x.speed, (x, s) => { x.speed = clamp(s, 0.1, 10); }) })),
    use(toggle({ label: 'Loop', ...now(v((x) => x.loop, (x, s) => { x.loop = s; })) })),
    item.audio
      ? [use(toggle({ label: 'Sound', ...now(v((x) => !x.muted, (x, s) => { x.muted = !s; })) })),
        use(slider({ label: 'Volume', min: 0, max: 100, reset: 100, ...v((x) => Math.round(x.volume * 100), (x, s) => { x.volume = clamp(s, 0, 100) / 100; }) }))]
      : h('p.hint', {}, 'This clip has no sound.'));
}

const stamp = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const shortest = (el) => Math.min(0.2, (el.video.end - el.video.start) || 0.2);

function trimmer(item) {
  const find = () => current((e) => e.kind === 'video')[0];
  const D = item.duration;
  const strip = h('div.strip', { style: { backgroundImage: `url("${mediaUrl(item, 'strip')}")` } });
  const before = h('div.shade');
  const after = h('div.shade.after');
  const handle = (side, label) => h(`div.trim.${side}`, { tabIndex: 0, role: 'slider', 'aria-label': label });
  const start = handle('start', 'Start');
  const end = handle('end', 'End');
  const head = h('div.playhead');
  const poster = h('div.poster-mark', { title: 'Poster frame' });
  const track = h('div.trimmer', {}, strip, before, after, poster, start, end, head);
  const times = h('div.times');
  const playButton = iconButton('play', 'Play or pause', () => {
    const el = find();
    if (isPlaying(el)) stop([el], { rest: false });
    else play([el], { restart: false });
    el2.sync();
  });

  const set = (side, t) => {
    const el = find();
    const v = el.video;
    const gap = shortest(el);
    if (side === 'start') v.start = clamp(t, 0, v.end - gap);
    else v.end = clamp(t, v.start + gap, D);
    if (v.poster) v.poster = clamp(v.poster, v.start, v.end);
    scrub(el, side === 'start' ? v.start : Math.max(v.start, v.end - 0.04));
    touch();
  };
  track.onpointerdown = (e) => {
    track.setPointerCapture(e.pointerId);
    const side = e.target === start ? 'start' : e.target === end ? 'end' : null;
    const move = (ev) => {
      const r = track.getBoundingClientRect();
      const t = clamp((ev.clientX - r.left) / r.width, 0, 1) * D;
      if (side) set(side, t);
      else scrub(find(), clamp(t, 0, D - 0.04));
      el2.sync();
    };
    if (!side) move(e);
    track.onpointermove = move;
    track.onpointerup = () => {
      track.onpointermove = null;
      track.onpointerup = null;
      if (side) commit();
    };
  };
  for (const [el, side] of [[start, 'start'], [end, 'end']]) {
    el.onkeydown = (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (!step) return;
      e.preventDefault();
      e.stopPropagation();
      set(side, find().video[side] + (step * (e.shiftKey ? 1 : 1 / 30)));
      commit();
    };
  }

  const el2 = h('div', {}, track, h('div.row.tools', {}, playButton, times, button('Set poster', () => {
    const el = find();
    el.video.poster = clamp(currentTime(el), el.video.start, el.video.end);
    commit();
    toast('Poster frame set. It shows whenever the video is at rest.');
  })));
  el2.sync = () => {
    const el = find();
    if (!el) return;
    const { start: a, end: b, speed, poster: p } = el.video;
    const pct = (t) => `${(t / D) * 100}%`;
    before.style.width = pct(a);
    after.style.left = pct(b);
    start.style.left = pct(a);
    end.style.left = pct(b);
    poster.style.left = pct(p || a);
    head.style.left = pct(currentTime(el));
    for (const [x, t] of [[start, a], [end, b]]) {
      x.setAttribute('aria-valuetext', stamp(t));
      x.setAttribute('aria-valuenow', t.toFixed(1));
    }
    times.textContent = `${((b - a) / speed).toFixed(1)} s, from ${stamp(a)}`;
    playButton.replaceChildren(icon(isPlaying(el) ? 'pause' : 'play'));
  };
  el2.sync();
  const follow = () => {
    if (!el2.isConnected) return;
    if (find() && isPlaying(find())) el2.sync();
    requestAnimationFrame(follow);
  };
  requestAnimationFrame(follow);
  return use(el2);
}

// -------------------------------------------------------------------- text

const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900].map((w) => [String(w), { 100: 'Thin', 200: 'Extra light', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semibold', 700: 'Bold', 800: 'Extra bold', 900: 'Black' }[w]]);

function textSections(els) {
  const isText = (e) => e.type === 'text';
  // Character styles go to the selected words while editing.
  const t = (key, extra = {}) => ({
    get: () => {
      const texts = editing() ? [editing()] : current(isText);
      return texts.length ? common(texts, (e) => textStyle(e)[key]) : undefined;
    },
    set: (v) => applyTextStyle({ [key]: v }),
    done: () => {
      commit();
      if (extra.refocus !== false) focusTextEditor();
    },
  });
  const tNow = (key, parse = (v) => v) => {
    const b = t(key);
    return { get: b.get, set: (v) => { b.set(parse(v)); b.done(); } };
  };
  const box = (get, set) => bind(isText, get, (e, v) => {
    set(e, v);
    fitTextBox(e);
  });

  const fontOptions = () => [
    { label: 'Included', options: BUNDLED },
    ...(fonts.user.length ? [{ label: 'Yours', options: fonts.user }] : []),
    ...(fonts.system?.length ? [{ label: 'Installed', options: fonts.system }] : []),
  ];
  const font = use(select({ label: 'Font', options: fontOptions(), ...tNow('font') }));
  const picker = h('input', {
    type: 'file', accept: '.ttf,.otf', hidden: true, multiple: true, onchange: async () => {
      for (const file of picker.files) {
        try {
          const family = await addFont(file);
          applyTextStyle({ font: family });
          commit();
          toast(`Added ${family}. It’s stored in “OpenScroll Fonts”.`);
        } catch (e) {
          report(e);
        }
      }
    },
  });
  const loadSystem = fonts.system ? null : button('Installed fonts', async (e) => {
    e.target.disabled = true;
    try {
      await systemFonts();
      schedule();
    } catch (err) {
      report(err);
    }
  });
  const mode = common(els, (e) => e.bg?.mode ?? 'none');
  return [
    section('Text', font,
      h('div.row', {}, loadSystem, button('Add font file…', () => picker.click()), picker),
      use(select({ label: 'Weight', options: WEIGHTS, get: () => String(t('weight').get() ?? ''), set: (v) => tNow('weight', Number).set(v) })),
      use(slider({ label: 'Thickness', min: -6, max: 12, step: 0.25, reset: 0, ...t('thickness') })),
      use(slider({ label: 'Size', min: 12, max: 500, ...t('size'), set: (v) => applyTextStyle({ size: clamp(v, 4, 2000) }) })),
      use(color({ label: 'Color', ...t('color') })),
      use(segmented({ label: 'Align', options: [['left', icon('textLeft'), 'Left'], ['center', icon('textCenter'), 'Centre'], ['right', icon('textRight'), 'Right']], ...now(box((e) => e.align, (e, v) => { e.align = v; })) })),
      use(segmented({ label: 'Box', options: [[true, 'Fit text'], [false, 'Wrap']], ...now(box((e) => e.auto, (e, v) => { e.auto = v; })) })),
      use(slider({ label: 'Letters', min: -10, max: 40, step: 0.5, reset: 0, ...t('spacing') })),
      use(slider({ label: 'Lines', min: 0.7, max: 2.5, step: 0.01, reset: 1.15, ...box((e) => e.leading, (e, v) => { e.leading = clamp(v, 0.3, 5); }) })),
      use(toggle({ label: 'Italic', ...tNow('italic') })),
      use(toggle({ label: 'Uppercase', ...tNow('upper') }))),
    section('Outline and background',
      use(slider({ label: 'Outline', min: 0, max: 30, step: 0.5, reset: 0, ...t('strokeWidth') })),
      use(color({ label: 'Color', ...t('strokeColor') })),
      use(segmented({ label: 'Behind', options: [['none', 'None'], ['lines', 'Lines'], ['box', 'Box']], ...now(box((e) => e.bg?.mode ?? 'none', (e, v) => { e.bg = v === 'none' ? null : { ...newTextBackground(), ...e.bg, mode: v }; })) })),
      use(toggle({ label: 'Liquid glass', ...now(box((e) => !!e.bg?.glass, (e, v) => {
        // Switching it off again brings back what was behind the text before.
        if (v) e.bg = { ...(e.bg ?? { ...newTextBackground(), mode: 'box', padX: 44, padY: 28, radius: 60 }), glass: { ...newGlass(), alone: !e.bg } };
        else if (e.bg?.glass?.alone) e.bg = null;
        else delete e.bg?.glass;
      })) })),
      mode !== 'none' && els.every((e) => e.bg?.glass) && h('div.sub', {},
        ...[['Blur', 'blur', 40], ['Bend', 'bend', 120], ['Tint', 'tint', 100]].map(([label, key, max]) =>
          use(slider({ label, min: 0, max, ...bind((e) => e.bg?.glass, (e) => e.bg.glass[key], (e, v) => { e.bg.glass[key] = Math.min(max, Math.max(0, v)); }) }))),
        use(color({ label: 'Tint color', ...bind((e) => e.bg?.glass, (e) => e.bg.glass.color, (e, v) => { e.bg.glass.color = v; }) }))),
      mode !== 'none' && els.every((e) => e.bg) && h('div.sub', {},
        !els.some((e) => e.bg.glass) && use(color({ label: 'Color', ...bind((e) => e.bg, (e) => e.bg.color, (e, v) => { e.bg.color = v; }) })),
        ...[['Sides', 'padX', 120], ['Top', 'padY', 80], ['Corners', 'radius', 120]].map(([label, key, max]) =>
          use(slider({ label, min: 0, max, ...bind((e) => e.bg, (e) => e.bg[key], (e, v) => { e.bg[key] = Math.max(0, v); }) }))))),
    section(null, button('Save as text style…', async () => {
      const el = current(isText)[0];
      const name = await ask('Save text style', '', { hint: 'You’ll find it under Text, in every project in this folder.' });
      if (name) saveNamed('text', name, textStyleFrom(el));
    })),
  ];
}

// ------------------------------------------------------------------- slide

function slidePanel() {
  const index = currentSlide();
  const slide = () => store.project.slides[index];
  const total = store.project.slides.length;
  return [
    h('header', {}, h('h2', {}, `Slide ${index + 1} of ${total}`)),
    section('Slide background',
      use(toggle({ label: 'Own background', get: () => !!slide()?.bg, set: (v) => {
        slide().bg = v ? JSON.parse(JSON.stringify(store.project.background)) : null;
        commit();
      } })),
      slide().bg && backgroundFields(() => slide()?.bg ?? store.project.background, (bg) => { slide().bg = bg; })),
    section('Carousel background', backgroundFields(() => store.project.background, (bg) => { store.project.background = bg; })),
    h('p.hint.pad', {}, `${total} ${total === 1 ? 'slide' : 'slides'}, ${1080} × ${heightOf(store.project)} px each. The carousel background runs across all of them.`),
  ];
}

function backgroundFields(get, replace) {
  const field = (key, k = 1, fallback = 0) => ({
    get: () => (get()[key] ?? fallback) * k,
    set: (v) => {
      get()[key] = v / k;
      touch();
    },
    done: commit,
  });
  const c = (label, key) => use(color({ label, ...field(key), get: () => get()[key] }));
  const bg = get();
  const photos = library.items.filter((i) => i.kind === 'photo' && !i.alpha && !i.error);
  return [
    use(segmented({ label: 'Type', options: [['solid', 'Solid'], ['gradient', 'Gradient'], ['blur', 'Photo']], get: () => get().type, set: (type) => {
      const color = bg.color ?? '#ffffff';
      replace({
        solid: { type, color },
        gradient: { type, from: '#ffd9a8', to: '#f0709a', angle: 0 },
        blur: { type, src: photoInView() ?? photos[0]?.path ?? null, blur: 60, dim: 15, color: '#888888' },
      }[type]);
      commit();
    } })),
    bg.type === 'solid' && c('Color', 'color'),
    bg.type === 'gradient' && [c('From', 'from'), c('To', 'to'), use(slider({ label: 'Angle', min: 0, max: 360, ...field('angle') }))],
    bg.type === 'blur' && [
      use(select({ label: 'Photo', options: photos.map((i) => [i.path, i.name]), get: () => get().src, set: (v) => {
        get().src = v;
        commit();
      } })),
      use(slider({ label: 'Blur', min: 5, max: 100, ...field('blur') })),
      use(slider({ label: 'Darken', min: 0, max: 90, ...field('dim') })),
    ],
  ];
}

const photoInView = () => store.project.elements.find((e) => e.type === 'media' && e.kind === 'photo' && e.src && Math.floor((e.x + e.w / 2) / 1080) === currentSlide())?.src;

