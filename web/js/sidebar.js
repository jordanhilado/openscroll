// SPDX-License-Identifier: MIT OR Apache-2.0
// Left side: media library, layouts, text, shapes and layers.

import { api, mediaUrl } from './api.js';
import { clearDropTarget, currentSlide, dropTargetAt, showSlide, viewCenter } from './canvas.js';
import { addElements, ensureSlides, insertLayout, placeMedia, useMedia } from './commands.js';
import { icon } from './icons.js';
import { applySavedStyle, buildLayout, elementsOfTemplate, LAYOUTS, SHAPES, slidesOfTemplate, templateFrom, TEXT_PRESETS } from './layouts.js';
import { library, pollLibrary, rescan } from './media.js';
import { emoji, heightOf, insertSlide, nameOf, slideOf, text, W } from './model.js';
import { fitTextBox } from './richtext.js';
import { commit, edit, on, select, selected, store } from './store.js';
import { ask, button, clock, confirmDialog, h, iconButton, menu, report, toast } from './ui.js';

const TABS = [
  ['media', 'Media', mediaTab], ['layouts', 'Layouts', layoutsTab], ['text', 'Text', textTab],
  ['shapes', 'Shapes', shapesTab], ['layers', 'Layers', layersTab],
];
const DRAG_TYPE = 'application/x-openscroll-media';
const root = document.getElementById('sidebar');
const panels = {};
let current = 'media';

export function initSidebar() {
  const nav = h('nav', { role: 'tablist' }, TABS.map(([id, label]) =>
    h('button', { type: 'button', role: 'tab', data: { tab: id }, onclick: () => showTab(id) }, icon(id), h('span', {}, label))));
  root.append(nav);
  for (const [id, label, build] of TABS) {
    panels[id] = h('section.panel', { role: 'tabpanel', 'aria-label': label, hidden: true });
    root.append(panels[id]);
    build(panels[id]);
  }
  showTab('media');
  initDrops();
}

export function showTab(id) {
  current = id;
  for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== id;
  for (const b of root.querySelectorAll('[role=tab]')) b.setAttribute('aria-selected', b.dataset.tab === id);
  if (id === 'layers') renderLayers();
}

// ------------------------------------------------------------------- media

const filter = { kind: 'all', query: '' };
let grid;
let mediaStatus;
const tiles = new Map();

function mediaTab(panel) {
  const search = h('input.text', {
    type: 'search', placeholder: 'Search files', 'aria-label': 'Search files',
    oninput: () => {
      filter.query = search.value.toLowerCase();
      renderMedia();
    },
    onkeydown: (e) => e.stopPropagation(),
  });
  const chips = h('div.segmented', { role: 'group', 'aria-label': 'Show' },
    [['all', 'All'], ['photo', 'Photos'], ['video', 'Videos'], ['sticker', 'Stickers']].map(([value, label]) =>
      h('button', {
        type: 'button', 'aria-pressed': value === 'all', onclick: (e) => {
          filter.kind = value;
          for (const b of chips.children) b.setAttribute('aria-pressed', b === e.currentTarget);
          renderMedia();
        },
      }, label)));
  const picker = h('input', { type: 'file', multiple: true, hidden: true, accept: 'image/*,video/*', onchange: () => importFiles([...picker.files]) });
  mediaStatus = h('div.status');
  grid = h('div.media');
  panel.append(
    h('div.panel-head', {}, h('div.row', {}, search, iconButton('refresh', 'Look for new files', () => rescan().catch(report)), iconButton('plus', 'Import files', () => picker.click()), picker), chips, mediaStatus),
    grid,
  );
  library.listeners.add(renderMedia);
  on('change', markUsed);
  renderMedia();
}

const kindOf = (item) => (item.alpha ? 'sticker' : item.kind);

