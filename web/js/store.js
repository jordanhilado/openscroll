// SPDX-License-Identifier: MIT OR Apache-2.0
// Editor state: the open project, the selection, undo history and autosave.

import { api } from './api.js';
import { normalize } from './model.js';

const MAX_HISTORY = 1000;

export const store = {
  project: null,
  name: '',
  selection: new Set(),
  saved: 'saved', // saved, pending, saving or error
  error: '',
};

let history = [];
let at = -1;
let selections = [];
const listeners = { change: new Set(), selection: new Set(), saved: new Set(), open: new Set(), draw: new Set() };

export const on = (event, f) => listeners[event].add(f);
const emit = (event) => listeners[event].forEach((f) => f());

export function open(name, data) {
  store.project = normalize(data);
  store.name = name;
  store.selection = new Set();
  history = [JSON.stringify(store.project)];
  selections = [[]];
  at = 0;
  setSaved('saved');
  emit('open');
  emit('selection');
  emit('change');
}

/** Announces a change that isn't finished yet, such as a drag in progress. */
export const touch = () => emit('change');

/** Asks for a repaint when only the view changed. */
export const redraw = () => emit('draw');

/** Records the current state as one undo step and schedules a save. */
export function commit() {
  const now = JSON.stringify(store.project);
  if (now !== history[at]) {
    history.length = at + 1;
    selections.length = at + 1;
    history.push(now);
    selections.push([...store.selection]);
    if (history.length > MAX_HISTORY) {
      history.shift();
      selections.shift();
    }
    at = history.length - 1;
    scheduleSave();
  }
  emit('change');
}

/** Changes the project and records it in one go. */
export function edit(f) {
  f(store.project);
  commit();
}

/** Throws away uncommitted changes. */
export function revert() {
  restore(at);
}

function restore(index) {
  at = index;
  store.project = JSON.parse(history[at]);
  const ids = new Set(store.project.elements.map((e) => e.id));
  store.selection = new Set([...store.selection].filter((id) => ids.has(id)));
  if (!store.selection.size) store.selection = new Set(selections[at].filter((id) => ids.has(id)));
  emit('selection');
  emit('change');
}

export const canUndo = () => at > 0;
export const canRedo = () => at < history.length - 1;

export function undo() {
  if (!canUndo()) return;
  restore(at - 1);
  scheduleSave();
}

export function redo() {
  if (!canRedo()) return;
  restore(at + 1);
  scheduleSave();
}

// --------------------------------------------------------------- selection

export const selected = () => store.project.elements.filter((e) => store.selection.has(e.id));
export const only = () => (store.selection.size === 1 ? selected()[0] : undefined);

/** Selects elements, always together with the rest of their groups. */
export function select(ids, { add = false, toggle = false, single = false } = {}) {
  const elements = store.project.elements;
  const groups = new Set(elements.filter((e) => e.group && ids.includes(e.id)).map((e) => e.group));
  const all = single ? ids : elements.filter((e) => ids.includes(e.id) || groups.has(e.group)).map((e) => e.id);
  const next = new Set(add || toggle ? store.selection : []);
  const remove = toggle && all.every((id) => next.has(id));
  for (const id of all) remove ? next.delete(id) : next.add(id);
  if (next.size === store.selection.size && [...next].every((id) => store.selection.has(id))) return;
  store.selection = next;
  emit('selection');
}

// ------------------------------------------------------------------ saving

let timer;
let saving = Promise.resolve();

function setSaved(state, error = '') {
  store.saved = state;
  store.error = error;
  emit('saved');
}

function scheduleSave() {
  setSaved('pending');
  clearTimeout(timer);
  timer = setTimeout(save, 700);
}

/** Saves now. Saves never overlap, so an older state can't win. */
export function save() {
  clearTimeout(timer);
  saving = saving.then(async () => {
    if (store.saved === 'saved') return;
    const state = history[at];
    const { name } = store;
    setSaved('saving');
    try {
      await api.projects.save(name, JSON.parse(state));
      if (store.name === name) setSaved(history[at] === state ? 'saved' : 'pending');
    } catch (e) {
      setSaved('error', e.message);
      timer = setTimeout(save, 5000);
    }
  });
  return saving;
}

export function flushOnExit() {
  addEventListener('beforeunload', (e) => {
    if (store.saved === 'saved') return;
    save();
    e.preventDefault();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && store.saved === 'pending') save();
  });
}
