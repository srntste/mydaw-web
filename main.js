import { native, ipad, drivers, open, saveFile } from './backend.js';
import * as store from './store.js';
import { Recorder, mixWav, channelWav } from './take.js';
import { reduce } from './analyze.js';
import { beatSec, barSec, startSec, barsText, timeText, parseBpm, tapper, findOnset } from './timing.js';

const $ = id => document.getElementById(id);
const cfg = store.settings({ driver: '', mic: '1', routes: {}, rate: 48000, sound: 0, selected: '', oke: { db: 0, mute: false }, click: { db: -6, mute: false }, drum: { db: 0, mute: false } });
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
let takes = [], take = null, drum = null; // 録音の一覧、選んでいる録音、その波形と音
let rec = null;                        // 録音中だけ入る
let view = { start: 0, span: 10 };     // 波形の表示範囲（秒）
let dirty = true;

const say = (t = '', bad = false) => { $('msg').textContent = t; $('msg').className = bad ? 'bad' : ''; };
const guard = f => async (...a) => { try { await f(...a); } catch (e) { console.error(e); say(e?.message || String(e), true); } };

/* ---------- 音の出口 ---------- */
const outs = () => Math.min(8, out?.channels ?? 4);
const route = () => cfg.routes[ipad && cfg.mic === '0' ? 'music' : outs() >= 4 ? 'ab' : 'lr'];
/** 表をエンジンの倍率に直す。1/2や3/4の両方ならステレオ、片方だけならモノラルにまとめる */
function matrix() {
  const r = route(), m = [];
  for (const t of ['oke', 'drum', 'click']) for (let n = 0; n < 8; n++) {
    const v = r[t] >> n & 1 ? toGain(r.vol[n] ?? 0) * toGain(r.lv[t][outs() >= 4 ? n >> 1 : n] ?? 0) : 0, pair = (r[t] >> (n & ~1) & 3) === 3;
    m.push(...(pair ? (n & 1 ? [0, v] : [v, 0]) : [v / 2, v / 2]));
  }
  return m;
}
const toGain = db => db <= -60 ? 0 : 10 ** (db / 20), gain = t => t.mute ? 0 : 1;
/** メーター用: 出している先のうち一番大きい音量 */
const loudest = t => { const r = route(), big = outs() >= 4; return Math.max(0, ...r.lv[t].map((db, i) => r[t] & (big ? 3 << i * 2 : 1 << i) ? toGain(db) : 0)); };

function push() {
  store.saveSettings(cfg);
  if (!out) return;
  const p = [gain(cfg.oke), rec ? 0 : gain(cfg.drum), gain(cfg.click), cfg.sound, cur?.countIn ?? 0, cur ? 1 : 0, ...matrix()];
  if (cur) { p.push(cur.offset * out.rate, beatSec(cur) * out.rate, cur.num); }
  out.set(p);
}

function deviceLabel() {
  $('lamp').className = out ? 'on' : '';
  $('devname').textContent = out ? `出力 ${out.channels}ch` : '出力 未接続';
  $('device').title = out?.name ?? '';
  showRoutes();
}

