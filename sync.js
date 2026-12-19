// 2つの録音が同じ演奏かを、音の立ち上がりの並びで調べる。マイクや音質が違っていてもよい。
const HZ = 1000; // 1ミリ秒ごとに見る

/** 音を受け取り、1ミリ秒ごとの強さをためる */
export class Loudness {
  constructor() { this.sum = new Float64Array(60 * HZ); this.n = new Float64Array(60 * HZ); this.len = 0; this.last = 0; }
  push(x, rate, time) {
    const end = Math.ceil((time + x.length / rate) * HZ) + 1;
    if (end > this.sum.length) for (const k of ['sum', 'n']) { const b = new Float64Array(end * 2); b.set(this[k]); this[k] = b; }
    // 隣との差を取って低い音を弱める（部屋の響きや空調の音に引っ張られないように）
    for (let i = 0, l = this.last; i < x.length; i++) { const v = x[i] - l, b = Math.floor((time + i / rate) * HZ); l = x[i]; if (b >= 0) { this.sum[b] += v * v; this.n[b]++; } }
    this.last = x[x.length - 1] ?? 0; this.len = Math.max(this.len, end - 1);
  }
  /** 立ち上がりの強さの並び */
  onsets() {
    const n = this.len, e = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) e[i + 1] = e[i] + (this.n[i] ? this.sum[i] / this.n[i] : 0);
    const mean = (a, b) => { a = Math.max(0, a); b = Math.min(n, b); return b > a ? (e[b] - e[a]) / (b - a) : 0; };
    const near = Float64Array.from({ length: n }, (_, i) => mean(i, i + 4)), loud = near.slice().sort()[Math.floor(n * .98)] || 0, floor = loud * 1e-3 + 1e-12;
    const raw = new Float32Array(n); for (let i = 30; i < n; i++) raw[i] = Math.min(4, Math.max(0, Math.log((near[i] + floor) / (mean(i - 30, i) + floor)) - .5));
    // 数ミリ秒の違いを許す
    const out = new Float32Array(n), W = [1, 2, 3, 4, 3, 2, 1]; let avg = 0;
    for (let i = 0; i < n; i++) { let v = 0; for (let k = 0; k < 7; k++) v += (raw[i + k - 3] || 0) * W[k]; out[i] = v / 16; avg += out[i]; }
    avg /= n || 1; for (let i = 0; i < n; i++) out[i] -= avg;
    return out;
  }
}

function fft(re, im, back) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = (back ? 2 : -2) * Math.PI / len, c = new Float64Array(half), s = new Float64Array(half);
    for (let k = 0; k < half; k++) { c[k] = Math.cos(step * k); s[k] = Math.sin(step * k); }
    for (let i = 0; i < n; i += len) for (let k = 0; k < half; k++) {
      const a = i + k, b = a + half, x = re[b] * c[k] - im[b] * s[k], y = re[b] * s[k] + im[b] * c[k];
      re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
    }
  }
}
const D = 4; // 最初は4ミリ秒刻みで全体を探す
const thin = x => Float64Array.from({ length: Math.ceil(x.length / D) }, (_, i) => { let v = 0; for (let k = 0; k < D; k++) v += x[i * D + k] || 0; return v / D; });
const power = x => { const p = new Float64Array(x.length + 1); for (let i = 0; i < x.length; i++) p[i + 1] = p[i] + x[i] * x[i]; return p; };

/** 動画vの音が録音aのどこに当たるか。at: 動画の0秒が録音の何秒か、score: 似ている度合い、next: 2番目に似ている位置の度合い */
export function match(a, v) {
  const x = thin(a), y = thin(v), none = { at: 0, score: 0, next: 0 }; if (x.length < 250 || y.length < 250) return none;
  let n = 1; while (n < x.length + y.length) n <<= 1;
  const ar = new Float64Array(n), ai = new Float64Array(n), br = new Float64Array(n), bi = new Float64Array(n); ar.set(x); br.set(y);
  fft(ar, ai); fft(br, bi);
  for (let i = 0; i < n; i++) { const r = ar[i] * br[i] + ai[i] * bi[i], m = ai[i] * br[i] - ar[i] * bi[i]; ar[i] = r; ai[i] = m; }
  fft(ar, ai, true);
  const px = power(x), py = power(y), short = Math.min(x.length, y.length), least = Math.min(short * .9, Math.max(500, short * .15));
  const score = lag => {
    const from = Math.max(0, -lag), to = Math.min(y.length, x.length - lag), over = to - from; if (over < least) return -1;
    const e = (px[to + lag] - px[from + lag]) * (py[to] - py[from]); return e > 0 ? ar[lag < 0 ? lag + n : lag] / n / Math.sqrt(e) * Math.sqrt(Math.min(1, over / short)) : -1;
  };
  let best = none, top = -1, lag0 = 0;
  for (let lag = -y.length; lag < x.length; lag++) { const s = score(lag); if (s > top) { top = s; lag0 = lag; } }
  if (top <= 0) return none;
  let next = 0; for (let lag = -y.length; lag < x.length; lag++) if (Math.abs(lag - lag0) > 20) next = Math.max(next, score(lag));
  // 見つけた位置のまわりを1ミリ秒刻みで詰める
  const R = 12, fine = Array.from({ length: R * 2 + 1 }, (_, i) => { const L = lag0 * D + i - R; let s = 0; for (let t = Math.max(0, -L), e = Math.min(v.length, a.length - L); t < e; t++) s += v[t] * a[t + L]; return s; });
  let k = fine.indexOf(Math.max(...fine)), bend = 0;
  if (k > 0 && k < R * 2) { const q = fine[k - 1] - 2 * fine[k] + fine[k + 1]; if (q < 0) bend = (fine[k - 1] - fine[k + 1]) / q / 2; }
  best = { at: (lag0 * D + k - R + bend) / HZ, score: top, next };
  return best;
}

