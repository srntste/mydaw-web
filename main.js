import { native, ipad, drivers, open } from './backend.js';
import * as store from './store.js';
import { beatSec, barSec, startSec, barsText, timeText, parseBpm, tapper, findOnset } from './timing.js';

const $ = id => document.getElementById(id);
const cfg = store.settings({ driver: '', mic: '1', mode: 'auto', rate: 48000, sound: 0, selected: '', oke: { db: 0, mute: false, to: 3 }, click: { db: -6, mute: false, to: 2 } });
let songs = [], cur = null;            // 曲の一覧と、選んでいる曲
let out = null, opening = null;        // 音の出口
let pcm = null, pcmRate = 0, peaks = null, loadId = 0, loading = false;
let playing = false, pos = 0, posAt = 0, wantUntil = 0, calls = 0, callsAt = 0;
let view = { start: 0, span: 10 };     // 波形の表示範囲（秒）
let dirty = true;

const say = (t = '', bad = false) => { $('msg').textContent = t; $('msg').className = bad ? 'bad' : ''; };
const guard = f => async (...a) => { try { await f(...a); } catch (e) { console.error(e); say(e?.message || String(e), true); } };

/* ---------- 音の出口 ---------- */
const mode = () => cfg.mode === 'auto' ? (ipad && cfg.mic === '0' ? 2 : out.channels >= 4 ? 0 : 1) : +cfg.mode;
const gain = t => t.mute ? 0 : 10 ** (t.db / 20);

function push() {
  store.saveSettings(cfg);
  if (!out) return;
  const p = [gain(cfg.oke), cfg.oke.to, gain(cfg.click), cfg.click.to, cfg.sound, cur?.countIn ?? 0, mode(), 1, 1, 0, 0];
  if (cur) { p[10] = 1; p.push(cur.offset * out.rate, beatSec(cur) * out.rate, cur.num); }
  out.set(p);
}

function deviceLabel() {
  $('lamp').className = out ? 'on' : '';
  $('devname').textContent = out ? `${out.name} ${out.channels}ch ${['A/B', 'L/R分け', 'まとめ'][mode()]}` : '出力 未接続';
}

async function connect() {
  if (out) return out;
  opening ??= (async () => {
    try {
      out = await open({ driver: cfg.driver, useMic: cfg.mic === '1' });
      calls = 0; callsAt = performance.now();
      deviceLabel(); push(); say(out.note || '');
      cfg.rate = out.rate; store.saveSettings(cfg);
      // 同じレートで読み込み済みなら、そのまま渡してすぐ鳴らす
      if (cur && pcm && pcmRate === out.rate) { const at = pos; await out.song(pcm); push(); seek(at); }
      else if (cur) await load();
      return out;
    } catch (e) { out = null; deviceLabel(); $('lamp').className = 'bad'; throw e; }
    finally { opening = null; }
  })();
  return opening;
}

async function disconnect() {
  const o = out; out = null; playing = false; showPlay(); tones(null); deviceLabel();
  await o?.close();
}

/* ---------- 曲 ---------- */
async function decode(name, data, rate) {
  try { return await new OfflineAudioContext(2, 1, rate).decodeAudioData(data); }
  catch { throw new Error(`「${name}」を開けません。コピー防止付きか、対応していない形式です。`); }
}
async function load() {
  const id = ++loadId, song = cur, rate = out?.rate || cfg.rate;
  loading = true; pcm = peaks = null; dirty = true;
  say(`「${song.name}」を読み込んでいます`);
  try {
    const data = await store.file(song.id);
    const buf = await decode(song.name, data, rate);
    if (id !== loadId) return;
    const l = buf.getChannelData(0), r = buf.numberOfChannels > 1 ? buf.getChannelData(1) : l, n = buf.length, d = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) { d[i * 2] = Math.max(-1, Math.min(1, l[i])) * 32767; d[i * 2 + 1] = Math.max(-1, Math.min(1, r[i])) * 32767; }
    const pk = new Int16Array(Math.ceil(n / 256) * 2);
    for (let b = 0; b < pk.length / 2; b++) {
      let lo = 32767, hi = -32768;
      for (let i = b * 256, e = Math.min(n, i + 256); i < e; i++) { const v = (d[i * 2] + d[i * 2 + 1]) >> 1; if (v < lo) lo = v; if (v > hi) hi = v; }
      pk[b * 2] = lo; pk[b * 2 + 1] = hi;
    }
    if (out) { await out.song(d); if (id !== loadId) return; push(); }
    pcm = d; pcmRate = rate; peaks = pk;
    fit(); seek(startSec(song)); say();
  } finally { if (id === loadId) { loading = false; dirty = true; } }
}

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
  if (!songs.length) { const li = document.createElement('li'); li.style.display = 'block'; li.style.padding = '12px 10px'; li.textContent = '「追加」から音源を選ぶか、ここにドロップしてください。'; $('songs').append(li); }
  for (const id of ['up', 'down', 'del']) $(id).disabled = !cur;
}

