#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Assembles the hosted site in dist/: the editor from web/ with its server
// replaced by site/backend/, and the landing page from site/public/.
//
//     node site/build.mjs
//
// It needs Node 22+ and nothing else. Cloudflare Pages runs the same command.

import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const site = dirname(fileURLToPath(import.meta.url));
const root = join(site, '..');
export const out = join(root, 'dist');

const DESCRIPTION = 'Design seamless Instagram carousels in your browser. Your photos and clips never leave your computer.';
const SMALL_SCREEN = `<div id="small-screen">
    <img src="/icon.svg" alt="" width="44" height="44">
    <h1>OpenScroll needs more room</h1>
    <p>The editor is made for a computer screen. Open this page on a laptop or desktop, or make the window wider.</p>
    <a href="/">Back to the start page</a>
  </div>
  `;

function replaceOnce(text, from, to) {
  if (text.split(from).length !== 2) throw new Error(`web/index.html changed: expected exactly one ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

export function build() {
  rmSync(out, { recursive: true, force: true });
  cpSync(join(root, 'web'), out, { recursive: true });

  // The editor moves to /app/. Its files keep their absolute paths.
  let page = readFileSync(join(out, 'index.html'), 'utf8');
  rmSync(join(out, 'index.html'));
  page = replaceOnce(page, '<title>OpenScroll</title>', `<title>OpenScroll</title>\n  <meta name="description" content="${DESCRIPTION}">`);
  page = replaceOnce(page, '<link rel="stylesheet" href="/style.css">', '<link rel="stylesheet" href="/style.css">\n  <link rel="stylesheet" href="/hosted.css">');
  page = replaceOnce(page, '<noscript>', `${SMALL_SCREEN}<noscript>`);
  mkdirSync(join(out, 'app'));
  writeFileSync(join(out, 'app/index.html'), page);

  // The browser takes over what the local server does. api.js is replaced.
  cpSync(join(site, 'backend'), join(out, 'js'), { recursive: true });
  mkdirSync(join(out, 'js/vendor'));
  cpSync(join(site, 'vendor/mediabunny.js'), join(out, 'js/vendor/mediabunny.js'));
  cpSync(join(site, 'vendor/MEDIABUNNY-LICENSE.txt'), join(out, 'js/vendor/MEDIABUNNY-LICENSE.txt'));

  cpSync(join(site, 'public'), out, { recursive: true });
  mkdirSync(join(out, 'images'));
  cpSync(join(root, 'docs/images/editor-web.png'), join(out, 'images/editor.png'));
  cpSync(join(root, 'config/limits.json'), join(out, 'limits.json'));
  for (const licence of ['LICENSE-MIT', 'LICENSE-APACHE']) cpSync(join(root, licence), join(out, `${licence}.txt`));
  return out;
}

function sizeOf(dir) {
  let [files, bytes] = [0, 0];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    files++;
    bytes += statSync(join(entry.parentPath, entry.name)).size;
  }
  return { files, bytes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { files, bytes } = sizeOf(build());
  console.log(`dist/: ${files} files, ${(bytes / 1e6).toFixed(1)} MB`);
}
