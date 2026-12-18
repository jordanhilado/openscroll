// SPDX-License-Identifier: MIT OR Apache-2.0
// Drives the real app in a headless Chrome. Run it with
//
//     cargo build --release && cargo build --release --example samples
//     node tests/browser/smoke.mjs
//
// It needs Node 22+ and Chrome, and ffmpeg for the video parts. Nothing is
// installed, and everything it writes goes to a temporary folder.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from './cdp.mjs';

const root = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
const exe = process.platform === 'win32' ? '.exe' : '';
const target = process.env.OPENSCROLL_TARGET ?? join(root, 'target/release');
const folder = mkdtempSync(join(tmpdir(), 'openscroll-smoke-'));
execFileSync(join(target, `examples/samples${exe}`), [folder], { stdio: 'ignore' });

const server = spawn(join(target, `openscroll${exe}`), [folder, '--no-open', '--port', '7990'], { stdio: ['ignore', 'pipe', 'inherit'] });
const url = await new Promise((resolve, reject) => {
  let out = '';
  server.stdout.on('data', (d) => {
    out += d;
    const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (m) resolve(m[0]);
  });
  server.on('exit', () => reject(new Error(`The server quit: ${out}`)));
});

const page = await launch();
const MOD = process.platform === 'darwin' ? 4 : 2;
const SHIFT = 8;
const ALT = 1;
let failed = 0;
const only = process.argv[2];
async function test(name, f) {
  if (only && !name.includes(only)) return;
  const start = Date.now();
  try {
    await page.eval(() => {
      const o = window.openscroll;
      document.querySelectorAll('dialog').forEach((d) => d.close());
      o.canvas.endCrop();
      o.edit((p) => { p.elements = []; p.slides = p.slides.slice(0, 3); while (p.slides.length < 3) p.slides.push({ id: `s${p.slides.length}`, bg: null }); p.background = { type: 'solid', color: '#ffffff' }; });
      o.select([]);
      o.canvas.setOption('snap', true);
      o.canvas.zoomToFit();
    });
    await f();
    assert.deepEqual(page.errors, []);
    console.log(`ok    ${name} (${Date.now() - start} ms)`);
  } catch (e) {
    failed++;
    page.errors.length = 0;
    console.log(`FAIL  ${name}\n${e.stack}`);
    writeFileSync(join(tmpdir(), `openscroll-${name.replace(/\W+/g, '-')}.png`), await page.screenshot());
  }
}

/** Window coordinates of a point on the strip. */
const at = (x, y) => page.eval((x, y) => {
  const { view } = window.openscroll.canvas;
  const r = document.querySelector('#stage canvas').getBoundingClientRect();
  return [r.left + (x - view.x) * view.zoom, r.top + (y - view.y) * view.zoom];
}, x, y);
const project = () => page.eval(() => window.openscroll.store.project);
const selection = () => page.eval(() => [...window.openscroll.store.selection]);
const add = (list, selectThem = false) => page.eval(async (list, selectThem) => {
  const m = await import('/js/model.js');
  const { commands, library } = window.openscroll;
  const made = list.map(({ make, box, arg, style, ...rest }) => {
    const el = make === 'media' ? m.media(box, arg, library.byPath.get(arg).kind) : m[make](box, arg, ...(style ? [style] : []));
    if (el.kind === 'video') el.video = m.newVideo(library.byPath.get(arg).duration);
    return Object.assign(el, rest);
  });
  commands.addElements(made, { selectThem });
  return made.map((e) => e.id);
}, list, selectThem);
const dragOn = async (x1, y1, x2, y2, options) => page.drag(...await at(x1, y1), ...await at(x2, y2), options);
const near = (a, b, tolerance = 4) => assert.ok(Math.abs(a - b) <= tolerance, `${a} should be about ${b}`);
const settle = () => new Promise((r) => setTimeout(r, 150));

