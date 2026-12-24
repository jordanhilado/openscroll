// SPDX-License-Identifier: MIT OR Apache-2.0
// Start-up, the top bar and keyboard shortcuts.

import { api } from './api.js';
import * as canvas from './canvas.js';
import * as cmd from './commands.js';
import { openExport, renderSlide, describeVideoSlide, runExport } from './export.js';
import { loadFonts, setOnFontsChange } from './fonts.js';
import { initInspector, refreshInspector } from './inspector.js';
import { library, rescan, setOnLoad } from './media.js';
import { clone, FORMATS, newProject, setFormat, text } from './model.js';
import { anyPlaying } from './playback.js';
import { openPreview } from './preview.js';
import { fitTextBox } from './richtext.js';
import { initSidebar, showTab } from './sidebar.js';
import { drawThumbnails, initSlidebar, markCurrent, slideMenuButton } from './slidebar.js';
import { canRedo, canUndo, commit, edit, flushOnExit, on, only, open, redo, save, select, selected, store, undo } from './store.js';
import { editing, editSelectedText, mountTextEditor, stopEditing } from './textedit.js';
import { ask, button, confirmDialog, dialog, h, iconButton, keys, menu, report } from './ui.js';

let status = { limits: {} };
const LAST = () => `openscroll.last.${status.folder}`;

// ---------------------------------------------------------------- projects

async function openProject(name) {
  stopEditing();
  await save();
  open(name, await api.projects.load(name));
  localStorage.setItem(LAST(), name);
  canvas.zoomToFit();
}

