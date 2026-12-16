// SPDX-License-Identifier: MIT OR Apache-2.0
// Just enough of the Chrome DevTools Protocol to drive a headless browser from
// Node 22+, without installing anything.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
];

export async function launch({ width = 1440, height = 900, scale = 1 } = {}) {
  const program = CANDIDATES.find((p) => p && existsSync(p));
  if (!program) throw new Error('No Chrome found. Set CHROME to its path.');
  const profile = mkdtempSync(join(tmpdir(), 'openscroll-chrome-'));
  const child = spawn(program, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--window-size=${width},${height}`,
    `--force-device-scale-factor=${scale}`, '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required',
    ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    child.stderr.on('data', (d) => {
      log += d;
      const m = log.match(/DevTools listening on (ws:\S+)/);
      if (m) resolve(m[1]);
    });
    child.on('exit', () => reject(new Error(`Chrome quit:\n${log}`)));
  });
  const { port } = new URL(endpoint);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let next = 0;
  const waiting = new Map();
  const errors = [];
  ws.addEventListener('message', ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
      const { resolve, reject } = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push(d.exception?.description ?? d.text);
    } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      errors.push(`${m.params.entry.text} ${m.params.entry.url ?? ''}`);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    waiting.set(++next, { resolve, reject });
    ws.send(JSON.stringify({ id: next, method, params }));
  });
  for (const domain of ['Page', 'Runtime', 'Log']) await send(`${domain}.enable`);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false });

  const page = {
    errors, send,
    goto: (url) => send('Page.navigate', { url }),
    /** Runs an async function in the page and returns its JSON result. */
    async eval(f, ...args) {
      const expression = `(${f})(...${JSON.stringify(args)})`;
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async until(f, what, ms = 30000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await page.eval(f).catch(() => false)) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for ${what}. Page errors: ${errors.join('\n') || 'none'}`);
    },
    async mouse(type, x, y, { button = 'left', clicks = 1, modifiers = 0 } = {}) {
      await send('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mouseReleased' ? 0 : 1, clickCount: clicks, modifiers });
    },
    async click(x, y, options = {}) {
      for (let i = 1; i <= (options.clicks ?? 1); i++) {
        await page.mouse('mousePressed', x, y, { ...options, clicks: i });
        await page.mouse('mouseReleased', x, y, { ...options, clicks: i });
      }
    },
    async drag(x1, y1, x2, y2, options = {}) {
      await page.mouse('mousePressed', x1, y1, options);
      for (let i = 1; i <= 8; i++) await page.mouse('mouseMoved', x1 + ((x2 - x1) * i) / 8, y1 + ((y2 - y1) * i) / 8, options);
      await page.mouse('mouseReleased', x2, y2, options);
    },
    type: (text) => send('Input.insertText', { text }),
    async key(key, { modifiers = 0, code = key } = {}) {
      const vk = { Enter: 13, Escape: 27, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 }[key] ?? key.toUpperCase().charCodeAt(0);
      const text = modifiers & 6 || key.length > 1 ? (key === 'Enter' ? '\r' : undefined) : key;
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, modifiers, windowsVirtualKeyCode: vk, text });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode: vk });
    },
    screenshot: async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
    async close() {
      const gone = new Promise((r) => child.removeAllListeners('exit').on('exit', r));
      send('Browser.close').catch(() => {});
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await gone;
      clearTimeout(timer);
      // Chrome's helpers can outlive it for a moment and still write here.
      // A leftover temporary folder is no reason to fail.
      try {
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (e) {
        console.warn(`Couldn't delete ${profile}: ${e.code}`);
      }
    },
  };
  return page;
}
