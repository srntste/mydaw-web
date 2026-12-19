// 音の出口。Windowsアプリ（ASIO）とブラウザ（AudioWorklet）を同じ形で使えるようにする。
export const native = !!window.__TAURI__;
const CHUNK = 1 << 17;
/** エンジンに置ける音源の数と、status().data の中で入力の数が入る場所（crates/engine の TRACKS, STATUS） */
export const TRACKS = 14, LAYOUT = 4, INPUTS = 2 + TRACKS + 1 + 8;
const invoke = (...a) => window.__TAURI__.core.invoke(...a);

export const drivers = () => native ? invoke('drivers') : Promise.resolve([]);

async function openNative({ driver }) {
  const d = await invoke('open', { driver });
  // 命令は送った順に届ける
  let queue = Promise.resolve(), token = 0;
  const send = (cmd, args) => queue = queue.then(() => invoke(cmd, args));
  let timer = 0;
  const pull = async () => {
    const b = await invoke('record_read'), data = new Float32Array(b.slice(4));
    if (data.length) self.onInput?.(data, d.inputs);
    return new Uint8Array(b)[0] === 1;
  };
  const self = {
    name: d.driver.replace(/ ASIO Driver$/, ''), rate: d.sample_rate, channels: d.outputs, latency: d.latency, hasInput: d.inputs > 0,
    set: p => send('set', { params: p }),
    async song(which, pcm, start = 0) {
      const my = ++token; // 途中で別の曲に変わったら送るのをやめる
      await send('song_begin');
      for (let i = 0; i < pcm.length; i += CHUNK) {
        if (my !== token) return;
        const c = pcm.slice(i, i + CHUNK); await send('song_chunk', new Uint8Array(c.buffer)); }
      if (my === token) await send('song_end', { which, start });
    },
    play: () => { invoke('awake', { on: true }); return send('play'); },
    stop: () => { invoke('awake', { on: false }); return send('stop'); },
    async record() {
      invoke('awake', { on: true }); await send('record');
      const loop = async () => { await pull().catch(() => {}); if (timer) timer = setTimeout(loop, 100); };
      timer = setTimeout(loop, 100);
    },
    async recordEnd() {
      clearTimeout(timer); timer = 0; await send('record_end');
      for (let i = 0; i < 40 && !await pull(); i++) await new Promise(r => setTimeout(r, 50));
    },
    seek: pos => send('seek', { pos }),
    tone: (mask, hz) => send('tone', { mask, hz }),
    move: (which, start) => send('move_clip', { which, start }),
    async status() {
      const s = await invoke('status');
      if (!s) return { dead: '音声が止まりました' };
      return s.reset ? { dead: '機器の設定が変わりました' } : { data: s.data, calls: s.callbacks };
    },
    panel: () => invoke('panel'),
    close: () => { clearTimeout(timer); timer = 0; return invoke('close'); }
  };
  return self;
}

