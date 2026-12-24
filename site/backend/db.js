// SPDX-License-Identifier: MIT OR Apache-2.0
// Hosted build only: everything the desktop app keeps in a folder lives in
// IndexedDB here, in this browser and nowhere else.

const NAME = 'openscroll';
const STORES = ['documents', 'media', 'fonts'];
let opening;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => {
      for (const store of STORES) request.result.createObjectStore(store);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('This browser won’t let OpenScroll store anything. Private windows often don’t.'));
    request.onblocked = () => reject(new Error('OpenScroll is open in another tab that needs reloading first.'));
  });
  return opening;
}

/** Runs `work(store)` in one transaction and resolves with its request's result. */
async function run(store, mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const request = work(tx.objectStore(store));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = tx.onerror = () => {
      const full = tx.error?.name === 'QuotaExceededError';
      reject(new Error(full
        ? 'This browser has no room left for OpenScroll. Remove some files from the library, then try again.'
        : `The browser couldn’t save that: ${tx.error?.message ?? 'unknown error'}`));
    };
  });
}

export const db = {
  get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
  all: (store) => run(store, 'readonly', (s) => s.getAll()),
  put: (store, key, value) => run(store, 'readwrite', (s) => s.put(value, key)),
  remove: (store, key) => run(store, 'readwrite', (s) => s.delete(key)),
};
