#!/usr/bin/env node
// SPDX-License-Identifier: MIT OR Apache-2.0
// Builds the hosted site and serves dist/ on this computer, with the headers
// from _headers, the way Cloudflare Pages would.
//
//     node site/serve.mjs [--port 7880]

import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { build, out } from './build.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

/** The rules of a Pages `_headers` file: [pattern, [[name, value], ...]]. */
function headerRules() {
  const rules = [];
  const file = join(out, '_headers');
  if (!existsSync(file)) return rules;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      rules.push([new RegExp(`^${pattern}$`), []]);
    } else if (rules.length) {
      const colon = line.indexOf(':');
      rules.at(-1)[1].push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  }
  return rules;
}

function find(path) {
  const file = normalize(join(out, path));
  if (file !== out && !file.startsWith(out + sep)) return null;
  if (existsSync(file) && statSync(file).isFile()) return file;
  if (existsSync(join(file, 'index.html'))) return path.endsWith('/') ? join(file, 'index.html') : 'redirect';
  if (existsSync(`${file}.html`)) return `${file}.html`;
  return null;
}

build();
const at = process.argv.indexOf('--port');
const port = Number(at > 0 ? process.argv[at + 1] : process.env.PORT) || 7880;

createServer((request, response) => {
  const url = new URL(request.url, 'http://localhost');
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    path = '/';
  }
  let file = find(path);
  if (file === 'redirect') {
    response.writeHead(308, { location: `${path}/${url.search}` }).end();
    return;
  }
  let status = 200;
  if (!file || path === '/_headers') {
    [file, status] = [join(out, '404.html'), 404];
  }
  const headers = { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' };
  for (const [pattern, list] of headerRules()) {
    if (pattern.test(path)) for (const [name, value] of list) headers[name.toLowerCase()] = value;
  }
  // Files change while developing; only the real site may cache them for long.
  headers['cache-control'] = 'no-cache';
  response.writeHead(status, headers);
  if (request.method === 'HEAD') response.end();
  else createReadStream(file).pipe(response);
}).listen(port, '127.0.0.1', () => {
  console.log(`The hosted build is at http://127.0.0.1:${port}/ (editor: /app/). Run node site/build.mjs again after changes.`);
});