const addFiles = guard(async files => {
  if (playing) { say('再生中は曲を追加できません。'); return; }
  navigator.storage?.persist?.();
  let last = null; const bad = [];
  for (const f of files) {
    say(`「${f.name}」を保存しています`);
    const song = { id: crypto.randomUUID(), name: f.name.replace(/\.[^.]+$/, ''), bpm: 120, num: 4, den: 4, offset: 0, countIn: 1, order: (songs.at(-1)?.order ?? 0) + 1 };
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
  for (const id of ['bpm', 'sig', 'count', 'tap', 'here', 'snap']) $(id).disabled = !on;
  document.querySelectorAll('[data-nudge]').forEach(b => b.disabled = !on);
  $('bpm').value = on ? cur.bpm : ''; $('off').textContent = on ? cur.offset.toFixed(3) : '-';
  if (on) { $('sig').value = `${cur.num}/${cur.den}`; $('count').value = cur.countIn; }
}
const edit = guard(async change => {
  if (!cur) return;
  const atStart = !playing && Math.abs(pos - startSec(cur)) < 1e-3;
  Object.assign(cur, change); showSong(); list(); push(); dirty = true;
  if (atStart) seek(startSec(cur));
  await store.save([cur]);
});

/* ---------- 再生 ---------- */
function showPlay() {
  const b = $('play'); b.setAttribute('aria-pressed', String(playing));
  b.querySelector('path').setAttribute('d', playing ? 'M3 3h10v10H3z' : 'M4 2l10 6-10 6z');
  b.querySelector('span').textContent = playing ? '停止' : '再生';
}
const toggle = guard(async () => {
  if (playing) { playing = false; wantUntil = performance.now() + 250; out?.stop(); showPlay(); return; }
  if (!cur) { say('先に曲を追加してください。'); return; }
  const fresh = !out; await connect();
  if (loading || !pcm) { if (!fresh) say('読み込みが終わるまで少し待ってください。'); return; }
  tones(null);
  if (pos >= pcm.length / 2 / pcmRate - .01) seek(startSec(cur));
  await out.play(); playing = true; posAt = performance.now(); wantUntil = posAt + 250; showPlay();
});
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
function meter(name, peak) {
  const m = document.querySelector(`[data-track=${name}] .meter`), db = peak > 0 ? 20 * Math.log10(peak) : -99, now = performance.now(), x = v => Math.max(0, Math.min(100, (v + 60) / 60 * 100));
  const h = hold[name] ??= { db: -99, t: 0, bar: -99 };
  h.bar = Math.max(db, h.bar - 2.5);
  if (db >= h.db || now - h.t > 1500) { h.db = db; h.t = now; }
  m.children[0].style.width = x(h.bar) + '%'; m.children[1].style.left = `calc(${x(h.db)}% - ${h.db > -60 ? 2 : 0}px)`;
  m.classList.toggle('clip', h.db > -0.05);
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
        meter('oke', Math.max(s.data[2], s.data[3])); meter('click', s.data[4]);
      }
    }
  } catch (e) { console.error(e); }
  setTimeout(poll, 40);
}