function tile(item) {
  let t = tiles.get(item.path);
  const state = [item.key, item.ready, item.error, item.alpha].join();
  if (t?.state === state) return t.el;
  const title = item.error ? `${item.name}\n${item.error}` : `${item.name}\n${item.width} × ${item.height}`;
  const el = h(`button.tile.${kindOf(item)}`, {
    type: 'button', draggable: !item.error, title, 'aria-label': item.name, disabled: !!item.error,
    onclick: () => useMedia(item.path),
    ondragstart: (e) => {
      e.dataTransfer.setData(DRAG_TYPE, item.path);
      e.dataTransfer.effectAllowed = 'copy';
      draggingSticker = item.alpha;
      if (el.firstChild.tagName === 'IMG') e.dataTransfer.setDragImage(el.firstChild, 40, 40);
    },
    // Only the hosted build owns its copies, so only there can they be removed.
    oncontextmenu: api.media && ((e) => {
      e.preventDefault();
      menu({ x: e.clientX, y: e.clientY }, [['Remove from library…', () => removeMedia(item).catch(report), { danger: true }]]);
    }),
  }, item.error
    ? h('span.broken', {}, 'Can’t read')
    : item.ready ? h('img', { src: mediaUrl(item, 'thumb'), loading: 'lazy', decoding: 'async', alt: '' }) : h('span.waiting'),
  item.kind === 'video' && h('span.duration', {}, icon('play'), clock(item.duration)));
  el.dataset.path = item.path;
  tiles.set(item.path, { state, el });
  return el;
}

async function removeMedia(item) {
  const used = store.project.elements.some((e) => e.src === item.path);
  const yes = await confirmDialog(`Remove “${item.name}”?`,
    `The copy in this browser is deleted${used ? ', and this project will show an empty frame where it was' : ''}. The file on your computer isn’t touched.`, 'Remove');
  if (!yes) return;
  await api.media.remove(item.path);
  tiles.delete(item.path);
  await pollLibrary();
}

function renderMedia() {
  if (!grid) return;
  const items = library.items.filter((i) =>
    (filter.kind === 'all' || kindOf(i) === filter.kind) && i.path.toLowerCase().includes(filter.query));
  const folders = new Map();
  for (const i of items) folders.set(i.folder, [...(folders.get(i.folder) ?? []), i]);
  const open = new Set([...grid.querySelectorAll('details:not([open])')].map((d) => d.dataset.folder));
  const top = grid.scrollTop;
  grid.replaceChildren(...[...folders].map(([folder, list]) =>
    h('details', { open: !open.has(folder), data: { folder } },
      h('summary', { title: folder || 'This folder' }, icon('chevron'), h('span.name', {}, folder || 'This folder'), h('span.count', {}, list.length)),
      h('div.tiles', {}, list.map(tile)))));
  grid.scrollTop = top;
  if (!items.length) {
    const none = api.hosted
      ? 'No photos or videos yet. Drop some onto the canvas, or press + to add them. They stay in this browser and are never uploaded.'
      : 'No photos or videos here yet. Drop some onto the canvas, or add them to the folder.';
    grid.append(h('p.empty', {}, library.items.length ? 'No files match.' : library.busy ? 'Looking for photos and videos…' : none));
    if (api.samples && !library.items.length && !library.busy) {
      grid.append(h('p.empty', {}, button('Add sample photos', (e) => {
        e.currentTarget.disabled = true;
        api.samples().then(pollLibrary).catch(report);
      })));
    }
  }
  mediaStatus.textContent = library.busy && library.pending ? `Preparing ${library.pending} ${library.pending === 1 ? 'file' : 'files'}…` : '';
  markUsed();
}

function markUsed() {
  if (!store.project) return;
  const used = new Set(store.project.elements.map((e) => e.src));
  for (const [path, { el }] of tiles) el.classList.toggle('used', used.has(path));
}

let draggingSticker = false;

async function importFiles(files) {
  const paths = [];
  for (const file of files) {
    // Already in the library? Then there's no need for a second copy.
    const known = library.items.find((i) => i.name === file.name && i.size === file.size);
    try {
      paths.push(known ? known.path : (await api.import(file)).path);
    } catch (e) {
      report(e);
    }
  }
  // Wait until the server has read the new files.
  for (let i = 0; i < 60 && paths.some((p) => !library.byPath.has(p)); i++) {
    await pollLibrary();
    await new Promise((r) => setTimeout(r, 100));
  }
  return paths;
}

