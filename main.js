import { native, ipad, drivers, open, saveFile, pickSave, updateCheck, updateInstall, TRACKS, LAYOUT, INPUTS } from './backend.js';
import * as store from './store.js';
import { Recorder, mixWav, balanceWav, channelWav, chans, used, loudest as takePeak } from './take.js';
import { movieScreen } from './movie.js';
import { reduce } from './analyze.js';
import { beatSec, barSec, startSec, barsText, timeText, parseBpm, tapper, findOnset, segs, segAt, barTime, barAt } from './timing.js';

const $ = id => document.getElementById(id);
const cfg = store.settings({ driver: '', mic: '1', loop: '0', mics: {}, routes: {}, rate: 48000, sound: 0, selected: '', oke: { db: 0, mute: false }, click: { db: -6, mute: false }, drum: { db: 0, mute: false } });
// 出力先の表。つなぎ方ごとに別々に覚える。数字はビットで、1=出力1, 2=出力2, 4=出力3, 8=出力4
const PRESET = { ab: { oke: 15, drum: 15, click: 12 }, lr: { oke: 1, drum: 1, click: 2 }, all: { oke: 15, drum: 15, click: 15 } };
for (const [k, p] of [['ab', 'ab'], ['lr', 'lr'], ['music', 'all']]) cfg.routes[k] ??= { ...PRESET[p], vol: Array(8).fill(0) };
// トラックごとの音量は、出し先（A/B、2chなら左/右）ごとに別々に持つ
const LEVEL = { oke: 0, drum: 0, click: 6 };
for (const r of Object.values(cfg.routes)) r.lv ??= Object.fromEntries(Object.keys(LEVEL).map(t => [t, Array(4).fill(t === 'click' ? LEVEL.click : cfg[t].db ?? 0)]));
if (cfg.routes.music.click === 15) Object.assign(cfg.routes.music, { oke: 3, drum: 3, click: 3 });
let songs = [], cur = null;            // 曲の一覧と、選んでいる曲
let out = null, opening = null;        // 音の出口
let pcm = null, pcmRate = 0, peaks = null, loadId = 0, loading = false;
let playing = false, pos = 0, posAt = 0, wantUntil = 0, calls = 0, callsAt = 0;
let takes = [], take = null, drum = null, loop = null, mics = []; // 録音の一覧、選んでいる録音、そのドラムとミュージックの波形と音、マイク2本以上のときのマイクごとの音
let extra = {};                        // 足したトラックの波形と音（トラックのidごと）
let ins = 0;                           // 届いている入力の数
let rec = null;                        // 録音中だけ入る
let view = { start: 0, span: 10 };     // 波形の表示範囲（秒）
let dirty = true;
let movie = null;                      // 動画の画面

const say = (t = '', bad = false) => { $('msg').textContent = t; $('msg').className = bad ? 'bad' : ''; };
const guard = f => async (...a) => { try { return await f(...a); } catch (e) { console.error(e); say(e?.message || String(e), true); } };

/* ---------- 音の出口 ---------- */
const outs = () => Math.min(8, out?.channels ?? 4);
const route = () => cfg.routes[routeName()];

/* トラック。元からある4種類の設定はcfgに、足したトラックの設定は曲に入れる。
   slotはエンジンの置き場所で、0=オケ 1=ドラム 2=一緒に録ったミュージック 3〜=足したトラック。クリックは最後 */
const COLORS = ['#a78bfa', '#ffb454', '#4ade80', '#60a5fa'];
const FIXED = { oke: { key: 'oke', name: 'オケ', slot: 0 }, loop: { key: 'loop', name: 'ミュージック', slot: 2, color: '#8b9dff' }, drum: { key: 'drum', name: 'ドラム', slot: 1 }, click: { key: 'click', name: 'クリック', slot: TRACKS } };
const added = () => (cur?.tracks ?? []).map(t => ({ key: t.id, name: t.name, slot: t.slot, color: COLORS[(t.slot - 3) % COLORS.length], t }));
const splitting = () => !!(rec ? rec.take.loop : take?.loop);
/** マイクが2本以上なら、マイクごとのトラック。1本目は1、2本目からは11〜。設定（名前・音量・パン）は入力の番号ごとに残す */
const MIC_SLOTS = [1, 11, 12, 13];
const micCfg = c => cfg.mics[c] ??= { db: 0, pan: 0, mute: false };
const micName = c => cfg.mics[c]?.name || `入力${c + 1}`;
const micLanes = () => rec ? [] : mics.map(m => ({ key: 'mic' + m.c, name: micName(m.c), slot: m.slot, mic: m.c }));
const lanes = () => [FIXED.oke, ...added(), ...(splitting() ? [FIXED.loop] : []), FIXED.drum, ...micLanes(), FIXED.click];
/** ミュートとソロで消えているマイク */
const micOff = l => micCfg(l.mic).mute || muted(FIXED.drum) || (solo.size && !solo.has(l.key) && !solo.has('drum'));
const routeName = () => ipad && cfg.mic === '0' ? 'music' : outs() >= 4 ? 'ab' : 'lr';
/** 出力先のビット。決めていなければオケと同じ */
const to = l => (l.t ? l.t.to?.[routeName()] : route()[l.key]) ?? route().oke;
const setTo = (l, v) => { if (l.t) (l.t.to ??= {})[routeName()] = v; else route()[l.key] = v; keepLane(l); };
const lv = l => l.t ? (l.t.lv ??= {})[routeName()] ??= [0, 0, 0, 0] : route().lv[l.key] ??= [0, 0, 0, 0];
const solo = new Set(); // ソロにしているトラック。クリックは対象外
const muted = l => l.mic != null ? micCfg(l.mic).mute : l.t ? !!l.t.mute : l.key === 'loop' ? !!take?.loopMute : cfg[l.key].mute;
function setMute(l, v) { if (l.mic != null) micCfg(l.mic).mute = v; else if (l.t) l.t.mute = v; else if (l.key === 'loop') { if (take) { take.loopMute = v; store.saveTake(take).catch(e => say(e.message, true)); } } else cfg[l.key].mute = v; keepLane(l); }
/** 足したトラックの設定は曲と一緒に残す。スライダーを動かしている間は書き込みをまとめる */
let keepTimer = 0;
function keepLane(l) { if (!l.t) return; const song = cur; clearTimeout(keepTimer); keepTimer = setTimeout(() => songs.includes(song) && store.save([song]).catch(e => say(e.message, true)), 300); }
const toGain = db => db <= -60 ? 0 : 10 ** (db / 20), dbText = db => db <= -60 ? '-∞' : (db > 0 ? '+' : '') + db.toFixed(1);
/** 出力先の表をエンジンの倍率に直す。1/2や3/4の両方ならステレオ、片方だけならモノラルにまとめる */
function matrix(l) {
  const bits = to(l), vol = route().vol, level = lv(l);
  return Array.from({ length: 8 }, (_, n) => {
    const v = bits >> n & 1 ? toGain(vol[n] ?? 0) * toGain(level[outs() >= 4 ? n >> 1 : n] ?? 0) : 0, pair = (bits >> (n & ~1) & 3) === 3;
    return pair ? (n & 1 ? [0, v] : [v, 0]) : [v / 2, v / 2];
  }).flat();
}
/** マイクのトラック: ドラムの出力先と音量に、マイクの音量とパンを掛ける。パンは左右の組で出しているときだけ効く */
function micMatrix(l) {
  const bits = to(FIXED.drum), { db, pan } = micCfg(l.mic), g = toGain(db), p = pan / 100, side = [p > 0 ? 1 - p : 1, p < 0 ? 1 + p : 1];
  return matrix(FIXED.drum).map((v, i) => { const n = i >> 1; return v * g * ((bits >> (n & ~1) & 3) === 3 ? side[n & 1] : 1); });
}
/** メーター用: 出している先のうち一番大きい音量 */
const loudest = l => { const big = outs() >= 4; return Math.max(0, ...lv(l).map((db, i) => to(l) & (big ? 3 << i * 2 : 1 << i) ? toGain(db) : 0)); };

function push() {
  store.saveSettings(cfg);
  if (!out) return;
  const vol = Array(TRACKS + 1).fill(0), m = Array((TRACKS + 1) * 16).fill(0);
  // 録音中は、前に録った音を鳴らさない
  for (const l of lanes()) {
    if (l.mic != null) { vol[l.slot] = micOff(l) ? 0 : 1; m.splice(l.slot * 16, 16, ...micMatrix(l)); continue; }
    if (l.key === 'drum' && mics.length && !rec) continue; // 1はマイク1本目が使う
    const soloed = solo.has(l.key) || (l.key === 'drum' && micLanes().some(x => solo.has(x.key)));
    vol[l.slot] = muted(l) || (rec && (l.key === 'drum' || l.key === 'loop')) || (solo.size && l.key !== 'click' && !soloed) ? 0 : 1; m.splice(l.slot * 16, 16, ...matrix(l));
  }
  const list = cur ? segs(cur) : [], c = cur?.cycle?.on ? [cur.cycle.a * out.rate, cur.cycle.b * out.rate] : [0, 0];
  const p = [LAYOUT, cfg.sound, cur?.countIn ?? 0, list.length, cur?.sub ?? 1, ...c, ...vol, ...m];
  for (const k of list) p.push(k.start * out.rate, beatSec(k) * out.rate, k.num);
  out.set(p);
}

function deviceLabel() {
  $('lamp').className = out ? 'on' : '';
  $('devname').textContent = out ? `出力 ${out.channels}ch` : '出力 未接続';
  $('device').title = out?.name ?? '';
  showRoutes();
}