export const ipad = !native && 'audioSession' in navigator && navigator.maxTouchPoints > 1;
const USB = /ZOOM|AMS|USB/i;
let mic = null;
async function openWeb({ useMic }) {
  // AudioContextはボタンを押した直後に作らないとSafariで鳴らない
  const ctx = new AudioContext({ latencyHint: 'interactive' });
  const resumed = ctx.resume();
  let note = '';
  const ask = async extra => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 4 }, ...extra } });
  const stopMic = () => { mic?.getTracks().forEach(t => t.stop()); mic = null; };
  if (useMic) {
    // AMS-44の3/4は、マイクを開いた状態で鳴ることを実機で確認している
    try {
      if (ipad) navigator.audioSession.type = 'play-and-record';
      if (!mic?.active) mic = await ask();
      // iPad本体のマイクが選ばれていたら、つないだ機器の方に替える
      if (!USB.test(mic.getAudioTracks()[0].label)) {
        const usb = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === 'audioinput' && USB.test(d.label));
        if (usb) { stopMic(); mic = await ask({ deviceId: { exact: usb.deviceId } }); }
      }
    } catch { if (ipad) navigator.audioSession.type = 'playback'; note = ipad ? 'マイクが許可されていないので、録音できません。Bから鳴らないかもしれません。' : ''; }
  } else if (ipad) { stopMic(); navigator.audioSession.type = 'ambient'; } // マイクを開くとApple Musicが止まる。ambientなら重ねられる
  await Promise.race([resumed, new Promise(r => setTimeout(r, 2000))]);
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 2000))]);
  if (ctx.state !== 'running') { ctx.close(); throw new Error('音声を開始できませんでした。もう一度押してください。'); }

  const channels = Math.min(8, Math.max(2, ctx.destination.maxChannelCount));
  if (channels > 2) Object.assign(ctx.destination, { channelCount: channels, channelCountMode: 'explicit', channelInterpretation: 'discrete' });
  const [bytes] = await Promise.all([fetch('engine.wasm').then(r => r.arrayBuffer()), ctx.audioWorklet.addModule('worklet.js')]);
  if (!WebAssembly.Module.exports(await WebAssembly.compile(bytes)).some(e => e.name === `layout_${LAYOUT}`)) { ctx.close(); throw new Error('更新の途中です。ページを開き直してください。'); }
  const node = new AudioWorkletNode(ctx, 'mydaw', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [channels],
    channelCountMode: 'max', channelInterpretation: 'discrete', processorOptions: { bytes, channels }
  });
  node.connect(ctx.destination);
  if (mic?.active) ctx.createMediaStreamSource(mic).connect(node);
  let recorded = null;
  let last = null, calls = 0, loaded = [], dead = '', lock = null;
  node.onprocessorerror = () => dead = '音声の処理が止まりました';
  node.port.onmessage = ({ data }) => {
    if (data === 'loaded') { loaded.shift()?.(); return; }
    if (data === 'recorded') { recorded?.(); return; }
    if (data.input) { self.onInput?.(data.input, data.ch); return; }
    calls++;
    // 画面が読むまでの間のピークを残す
    if (last) for (let i = 2; i < data.length; i++) data[i] = Math.max(data[i], last[i]);
    last = data;
  };
  const send = (...m) => { node.port.postMessage(m); return Promise.resolve(); };
  const wake = () => navigator.wakeLock?.request('screen').then(l => { lock?.release(); lock = l; }, () => {});
  const self = {
    // ブラウザは入力側の遅れを教えないので、出力側の分だけ直す
    latency: Math.round(((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * ctx.sampleRate), micName: mic?.getAudioTracks()[0].label ?? '',
    get hasInput() { return !!mic?.active; },
    name: channels >= 4 ? 'AMS-44' : 'ステレオ出力', rate: ctx.sampleRate, channels, note,
    set: p => send('set', p),
    song(which, pcm, start = 0) {
      const done = new Promise(r => loaded.push(r));
      send('song_begin', which, pcm.length);
      for (let i = 0; i < pcm.length; i += CHUNK) { const c = pcm.slice(i, i + CHUNK); node.port.postMessage(['song_chunk', c], [c.buffer]); }
      send('song_end', which, start);
      return done;
    },
    play() { wake(); return send('play'); },
    record() { wake(); return send('record'); },
    recordEnd: () => Promise.race([new Promise(r => { recorded = r; send('record_end'); }), new Promise(r => setTimeout(r, 1500))]),
    stop() { lock?.release(); lock = null; return send('stop'); },
    seek: pos => send('seek', pos),
    tone: (mask, hz) => send('tone', mask, hz),
    move: (which, start) => send('move_clip', which, start),
    async status() {
      if (!dead && ctx.state !== 'running') dead = '音声が止まりました';
      if (!dead && Math.min(8, Math.max(2, ctx.destination.maxChannelCount)) !== channels) dead = '出力先が変わりました';
      if (dead) return { dead };
      const data = last; last = null;
      return { data, calls };
    },
    close: () => ctx.close()
  };
  return self;
}

export const open = opts => native ? openNative(opts) : openWeb(opts);

/** Windowsアプリ用: 新しい版があれば番号を返す。installで入れ替えて開き直す */
export const updateCheck = () => native ? invoke('update_check') : Promise.resolve(null);
export const updateInstall = () => invoke('update_install');
/** Windowsアプリ用: 保存する場所と名前を選んでもらう。やめたらnull */
export const pickSave = (name, dir) => invoke('pick_save', { name, dir: dir || null });
/** Windowsアプリ用: 選んだ場所にWAVを書く */
export async function saveFile(path, blob) {
  await invoke('save_begin', { path });
  try { for (let i = 0; i < blob.size; i += 1 << 20) await invoke('save_chunk', new Uint8Array(await blob.slice(i, i + (1 << 20)).arrayBuffer())); }
  finally { await invoke('save_end'); }
  return path;
}

/* ---------- 動画 ---------- */
/** フォルダの中の動画。[フォルダ, 一覧] */
export const videoList = dir => invoke('videos', { dir: dir || null });
export const pickFolder = dir => invoke('pick_folder', { dir: dir || null });
export const videoFile = (path, size) => ({ size, read: (from, to) => invoke('video_read', { path, from, to }) });
export const reveal = path => invoke('reveal', { path });
export const phoneStart = token => invoke('phone_start', { token });
export const phonePoll = view => invoke('phone_poll', { view });
export const phoneStop = () => native ? invoke('phone_stop') : Promise.resolve();
/** 動画ファイルを1つ作る。fill(out)が中身を書く。vがあれば、その動画のコピーから始める。
   work=見本用の置き場所に作る、old=前に作ったものを置き換える、reuse=oldが同じ動画から作ったもの（大きなコピーを省ける） */
export async function makeMovie(v, stem, fill, { patches = [], work = false, old = null, reuse = false } = {}) {
  if (!native) {
    const parts = [], src = v?.blob; let at = 0; const fixes = [];
    if (src) { for (const [o, b] of patches.slice().sort((a, b) => a[0] - b[0])) { parts.push(src.slice(at, o), b); at = o + b.length; } parts.push(src.slice(at)); }
    await fill({ write: async b => { parts.push(b); }, patch: async (o, b) => { fixes.push([o, b]); } });
    let blob = new Blob(parts, { type: 'video/mp4' }); for (const [o, b] of fixes) blob = new Blob([blob.slice(0, o), b, blob.slice(o + b.length)], { type: 'video/mp4' });
    return { blob, name: stem + '_完成.mp4', url: URL.createObjectURL(blob) };
  }
  if (v?.blob) throw new Error('この動画は「フォルダを選ぶ」から開いてください。');
  const [part, dst] = await invoke('movie_begin', { src: v?.path ?? null, stem, patches: patches.map(([o, b]) => [o, [...b]]), work, replace: old?.path ?? null, reuse }); let ok = false, wait = [], held = 0;
  const flush = async () => { if (!held) return; const b = new Uint8Array(await new Blob(wait).arrayBuffer()); wait = []; held = 0; for (let i = 0; i < b.length; i += 1 << 22) await invoke('save_chunk', b.slice(i, i + (1 << 22))); };
  try { await fill({ write: async b => { wait.push(b); held += b.length; if (held > 1 << 22) await flush(); }, patch: async (o, b) => { await flush(); await invoke('save_patch', { at: o, bytes: [...b] }); } }); await flush(); ok = true; }
  finally { await invoke('movie_end', { part, dst, ok }); }
  return { path: dst, name: dst.replace(/^.*[\\/]/, ''), url: `${window.__TAURI__.core.convertFileSrc(dst)}?${Date.now()}` };
}
/** 見本を消す */
export const dropWork = () => native ? invoke('movie_clean') : Promise.resolve();
