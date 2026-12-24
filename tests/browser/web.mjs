// SPDX-License-Identifier: MIT OR Apache-2.0
// Drives the hosted build in a headless Chrome: the landing page, and the
// editor with the browser as its only backend. Run it with
//
//     node tests/browser/web.mjs
//
// It needs Node 22+ and Chrome. Nothing is installed. The site is built into
// dist/ and served on this computer only.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from './cdp.mjs';

const root = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
const server = spawn(process.execPath, [join(root, 'site/serve.mjs'), '--port', '7991'], { stdio: ['ignore', 'pipe', 'inherit'] });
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
let failed = 0;
const only = process.argv[2];
async function test(name, f) {
  if (only && !name.includes(only)) return;
  const start = Date.now();
  try {
    await f();
    assert.deepEqual(page.errors, []);
    console.log(`ok    ${name} (${Date.now() - start} ms)`);
  } catch (e) {
    failed++;
    page.errors.length = 0;
    console.log(`FAIL  ${name}\n${e.stack}`);
    writeFileSync(join(tmpdir(), `openscroll-web-${name.replace(/\W+/g, '-')}.png`), await page.screenshot());
  }
}

async function openEditor() {
  await page.goto(`${url}/app/`);
  await page.until(() => window.openscroll?.store.project && window.openscroll.library.revision >= 0 && document.querySelector('#stage canvas'), 'the editor');
}

/** Exports the open project and reads the ZIP it would have downloaded. */
const exportAll = () => page.eval(async () => {
  const o = window.openscroll;
  const { api } = await import('/js/api.js');
  const click = HTMLAnchorElement.prototype.click;
  let downloaded = null;
  HTMLAnchorElement.prototype.click = function () { downloaded = this.download; };
  try {
    const result = await o.runExport(structuredClone(o.store.project), o.store.name, { limits: (await api.status()).limits, reveal: false });
    const bytes = new Uint8Array(await (await fetch(result.download.url)).arrayBuffer());
    const view = new DataView(bytes.buffer);
    const files = [];
    let at = 0;
    while (view.getUint32(at, true) === 0x04034b50) {
      const [size, n] = [view.getUint32(at + 18, true), view.getUint16(at + 26, true)];
      const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + n));
      const data = bytes.slice(at + 30 + n, at + 30 + n + size);
      const file = { name, size };
      if (name.endsWith('.jpg')) {
        const bitmap = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }));
        Object.assign(file, { width: bitmap.width, height: bitmap.height });
      } else {
        const mb = await import('/js/vendor/mediabunny.js');
        const input = new mb.Input({ source: new mb.BlobSource(new Blob([data])), formats: mb.ALL_FORMATS });
        const [video, audio] = [await input.getPrimaryVideoTrack(), await input.getPrimaryAudioTrack()];
        const frame = await new mb.CanvasSink(video).getCanvas(0.5);
        Object.assign(file, {
          width: await video.getDisplayWidth(), height: await video.getDisplayHeight(), codec: await video.getCodec(),
          frames: (await video.computePacketStats()).packetCount,
          sound: audio && { codec: await audio.getCodec(), rate: await audio.getSampleRate(), seconds: await audio.computeDuration() },
          // The middle of the clip, half a second in.
          pixel: [...frame.canvas.getContext('2d').getImageData(540, 600, 1, 1).data].slice(0, 3),
        });
        input.dispose();
      }
      files.push(file);
      at += 30 + n + size;
    }
    const end = bytes.length - 22;
    return { downloaded, files, listed: result.files, notes: result.notes, entries: view.getUint16(end + 10, true), directory: view.getUint32(end + 16, true) === at };
  } finally {
    HTMLAnchorElement.prototype.click = click;
  }
});