const pa = () => outs() >= 4 && route().click & 3 && !(ipad && cfg.mic === '0');
function flip(l, mask) {
  setTo(l, to(l) & mask ? to(l) & ~mask : to(l) | mask);
  push(); showRoutes(); if (l.key === 'click') say(pa() ? 'クリックがA（PA側）からも出ます。' : '', pa());
}
function showRoutes() {
  const n = outs(), r = route(), big = n >= 4;
  for (const l of lanes()) els[l.key]?.querySelectorAll('[data-route]').forEach(b => {
    const i = +b.dataset.route, mask = big ? 3 << i * 2 : 1 << i; b.mask = mask; b.textContent = big ? 'AB'[i] : 'LR'[i];
    b.title = big ? ['出力A（1/2・PA）', '出力B（3/4・イヤホン）'][i] : ['左（出力1）', '右（出力2）'][i];
    b.setAttribute('aria-pressed', String(!!(to(l) & mask)));
    const range = b.nextElementSibling, db = lv(l)[i];
    range.value = db; range.nextElementSibling.textContent = dbText(db); range.setAttribute('aria-label', `${l.name}の音量 ${b.title}`);
  });
  document.querySelector('[data-preset=ab]').hidden = !big;
  const box = $('matrix'), make = (tag, cls, text = '') => { const e = document.createElement(tag); e.className = cls; e.textContent = text; box.append(e); return e; };
  box.replaceChildren(); box.style.gridTemplateColumns = `84px repeat(${n}, minmax(0, 1fr))`;
  make('span', 'name', 'テスト音');
  for (let i = 0; i < n; i++) {
    const b = make('button', '', `出力${i + 1}${i < 4 && big ? `（${'AABB'[i]}${'左右'[i % 2]}）` : i < 2 ? `（${'左右'[i]}）` : ''}`);
    b.dataset.tone = 1 << i; b.dataset.hz = [440, 550, 880, 1100][i % 4]; b.setAttribute('aria-pressed', 'false');
    b.onclick = guard(async () => { const on = b.getAttribute('aria-pressed') === 'true'; if (rec) return; if (playing) await toggle(); const was = outs(); await connect(); if (was !== outs()) { say('出力の数が変わりました。もう一度押してください。'); return; } tones(on ? null : document.querySelector(`[data-tone="${1 << i}"]`)); });
  }
  for (const l of lanes()) {
    const paint = e => { if (l.color) e.style.setProperty('--c', l.color); else e.dataset.c = l.key; }, bits = to(l);
    paint(make('span', 'name', l.name));
    for (let i = 0; i < n; i++) { const b = make('button', '', bits >> i & 1 ? '出す' : '−'); paint(b); b.setAttribute('aria-label', `${l.name}を出力${i + 1}に出す`); b.setAttribute('aria-pressed', String(!!(bits >> i & 1))); b.onclick = () => flip(l, 1 << i); }
  }
  make('span', 'name', '音量');
  for (let i = 0; i < n; i++) {
    const v = make('div', 'vol'); v.innerHTML = `<input type="range" min="-60" max="6" step="0.5" aria-label="出力${i + 1}の音量"><output></output>`;
    const [a, o] = v.children, show = () => { o.textContent = r.vol[i] <= -60 ? '-∞' : r.vol[i].toFixed(1); };
    a.value = r.vol[i]; show(); a.oninput = () => { r.vol[i] = +a.value; show(); push(); }; a.ondblclick = () => { a.value = r.vol[i] = 0; show(); push(); };
  }
}

async function connect() {
  if (out) return out;
  opening ??= (async () => {
    try {
      out = await open({ driver: cfg.driver, useMic: cfg.mic === '1' });
      out.onInput = (data, ch) => { if (rec) { rec.push(data, ch); dirty = true; } };
      calls = 0; callsAt = performance.now();
      deviceLabel(); push(); say(out.note || '');
      cfg.rate = out.rate; store.saveSettings(cfg);
      // 同じレートで読み込み済みなら、そのまま渡してすぐ鳴らす
      if (cur && pcm && pcmRate === out.rate) { const at = pos; await sendClips(); push(); seek(at); }
      else if (cur) await load();
      return out;
    } catch (e) { out = null; deviceLabel(); $('lamp').className = 'bad'; throw e; }
    finally { opening = null; }
  })();
  return opening;
}

async function disconnect() {
  const o = out, r = rec; out = null; playing = false; showPlay(); tones(null); deviceLabel();
  await o?.close();
  if (r) await keep(r);
}

/* ---------- 曲 ---------- */
async function decode(name, data, rate) {
  try { return await new OfflineAudioContext(2, 1, rate).decodeAudioData(data); }
  catch { throw new Error(`「${name}」を開けません。コピー防止付きか、対応していない形式です。`); }
}
/** 読み込んだ音を、エンジンに渡す16bitの並びと波形表示用のデータにする */
function toClip(buf) {
  const l = buf.getChannelData(0), r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l, n = buf.length, d = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) { d[i * 2] = Math.max(-1, Math.min(1, l[i])) * 32767; d[i * 2 + 1] = Math.max(-1, Math.min(1, r[i])) * 32767; }
  const pk = new Int16Array(Math.ceil(n / 256) * 2);
  for (let b = 0; b < pk.length / 2; b++) {
    let lo = 32767, hi = -32768;
    for (let i = b * 256, e = Math.min(n, i + 256); i < e; i++) { const v = (d[i * 2] + d[i * 2 + 1]) >> 1; if (v < lo) lo = v; if (v > hi) hi = v; }
    pk[b * 2] = lo; pk[b * 2 + 1] = hi;
  }
  return { pcm: d, peaks: pk };
}
async function sendClips() {
  const id = loadId, list = added();
  await out?.song(0, pcm);
  if (id === loadId) await sendTake();
  for (let slot = 3; slot < TRACKS && id === loadId; slot++) { const l = list.find(x => x.slot === slot); if (l || sent.has(slot)) await sendExtra(slot, l?.t); }
}
const sent = new Set(); // 前の曲のトラックが残らないように、使った場所を覚えておく
const put = async (slot, c, start) => out?.song(slot, c ? c.pcm : new Int16Array(0), c ? Math.round(start * out.rate) : 0);
async function sendExtra(slot, t) { const c = t && extra[t.id]; if (c) sent.add(slot); else sent.delete(slot); await put(slot, c, t?.start ?? 0); }
async function sendTake() {
  const id = loadId, at = s => mics.find(m => m.slot === s);
  const first = mics.length ? at(1) : drum; await put(1, first, first?.start);
  if (id === loadId) await put(2, loop, loop?.start);
  for (const s of MIC_SLOTS.slice(1)) if (id === loadId) await put(s, at(s), at(s)?.start);
}
/** 録音を [ドラム, ミュージック, マイクごと] に分けて開く。マイクが2本以上なら、ドラムは波形を見せるだけ */
async function openTake(t, rate) {
  if (!t) return [null, null, []];
  const start = t.start + (t.shift ?? 0) / 1000;
  const clip = async blob => { try { return { ...toClip(await decode('録音', await (await blob).arrayBuffer(), rate)), start }; } catch (e) { console.error(e); return null; } };
  const lp = chans(t, 'loop').length ? await clip(mixWav(t, 'loop')) : null, list = used(t).slice(0, MIC_SLOTS.length);
  if (list.length < 2) return [chans(t).length ? await clip(mixWav(t)) : null, lp, []];
  const parts = await store.parts(t.id), ms = [];
  for (const [i, c] of list.entries()) { const x = await clip(channelWav(t, c, parts)); if (x) ms.push({ ...x, c, slot: MIC_SLOTS[i] }); }
  if (!ms.length) return [null, lp, []];
  // 全部を足した波形（表示用）
  const peaks = new Int16Array(Math.max(...ms.map(m => m.peaks.length)));
  for (const m of ms) for (let i = 0; i < m.peaks.length; i++) peaks[i] = Math.max(-32768, Math.min(32767, peaks[i] + m.peaks[i]));
  return [{ peaks, start, frames: Math.max(...ms.map(m => m.pcm.length / 2)) }, lp, ms];
}

/** 音源のない項目を作って選ぶ。録音ボタンの直後にも使うので、途中で待たない（待つとSafariで音が出せない） */
function blank() {
  const no = songs.reduce((m, s) => Math.max(m, s.empty ? +(s.name.match(/\d+$/)?.[0] ?? 0) : 0), 0) + 1;
  const s = { id: crypto.randomUUID(), name: `曲なし ${no}`, empty: true, bpm: 120, num: 4, den: 4, offset: 0, countIn: 1, auto: false, order: (songs.at(-1)?.order ?? 0) + 1 };
  songs.push(s); cur = s; cfg.selected = s.id; loadId++; loading = false;
  pcm = new Int16Array(0); pcmRate = out?.rate || cfg.rate; peaks = take = drum = loop = null; takes = []; extra = {}; mics = [];
  showTracks(); showTakes(); showSong(); list(); push(); fit(); seek(startSec(s));
  store.save([s]).catch(e => say(`保存できませんでした（${e.message}）`, true));
}