const NAMES = { oke: 'オケ', drum: 'ドラム', click: 'クリック' };
const pa = () => outs() >= 4 && route().click & 3 && !(ipad && cfg.mic === '0');
function flip(track, mask) {
  const r = route(); r[track] = r[track] & mask ? r[track] & ~mask : r[track] | mask;
  push(); showRoutes(); if (track === 'click') say(pa() ? 'クリックがA（PA側）からも出ます。' : '', pa());
}
function showRoutes() {
  const n = outs(), r = route(), big = n >= 4;
  document.querySelectorAll('[data-route]').forEach(b => {
    const i = +b.dataset.route, mask = big ? 3 << i * 2 : 1 << i; b.mask = mask; b.textContent = big ? 'AB'[i] : 'LR'[i];
    b.title = big ? ['出力A（1/2・PA）', '出力B（3/4・イヤホン）'][i] : ['左（出力1）', '右（出力2）'][i];
    const t = b.closest('[data-track]').dataset.track; b.setAttribute('aria-pressed', String(!!(r[t] & mask)));
    const [range, out] = [b.nextElementSibling, b.nextElementSibling.nextElementSibling], db = r.lv[t][i];
    range.value = db; out.textContent = db <= -60 ? '-∞' : (db > 0 ? '+' : '') + db.toFixed(1); range.setAttribute('aria-label', `${NAMES[t]}の音量 ${b.title}`);
  });
  document.querySelector('[data-preset=ab]').hidden = !big;
  const box = $('matrix'), make = (tag, cls, text = '') => { const e = document.createElement(tag); e.className = cls; e.textContent = text; box.append(e); return e; };
  box.replaceChildren(); box.style.gridTemplateColumns = `64px repeat(${n}, minmax(0, 1fr))`;
  make('span', 'name', 'テスト音');
  for (let i = 0; i < n; i++) {
    const b = make('button', '', `出力${i + 1}${i < 4 && big ? `（${'AABB'[i]}${'左右'[i % 2]}）` : i < 2 ? `（${'左右'[i]}）` : ''}`);
    b.dataset.tone = 1 << i; b.dataset.hz = [440, 550, 880, 1100][i % 4]; b.setAttribute('aria-pressed', 'false');
    b.onclick = guard(async () => { const on = b.getAttribute('aria-pressed') === 'true'; if (rec) return; if (playing) await toggle(); const was = outs(); await connect(); if (was !== outs()) { say('出力の数が変わりました。もう一度押してください。'); return; } tones(on ? null : document.querySelector(`[data-tone="${1 << i}"]`)); });
  }
  for (const t in NAMES) {
    make('span', 'name', NAMES[t]).dataset.c = t;
    for (let i = 0; i < n; i++) { const b = make('button', '', r[t] >> i & 1 ? '出す' : '−'); b.dataset.c = t; b.setAttribute('aria-label', `${NAMES[t]}を出力${i + 1}に出す`); b.setAttribute('aria-pressed', String(!!(r[t] >> i & 1))); b.onclick = () => flip(t, 1 << i); }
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
  const id = loadId;
  await out?.song(0, pcm);
  if (id === loadId) await sendDrum();
}
const sendDrum = async () => out?.song(1, drum ? drum.pcm : new Int16Array(0), drum ? Math.round(drum.start * out.rate) : 0);
async function openTake(t, rate) {
  if (!t) return null;
  try { return { ...toClip(await decode('録音', await (await mixWav(t)).arrayBuffer(), rate)), start: t.start }; }
  catch (e) { console.error(e); return null; }
}

/** 音源のない項目を作って選ぶ。録音ボタンの直後にも使うので、途中で待たない（待つとSafariで音が出せない） */
function blank() {
  const no = songs.reduce((m, s) => Math.max(m, s.empty ? +(s.name.match(/\d+$/)?.[0] ?? 0) : 0), 0) + 1;
  const s = { id: crypto.randomUUID(), name: `曲なし ${no}`, empty: true, bpm: 120, num: 4, den: 4, offset: 0, countIn: 1, auto: false, order: (songs.at(-1)?.order ?? 0) + 1 };
  songs.push(s); cur = s; cfg.selected = s.id; loadId++; loading = false;
  pcm = new Int16Array(0); pcmRate = out?.rate || cfg.rate; peaks = take = drum = null; takes = [];
  showTakes(); showSong(); list(); push(); fit(); seek(startSec(s));
  store.save([s]).catch(e => say(`保存できませんでした（${e.message}）`, true));
}

async function load() {
  const id = ++loadId, song = cur, rate = out?.rate || cfg.rate;
  loading = true; pcm = peaks = drum = null; dirty = true;
  say(`「${song.name}」を読み込んでいます`);
  try {
    const data = song.empty ? null : await store.file(song.id);
    const buf = data && await decode(song.name, data, rate);
    if (id !== loadId) return;
    const found = await store.takes(song.id), last = found.at(-1) || null, d = await openTake(last, rate);
    if (id !== loadId) return;
    takes = found; take = last; drum = d; ({ pcm, peaks } = buf ? toClip(buf) : { pcm: new Int16Array(0), peaks: null }); pcmRate = rate; showTakes();
    if (out) { await sendClips(); if (id !== loadId) return; push(); }
    fit(); seek(startSec(song)); say();
    if (song.auto && !song.autoRes) detect(song);
  } finally { if (id === loadId) { loading = false; dirty = true; } }
}

/** 曲を解析して、BPMと1小節目を決める */
const detect = guard(async song => {
  const { x, rate } = reduce(pcm, pcmRate), worker = new Worker('analyze.js', { type: 'module' });
  say(`「${song.name}」のテンポを解析しています`);
  const r = await new Promise((ok, ng) => { worker.onmessage = e => ok(e.data); worker.onerror = () => ng(new Error('テンポを解析できませんでした。手入力にしてください。')); worker.postMessage({ x, rate, perBar: song.num }, [x.buffer]); }).finally(() => worker.terminate());
  if (!song.auto || !songs.includes(song)) return;
  if (!r.result) { await edit({ auto: false }, song); say(`「${song.name}」はテンポを判定できませんでした。手入力で合わせてください。`); return; }
  const { bpm, offset, steady } = r.result;
  await edit({ bpm, offset: Math.round(offset * 1e5) / 1e5, shift: 0 }, song);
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

function showSong() {
  const on = !!cur;
  for (const id of ['bpm', 'sig', 'count', 'tap', 'here', 'snap', 'auto', 'manual', 'half', 'double', 'shift']) $(id).disabled = !on || (cur.empty && (id === 'auto' || id === 'snap'));
  const auto = !!cur?.auto; $('auto').setAttribute('aria-pressed', String(on && auto)); $('manual').setAttribute('aria-pressed', String(on && !auto));
  document.querySelector('.only-auto').hidden = !auto; document.querySelector('.only-manual').hidden = auto;
  document.querySelectorAll('[data-nudge]').forEach(b => b.disabled = !on);
  $('bpm').value = on ? cur.bpm : ''; $('off').textContent = on ? cur.offset.toFixed(3) : '-';
  if (on) { $('sig').value = `${cur.num}/${cur.den}`; $('count').value = cur.countIn; }
}
const edit = guard(async (change, song = cur) => {
  if (!song) return;
  const here = song === cur, atStart = here && !playing && Math.abs(pos - startSec(song)) < 1e-3;
  Object.assign(song, change);
  // 自動と手入力の値は別々に覚えておき、切り替えても消えないようにする
  song[song.auto ? 'autoRes' : 'manual'] = { bpm: song.bpm, offset: song.offset, shift: song.shift ?? 0 };
  list(); if (here) { showSong(); push(); dirty = true; if (atStart) seek(startSec(song)); }
  await store.save([song]);
});
const byHand = change => edit({ auto: false, ...change }); // 自分で数字を入れたら手入力に切り替える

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
  if (!out.hasInput) { say('マイクの入力が見つかりません。AMS-44の接続と、マイクの許可を確認してください。', true); return; }
  tones(null);
  if (!cur.empty && pos >= endSec() - .01) seek(startSec(cur));
  // 聞いてから叩いた音が届くまでの遅れの分、前にずらして置く
  rec = new Recorder({ id: crypto.randomUUID(), songId: cur.id, no: (takes.at(-1)?.no ?? 0) + 1, date: Date.now(), rate: out.rate, start: pos - out.latency / out.rate });
  push(); await out.record(); playing = true; posAt = performance.now(); wantUntil = posAt + 250; showPlay();
  say(out.micName ? `録音中: ${out.micName}` : '録音中');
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
    say(Math.max(...t.peak) < .001 ? '録音しましたが、ほぼ無音です。AMS-44の入力つまみとマイクを確認してください。' : `録音しました（入力${t.ch}本）`, Math.max(...t.peak) < .001);
  } finally { loading = false; push(); dirty = true; }
}
async function useTake(t) {
  take = t; showTakes(); drum = await openTake(t, out?.rate || cfg.rate); dirty = true;
  await sendDrum(); push(); if (cur) seek(startSec(cur));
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

const hold = {};
function meter(name, peak, m = document.querySelector(`[data-track=${name}] > .meter`)) {
  const db = peak > 0 ? 20 * Math.log10(peak) : -99, now = performance.now(), x = v => Math.max(0, Math.min(100, (v + 60) / 60 * 100));
  const h = hold[name] ??= { db: -99, t: 0, bar: -99 };
  h.bar = Math.max(db, h.bar - 2.5);
  if (db >= h.db || now - h.t > 1500) { h.db = db; h.t = now; }
  m.children[0].style.width = x(h.bar) + '%'; m.children[1].style.left = `calc(${x(h.db)}% - ${h.db > -60 ? 2 : 0}px)`;
  m.classList.toggle('clip', h.db > -0.05);
}
function inputs(n, peaks) {
  const box = $('inputs'); n = Math.min(n, 4);
  if (box.childElementCount !== n) box.innerHTML = Array.from({ length: n }, (_, i) => `<div>${i + 1}<div class="meter" data-in="${i}"><i></i><s></s></div></div>`).join('');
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
        meter('oke', Math.max(s.data[2], s.data[3]) * loudest('oke')); meter('click', s.data[4] * loudest('click')); meter('drum', s.data[5] * loudest('drum')); inputs(s.data[14], s.data.slice(15));
      }
    }
  } catch (e) { console.error(e); }
  setTimeout(poll, 40);
}