try {
  await page.goto(url);
  await page.until(() => document.documentElement.dataset.ready === 'true' && window.openscroll.library.items.length > 5
    && window.openscroll.library.items.every((i) => i.ready), 'the library');

  await test('drag, resize and rotate', async () => {
    const [id] = await add([{ make: 'media', box: { x: 300, y: 300, w: 400, h: 500 }, arg: 'Photos/dawn.jpg' }]);
    await page.eval(() => window.openscroll.canvas.setOption('snap', false));
    await dragOn(500, 550, 700, 650);
    let [el] = (await project()).elements;
    near(el.x, 500); near(el.y, 400);
    assert.deepEqual(await selection(), [id]);
    await dragOn(900, 900, 1000, 1000);
    [el] = (await project()).elements;
    near(el.w, 500); near(el.h, 600); near(el.x, 500);
    await dragOn(1000, 1000, 1100, 1010, { modifiers: SHIFT });
    [el] = (await project()).elements;
    near(el.w / el.h, 500 / 600, 0.01);
    await page.key('z', { modifiers: MOD });
    await page.key('z', { modifiers: MOD });
    await page.key('z', { modifiers: MOD });
    [el] = (await project()).elements;
    assert.deepEqual([el.x, el.y, el.w, el.h], [300, 300, 400, 500]);
    await page.key('z', { modifiers: MOD | SHIFT });
    near((await project()).elements[0].x, 500);
  });

  await test('snapping to a slide edge', async () => {
    await add([{ make: 'media', box: { x: 300, y: 300, w: 400, h: 500 }, arg: 'Photos/dawn.jpg' }]);
    await dragOn(500, 550, 208, 558);
    const [el] = (await project()).elements;
    assert.equal(el.x, 0);
  });

  await test('marquee, group, nudge, duplicate, delete, order', async () => {
    const ids = await add([
      { make: 'media', box: { x: 200, y: 200, w: 300, h: 300 }, arg: 'Photos/dawn.jpg' },
      { make: 'media', box: { x: 600, y: 600, w: 300, h: 300 }, arg: 'Photos/dusk.jpg' },
      { make: 'media', box: { x: 2300, y: 600, w: 300, h: 300 }, arg: 'Photos/fog.jpg' },
    ]);
    await dragOn(100, 100, 1000, 1000);
    assert.deepEqual((await selection()).sort(), ids.slice(0, 2).sort());
    await page.key('g', { modifiers: MOD });
    await page.key('Escape');
    await page.click(...await at(350, 350));
    assert.equal((await selection()).length, 2);
    await page.key('ArrowRight', { modifiers: SHIFT });
    await page.key('ArrowDown');
    let p = await project();
    assert.deepEqual([p.elements[0].x, p.elements[1].y], [210, 601]);
    await page.key('d', { modifiers: MOD });
    p = await project();
    assert.equal(p.elements.length, 5);
    assert.notEqual(p.elements[3].group ?? p.elements[4].group, p.elements[0].group);
    await page.key('Delete');
    assert.equal((await project()).elements.length, 3);
    await page.click(...await at(2450, 750));
    await page.key('{', { modifiers: SHIFT });
    assert.equal((await project()).elements[0].id, ids[2]);
    await page.key('}', { modifiers: SHIFT });
    assert.equal((await project()).elements[2].id, ids[2]);
  });

  await test('cropping', async () => {
    await add([{ make: 'media', box: { x: 300, y: 300, w: 400, h: 500 }, arg: 'Photos/panorama.jpg' }]);
    const before = (await project()).elements[0].crop;
    await page.click(...await at(500, 550), { clicks: 2 });
    await dragOn(500, 550, 600, 550);
    await page.key('Enter');
    const [el] = (await project()).elements;
    assert.equal(el.x, 300);
    assert.notDeepEqual(el.crop, before);
  });

  await test('typing, ranges and wrapping', async () => {
    await page.key('t');
    await page.type('Hello big world');
    let [el] = (await project()).elements;
    assert.equal(el.runs.map((r) => r.t).join(''), 'Hello big world');
    // Select “world” backwards from the end and make it bold italic.
    for (let i = 0; i < 5; i++) await page.key('ArrowLeft', { modifiers: SHIFT });
    await page.key('i', { modifiers: MOD });
    [el] = (await project()).elements;
    assert.deepEqual(el.runs.map((r) => [r.t, r.s?.italic]), [['Hello big ', undefined], ['world', true]]);
    await page.key('ArrowRight');
    await page.key('Enter');
    await page.type('two');
    await page.key('Escape');
    [el] = (await project()).elements;
    assert.equal(el.runs.map((r) => r.t).join(''), 'Hello big world\ntwo');
    const { w, h } = el;
    // Dragging a side handle wraps the text instead of stretching it.
    await page.eval(() => window.openscroll.canvas.setOption('snap', false));
    await dragOn(el.x + el.w, el.y + el.h / 2, el.x + el.w * 0.7, el.y + el.h / 2);
    [el] = (await project()).elements;
    assert.equal(el.auto, false);
    near(el.w, w * 0.7, 6);
    assert.ok(el.h > h);
    await page.key('z', { modifiers: MOD });
    assert.equal((await project()).elements[0].auto, true);
  });

  await test('thickness', async () => {
    // Share of painted pixels per thickness, for a font with one weight.
    const ink = await page.eval(async () => {
      const [{ drawStrip }, m, { fitTextBox }] = await Promise.all(['render', 'model', 'richtext'].map((f) => import(`/js/${f}.js`)));
      return [-2, 0, 2].map((thickness) => {
        const el = m.text({ x: 100, y: 100 }, '3:29', { font: 'Anton', size: 300, weight: 400, color: '#ff0000', thickness });
        fitTextBox?.(el);
        const ctx = Object.assign(document.createElement('canvas'), { width: 1080, height: 600 }).getContext('2d');
        drawStrip(ctx, { ...window.openscroll.store.project, elements: [el] }, {}, { x: 0, y: 0, scale: 1 }, { background: false });
        return ctx.getImageData(0, 0, 1080, 600).data.reduce((sum, v, i) => sum + (i % 4 === 3 ? v : 0), 0);
      });
    });
    assert.ok(ink[0] > 0 && ink[0] < ink[1] * 0.97 && ink[2] > ink[1] * 1.03, ink.join(' '));
  });

  await test('copy and paste', async () => {
    const o = await page.eval(() => {
      const { commands, store } = window.openscroll;
      return [typeof commands.copySelected, store.project.elements.length];
    });
    assert.deepEqual(o, ['function', 0]);
    await add([{ make: 'shape', box: { x: 100, y: 100, w: 200, h: 200 }, arg: 'rect' }], true);
    await page.eval(() => {
      const data = new DataTransfer();
      document.body.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await settle();
    assert.equal((await project()).elements.length, 2);
  });

  await test('slides', async () => {
    await add([{ make: 'shape', box: { x: 1180, y: 100, w: 200, h: 200 }, arg: 'rect' }]);
    const r = await page.eval(async () => {
      const { store, edit } = window.openscroll;
      const m = await import('/js/model.js');
      const look = () => [store.project.slides.length, store.project.elements.map((e) => e.x)];
      const out = [];
      edit((p) => m.insertSlide(p, 0)); out.push(look());
      edit((p) => m.duplicateSlide(p, 2)); out.push(look());
      edit((p) => m.moveSlide(p, 3, 0)); out.push(look());
      edit((p) => m.deleteSlide(p, 0)); out.push(look());
      return out;
    });
    assert.deepEqual(r, [[4, [2260]], [5, [2260, 3340]], [5, [3340, 100]], [4, [2260]]]);
  });

  await test('dropping media', async () => {
    await page.eval(() => document.querySelector('[data-path="Photos/dawn.jpg"]') ?? Promise.reject(new Error('no media tile')));
    const drop = (path, x, y) => page.eval((path, [x, y]) => {
      const data = new DataTransfer();
      const tile = document.querySelector(`[data-path="${path}"]`);
      tile.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true }));
      const stage = document.querySelector('#stage canvas');
      for (const type of ['dragenter', 'dragover', 'drop']) stage.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true, clientX: x, clientY: y }));
      tile.dispatchEvent(new DragEvent('dragend', { dataTransfer: data, bubbles: true }));
    }, path, [x, y]);
    await drop('Photos/dawn.jpg', ...await at(540, 675));
    let p = await project();
    assert.equal(p.elements.length, 1);
    await drop('Photos/dusk.jpg', ...await at(p.elements[0].x + p.elements[0].w / 2, p.elements[0].y + p.elements[0].h / 2));
    p = await project();
    assert.deepEqual([p.elements.length, p.elements[0].src], [1, 'Photos/dusk.jpg']);
    await drop('Stickers/rosette.png', ...await at(540, 675));
    p = await project();
    assert.deepEqual([p.elements.length, p.elements[1].type], [2, 'sticker']);
  });

  await test('every panel opens', async () => {
    const ids = await add([
      { make: 'media', box: { x: 0, y: 0, w: 1080, h: 1350 }, arg: 'Clips/wide.mp4' },
      { make: 'media', box: { x: 1080, y: 0, w: 1080, h: 1350 }, arg: 'Photos/fog.jpg' },
      { make: 'sticker', box: { x: 100, y: 100, w: 300, h: 400 }, arg: 'Stickers/rosette.png' },
      { make: 'shape', box: { x: 1180, y: 100, w: 200, h: 200 }, arg: 'ellipse' },
      { make: 'text', box: { x: 1300, y: 800, w: 10 }, arg: 'Title', style: { size: 100 } },
    ]);
    for (const set of [[], ...ids.map((i) => [i]), ids]) {
      await page.eval((s) => window.openscroll.select(s), set);
      await settle();
      assert.doesNotMatch(await page.eval(() => document.body.innerText), /\b(false|undefined|null|NaN)\b/);
    }
    await page.eval(() => document.querySelector('#export-button').click());
    await settle();
    const dialog = await page.eval(() => document.querySelector('dialog').innerText);
    assert.match(dialog, /1 photo \(JPEG\)|photos \(JPEG\)/);
    assert.doesNotMatch(dialog, /false|undefined|null|NaN/);
    await page.key('Escape');
    for (let i = 0; i < 5; i++) {
      await page.eval((i) => document.querySelectorAll('#sidebar [role=tab]')[i].click(), i);
      await settle();
    }
    await page.eval(() => document.querySelectorAll('#sidebar [role=tab]')[0].click());
  });

  await test('layouts and formats', async () => {
    const r = await page.eval(async () => {
      const { LAYOUTS, SHAPES, TEXT_PRESETS, buildLayout } = await import('/js/layouts.js');
      const { commands: c, store, edit } = window.openscroll;
      const { setFormat } = await import('/js/model.js');
      for (const l of LAYOUTS) c.insertLayout(buildLayout(l));
      for (const l of [...SHAPES, ...TEXT_PRESETS]) c.insertLayout(l.build);
      const n = store.project.elements.length;
      for (const f of ['1:1', '3:4', '9:16', '4:5']) edit((p) => setFormat(p, f));
      const bad = store.project.elements.filter((e) => ![e.x, e.y, e.w, e.h].every(Number.isFinite)).length;
      return [n > 20, bad, store.project.format];
    });
    assert.deepEqual(r, [true, 0, '4:5']);
  });

  await test('videos play in the editor', async () => {
    await add([{ make: 'media', box: { x: 0, y: 0, w: 1600, h: 1350 }, arg: 'Clips/wide.mp4' }]);
    await settle();
    await page.key('p');
    await page.until(() => window.openscroll.anyPlaying(), 'playback');
    await page.key('p');
  });

  await test('preview', async () => {
    await add([{ make: 'media', box: { x: 0, y: 0, w: 1600, h: 1350 }, arg: 'Clips/wide.mp4' }, { make: 'media', box: { x: 1600, y: 0, w: 560, h: 1350 }, arg: 'Photos/dusk.jpg' }]);
    await page.eval(() => document.querySelector('#preview-button').click());
    await settle(); await settle(); await settle();
    assert.equal(await page.eval(() => document.querySelectorAll('dialog[open] canvas').length), 3);
    if (process.env.SHOTS) writeFileSync(join(process.env.SHOTS, 'preview.png'), await page.screenshot());
    await page.key('Escape');
  });

  await test('autosave and reload', async () => {
    await add([{ make: 'text', box: { x: 100, y: 100, w: 10 }, arg: 'Saved', style: { size: 90 } }]);
    await page.eval(() => window.openscroll.save());
    const file = join(folder, 'Untitled carousel.openscroll.json');
    assert.ok(existsSync(file));
    assert.match(readFileSync(file, 'utf8'), /Saved/);
    await page.goto(url);
    await page.until(() => document.documentElement.dataset.ready === 'true', 'the reload');
    assert.equal((await project()).elements[0].runs[0].t, 'Saved');
    await page.until(() => window.openscroll.library.items.length > 5 && window.openscroll.library.items.every((i) => i.ready), 'the library');
  });

  await test('export', async () => {
    await add([
      { make: 'media', box: { x: 0, y: 0, w: 1080, h: 1350 }, arg: 'Photos/dusk.jpg' },
      { make: 'media', box: { x: 1080, y: 0, w: 2160, h: 1350 }, arg: 'Clips/wide.mp4' },
      { make: 'text', box: { x: 900, y: 600, w: 10 }, arg: 'across the edge', style: { size: 120, color: '#ffffff' } },
    ]);
    const done = await page.eval(async () => {
      const { runExport, store } = window.openscroll;
      return runExport(store.project, store.name, { reveal: false });
    });
    const out = join(folder, 'OpenScroll Exports');
    const [dir] = readdirSync(out).filter((n) => !n.startsWith('.'));
    assert.deepEqual(readdirSync(join(out, dir)).sort(), ['01.jpg', '02.mp4', '03.mp4'], JSON.stringify(done));
    const probe = (f) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_name,width,height,r_frame_rate,pix_fmt', '-of', 'csv=p=0', join(out, dir, f)]).toString().trim();
    assert.equal(probe('01.jpg').split(',').slice(0, 3).join(), 'mjpeg,1080,1350');
    assert.equal(probe('02.mp4'), 'h264,1080,1350,yuv420p,30/1');
  });
  await test('video slides match the canvas', async () => {
    // The same pixels as a clip and as a photo, put through both renderers.
    const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
    // Without these flags some builds of ffmpeg convert a level or two too dark.
    const EXACT = 'scale=in_color_matrix=bt709:flags=bicubic+accurate_rnd+full_chroma_int';
    const clip = join(folder, 'Clips/still.mp4');
    ff('-loop', '1', '-t', '2', '-i', join(folder, 'Photos/desert.jpg'), '-vf', 'scale=1080:1440:out_color_matrix=bt709:out_range=tv,setsar=1,format=yuv420p',
      '-r', '30', '-c:v', 'libx264', '-crf', '4', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', clip);
    ff('-i', clip, '-frames:v', '1', '-vf', `${EXACT},format=rgb24`, '-update', '1', join(folder, 'Photos/still.png'));
    await page.eval(async () => { await (await import('/js/media.js')).rescan(); });
    await page.until(() => ['Clips/still.mp4', 'Photos/still.png'].every((p) => window.openscroll.library.byPath.get(p)?.ready), 'the still');
    const looks = [
      { box: { x: 0, y: 0, w: 1080, h: 1350 } },
      { box: { x: 500, y: 100, w: 1300, h: 1000 }, crop: { zoom: 1.4, x: 0.3, y: 0.7, rot: 0, flipX: true, flipY: false } },
      { box: { x: 200, y: 200, w: 700, h: 900 }, rot: 12, mask: 'rounded', radius: 80, opacity: 0.8, crop: { zoom: 1.2, x: 0.5, y: 0.5, rot: 5, flipX: false, flipY: false } },
      { box: { x: 150, y: 250, w: 800, h: 800 }, mask: 'circle', adjust: { preset: 'golden', amount: 100, vignette: 60, contrast: 20 }, border: { width: 20, color: '#ffffff' }, shadow: { color: '#000000', opacity: 0.6, blur: 60, x: 0, y: 30 } },
      { box: { x: 250, y: 150, w: 600, h: 900 }, rot: -7, mask: 'polaroid' },
      { box: { x: 0, y: 0, w: 1080, h: 1350 }, glass: true },
      { box: { x: 400, y: 0, w: 1500, h: 1350 }, glass: true },
    ];
    const pane = (mode, blur) => ({ mode, color: '#111111', padX: 50, padY: 30, radius: 70, glass: { blur, bend: 60, tint: 12, color: '#ffffff' } });
    const glassy = [
      { make: 'text', box: { x: 820, y: 200, w: 10 }, arg: 'over the edge', style: { size: 110, color: '#ffffff' }, bg: pane('box', 6), shadow: { color: '#000000', opacity: 0.5, blur: 40, x: 0, y: 20 } },
      { make: 'text', box: { x: 120, y: 520, w: 10 }, arg: 'two lines\nof glass', style: { size: 110, color: '#ffffff' }, bg: pane('lines', 0), rot: -9, opacity: 0.8 },
    ];
    for (const [n, { glass, ...look }] of looks.entries()) {
      const scene = (arg) => [
        { make: 'media', box: { x: 0, y: 0, w: 1620, h: 1350 }, arg: 'Photos/fog.jpg' },
        { make: 'media', arg, ...look },
        { make: 'text', box: { x: 80, y: 1000, w: 10 }, arg: 'on top', style: { size: 200, color: '#ffffff' } },
        ...(glass ? glassy : []),
      ];
      const clear = () => page.eval(() => window.openscroll.edit((p) => { p.elements = []; }));
      await clear();
      await add(scene('Photos/still.png'));
      const slides = [0, 1].filter((i) => look.box.x + look.box.w > i * 1080);
      const wanted = [];
      for (const i of slides) {
        wanted.push(Buffer.from(await page.eval(async (i) => {
          const c = await window.openscroll.renderSlide(window.openscroll.store.project, i);
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          let s = '';
          for (let k = 0; k < d.length; k += 32768) s += String.fromCharCode(...d.subarray(k, k + 32768));
          return btoa(s);
        }, i), 'base64'));
      }
      await clear();
      await add(scene('Clips/still.mp4'));
      const { folder: out } = await page.eval(() => window.openscroll.runExport(window.openscroll.store.project, window.openscroll.store.name, { reveal: false }));
      for (const i of slides) {
        const got = ff('-ss', '1', '-i', join(out, `0${i + 1}.mp4`), '-frames:v', '1', '-vf', `${EXACT},format=rgba`, '-f', 'rawvideo', '-');
        let sum = 0;
        let far = 0;
        for (let k = 0; k < got.length; k += 4) {
          const d = Math.max(Math.abs(got[k] - wanted[i][k]), Math.abs(got[k + 1] - wanted[i][k + 1]), Math.abs(got[k + 2] - wanted[i][k + 2]));
          sum += d;
          if (d > 24) far++;
        }
        const pixels = got.length / 4;
        if (process.env.SHOTS) {
          console.log(`      look ${n} slide ${i + 1}: mean ${(sum / pixels).toFixed(2)}, ${((far / pixels) * 100).toFixed(3)}% far off`);
          writeFileSync(join(process.env.SHOTS, `want-${n}-${i}.rgba`), wanted[i]);
          writeFileSync(join(process.env.SHOTS, `got-${n}-${i}.rgba`), got);
        }
        assert.ok(sum / pixels < 1.5 && far / pixels < 0.002, `look ${n}, slide ${i + 1}: mean ${sum / pixels}, far ${far / pixels}`);
      }
    }
  });
} finally {
  await page.close();
  server.kill();
  await new Promise((r) => server.on('exit', r));
  rmSync(folder, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'All good');
process.exit(failed ? 1 : 0);