async function load() {
  const id = ++loadId, song = cur, rate = out?.rate || cfg.rate;
  loading = true; pcm = peaks = drum = loop = take = null; takes = []; extra = {}; mics = []; showTracks(); showTakes(); dirty = true;
  say(`「${song.name}」を読み込んでいます`);
  try {
    const data = song.empty ? null : await store.file(song.id);
    const buf = data && await decode(song.name, data, rate);
    if (id !== loadId) return;
    const found = await store.takes(song.id), last = found.at(-1) || null, d = await openTake(last, rate), more = {}, bad = [];
    for (const t of song.tracks ?? []) {
      if (id !== loadId) return;
      try { more[t.id] = toClip(await decode(t.name, await store.file(t.id), rate)); } catch (e) { console.error(e); bad.push(t.name); }
    }
    if (id !== loadId) return;
    takes = found; take = last; [drum, loop, mics] = d; extra = more; ({ pcm, peaks } = buf ? toClip(buf) : { pcm: new Int16Array(0), peaks: null }); pcmRate = rate; showTracks(); showTakes();
    if (out) { await sendClips(); if (id !== loadId) return; push(); }
    fit(); seek(startSec(song)); say(bad.length ? `開けないトラックがあります: ${bad.join('、')}` : '', !!bad.length);
    if (song.auto && !song.autoRes) detect(song);
  } finally { if (id === loadId) { loading = false; dirty = true; } }
}

/** 曲を解析して、BPMと1小節目を決める */
const detect = guard(async song => {
  const { x, rate } = reduce(pcm, pcmRate), worker = new Worker('analyze.js', { type: 'module' });
  say(`「${song.name}」のテンポを解析しています`);
  const r = await new Promise((ok, ng) => { worker.onmessage = e => ok(e.data); worker.onerror = () => ng(new Error('テンポを解析できませんでした。手入力にしてください。')); worker.postMessage({ x, rate, perBar: song.num }, [x.buffer]); }).finally(() => worker.terminate());
  if (!song.auto || !songs.includes(song)) return;
  if (!r.result) { await edit({ auto: false }, song, false); say(`「${song.name}」はテンポを判定できませんでした。手入力で合わせてください。`); return; }
  const { bpm, offset, steady } = r.result;
  await edit({ bpm, offset: Math.round(offset * 1e5) / 1e5, shift: 0 }, song, false);
  if (steady < .6) say(`自動: ${bpm} BPM。テンポが揺れる曲のようなので、クリックがずれるかもしれません。`, true);
  else say(`自動: ${bpm} BPM。違うときは「÷2」「×2」「1拍ずらす」で直せます。`);
});

const select = guard(async song => {
  if (playing) { say('再生中は曲を切り替えられません。止めてから選んでください。'); return; }
  if (!song || song === cur) return;
  cur = song; cfg.selected = song.id; showSong(); list(); push();
  await load();
});
const step = d => { const i = songs.indexOf(cur) + d; if (songs[i]) select(songs[i]); };

function list() {
  $('songs').replaceChildren(...songs.map((s, i) => {
    const li = document.createElement('li');
    li.tabIndex = 0; li.setAttribute('aria-current', String(s === cur));
    for (const t of [i + 1, s.name, s.bpm]) { const e = document.createElement('span'); e.textContent = t; li.append(e); }
    li.onclick = () => select(s); li.onkeydown = e => { if (e.key === 'Enter') select(s); };
    return li;
  }));
  if (!songs.length) { const li = document.createElement('li'); li.style.display = 'block'; li.style.padding = '12px 10px'; li.textContent = '「追加」で音源を選びます。曲なしで録るときは、そのまま「録音」を押してください。'; $('songs').append(li); }
  for (const id of ['up', 'down', 'del']) $(id).disabled = !cur;
}

const addFiles = guard(async files => {
  if (playing) { say('再生中は曲を追加できません。'); return; }
  navigator.storage?.persist?.();
  let last = null; const bad = [];
  for (const f of files) {
    say(`「${f.name}」を保存しています`);
    const song = { id: crypto.randomUUID(), name: f.name.replace(/\.[^.]+$/, ''), bpm: 120, num: 4, den: 4, offset: 0, countIn: 1, auto: true, order: (songs.at(-1)?.order ?? 0) + 1 };
    const data = await f.arrayBuffer();
    try { await decode(f.name, data.slice(0), cfg.rate); } catch { bad.push(f.name); continue; }
    await store.add(song, data);
    songs.push(song); last ??= song;
  }
  list();
  if (last) await select(last); else say();
  if (bad.length) say(`追加できませんでした（コピー防止付きか、対応していない形式）: ${bad.join('、')}`, true);
});

/* ---------- トラックを足す ---------- */
const addTracks = guard(async files => {
  if (!files.length) return;
  if (playing || loading) { say('止めてからトラックを足してください。'); return; }
  if (!cur) { blank(); await sendClips(); }
  const song = cur, id = loadId, bad = []; let full = false;
  loading = true;
  try {
    for (const f of files) {
      const slot = Array.from({ length: TRACKS - 3 }, (_, i) => i + 3).find(n => !song.tracks?.some(t => t.slot === n));
      if (!slot) { full = true; break; }
      say(`「${f.name}」を足しています`);
      const data = await f.arrayBuffer(); let c;
      try { c = toClip(await decode(f.name, data.slice(0), pcmRate)); } catch { bad.push(f.name); continue; }
      const t = { id: crypto.randomUUID(), name: f.name.replace(/\.[^.]+$/, ''), slot, start: 0 };
      await store.addTrack({ ...song, tracks: [...song.tracks ?? [], t] }, t.id, data);
      (song.tracks ??= []).push(t);
      if (id !== loadId) return;
      extra[t.id] = c; await sendExtra(slot, t);
    }
  } finally { if (id === loadId) { loading = false; showTracks(); push(); fit(); seek(startSec(song)); } }
  if (bad.length || full) say([bad.length && `足せませんでした（コピー防止付きか、対応していない形式）: ${bad.join('、')}`, full && `足せるのは${TRACKS - 3}本までです。`].filter(Boolean).join(' '), true); else say();
});
const dropTrack = async t => {
  if (playing || loading) { say('止めてから削除してください。'); return; }
  await store.removeTrack({ ...cur, tracks: cur.tracks.filter(x => x !== t) }, t.id);
  cur.tracks.splice(cur.tracks.indexOf(t), 1); delete extra[t.id]; showTracks(); await sendExtra(t.slot); push(); fit(); seek(startSec(cur));
};
/** 音源の頭を再生位置に置く。もう一度押すと曲の頭に戻す */
const placeTrack = guard(async t => {
  if (playing || loading) { say('止めてから動かしてください。'); return; }
  const before = snap(cur); t.start = t.start ? 0 : Math.round(pos * 1e5) / 1e5; remember(cur, before);
  out?.move(t.slot, Math.round(t.start * out.rate)); await store.save([cur]); showTracks(); push(); clampView(); dirty = true;
});

function showSong() {
  const on = !!cur;
  for (const id of ['bpm', 'sig', 'count', 'tap', 'here', 'snap', 'auto', 'manual', 'half', 'double', 'shift']) $(id).disabled = !on || (cur.empty && (id === 'auto' || id === 'snap'));
  const auto = !!cur?.auto; $('auto').setAttribute('aria-pressed', String(on && auto)); $('manual').setAttribute('aria-pressed', String(on && !auto));
  document.querySelector('.only-auto').hidden = !auto; document.querySelector('.only-manual').hidden = auto;
  document.querySelectorAll('[data-nudge]').forEach(b => b.disabled = !on);
  for (const id of ['sub', 'change', 'cycle', 'mark', 'marks']) $(id).disabled = !on;
  $('off').textContent = on ? cur.offset.toFixed(3) : '-';
  if (on) { $('count').value = cur.countIn; $('sub').value = cur.sub ?? 1; }
  $('cycle').setAttribute('aria-pressed', String(!!cur?.cycle?.on));
  $('marks').replaceChildren(new Option('マーカー', ''), ...(cur?.markers ?? []).map((m, i) => new Option(`${i + 1} ${m.name}（${barsText(cur, m.t, false).split('.')[0]}小節）`, i)));
  tempoKey = ''; showTempo();
}
/* 取り消し。曲の設定（テンポ、1小節目、マーカー、トラックの位置など）だけを戻す。削除は「本当に？」で防ぐ */
const UNDO = ['bpm', 'num', 'den', 'offset', 'shift', 'countIn', 'auto', 'autoRes', 'manual', 'changes', 'markers', 'sub', 'cycle'];
const snap = s => JSON.stringify([UNDO.map(k => s[k] ?? null), (s.tracks ?? []).map(t => [t.id, t.start])]);
const undos = [], redos = [];
function remember(song, before) { if (snap(song) === before) return; undos.push({ song, before }); if (undos.length > 200) undos.shift(); redos.length = 0; showUndo(); }
const showUndo = () => { $('undo').disabled = !undos.length; $('redo').disabled = !redos.length; };
const undo = guard(async back => {
  const [from, to] = back ? [undos, redos] : [redos, undos], u = from.pop(); if (!u) return;
  const { song } = u, [vals, starts] = JSON.parse(u.before);
  to.push({ song, before: snap(song) });
  UNDO.forEach((k, i) => { if (vals[i] === null) delete song[k]; else song[k] = vals[i]; });
  for (const [id, start] of starts) { const t = song.tracks?.find(x => x.id === id); if (t) t.start = start; }
  showUndo(); await store.save([song]);
  if (song !== cur) { await select(song); return; }
  for (const t of song.tracks ?? []) out?.move(t.slot, Math.round(t.start * out.rate));
  showSong(); list(); showTracks(); push(); dirty = true; say(back ? '取り消しました' : 'やり直しました');
});

const edit = guard(async (change, song = cur, undoable = true) => {
  if (!song) return;
  const before = snap(song);
  const here = song === cur, atStart = here && !playing && Math.abs(pos - startSec(song)) < 1e-3;
  Object.assign(song, change);
  // 自動と手入力の値は別々に覚えておき、切り替えても消えないようにする
  song[song.auto ? 'autoRes' : 'manual'] = { bpm: song.bpm, offset: song.offset, shift: song.shift ?? 0 };
  if (undoable) remember(song, before);
  list(); if (here) { showSong(); push(); dirty = true; if (atStart) seek(startSec(song)); }
  await store.save([song]);
});
const byHand = change => edit({ auto: false, ...change }); // 自分で数字を入れたら手入力に切り替える