/* ---------- 波形 ---------- */
const canvas = $('wave'), g = canvas.getContext('2d');
const RULER = 26, lane = n => { const e = document.querySelector(`[data-track=${n}]`); return [e.offsetTop - canvas.parentElement.offsetTop, e.offsetHeight]; };
const drumEnd = () => drum ? drum.start + drum.pcm.length / 2 / pcmRate : 0;
/** 再生が終わる位置。曲がなければ録音の終わり、それもなければ終わりはない */
const endSec = () => pcm?.length ? pcm.length / 2 / pcmRate : drumEnd() || Infinity;
/** 画面に表示する長さ */
const length = () => pcm?.length ? pcm.length / 2 / pcmRate : pcm ? Math.max(30, drumEnd(), playing ? pos + 15 : 0) : 10;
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
    const bar = barSec(cur), beat = beatSec(cur), by = [1, 2, 4, 8, 16, 32, 64, 128].find(n => n * bar * px >= 48) || 256;
    const lines = (unit, color, from) => { g.fillStyle = color; for (let i = Math.max(from, Math.floor((view.start - cur.offset) / unit)); ; i++) { const x = X(cur.offset + i * unit); if (x > w) break; if (x >= 0) g.fillRect(Math.round(x), RULER, 1, h - RULER); } };
    if (beat * px >= 14) lines(beat, '#161b26', -1e6);
    lines(bar * by, '#283044', -1e6);
    g.font = '11px "SF Mono",Menlo,Consolas,monospace'; g.textBaseline = 'middle';
    for (let i = Math.floor((view.start - cur.offset) / bar / by) * by; ; i += by) {
      const x = X(cur.offset + i * bar); if (x > w) break;
      g.fillStyle = '#4a546c'; g.fillRect(Math.round(x), 14, 1, RULER - 14); g.fillStyle = '#a9b3c9'; g.fillText(i + 1, x + 4, 12);
    }
    // クリックの位置。細かすぎるときは小節だけ描く
    const from = -cur.countIn * cur.num, end = length(), every = beat * px >= 4 ? 1 : cur.num * by;
    for (let i = Math.max(from, Math.floor((view.start - cur.offset) / beat / every) * every); ; i += every) {
      const t = cur.offset + i * beat, x = X(t); if (x > w || t > end) break;
      const one = ((i % cur.num) + cur.num) % cur.num === 0;
      g.fillStyle = one ? '#c2ff3d' : '#6d8f2c'; g.fillRect(Math.round(x), clickTop + (one ? 30 : 46), Math.min(3, Math.max(1, beat * px / 4)), one ? 64 : 32);
    }
  }
  const wave = (name, { pcm, peaks }, start, rate, back, front) => {
    const [y, high] = lane(name), top = y + 6, half = (high - 12) / 2, mid = top + half, a = Math.max(0, X(start)), b = Math.min(w, X(start + peaks.length * 128 / rate));
    if (b <= a) return;
    g.fillStyle = back; g.fillRect(a, top, b - a, half * 2);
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
  if (rec) wave('drum', { peaks: rec.peaks }, rec.take.start, rec.take.rate, '#3a0d18', '#ff4d5e');
  else if (drum) wave('drum', drum, drum.start, pcmRate, '#2e1022', '#ff4da6');
  if (cur) { const x = X(cur.offset); g.fillStyle = '#ffc83d'; g.fillRect(Math.round(x), 0, 1, h); g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 7, 0); g.lineTo(x, 8); g.fill(); }
  g.fillStyle = '#262c3b'; for (const y of [RULER, lane('drum')[0], clickTop]) g.fillRect(0, y - 1, w, 1);
}
function frame() {
  const t = playing ? pos + Math.min(.2, (performance.now() - posAt) / 1000) : pos;
  // 拡大中は再生位置に合わせてページをめくる
  if (playing && !touches.size && (t > view.start + view.span || t < view.start)) { view.start = t - view.span * .05; clampView(); }
  draw();
  $('cursor').style.transform = `translateX(${Math.round((t - view.start) / view.span * canvas.clientWidth)}px)`;
  $('bars').textContent = cur ? barsText(cur, t) : '-.-.---'; $('time').textContent = timeText(t);
  requestAnimationFrame(frame);
}

