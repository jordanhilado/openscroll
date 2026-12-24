#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Retakes the landing page's picture of the editor, docs/images/editor-web.png:
// the hosted build in a headless Chrome, with a carousel made from the built-in
// sample photos. Run it after the editor's look changes.
//
//     node site/screenshot.mjs
//
// It needs Node 22+ and Chrome, and installs nothing.

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from '../tests/browser/cdp.mjs';

const site = dirname(fileURLToPath(import.meta.url));
const server = spawn(process.execPath, [join(site, 'serve.mjs'), '--port', '7992'], { stdio: ['ignore', 'pipe', 'inherit'] });
const url = await new Promise((resolve, reject) => {
  let out = '';
  server.stdout.on('data', (d) => {
    out += d;
    const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (m) resolve(m[0]);
  });
  server.on('exit', () => reject(new Error(`The server quit: ${out}`)));
});

// 2160 x 1215 pixels, as the other pictures in docs/images.
const page = await launch({ width: 1440, height: 810, scale: 1.5 });
try {
  await page.goto(`${url}/app/`);
  await page.until(() => window.openscroll?.store.project && document.querySelector('#stage canvas'), 'the editor');
  await page.eval(async () => {
    const [{ api }, { pollLibrary }, m] = await Promise.all([import('/js/api.js'), import('/js/media.js'), import('/js/model.js')]);
    await api.samples();
    await pollLibrary();
    const photo = (name, box, more = {}) => ({ ...m.media(box, `Imported/Sample ${name}.jpg`, 'photo'), ...more });
    const white = { color: '#ffffff' };
    const project = m.newProject(5);
    project.elements = [
      photo('dawn', { x: 0, y: 0, w: 1620, h: 1350 }),
      photo('dusk', { x: 1620, y: 0, w: 540, h: 675 }),
      photo('noon', { x: 1620, y: 675, w: 540, h: 675 }),
      photo('pines', { x: 2160, y: 0, w: 540, h: 1350 }),
      photo('night', { x: 2700, y: 0, w: 1620, h: 1350 }),
      photo('mist', { x: 4320, y: 0, w: 1080, h: 1350 }),
      m.text({ x: 84, y: 830 }, 'LAST SUMMER', { ...white, font: 'Anton', size: 268, weight: 400 }),
      m.text({ x: 92, y: 1130 }, 'a week on the coast, with everyone', { ...white, font: 'Instrument Serif', size: 100, weight: 400, italic: true }),
      m.text({ x: 2800, y: 150 }, 'Golden hour', { ...white, font: 'Anton', size: 220, weight: 400 }),
      m.text({ x: 2806, y: 400 }, 'every single evening', { ...white, font: 'Instrument Serif', size: 96, weight: 400, italic: true }),
      photo('dusk', { x: 3960, y: 320, w: 600, h: 720, rot: 7 }, { mask: 'polaroid', shadow: m.softShadow() }),
      m.text({ x: 4700, y: 1090 }, 'until next year', { font: 'Inter', size: 50, weight: 700 }, { bg: { ...m.newTextBackground(), color: '#ffffff', radius: 46, padX: 40, padY: 18 } }),
    ];
    await api.projects.save('Last summer', project);
    await window.openscroll.openProject('Last summer');
    await document.fonts.ready;
    // The print across slides 4 and 5 is selected, so the panel on the right has something to show.
    window.openscroll.select([project.elements[10].id]);
    window.openscroll.canvas.zoomToFit();
  });
  await page.until(() => [...document.querySelectorAll('.tiles img')].every((i) => i.complete) && document.fonts.status === 'loaded', 'the pictures');
  await new Promise((r) => setTimeout(r, 800));
  if (page.errors.length) throw new Error(page.errors.join('\n'));
  const to = join(site, '../docs/images/editor-web.png');
  writeFileSync(to, await page.screenshot());
  console.log(`Wrote ${to}`);
} finally {
  await page.close();
  server.kill();
}