/* ---------- 途中のテンポ変化 ---------- */
/** BPMと拍子の欄は、再生位置の区間の値を出す。そこを書き換えるとその区間が変わる */
let tempoKey = '';
function showTempo() {
  const k = cur && segAt(cur, pos), key = k ? `${cur.id}|${k.i}|${k.bpm}|${k.num}/${k.den}|${Math.abs(k.start - pos) < 1e-3}` : '';
  if (key === tempoKey) return; tempoKey = key;
  if (document.activeElement !== $('bpm')) $('bpm').value = k ? k.bpm : '';
  if (k) $('sig').value = `${k.num}/${k.den}`;
  const here = k?.i > 0 && Math.abs(k.start - pos) < 1e-3;
  $('change').querySelector('span').textContent = here ? '変化を消す' : 'ここで変える';
  $('tempolabel').textContent = k?.i ? `${k.bar + 1}小節目から` : '';
}
/** 再生位置の区間を書き換える。0番は曲そのものの設定 */
function tempo(change) {
  const k = segAt(cur, pos);
  if (!k.i) return byHand(change);
  return edit({ changes: cur.changes.map(c => c === k.c ? { ...c, ...change } : c) });
}
$('change').onclick = () => {
  if (playing) { say('止めてから押してください。'); return; }
  const k = segAt(cur, pos);
  if (k.i && Math.abs(k.start - pos) < 1e-3) { edit({ changes: cur.changes.filter(c => c !== k.c) }); say(`${k.bar + 1}小節目の変化を消しました。`); return; }
  const b = Math.round(barAt(cur, pos));
  if (b < 1) { say('2小節目より後に再生位置を置いてから押してください。'); return; }
  const have = segs(cur).find(x => x.bar === b);
  if (!have) edit({ changes: [...cur.changes ?? [], { bar: b + 1, bpm: k.bpm, num: k.num, den: k.den }] });
  seek(barTime(cur, b)); say(`${b + 1}小節目から変えます。BPMと拍子を入れてください。`);
};

/* ---------- マーカーとサイクル ---------- */
const markAt = () => (cur?.markers ?? []).findIndex(m => Math.abs(m.t - pos) < 1e-3);
$('mark').onclick = () => {
  const t = barTime(cur, Math.max(0, Math.round(barAt(cur, pos)))), name = prompt('マーカーの名前', `マーカー${(cur.markers?.length ?? 0) + 1}`);
  if (name === null) return;
  edit({ markers: [...(cur.markers ?? []).filter(m => Math.abs(m.t - t) > 1e-3), { t, name: name.trim() || 'マーカー' }].sort((a, b) => a.t - b.t) }); seek(t);
};
$('unmark').onclick = () => { const i = markAt(); if (i >= 0) edit({ markers: cur.markers.filter((_, n) => n !== i) }); };
const jump = i => { const m = cur?.markers?.[i]; if (m && !rec) seek(m.t); };
$('marks').onchange = () => { jump(+$('marks').value); $('marks').value = ''; $('marks').blur(); };
/** サイクルの範囲がなければ、再生位置の小節から4小節にする */
const cycle = guard(async () => {
  if (!cur) return;
  if (!cur.cycle) { const b = Math.max(0, Math.floor(barAt(cur, pos) + 1e-6)); cur.cycle = { a: barTime(cur, b), b: barTime(cur, b + 4), on: false }; say('範囲は、上の小節番号の帯をドラッグして決められます。'); }
  cur.cycle.on = !cur.cycle.on; $('cycle').setAttribute('aria-pressed', String(cur.cycle.on)); push(); dirty = true; await store.save([cur]);
});
$('cycle').onclick = cycle;