const touches = new Map(); let drag = null;
const box = $('view'), at = e => (e.clientX - box.getBoundingClientRect().left) / box.clientWidth;
box.onpointerdown = e => { if (e.button) return; try { box.setPointerCapture(e.pointerId); } catch {} touches.set(e.pointerId, at(e)); drag = { x: at(e), start: view.start, moved: touches.size > 1 }; };
box.onpointermove = e => {
  if (!touches.has(e.pointerId)) return;
  const before = [...touches.values()]; touches.set(e.pointerId, at(e)); const now = [...touches.values()];
  if (now.length === 2) {
    const d0 = Math.abs(before[0] - before[1]), d1 = Math.abs(now[0] - now[1]), m0 = (before[0] + before[1]) / 2, m1 = (now[0] + now[1]) / 2;
    if (d0 > .01 && d1 > .01) { const t = view.start + view.span * m0; view.span *= d0 / d1; view.start = t - view.span * m1; clampView(); }
    drag.moved = true;
  } else if (now.length === 1) {
    if (Math.abs(at(e) - drag.x) * box.clientWidth > 8) drag.moved = true;
    if (drag.moved) { view.start -= (now[0] - before[0]) * view.span; clampView(); }
  }
};
box.onpointerup = box.onpointercancel = e => {
  const had = touches.delete(e.pointerId);
  if (had && e.type === 'pointerup' && !drag.moved && cur && !rec) seek(Math.max(Math.min(0, startSec(cur)), Math.min(length(), view.start + at(e) * view.span)));
};
box.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey) zoom(Math.exp(e.deltaY * .002), at(e)); else { view.start += (e.deltaX || e.deltaY) / 800 * view.span; clampView(); }
}, { passive: false });

