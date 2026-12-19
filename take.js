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

/** 録音の中で、ドラム（またはミュージック）が入っている入力の番号 */
export const chans = (t, part = 'drum') => t.loop ? (part === 'drum' ? [2, 3] : [0, 1]) : part === 'drum' ? Array.from({ length: t.ch }, (_, i) => i) : [];
export const loudest = (t, part) => Math.max(0, ...chans(t, part).map(c => t.peak[c]));
/** 実際にマイクが挿してある入力。何も挿していない入力も完全な無音にはならないので、一番大きい入力より40dB以上小さければ使っていないとみなす */
export function used(t, part = 'drum') {
  const list = chans(t, part), max = loudest(t, part);
  if (part !== 'drum' || !max) return list;
  return list.filter(c => t.peak[c] > max / 100);
}

/** 録音中のデータを受け取り、5秒ごとに端末へ保存する。途中で落ちてもそこまでは残る。 */
export class Recorder {
  constructor(info) { this.take = { ...info, ch: 0, frames: 0, peak: [] }; this.buf = []; this.held = 0; this.parts = 0; this.saving = Promise.resolve(); this.n = 0; this.error = null; this.views = ['drum', 'loop'].map(part => ({ part, peaks: [], lo: 32767, hi: -32768 })); }
  push(data, ch) {
    const t = this.take, frames = data.length / ch, b = new Uint8Array(data.length * 3);
    if (!t.ch) { t.ch = ch; t.peak = Array(ch).fill(0); t.loop &&= ch >= 4; for (const v of this.views) { v.in = Array(ch).fill(false); for (const c of chans(t, v.part)) v.in[c] = true; } }
    const [A, B] = this.views;
    for (let f = 0, i = 0; f < frames; f++) {
      let sa = 0, sb = 0;
      for (let c = 0; c < ch; c++, i++) { const v = data[i], a = Math.abs(v); if (a > t.peak[c]) t.peak[c] = a; put(b, i * 3, v); if (A.in[c]) sa += v; if (B.in[c]) sb += v; }
      const end = ++this.n % 256 === 0;
      for (const [v, sum] of [[A, sa], [B, sb]]) { const m = Math.max(-1, Math.min(1, sum)) * 32767; if (m < v.lo) v.lo = m; if (m > v.hi) v.hi = m; if (end) { v.peaks.push(v.lo, v.hi); v.lo = 32767; v.hi = -32768; } }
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

/** 1本にまとめたWAV。使っている入力が1本ならモノラル、2本なら pan2 で「真ん中にまとめる(center)」か「左右に分ける(lr)」。 */
export async function mixWav(t, part = 'drum', pan2 = 'center') {
  const parts = await store.parts(t.id), list = used(t, part);
  if (t.ch === 1) return wav(1, t.rate, parts);
  if (list.length === 1) return pick(t, list, parts);
  if (list.length === 2) {
    if (part === 'drum' && pan2 !== 'lr') return center(t, list, parts);
    return t.ch === 2 ? wav(2, t.rate, parts) : pick(t, list, parts);
  }
  const each = f => parts.forEach((p, n) => { const b = new Uint8Array(p); for (let i = 0, k = 0; i < b.length; i += t.ch * 3, k++) { let l = 0, r = 0; for (let c = 0; c < t.ch; c++) { const v = read(b, i + c * 3); l += v * PAN[c][0]; r += v * PAN[c][1]; } f(l, r, n, k); } });
  let max = 1; each((l, r) => { max = Math.max(max, Math.abs(l), Math.abs(r)); });
  const out = parts.map(p => new Uint8Array(p.byteLength / t.ch * 2));
  each((l, r, n, k) => { put(out[n], k * 6, l / max); put(out[n], k * 6 + 3, r / max); });
  return wav(2, t.rate, out);
}
/** 2本のマイクを足して1本に。割れるときだけ全体を下げる */
function center(t, list, parts) {
  const each = f => parts.forEach((p, n) => { const b = new Uint8Array(p); for (let i = 0, k = 0; i < b.length; i += t.ch * 3, k++) { let v = 0; for (const c of list) v += read(b, i + c * 3); f(v, n, k); } });
  let max = 1; each(v => { max = Math.max(max, Math.abs(v)); });
  const out = parts.map(p => new Uint8Array(p.byteLength / t.ch));
  each((v, n, k) => put(out[n], k * 3, v / max));
  return wav(1, t.rate, out);
}
export const channelWav = async (t, c, parts) => pick(t, [c], parts ?? await store.parts(t.id));
/** 指定した入力だけを、録ったままの音で取り出す */
const pick = (t, list, parts) => wav(list.length, t.rate, parts.map(p => {
  const b = new Uint8Array(p), o = new Uint8Array(b.length / t.ch * list.length); let k = 0;
  for (let i = 0; i < b.length; i += t.ch * 3) for (const c of list) { const j = i + c * 3; o[k++] = b[j]; o[k++] = b[j + 1]; o[k++] = b[j + 2]; }
  return o;
}));
const wav = (ch, rate, parts) => new Blob([wavHeader(ch, rate, parts.reduce((n, p) => n + p.byteLength, 0)), ...parts], { type: 'audio/wav' });