try {
  await test('the landing page leads to the editor', async () => {
    const response = await fetch(`${url}/`);
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self' blob:/);
    assert.equal((await fetch(`${url}/nothing-here`)).status, 404);
    await page.goto(`${url}/`);
    // Not before the stylesheet is in: everything below measures the layout.
    await page.until(() => document.readyState === 'complete' && document.fonts.status === 'loaded' && getComputedStyle(document.querySelector('.strip')).display === 'flex', 'the landing page');
    const seen = await page.eval(() => {
      const strip = document.querySelector('.strip');
      const demo = document.querySelector('.demo');
      const gap = () => getComputedStyle(strip).columnGap;
      demo.style.animation = 'none';
      demo.style.transition = 'none';
      // Pause stops the phone, and the frame and the line on the strip, alike.
      const playing = () => document.querySelector('.hero').getAnimations({ subtree: true }).filter((m) => m.playState === 'running').length;
      document.querySelector('.pause input').click();
      const paused = playing();
      document.querySelector('.pause input').click();
      const resumed = playing();
      // The phone swipes through the same strip: at 7 of its 12 seconds it shows slide 4,
      // and the frame on the strip is around slide 4, joined to the phone by a line.
      const moving = document.querySelector('.hero').getAnimations({ subtree: true });
      moving.forEach((m) => { m.pause(); m.currentTime = 7000; });
      const phone = {
        shift: Math.round(new DOMMatrix(getComputedStyle(document.querySelector('.track')).transform).m41 / document.querySelector('.feed-post').clientWidth),
        count: [...document.querySelectorAll('.feed-counter b')].findIndex((b) => getComputedStyle(b).opacity === '1') + 1,
        dot: [...document.querySelectorAll('.feed-dots i')].findIndex((d) => getComputedStyle(d, '::after').opacity === '1') + 1,
        framed: (() => {
          const box = (q) => document.querySelector(q).getBoundingClientRect();
          const [view, slide, body, down, along, drop] = ['.view', '.strip li:nth-child(4) .pane', '.phone', '.link.down', '.link.along', '.link.drop'].map(box);
          const near = (a, b) => Math.abs(a - b) < 1.5;
          return near(view.left, slide.left) && near(view.width, slide.width) && near(view.top, slide.top)
            // from the middle of the phone's lower edge, down, along and down to the middle of the frame
            && near(down.left + 1, body.left + body.width / 2) && Math.abs(down.top - body.bottom) < 9 && near(down.bottom, along.top)
            && near(drop.left + 1, view.left + view.width / 2) && near(drop.bottom, view.top) && near(along.left, drop.left) && near(along.right, down.right);
        })(),
      };
      const joined = gap();
      document.querySelector('#cut').click();
      return {
        title: document.querySelector('h1').textContent, paused, resumed, phone, joined, cut: gap(), slides: strip.children.length,
        editor: [...document.querySelectorAll('a[href="/app/"]')].length,
        wide: document.documentElement.scrollWidth > innerWidth,
      };
    });
    assert.deepEqual(seen, { title: 'Design a carousel as one wide picture.', paused: 0, resumed: 18, phone: { shift: -3, count: 4, dot: 4, framed: true }, joined: '0px', cut: '14px', slides: 5, editor: 3, wide: false });
  });

  await test('the editor starts with nothing behind it', async () => {
    await openEditor();
    const state = await page.eval(async () => {
      const { api } = await import('/js/api.js');
      const status = await api.status();
      return { hosted: status.hosted, slides: status.limits.max_slides, items: window.openscroll.library.items.length, title: document.title };
    });
    assert.deepEqual(state, { hosted: true, slides: 20, items: 0, title: 'Untitled carousel – OpenScroll' });
  });

  await test('photos are kept in the browser, and so is the project', async () => {
    await page.eval(async () => {
      const [{ api }, { pollLibrary }, m] = await Promise.all([import('/js/api.js'), import('/js/media.js'), import('/js/model.js')]);
      await api.samples();
      // A picture with a see-through border, as a sticker has.
      const canvas = Object.assign(document.createElement('canvas'), { width: 400, height: 300 });
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#e0503a';
      ctx.fillRect(100, 60, 200, 150);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      await api.import(new File([blob], 'sticker.png', { type: 'image/png' }));
      await api.import(new File([blob], 'sticker.png', { type: 'image/png' }));
      await pollLibrary();
      const o = window.openscroll;
      const [a, b] = o.library.items;
      o.commands.addElements([
        m.media({ x: 80, y: 150, w: 1500, h: 1050 }, a.path, a.kind),
        m.media({ x: 1700, y: 150, w: 1400, h: 1050 }, b.path, b.kind),
        m.text({ x: 120, y: 40 }, 'Kept in the browser', { size: 80, weight: 700, color: '#111111' }),
      ], {});
      await o.save();
    });
    const read = () => page.eval(() => {
      const o = window.openscroll;
      const sticker = o.library.byPath.get('Imported/sticker.png');
      return {
        names: o.library.items.map((i) => i.name), elements: o.store.project.elements.length,
        sample: [o.library.items[0].width, o.library.items[0].height, o.library.items[0].alpha],
        sticker: [sticker.alpha, sticker.trim], thumb: !!document.querySelector('#sidebar img[src^="blob:"], .tiles img[src^="blob:"]'),
      };
    });
    const before = await read();
    assert.equal(before.names.length, 8);
    assert.ok(before.names.includes('sticker 2.png'), 'a second file of the same name gets its own');
    assert.deepEqual(before.sample, [2160, 2700, false]);
    assert.deepEqual(before.sticker, [true, [0.25, 0.2, 0.5, 0.5]]);
    assert.ok(before.thumb, 'the library shows thumbnails');
    await openEditor();
    await page.until(() => window.openscroll.library.items.length === 8 && window.openscroll.store.project.elements.length === 3, 'the saved project');
    assert.deepEqual(await read(), before);
  });

  await test('still slides are exported as a ZIP of JPEGs', async () => {
    const out = await exportAll();
    assert.equal(out.downloaded, 'Untitled carousel.zip');
    assert.deepEqual(out.listed, ['01.jpg', '02.jpg', '03.jpg']);
    assert.deepEqual(out.files.map((f) => [f.name, f.width, f.height]), [['01.jpg', 1080, 1350], ['02.jpg', 1080, 1350], ['03.jpg', 1080, 1350]]);
    assert.ok(out.files.every((f) => f.size > 10000), 'the pictures are not empty');
    assert.ok(out.entries === 3 && out.directory, 'the ZIP has a directory');
  });

  await test('a slide with a clip is exported as an MP4 with sound', async () => {
    const able = await page.eval(async () => (await (await import('/js/api.js')).api.status()).ffmpeg);
    if (!able) return console.log('      skipped: this browser can’t encode video');
    await page.eval(async () => {
      const [mb, { api }, { pollLibrary }, m] = await Promise.all([import('/js/vendor/mediabunny.js'), import('/js/api.js'), import('/js/media.js'), import('/js/model.js')]);
      // Four seconds, a new colour every second, with a tone.
      const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
      const ctx = canvas.getContext('2d');
      const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), target: new mb.BufferTarget() });
      const video = new mb.CanvasSource(canvas, { codec: 'avc', quality: new mb.Quality({ bitrate: 2e6 }) });
      const audio = new mb.AudioBufferSource({ codec: 'aac', quality: new mb.Quality({ bitrate: 128000 }) });
      output.addVideoTrack(video, { frameRate: 30 });
      output.addAudioTrack(audio);
      await output.start();
      for (let n = 0; n < 120; n++) {
        ctx.fillStyle = ['#d02020', '#20a040', '#2040d0', '#d0c020'][Math.floor(n / 30)];
        ctx.fillRect(0, 0, 640, 360);
        await video.add(n / 30, 1 / 30);
      }
      const tone = new AudioBuffer({ length: 48000 * 4, numberOfChannels: 2, sampleRate: 48000 });
      for (let c = 0; c < 2; c++) tone.getChannelData(c).forEach((_, i, d) => { d[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5; });
      await audio.add(tone);
      video.close();
      audio.close();
      await output.finalize();
      const { path } = await api.import(new File([output.target.buffer], 'clip.mp4', { type: 'video/mp4' }));
      await pollLibrary();
      const o = window.openscroll;
      const item = o.library.byPath.get(path);
      if (!(item.audio && Math.abs(item.duration - 4) < 0.2 && item.width === 640)) throw new Error(`The clip was read wrong: ${JSON.stringify(item)}`);
      // On slide 2, from second 1 to 3 at double speed: one second that loops, green then blue.
      const el = m.media({ x: 1080 + 90, y: 300, w: 900, h: 600 }, path, 'video');
      el.video = { ...m.newVideo(item.duration), start: 1, end: 3, speed: 2, loop: true, muted: false, volume: 1 };
      o.edit((p) => { p.elements = [p.elements[0], el]; });
      await o.save();
    });
    const out = await exportAll();
    assert.deepEqual(out.listed, ['01.jpg', '02.mp4', '03.jpg']);
    assert.deepEqual(out.notes, []);
    const film = out.files[1];
    assert.deepEqual([film.width, film.height, film.codec, film.frames], [1080, 1350, 'avc', 90]);
    assert.equal(film.sound.codec, 'aac');
    assert.equal(film.sound.rate, 48000);
    assert.ok(Math.abs(film.sound.seconds - 3) < 0.1, `the sound lasts ${film.sound.seconds} s`);
    const [r, g, b] = film.pixel;
    assert.ok(b > 150 && r < 90 && g < 110, `half a second in, the clip is blue, not ${film.pixel}`);
  });

  await test('a file can be removed from the library', async () => {
    const left = await page.eval(async () => {
      const [{ api }, { pollLibrary }] = await Promise.all([import('/js/api.js'), import('/js/media.js')]);
      await api.media.remove('Imported/sticker 2.png');
      await pollLibrary();
      return window.openscroll.library.items.some((i) => i.name === 'sticker 2.png');
    });
    assert.equal(left, false);
    await openEditor();
    assert.equal(await page.eval(() => window.openscroll.library.byPath.has('Imported/sticker 2.png')), false);
  });
} finally {
  await page.close();
  server.kill();
  await new Promise((r) => server.on('exit', r));
}
console.log(failed ? `${failed} failed` : 'All good');
process.exit(failed ? 1 : 0);