/* ---------- 画面の部品 ---------- */
for (const [name, label] of [['oke', 'オケ'], ['drum', 'ドラム'], ['click', 'クリック']]) {
  const el = document.querySelector(`[data-track=${name}]`), t = cfg[name];
  el.innerHTML = `<div class="r"><strong>${label}</strong>${name === 'click' ? '<select aria-label="音色"><option value="0">電子音</option><option value="1">木</option><option value="2">チッ</option></select>' : name === 'drum' ? '<select id="take" aria-label="録音"></select>' : ''}<button data-k="mute" title="ミュート">M</button></div>
    ${[0, 1].map(n => `<div class="r"><button data-route="${n}"></button><input type="range" min="-60" max="${name === 'click' ? 18 : 12}" step="0.5"><output></output></div>`).join('')}<div class="meter"><i></i><s></s></div>${name === 'drum' ? '<div class="r"><button class="w" id="save" title="ドラムだけを1つのWAVにする">書き出し</button><button class="w" id="split" title="マイクごとに分けてWAVにする">別々に</button><button class="w" id="deltake">削除</button></div><div class="r" id="inputs"></div>' : ''}`;
  const show = () => { el.querySelector('[data-k]').setAttribute('aria-pressed', String(t.mute)); push(); };
  el.querySelectorAll('input').forEach((range, n) => {
    const put = db => { route().lv[name][n] = db; const o = range.nextElementSibling; range.value = db; o.textContent = db <= -60 ? '-∞' : (db > 0 ? '+' : '') + db.toFixed(1); push(); };
    range.oninput = () => put(+range.value); range.ondblclick = () => put(LEVEL[name]);
  });
  el.querySelector('[data-k]').onclick = () => { t.mute = !t.mute; show(); };
  el.querySelectorAll('[data-route]').forEach(b => b.onclick = () => flip(name, b.mask));
  const sel = el.querySelector('select');
  if (name === 'click') { sel.value = cfg.sound; sel.onchange = () => { cfg.sound = +sel.value; push(); sel.blur(); }; }
  show();
}
$('play').onclick = toggle; $('rec').onclick = record;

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
  for (const id of ['take', 'save', 'split', 'deltake']) $(id).disabled = !take;
  if (take && take.ch < 2) $('split').disabled = true;
}
$('take').onchange = guard(async () => {
  if (playing || loading) { showTakes(); say('止めてから録音を選んでください。'); return; }
  await useTake(takes.find(t => t.id === $('take').value)); $('take').blur();
});
twice($('deltake'), async () => {
  if (playing || loading || !take) return;
  await store.removeTake(take.id); takes.splice(takes.indexOf(take), 1); await useTake(takes.at(-1) || null);
});
let ready = null; // 書き出しの準備ができたファイル
const exportTake = split => guard(async () => {
  if (playing || loading || !take) { say('止めてから書き出してください。'); return; }
  const key = take.id + split, base = `${cur.name}_ドラム${take.no}`;
  if (ready?.key !== key) {
    say('書き出しています');
    const list = split ? await Promise.all(take.peak.map(async (_, c) => [`${base}_入力${c + 1}`, await channelWav(take, c)])) : [[base, await mixWav(take)]];
    ready = { key, list };
  }
  const { list } = ready;
  if (native) { const paths = []; for (const [n, b] of list) paths.push(await saveFile(n, b)); ready = null; say(`書き出しました: ${paths.join('、')}`); return; }
  const files = list.map(([n, b]) => new File([b], n.replace(/[\\/:*?"<>|]/g, '_') + '.wav', { type: 'audio/wav' }));
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); say('書き出しました。'); }
    catch (e) { if (e.name === 'NotAllowedError') { say('準備ができました。もう一度押してください。'); return; } if (e.name !== 'AbortError') throw e; say(); }
  } else { for (const f of files) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); } say('書き出しました。'); }
  ready = null;
});
$('save').onclick = exportTake(false); $('split').onclick = exportTake(true);
$('home').onclick = () => cur && !rec && seek(startSec(cur));
$('prev').onclick = () => step(-1); $('next').onclick = () => step(1);
$('bpm').onchange = () => { const v = parseBpm($('bpm').value); if (v && v !== cur.bpm) byHand({ bpm: v }); else if (!v) { say('BPMは20〜400の数字で入れてください。', true); showSong(); } };
$('bpm').onkeydown = e => { if (e.key === 'Enter') $('bpm').blur(); };
$('bpm').onfocus = () => $('bpm').select();
$('sig').onchange = () => { const [num, den] = $('sig').value.split('/').map(Number); edit({ num, den }); $('sig').blur(); if (cur.auto && pcm && !loading) { cur.autoRes = null; detect(cur); } };
$('count').onchange = () => { edit({ countIn: +$('count').value }); $('count').blur(); };
const tap = tapper(), onTap = () => { const v = cur && tap(performance.now(), cur.den); if (v >= 20 && v <= 400) byHand({ bpm: v }); };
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
$('file').onchange = async () => { const f = [...$('file').files]; $('file').value = ''; await addFiles(f); };
document.ondragover = e => e.preventDefault();
document.ondrop = e => { e.preventDefault(); if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]); };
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
  const i = songs.indexOf(cur); await store.remove(cur.id); songs.splice(i, 1);
  loadId++; loading = false; cur = null; pcm = peaks = drum = take = null; takes = []; showTakes(); pos = 0; view = { start: 0, span: 10 }; dirty = true; showSong(); list(); push();
  if (songs.length) await select(songs[Math.min(i, songs.length - 1)]);
});
$('device').onclick = () => { const p = $('panel'); p.hidden = !p.hidden; $('device').setAttribute('aria-expanded', String(!p.hidden)); if (p.hidden) tones(null); };
const reconnect = guard(async () => { await disconnect(); await connect(); });
$('connect').onclick = reconnect;
for (const id of ['driver', 'mic']) $(id).onchange = () => { cfg[id] = $(id).value; store.saveSettings(cfg); reconnect(); };
document.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => { Object.assign(route(), PRESET[b.dataset.preset]); push(); showRoutes(); say(pa() ? 'クリックがA（PA側）からも出ます。' : '', pa()); });
$('asio').onclick = guard(async () => { if (rec || playing) { say('止めてから開いてください。'); return; } await connect(); await out.panel(); });
const KEYS = { ' ': toggle, r: record, k: () => document.querySelector('[data-track=click] [data-k=mute]').click(), t: onTap, Home: () => $('home').click(), Enter: () => $('home').click(), PageDown: () => step(1), PageUp: () => step(-1) };
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.target.matches('input[type=text],select')) return;
  if (e.key === 'Enter' && e.target.matches('button,li')) return;
  const f = KEYS[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (f) { e.preventDefault(); f(e); }
});
// スペースキーはどのボタンを選んでいても再生/停止にする
document.addEventListener('keyup', e => { if (e.key === ' ' && !e.target.matches('input[type=text]')) e.preventDefault(); });

/* ---------- 起動 ---------- */
guard(async () => {
  $('drvbox').hidden = !native; $('micbox').hidden = !ipad;
  $('asio').hidden = !native; $('mic').value = cfg.mic;
  showSong(); showTakes(); deviceLabel(); list(); frame(); poll();
  songs = await store.songs(); cur = songs.find(s => s.id === cfg.selected) || songs[0] || null;
  showSong(); list();
  if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (native) {
    const d = await drivers();
    $('driver').replaceChildren(...d.map(n => new Option(n, n)));
    if (!d.includes(cfg.driver)) cfg.driver = d.find(n => /AMS-44/i.test(n)) || d[0] || '';
    $('driver').value = cfg.driver;
    try { await connect(); } catch (e) { if (cur) await load(); throw e; }
  } else if (cur) await load();
})();
