// 曲を解析してBPMと1小節目の頭を推定する。テンポが一定の曲が前提。画面を止めないようWorkerで動かす。

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const h = len >> 1, a = -2 * Math.PI / len;
    for (let k = 0; k < h; k++) { const c = Math.cos(a * k), s = Math.sin(a * k); for (let i = k; i < n; i += len) { const j = i + h, x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c; re[j] = re[i] - x; im[j] = im[i] - y; re[i] += x; im[i] += y; } }
  }
}

/** 音の立ち上がりの強さ。allは全体、lowは低音（キック）、midは中音（スネア）。specは音の高さごとの強さ（コードの変わり目用）。 */
function onsets(x, rate) {
  const N = 512, hop = 64, n = Math.max(0, Math.floor((x.length - N) / hop)), all = new Float32Array(n), low = new Float32Array(n), mid = new Float32Array(n), SP = 48, spec = new Float32Array(n * SP);
  const win = Float32Array.from({ length: N }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / N)), re = new Float32Array(N), im = new Float32Array(N);
  let prev = new Float32Array(N / 2), cur = new Float32Array(N / 2), prev2 = new Float32Array(N / 2);
  let m0 = new Float32Array(N / 2), m1 = new Float32Array(N / 2), m2 = new Float32Array(N / 2);
  const lowTop = Math.max(2, Math.round(130 / (rate / N))), midFrom = Math.round(400 / (rate / N));
  for (let f = 0; f < n; f++) {
    for (let i = 0; i < N; i++) { re[i] = x[f * hop + i] * win[i]; im[i] = 0; }
    fft(re, im);
    let a = 0, l = 0, m = 0;
    for (let k = 1; k < N / 2; k++) { const v = Math.hypot(re[k], im[k]), e = v - m2[k]; m0[k] = v; cur[k] = Math.log1p(v * 20); const d = cur[k] - prev2[k]; if (d > 0) a += d; if (e > 0) { if (k <= lowTop) l += e; else if (k >= midFrom) m += e; } if (k <= SP) spec[f * SP + k - 1] = cur[k]; }
    if (f > 1) { all[f] = a; low[f] = l; mid[f] = m; }
    [prev2, prev, cur] = [prev, cur, prev2]; [m2, m1, m0] = [m1, m0, m2];
  }
  const fps = rate / hop;
  // まわり1秒の平均を引いて、立ち上がりだけを残す
  for (const e of [all, low, mid]) {
    const w = Math.round(fps / 2), s = new Float64Array(n + 1); for (let i = 0; i < n; i++) s[i + 1] = s[i] + e[i];
    const mean = Float32Array.from(e, (_, i) => { const a = Math.max(0, i - w), b = Math.min(n, i + w); return (s[b] - s[a]) / (b - a); });
    for (let i = 0; i < n; i++) e[i] = Math.max(0, e[i] - mean[i]);
  }
  return { all, low, mid, spec, SP, fps, lag: N / 2 / rate };
}

const energyAt = (e, fps, hz, from = 0, to = e.length) => {
  let c = 0, s = 0; const w = 2 * Math.PI * hz / fps, cw = Math.cos(w), sw = Math.sin(w); let x = Math.cos(w * from), y = Math.sin(w * from);
  for (let i = from; i < to; i++) { c += e[i] * x; s += e[i] * y; const t = x * cw - y * sw; y = x * sw + y * cw; x = t; }
  return [Math.hypot(c, s), Math.atan2(s, c)];
};

