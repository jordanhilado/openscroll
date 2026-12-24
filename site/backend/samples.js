// SPDX-License-Identifier: MIT OR Apache-2.0
// Hosted build only: a few drawn landscapes, for trying the editor without
// photos at hand. Nothing is downloaded.

const SCENES = [
  ['Dawn', ['#2d3f6b', '#c98b7d', '#f6d3a1'], ['#7a5a78', '#5c4468', '#402f54', '#2a2140'], 0.34, 0.42],
  ['Noon', ['#2f7fb5', '#8cc4dc', '#f3e6c4'], ['#c98d5c', '#a8683f', '#7c4a30', '#4f3024'], 0.5, 0.3],
  ['Dusk', ['#3a1d3f', '#b0405a', '#f0975e'], ['#7d2f4c', '#5c2340', '#3d1a33', '#261126'], 0.7, 0.46],
  ['Mist', ['#aab4bf', '#d6d9da', '#f2ede3'], ['#9aa3ab', '#7b858f', '#5d6770', '#434b54'], 0.3, 0.52],
  ['Pines', ['#bcd6c6', '#e4ecd2', '#f8f2d8'], ['#7fa78a', '#5a8a6c', '#3d6b53', '#274a3b'], 0.62, 0.36],
  ['Night', ['#0f1b33', '#1f4a6e', '#6fa3b3'], ['#2c5a6a', '#1f4353', '#16303e', '#0e2029'], 0.44, 0.34],
];

function draw(ctx, w, h, [, sky, hills, sunX, sunY], seed) {
  const g = ctx.createLinearGradient(0, 0, 0, h * 0.8);
  sky.forEach((c, i) => g.addColorStop(i / (sky.length - 1), c));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  const [x, y, r] = [sunX * w, sunY * h, w * 0.055];
  const glow = ctx.createRadialGradient(x, y, r * 0.6, x, y, r * 7);
  glow.addColorStop(0, 'rgba(255,244,214,.55)');
  glow.addColorStop(1, 'rgba(255,244,214,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#fff6df';
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();

  hills.forEach((color, n) => {
    const base = h * (0.56 + n * 0.11);
    const rise = h * (0.07 - n * 0.008);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let px = 0; px <= w; px += 8) {
      const t = px / w;
      const wave = Math.sin(t * 5.1 + seed + n * 1.7) * 0.55 + Math.sin(t * 11.3 + seed * 2.3 + n) * 0.3 + Math.sin(t * 23.7 + n * 4.1) * 0.15;
      ctx.lineTo(px, base - wave * rise);
    }
    ctx.lineTo(w, h);
    ctx.fill();
  });
}

export async function makeSamples() {
  const [w, h] = [2160, 2700];
  const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d');
  const files = [];
  for (const [i, scene] of SCENES.entries()) {
    draw(ctx, w, h, scene, 1.3 + i * 2.1);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    files.push(new File([blob], `Sample ${scene[0].toLowerCase()}.jpg`, { type: 'image/jpeg' }));
  }
  return files;
}