/* ---------- 波形 ---------- */
const canvas = $('wave'), g = canvas.getContext('2d');
const RULER = 26, CLICK = 140;
const length = () => pcm ? pcm.length / 2 / pcmRate : 10;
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
  const px = w / view.span, X = t => (t - view.start) * px, clickTop = h - CLICK;
  g.setTransform(k, 0, 0, k, 0, 0);
  g.fillStyle = '#242527'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#313236'; g.fillRect(0, 0, w, RULER);
  if (cur) {
    const bar = barSec(cur), beat = beatSec(cur), by = [1, 2, 4, 8, 16, 32, 64, 128].find(n => n * bar * px >= 48) || 256;
    const lines = (unit, color, from) => { g.fillStyle = color; for (let i = Math.max(from, Math.floor((view.start - cur.offset) / unit)); ; i++) { const x = X(cur.offset + i * unit); if (x > w) break; if (x >= 0) g.fillRect(Math.round(x), RULER, 1, h - RULER); } };
    if (beat * px >= 14) lines(beat, '#2f3033', -1e6);
    lines(bar * by, '#3d3e42', -1e6);
    g.font = '11px "SF Mono",Menlo,Consolas,monospace'; g.textBaseline = 'middle';
    for (let i = Math.floor((view.start - cur.offset) / bar / by) * by; ; i += by) {
      const x = X(cur.offset + i * bar); if (x > w) break;
      g.fillStyle = '#6a6c70'; g.fillRect(Math.round(x), 14, 1, RULER - 14); g.fillStyle = '#b5b7ba'; g.fillText(i + 1, x + 4, 12);
    }
    // クリックの位置。細かすぎるときは小節だけ描く
    const from = -cur.countIn * cur.num, end = length(), every = beat * px >= 4 ? 1 : cur.num * by;
    for (let i = Math.max(from, Math.floor((view.start - cur.offset) / beat / every) * every); ; i += every) {
      const t = cur.offset + i * beat, x = X(t); if (x > w || t > end) break;
      const one = ((i % cur.num) + cur.num) % cur.num === 0;
      g.fillStyle = one ? '#cdb37f' : '#8b7a59'; g.fillRect(Math.round(x), clickTop + (one ? 30 : 46), Math.min(3, Math.max(1, beat * px / 4)), one ? 64 : 32);
    }
  }
  if (peaks) {
    const top = RULER + 6, mid = (top + clickTop - 6) / 2, half = (clickTop - 6 - top) / 2, a = Math.max(0, X(0)), b = Math.min(w, X(length()));
    g.fillStyle = '#34404a'; g.fillRect(a, top, b - a, half * 2);
    g.fillStyle = '#93b0c5';
    const per = pcmRate / px, raw = per < 256, n = raw ? pcm.length / 2 : peaks.length / 2, size = raw ? 1 : 256;
    for (let x = Math.floor(a); x < b; x++) {
      const s = (view.start + x / px) * pcmRate / size; let lo = 32767, hi = -32768;
      for (let i = Math.max(0, Math.floor(s)), e = Math.min(n, Math.max(i + 1, Math.floor(s + per / size) + (raw ? 1 : 0))); i < e; i++) {
        const v0 = raw ? (pcm[i * 2] + pcm[i * 2 + 1]) >> 1 : peaks[i * 2], v1 = raw ? v0 : peaks[i * 2 + 1];
        if (v0 < lo) lo = v0; if (v1 > hi) hi = v1;
      }
      if (hi >= lo) g.fillRect(x, mid - hi / 32768 * half, 1, Math.max(1, (hi - lo) / 32768 * half));
    }
  }
  if (cur) { const x = X(cur.offset); g.fillStyle = '#d8a441'; g.fillRect(Math.round(x), 0, 1, h); g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 7, 0); g.lineTo(x, 8); g.fill(); }
  g.fillStyle = '#1c1d1e'; g.fillRect(0, RULER - 1, w, 1); g.fillRect(0, clickTop, w, 1);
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
  if (had && e.type === 'pointerup' && !drag.moved && cur) seek(Math.max(Math.min(0, startSec(cur)), Math.min(length(), view.start + at(e) * view.span)));
};
box.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey) zoom(Math.exp(e.deltaY * .002), at(e)); else { view.start += (e.deltaX || e.deltaY) / 800 * view.span; clampView(); }
}, { passive: false });

