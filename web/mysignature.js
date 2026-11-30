/**
 * The signer's saved signature image, so it can be reused when placing a
 * signature on a document instead of drawing one by hand every time.
 *
 * Two copies, deliberately:
 *
 *  - The ACCOUNT copy lives on the server, keyed by the licence this device is
 *    activated with (/api/my-signature). It follows the licence to every device
 *    and browser, and survives a browser clearing its own storage. Only an
 *    activated device can read it, and only its own licence's copy.
 *
 *  - The BROWSER copy lives in IndexedDB on this device. It is a cache and the
 *    fallback for when the server cannot be reached, and it is where signatures
 *    saved before the account copy existed still are — those are backed up to
 *    the account once, never replaced.
 *
 * Loading prefers the account copy. Saving writes both. A signature is never
 * overwritten by a load: the browser copy is only created when it is missing,
 * and the account copy is only created when it is missing.
 */

const DB_NAME = 'ms-my-signature';
const STORE = 'signature';
const KEY = 'default';
const SYNCED_FLAG = 'ms-my-signature-synced';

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

// True when the last load could not READ any copy at all (as opposed to
// reading them and finding nothing). Lets the caller tell "you have no saved
// signature" apart from "this browser would not open its storage just now".
let lastLoadFailed = false;
export function savedSignatureUnreadable() { return lastLoadFailed; }

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('storage timeout')), ms)),
  ]);
}

const flag = {
  get() { try { return localStorage.getItem(SYNCED_FLAG) === '1'; } catch { return false; } },
  set() { try { localStorage.setItem(SYNCED_FLAG, '1'); } catch { /* storage blocked */ } },
};

/** Browser copy. `failed` means it could not be read, as opposed to empty. */
async function readLocal() {
  // Two attempts: some mobile browsers (iOS Safari in particular) fail or stall
  // the very first IndexedDB call after a page opens even though the data is
  // there, and a single swallowed failure used to read as "nothing saved".
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const sig = (await withTimeout(run('readonly', (s) => s.get(KEY)), 4000)) || null;
      if (sig) keepSignatureStored();
      return { sig, failed: false };
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 300));
    }
  }
  return { sig: null, failed: true };
}

/** Account copy. null = none, or this device is not activated, or unreachable. */
async function readServer() {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch('/api/my-signature', {
      credentials: 'same-origin', cache: 'no-store', signal: ctl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const { signature } = await res.json();
    return signature && typeof signature.dataUrl === 'string' ? signature : null;
  } catch {
    return null;
  }
}

function putServer(sig, extra = {}) {
  return fetch('/api/my-signature', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ dataUrl: sig.dataUrl, w: sig.w, h: sig.h, ...extra }),
  });
}

/** @returns {Promise<{dataUrl: string, w: number, h: number} | null>} */
export async function loadSavedSignature() {
  const [server, local] = await Promise.all([readServer(), readLocal()]);

  if (server) {
    lastLoadFailed = false;
    flag.set();
    // Keep a browser copy for next time / offline — only if there is none, so
    // nothing already stored here is ever replaced by a load.
    if (!local.sig && !local.failed) {
      run('readwrite', (s) => s.put(server, KEY)).catch(() => {});
    }
    return server;
  }

  lastLoadFailed = local.failed;
  if (local.sig) {
    // A signature saved on this device before the account copy existed: back it
    // up to the account once (create-only — never replaces what is there), so
    // it is available on this licence's other devices without re-uploading.
    if (!flag.get()) {
      putServer(local.sig, { ifMissing: true })
        .then((res) => { if (res.ok) flag.set(); })
        .catch(() => {});
    }
    return local.sig;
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
  // The explicit choice of a new signature replaces the account copy too. A
  // failure here (offline, not activated) leaves the browser copy saved.
  try {
    const res = await putServer({ dataUrl, w, h });
    if (res.ok) flag.set();
  } catch { /* browser copy is saved either way */ }
}

export async function clearSavedSignature() {
  try {
    await run('readwrite', (s) => s.delete(KEY));
  } catch { /* nothing stored, or storage unavailable — already the default */ }
  // Marked synced first, so this device never re-uploads a copy someone chose
  // to remove.
  flag.set();
  try {
    await fetch('/api/my-signature', { method: 'DELETE', credentials: 'same-origin' });
  } catch { /* offline — the browser copy is already gone */ }
}
