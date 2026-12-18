// テンポと小節の計算。時間の単位は秒で、0が音源ファイルの先頭。
export const beatSec = s => 60 / s.bpm * 4 / s.den;
export const barSec = s => beatSec(s) * s.num;
/** 再生を始める位置。カウントインの分だけ前に出す。 */
export const startSec = s => Math.min(0, s.offset - s.countIn * barSec(s));

/** テンポの区間。0番は曲そのものの設定、それ以降は途中の変化（s.changes、barは1から数えた小節番号） */
export function segs(s) {
  const out = [{ i: 0, bar: 0, start: s.offset, bpm: s.bpm, num: s.num, den: s.den }];
  for (const c of [...(s.changes ?? [])].sort((a, b) => a.bar - b.bar)) {
    const p = out.at(-1), bar = c.bar - 1;
    if (bar > p.bar) out.push({ i: out.length, c, bar, start: p.start + (bar - p.bar) * barSec(p), bpm: c.bpm, num: c.num, den: c.den });
  }
  return out;
}
/** その時刻のテンポの区間 */
export const segAt = (s, sec) => segs(s).reduce((k, x) => x.start <= sec + 1e-4 ? x : k); // 0.1msの余裕は、位置がサンプル単位に丸められる分
/** b小節目（0から数える）の頭の時刻 */
export const barTime = (s, b) => { const k = segs(s).reduce((k, x) => x.bar <= b ? x : k); return k.start + (b - k.bar) * barSec(k); };
/** その時刻が何小節目か（0から数える、小数つき） */
export const barAt = (s, sec) => { const k = segAt(s, sec); if (k.i) sec = Math.max(sec, k.start); return k.bar + (sec - k.start) / barSec(k); };

export function barsText(s, sec, ticks = true) {
  const k = segAt(s, sec); if (k.i) sec = Math.max(sec, k.start);
  const per = Math.round(480 * 4 / k.den), n = Math.floor((sec - k.start) / beatSec(k) * per + 1e-4);
  const beat = Math.floor(n / per), bar = Math.floor(beat / k.num);
  return `${k.bar + bar + 1}.${beat - bar * k.num + 1}` + (ticks ? `.${String(n - beat * per).padStart(3, '0')}` : '');
}
export function timeText(sec) {
  const ms = Math.round(Math.abs(sec) * 1000);
  return (sec < 0 && ms ? '-' : '') + Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0') + '.' + String(ms % 1000).padStart(3, '0');
}
export const parseBpm = t => {
  const v = Number(String(t).replace(/[０-９．]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).trim());
  return v >= 20 && v <= 400 ? Math.round(v * 100) / 100 : null;
};
/** タップの間隔の平均からBPMを出す（4分音符あたり）。2秒空いたら数え直す。 */
export function tapper() {
  let t = [];
  return (now, den) => {
    if (t.length && now - t[t.length - 1] > 2000) t = [];
    t.push(now); t = t.slice(-12);
    if (t.length < 4) return null;
    return Math.round(60000 / ((t[t.length - 1] - t[0]) / (t.length - 1)) * 4 / den * 10) / 10;
  };
}
/** 近く（前後0.2秒）で一番はっきり音が立ち上がる位置（秒） */
export function findOnset(pcm, rate, sec) {
  const hop = Math.round(rate / 1000), frames = pcm.length / 2, from = Math.max(0, Math.round((sec - .2) * rate) - 10 * hop), n = Math.min(430, Math.floor((frames - from) / hop));
  if (n < 20) return null;
  const amp = i => (Math.abs(pcm[i * 2]) + Math.abs(pcm[i * 2 + 1])) / 2, e = [];
  for (let i = 0; i < n; i++) { let m = 0; for (let k = 0; k < hop; k++) m = Math.max(m, amp(from + i * hop + k)); e.push(m); }
  let best = 0, at = -1;
  for (let i = 0; i < n - 5; i++) {
    let a = 0, b = 0;
    for (let k = 0; k < 5; k++) a += e[i + k] / 5;
    for (let k = 1; k <= 10; k++) b += (e[i - k] ?? 0) / 10;
    if (a - b > best) { best = a - b; at = i; }
  }
  if (at < 0 || best < 300) return null;
  const base = e[at - 1] ?? 0, level = base + (Math.max(...e.slice(at, at + 5)) - base) * .2;
  for (let i = from + Math.max(0, at - 2) * hop; i < from + (at + 5) * hop; i++) if (amp(i) > level) return i / rate;
  return (from + at * hop) / rate;
}