/* ---------- 再生 ---------- */
function showPlay() {
  const b = $('play'); b.setAttribute('aria-pressed', String(playing));
  b.querySelector('path').setAttribute('d', playing ? 'M3 3h10v10H3z' : 'M4 2l10 6-10 6z');
  b.querySelector('span').textContent = playing ? '停止' : '再生';
  $('rec').setAttribute('aria-pressed', String(!!rec)); $('rec').querySelector('span').textContent = rec ? '録音中' : '録音';
}
const toggle = guard(async () => {
  if (rec) { await finish(); return; }
  if (playing) { playing = false; wantUntil = performance.now() + 250; out?.stop(); showPlay(); return; }
  if (!cur) { say('「追加」で曲を選ぶか、「曲なし」を押してください。'); return; }
  const fresh = !out; await connect();
  if (loading || !pcm) { if (!fresh) say('読み込みが終わるまで少し待ってください。'); return; }
  tones(null);
  if (pos >= endSec() - .01) seek(startSec(cur));
  await out.play(); playing = true; posAt = performance.now(); wantUntil = posAt + 250; showPlay();
});
const record = guard(async () => {
  if (rec) { await finish(); return; }
  if (playing) { say('再生を止めてから録音してください。'); return; }
  const made = !cur; if (made) blank();
  if (ipad && cfg.mic === '0') { cfg.mic = $('mic').value = '1'; disconnect().catch(() => {}); } // 録音にはマイクが要る
  await connect();
  if (loading || !pcm) { say('読み込みが終わるまで少し待ってください。'); return; }
  if (made) await sendClips();
  let split = cfg.loop === '1' && !ipad;
  if (split && out.hasInput) {
    for (let i = 0; i < 20 && !ins; i++) await new Promise(r => setTimeout(r, 50));
    if (ins < 4) { say(`入力が${ins}本しか届いていないので、ミュージックを分けて録れません。AMS-44をつなぐか、出力の設定の「入力」を「全部ドラム」にしてください。`, true); return; }
  }
  if (!out.hasInput) { say('マイクの入力が見つかりません。AMS-44の接続と、マイクの許可を確認してください。', true); return; }
  tones(null);
  if (songEnd() && pos >= songEnd() - .01) seek(startSec(cur));
  // 聞いてから叩いた音が届くまでの遅れの分、前にずらして置く
  rec = new Recorder({ id: crypto.randomUUID(), songId: cur.id, no: (takes.at(-1)?.no ?? 0) + 1, date: Date.now(), rate: out.rate, start: pos - out.latency / out.rate, ...(split && { loop: true, loopMute: !!songEnd() }) });
  showTracks(); push(); await out.record(); playing = true; posAt = performance.now(); wantUntil = posAt + 250; showPlay();
  say(split ? `録音中（入力1・2=ミュージック、3・4=ドラム）${pa() && !cfg.click.mute ? '。クリックがAからも出ているので、ミュージック側に入ります' : ''}` : out.micName ? `録音中: ${out.micName}` : '録音中');
});
async function finish() {
  const r = rec; playing = false; wantUntil = performance.now() + 250; showPlay();
  await out?.stop(); await out?.recordEnd();
  await keep(r);
}
/** 録音を保存して、ドラムのトラックに置く */
async function keep(r) {
  if (rec !== r) return;
  loading = true; rec = null; showPlay(); say('録音を保存しています');
  try {
    const t = await r.end();
    if (r.error) throw new Error(`録音を最後まで保存できませんでした（${r.error.message}）。端末の空き容量を確認してください。`);
    if (!t.frames) throw new Error('マイクの音が届きませんでした。録音は残っていません。');
    takes.push(t); await useTake(t);
    const quiet = !used(t).length, noMusic = t.loop && takePeak(t, 'loop') < .001;
    if (quiet) say(`録音しましたが、ドラムがほぼ無音です。${t.loop ? 'マイクを3番と4番の端子に挿しているか、' : ''}入力つまみとマイクを確認してください。`, true);
    else if (noMusic) say('ドラムは録れましたが、ミュージックが無音です。AMS-44のLOOPBACKをオン、切替スイッチをMUSICにして、曲がAMS-44から鳴っているか確認してください。', true);
    else say(t.loop ? `ミュージックとドラムを別々に録音しました。${t.loopMute ? '曲と二重になるので、ミュージックはミュートしてあります。' : ''}` : used(t).length > 1 ? `録音しました（マイク${used(t).length}本）。マイクごとに音量とパンを決めると、「ドラムだけ保存」でその通りにまとめます。` : '録音しました');
  } finally { loading = false; showTracks(); push(); dirty = true; movie.changed(); }
}
async function useTake(t) {
  take = t; showTakes(); [drum, loop, mics] = await openTake(t, out?.rate || cfg.rate); showTracks(); dirty = true;
  await sendTake(); push(); if (cur) seek(startSec(cur));
}
function seek(sec) {
  pos = sec; posAt = performance.now(); wantUntil = posAt + 150;
  out?.seek(Math.round(sec * out.rate));
  if (sec < view.start || sec > view.start + view.span) { view.start = sec - view.span * .1; dirty = true; }
}
function tones(button) {
  document.querySelectorAll('[data-tone]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
  out?.tone(button ? +button.dataset.tone : 0, button ? +button.dataset.hz : 0);
}

const hold = {}, els = {}; // elsはトラックの見出し（オケなどの名前か、足したトラックのidごと）
function meter(name, peak, m = els[name].querySelector('.meter')) {
  const db = peak > 0 ? 20 * Math.log10(peak) : -99, now = performance.now(), x = v => Math.max(0, Math.min(100, (v + 60) / 60 * 100));
  const h = hold[name] ??= { db: -99, t: 0, bar: -99 };
  h.bar = Math.max(db, h.bar - 2.5);
  if (db >= h.db || now - h.t > 1500) { h.db = db; h.t = now; }
  m.children[0].style.width = x(h.bar) + '%'; m.children[1].style.left = `calc(${x(h.db)}% - ${h.db > -60 ? 2 : 0}px)`;
  m.classList.toggle('clip', h.db > -0.05);
}
function inputs(n, peaks) {
  const box = $('inputs'), split = rec ? rec.take.loop : cfg.loop === '1' && !ipad; ins = n; n = Math.min(n, 4);
  const key = n + (split ? 's' : ''); if (box.dataset.key !== key) box.innerHTML = Array.from({ length: n }, (_, i) => `<div>${split && i < 2 ? '曲' : ''}${i + 1}<div class="meter" data-in="${i}"><i></i><s></s></div></div>`).join('');
  box.dataset.key = key;
  for (let i = 0; i < n; i++) meter(`in${i}`, peaks[i], box.querySelector(`[data-in="${i}"]`));
}
async function poll() {
  const o = out;
  if (o) try {
    const s = await o.status(), now = performance.now();
    if (o === out) {
      if (s.calls !== calls) { calls = s.calls; callsAt = now; }
      const dead = s.dead || (now - callsAt > 2000 ? '音声が止まりました' : '');
      if (dead) { await disconnect(); $('lamp').className = 'bad'; say(`${dead}。USBと電源を確認して「再生」か「つなぎ直す」を押してください。`, true); }
      else if (s.data) {
        // 押した直後は、古い状態で画面を戻さない
        if (now > wantUntil) {
          if (playing && !s.data[0]) { playing = false; showPlay(); o.stop(); if (cur) seek(startSec(cur)); }
          else { pos = s.data[1] / o.rate; posAt = now; }
        }
        const micLv = l => s.data[2 + l.slot] * toGain(micCfg(l.mic).db), ml = micLanes();
        for (const l of lanes()) if (els[l.key]) meter(l.key, l.mic != null ? micLv(l) : l.key === 'drum' && ml.length ? Math.max(0, ...ml.map(micLv)) * loudest(l) : s.data[2 + l.slot] * loudest(l));
        inputs(s.data[INPUTS], s.data.slice(INPUTS + 1));
      }
    }
  } catch (e) { console.error(e); }
  setTimeout(poll, 40);
}

/* ---------- 波形 ---------- */
const canvas = $('wave'), g = canvas.getContext('2d');
const RULER = 26, lane = key => { const e = els[key]; return [e.offsetTop - canvas.parentElement.offsetTop, e.offsetHeight]; };
const drumEnd = () => drum ? drum.start + (drum.frames ?? drum.pcm.length / 2) / pcmRate : 0;
/** 曲の終わり（足したトラックも含めて一番長い音源）。音源がなければ0 */
const songEnd = () => Math.max((pcm?.length ?? 0) / 2 / pcmRate || 0, ...added().map(({ t }) => extra[t.id] ? t.start + extra[t.id].pcm.length / 2 / pcmRate : 0));
/** 再生が終わる位置。曲がなければ録音の終わり、それもなければ終わりはない */
const endSec = () => songEnd() || drumEnd() || Infinity;
/** 画面に表示する長さ */
const length = () => songEnd() || (pcm ? Math.max(30, drumEnd(), playing ? pos + 15 : 0) : 10);
function fit() { const s = cur ? Math.min(0, startSec(cur)) : 0; view = { start: s, span: length() - s }; dirty = true; }
function clampView() {
  const lo = cur ? Math.min(0, startSec(cur)) : 0, full = length() - lo;
  view.span = Math.max(.05, Math.min(full, view.span)); view.start = Math.max(lo, Math.min(lo + full - view.span, view.start)); dirty = true;
}
function zoom(f, at = .5) { const t = view.start + view.span * at; view.span = Math.max(.05, Math.min(length() + 20, view.span * f)); view.start = t - view.span * at; clampView(); }

function draw() {
  const w = canvas.clientWidth, h = canvas.clientHeight, k = devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * k) || canvas.height !== Math.round(h * k)) { canvas.width = Math.round(w * k); canvas.height = Math.round(h * k); dirty = true; }
  if (!dirty) return;
  dirty = false;
  const px = w / view.span, X = t => (t - view.start) * px, [clickTop] = lane('click');
  g.setTransform(k, 0, 0, k, 0, 0);
  g.fillStyle = '#0b0d12'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#12151d'; g.fillRect(0, 0, w, RULER);
  if (cur) {
    const list = segs(cur), t1 = view.start + view.span, sub = cur.sub ?? 1, end = length();
    const by = [1, 2, 4, 8, 16, 32, 64, 128].find(n => n * barSec(segAt(cur, view.start + view.span / 2)) * px >= 48) || 256;
    g.font = '11px "SF Mono",Menlo,Consolas,monospace'; g.textBaseline = 'middle';
    if (cur.cycle) { const a = X(cur.cycle.a), b = X(cur.cycle.b); g.fillStyle = cur.cycle.on ? 'rgba(61,255,162,.3)' : 'rgba(146,155,176,.18)'; g.fillRect(a, 0, b - a, RULER); if (cur.cycle.on) { g.fillStyle = 'rgba(61,255,162,.05)'; g.fillRect(a, RULER, b - a, h - RULER); } }
    list.forEach((k, i) => {
      // 区間ごとに、拍の線とクリックの位置を描く。細かすぎるときは小節だけ
      const beat = beatSec(k), unit = beat / sub, stop = Math.min(t1, list[i + 1]?.start ?? Infinity);
      const every = unit * px >= 4 ? 1 : beat * px >= 4 ? sub : k.num * sub * by, first = i ? 0 : -cur.countIn * k.num * sub;
      if (beat * px >= 14) { g.fillStyle = '#161b26'; for (let j = Math.max(i ? 0 : -1e9, Math.floor((view.start - k.start) / beat)); ; j++) { const t = k.start + j * beat; if (t > stop) break; g.fillRect(Math.round(X(t)), RULER, 1, h - RULER); } }
      for (let j = Math.max(first, Math.floor((view.start - k.start) / unit / every) * every); ; j += every) {
        const t = k.start + j * unit, x = X(t); if (t >= stop || t > end) break;
        const lv = ((j % (k.num * sub)) + k.num * sub) % (k.num * sub) === 0 ? 0 : j % sub === 0 ? 1 : 2;
        g.fillStyle = ['#c2ff3d', '#6d8f2c', '#4a5f22'][lv]; g.fillRect(Math.round(x), clickTop + [30, 46, 54][lv], Math.min(3, Math.max(1, unit * px / 4)), [64, 32, 16][lv]);
      }
      if (i) { const x = X(k.start); g.fillStyle = '#ffb454'; g.fillRect(Math.round(x), RULER, 1, h - RULER); g.fillText(`♩=${k.bpm} ${k.num}/${k.den}`, x + 4, clickTop + 12); }
    });
    for (let b = Math.floor(barAt(cur, view.start) / by) * by; ; b += by) {
      const x = X(barTime(cur, b)); if (x > w) break;
      g.fillStyle = '#283044'; g.fillRect(Math.round(x), RULER, 1, h - RULER);
      g.fillStyle = '#4a546c'; g.fillRect(Math.round(x), 14, 1, RULER - 14); g.fillStyle = '#a9b3c9'; g.fillText(b + 1, x + 4, 12);
    }
    for (const m of cur.markers ?? []) { const x = X(m.t); if (x < -200 || x > w) continue; g.fillStyle = '#ff4da6'; g.fillRect(Math.round(x), 0, 2, h); const tw = g.measureText(m.name).width + 8; g.fillRect(x, RULER - 13, tw, 13); g.fillStyle = '#0b0d12'; g.fillText(m.name, x + 4, RULER - 6); }
  }
  const wave = (name, { pcm, peaks }, start, rate, back, front) => {
    const [y, high] = lane(name), top = y + 6, half = (high - 12) / 2, mid = top + half, a = Math.max(0, X(start)), b = Math.min(w, X(start + peaks.length * 128 / rate));
    if (b <= a) return;
    g.fillStyle = back ?? front; if (!back) g.globalAlpha = .14; g.fillRect(a, top, b - a, half * 2); g.globalAlpha = 1;
    // 芯と、その外側の薄い光を1回ずつまとめて塗る（ぼかしはiPadで重いので使わない）
    const core = new Path2D(), glow = new Path2D();
    const per = rate / px, raw = pcm && per < 256, n = raw ? pcm.length / 2 : peaks.length / 2, size = raw ? 1 : 256;
    for (let x = Math.floor(a); x < b; x++) {
      const s = (view.start + x / px - start) * rate / size; let lo = 32767, hi = -32768;
      for (let i = Math.max(0, Math.floor(s)), e = Math.min(n, Math.max(i + 1, Math.floor(s + per / size) + (raw ? 1 : 0))); i < e; i++) {
        const v0 = raw ? (pcm[i * 2] + pcm[i * 2 + 1]) >> 1 : peaks[i * 2], v1 = raw ? v0 : peaks[i * 2 + 1];
        if (v0 < lo) lo = v0; if (v1 > hi) hi = v1;
      }
      if (hi >= lo) { const t = mid - hi / 32768 * half, v = Math.max(1, (hi - lo) / 32768 * half); core.rect(x, t, 1, v); glow.rect(x - 2, Math.max(top, t - 3), 5, Math.min(half * 2, v + 6)); }
    }
    g.fillStyle = front; g.globalAlpha = .28; g.fill(glow); g.globalAlpha = 1; g.fill(core);
  };
  if (peaks) wave('oke', { pcm, peaks }, 0, pcmRate, '#0c2630', '#22d3ee');
  for (const l of added()) if (extra[l.key]) wave(l.key, extra[l.key], l.t.start, pcmRate, null, l.color);
  if (rec) { wave('drum', { peaks: rec.views[0].peaks }, rec.take.start, rec.take.rate, '#3a0d18', '#ff4d5e'); if (rec.take.loop) wave('loop', { peaks: rec.views[1].peaks }, rec.take.start, rec.take.rate, null, FIXED.loop.color); }
  else { if (drum) wave('drum', drum, drum.start, pcmRate, '#2e1022', '#ff4da6'); if (loop && els.loop) wave('loop', loop, loop.start, pcmRate, null, FIXED.loop.color); for (const m of mics) if (els['mic' + m.c]) wave('mic' + m.c, m, m.start, pcmRate, null, '#ff8fd0'); }
  if (cur) { const x = X(cur.offset); g.fillStyle = '#ffc83d'; g.fillRect(Math.round(x), 0, 1, h); g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 7, 0); g.lineTo(x, 8); g.fill(); }
  g.fillStyle = '#262c3b'; for (const l of lanes()) if (els[l.key]) g.fillRect(0, lane(l.key)[0] - 1, w, 1);
}
function frame() {
  let t = playing ? pos + Math.min(.2, (performance.now() - posAt) / 1000) : pos;
  // サイクル中は、範囲の終わりを越えた分を頭に回して表示する
  const c = cur?.cycle; if (playing && !rec && c?.on && pos < c.b && t >= c.b) t = c.a + (t - c.b);
  // 拡大中は再生位置に合わせてページをめくる
  if (playing && !touches.size && (t > view.start + view.span || t < view.start)) { view.start = t - view.span * .05; clampView(); }
  if (!movie?.shown) draw();
  $('cursor').style.transform = `translateX(${Math.round((t - view.start) / view.span * canvas.clientWidth)}px)`;
  $('bars').textContent = cur ? barsText(cur, t) : '-.-.---'; $('time').textContent = timeText(t);
  if (!playing) showTempo();
  $('unmark').disabled = markAt() < 0;
  if (!$('stage').hidden) showStage(t);
  requestAnimationFrame(frame);
}