async function freeName(base) {
  const names = new Set((await api.projects.list()).map((p) => p.name.toLowerCase()));
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base} ${i}`;
    if (!names.has(name.toLowerCase()) && name !== store.name) return name;
  }
}

async function createProject(name, data) {
  if (store.project) {
    stopEditing();
    await save();
  }
  const taken = (await api.projects.list()).some((p) => p.name.toLowerCase() === name.toLowerCase());
  if (taken) throw new Error(`There’s already a project called “${name}”.`);
  await api.projects.save(name, data);
  open(name, data);
  localStorage.setItem(LAST(), name);
  canvas.zoomToFit();
}

async function newProjectDialog() {
  let format = '4:5';
  let slides = 5;
  const pick = h('div.segmented', { role: 'group', 'aria-label': 'Format' }, Object.entries(FORMATS).map(([id, f]) =>
    h('button', {
      type: 'button', 'aria-pressed': id === format, onclick: (e) => {
        format = id;
        for (const b of pick.children) b.setAttribute('aria-pressed', b === e.currentTarget);
      },
    }, f.label)));
  const count = h('input.number', { type: 'number', min: 1, max: 20, value: slides, 'aria-label': 'Slides', oninput: () => { slides = Math.min(20, Math.max(1, Number(count.value) || 1)); } });
  const name = await ask('New project', await freeName('Untitled carousel'), {
    ok: 'Create', extra: h('div', {}, pick, h('label.field.compact', {}, h('span.label', {}, 'Slides'), count)),
  });
  if (name) await createProject(name, { ...newProject(slides), format });
}

async function projectMenu(anchor) {
  const list = await api.projects.list();
  const run = (f) => () => Promise.resolve(f()).catch(report);
  menu(anchor, [
    ...list.slice(0, 12).map(({ name }) => [name, run(() => openProject(name)), { checked: name === store.name }]),
    list.length ? null : undefined,
    ['New project…', run(newProjectDialog)],
    ['Duplicate…', run(async () => {
      const name = await ask('Duplicate project', await freeName(`${store.name} copy`), { ok: 'Duplicate' });
      if (name) await createProject(name, clone(store.project));
    })],
    ['Rename…', run(async () => {
      const name = await ask('Rename project', store.name, { ok: 'Rename' });
      if (!name || name === store.name) return;
      commit();
      await api.projects.save(store.name, store.project);
      await api.projects.rename(store.name, name);
      const { project } = store;
      open(name, project);
      localStorage.setItem(LAST(), name);
    })],
    null,
    ['Delete project…', run(async () => {
      const yes = await confirmDialog('Delete this project?', status.hosted
        ? `“${store.name}” is removed from this browser. The files you added stay in the library.`
        : `“${store.name}” is removed from the folder. Your photos and videos stay where they are.`, 'Delete project');
      if (!yes) return;
      const { name } = store;
      await save();
      const next = list.find((p) => p.name !== name);
      if (list.some((p) => p.name === name)) await api.projects.remove(name);
      if (next) open(next.name, await api.projects.load(next.name));
      else open('Untitled carousel', newProject());
      canvas.zoomToFit();
    }), { danger: true }],
  ].filter((i) => i !== undefined));
}

// ----------------------------------------------------------------- top bar

function topbar() {
  const name = h('span.name');
  const saved = h('span.saved', { role: 'status' });
  const undoButton = iconButton('undo', `Undo (${keys('Mod+Z')})`, undo);
  const redoButton = iconButton('redo', `Redo (${keys('Shift+Mod+Z')})`, redo);
  const format = h('select', { 'aria-label': 'Format', title: 'Format', onchange: () => {
    edit((p) => {
      setFormat(p, format.value);
      p.elements.filter((e) => e.type === 'text').forEach(fitTextBox);
    });
    canvas.zoomToFit();
  } }, Object.entries(FORMATS).map(([id, f]) => h('option', { value: id }, f.label)));
  document.getElementById('topbar').append(
    h('img', { src: '/icon.svg', alt: 'OpenScroll', width: 24, height: 24 }),
    h('button.project', { type: 'button', title: 'Projects', onclick: (e) => projectMenu(e.currentTarget).catch(report) }, name, h('i.caret')),
    saved, undoButton, redoButton, format,
    h('div.spacer'),
    iconButton('guides', 'Guides and overlays', (e) => menu(e.currentTarget, [
      ['Instagram buttons', () => canvas.setOption('safe', !canvas.options.safe), { checked: canvas.options.safe }],
      ['Profile grid crop', () => canvas.setOption('grid', !canvas.options.grid), { checked: canvas.options.grid }],
      ['Snap to guides', () => canvas.setOption('snap', !canvas.options.snap), { checked: canvas.options.snap }],
      null,
      ['Keyboard shortcuts', showShortcuts, { key: '?' }],
    ])),
    button('Preview', () => openPreview(canvas.currentSlide()), { id: 'preview-button' }),
    button('Export', () => startExport(), { id: 'export-button', className: 'button primary' }),
  );
  const sync = () => {
    undoButton.disabled = !canUndo();
    redoButton.disabled = !canRedo();
    format.value = store.project.format;
    name.textContent = store.name;
    document.title = `${store.name} – OpenScroll`;
  };
  on('change', sync);
  on('open', sync);
  on('saved', () => {
    saved.textContent = { saved: '', pending: 'Saving…', saving: 'Saving…', error: 'Not saved' }[store.saved];
    saved.title = store.error;
    saved.classList.toggle('error', store.saved === 'error');
  });
}

async function startExport() {
  stopEditing();
  canvas.endCrop();
  try {
    status = await api.status();
    openExport(status);
  } catch (e) {
    report(e);
  }
}

function zoomControls() {
  const value = h('button.zoom-value', { type: 'button', title: 'Zoom to 100%', onclick: () => canvas.zoomAt(1 / (canvas.view.zoom * devicePixelRatio)) });
  const el = h('div.zoom', {}, slideMenuButton(), iconButton('minus', 'Zoom out', () => canvas.zoomAt(1 / 1.25)), value,
    iconButton('plus', 'Zoom in', () => canvas.zoomAt(1.25)), iconButton('fit', 'Show the whole carousel', canvas.zoomToFit));
  el.sync = () => { value.textContent = `${Math.round(canvas.view.zoom * 100 * devicePixelRatio)}%`; };
  return el;
}

function ffmpegNotice() {
  const notice = document.getElementById('notice');
  const update = () => {
    const wanted = !status.ffmpeg && library.items.some((i) => i.kind === 'video');
    notice.hidden = !wanted;
    if (!wanted || notice.childElementCount) return;
    if (status.noVideo) {
      notice.append(h('span', {}, status.noVideo));
      return;
    }
    notice.append(
      h('span', {}, 'Videos need ffmpeg, which isn’t installed. Run '), h('code', {}, status.ffmpegHint), h('span', {}, ' in a terminal, then '),
      button('Check again', async () => {
        status = await api.status();
        if (status.ffmpeg) await rescan();
        update();
      }));
  };
  library.listeners.add(update);
}

// ---------------------------------------------------------------- keyboard

const SHORTCUTS = [
  ['Canvas', [['Pan', 'Scroll, or Space + drag'], ['Zoom', 'Pinch, or Mod+scroll'], ['Show everything', 'Shift+1'], ['Show this slide', 'Shift+2'], ['Play or pause videos', 'P'], ['Preview', 'Shift+P']]],
  ['Elements', [['Move by 1 px / 10 px', 'Arrows / Shift+arrows'], ['Duplicate', 'Mod+D, or Alt + drag'], ['Copy, cut, paste', 'Mod+C, X, V'], ['Group / ungroup', 'Mod+G / Shift+Mod+G'], ['Back / forward', '[ / ]'], ['To back / to front', 'Shift+[ / Shift+]'], ['Delete', 'Delete'], ['Select everything', 'Mod+A'], ['Select what’s underneath', 'Mod + click'], ['Crop photo or edit text', 'Enter, or double-click'], ['Lock or unlock', 'Mod+L'], ['Add text', 'T']]],
  ['While dragging', [['Lock direction or aspect', 'Shift'], ['Resize from the centre', 'Alt'], ['Turn off snapping', 'Mod'], ['Drop on top, not into a frame', 'Alt']]],
  ['Project', [['Undo / redo', 'Mod+Z / Shift+Mod+Z'], ['Save now', 'Mod+S'], ['Export', 'Mod+E'], ['Leave editing, then deselect', 'Esc']]],
];

function showShortcuts() {
  dialog('Keyboard shortcuts', h('div.shortcuts', {}, SHORTCUTS.map(([title, rows]) =>
    h('section', {}, h('h3', {}, title), h('dl', {}, rows.map(([what, key]) => [h('dt', {}, what), h('dd', {}, keys(key))]))))), { className: 'wide' });
}

function onKeyDown(e) {
  if (e.defaultPrevented || e.target.closest('input:not([type=range]):not([type=checkbox]), textarea, select, dialog, .menu')) return;
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  const inSlides = e.target.closest('#slidebar');
  const action = mod ? {
    z: e.shiftKey ? redo : undo,
    y: redo,
    d: cmd.duplicate,
    g: e.shiftKey ? cmd.ungroup : cmd.group,
    s: () => {
      commit();
      save();
    },
    a: () => select(store.project.elements.filter((x) => !x.lock && !x.hidden).map((x) => x.id)),
    l: () => cmd.toggleFlag('lock'),
    e: startExport,
    0: canvas.zoomToFit,
    '=': () => canvas.zoomAt(1.25),
    '+': () => canvas.zoomAt(1.25),
    '-': () => canvas.zoomAt(1 / 1.25),
  }[key] : {
    arrowleft: () => cmd.nudge(e.shiftKey ? -10 : -1, 0),
    arrowright: () => cmd.nudge(e.shiftKey ? 10 : 1, 0),
    arrowup: () => cmd.nudge(0, e.shiftKey ? -10 : -1),
    arrowdown: () => cmd.nudge(0, e.shiftKey ? 10 : 1),
    delete: cmd.removeSelected,
    backspace: cmd.removeSelected,
    '[': () => cmd.arrange(-1),
    ']': () => cmd.arrange(1),
    '{': () => cmd.arrange(-Infinity),
    '}': () => cmd.arrange(Infinity),
    '!': canvas.zoomToFit,
    '@': () => canvas.zoomTo(canvas.currentSlide() * 1080, 1080),
    '?': showShortcuts,
    p: () => (e.shiftKey ? openPreview(canvas.currentSlide()) : canvas.togglePlayback()),
    t: addText,
    enter: () => {
      if (canvas.cropping()) canvas.endCrop();
      else if (only()?.type === 'text') editSelectedText();
      else if (only()?.type === 'media') canvas.startCrop(only());
    },
    escape: () => {
      if (canvas.cancelDrag()) return;
      if (canvas.cropping()) canvas.endCrop();
      else select([]);
    },
  }[key];
  if (!action || (key === 'enter' && e.target.closest('button')) || (inSlides && key.startsWith('arrow'))) return;
  e.preventDefault();
  action();
}

function addText() {
  cmd.insertLayout((H) => [text({ x: 120, y: H / 2 - 50 }, 'Your text', { size: 80, weight: 700, color: '#ffffff' })]);
  editSelectedText();
}

function contextMenu(e, target) {
  const some = selected().length > 0;
  menu({ x: e.clientX, y: e.clientY }, [
    target?.type === 'media' && target.src && ['Crop', () => canvas.startCrop(target)],
    target?.type === 'text' && ['Edit text', editSelectedText],
    some && ['Duplicate', cmd.duplicate, { key: keys('Mod+D') }],
    some && ['Copy', () => cmd.copySelected(), { key: keys('Mod+C') }],
    ['Paste', () => cmd.paste(), { key: keys('Mod+V') }],
    some && null,
    some && ['Bring to front', () => cmd.arrange(Infinity), { key: '⇧ ]' }],
    some && ['Send to back', () => cmd.arrange(-Infinity), { key: '⇧ [' }],
    selected().length > 1 && ['Group', cmd.group, { key: keys('Mod+G') }],
    cmd.isGrouped() && ['Ungroup', cmd.ungroup, { key: keys('Shift+Mod+G') }],
    some && ['Lock', () => cmd.toggleFlag('lock'), { key: keys('Mod+L') }],
    some && null,
    some && ['Delete', cmd.removeSelected, { danger: true }],
  ].filter((i) => i !== false && i !== undefined));
}

// ---------------------------------------------------------------- start-up

async function start() {
  topbar();
  initSidebar();
  initInspector();
  const zoom = zoomControls();
  initSlidebar(zoom);
  mountTextEditor(document.getElementById('stage'));

  const [info, list] = await Promise.all([api.status(), api.projects.list()]);
  status = info;
  cmd.MAX_SLIDES.value = status.limits.max_slides;
  const last = localStorage.getItem(LAST());
  const name = list.find((p) => p.name === last)?.name ?? list[0]?.name;
  let project = newProject();
  if (name) {
    try {
      project = await api.projects.load(name);
      open(name, project);
    } catch (e) {
      report(e);
    }
  }
  // Nothing is written until the first change.
  if (!store.project) open(name ? await freeName('Untitled carousel') : 'Untitled carousel', newProject());

  canvas.initCanvas({
    openMedia: () => showTab('media'),
    contextMenu,
    viewChanged: () => {
      zoom.sync();
      markCurrent();
      if (!store.selection.size) refreshInspector();
    },
  });
  canvas.zoomToFit();
  setOnLoad(() => {
    canvas.invalidate();
    drawThumbnails();
  });
  setOnFontsChange(() => {
    store.project.elements.filter((e) => e.type === 'text' && e.id !== editing()?.id).forEach(fitTextBox);
    canvas.invalidate();
    refreshInspector();
  });
  ffmpegNotice();
  flushOnExit();
  addEventListener('keydown', onKeyDown);
  document.addEventListener('copy', (e) => clipboardFor(e) && cmd.copySelected(e));
  document.addEventListener('cut', (e) => {
    if (clipboardFor(e) && cmd.copySelected(e)) cmd.removeSelected();
  });
  document.addEventListener('paste', (e) => {
    if (!clipboardFor(e)) return;
    e.preventDefault();
    cmd.paste(e);
  });
  // Pick up files added in Finder while the window was in the background.
  let away = 0;
  addEventListener('blur', () => { away = Date.now(); });
  addEventListener('focus', () => {
    if (away && Date.now() - away > 1500) rescan().catch(() => {});
  });
  await loadFonts();
  document.documentElement.dataset.ready = 'true';
}

const clipboardFor = (e) => !e.target.closest?.('input, textarea, dialog');

start().catch(report);

// For the smoke test, and for scripting from the browser's console.
window.openscroll = {
  store, canvas, commands: cmd, library, edit, select, commit, undo, redo, save, anyPlaying,
  renderSlide, describeVideoSlide, runExport, openProject,
};
