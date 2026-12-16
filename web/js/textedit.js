// SPDX-License-Identifier: MIT OR Apache-2.0
// Typing directly on the canvas.
//
// An invisible <textarea> has the focus and does what browsers do well: input
// methods, emoji, word jumps, the clipboard. Its changes are applied to the
// styled runs, and its selection is drawn on the canvas by us.

import { plainText } from './model.js';
import { toLocal } from './geometry.js';
import { caretAt, fitTextBox, layout, positionAt, replaceText, selectionRects, styleAll, styleAt, styleRange } from './richtext.js';
import { commit, only, redo, redraw, select, store, touch, undo } from './store.js';
import { h } from './ui.js';

const area = h('textarea.text-input', { spellcheck: false, autocapitalize: 'off', 'aria-label': 'Text on canvas' });
let id = null;
let anchor = 0;
let caretStyle = null;
let typing;
let blinkStart = 0;
let column = null;

export const editing = () => (id ? store.project.elements.find((e) => e.id === id) : undefined);
export const mountTextEditor = (parent) => parent.append(area);

export function startEditing(el, point) {
  if (el.lock) return;
  if (id) stopEditing();
  id = el.id;
  select([id], { single: true });
  area.value = plainText(el);
  area.focus({ preventScroll: true });
  if (point) area.setSelectionRange(...Array(2).fill(positionFor(el, point)));
  else area.select();
  changedSelection();
}

export function stopEditing() {
  const el = editing();
  clearTimeout(typing);
  id = null;
  caretStyle = null;
  area.blur();
  if (el && !plainText(el).trim()) {
    store.project.elements = store.project.elements.filter((e) => e !== el);
    select([]);
  }
  commit();
}

function changedSelection() {
  blinkStart = performance.now();
  touch();
}

function positionFor(el, point) {
  const p = toLocal(el, point);
  return positionAt(layout(el), p.x + el.w / 2, p.y + el.h / 2);
}

// ------------------------------------------------------------------ pointer

export function textPointerDown(point, { shift, clicks }) {
  const el = editing();
  const pos = positionFor(el, point);
  if (clicks === 2) {
    const text = area.value;
    const left = text.slice(0, pos).search(/[\p{L}\p{N}_'’]*$/u);
    const right = pos + text.slice(pos).match(/^[\p{L}\p{N}_'’]*/u)[0].length;
    area.setSelectionRange(left, right);
  } else if (clicks > 2) {
    area.select();
  } else if (shift) {
    textPointerMove(point);
  } else {
    anchor = pos;
    area.setSelectionRange(pos, pos);
  }
  caretStyle = null;
  column = null;
  changedSelection();
}

export function textPointerMove(point) {
  const pos = positionFor(editing(), point);
  area.setSelectionRange(Math.min(anchor, pos), Math.max(anchor, pos), pos < anchor ? 'backward' : 'forward');
  changedSelection();
}

export const focusTextEditor = () => id && area.focus({ preventScroll: true });

// ----------------------------------------------------------------- keyboard

area.addEventListener('input', () => {
  const el = editing();
  if (!el) return;
  el.runs = replaceText(el.runs, area.value, caretStyle);
  caretStyle = null;
  fitTextBox(el);
  changedSelection();
  clearTimeout(typing);
  typing = setTimeout(commit, 500);
});

const history = (step) => {
  clearTimeout(typing);
  commit();
  step();
  const el = editing();
  if (!el) {
    id = null;
    return;
  }
  area.value = plainText(el);
  changedSelection();
};

area.addEventListener('keydown', (e) => {
  e.stopPropagation();
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  if (e.isComposing) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    stopEditing();
  } else if (mod && key === 'z') {
    e.preventDefault();
    history(e.shiftKey ? redo : undo);
  } else if (mod && key === 'y') {
    e.preventDefault();
    history(redo);
  } else if (mod && (key === 'b' || key === 'i')) {
    e.preventDefault();
    const now = textStyle(editing());
    applyTextStyle(key === 'b' ? { weight: now.weight >= 700 ? 400 : 700 } : { italic: !now.italic });
    commit();
  } else if (mod && key === 's') {
    e.preventDefault();
    commit();
  } else if (['ArrowUp', 'ArrowDown'].includes(e.key) && !e.altKey) {
    e.preventDefault();
    moveVertically(e.key === 'ArrowUp' ? -1 : 1, e.shiftKey, mod);
    return;
  }
  column = null;
});

function moveVertically(step, extend, toEnd) {
  const l = layout(editing());
  const backward = area.selectionDirection === 'backward';
  const head = backward ? area.selectionStart : area.selectionEnd;
  const fixed = backward ? area.selectionEnd : area.selectionStart;
  const caret = caretAt(l, head);
  column ??= caret.x;
  const target = caret.line + step;
  let pos;
  if (toEnd || target < 0 || target >= l.lines.length) pos = step < 0 ? 0 : l.length;
  else pos = positionAt(l, column, l.lines[target].y + l.lines[target].h / 2);
  if (extend) area.setSelectionRange(Math.min(fixed, pos), Math.max(fixed, pos), pos < fixed ? 'backward' : 'forward');
  else area.setSelectionRange(pos, pos);
  changedSelection();
}

document.addEventListener('selectionchange', () => {
  if (id && document.activeElement === area) changedSelection();
});

// ------------------------------------------------------------------ styling

const range = () => [area.selectionStart, area.selectionEnd];

/** The style shown in the inspector: of the selected range, or of the whole text. */
export function textStyle(el) {
  if (el && el.id === id) return { ...styleAt(el, ...range()), ...caretStyle };
  return styleAt(el, 0, Infinity);
}

/** Styles the selected range while editing, otherwise every selected text. */
export function applyTextStyle(patch) {
  const el = editing();
  if (el) {
    const [from, to] = range();
    if (from === to && plainText(el)) caretStyle = { ...caretStyle, ...patch };
    else if (from === 0 && to === plainText(el).length) styleAll(el, patch);
    else el.runs = styleRange(el.runs, el.style, from, to, patch);
    fitTextBox(el);
  } else {
    for (const t of store.project.elements) {
      if (!store.selection.has(t.id) || t.type !== 'text') continue;
      styleAll(t, patch);
      fitTextBox(t);
    }
  }
  touch();
}

// ------------------------------------------------------------------ drawing

/** Draws the selection and caret. Expects the origin at the element's centre. */
export function drawTextCursor(ctx, el, px) {
  const [from, to] = range();
  const l = layout(el);
  ctx.translate(-el.w / 2, -el.h / 2);
  if (from !== to) {
    ctx.fillStyle = 'rgba(64, 140, 255, 0.4)';
    for (const r of selectionRects(l, from, to)) ctx.fillRect(r.x, r.y, r.w, r.h);
  } else if ((performance.now() - blinkStart) % 1060 < 530) {
    const c = caretAt(l, from);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(c.x - 2 * px, c.top, 4 * px, c.bottom - c.top);
    ctx.fillStyle = '#1d6cf0';
    ctx.fillRect(c.x - px, c.top, 2 * px, c.bottom - c.top);
  }
}

setInterval(() => id && redraw(), 530);
export const editSelectedText = () => only()?.type === 'text' && startEditing(only());
