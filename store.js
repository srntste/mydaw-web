// 曲と音源ファイルをこの端末の中に保存する（外には送らない）。
const db = new Promise((ok, ng) => {
  const r = indexedDB.open('mydaw', 2);
  r.onupgradeneeded = () => {
    const have = r.result.objectStoreNames, make = (n, o) => have.contains(n) || r.result.createObjectStore(n, o);
    make('songs', { keyPath: 'id' }); make('files'); make('takes', { keyPath: 'id' }); make('parts');
  };
  r.onblocked = () => ng(new Error('別のタブでMyDAWが開いています。閉じてから開き直してください。'));
  r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); }; r.onerror = () => ng(r.error);
});
async function tx(stores, mode, f) {
  const t = (await db).transaction(stores, mode), q = f(t);
  return new Promise((ok, ng) => { t.oncomplete = () => ok(q?.result); t.onerror = t.onabort = () => ng(t.error); });
}
export const songs = async () => (await tx(['songs'], 'readonly', t => t.objectStore('songs').getAll())).sort((a, b) => a.order - b.order);
export const save = list => tx(['songs'], 'readwrite', t => { for (const s of list) t.objectStore('songs').put(s); });
export const add = (song, data) => tx(['songs', 'files'], 'readwrite', t => { t.objectStore('files').put(data, song.id); t.objectStore('songs').put(song); });
/** 曲に足した音源。トラックの一覧は曲の方に入っている */
export const addTrack = (song, id, data) => tx(['songs', 'files'], 'readwrite', t => { t.objectStore('files').put(data, id); t.objectStore('songs').put(song); });
export const removeTrack = (song, id) => tx(['songs', 'files'], 'readwrite', t => { t.objectStore('files').delete(id); t.objectStore('songs').put(song); });
export const file = id => tx(['files'], 'readonly', t => t.objectStore('files').get(id));
const partsOf = id => IDBKeyRange.bound([id, 0], [id, Infinity]);
const dropTake = (t, id) => { t.objectStore('takes').delete(id); t.objectStore('parts').delete(partsOf(id)); };
export async function remove(song) {
  const { id } = song, list = await takes(id);
  return tx(['songs', 'files', 'takes', 'parts'], 'readwrite', t => { for (const f of [id, ...(song.tracks ?? []).map(x => x.id)]) t.objectStore('files').delete(f); t.objectStore('songs').delete(id); for (const k of list) dropTake(t, k.id); });
}

// 録音。takesが一覧、partsが5秒ごとの中身
export const takes = async songId => (await tx(['takes'], 'readonly', t => t.objectStore('takes').getAll())).filter(t => t.songId === songId).sort((a, b) => a.no - b.no);
export const allTakes = async () => (await tx(['takes'], 'readonly', t => t.objectStore('takes').getAll())).filter(t => t.frames).sort((a, b) => b.date - a.date);
export const addPart = (take, n, data) => tx(['takes', 'parts'], 'readwrite', t => { t.objectStore('parts').put(data, [take.id, n]); t.objectStore('takes').put(take); });
export const parts = id => tx(['parts'], 'readonly', t => t.objectStore('parts').getAll(partsOf(id)));
export const saveTake = take => tx(['takes'], 'readwrite', t => { t.objectStore('takes').put(take); });
export const removeTake = id => tx(['takes', 'parts'], 'readwrite', t => { dropTake(t, id); });

const KEY = 'mydaw.settings';
export function settings(defaults) {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(KEY)) || {}; } catch {}
  return { ...defaults, ...s };
}
export const saveSettings = s => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };
