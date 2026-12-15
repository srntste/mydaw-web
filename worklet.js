// 音声スレッド。計算はすべて engine.wasm が行う。
registerProcessor('mydaw', class extends AudioWorkletProcessor {
  constructor({ processorOptions: o }) {
    super();
    this.x = new WebAssembly.Instance(new WebAssembly.Module(o.bytes), {}).exports;
    this.x.init(sampleRate, o.channels);
    this.n = 0;
    this.peak = new Float64Array(8);
    this.rec = null;
    this.port.onmessage = ({ data: [cmd, a, b] }) => {
      const x = this.x, mem = () => x.memory.buffer;
      if (cmd === 'set') { new Float64Array(mem(), x.params_ptr(), a.length).set(a); x.set(a.length); }
      else if (cmd === 'song_chunk') { new Int16Array(mem(), x.chunk_ptr(), a.length).set(a); x.song_chunk(a.length); }
      else if (cmd === 'record') { x.record(); this.rec = { ch: 0, n: 0, buf: null }; }
      else if (cmd === 'record_end') { this.flush(); this.rec = null; this.port.postMessage('recorded'); }
      else x[cmd](a, b);
      if (cmd === 'song_end') this.port.postMessage('loaded');
    };
  }
  flush() {
    const r = this.rec;
    if (r?.n) this.port.postMessage({ input: r.buf.slice(0, r.n), ch: r.ch });
    if (r) r.n = 0;
  }
  // マイクの音は残すだけで、出力には混ぜない
  capture(input, frames) {
    for (let c = 0; c < input.length && c < 8; c++) for (const s of input[c]) { const a = Math.abs(s); if (a > this.peak[c]) this.peak[c] = a; }
    const r = this.rec;
    if (!r) return;
    if (!r.ch) { r.ch = Math.min(4, input.length || 1); r.buf = new Float32Array(2048 * r.ch); }
    for (let i = 0; i < frames; i++) for (let c = 0; c < r.ch; c++) r.buf[r.n++] = input[c] ? input[c][i] : 0;
    if (r.n === r.buf.length) this.flush();
  }
  process([input], [out]) {
    const x = this.x, frames = out[0].length;
    this.capture(input, frames);
    x.process(frames);
    for (let c = 0; c < out.length; c++) out[c].set(new Float32Array(x.memory.buffer, x.out_ptr(c), frames));
    if (++this.n % 12 === 0) {
      const len = x.status_len(), s = new Float64Array(len + 9);
      s.set(new Float64Array(x.memory.buffer, x.status(), len)); s[len] = Math.min(8, input.length); s.set(this.peak, len + 1); this.peak.fill(0);
      this.port.postMessage(s);
    }
    return true;
  }
});
