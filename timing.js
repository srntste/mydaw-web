// テンポと小節の計算。時間の単位は秒で、0が音源ファイルの先頭。
export const beatSec = s => 60 / s.bpm * 4 / s.den;
export const barSec = s => beatSec(s) * s.num;
/** 再生を始める位置。カウントインの分だけ前に出す。 */
export const startSec = s => Math.min(0, s.offset - s.countIn * barSec(s));

export function barsText(s, sec) {
  const per = Math.round(480 * 4 / s.den), ticks = Math.floor((sec - s.offset) / beatSec(s) * per + 1e-4);
  const beat = Math.floor(ticks / per), bar = Math.floor(beat / s.num);
  return `${bar + 1}.${beat - bar * s.num + 1}.${String(ticks - beat * per).padStart(3, '0')}`;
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
