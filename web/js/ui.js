// SPDX-License-Identifier: MIT OR Apache-2.0
// Small DOM helpers and controls.

import { icon } from './icons.js';

/** h('div.name', { title: 'x', onclick: f }, ...children) */
export function h(tag, props = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'style') Object.assign(el.style, v);
    else if (k === 'data') Object.assign(el.dataset, v);
    else if (k.startsWith('on') || k in el) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export const iconButton = (name, title, onclick, props = {}) =>
  h('button.icon-button', { type: 'button', title, 'aria-label': title, onclick, ...props }, icon(name));

export const button = (label, onclick, props = {}) => h('button.button', { type: 'button', onclick, ...props }, label);

// --------------------------------------------------------------- controls
//
// Every control returns an element with a sync() that re-reads its value.
// `get` returns undefined for "mixed". `set` is called live, `done` once at
// the end of an interaction, which is when an undo step is recorded.

const fmt = (v) => String(Math.round(v * 100) / 100);

export function slider({ label, min, max, step = 1, get, set, done, reset }) {
  const range = h('input', { type: 'range', min, max, step, 'aria-label': label });
  const number = h('input.number', { type: 'text', inputMode: 'decimal', 'aria-label': `${label} value` });
  const el = h('div.field.slider', {}, h('span.label', { title: reset === undefined ? null : 'Double-click to reset' }, label), range, number);
  const apply = (v) => {
    set(v);
    el.sync();
  };
  range.oninput = () => apply(Number(range.value));
  range.onchange = () => done();
  numberInput(number, { get, set: apply, done, step, min });
  el.firstChild.ondblclick = () => {
    if (reset === undefined) return;
    apply(reset);
    done();
  };
  el.sync = () => {
    const v = get();
    range.value = v ?? min;
    range.style.setProperty('--fill', `${(100 * ((v ?? min) - min)) / (max - min)}%`);
    if (document.activeElement !== number) number.value = v === undefined ? '–' : fmt(v);
  };
  el.sync();
  return el;
}

/** Typing, arrow keys, and simple sums such as "540+20". */
function numberInput(input, { get, set, done, step = 1, min = -Infinity }) {
  const parse = () => {
    const m = input.value.replace(',', '.').match(/^\s*(-?[\d.]+)\s*(?:([-+*/])\s*([\d.]+))?/);
    if (!m) return NaN;
    const [a, b] = [Number(m[1]), Number(m[3])];
    return { '+': a + b, '-': a - b, '*': a * b, '/': a / b }[m[2]] ?? a;
  };
  input.onfocus = () => input.select();
  input.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') {
      if (e.key === 'Escape') input.value = fmt(get() ?? 0);
      input.blur();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const v = Math.max(min, (get() ?? 0) + (e.key === 'ArrowUp' ? 1 : -1) * step * (e.shiftKey ? 10 : 1));
      set(v);
      input.value = fmt(v);
      done();
    }
    e.stopPropagation();
  };
  input.onblur = () => {
    const v = Math.max(min, parse());
    if (Number.isFinite(v) && fmt(v) !== fmt(get() ?? NaN)) {
      set(v);
      done();
    }
    input.value = get() === undefined ? '–' : fmt(get());
  };
}

export function number({ label, get, set, done, step, min, suffix }) {
  const input = h('input.number', { type: 'text', inputMode: 'decimal', 'aria-label': label });
  const el = h('label.field.compact', {}, h('span.label', {}, label), input, suffix && h('span.suffix', {}, suffix));
  numberInput(input, { get, set, done, step, min });
  el.sync = () => {
    if (document.activeElement !== input) input.value = get() === undefined ? '–' : fmt(get());
  };
  el.sync();
  return el;
}

export function select({ label, options, get, set }) {
  const input = h('select', { 'aria-label': label, onchange: () => set(input.value) });
  const el = h('label.field', {}, h('span.label', {}, label), input);
  el.setOptions = (groups) => {
    input.replaceChildren(...groups.map((o) => (o.options
      ? h('optgroup', { label: o.label }, o.options.map((v) => h('option', { value: v }, v)))
      : h('option', { value: o[0] }, o[1]))));
    el.sync();
  };
  el.sync = () => {
    const v = get();
    if (v !== undefined && ![...input.options].some((o) => o.value === String(v))) input.prepend(h('option', { value: v }, v));
    input.value = v ?? '';
  };
  el.setOptions(options);
  return el;
}

export function color({ label, get, set, done }) {
  const input = h('input', { type: 'color', 'aria-label': label });
  const hex = h('input.hex', { type: 'text', spellcheck: false, 'aria-label': `${label} hex value` });
  const el = h('div.field.color', {}, h('span.label', {}, label), input, hex);
  input.oninput = () => {
    set(input.value);
    el.sync();
  };
  input.onchange = () => done();
  hex.onfocus = () => hex.select();
  hex.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') hex.blur();
  };
  hex.onblur = () => {
    let v = hex.value.trim().replace(/^#?/, '#').toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(v)) v = `#${[...v.slice(1)].map((c) => c + c).join('')}`;
    if (/^#[0-9a-f]{6}$/.test(v) && v !== get()) {
      set(v);
      done();
    }
    el.sync(true);
  };
  el.sync = (force) => {
    const v = get();
    input.value = v ?? '#888888';
    if (force || document.activeElement !== hex) hex.value = v ?? 'Mixed';
  };
  el.sync();
  return el;
}

