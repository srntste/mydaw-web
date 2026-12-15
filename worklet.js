// 音声スレッド。計算はすべて engine.wasm が行う。
registerProcessor('mydaw', class extends AudioWorkletProcessor {
  constructor({ processorOptions: o }) {
    super();
    this.x = new WebAssembly.Instance(new WebAssembly.Module(o.bytes), {}).exports;
    this.x.init(sampleRate, o.channels);
    this.n = 0;
    this.port.onmessage = ({ data: [cmd, a, b] }) => {
      const x = this.x, mem = () => x.memory.buffer;
      if (cmd === 'set') { new Float64Array(mem(), x.params_ptr(), a.length).set(a); x.set(a.length); }
      else if (cmd === 'song_chunk') { new Int16Array(mem(), x.chunk_ptr(), a.length).set(a); x.song_chunk(a.length); }
      else x[cmd](a, b);
      if (cmd === 'song_end') this.port.postMessage('loaded');
    };
  }
  process(_, [out]) {
    const x = this.x, frames = out[0].length;
    x.process(frames);
    for (let c = 0; c < out.length; c++) out[c].set(new Float32Array(x.memory.buffer, x.out_ptr(c), frames));
    if (++this.n % 12 === 0) { const p = x.status(); this.port.postMessage(new Float64Array(x.memory.buffer, p, 13).slice()); }
    return true;
  }
});