const touches = new Map(); let drag = null;
const box = $('view'), at = e => (e.clientX - box.getBoundingClientRect().left) / box.clientWidth;
const ruler = e => e.clientY - box.getBoundingClientRect().top < RULER;
box.onpointerdown = e => { if (e.button) return; try { box.setPointerCapture(e.pointerId); } catch {} touches.set(e.pointerId, at(e)); drag = { x: at(e), start: view.start, moved: touches.size > 1, cycle: cur && !rec && ruler(e) && touches.size === 1 }; };
box.onpointermove = e => {
  if (!touches.has(e.pointerId)) return;
  const before = [...touches.values()]; touches.set(e.pointerId, at(e)); const now = [...touches.values()];
  if (now.length === 2) {
    const d0 = Math.abs(before[0] - before[1]), d1 = Math.abs(now[0] - now[1]), m0 = (before[0] + before[1]) / 2, m1 = (now[0] + now[1]) / 2;
    if (d0 > .01 && d1 > .01) { const t = view.start + view.span * m0; view.span *= d0 / d1; view.start = t - view.span * m1; clampView(); }
    drag.moved = true;
  } else if (now.length === 1) {
    if (Math.abs(at(e) - drag.x) * box.clientWidth > 8) drag.moved = true;
    if (drag.moved && drag.cycle) {
      // 小節の線に合わせて、最低1小節
      let [a, b] = [drag.x, at(e)].map(x => Math.round(barAt(cur, view.start + x * view.span))).sort((p, q) => p - q); if (a === b) b++;
      cur.cycle = { a: barTime(cur, a), b: barTime(cur, b), on: true }; dirty = true;
    } else if (drag.moved) { view.start -= (now[0] - before[0]) * view.span; clampView(); }
  }
};
box.onpointerup = box.onpointercancel = e => {
  const had = touches.delete(e.pointerId);
  if (had && drag.cycle && drag.moved) { $('cycle').setAttribute('aria-pressed', 'true'); push(); store.save([cur]).catch(err => say(err.message, true)); say(`サイクル: ${barsText(cur, cur.cycle.a, false).split('.')[0]}〜${barsText(cur, cur.cycle.b - 1e-3, false).split('.')[0]}小節`); return; }
  if (had && e.type === 'pointerup' && !drag.moved && cur && !rec) seek(Math.max(Math.min(0, startSec(cur)), Math.min(length(), view.start + at(e) * view.span)));
};
box.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey) zoom(Math.exp(e.deltaY * .002), at(e)); else { view.start += (e.deltaX || e.deltaY) / 800 * view.span; clampView(); }
}, { passive: false });

/* ---------- 画面の部品 ---------- */
function buildTrack(l) {
  const name = l.key, el = els[name] = Object.assign(document.createElement('div'), { className: 'track' });
  el.dataset.track = l.t ? 'extra' : name; if (l.color) el.style.setProperty('--c', l.color);
  el.innerHTML = `<div class="r"><strong></strong>${name === 'click' ? '<select aria-label="音色"><option value="0">電子音</option><option value="1">木</option><option value="2">チッ</option></select>' : name === 'drum' ? '<select id="take" aria-label="録音"></select>' : ''}${name === 'click' ? '' : '<button data-k="solo" title="ソロ（このトラックだけ鳴らす）">S</button>'}<button data-k="mute" title="ミュート">M</button></div>
    ${[0, 1].map(n => `<div class="r"><button data-route="${n}"></button><input type="range" min="-60" max="${name === 'click' ? 18 : 12}" step="0.5"><output></output></div>`).join('')}${l.t ? '<div class="r"><div class="meter"><i></i><s></s></div><button class="s" data-k="place"></button><button class="s" data-k="del">削除</button></div>' : '<div class="meter"><i></i><s></s></div>'}${name === 'drum' ? '<div class="r"><button class="w x" id="save" title="曲やクリックを入れず、ドラムだけを1つのWAVで保存する">ドラムだけ保存</button><button class="w" id="split" title="マイクごとに分けたWAVで保存する">マイク別</button><button class="w" id="tomovie" title="この録音と同じ演奏の動画を探して合わせる">動画</button><button class="w" id="deltake">削除</button></div><div class="r"><span class="lab" title="録音が遅れて聞こえるときは−へ">ずれ</span><input type="range" id="tshift" min="-100" max="100" step="1" aria-label="録音のずれ（ミリ秒）"><output id="tshiftv"></output></div><div class="r" id="inputs"></div>' : ''}`;
  const title = el.querySelector('strong'); title.textContent = title.title = l.name;
  const mute = el.querySelector('[data-k=mute]'), show = () => mute.setAttribute('aria-pressed', String(muted(l)));
  el.querySelectorAll('input:not(#tshift)').forEach((range, n) => {
    const put = db => { lv(l)[n] = db; range.value = db; range.nextElementSibling.textContent = dbText(db); keepLane(l); push(); };
    range.oninput = () => put(+range.value); range.ondblclick = () => put(LEVEL[name] ?? 0);
  });
  const so = el.querySelector('[data-k=solo]');
  if (so) { so.setAttribute('aria-pressed', String(solo.has(name))); so.onclick = () => { if (solo.has(name)) solo.delete(name); else solo.add(name); for (const k in els) els[k].querySelector('[data-k=solo]')?.setAttribute('aria-pressed', String(solo.has(k))); push(); }; }
  mute.onclick = () => { if (name === 'loop' && rec) return; setMute(l, !muted(l)); show(); push(); };
  el.querySelectorAll('[data-route]').forEach(b => b.onclick = () => flip(l, b.mask));
  if (l.t) {
    const place = el.querySelector('[data-k=place]'); place.textContent = l.t.start ? '頭へ' : '位置'; place.title = l.t.start ? '曲の頭に戻す' : 'この音源の頭を、今の再生位置に置く';
    place.onclick = () => placeTrack(l.t); twice(el.querySelector('[data-k=del]'), () => dropTrack(l.t));
  }
  const sel = el.querySelector('select');
  if (name === 'click') { sel.value = cfg.sound; sel.onchange = () => { cfg.sound = +sel.value; push(); sel.blur(); }; }
  show();
  return el;
}
/** マイクのトラック。名前を押すと名前を変えられる */
function buildMic(l) {
  const el = els[l.key] = Object.assign(document.createElement('div'), { className: 'track' }), m = micCfg(l.mic);
  el.dataset.track = 'mic';
  el.innerHTML = `<div class="r"><strong title="押すと名前を変えられます"></strong><button data-k="solo" title="ソロ（このマイクだけ鳴らす）">S</button><button data-k="mute" title="ミュート">M</button></div>
    <div class="r"><span class="lab">音量</span><input type="range" data-k="db" min="-60" max="12" step="0.5" aria-label="音量"><output></output></div>
    <div class="r"><span class="lab">パン</span><input type="range" data-k="pan" min="-100" max="100" step="5" aria-label="パン"><output></output></div>
    <div class="meter"><i></i><s></s></div>`;
  const title = el.querySelector('strong'); title.textContent = l.name;
  title.onclick = () => { const v = prompt('マイクの名前（空にすると元に戻ります）', micName(l.mic)); if (v === null) return; m.name = v.trim() || undefined; title.textContent = micName(l.mic); push(); };
  const text = { db: dbText, pan: v => v ? (v < 0 ? 'L' : 'R') + Math.abs(v) : 'C' };
  el.querySelectorAll('input').forEach(r => {
    const k = r.dataset.k, put = v => { m[k] = v; r.value = v; r.nextElementSibling.textContent = text[k](v); ready = null; push(); };
    r.value = m[k]; r.nextElementSibling.textContent = text[k](m[k]);
    r.oninput = () => put(+r.value); r.ondblclick = () => put(0);
  });
  const so = el.querySelector('[data-k=solo]'), mute = el.querySelector('[data-k=mute]'), show = () => mute.setAttribute('aria-pressed', String(m.mute));
  so.setAttribute('aria-pressed', String(solo.has(l.key)));
  so.onclick = () => { if (solo.has(l.key)) solo.delete(l.key); else solo.add(l.key); for (const k in els) els[k].querySelector('[data-k=solo]')?.setAttribute('aria-pressed', String(solo.has(k))); ready = null; push(); };
  mute.onclick = () => { m.mute = !m.mute; show(); ready = null; push(); };
  show();
  return el;
}
/** トラックの並びを作り直す。元からある3本はそのまま使い、足した分だけ入れ替える */
function showTracks() {
  const list = lanes(), box = $('lanes');
  const keep = new Set(list.map(l => l.key));
  for (const key in els) if (!(key in cfg) || key === 'loop') { els[key].remove(); delete els[key]; delete hold[key]; if (!keep.has(key)) solo.delete(key); }
  box.style.gridTemplateRows = ['26px', ...list.map(l => l.t ? '158px' : l.mic != null ? '134px' : { oke: 'minmax(146px,1fr)', loop: '130px', drum: 'minmax(250px,1.1fr)', click: '146px' }[l.key])].join(' ');
  let prev = box.querySelector('.corner');
  list.forEach((l, i) => { const e = els[l.key] ?? (l.mic != null ? buildMic(l) : buildTrack(l)); e.style.gridRow = i + 2; if (prev.nextElementSibling !== e) prev.after(e); prev = e; });
  $('view').style.gridRow = `1 / ${list.length + 2}`;
  showRoutes(); dirty = true;
}
showTracks();
$('play').onclick = toggle; $('rec').onclick = record;
$('undo').onclick = () => undo(true); $('redo').onclick = () => undo(false);

