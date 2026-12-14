// IndexedDB にノートと音声を保存する小さなラッパー
const DB_NAME = 'koenote';
const DB_VERSION = 1;

let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

export const db = {
  allNotes: () => run('notes', 'readonly', (s) => s.getAll()),
  putNote: (note) => run('notes', 'readwrite', (s) => s.put(note)),
  deleteNote: (id) => run('notes', 'readwrite', (s) => s.delete(id)),
  getAudio: (id) => run('audio', 'readonly', (s) => s.get(id)),
  putAudio: (id, blob) => run('audio', 'readwrite', (s) => s.put(blob, id)),
  deleteAudio: (id) => run('audio', 'readwrite', (s) => s.delete(id)),
};