/** One-of-many buttons. Options are [value, label or icon element, title]. */
export function segmented({ label, options, get, set }) {
  const buttons = options.map(([value, content, title]) =>
    h('button', { type: 'button', title, 'aria-label': title, onclick: () => set(value), data: { value } }, content));
  const el = h('div.field', {}, label && h('span.label', {}, label), h('div.segmented', { role: 'group', 'aria-label': label }, buttons));
  el.sync = () => buttons.forEach((b, i) => b.setAttribute('aria-pressed', options[i][0] === get()));
  el.sync();
  return el;
}

export function toggle({ label, get, set }) {
  const input = h('input', { type: 'checkbox', role: 'switch', onchange: () => set(input.checked) });
  const el = h('label.field.toggle', {}, h('span.label', {}, label), input);
  el.sync = () => {
    const v = get();
    input.checked = !!v;
    input.indeterminate = v === undefined;
  };
  el.sync();
  return el;
}

// ---------------------------------------------------------------- overlays

export function toast(message, { error = false, action, actionLabel } = {}) {
  const el = h(`div.toast${error ? '.error' : ''}`, {}, h('span', {}, message),
    action && button(actionLabel, () => {
      el.remove();
      action();
    }));
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), error ? 9000 : 4500);
}

export const report = (e) => toast(e.message ?? String(e), { error: true });

/** A dropdown. Items are [label, action, { key, danger, checked, disabled }] or null for a line. */
export function menu(anchor, items) {
  document.querySelector('.menu')?.remove();
  const el = h('div.menu', { role: 'menu' }, items.map((item) => {
    if (!item) return h('hr');
    const [label, action, { key, danger, checked, disabled } = {}] = item;
    return h(`button${danger ? '.danger' : ''}`, {
      type: 'button', disabled, role: checked === undefined ? 'menuitem' : 'menuitemcheckbox', 'aria-checked': checked,
      onclick: () => {
        close();
        action();
      },
    }, h('span', {}, label), key && h('kbd', {}, key));
  }));
  const close = () => {
    el.remove();
    removeEventListener('pointerdown', outside, true);
    removeEventListener('keydown', keys, true);
  };
  const outside = (e) => !el.contains(e.target) && close();
  const keys = (e) => {
    const all = [...el.querySelectorAll('button:not(:disabled)')];
    const at = all.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      close();
      if (anchor.focus) anchor.focus();
    } else if (e.key === 'ArrowDown') all[(at + 1) % all.length]?.focus();
    else if (e.key === 'ArrowUp') all.at(at <= 0 ? -1 : at - 1)?.focus();
    else if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Tab') return;
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.body.append(el);
  const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const { width, height } = el.getBoundingClientRect();
  el.style.left = `${Math.max(8, Math.min(r.left, innerWidth - width - 8))}px`;
  el.style.top = `${r.bottom + 4 + height > innerHeight ? Math.max(8, r.top - height - 4) : r.bottom + 4}px`;
  setTimeout(() => addEventListener('pointerdown', outside, true));
  addEventListener('keydown', keys, true);
  el.querySelector('button')?.focus({ preventScroll: true });
}

export function dialog(title, body, { className = '', onClose } = {}) {
  const el = h(`dialog${className && `.${className}`}`, { 'aria-label': title },
    h('header', {}, h('h2', {}, title), iconButton('close', 'Close', () => el.close())), body);
  el.addEventListener('keydown', (e) => e.stopPropagation());
  el.addEventListener('close', () => {
    el.remove();
    onClose?.();
  });
  document.body.append(el);
  el.showModal();
  return el;
}

/** Asks for a name. Resolves to the trimmed text, or null if cancelled. */
export function ask(title, value = '', { ok = 'Save', hint, extra } = {}) {
  return new Promise((resolve) => {
    let answer = null;
    const input = h('input.text', { type: 'text', value, maxLength: 80, 'aria-label': title });
    const form = h('form', {
      onsubmit: (e) => {
        e.preventDefault();
        answer = input.value.trim() || null;
        if (answer) box.close();
      },
    }, input, hint && h('p.hint', {}, hint), extra, h('div.actions', {}, button('Cancel', () => box.close()), h('button.button.primary', { type: 'submit' }, ok)));
    const box = dialog(title, form, { onClose: () => resolve(answer) });
    input.select();
  });
}

export function confirmDialog(title, message, ok) {
  return new Promise((resolve) => {
    let answer = false;
    const yes = button(ok, () => {
      answer = true;
      box.close();
    }, { className: 'button primary' });
    const box = dialog(title, h('div', {}, h('p', {}, message), h('div.actions', {}, button('Cancel', () => box.close()), yes)),
      { onClose: () => resolve(answer) });
    yes.focus();
  });
}

export const isMac = /mac|iphone|ipad/i.test(navigator.userAgentData?.platform ?? navigator.platform);
export const keys = (s) => (isMac ? s.replace('Mod+', '⌘').replace('Shift+', '⇧').replace('Alt+', '⌥') : s.replace('Mod', 'Ctrl'));
export const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
