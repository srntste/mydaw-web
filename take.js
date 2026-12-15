// 録音したドラムの保存と書き出し。24bitのWAVとして扱い、曲やクリックは入らない。
import * as store from './store.js';

export function wavHeader(channels, rate, bytes) {
  const d = new DataView(new ArrayBuffer(44)), s = (o, t) => [...t].forEach((c, i) => d.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); d.setUint32(4, 36 + bytes, true); s(8, 'WAVEfmt '); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, channels, true);
  d.setUint32(24, rate, true); d.setUint32(28, rate * channels * 3, true); d.setUint16(32, channels * 3, true); d.setUint16(34, 24, true); s(36, 'data'); d.setUint32(40, bytes, true);
  return d.buffer;
}
const read = (b, i) => ((b[i] | b[i + 1] << 8 | b[i + 2] << 16) << 8 >> 8) / 8388608;
function put(b, i, v) { const n = Math.round(Math.max(-1, Math.min(1, v)) * 8388607); b[i] = n; b[i + 1] = n >> 8; b[i + 2] = n >> 16; }

/** 録音中のデータを受け取り、5秒ごとに端末へ保存する。途中で落ちてもそこまでは残る。 */
export class Recorder {
  constructor(info) { this.take = { ...info, ch: 0, frames: 0, peak: [] }; this.buf = []; this.held = 0; this.parts = 0; this.saving = Promise.resolve(); this.peaks = []; this.n = 0; this.lo = 32767; this.hi = -32768; this.error = null; }
  push(data, ch) {
    const t = this.take, frames = data.length / ch, b = new Uint8Array(data.length * 3);
    if (!t.ch) { t.ch = ch; t.peak = Array(ch).fill(0); }
    for (let f = 0, i = 0; f < frames; f++) {
      let sum = 0;
      for (let c = 0; c < ch; c++, i++) { const v = data[i], a = Math.abs(v); if (a > t.peak[c]) t.peak[c] = a; put(b, i * 3, v); sum += v; }
      const m = Math.max(-1, Math.min(1, sum)) * 32767; if (m < this.lo) this.lo = m; if (m > this.hi) this.hi = m;
      if (++this.n % 256 === 0) { this.peaks.push(this.lo, this.hi); this.lo = 32767; this.hi = -32768; }
    }
    this.buf.push(b); this.held += frames;
    if (this.held >= t.rate * 5) this.flush();
  }
  flush() {
    if (!this.held) return;
    const all = new Uint8Array(this.held * this.take.ch * 3); let o = 0;
    for (const b of this.buf) { all.set(b, o); o += b.length; }
    this.take.frames += this.held; this.buf = []; this.held = 0;
    const n = this.parts++, copy = { ...this.take, peak: [...this.take.peak] };
    this.saving = this.saving.then(() => store.addPart(copy, n, all.buffer)).catch(e => { this.error ??= e; });
  }
  async end() { this.flush(); await this.saving; return this.take; }
}

// 4入力のときは 1・2=中央、3=左、4=右（キック、スネア、オーバーヘッドL/R）
const PAN = [[1, 1], [1, 1], [1, 0], [0, 1]];

/** 1本にまとめたWAV。2入力はそのままL/R、片方が無音ならモノラルにする。 */
export async function mixWav(t) {
  const parts = await store.parts(t.id), live = t.peak.filter(p => p > 0).length;
  if (t.ch === 1 || (t.ch === 2 && live !== 1)) return wav(t.ch, t.rate, parts);
  if (t.ch === 2) return channelWav(t, t.peak[0] > 0 ? 0 : 1, parts);
  const each = f => parts.forEach((p, n) => { const b = new Uint8Array(p); for (let i = 0, k = 0; i < b.length; i += t.ch * 3, k++) { let l = 0, r = 0; for (let c = 0; c < t.ch; c++) { const v = read(b, i + c * 3); l += v * PAN[c][0]; r += v * PAN[c][1]; } f(l, r, n, k); } });
  let max = 1; each((l, r) => { max = Math.max(max, Math.abs(l), Math.abs(r)); });
  const out = parts.map(p => new Uint8Array(p.byteLength / t.ch * 2));
  each((l, r, n, k) => { put(out[n], k * 6, l / max); put(out[n], k * 6 + 3, r / max); });
  return wav(2, t.rate, out);
}
export async function channelWav(t, c, parts) {
  parts ??= await store.parts(t.id);
  return wav(1, t.rate, parts.map(p => { const b = new Uint8Array(p), o = new Uint8Array(b.length / t.ch); for (let i = c * 3, k = 0; i < b.length; i += t.ch * 3, k += 3) { o[k] = b[i]; o[k + 1] = b[i + 1]; o[k + 2] = b[i + 2]; } return o; }));
}
const wav = (ch, rate, parts) => new Blob([wavHeader(ch, rate, parts.reduce((n, p) => n + p.byteLength, 0)), ...parts], { type: 'audio/wav' });
