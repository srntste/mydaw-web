// 音の出口。Windowsアプリ（ASIO）とブラウザ（AudioWorklet）を同じ形で使えるようにする。
export const native = !!window.__TAURI__;
const CHUNK = 1 << 17;
const invoke = (...a) => window.__TAURI__.core.invoke(...a);

export const drivers = () => native ? invoke('drivers') : Promise.resolve([]);

async function openNative({ driver }) {
  const d = await invoke('open', { driver });
  // 命令は送った順に届ける
  let queue = Promise.resolve(), token = 0;
  const send = (cmd, args) => queue = queue.then(() => invoke(cmd, args));
  return {
    name: d.driver.replace(/ ASIO Driver$/, ''), rate: d.sample_rate, channels: d.outputs,
    set: p => send('set', { params: p }),
    async song(pcm) {
      const my = ++token; // 途中で別の曲に変わったら送るのをやめる
      await send('song_begin');
      for (let i = 0; i < pcm.length; i += CHUNK) {
        if (my !== token) return;
        const c = pcm.slice(i, i + CHUNK); await send('song_chunk', new Uint8Array(c.buffer)); }
      if (my === token) await send('song_end');
    },
    play: () => { invoke('awake', { on: true }); return send('play'); },
    stop: () => { invoke('awake', { on: false }); return send('stop'); },
    seek: pos => send('seek', { pos }),
    tone: (mask, hz) => send('tone', { mask, hz }),
    async status() {
      const s = await invoke('status');
      if (!s) return { dead: '音声が止まりました' };
      return s.reset ? { dead: '機器の設定が変わりました' } : { data: s.data, calls: s.callbacks };
    },
    close: () => invoke('close')
  };
}

export const ipad = !native && 'audioSession' in navigator && navigator.maxTouchPoints > 1;
let mic = null;
async function openWeb({ useMic }) {
  // AudioContextはボタンを押した直後に作らないとSafariで鳴らない
  const ctx = new AudioContext({ latencyHint: 'interactive' });
  const resumed = ctx.resume();
  let note = '';
  if (ipad && useMic) {
    // AMS-44の3/4は、マイクを開いた状態で鳴ることを実機で確認している
    try {
      navigator.audioSession.type = 'play-and-record';
      if (!mic?.active) mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch { navigator.audioSession.type = 'playback'; note = 'マイクが許可されていないので、Bから鳴らないかもしれません。'; }
  } else if (ipad) { mic?.getTracks().forEach(t => t.stop()); mic = null; navigator.audioSession.type = 'ambient'; } // マイクを開くとApple Musicが止まる。ambientなら重ねられる
  await Promise.race([resumed, new Promise(r => setTimeout(r, 2000))]);
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 2000))]);
  if (ctx.state !== 'running') { ctx.close(); throw new Error('音声を開始できませんでした。もう一度押してください。'); }

  const channels = Math.min(8, Math.max(2, ctx.destination.maxChannelCount));
  if (channels > 2) Object.assign(ctx.destination, { channelCount: channels, channelCountMode: 'explicit', channelInterpretation: 'discrete' });
  const [bytes] = await Promise.all([fetch('engine.wasm').then(r => r.arrayBuffer()), ctx.audioWorklet.addModule('worklet.js')]);
  const node = new AudioWorkletNode(ctx, 'mydaw', {
    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [channels],
    channelCount: channels, channelCountMode: 'explicit', channelInterpretation: 'discrete', processorOptions: { bytes, channels }
  });
  node.connect(ctx.destination);
  let last = null, calls = 0, loaded = null, dead = '', lock = null;
  node.onprocessorerror = () => dead = '音声の処理が止まりました';
  node.port.onmessage = ({ data }) => {
    if (data === 'loaded') { loaded?.(); return; }
    calls++;
    // 画面が読むまでの間のピークを残す
    if (last) for (let i = 2; i < data.length; i++) data[i] = Math.max(data[i], last[i]);
    last = data;
  };
  const send = (...m) => { node.port.postMessage(m); return Promise.resolve(); };
  return {
    name: channels >= 4 ? 'AMS-44' : 'ステレオ出力', rate: ctx.sampleRate, channels, note,
    set: p => send('set', p),
    song(pcm) {
      const done = new Promise(r => loaded = r);
      send('song_begin', pcm.length);
      for (let i = 0; i < pcm.length; i += CHUNK) { const c = pcm.slice(i, i + CHUNK); node.port.postMessage(['song_chunk', c], [c.buffer]); }
      send('song_end');
      return done;
    },
    play() { navigator.wakeLock?.request('screen').then(l => { lock?.release(); lock = l; }, () => {}); return send('play'); },
    stop() { lock?.release(); lock = null; return send('stop'); },
    seek: pos => send('seek', pos),
    tone: (mask, hz) => send('tone', mask, hz),
    async status() {
      if (!dead && ctx.state !== 'running') dead = '音声が止まりました';
      if (!dead && Math.min(8, Math.max(2, ctx.destination.maxChannelCount)) !== channels) dead = '出力先が変わりました';
      if (dead) return { dead };
      const data = last; last = null;
      return { data, calls };
    },
    close: () => ctx.close()
  };
}

export const open = opts => native ? openNative(opts) : openWeb(opts);
