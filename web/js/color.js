// SPDX-License-Identifier: MIT OR Apache-2.0
// Colour adjustments.
//
// All per-pixel adjustments collapse into one 3D lookup table. The editor
// applies it in a shader, photo export uses that same shader and video export
// hands the identical table to ffmpeg, so every path gives the same colours.
// Vignette and grain depend on position and are drawn as overlays instead.

const { pow, min, max } = Math;
const unit = (v) => min(1, max(0, v));
const mix = (a, b, t) => a + (b - a) * t;
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

export const SLIDERS = [
  ['brightness', 'Brightness', -100],
  ['contrast', 'Contrast', -100],
  ['saturation', 'Saturation', -100],
  ['warmth', 'Warmth', -100],
  ['fade', 'Fade', 0],
  ['grain', 'Grain', 0],
  ['vignette', 'Vignette', 0],
];

// Looks are ordinary adjustments plus a tint for shadows and highlights.
export const PRESETS = {
  none: { label: 'Original' },
  golden: { label: 'Golden', warmth: 34, contrast: 8, saturation: 6, fade: 10, shadows: [0.02, 0, -0.02], highlights: [0.03, 0.015, -0.03] },
  coast: { label: 'Coast', warmth: -14, contrast: 12, saturation: -8, fade: 14, shadows: [-0.02, 0.01, 0.04], highlights: [0.02, 0.01, -0.01] },
  dusk: { label: 'Dusk', warmth: 10, contrast: 16, saturation: -14, fade: 8, shadows: [0.02, -0.01, 0.05], highlights: [0.04, 0, -0.01] },
  slide: { label: 'Slide film', warmth: 6, contrast: 34, saturation: 24, fade: 0, shadows: [0, 0, 0.01], highlights: [0.01, 0.01, 0] },
  washed: { label: 'Washed', warmth: 8, contrast: -18, saturation: -22, fade: 36, shadows: [0.01, 0.01, 0.01], highlights: [0.01, 0.01, 0] },
  silver: { label: 'Silver', contrast: 14, saturation: -100, fade: 14 },
  noir: { label: 'Noir', brightness: -8, contrast: 58, saturation: -100 },
};

function tone(rgb, a) {
  let [r, g, b] = rgb;
  const warmth = (a.warmth ?? 0) / 100;
  if (warmth) {
    r *= 1 + 0.16 * warmth;
    g *= 1 + 0.02 * warmth;
    b *= 1 - 0.2 * warmth;
  }
  const gamma = pow(2, -(a.brightness ?? 0) / 100);
  const contrast = (a.contrast ?? 0) / 100;
  const curve = (v) => {
    v = pow(unit(v), gamma);
    return contrast > 0 ? mix(v, v * v * (3 - 2 * v), contrast * 1.4) : mix(v, 0.5, -contrast * 0.6);
  };
  [r, g, b] = [curve(r), curve(g), curve(b)];
  const saturation = 1 + (a.saturation ?? 0) / 100;
  const y = luma(r, g, b);
  [r, g, b] = [r, g, b].map((v) => unit(mix(y, v, saturation)));
  if (a.shadows) {
    const l = luma(r, g, b);
    [r, g, b] = [r, g, b].map((v, i) => v + a.shadows[i] * (1 - l) + a.highlights[i] * l);
  }
  const fade = (a.fade ?? 0) / 100;
  return [r, g, b].map((v) => unit(mix(v, 0.16 + v * 0.74, fade)));
}

export function adjustColor(rgb, adjust) {
  const look = PRESETS[adjust.preset];
  if (look && adjust.preset !== 'none') {
    const t = (adjust.amount ?? 100) / 100;
    rgb = tone(rgb, look).map((v, i) => mix(rgb[i], v, t));
  }
  return tone(rgb, adjust.bw ? { ...adjust, saturation: -100 } : adjust);
}

/** Identifies the table; empty when colours stay as they are. */
export function lutKey(adjust) {
  const keys = ['brightness', 'contrast', 'saturation', 'warmth', 'fade'];
  const look = adjust.preset && adjust.preset !== 'none' && adjust.amount !== 0;
  if (!look && !adjust.bw && keys.every((k) => !adjust[k])) return '';
  return [look ? adjust.preset : '', look ? adjust.amount ?? 100 : '', adjust.bw ? 1 : 0, ...keys.map((k) => adjust[k] ?? 0)].join();
}

export const LUT_SIZE = 33;

/** RGBA floats, red changing fastest: the layout of both WebGL and .cube files. */
export function makeLut(adjust) {
  const n = LUT_SIZE;
  const out = new Float32Array(n * n * n * 4);
  let i = 0;
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        out.set(adjustColor([r / (n - 1), g / (n - 1), b / (n - 1)], adjust), i);
        out[i + 3] = 1;
        i += 4;
      }
    }
  }
  return out;
}

export function cubeFile(adjust) {
  const lut = makeLut(adjust);
  const lines = [`LUT_3D_SIZE ${LUT_SIZE}`];
  for (let i = 0; i < lut.length; i += 4) {
    lines.push(`${lut[i].toFixed(6)} ${lut[i + 1].toFixed(6)} ${lut[i + 2].toFixed(6)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** The shader's trilinear lookup in plain JS, for browsers without WebGL 2. */
export function applyLutToPixels(data, lut) {
  const n = LUT_SIZE;
  const at = (r, g, b, c) => lut[(b * n * n + g * n + r) * 4 + c];
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [0, 1, 2].map((c) => (data[i + c] / 255) * (n - 1));
    const [r0, g0, b0] = [r | 0, g | 0, b | 0];
    const [r1, g1, b1] = [min(r0 + 1, n - 1), min(g0 + 1, n - 1), min(b0 + 1, n - 1)];
    for (let c = 0; c < 3; c++) {
      const low = mix(mix(at(r0, g0, b0, c), at(r1, g0, b0, c), r - r0), mix(at(r0, g1, b0, c), at(r1, g1, b0, c), r - r0), g - g0);
      const high = mix(mix(at(r0, g0, b1, c), at(r1, g0, b1, c), r - r0), mix(at(r0, g1, b1, c), at(r1, g1, b1, c), r - r0), g - g0);
      data[i + c] = mix(low, high, b - b0) * 255 + 0.5;
    }
  }
}
