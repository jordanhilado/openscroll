// SPDX-License-Identifier: MIT OR Apache-2.0
// Thin wrappers around the local server.

async function request(url, options = {}) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error('OpenScroll isn’t responding. Is it still running in the terminal?');
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error ?? `The server answered ${response.status}.`);
  }
  return response.headers.get('content-type')?.includes('json') ? response.json() : null;
}

const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const doc = (kind, name) => `/api/${kind}/${encodeURIComponent(name)}`;

const documents = (kind) => ({
  list: () => request(`/api/${kind}`),
  load: (name) => request(doc(kind, name)),
  save: (name, data, options) => request(doc(kind, name), { ...json('PUT', data), ...options }),
  rename: (name, to) => request(doc(kind, name), json('POST', { to })),
  remove: (name) => request(doc(kind, name), { method: 'DELETE' }),
});

export const api = {
  status: () => request('/api/status'),
  library: (since) => request(`/api/library?since=${since}`),
  rescan: () => request('/api/library/rescan', { method: 'POST' }),
  import: (file) => request(`/api/import?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file }),
  projects: documents('projects'),
  templates: documents('templates'),
  fonts: {
    user: () => request('/api/fonts'),
    system: () => request('/api/fonts/system'),
    add: (file) => request(`/api/fonts?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file }),
    url: (font) => `/api/fonts/file/${encodeURIComponent(font.file)}`,
  },
  export: {
    start: (project, slides) => request('/api/export', json('POST', { project, slides })),
    progress: (id) => request(`/api/export/${id}`),
    cancel: (id) => request(`/api/export/${id}`, { method: 'DELETE' }),
    photo: (id, slide, body, signal) => request(`/api/export/${id}/photo/${slide}`, { method: 'POST', body, signal }),
    layer: (id, slide, file, body, signal) => request(`/api/export/${id}/layer/${slide}/${file}`, { method: 'POST', body, signal }),
    video: (id, slide, spec, signal) => request(`/api/export/${id}/video/${slide}`, { ...json('POST', spec), signal }),
    finish: (id, reveal) => request(`/api/export/${id}/finish?reveal=${reveal}`, { method: 'POST' }),
  },
};

export const mediaUrl = (item, variant) => `/api/media/${variant}?path=${encodeURIComponent(item.path)}&v=${item.key}`;
