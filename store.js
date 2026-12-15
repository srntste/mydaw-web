// 曲と音源ファイルをこの端末の中に保存する（外には送らない）。
const db = new Promise((ok, ng) => {
  const r = indexedDB.open('mydaw', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('songs', { keyPath: 'id' }); r.result.createObjectStore('files'); };
  r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error);
});
async function tx(stores, mode, f) {
  const t = (await db).transaction(stores, mode), q = f(t);
  return new Promise((ok, ng) => { t.oncomplete = () => ok(q?.result); t.onerror = t.onabort = () => ng(t.error); });
}
export const songs = async () => (await tx(['songs'], 'readonly', t => t.objectStore('songs').getAll())).sort((a, b) => a.order - b.order);
export const save = list => tx(['songs'], 'readwrite', t => { for (const s of list) t.objectStore('songs').put(s); });
export const add = (song, data) => tx(['songs', 'files'], 'readwrite', t => { t.objectStore('files').put(data, song.id); t.objectStore('songs').put(song); });
export const file = id => tx(['files'], 'readonly', t => t.objectStore('files').get(id));
export const remove = id => tx(['songs', 'files'], 'readwrite', t => { t.objectStore('files').delete(id); t.objectStore('songs').delete(id); });

const KEY = 'mydaw.settings';
export function settings(defaults) {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(KEY)) || {}; } catch {}
  return { ...defaults, ...s };
}
export const saveSettings = s => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };
