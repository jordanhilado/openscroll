// SPDX-License-Identifier: MIT OR Apache-2.0
// Hosted build only: sound for video slides. ffmpeg's `atempo` changes the
// speed of a clip's sound without changing its pitch; this does the same.

/**
 * Plays `channels` (Float32Arrays of equal length) `speed` times as fast at the
 * same pitch. Short windows of the original are laid over each other, each one
 * taken from where it continues the previous one most smoothly (WSOLA).
 */
export function stretch(channels, rate, speed) {
  const length = channels[0].length;
  const out = Math.max(1, Math.round(length / speed));
  if (Math.abs(speed - 1) < 1e-3) return channels;
  const size = 2 * Math.round(rate * 0.02);
  if (length < size * 2) return channels.map((c) => resample(c, out));
  const hop = size / 2;
  const reach = Math.round(rate * 0.008);
  const window = Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / size));
  const mono = new Float32Array(length);
  for (const c of channels) for (let i = 0; i < length; i++) mono[i] += c[i] / channels.length;

  const result = channels.map(() => new Float32Array(out + size));
  const last = length - size;
  let previous = 0;
  for (let m = 0; m * hop < out; m++) {
    const ideal = Math.min(last, Math.round(m * hop * speed));
    let at = ideal;
    const natural = previous + hop;
    if (m > 0 && natural <= last) {
      let best = -Infinity;
      for (let d = -reach; d <= reach; d += 2) {
        const p = ideal + d;
        if (p < 0 || p > last) continue;
        let sum = 0;
        for (let j = 0; j < size; j += 4) sum += mono[p + j] * mono[natural + j];
        if (sum > best) [best, at] = [sum, p];
      }
    }
    for (let c = 0; c < channels.length; c++) {
      const [from, to] = [channels[c], result[c]];
      // The very first half has nothing before it to fade from.
      for (let j = 0; j < size; j++) to[m * hop + j] += from[at + j] * (m === 0 && j < hop ? 1 : window[j]);
    }
    previous = at;
  }
  return result.map((c) => c.subarray(0, out));
}

function resample(samples, length) {
  const out = new Float32Array(length);
  const k = (samples.length - 1) / Math.max(1, length - 1);
  for (let i = 0; i < length; i++) {
    const x = i * k;
    const a = Math.floor(x);
    out[i] = samples[a] + (samples[Math.min(samples.length - 1, a + 1)] - samples[a]) * (x - a);
  }
  return out;
}

/** Turns the whole mix down if it would clip, as ffmpeg's limiter keeps it under 0.97. */
export function limit(channels, ceiling = 0.97) {
  let peak = 0;
  for (const c of channels) for (let i = 0; i < c.length; i++) peak = Math.max(peak, Math.abs(c[i]));
  if (peak <= ceiling) return;
  for (const c of channels) for (let i = 0; i < c.length; i++) c[i] *= ceiling / peak;
}
