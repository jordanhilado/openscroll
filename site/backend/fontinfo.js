// SPDX-License-Identifier: MIT OR Apache-2.0
// Hosted build only: reads a font's family, weight and style from its tables,
// as src/fonts.rs does on the desktop.

const text = (bytes, utf16) => {
  if (!utf16) return new TextDecoder('macintosh').decode(bytes);
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
  return out;
};

/** { family, weight, italic } of a .ttf or .otf, or null if it isn't one. */
export function describeFont(buffer) {
  try {
    const view = new DataView(buffer);
    let base = 0;
    if (view.getUint32(0) === 0x74746366) base = view.getUint32(12); // a collection: its first font
    if (![0x00010000, 0x4f54544f, 0x74727565].includes(view.getUint32(base))) return null;
    const tables = new Map();
    for (let i = 0; i < view.getUint16(base + 4); i++) {
      const at = base + 12 + i * 16;
      tables.set(String.fromCharCode(...new Uint8Array(buffer, at, 4)), view.getUint32(at + 8));
    }
    const name = tables.get('name');
    if (name === undefined) return null;
    const strings = name + view.getUint16(name + 4);
    let best = null;
    for (let i = 0; i < view.getUint16(name + 2); i++) {
      const at = name + 6 + i * 12;
      const [platform, language, id] = [view.getUint16(at), view.getUint16(at + 4), view.getUint16(at + 6)];
      if (id !== 1 && id !== 16) continue;
      const utf16 = platform === 0 || platform === 3;
      if (!utf16 && platform !== 1) continue;
      // The typographic family wins over the legacy one, English over other languages.
      const rank = (id === 16 ? 4 : 0) + (utf16 ? 2 : 0) + (language === 0x409 || language === 0 ? 1 : 0);
      if (best && best.rank >= rank) continue;
      const value = text(new Uint8Array(buffer, strings + view.getUint16(at + 10), view.getUint16(at + 8)), utf16).trim();
      if (value) best = { rank, value };
    }
    if (!best) return null;
    const os2 = tables.get('OS/2');
    const head = tables.get('head');
    return {
      family: best.value,
      weight: os2 === undefined ? 400 : view.getUint16(os2 + 4),
      italic: os2 === undefined ? !!(head !== undefined && view.getUint16(head + 44) & 2) : !!(view.getUint16(os2 + 62) & 0x201),
    };
  } catch {
    return null; // cut off or damaged
  }
}