export function analyze(x, rate, perBar = 4) {
  const { all, low, mid, spec, SP, fps, lag } = onsets(x, rate), n = all.length;
  if (n < fps * 8) return null;
  let sum = 0; for (const v of all) sum += v;
  if (sum < 1) return null;

  // 1) 自己相関でだいたいの速さ。120前後を少し優先する
  const ac = []; const maxLag = Math.ceil(fps * 60 / 50 * 4);
  for (let l = 0; l <= maxLag; l++) { let s = 0; for (let i = l; i < n; i += 1) s += all[i] * all[i - l]; ac.push(s / (n - l)); }
  const at = l => { const i = Math.floor(l), f = l - i; return i + 1 < ac.length ? ac[i] * (1 - f) + ac[i + 1] * f : 0; };
  const near = l => { let m = 0; for (let d = -2; d <= 2; d++) m = Math.max(m, at(l + d)); return m; };
  let best = 0, rough = 120;
  for (let b = 55; b <= 215; b += .25) {
    const l = fps * 60 / b, prior = Math.exp(-.5 * (Math.log2(b / 120) / .7) ** 2), v = (near(l) + near(l * 2) * .5 + near(l * 4) * .5) * prior;
    if (v > best) { best = v; rough = b; }
  }

  // 2) 曲全体で位相がそろう速さを細かく探す。0.01BPMまで
  const score = b => energyAt(all, fps, b / 60)[0] + energyAt(all, fps, b / 30)[0] + energyAt(all, fps, b / 15)[0] * .5;
  let bpm = rough;
  for (const [range, step] of [[rough * .025, Math.max(.02, 8 / (n / fps))], [0, 0], [0, 0]]) {
    const r = range || bpm * 1e-9 + last(), st = step || r / 8; let top = -1, b0 = bpm;
    for (let b = b0 - r; b <= b0 + r; b += st) { const v = score(b); if (v > top) { top = v; bpm = b; } }
    last.v = st;
  }
  function last() { return last.v; }
  // ほとんどの曲は整数か0.5刻み。誤差の範囲ならそろえる
  const snap = Math.round(bpm * 2) / 2, slip = Math.abs(60 / bpm - 60 / snap) * (n / fps) / (60 / bpm);
  if (slip < .025 * bpm / 60) bpm = snap;
  bpm = Math.round(bpm * 100) / 100;

  // 倍・半分の取り違えを直す。正しい速さなら、スネアは1拍おきに来て、拍ごとの強さはだいたいそろう
  const peakAt = (e, t) => { const c = Math.round((t - lag) * fps); let m = 0; for (let d = -4; d <= 4; d++) m = Math.max(m, e[c + d] || 0); return m; };
  const beatPhase = b => { const beat = 60 / b, bins = 96, h = new Float64Array(bins), g = new Float64Array(bins); for (let i = 0; i < n; i++) { const q = Math.floor(((i / fps / beat) % 1) * bins); h[q] += all[i]; g[q] += low[i]; } const mh = Math.max(...h) || 1, mg = Math.max(...g) || 1; let top = -1, at = 0; for (let i = 0; i < bins; i++) { let v = 0; for (let d = -2; d <= 2; d++) v += (h[(i + d + bins) % bins] / mh + g[(i + d + bins) % bins] / mg * .6) * (3 - Math.abs(d)); if (v > top) { top = v; at = (i + .5) / bins * beat; } } return at + lag; };
  let pick = -9, chosen = bpm;
  for (const b of [bpm / 2, bpm, bpm * 2]) {
    if (b < 58 || b > 210) continue;
    const p = beatPhase(b), L = [0, 0], M = [0, 0]; for (let k = 0, t = p; t < n / fps; k++, t = p + k * 60 / b) { L[k % 2] += peakAt(low, t); M[k % 2] += peakAt(mid, t); }
    const diff = (a, c) => a + c ? Math.abs(a - c) / (a + c) : 0, sl = L[0] + L[1] || 1, sm = M[0] + M[1] || 1;
    const v = diff(...M) - 1.2 * diff(L[0] / sl + M[0] / sm, L[1] / sl + M[1] / sm) - .25 * Math.log2(b / 120) ** 2 + (b === bpm ? .05 : 0);
    if (v > pick) { pick = v; chosen = b; }
  }
  bpm = Math.round(chosen * 100) / 100;

  // 3) 拍の位置。1拍の長さで折りたたんで一番強いところを、細かい波形で詰める
  const beat = 60 / bpm;
  const phase = refine(x, rate, beat, beatPhase(bpm));

  // 4) 小節の頭。キックが強く、スネアが弱く、コードが変わりやすい拍を1拍目とみなす
  const count = Math.floor((n / fps + lag - phase) / beat), strength = (e, k) => peakAt(e, phase + k * beat);
  const tone = k => { const a = Math.max(0, Math.round((phase + (k + .2) * beat - lag) * fps)), b = Math.min(n, Math.round((phase + (k + .9) * beat - lag) * fps)), v = new Float32Array(SP); for (let i = a; i < b; i++) for (let j = 0; j < SP; j++) v[j] += spec[i * SP + j] / (b - a); return v; };
  const sums = { low: new Float64Array(perBar), mid: new Float64Array(perBar), tone: new Float64Array(perBar) }, alls = []; let before = null;
  for (let k = 0; k < count; k++) {
    alls.push(strength(all, k)); sums.low[k % perBar] += strength(low, k); sums.mid[k % perBar] += strength(mid, k);
    const t = tone(k); if (before) sums.tone[k % perBar] += t.reduce((s, v, j) => s + Math.abs(v - before[j]), 0); before = t;
  }
  const rel = a => { const m = a.reduce((s, v) => s + v, 0) / perBar || 1; return a.map(v => v / m - 1); }, rl = rel(sums.low), rm = rel(sums.mid), rt = rel(sums.tone);
  const bar = [...rl].map((v, i) => v + 2 * rt[i] - .6 * rm[i] + (perBar === 4 ? .3 * rl[(i + 2) % 4] - .3 * rm[(i + 2) % 4] : 0)), down = bar.indexOf(Math.max(...bar));

  // 5) 音が始まったあとの、最初の1拍目
  const strong = [...alls].sort((a, b) => b - a)[Math.floor(alls.length * .3)] || 0;
  let first = alls.findIndex(a => a > strong * .35); if (first < 0) first = 0;
  let k = down; while (k < first) k += perBar;
  if (k - first >= perBar - 1 && k >= perBar && phase + (k - perBar) * beat >= -.02) k -= perBar;

  // 6) 曲の各部分で拍の位置がずれていないか（生演奏などテンポが揺れる曲の見分け）
  const parts = 8, len = Math.floor(n / parts); let cx = 0, cy = 0, cw = 0;
  for (let p = 0; p < parts; p++) { const [m, a] = energyAt(all, fps, 1 / beat, p * len, (p + 1) * len); cx += m * Math.cos(a); cy += m * Math.sin(a); cw += m; }
  return { bpm, offset: Math.max(0, phase + k * beat), steady: cw ? Math.hypot(cx, cy) / cw : 0 };
}

