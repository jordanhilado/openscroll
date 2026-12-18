// SPDX-License-Identifier: MIT OR Apache-2.0
// Bundled, installed and user-added fonts.

import { api } from './api.js';
import { forgetMeasurements } from './richtext.js';

export const BUNDLED = ['Inter', 'Anton', 'Instrument Serif', 'DSEG7 Modern'];
export const fonts = { user: [], system: null };

let onChange = () => {};
export const setOnFontsChange = (f) => { onChange = f; };

function changed() {
  forgetMeasurements();
  onChange();
}

export async function loadFonts() {
  document.fonts.addEventListener('loadingdone', changed);
  await Promise.all([
    ...['400 20px Inter', 'italic 400 20px Inter', '20px Anton', '20px "Instrument Serif"', 'italic 20px "Instrument Serif"', ...['300', '400', '700'].flatMap((w) => [`${w} 20px "DSEG7 Modern"`, `italic ${w} 20px "DSEG7 Modern"`])]
      .map((f) => document.fonts.load(f)),
    loadUserFonts().catch(() => {}),
  ]);
  changed();
}

async function loadUserFonts() {
  const list = await api.fonts.user();
  await Promise.allSettled(list.map(register));
  fonts.user = [...new Set(list.map((f) => f.family))];
}

async function register(font) {
  const face = new FontFace(font.family, `url("/api/fonts/file/${encodeURIComponent(font.file)}")`, {
    weight: String(font.weight), style: font.italic ? 'italic' : 'normal',
  });
  document.fonts.add(await face.load());
}

export async function addFont(file) {
  const font = await api.fonts.add(file);
  await register(font);
  fonts.user = [...new Set([...fonts.user, font.family])];
  changed();
  return font.family;
}

/** Installed fonts are listed on first use; scanning them takes a moment. */
export async function systemFonts() {
  fonts.system ??= (await api.fonts.system()).filter((f) => !BUNDLED.includes(f));
  return fonts.system;
}
