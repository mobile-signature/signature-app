/**
 * The sender's own saved signature image, so it can be reused when placing a
 * signature on a document instead of drawing one by hand every time.
 *
 * Kept in IndexedDB, never sent to the server: it only needs to exist on this
 * device, the same reasoning `destination.js` uses for the download folder.
 *
 * A single fixed slot, not one per licence key: sign.js (the page that places
 * it) is opened straight from a signing link and has no licence key of its
 * own to look one up by — only whatever this browser already has saved.
 * Saving a new image always replaces whatever was there before.
 */

const DB_NAME = 'ms-my-signature';
const STORE = 'signature';
const KEY = 'default';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(req ? req.result : undefined); };
    t.onerror = () => { db.close(); reject(t.error); };
    t.onabort = () => { db.close(); reject(t.error); };
  }));
}

// True when the last load could not READ the store at all (as opposed to
// reading it and finding nothing). Lets the caller tell "you have no saved
// signature" apart from "this browser would not open its storage just now".
let lastLoadFailed = false;
export function savedSignatureUnreadable() { return lastLoadFailed; }

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('storage timeout')), ms)),
  ]);
}

/** @returns {Promise<{dataUrl: string, w: number, h: number} | null>} */
export async function loadSavedSignature() {
  // Two attempts: some mobile browsers (iOS Safari in particular) fail or stall
  // the very first IndexedDB call after a page opens even though the data is
  // there, and a single swallowed failure used to read as "nothing saved".
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const sig = (await withTimeout(run('readonly', (s) => s.get(KEY)), 4000)) || null;
      lastLoadFailed = false;
      if (sig) keepSignatureStored();
      return sig;
    } catch {
      lastLoadFailed = true;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 300));
    }
  }
  return null;
}

// Asks the browser not to evict this origin's storage under space pressure or
// its inactivity rules, which is how a saved signature can quietly vanish from
// a device. Never changes the stored data. Skipped on Firefox, where this call
// raises a permission prompt.
function keepSignatureStored() {
  try {
    if (!navigator.storage?.persist || /firefox/i.test(navigator.userAgent)) return;
    navigator.storage.persisted().then((p) => (p ? null : navigator.storage.persist())).catch(() => {});
  } catch { /* unsupported — nothing to do */ }
}

export async function saveSavedSignature(dataUrl, w, h) {
  await run('readwrite', (s) => s.put({ dataUrl, w, h }, KEY));
  keepSignatureStored();
}

export async function clearSavedSignature() {
  try {
    await run('readwrite', (s) => s.delete(KEY));
  } catch { /* nothing stored, or storage unavailable — already the default */ }
}