/* ---------- 画面の部品 ---------- */
for (const [name, label] of [['oke', 'オケ'], ['click', 'クリック']]) {
  const el = document.querySelector(`[data-track=${name}]`), t = cfg[name];
  el.innerHTML = `<div class="r"><strong>${label}</strong>${name === 'click' ? '<select aria-label="音色"><option value="0">電子音</option><option value="1">木</option><option value="2">チッ</option></select>' : ''}</div>
    <div class="r"><button data-k="mute" title="ミュート">M</button><span class="fill"></span><button data-k="1" title="出力A（1/2・PA）">A</button><button data-k="2" title="出力B（3/4・イヤホン）">B</button></div>
    <div class="r"><input type="range" min="-60" max="6" step="0.5" aria-label="${label}の音量"><output></output></div><div class="meter"><i></i><s></s></div>`;
  const range = el.querySelector('input'), show = () => {
    range.value = t.db; el.querySelector('output').textContent = t.db <= -60 ? '-∞' : t.db.toFixed(1);
    el.querySelectorAll('[data-k]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.k === 'mute' ? t.mute : !!(t.to & +b.dataset.k))));
    push();
  };
  range.oninput = () => { t.db = +range.value; show(); if (t.db <= -60) { t.db = -999; push(); t.db = -60; } };
  range.ondblclick = () => { t.db = name === 'oke' ? 0 : -6; show(); };
  el.querySelectorAll('[data-k]').forEach(b => b.onclick = () => {
    if (b.dataset.k === 'mute') t.mute = !t.mute; else t.to ^= +b.dataset.k;
    show(); if (name === 'click' && t.to & 1 && b.dataset.k === '1') say('クリックがA（PA側）からも出ます。', true); else say();
  });
  const sel = el.querySelector('select');
  if (sel) { sel.value = cfg.sound; sel.onchange = () => { cfg.sound = +sel.value; push(); sel.blur(); }; }
  show();
}
$('play').onclick = toggle;
$('home').onclick = () => cur && seek(startSec(cur));
$('prev').onclick = () => step(-1); $('next').onclick = () => step(1);
$('bpm').onchange = () => { const v = parseBpm($('bpm').value); if (v) edit({ bpm: v }); else { say('BPMは20〜400の数字で入れてください。', true); showSong(); } };
$('bpm').onkeydown = e => { if (e.key === 'Enter') $('bpm').blur(); };
$('bpm').onfocus = () => $('bpm').select();
$('sig').onchange = () => { const [num, den] = $('sig').value.split('/').map(Number); edit({ num, den }); $('sig').blur(); };
$('count').onchange = () => { edit({ countIn: +$('count').value }); $('count').blur(); };
const tap = tapper(), onTap = () => { const v = cur && tap(performance.now(), cur.den); if (v >= 20 && v <= 400) edit({ bpm: v }); };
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
  loadId++; loading = false; cur = null; pcm = peaks = null; pos = 0; view = { start: 0, span: 10 }; dirty = true; showSong(); list(); push();
  if (songs.length) await select(songs[Math.min(i, songs.length - 1)]);
});
$('device').onclick = () => { const p = $('panel'); p.hidden = !p.hidden; $('device').setAttribute('aria-expanded', String(!p.hidden)); if (p.hidden) tones(null); };
const reconnect = guard(async () => { await disconnect(); await connect(); });
$('connect').onclick = reconnect;
for (const id of ['driver', 'mic', 'mode']) $(id).onchange = () => { cfg[id] = $(id).value; if (id === 'mode') { push(); if (out) deviceLabel(); } else { store.saveSettings(cfg); reconnect(); } };
document.querySelectorAll('[data-tone]').forEach(b => b.onclick = guard(async () => {
  const on = b.getAttribute('aria-pressed') === 'true'; if (playing) await toggle(); await connect();
  if (b.dataset.tone === '12' && out.channels < 4) { say(`今の出力は${out.channels}chなので、Bは使えません。`, true); return; }
  tones(on ? null : b);
}));
const KEYS = { ' ': toggle, k: () => document.querySelector('[data-track=click] [data-k=mute]').click(), t: onTap, Home: () => $('home').click(), Enter: () => $('home').click(), PageDown: () => step(1), PageUp: () => step(-1) };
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
  $('mic').value = cfg.mic; $('mode').value = cfg.mode;
  showSong(); deviceLabel(); list(); frame(); poll();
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
