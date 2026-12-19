// 動画の画面。選んだ音と同じ演奏の動画をフォルダから探し、動画の音をその音に入れ替える。
import { native, videoList, pickFolder, videoFile, makeMovie, reveal, phoneStart, phonePoll, phoneStop } from './backend.js';
import { openMovie, movieSound, replaceSound, canEncode, canTrim } from './mp4.js';
import { Loudness, match, findSticks } from './sync.js';

const $ = id => document.getElementById(id), RATE = 48000;
const day = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const len = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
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
    return sound = { id, key, left, right, gain: take ? .75 / top : 1, sec: left.length / RATE, date: take?.date ?? file.lastModified, onsets: power.onsets(), sticks: findSticks(mono, RATE) };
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
    for (const id of ['m-src', 'm-file', 'm-folder', 'm-shift']) $(id).disabled = busy;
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
    await make(v, s);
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
  /** 動画の音を入れ替えて保存する。shiftは手で直した分（ミリ秒、＋で音を遅らせる）、startは動画の何秒から始めるか（なければスティックのあと） */
  async function make(v, s, shift = 0, start = null) {
    say(`「${v.name}」の音を入れ替えています`);
    const trim = canTrim(v.movie), count = trim ? await afterSticks(v, s) : { n: 0, start: 0 }, auto = start === null; start = trim ? Math.max(0, Math.min(v.movie.dur - 1, start ?? count.start)) : 0;
    const n = Math.round((v.movie.dur - start) * RATE), from = Math.round((v.hit.at + start - shift / 1000) * RATE), cut = x => { const y = new Float32Array(n), a = Math.max(0, -from), b = Math.min(n, x.length - from); for (let i = a; i < b; i++) y[i] = x[i + from] * s.gain; return y; };
    const left = cut(s.left), right = s.right === s.left ? left : cut(s.right), job = await replaceSound(v.movie, left, right, start), again = made?.v === v && made.s === s;
    if (!again) clear();
    const player = $('m-play'); player.removeAttribute('src'); player.load();
    const out = await makeMovie(v, job, again ? made.out : null);
    if (made && made.out.url !== out.url && made.out.blob) URL.revokeObjectURL(made.out.url);
    made = { v, s, out, shift, start }; show();
    $('m-startv').textContent = start ? `元の動画の${start.toFixed(2)}秒から` : '元の動画の頭から'; $('m-sticks').disabled = !count.n; $('m-here').disabled = !trim; $('m-top').disabled = !start;
    $('m-done').hidden = false; $('m-shift').value = shift; shiftText(); $('m-path').textContent = out.name; $('m-nocodec').hidden = true; player.src = out.url;
    const head = Math.max(0, -from / RATE), tail = Math.max(0, (n - (s.left.length - from)) / RATE), quiet = [head > .3 && `最初の${head.toFixed(1)}秒`, tail > .3 && `最後の${tail.toFixed(1)}秒`].filter(Boolean);
    const doubt = { sure: '', maybe: '同じ演奏かはっきりしないので、見て確かめてください。', no: '違う演奏のようです。見て確かめてください。' }[judge(v.hit)];
    const begin = auto && trim ? count.n ? `スティック${count.n}回のあとから始まります。` : 'スティックの合図が見つからないので、頭から始まります。' : '';
    say(`${native ? '保存しました' : 'できました'}: ${out.name}。${begin}${quiet.length ? `${quiet.join('と')}は、選んだ音がないので無音です。` : ''}${doubt}`, !!doubt);
  }
  function clear() { $('m-done').hidden = true; $('m-play').pause(); if (made?.out.blob) URL.revokeObjectURL(made.out.url); made = null; }
  const shiftText = () => { const v = +$('m-shift').value; $('m-shiftv').textContent = (v > 0 ? '+' : '') + v + 'ms'; };
  const again = work(async () => { if (made) { const p = $('m-play').currentTime, go = !$('m-play').paused; await make(made.v, made.s, +$('m-shift').value, made.start); $('m-play').currentTime = p; if (go) $('m-play').play().catch(() => {}); } });
  const begin = f => work(async () => { if (made) await make(made.v, made.s, made.shift, f()); });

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
      const p = await phonePoll({ text: $('msg').textContent || (rec ? 'PCで録音しています' : 'つながりました'), rec, file: made?.out.path ?? null }).catch(() => null);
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
      if (!app.recording() && $('m-src').value) await use(item, true); else say(`「${v.name}」を受け取りました。`);
    }
  });

  /* ---------- 画面 ---------- */
  async function toggle(on) {
    if (on && !canEncode()) { say('このブラウザでは動画を作れません。新しくしてから開いてください。', true); return; }
    shown = on; document.body.classList.toggle('movie', on); $('movie').hidden = !on; say();
    if (!on) { $('m-play').pause(); stopIt = true; if (phone) await link(false); app.back(); return; }
    await sources(app.take()?.id); if (native) await folder(cfg.videoDir); show();
  }
  const addFiles = fs => {
    const heardFile = f => /^audio\//.test(f.type) || /\.(wav|mp3|m4a|aac|flac|ogg)$/i.test(f.name);
    for (const f of fs) {
      if (heardFile(f)) { const id = `file:${f.name}:${f.size}:${f.lastModified}`; files.set(id, f); sources(id); }
      else if (/\.(mp4|mov|m4v)$/i.test(f.name) || /^video\//.test(f.type)) { if (!list.some(v => v.name === f.name && v.size === f.size)) add({ name: f.name, size: f.size, time: f.lastModified, blob: f, file: { size: f.size, read: (a, b) => f.slice(a, b).arrayBuffer() } }); }
    }
    show();
  };
  $('m-phone').hidden = $('m-open').hidden = !native; $('m-get').hidden = native;
  if (native) $('m-folder').querySelector('span').textContent = 'フォルダを選ぶ';
  $('moviebtn').onclick = guard(() => toggle(true)); $('m-back').onclick = guard(() => toggle(false));
  $('m-src').onchange = () => { $('m-src').blur(); reset(); };
  $('m-file').onclick = () => $('m-afile').click(); $('m-afile').onchange = () => { addFiles([...$('m-afile').files]); $('m-afile').value = ''; };
  $('m-folder').onclick = guard(async () => { if (!native) { $('m-vfile').click(); return; } const d = await pickFolder(cfg.videoDir); if (d) await folder(d); });
  $('m-vfile').onchange = () => { addFiles([...$('m-vfile').files]); $('m-vfile').value = ''; };
  $('m-find').onclick = () => { if (busy) { stopIt = true; return; } return search(); };
  $('m-phone').onclick = guard(() => link(!phone));
  $('m-shift').oninput = shiftText; $('m-shift').onchange = again; $('m-shift').ondblclick = () => { $('m-shift').value = 0; again(); };
  $('m-sticks').onclick = begin(() => null); $('m-here').onclick = begin(() => made.start + $('m-play').currentTime); $('m-top').onclick = begin(() => 0);
  $('m-play').onloadedmetadata = () => { $('m-nocodec').hidden = $('m-play').videoWidth > 0; }; // 音だけ出て映像が出ないPCもある
  $('m-play').onerror = () => { if ($('m-play').getAttribute('src')) $('m-nocodec').hidden = false; };
  $('m-open').onclick = guard(() => reveal(made.out.path));
  $('m-get').onclick = guard(async () => {
    const f = new File([made.out.blob], made.out.name, { type: 'video/mp4' });
    if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); } catch (e) { if (e.name !== 'AbortError') throw e; } return; }
    const a = document.createElement('a'); a.href = made.out.url; a.download = f.name; a.click();
  });
  return {
    get shown() { return shown; }, drop: addFiles, changed: () => shown && sources(app.take()?.id),
    /** 選んでいる録音で開いて、すぐに探す */
    run: guard(async () => { if (!shown) await toggle(true); if (shown && list.length) await search(); else if (shown) say('動画の入っているフォルダを選んでください。'); })
  };
}