function initDrops() {
  const canvas = document.getElementById('canvas');
  const accepts = (e) => [...e.dataTransfer.types].some((t) => t === DRAG_TYPE || t === 'Files');
  canvas.addEventListener('dragover', (e) => {
    if (!accepts(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    dropTargetAt(e, e.dataTransfer.types.includes(DRAG_TYPE) && draggingSticker);
  });
  canvas.addEventListener('dragleave', clearDropTarget);
  canvas.addEventListener('drop', async (e) => {
    e.preventDefault();
    const path = e.dataTransfer.getData(DRAG_TYPE);
    const { point, frame } = dropTargetAt(e, path && draggingSticker);
    clearDropTarget();
    if (path) {
      placeMedia([path], point, frame);
      canvas.focus();
      return;
    }
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    toast(`Importing ${files.length === 1 ? files[0].name : `${files.length} files`}…`);
    const paths = await importFiles(files);
    // Transparent files become stickers, which is only known once they're read.
    const sticker = library.byPath.get(paths[0])?.alpha;
    placeMedia(paths, point, sticker && frame?.src ? null : frame);
  });
  // Anywhere else, a dropped file would make the browser leave the page.
  for (const type of ['dragover', 'drop']) {
    addEventListener(type, (e) => {
      if (!e.defaultPrevented) e.preventDefault();
    });
  }
}

// ----------------------------------------------------------------- layouts

let templates;

function diagram({ slides, frames }) {
  const el = h('div.diagram', { style: { aspectRatio: `${slides * 4} / 5` } });
  for (const [x, y, w, ht, o = {}] of frames) {
    el.append(h(`i${o.mask ? `.${o.mask}` : ''}`, {
      style: {
        left: `${(x / slides) * 100}%`, top: `${y * 100}%`, width: `${(w / slides) * 100}%`, height: `${ht * 100}%`,
        transform: o.rot ? `rotate(${o.rot}deg)` : '',
      },
    }));
  }
  for (let i = 1; i < slides; i++) el.append(h('b', { style: { left: `${(i / slides) * 100}%` } }));
  return el;
}

function layoutsTab(panel) {
  templates = h('div.list');
  panel.append(
    h('div.scroll', {},
      h('h3', {}, 'Layouts'),
      h('div.layouts', {}, LAYOUTS.map((l) =>
        h('button.layout', { type: 'button', title: l.label, 'aria-label': l.label, style: { gridColumn: `span ${l.slides}` }, onclick: () => insertLayout(buildLayout(l)) }, diagram(l)))),
      h('h3', {}, 'Your templates'),
      templates,
      h('div.row', {}, button('Save selection', () => saveTemplate(false)), button('Save whole project', () => saveTemplate(true)))),
  );
  loadTemplates();
}

const PREFIX = { layout: 'Layout – ', text: 'Text – ' };

async function saveTemplate(whole) {
  const elements = whole ? store.project.elements : selected();
  if (!elements.length) {
    toast(whole ? 'This project is still empty.' : 'Select something on the canvas first.');
    return;
  }
  const name = await ask('Save as template', whole ? store.name : '', { hint: 'Photos and videos become empty frames. Text, shapes and stickers are kept.' });
  if (name) saveNamed('layout', name, templateFrom(store.project, elements, whole));
}

export async function saveNamed(kind, name, data) {
  try {
    await api.templates.save(PREFIX[kind] + name, data);
    toast(`Saved “${name}”.`);
    await loadTemplates();
  } catch (e) {
    report(e);
  }
}

let textStyles;
async function loadTemplates() {
  const list = await api.templates.list().catch(() => []);
  const show = (kind, parent, empty, use) => {
    const mine = list.filter((t) => t.name.startsWith(PREFIX[kind]));
    parent?.replaceChildren(...mine.map(({ name }) => h('div.list-row', {},
      h('button.name', {
        type: 'button', onclick: async () => {
          try {
            use(await api.templates.load(name));
          } catch (e) {
            report(e);
          }
        },
      }, name.slice(PREFIX[kind].length)),
      iconButton('trash', 'Delete', async () => {
        await api.templates.remove(name).catch(report);
        loadTemplates();
      }))));
    if (!mine.length) parent?.append(h('p.empty', {}, empty));
  };
  show('layout', templates, 'Save a selection or a project to reuse its arrangement.', insertTemplate);
  show('text', textStyles, 'Select a text and save its look from the panel on the right.', useTextStyle);
}

function insertTemplate(t) {
  if (!Array.isArray(t.elements)) throw new Error('This template is damaged.');
  const H = heightOf(store.project);
  const whole = t.slides.some((s) => s.bg);
  const at = currentSlide();
  const elements = elementsOfTemplate(t, H);
  if (!whole) {
    for (const el of elements) el.x += at * W;
    ensureSlides(store.project, at + t.slides.length);
    addElements(elements);
    return;
  }
  // A whole project comes with its own slides, after the one in view.
  const room = 20 - store.project.slides.length;
  if (t.slides.length > room) throw new Error(`This template has ${t.slides.length} slides, but there’s only room for ${room}.`);
  const empty = !store.project.elements.length;
  if (empty) store.project.slides = [];
  const start = empty ? 0 : at + 1;
  slidesOfTemplate(t).forEach((s, i) => insertSlide(store.project, start + i, s));
  for (const el of elements) el.x += start * W;
  addElements(elements);
  showSlide(start);
}

// -------------------------------------------------------------------- text

/** Presets that are for numbers show one next to their name. */
const SAMPLES = { 'Stat block': '42.2', 'Race clock': '3:29:45' };

function textTab(panel) {
  textStyles = h('div.list');
  panel.append(h('div.scroll', {},
    h('h3', {}, 'Add text'),
    h('div.presets', {}, TEXT_PRESETS.map((p, i) =>
      h(`button.preset.preset-${i}`, { type: 'button', onclick: () => insertLayout(p.build) }, SAMPLES[p.label] ? [h('b', {}, SAMPLES[p.label]), h('span', {}, p.label)] : h('span', {}, p.label)))),
    h('p.hint', {}, 'Double-click text on the canvas to type. Select a word to style just that word.'),
    h('h3', {}, 'Your text styles'),
    textStyles));
}

function useTextStyle(saved) {
  const texts = selected().filter((e) => e.type === 'text');
  if (!texts.length) {
    const at = viewCenter();
    const el = text({}, 'Your text');
    applySavedStyle(el, saved);
    fitTextBox(el);
    addElements([{ ...el, x: at.x - el.w / 2, y: at.y - el.h / 2 }]);
    return;
  }
  edit(() => {
    for (const el of texts) {
      applySavedStyle(el, saved);
      fitTextBox(el);
    }
  });
}

// ------------------------------------------------------------------ shapes

const EMOJI = [...'🏃🏅🥇🏁👟🔥⚡💪🎉✨❤️📍🗺️⛰️🌅🌊🌲☀️🌙⭐💯🙌👏🤝☕🍕✈️📸🎵🎂🐶🌸'.matchAll(/\p{Extended_Pictographic}️?/gu)].map((m) => m[0]);

function shapesTab(panel) {
  const icons = [h('i.rect'), h('i.circle'), h('i.line'), h('i.fade'), h('i.fade.down')];
  const add = (char) => {
    const at = viewCenter();
    addElements([emoji({ x: at.x - 110, y: at.y - 110, w: 220, h: 220 }, char)]);
  };
  const custom = h('input.text', {
    type: 'text', placeholder: 'Type or paste any emoji', 'aria-label': 'Any emoji', onkeydown: (e) => {
      e.stopPropagation();
      if (e.key !== 'Enter' || !custom.value.trim()) return;
      add(custom.value.trim());
      custom.value = '';
    },
  });
  panel.append(h('div.scroll', {},
    h('h3', {}, 'Shapes'),
    h('div.shapes', {}, SHAPES.map((s, i) => h('button.shape', { type: 'button', title: s.label, onclick: () => insertLayout(s.build) }, icons[i], h('span', {}, s.label)))),
    h('h3', {}, 'Emoji stickers'),
    h('div.emoji', {}, EMOJI.map((char) => h('button', { type: 'button', title: `Add ${char}`, onclick: () => add(char) }, char))),
    custom,
    h('p.hint', {}, 'Transparent PNGs in your folder show up under Media → Stickers.')));
}

// ------------------------------------------------------------------ layers

let layerList;
let lastLayer = null;

function layersTab(panel) {
  layerList = h('div.layers', { role: 'listbox', 'aria-label': 'Layers', 'aria-multiselectable': true });
  panel.append(layerList);
  for (const event of ['change', 'selection']) on(event, () => current === 'layers' && renderLayers());
}

function renderLayers() {
  if (!store.project || layerList.querySelector('input')) return;
  const { elements } = store.project;
  const rows = [];
  let slide = -1;
  // Topmost first, as on the canvas, under a heading per slide.
  const order = elements.map((el, i) => ({ el, i, slide: slideOf(store.project, el) })).sort((a, b) => a.slide - b.slide || b.i - a.i);
  for (const { el, i, slide: s } of order) {
    if (s !== slide) {
      slide = s;
      rows.push(h('h3', { onclick: () => showSlide(s) }, `Slide ${s + 1}`));
    }
    rows.push(layerRow(el, i));
  }
  if (!rows.length) rows.push(h('p.empty', {}, 'Everything you add to the canvas is listed here.'));
  const top = layerList.scrollTop;
  layerList.replaceChildren(...rows);
  layerList.scrollTop = top;
}

function layerRow(el, index) {
  const flag = (key, on, off, label) => iconButton(el[key] ? on : off, label, (e) => {
    e.stopPropagation();
    edit(() => { el[key] = !el[key]; });
  }, { className: `icon-button${el[key] ? ' on' : ''}` });
  const item = el.src && library.byPath.get(el.src);
  const row = h(`div.layer${el.hidden ? '.is-hidden' : ''}${el.group ? '.grouped' : ''}`, {
    role: 'option', 'aria-selected': store.selection.has(el.id), draggable: true, tabIndex: 0,
    onclick: (e) => {
      if (e.shiftKey && lastLayer) {
        const ids = [...layerList.querySelectorAll('.layer')].map((r) => r.dataset.id);
        const [a, b] = [ids.indexOf(lastLayer), ids.indexOf(el.id)].sort((x, y) => x - y);
        select(ids.slice(Math.max(0, a), b + 1));
      } else {
        select([el.id], { toggle: e.metaKey || e.ctrlKey });
        lastLayer = el.id;
        if (slideOf(store.project, el) !== currentSlide()) showSlide(slideOf(store.project, el));
      }
    },
    ondblclick: () => rename(el, row),
    onkeydown: (e) => {
      if (e.key === 'Enter') rename(el, row);
      else if (e.key === ' ') row.click();
      else return;
      e.preventDefault();
      e.stopPropagation();
    },
    ondragstart: (e) => {
      e.dataTransfer.setData('application/x-openscroll-layer', el.id);
      e.dataTransfer.effectAllowed = 'move';
    },
    ondragover: (e) => {
      if (!e.dataTransfer.types.includes('application/x-openscroll-layer')) return;
      e.preventDefault();
      const r = row.getBoundingClientRect();
      row.dataset.drop = e.clientY < r.top + r.height / 2 ? 'above' : 'below';
    },
    ondragleave: () => delete row.dataset.drop,
    ondrop: (e) => {
      const id = e.dataTransfer.getData('application/x-openscroll-layer');
      const above = row.dataset.drop === 'above';
      delete row.dataset.drop;
      if (!id || id === el.id) return;
      edit((p) => {
        const moved = p.elements.splice(p.elements.findIndex((x) => x.id === id), 1)[0];
        p.elements.splice(p.elements.indexOf(el) + (above ? 1 : 0), 0, moved);
      });
    },
  },
  item?.ready ? h('img', { src: mediaUrl(item, 'thumb'), alt: '', draggable: false }) : h('span.kind', {}, el.emoji ?? icon({ text: 'text', shape: 'shapes' }[el.type] ?? 'media')),
  h('span.name', {}, nameOf(el)),
  flag('hidden', 'hidden', 'eye', el.hidden ? 'Show' : 'Hide'),
  flag('lock', 'lock', 'unlock', el.lock ? 'Unlock' : 'Lock'));
  row.dataset.id = el.id;
  row.dataset.index = index;
  return row;
}

function rename(el, row) {
  const input = h('input.text', { type: 'text', value: nameOf(el), 'aria-label': 'Layer name' });
  let cancelled = false;
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') cancelled = true;
    if (e.key === 'Escape' || e.key === 'Enter') input.blur();
  };
  input.onblur = () => {
    const value = input.value.trim();
    input.remove();
    if (!cancelled && value && value !== nameOf(el)) el.name = value;
    commit();
    renderLayers();
  };
  row.querySelector('.name').replaceChildren(input);
  row.draggable = false;
  input.select();
}
