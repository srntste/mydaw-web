// 動画の画面。選んだ音と同じ演奏の動画をフォルダから探し、動画の音をその音に入れ替える。
import { native, videoList, pickFolder, videoFile, makeMovie, dropWork, reveal, phoneStart, phonePoll, phoneStop } from './backend.js';
import { openMovie, movieSound, replaceSound, writeMovie, canEncode, canTrim } from './mp4.js';
import { blurred, cannotBlur } from './blur.js';
import { Loudness, match, findSticks } from './sync.js';

const $ = id => document.getElementById(id), RATE = 48000;
const day = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const len = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const PEAK = 240; // 波形は5ミリ秒ごと
const peaks = x => Float32Array.from({ length: Math.ceil(x.length / PEAK) }, (_, i) => { let m = 0; for (let k = i * PEAK, e = Math.min(x.length, k + PEAK); k < e; k++) m = Math.max(m, Math.abs(x[k])); return m; });
/** 同じ演奏とみなせるか。sure=はっきり同じ、maybe=たぶん同じ */
export const judge = m => !m ? '' : m.score >= .2 && m.score > m.next * 1.14 ? 'sure' : m.score >= .12 && m.score > m.next * 1.08 ? 'maybe' : 'no';

/** app: DAW側の { takes(), take(), takeSound(録音), recording(), record(), finish(), guard, say, cfg, save() } */
export function movieScreen(app) {
  const { cfg, say, guard } = app;
  let list = [], sound = null, files = new Map(), busy = false, stopIt = false, made = null, phone = null, byPhone = false, shown = false;

  /* ---------- 音 ---------- */
  async function sources(want) {
    const all = await app.takes(), box = $('m-src'), keep = want ?? box.value;
    box.replaceChildren(...[...files].map(([id, f]) => new Option(`ファイル: ${f.name}`, id)), ...all.map(({ t, song }) => new Option(`${song.name} 録音${t.no}（${day(t.date)}、${len(t.frames / t.rate)}）`, t.id)));
    if (!box.options.length) box.append(new Option('録音がありません', ''));
    box.value = keep; if (box.selectedIndex < 0) box.selectedIndex = 0;
    if (sound && sound.id !== box.value) reset();
  }
  /** 選んでいる音を開く。録音ならマイクごとの音量・パンも反映する */
  async function open() {
    const id = $('m-src').value; if (!id) throw new Error('先に録音するか、音声ファイルを選んでください。');
    const file = files.get(id), take = file ? null : (await app.takes()).find(x => x.t.id === id)?.t, key = id + (take ? app.mixKey(take) : '');
    if (sound?.key === key) return sound;
    const blob = file ?? await app.takeSound(take); let buf;
    try { buf = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(await blob.arrayBuffer()); }
    catch { throw new Error(`「${file?.name ?? '録音'}」を開けません。対応していない形式か、長すぎます。`); }
    const left = buf.getChannelData(0), right = buf.numberOfChannels > 1 ? buf.getChannelData(1) : left, mono = new Float32Array(left.length), power = new Loudness(); let top = 0;
    for (let i = 0; i < mono.length; i++) { mono[i] = (left[i] + right[i]) / 2; top = Math.max(top, Math.abs(left[i]), Math.abs(right[i])); }
    if (top < 1e-4) throw new Error('この音は無音です。');
    power.push(mono, RATE, 0);
    // 録音は小さめのことが多いので、割れない範囲でいっぱいまで上げる。手持ちのファイルはそのまま
    return sound = { id, key, left, right, gain: take ? .75 / top : 1, sec: left.length / RATE, date: take?.date ?? file.lastModified, onsets: power.onsets(), sticks: findSticks(mono, RATE), peaks: peaks(mono) };
  }

  /* ---------- 動画の一覧 ---------- */
  const LABEL = { sure: '一致', maybe: 'たぶん', no: '違う' };
  function show() {
    $('m-list').replaceChildren(...list.map(v => {
      const li = document.createElement('li'); li.tabIndex = 0; li.setAttribute('aria-current', String(made?.v === v));
      const state = v.error ? '読めない' : v.cloud ? 'クラウド' : LABEL[judge(v.hit)] ?? '';
      for (const t of [v.name, `${day(v.time)}${v.dur ? `　${len(v.dur)}` : ''}`, state]) { const e = document.createElement('span'); e.textContent = t; li.append(e); }
      li.lastChild.className = judge(v.hit); li.title = v.error ?? (v.cloud ? '中身がこのPCにありません。押すとダウンロードしてから調べます' : '押すと、この動画に合わせます');
      li.onclick = () => use(v); li.onkeydown = e => { if (e.key === 'Enter') use(v); };
      return li;
    }));
    $('m-none').hidden = !!list.length; $('m-find').disabled = !list.length && !busy;
    $('m-find').querySelector('span').textContent = busy ? 'やめる' : '同じ演奏を探す';
    for (const id of ['m-src', 'm-file', 'm-folder', 'm-shift']) $(id).disabled = busy; if (made) buttons();
  }
  function reset() { sound = null; for (const v of list) v.hit = null; show(); }
  const add = v => { const old = list.findIndex(x => x.path && x.path === v.path); if (old >= 0) list.splice(old, 1); list.unshift(v); return v; };
  async function folder(dir) {
    if (!native) return;
    const [at, found] = await videoList(dir), old = new Map(list.map(v => [v.path + v.size + v.time, v]));
    cfg.videoDir = at; app.save(); $('m-dir').textContent = at;
    list = found.sort((a, b) => b.time - a.time).map(v => old.get(v.path + v.size + v.time) ?? { ...v, file: videoFile(v.path, v.size) }); show();
  }

  /** 動画の音の立ち上がりを調べる。一度調べたら覚えておく */
  async function listen(v) {
    if (v.onsets) return;
    const m = await openMovie(v.file), power = new Loudness(); await movieSound(m, (x, rate, t) => power.push(x, rate, t));
    v.movie = m; v.dur = m.dur; v.onsets = power.onsets(); v.error = null;
  }
  async function compare(v, s) { await listen(v); v.hit = match(s.onsets, v.onsets); return v.hit; }

  /* ---------- 探して合わせる ---------- */
  /** 時間のかかる処理は1つずつ */
  const work = f => guard(async (...a) => { if (busy) return; busy = true; stopIt = false; show(); try { return await f(...a); } finally { busy = false; show(); } });
  const search = work(async () => {
    if (app.recording()) { say('録音を止めてから探してください。'); return; }
    const s = await open(), near = list.filter(v => !v.cloud).sort((a, b) => Math.abs(a.time - s.date) - Math.abs(b.time - s.date)), skipped = list.length - near.length; let n = 0;
    for (const v of near) {
      if (stopIt) { say('やめました。'); return; }
      say(`動画を調べています（${++n}/${near.length}）`);
      try { await compare(v, s); } catch (e) { console.error(v.name, e); v.error = e.message; }
      show(); await new Promise(r => setTimeout(r));
    }
    list.sort((a, b) => (b.hit?.score ?? -1) - (a.hit?.score ?? -1)); show();
    const cloud = skipped ? `クラウドにしかない動画${skipped}本は調べていません。` : '', best = list[0];
    if (!near.length) { say(cloud || '動画がありません。', true); return; }
    if (judge(best.hit) === 'sure') { await make(best, s); if (cloud) say(`${$('msg').textContent} ${cloud}`); }
    else if (judge(best.hit) === 'maybe') say(`はっきり同じとは言えませんが、一番近いのは「${best.name}」です。押すと合わせるので、見て確かめてください。${cloud}`);
    else say(`同じ演奏の動画は見つかりませんでした。${cloud}`, true);
  });
  const use = work(async (v, sent) => {
    if (app.recording()) { say('録音を止めてから選んでください。'); return; }
    const s = await open(); say(`「${v.name}」を調べています`);
    try { await compare(v, s); v.cloud = false; } catch (e) { v.error = e.message; throw e; }
    if (sent === true && judge(v.hit) === 'no') { say(`「${v.name}」を受け取りましたが、選んでいる音とは違う演奏のようです。音を選び直すか、一覧の動画を押すと合わせられます。`, true); return; }
    await make(v, s); return true;
  });

  /** スティックの合図のあとが、動画の何秒か。録音に合図が入っていなければ、動画の音で探す。なければnull */
  async function afterSticks(v, s) {
    if (v.hit.count?.s === s) return v.hit.count;
    let c = s.sticks && s.sticks.start - v.hit.at > .05 ? { s, n: s.sticks.count, start: s.sticks.start - v.hit.at } : null;
    if (!c && !s.sticks) {
      let x = null, rate = 0; await movieSound(v.movie, (a, r, t) => { x ??= new Float32Array(r * 90); rate = r; const o = Math.round(t * r); if (o >= 0 && o < x.length) x.set(a.subarray(0, x.length - o), o); });
      const f = x && findSticks(x, rate); if (f) c = { s, n: f.count, start: f.start };
    }
    return v.hit.count = c && c.start < v.movie.dur - 1 ? c : { s, n: 0, start: 0 };
  }
  /** カットした範囲から、残す範囲を出す。時刻は全部、元の動画での秒 */
  const rest = (cuts, dur) => { const out = []; let at = 0; for (const [a, b] of cuts) { if (a > at) out.push([at, a]); at = Math.max(at, b); } if (at < dur) out.push([at, dur]); return out; };
  const merge = cuts => { const out = []; for (const [a, b] of cuts.slice().sort((p, q) => p[0] - q[0])) { const l = out.at(-1); if (l && a <= l[1] + .02) l[1] = Math.max(l[1], b); else out.push([a, b]); } return out; };
  /** 残す範囲に合わせて、選んだ音を切り出す */
  function cutSound({ v, s, shift }, keep) {
    const from = Math.round((v.hit.at - shift / 1000) * RATE), n = Math.round(keep.reduce((x, [a, b]) => x + b - a, 0) * RATE), dur = v.movie.dur;
    const cut = x => {
      const y = new Float32Array(n); let len = 0;
      for (const [a, b] of keep) {
        const o = Math.round(len * RATE), in0 = Math.round(a * RATE) + from; len += b - a; const e = Math.min(n, Math.round(len * RATE));
        // つなぎ目でプチッと鳴らないように、3ミリ秒だけなめらかにする
        for (let i = o; i < e; i++) { const k = i - o, f = Math.min(1, a > 0 ? k / 144 : 1, b < dur - .01 ? (e - i) / 144 : 1); y[i] = (x[k + in0] || 0) * s.gain * f; }
      }
      return y;
    };
    const left = cut(s.left); return [left, s.right === s.left ? left : cut(s.right)];
  }
  const kept = () => { const { dur, scale } = made.v.movie, q = t => Math.round(t * scale) / scale; return rest(made.cuts, dur).map(([a, b]) => [q(a), q(b)]).filter(([a, b]) => b > a); };
  /** 動画の音を入れ替えて、見本を作る（保存はまだしない）。shiftは手で直した分（ミリ秒、＋で音を遅らせる）。カットは見本には入れず、再生のときに飛ばす */
  async function make(v, s, shift = 0) {
    const old = made?.v === v && made.s === s ? made : null; say(old ? '音の位置を直しています' : `「${v.name}」の音を入れ替えています`);
    const { dur } = v.movie, trim = canTrim(v.movie), count = trim ? await afterSticks(v, s) : { n: 0 }, job = await replaceSound(v.movie, ...cutSound({ v, s, shift }, [[0, dur]]));
    if (!old) { clear(); v.noBlur ??= await cannotBlur(v.movie); }
    player.removeAttribute('src'); player.load();
    const out = await makeMovie(v, stem(v), o => o.write(job.tail), { patches: job.patches, work: true, old: old?.out ?? null, reuse: !!old });
    if (old?.out.blob) URL.revokeObjectURL(old.out.url);
    made = { v, s, cuts: [], undo: [], boxes: [], saved: null, ...old, out, shift, count, trim, job, changed: true }; show();
    $('m-done').hidden = false; $('m-shift').value = shift; shiftText(); $('m-nocodec').hidden = true; player.src = out.url;
    if (!old) { view = { start: 0, span: dur }; sel = null; aim(false); } boxes(); buttons(); dirty = true;
    if (old) { say('音の位置を直しました。'); return; }
    const from = v.hit.at - shift / 1000, head = Math.max(0, -from), tail = Math.max(0, dur + from - s.sec), quiet = [head > .3 && `最初の${head.toFixed(1)}秒`, tail > .3 && `最後の${tail.toFixed(1)}秒`].filter(Boolean);
    const doubt = { sure: '', maybe: '同じ演奏かはっきりしないので、見て確かめてください。', no: '違う演奏のようです。見て確かめてください。' }[judge(v.hit)];
    say(`「${v.name}」と合わせました。「保存」を押すとファイルになります。${quiet.length ? `${quiet.join('と')}は、選んだ音がないので無音です。` : ''}${doubt}`, !!doubt);
  }
  const stem = v => v.name.replace(/\.[^.]+$/, '');
  /** 今の編集のとおりに、完成した動画を書く。カットかぼかしがあるときだけ、残すコマで映像を作り直す */
  const save = work(async () => {
    const m = made; if (!m) return null; const opt = { old: m.saved }, name = stem(m.v), keep = kept(), v = m.v.movie; let out = null, note = '';
    if (m.boxes.length && m.v.noBlur) { say(m.v.noBlur, true); return null; }
    player.pause();
    if (m.boxes.length || (m.cuts.length && !m.v.noBlur)) {
      const tell = p => say(`動画を作っています ${Math.floor(p * 100)}%`); tell(0);
      try { out = await makeMovie(null, name, o => writeMovie(v, ...cutSound(m, keep), keep, o, blurred(v, keep, m.boxes, tell, () => stopIt)), opt); }
      catch (e) { if (m.boxes.length || stopIt) throw e; console.error(e); }
    }
    if (!out) {
      say('保存しています'); const job = m.cuts.length ? await replaceSound(v, ...cutSound(m, keep), keep) : m.job;
      out = await makeMovie(m.v, name, o => o.write(job.tail), { ...opt, patches: job.patches });
      if (m.cuts.length) note = '。カットした所は再生されませんが、この動画の形式ではファイルの中に残ります';
    }
    m.saved = out; m.changed = false; say(`${native ? '保存しました' : 'できました'}: ${out.name}${m.boxes.length ? `（ぼかし${m.boxes.length}か所）` : ''}${note}`); return out;
  });
  function clear() { $('m-done').hidden = true; $('m-play').pause(); $('m-play').removeAttribute('src'); $('m-play').load(); if (made?.out.blob) URL.revokeObjectURL(made.out.url); if (made) dropWork().catch(() => {}); made = null; sel = null; }
  const shiftText = () => { const v = +$('m-shift').value; $('m-shiftv').textContent = (v > 0 ? '+' : '') + v + 'ms'; };

  /* ---------- カット ---------- */
  let view = { start: 0, span: 10 }, sel = null, dirty = true; const wave = $('m-wave'), player = $('m-play');
  /* ぼかす場所。[左, 上, 幅, 高さ] を、見えている映像に対する割合で持つ */
  let aiming = false, box = null;
  /** 映像が見えている四角（黒い余白を除く） */
  const screen = () => { const w = player.clientWidth, h = player.clientHeight, k = Math.min(w / (player.videoWidth || 1), h / (player.videoHeight || 1)), vw = player.videoWidth * k, vh = player.videoHeight * k; return { x: (w - vw) / 2, y: (h - vh) / 2, w: vw, h: vh }; };
  function boxes() {
    const r = screen(), layer = $('m-boxes'); layer.classList.toggle('aim', aiming);
    layer.replaceChildren(...(made ? [...made.boxes, ...(box ? [box] : [])] : []).map(b => {
      const e = document.createElement('div'); Object.assign(e.style, { left: r.x + b[0] * r.w + 'px', top: r.y + b[1] * r.h + 'px', width: b[2] * r.w + 'px', height: b[3] * r.h + 'px' });
      if (b !== box) { const x = document.createElement('button'); x.textContent = '×'; x.title = 'このぼかしをやめる'; x.onpointerdown = ev => ev.stopPropagation(); x.onclick = () => { if (busy) return; made.boxes = made.boxes.filter(o => o !== b); made.changed = true; boxes(); buttons(); }; e.append(x); }
      return e;
    }));
  }
  function aim(on) { aiming = on; box = null; $('m-blur').setAttribute('aria-pressed', String(on)); $('m-screen').classList.toggle('big', on); boxes(); if (on) { $('m-screen').scrollIntoView({ block: 'start' }); say('ぼかす所を、動画の上でドラッグして囲んでください。'); } }
  {
    const layer = $('m-boxes'); let from = null; const at = e => { const b = layer.getBoundingClientRect(), r = screen(), c = v => Math.max(0, Math.min(1, v)); return [c((e.clientX - b.left - r.x) / r.w), c((e.clientY - b.top - r.y) / r.h)]; };
    layer.onpointerdown = e => { if (!aiming || busy || e.button) return; e.preventDefault(); try { layer.setPointerCapture(e.pointerId); } catch {} from = at(e); };
    layer.onpointermove = e => { if (!from) return; const p = at(e); box = [Math.min(p[0], from[0]), Math.min(p[1], from[1]), Math.abs(p[0] - from[0]), Math.abs(p[1] - from[1])]; boxes(); };
    layer.onpointerup = layer.onpointercancel = e => { if (from && box && e.type === 'pointerup' && box[2] > .01 && box[3] > .01) { made.boxes.push(box); made.changed = true; say('ぼかす所を決めました。動画の最初から最後までぼかします。「保存」を押すと入ります。'); } from = null; box = null; if (e.type === 'pointerup') aim(false); buttons(); };
    new ResizeObserver(() => boxes()).observe(player); player.addEventListener('loadedmetadata', () => boxes());
    // 最後まで行ったあとの再生は、頭から
    player.addEventListener('play', () => { const l = made?.cuts.at(-1); if (l && l[1] >= made.v.movie.dur - .05 && player.currentTime >= l[0] - .05) player.currentTime = 0; });
  }
  function buttons() {
    const off = busy || !made?.trim; for (const id of ['m-before', 'm-after']) $(id).disabled = off;
    $('m-cut').disabled = off || !sel; $('m-sticks').disabled = off || !made.count.n || made.count.start <= 0; $('m-undo').disabled = busy || !made?.undo.length; $('m-all').disabled = off || !made.cuts.length;
    $('m-blur').disabled = busy || !made || !!made.v.noBlur; $('m-blur').title = made?.v.noBlur || '動画の上をドラッグして、ぼかす所を決める';
    $('m-save').disabled = busy || !made; $('m-save').setAttribute('aria-pressed', String(!!made?.changed)); $('m-open').disabled = !made?.saved; $('m-path').textContent = !made ? '' : made.saved ? (made.changed ? '変えたあと、まだ保存していません' : made.saved.name) : 'まだ保存していません';
  }
  /** カットや音の位置を変える。前の状態は「取り消し」で戻せる */
  async function change(cuts, shift = made.shift, push = true) {
    if (!made || busy) return; const old = { cuts: made.cuts, shift: made.shift }, left = rest(cuts, made.v.movie.dur).reduce((n, [a, b]) => n + b - a, 0);
    if (left < .5) { say('全部カットすると動画がなくなります。', true); return; }
    if (shift !== made.shift) { const at = player.currentTime, go = !player.paused; if (!await remake(shift)) return; player.currentTime = at; if (go) player.play().catch(() => {}); }
    if (push) made.undo.push(old); else made.undo.pop();
    if (cuts !== made.cuts) { made.cuts = cuts; say(`できあがりの長さ ${len(left)}`); } made.changed = true; sel = null; dirty = true; buttons();
  }
  const remake = work(async shift => { await make(made.v, made.s, shift); return true; });
  const cutOut = (a, b) => { a = Math.max(0, a); b = Math.min(made.v.movie.dur, b); if (b - a >= .02) change(merge([...made.cuts, [a, b]])); };
  const back = () => { const o = made?.undo.at(-1); if (o) change(o.cuts, o.shift, false); };
  const zoom = (k, at = .5) => { if (!made) return; const d = made.v.movie.dur, t = view.start + view.span * at; view.span = Math.min(d, Math.max(.5, view.span * k)); view.start = Math.max(0, Math.min(d - view.span, t - view.span * at)); dirty = true; };
  const place = e => { const r = wave.getBoundingClientRect(); return Math.max(0, Math.min(made.v.movie.dur, view.start + (e.clientX - r.left) / r.width * view.span)); };
  let drag = null;
  wave.onpointerdown = e => { if (!made || busy || e.button) return; try { wave.setPointerCapture(e.pointerId); } catch {} drag = { x: e.clientX, t: place(e), moved: false }; };
  wave.onpointermove = e => { if (!drag || !made) return; if (Math.abs(e.clientX - drag.x) > 4) drag.moved = true; if (drag.moved && made.trim) { const t = place(e); sel = [Math.min(t, drag.t), Math.max(t, drag.t)]; buttons(); dirty = true; } };
  wave.onpointerup = wave.onpointercancel = e => { if (drag && made && !drag.moved && e.type === 'pointerup') { sel = null; player.currentTime = drag.t; buttons(); dirty = true; } drag = null; };
  wave.addEventListener('wheel', e => { e.preventDefault(); if (!made) return; const r = wave.getBoundingClientRect(); if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { view.start += (e.deltaX || e.deltaY) / 800 * view.span; zoom(1); } else zoom(Math.exp(e.deltaY * .002), (e.clientX - r.left) / r.width); }, { passive: false });
  let lastAt = -1;
  function draw() {
    if (shown) requestAnimationFrame(draw);
    if (!made || !player.getAttribute('src')) return;
    const t = player.currentTime, k = devicePixelRatio || 1, w = Math.round(wave.clientWidth * k), h = Math.round(wave.clientHeight * k); if (!w) return;
    const skip = !player.paused && !player.seeking && made.cuts.find(([a, b]) => t >= a - .012 && t < b - .012); // カットした所は飛ばす
    if (skip) { if (skip[1] >= made.v.movie.dur - .05) { player.pause(); player.currentTime = skip[0]; } else player.currentTime = skip[1]; }
    if (!player.paused && (t < view.start || t > view.start + view.span)) { view.start = Math.max(0, Math.min(made.v.movie.dur - view.span, t - view.span * .05)); dirty = true; }
    if (wave.width !== w || wave.height !== h) { wave.width = w; wave.height = h; dirty = true; }
    if (!dirty && t === lastAt) return; dirty = false; lastAt = t;
    const g = wave.getContext('2d'), X = s => (s - view.start) / view.span * w, p = made.s.peaks, off = made.v.hit.at - made.shift / 1000;
    g.fillStyle = '#04060a'; g.fillRect(0, 0, w, h); g.fillStyle = '#ff4da6';
    for (let x = 0; x < w; x++) { const a = Math.floor((view.start + x / w * view.span + off) * RATE / PEAK), b = Math.max(a + 1, Math.floor((view.start + (x + 1) / w * view.span + off) * RATE / PEAK)); let m = 0; for (let i = Math.max(0, a); i < b && i < p.length; i++) m = Math.max(m, p[i]); const y = Math.max(1, Math.min(1, m * made.s.gain / .8) * h * .92); g.fillRect(x, (h - y) / 2, 1, y); }
    for (const [a, b] of made.cuts) { g.fillStyle = 'rgba(11,13,18,.86)'; g.fillRect(X(a), 0, X(b) - X(a), h); g.fillStyle = '#ff4d5e'; for (const e of [a, b]) g.fillRect(Math.round(X(e)), 0, k, h); }
    if (sel) { g.fillStyle = 'rgba(92,242,255,.25)'; g.fillRect(X(sel[0]), 0, X(sel[1]) - X(sel[0]), h); }
    g.fillStyle = '#fff'; g.fillRect(Math.round(X(t)) - k, 0, 2 * k, h);
    const tm = s => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`; $('m-time').textContent = sel ? `${tm(sel[0])} 〜 ${tm(sel[1])}（${(sel[1] - sel[0]).toFixed(2)}秒）` : tm(t);
  }
  const keys = e => {
    if (e.target.matches('select,input[type=text]') || !made) return false;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { back(); return true; }
    if (e.ctrlKey || e.metaKey || e.altKey || e.target === player) return false;
    if (e.key === ' ') { if (!player.paused) player.pause(); else player.play().catch(() => {}); return true; }
    if (/^Arrow(Left|Right)$/.test(e.key) && e.target !== $('m-shift')) { player.currentTime = Math.max(0, player.currentTime + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 1 / 30)); return true; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !busy) { cutOut(...sel); return true; }
    return false;
  };

  /* ---------- スマホ ---------- */
  async function link(on) {
    $('m-phone').setAttribute('aria-pressed', String(on)); $('m-qr').hidden = !on;
    if (!on) { phone = null; await phoneStop(); return; }
    phone = await phoneStart(cfg.phoneKey ??= crypto.randomUUID().replaceAll('-', '')); app.save();
    $('m-code').src = 'data:image/svg+xml,' + encodeURIComponent(phone.qr); $('m-url').textContent = phone.url;
    if (!link.on) { link.on = true; talk(); }
  }
  async function talk() {
    while (phone) {
      const rec = app.recording();
      const p = await phonePoll({ text: $('msg').textContent || (rec ? 'PCで録音しています' : 'つながりました'), rec, file: made && !made.changed ? made.saved?.path ?? null : null }).catch(() => null);
      if (p) {
        $('m-state').textContent = p.total ? `動画を受け取っています ${Math.floor(p.got / p.total * 100)}%` : p.phone ? 'スマホとつながっています' : 'カメラでQRコードを読み取ってください';
        $('m-state').className = p.phone ? 'on' : ''; for (const e of p.events) await heard(e);
      }
      await new Promise(r => setTimeout(r, 400));
    }
    link.on = false;
  }
  const heard = guard(async e => {
    // スマホの「撮る」で始めた録音は、撮り終わって動画が届き始めたら止める
    const end = async () => { if (byPhone && app.recording()) await app.finish(); };
    if (e.kind === 'go') { clear(); if (!app.recording() && !busy) { await app.record(); byPhone = app.recording(); } }
    if (e.kind === 'cancel') { await end(); byPhone = false; }
    if (e.kind === 'receiving') { clear(); await end(); }
    if (e.kind === 'failed') say('動画を最後まで受け取れませんでした。スマホからもう一度送ってください。', true);
    if (e.kind === 'file') {
      const all = (await videoList(null))[1], v = all.find(x => x.path === e.path); if (!v) return;
      const item = add({ ...v, file: videoFile(v.path, v.size) }); show();
      while (busy) await new Promise(r => setTimeout(r, 200));
      if (byPhone) { byPhone = false; await sources(app.take()?.id); }
      if (!app.recording() && $('m-src').value) { if (await use(item, true) && judge(item.hit) === 'sure') { await save(); } } else say(`「${v.name}」を受け取りました。`);
    }
  });

  /* ---------- 画面 ---------- */
  async function toggle(on) {
    if (on && !canEncode()) { say('このブラウザでは動画を作れません。新しくしてから開いてください。', true); return; }
    shown = on; document.body.classList.toggle('movie', on); $('movie').hidden = !on; say();
    if (!on) { $('m-play').pause(); stopIt = true; if (phone) await link(false); app.back(); return; }
    requestAnimationFrame(draw); await sources(app.take()?.id); if (native) await folder(cfg.videoDir); show();
  }
  const addFiles = fs => {
    const heardFile = f => /^audio\//.test(f.type) || /\.(wav|mp3|m4a|aac|flac|ogg)$/i.test(f.name);
    for (const f of fs) {
      if (heardFile(f)) { const id = `file:${f.name}:${f.size}:${f.lastModified}`; files.set(id, f); sources(id); }
      else if (/\.(mp4|mov|m4v)$/i.test(f.name) || /^video\//.test(f.type)) { if (!list.some(v => v.name === f.name && v.size === f.size)) add({ name: f.name, size: f.size, time: f.lastModified, blob: f, file: { size: f.size, read: (a, b) => f.slice(a, b).arrayBuffer() } }); }
    }
    show();
  };
  $('m-phone').hidden = $('m-open').hidden = !native; dropWork().catch(() => {});
  if (native) $('m-folder').querySelector('span').textContent = 'フォルダを選ぶ';
  $('moviebtn').onclick = guard(() => toggle(true)); $('m-back').onclick = guard(() => toggle(false));
  $('m-src').onchange = () => { $('m-src').blur(); reset(); };
  $('m-file').onclick = () => $('m-afile').click(); $('m-afile').onchange = () => { addFiles([...$('m-afile').files]); $('m-afile').value = ''; };
  $('m-folder').onclick = guard(async () => { if (!native) { $('m-vfile').click(); return; } const d = await pickFolder(cfg.videoDir); if (d) await folder(d); });
  $('m-vfile').onchange = () => { addFiles([...$('m-vfile').files]); $('m-vfile').value = ''; };
  $('m-find').onclick = () => { if (busy) { stopIt = true; return; } return search(); };
  $('m-phone').onclick = guard(() => link(!phone));
  $('m-shift').oninput = shiftText; const slide = () => { if (made) return change(made.cuts, +$('m-shift').value); }; $('m-shift').onchange = slide; $('m-shift').ondblclick = () => { $('m-shift').value = 0; slide(); };
  $('m-cut').onclick = () => sel && cutOut(...sel); $('m-before').onclick = () => cutOut(0, player.currentTime); $('m-after').onclick = () => cutOut(player.currentTime, Infinity); $('m-sticks').onclick = () => cutOut(0, made.count.start);
  $('m-undo').onclick = back; $('m-all').onclick = () => change([]); $('m-in').onclick = () => zoom(.5, Math.max(0, Math.min(1, (player.currentTime - view.start) / view.span))); $('m-out').onclick = () => zoom(2);
  $('m-play').onloadedmetadata = () => { $('m-nocodec').hidden = $('m-play').videoWidth > 0; }; // 音だけ出て映像が出ないPCもある
  $('m-play').onerror = () => { if ($('m-play').getAttribute('src')) $('m-nocodec').hidden = false; };
  $('m-open').onclick = guard(() => made?.saved && reveal(made.saved.path)); $('m-blur').onclick = () => aim(!aiming);
  $('m-save').onclick = guard(async () => {
    const out = made && !made.changed && made.saved ? made.saved : await save(); if (!out || native) return;
    const f = new File([out.blob], out.name, { type: 'video/mp4' });
    if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); } catch (e) { if (e.name === 'NotAllowedError') say('準備ができました。もう一度「保存」を押してください。'); else if (e.name !== 'AbortError') throw e; } return; }
    const a = document.createElement('a'); a.href = out.url; a.download = f.name; a.click();
  });
  return {
    get shown() { return shown; }, key: keys, drop: addFiles, changed: () => shown && sources(app.take()?.id),
    /** 選んでいる録音で開いて、すぐに探す */
    run: guard(async () => { if (!shown) await toggle(true); if (shown && list.length) await search(); else if (shown) say('動画の入っているフォルダを選んでください。'); })
  };
}