/* ---------- ステージ表示（本番用の大きな画面） ---------- */
function stage(on) { $('stage').hidden = !on; $('stagebtn').setAttribute('aria-pressed', String(on)); stageKey = ''; }
let stageKey = '';
function showStage(t) {
  const k = cur && segAt(cur, t), [bar, beat] = cur ? barsText(cur, t, false).split('.').map(Number) : [0, 0], m = cur?.markers?.filter(x => x.t <= t + 1e-3).at(-1);
  $('s-bars').textContent = cur ? `${bar}.${beat}` : '-';
  const key = [cur?.id, cur?.name, k?.num, beat, playing, !!rec, k?.bpm, m?.name, songs.indexOf(cur)].join('|');
  if (key === stageKey) return; stageKey = key;
  const next = songs[songs.indexOf(cur) + 1];
  $('s-song').textContent = cur?.name ?? '曲がありません'; $('s-next').textContent = next ? `次: ${next.name}` : '';
  $('s-info').textContent = cur ? [`♩=${k.bpm}`, `${k.num}/${k.den}`, m?.name].filter(Boolean).join('   ') : '';
  const lamps = $('s-beats'); if (lamps.childElementCount !== (k?.num ?? 0)) lamps.replaceChildren(...Array.from({ length: k?.num ?? 0 }, () => document.createElement('i')));
  [...lamps.children].forEach((e, i) => e.className = playing && i === beat - 1 ? (i ? 'on' : 'one') : '');
  $('s-play').textContent = playing ? '停止' : '再生'; $('s-rec').textContent = rec ? '録音中' : '録音'; $('s-rec').setAttribute('aria-pressed', String(!!rec));
}
$('stagebtn').onclick = () => stage($('stage').hidden);
$('s-close').onclick = () => stage(false); $('s-play').onclick = toggle; $('s-rec').onclick = record; $('s-prev').onclick = () => step(-1); $('s-nextb').onclick = () => step(1);