/** 1msごとの音量の増え方を全部の拍で重ね、立ち上がりの時刻を求める */
function refine(x, rate, beat, phase) {
  const step = rate / 1000, total = x.length / rate, R = 45, acc = new Float64Array(2 * R + 1), level = i => { const a = Math.max(0, Math.floor(i * step)), b = Math.min(x.length, Math.floor((i + 1) * step) + 1); let m = 0; for (let j = a; j < b; j++) m = Math.max(m, Math.abs(x[j])); return m; };
  for (let t = phase; t < total - .1; t += beat) { const c = Math.round(t * 1000); let p = level(c - R - 2), q = level(c - R - 1); for (let d = -R; d <= R; d++) { const v = level(c + d); acc[d + R] += Math.max(0, v - Math.max(p, q)); p = q; q = v; } }
  let top = -1, at = R; for (let i = 1; i < acc.length - 1; i++) { const v = acc[i - 1] + acc[i] * 2 + acc[i + 1]; if (v > top) { top = v; at = i; } }
  let p = phase + (at - R) / 1000; p %= beat; return p < 0 ? p + beat : p;
}

if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
  self.onmessage = ({ data: { x, rate, perBar } }) => { try { postMessage({ result: analyze(x, rate, perBar) }); } catch (e) { postMessage({ error: String(e) }); } };
}

/** 解析用に、モノラルの約11kHzへ落とす */
export function reduce(pcm, rate) {
  const k = Math.max(1, Math.round(rate / 11025)), n = Math.floor(pcm.length / 2 / k), x = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < k; j++) { const p = (i * k + j) * 2; s += pcm[p] + pcm[p + 1]; } x[i] = s / (65536 * k); }
  return { x, rate: rate / k };
}