/** 演奏前のスティックの合図（同じ短い音が、ほぼ等間隔で3〜8回）を探す。countは回数、startは合図の次の拍の少し前（秒）。なければnull */
export function findSticks(x, rate) {
  const n = Math.min(x.length, rate * 90), ms = Math.floor(n / rate * 1000) - 100, e = new Float64Array(ms + 101), N = 2048; if (ms < 1000) return null;
  for (let i = 1; i < n; i++) { const b = Math.floor(i / rate * 1000); if (b < e.length) { const v = x[i] - x[i - 1]; e[b + 1] += v * v; } }
  for (let i = 1; i < e.length; i++) e[i] += e[i - 1];
  const sum = (a, b) => e[Math.min(e.length - 1, Math.max(0, b))] - e[Math.min(e.length - 1, Math.max(0, a))];
  let loud = 0; for (let i = 0; i < ms; i++) loud = Math.max(loud, sum(i, i + 4));
  const hits = [];
  for (let i = 30; i < ms; i++) {
    const now = sum(i, i + 4); if (now < loud * 1e-4 || now / 4 < sum(i - 25, i - 1) / 24 * 12) continue;
    let p = i; for (let k = i; k < i + 8; k++) if (sum(k, k + 4) > sum(p, p + 4)) p = k;
    const at = Math.floor(i / 1000 * rate), re = new Float64Array(N), im = new Float64Array(N); for (let k = 0; k < N; k++) re[k] = (x[at + k] || 0) * Math.cos(k / N * Math.PI / 2);
    fft(re, im); const band = [0, 0, 0, 0], top = [300, 1500, 6000, rate]; for (let k = 1; k < N / 2; k++) band[top.findIndex(t => k * rate / N < t)] += re[k] * re[k] + im[k] * im[k];
    const all = band.reduce((a, b) => a + b) || 1, tone = band.map(v => v / all), still = sum(i - 25, i - 1) / 24, tail = (sum(p + 45, p + 85) - still * 40) / (sum(p, p + 15) - still * 15 || 1);
    hits.push({ t: i / 1000, power: sum(p, p + 15), tone, stick: tone[0] < .3 && tone[3] < .85 && tail < .12 }); i = p + 60;
  }
  const like = (a, b) => { let s = 0, p = 0, q = 0; for (let i = 0; i < 4; i++) { s += a.tone[i] * b.tone[i]; p += a.tone[i] ** 2; q += b.tone[i] ** 2; } return s / Math.sqrt(p * q) > .85 && Math.abs(Math.log10(a.power / b.power)) < 1.2; };
  let found = null;
  for (let i = 0; i < hits.length; i++) {
    if (!hits[i].stick) { if (found) break; continue; }
    const run = [hits[i]]; let gap = 0, j = i + 1;
    for (; j < hits.length; j++) {
      const h = hits[j]; if (h.power < run[0].power * .03) continue; // 小さな物音や響きは数えない
      const g = h.t - run.at(-1).t, r = gap ? g / gap : 1; if (!h.stick || !like(run[0], h) || g < .15 || g > 1.6 || !(r > .78 && r < 1.28 || r > .4 && r < .62)) break;
      run.push(h); gap = g;
    }
    // 合図の直前には何も鳴っていない。鳴っていれば、演奏の途中のハイハットなど
    const before = hits.slice(0, i).findLast(h => h.power > run[0].power * .03), first = run[1]?.t - run[0].t;
    if (run.length >= 3 && run.length <= 8 && !(before && run[0].t - before.t < first * 1.3)) {
      const last = run.at(-1), next = hits[j] && hits[j].t > last.t + .1 ? hits[j].t : Infinity;
      found = { count: run.length, start: Math.max(0, Math.min(last.t + gap, next) - .06) };
    }
    if (run.length >= 3) i = j - 1;
  }
  return found;
}