/** 2回押すと実行する（消す操作用） */
function twice(button, run) {
  const label = button.textContent; let timer = 0;
  const reset = () => { clearTimeout(timer); timer = 0; button.textContent = label; };
  button.onclick = guard(async () => { if (!timer) { button.textContent = '本当に？'; timer = setTimeout(reset, 3000); return; } reset(); await run(); });
}
function showTakes() {
  $('take').replaceChildren(...takes.map(t => new Option(`録音${t.no}（${timeText(t.frames / t.rate).split('.')[0]}）`, t.id)));
  if (!takes.length) $('take').append(new Option('録音なし', ''));
  $('take').value = take?.id ?? '';
  for (const id of ['take', 'save', 'split', 'tomovie', 'deltake', 'tshift']) $(id).disabled = !take;
  showShift();
  if (take && used(take).length < 2) $('split').disabled = true;
}
/** 録音のずれ（ミリ秒）。ドラムと一緒に録ったミュージックも同じだけ動かす */
const showShift = () => { const v = take?.shift ?? 0; $('tshift').value = v; $('tshiftv').textContent = (v > 0 ? '+' : '') + v + 'ms'; };
let shiftTimer = 0;
function setShift(v) {
  if (!take || rec) return;
  take.shift = v; showShift();
  const at = take.start + v / 1000;
  for (const c of [drum, loop, ...mics]) if (c) c.start = at;
  for (const [slot, c] of [[1, mics.length ? null : drum], [2, loop], ...mics.map(m => [m.slot, m])]) if (c) out?.move(slot, Math.round(at * out.rate));
  dirty = true; const t = take; clearTimeout(shiftTimer); shiftTimer = setTimeout(() => store.saveTake(t).catch(e => say(e.message, true)), 300);
}
$('tshift').oninput = () => setShift(+$('tshift').value); $('tshift').ondblclick = () => setShift(0);
$('take').onchange = guard(async () => {
  if (playing || loading) { showTakes(); say('止めてから録音を選んでください。'); return; }
  await useTake(takes.find(t => t.id === $('take').value)); $('take').blur();
});
twice($('deltake'), async () => {
  if (playing || loading || !take) return;
  await store.removeTake(take.id); takes.splice(takes.indexOf(take), 1); await useTake(takes.at(-1) || null);
});
let ready = null; // 書き出しの準備ができたファイル
/** 録音を始めた日時。あとで動画と合わせやすいように、ファイル名に入れる */
const stamp = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; };
/** ドラムを保存する。保存できたらtrue */
const exportTake = split => guard(async () => {
  if (playing || loading || !take) { say('止めてから保存してください。'); return false; }
  // マイクが2本以上なら、マイクごとの音量・パンでまとめる（ミュートとソロも反映）
  const ml = micLanes(), mix = ml.filter(l => !micCfg(l.mic).mute && (!ml.some(x => solo.has(x.key)) || solo.has(l.key))).map(l => ({ c: l.mic, gain: toGain(micCfg(l.mic).db), pan: micCfg(l.mic).pan / 100 }));
  if (!split && ml.length && !mix.length) { say('マイクが全部ミュートになっています。'); return false; }
  let key = take.id + split + (ml.length ? JSON.stringify(mix) : ''), base = `${cur.name}_ドラム${take.no}_${stamp(take.date)}`;
  if (native) {
    // Windowsでは、保存する場所と名前を選んでもらう
    const path = await pickSave(base, cfg.saveDir);
    if (!path) { say('保存をやめました。'); return false; }
    cfg.saveDir = path.replace(/[\\/][^\\/]*$/, ''); store.saveSettings(cfg); base = path.replace(/\.wav$/i, ''); key += path;
  }
  if (ready?.key !== key) {
    say('ドラムを保存しています');
    const list = split ? await Promise.all(used(take).map(async c => [`${base}_入力${c + 1}`, await channelWav(take, c)])) : [[base, await (ml.length ? balanceWav(take, mix) : mixWav(take))]];
    if (native) for (const f of list) f[0] += '.wav';
    ready = { key, list };
  }
  const { list } = ready;
  if (native) { for (const [n, b] of list) await saveFile(n, b); ready = null; say(`保存しました: ${list.map(f => f[0]).join('、')}`); return true; }
  const files = list.map(([n, b]) => new File([b], n.replace(/[\\/:*?"<>|]/g, '_') + '.wav', { type: 'audio/wav' }));
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); say('保存しました。'); }
    catch (e) { if (e.name === 'NotAllowedError') { say('準備ができました。もう一度押してください。'); return false; } if (e.name !== 'AbortError') throw e; say(); return false; }
  } else { for (const f of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); } say('保存しました。'); }
  ready = null; return true;
});
$('save').onclick = exportTake(false);
/** 録音を止めて保存し、次の曲に進む。曲なしなら新しい曲なしを作って待つ */
$('savenext').onclick = guard(async () => {
  if (rec) await finish(); else if (playing) await toggle();
  if (!take) { say('保存する録音がありません。'); return; }
  if (!await exportTake(false)()) return;
  const done = $('msg').textContent, next = songs[songs.indexOf(cur) + 1];
  if (cur.empty) { blank(); await sendClips(); } else if (next) await select(next); else { say(done + ' これが最後の曲です。'); return; }
  say(`${done} 次は「${cur.name}」です。`);
}); $('split').onclick = exportTake(true);
$('home').onclick = () => cur && !rec && seek(startSec(cur));
$('prev').onclick = () => step(-1); $('next').onclick = () => step(1);
$('bpm').onchange = () => { const v = parseBpm($('bpm').value); if (v && v !== segAt(cur, pos).bpm) tempo({ bpm: v }); else if (!v) { say('BPMは20〜400の数字で入れてください。', true); tempoKey = ''; showTempo(); } };
$('bpm').onkeydown = e => { if (e.key === 'Enter') $('bpm').blur(); };
$('bpm').onfocus = () => $('bpm').select();
$('bpm').onblur = () => { tempoKey = ''; showTempo(); };
$('sig').onchange = () => {
  const [num, den] = $('sig').value.split('/').map(Number); $('sig').blur();
  if (segAt(cur, pos).i) { tempo({ num, den }); return; }
  edit({ num, den }); if (cur.auto && pcm && !loading) { cur.autoRes = null; detect(cur); }
};
$('sub').onchange = () => { edit({ sub: +$('sub').value }); $('sub').blur(); };
$('count').onchange = () => { edit({ countIn: +$('count').value }); $('count').blur(); };
const tap = tapper(), onTap = () => { const v = cur && tap(performance.now(), segAt(cur, pos).den); if (v >= 20 && v <= 400) tempo({ bpm: v }); };
$('auto').onclick = () => { if (cur.auto) return; if (cur.autoRes) edit({ auto: true, ...cur.autoRes }); else if (pcm && !loading) { cur.auto = true; showSong(); detect(cur); } };
$('manual').onclick = () => { if (cur.auto) edit({ auto: false, ...cur.manual }); };
$('half').onclick = () => { if (cur.bpm >= 40) edit({ bpm: Math.round(cur.bpm * 50) / 100 }); };
$('double').onclick = () => { if (cur.bpm <= 200) edit({ bpm: cur.bpm * 2 }); };
$('shift').onclick = () => { const k = ((cur.shift ?? 0) + 1) % cur.num; edit({ shift: k, offset: Math.round((cur.offset + (k ? 1 : 1 - cur.num) * beatSec(cur)) * 1e5) / 1e5 }); };
$('tap').onpointerdown = onTap;
$('here').onclick = () => edit({ offset: Math.round(pos * 1e5) / 1e5 });
$('snap').onclick = () => {
  const t = pcm && findOnset(pcm, pcmRate, pos);
  if (t == null) { say('近くに音の立ち上がりが見つかりません。波形で1拍目のあたりを押してから試してください。'); return; }
  edit({ offset: Math.round(t * 1e5) / 1e5 }); seek(t); say();
};
document.querySelectorAll('[data-nudge]').forEach(b => b.onclick = () => edit({ offset: Math.round((cur.offset + b.dataset.nudge / 1000) * 1e5) / 1e5 }));
$('in').onclick = () => zoom(.5, Math.max(0, Math.min(1, (pos - view.start) / view.span))); $('out').onclick = () => zoom(2);
$('add').onclick = () => $('file').click();
$('blank').onclick = guard(async () => { if (playing || loading) { say('止めてから押してください。'); return; } blank(); await sendClips(); say('「録音」でドラムだけを録れます。クリックが要らなければ、クリックのMを押してください。'); });
$('addtrack').onclick = () => $('file2').click();
$('file2').onchange = async () => { const f = [...$('file2').files]; $('file2').value = ''; await addTracks(f); };
$('file').onchange = async () => { const f = [...$('file').files]; $('file').value = ''; await addFiles(f); };
document.ondragover = e => e.preventDefault();
document.ondrop = e => { e.preventDefault(); if (movie.shown) movie.drop([...e.dataTransfer.files]); else if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]); };
const move = guard(async d => {
  const i = songs.indexOf(cur), j = i + d; if (!songs[j]) return;
  [songs[i], songs[j]] = [songs[j], songs[i]]; songs.forEach((s, n) => s.order = n); list(); await store.save(songs);
});
$('up').onclick = () => move(-1); $('down').onclick = () => move(1);
let sure = 0;
$('del').onclick = guard(async () => {
  const label = $('del').querySelector('span'), reset = () => { clearTimeout(sure); sure = 0; label.textContent = '削除'; };
  if (playing) { say('再生中は削除できません。'); return; }
  if (!sure) { label.textContent = '本当に？'; sure = setTimeout(reset, 3000); return; }
  reset();
  const i = songs.indexOf(cur); await store.remove(cur); songs.splice(i, 1);
  loadId++; loading = false; cur = null; pcm = peaks = drum = loop = take = null; takes = []; extra = {}; mics = []; showTracks(); showTakes(); pos = 0; view = { start: 0, span: 10 }; dirty = true; showSong(); list(); push();
  if (songs.length) await select(songs[Math.min(i, songs.length - 1)]);
});
$('device').onclick = () => { const p = $('panel'); p.hidden = !p.hidden; $('device').setAttribute('aria-expanded', String(!p.hidden)); if (p.hidden) tones(null); };
$('loop').onchange = () => {
  if (rec) { $('loop').value = cfg.loop; say('録音を止めてから切り替えてください。'); return; }
  cfg.loop = $('loop').value; store.saveSettings(cfg); $('loop').blur();
  say(cfg.loop === '1' ? 'マイクは3番と4番の端子に挿し、AMS-44のLOOPBACKをオン、切替スイッチをMUSICにしてください。' : 'AMS-44のLOOPBACKはオフにしてください。オンのままだと、曲がマイク1・2に混ざります。');
};
const reconnect = guard(async () => { await disconnect(); await connect(); });
$('connect').onclick = reconnect;
for (const id of ['driver', 'mic']) $(id).onchange = () => { cfg[id] = $(id).value; store.saveSettings(cfg); reconnect(); };
document.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => { Object.assign(route(), PRESET[b.dataset.preset]); delete route().loop; for (const l of added()) { delete l.t.to?.[routeName()]; keepLane(l); } push(); showRoutes(); say(pa() ? 'クリックがA（PA側）からも出ます。' : '', pa()); });
$('asio').onclick = guard(async () => { if (rec || playing) { say('止めてから開いてください。'); return; } await connect(); await out.panel(); });
const KEYS = { c: cycle, ' ': toggle, r: record, k: () => els.click.querySelector('[data-k=mute]').click(), t: onTap, Home: () => $('home').click(), Enter: () => $('home').click(), PageDown: () => step(1), PageUp: () => step(-1) };
document.addEventListener('keydown', e => {
  if (movie.shown && movie.key(e)) { e.preventDefault(); return; }
  if (movie.shown && (e.ctrlKey || e.metaKey || /^[1-9]$/.test(e.key))) return;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.target.matches('input[type=text]') && /^[zy]$/i.test(e.key)) { e.preventDefault(); undo(e.key.toLowerCase() === 'z' && !e.shiftKey); return; }
  if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey && !e.target.matches('input[type=text]')) { e.preventDefault(); jump(+e.key - 1); return; }
  if (e.key === 'Escape' && !$('stage').hidden) { stage(false); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.target.matches('input[type=text],select')) return;
  if (e.key === 'Enter' && e.target.matches('button,li')) return;
  if (movie.shown && e.key.toLowerCase() !== 'r') return; // 動画の画面では録音だけ
  const f = KEYS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (f) { e.preventDefault(); f(e); }
});
// スペースキーはどのボタンを選んでいても再生/停止にする
document.addEventListener('keyup', e => { if (e.key === ' ' && !e.target.matches('input[type=text],video')) e.preventDefault(); });

/* ---------- 動画の画面 ---------- */
/** 録音をまとめるときの、マイクごとの音量とパン。1本ならnull */
const takeMix = t => { const l = used(t); return l.length < 2 ? null : l.filter(c => !micCfg(c).mute).map(c => ({ c, gain: toGain(micCfg(c).db), pan: micCfg(c).pan / 100 })); };
movie = movieScreen({
  cfg, say, guard, take: () => take, recording: () => !!rec, record: () => rec || record(), finish, save: () => store.saveSettings(cfg),
  takes: async () => (await store.allTakes()).map(t => ({ t, song: songs.find(s => s.id === t.songId) })).filter(x => x.song),
  mixKey: t => JSON.stringify(takeMix(t)),
  takeSound: t => { const m = takeMix(t); if (m && !m.length) throw new Error('マイクが全部ミュートになっています。'); return m ? balanceWav(t, m) : mixWav(t); },
  back: () => { dirty = true; }
});
$('tomovie').onclick = () => { if (playing || loading || !take) { say('止めてから押してください。'); return; } return movie.run(); };

/* ---------- 新しい版 ---------- */
function offerUpdate(v) {
  $('update').hidden = false; $('updtext').textContent = `新しい版（${v}）があります。ダウンロードは約3MBです。`;
}
$('updlater').onclick = () => { $('update').hidden = true; };
$('updnow').onclick = guard(async () => {
  if (playing || rec) { say('止めてから押してください。'); return; }
  $('updnow').disabled = $('updlater').disabled = true; $('updtext').textContent = 'ダウンロードしています。終わると入れ替えて開き直します。';
  try { await updateInstall(); } finally { $('updnow').disabled = $('updlater').disabled = false; }
});

/* ---------- 起動 ---------- */
guard(async () => {
  $('drvbox').hidden = !native; $('micbox').hidden = !ipad;
  $('asio').hidden = !native; $('mic').value = cfg.mic; $('loopbox').hidden = ipad; $('loop').value = cfg.loop;
  showSong(); showTakes(); showUndo(); deviceLabel(); list(); frame(); poll();
  songs = await store.songs(); cur = songs.find(s => s.id === cfg.selected) || songs[0] || null;
  showSong(); list();
  if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (native) {
    // 開いたときに新しい版があるかだけ確かめる。入れるかどうかは自分で選ぶ（旅先などで勝手にダウンロードしない）
    updateCheck().then(v => v && offerUpdate(v)).catch(() => {});
    const d = await drivers();
    $('driver').replaceChildren(...d.map(n => new Option(n, n)));
    if (!d.includes(cfg.driver)) cfg.driver = d.find(n => /AMS-44/i.test(n)) || d[0] || '';
    $('driver').value = cfg.driver;
    try { await connect(); } catch (e) { if (cur) await load(); throw e; }
  } else if (cur) await load();
})();
