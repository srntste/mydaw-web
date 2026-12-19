// 動画ファイル（MP4/MOV）から音を取り出し、音だけを入れ替える。映像は作り直さないので画質は変わらない。
// ファイルは { size, read(from, to) } の形で受け取り、要るところだけ読む。
const BROKEN = '動画ファイルを読めません。壊れているか、対応していない形式です。';
const str = (d, o) => String.fromCharCode(d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3));
const u64 = (d, o) => d.getUint32(o) * 2 ** 32 + d.getUint32(o + 4);

/** 中に並んでいる箱の一覧。bodyは中身の始まり */
function boxes(d, from, to) {
  const list = [];
  for (let o = from; o + 8 <= to;) {
    let size = d.getUint32(o), body = o + 8;
    if (size === 1 && o + 16 <= to) { size = u64(d, o + 8); body = o + 16; } else if (size === 0) size = to - o;
    if (size < 8 || o + size > to) break;
    list.push({ type: str(d, o + 4), start: o, body, end: o + size }); o += size;
  }
  return list;
}
const inside = (d, b, ...path) => path.reduce((x, t) => x && boxes(d, x.body, x.end).find(y => y.type === t), b);

export async function openMovie(f) {
  // 一番外側の箱だけを順に見る
  const top = [];
  for (let o = 0; o + 8 <= f.size;) {
    const d = new DataView(await f.read(o, Math.min(f.size, o + 16)));
    let size = d.getUint32(0), open = false;
    if (size === 1) size = u64(d, 8); else if (size === 0) { size = f.size - o; open = true; }
    if (size < 8 || o + size > f.size) throw new Error(BROKEN);
    top.push({ type: str(d, 4), start: o, size, open }); o += size;
    if (top.length > 10000) throw new Error(BROKEN);
  }
  const at = top.find(b => b.type === 'moov');
  if (!at || at.size > 2 ** 28) throw new Error(BROKEN);
  const d = new DataView(await f.read(at.start, at.start + at.size)), moov = boxes(d, 0, at.size)[0], list = boxes(d, moov.body, moov.end);
  if (list.some(b => b.type === 'mvex')) throw new Error('この動画の形式（分割MP4）には対応していません。');
  const mvhd = list.find(b => b.type === 'mvhd'); if (!mvhd) throw new Error(BROKEN);
  const long = d.getUint8(mvhd.body) === 1, scale = d.getUint32(mvhd.body + (long ? 20 : 12)), length = long ? u64(d, mvhd.body + 24) : d.getUint32(mvhd.body + 16);
  const m = { f, top, at, d, mvhd, scale, dur: length / scale };
  const tracks = list.filter(b => b.type === 'trak').map(b => track(m, b)).filter(Boolean);
  m.video = tracks.filter(t => t.kind === 'vide').sort((a, b) => b.dur - a.dur)[0];
  // iPhoneの空間オーディオなど、音が2本以上あるときは、読める方（AAC）を使う
  m.audio = tracks.find(t => t.kind === 'soun' && t.format === 'mp4a') ?? null;
  if (!m.video) throw new Error('このファイルには映像が入っていません。');
  m.dur = m.video.shown || m.dur;
  return m;
}

function track(m, b) {
  const { d } = m, tkhd = inside(d, b, 'tkhd'), mdhd = inside(d, b, 'mdia', 'mdhd'), hdlr = inside(d, b, 'mdia', 'hdlr'), stbl = inside(d, b, 'mdia', 'minf', 'stbl');
  if (!tkhd || !mdhd || !hdlr || !stbl) return null;
  const v1 = d.getUint8(mdhd.body) === 1, scale = d.getUint32(mdhd.body + (v1 ? 20 : 12)), dur = (v1 ? u64(d, mdhd.body + 24) : d.getUint32(mdhd.body + 16)) / scale;
  const stsd = inside(d, stbl, 'stsd'), k1 = d.getUint8(tkhd.body) === 1, shown = (k1 ? u64(d, tkhd.body + 28) : d.getUint32(tkhd.body + 20)) / m.scale;
  // 編集リスト: 中身のどこから、いつ鳴らし始めるか
  const elst = inside(d, b, 'edts', 'elst'); let wait = 0, skip = 0, parts = 0;
  if (elst) {
    const w = d.getUint8(elst.body) === 1, n = d.getUint32(elst.body + 4);
    for (let i = 0, o = elst.body + 8; i < n; i++, o += w ? 20 : 12) {
      const len = w ? u64(d, o) : d.getUint32(o), t = w ? Number(d.getBigInt64(o + 8)) : d.getInt32(o + 4);
      if (t < 0) { if (!parts) wait += len / m.scale; continue; }
      if (!parts++) skip = t / scale;
    }
  }
  return { box: b, tkhd, mdhd, stbl, scale, dur, shown, parts, delay: wait - skip, kind: str(d, hdlr.body + 8), format: str(d, stsd.body + 12), entry: boxes(d, stsd.body + 8, stsd.end)[0] };
}

/** 音や映像のひとかたまり（映像なら1コマ）ごとの場所・大きさ・見せる時刻。並びはファイルに入っている順 */
export function samples(m, t) {
  const { d } = m, b = k => inside(d, t.stbl, k), stsz = b('stsz'), stsc = b('stsc'), stts = b('stts'), co = b('stco') ?? b('co64');
  if (!stsz || !stsc || !stts || !co) throw new Error(BROKEN);
  const same = d.getUint32(stsz.body + 4), n = d.getUint32(stsz.body + 8), runs = d.getUint32(stsc.body + 4), chunks = d.getUint32(co.body + 4), wide = co.type === 'co64', out = [];
  for (let r = 0, i = 0; r < runs; r++) {
    const o = stsc.body + 8 + r * 12, first = d.getUint32(o), per = d.getUint32(o + 4), next = r + 1 < runs ? d.getUint32(o + 12) : chunks + 1;
    for (let c = first; c < next && i < n; c++) {
      let pos = wide ? u64(d, co.body + 8 + (c - 1) * 8) : d.getUint32(co.body + 8 + (c - 1) * 4);
      for (let k = 0; k < per && i < n; k++, i++) { const size = same || d.getUint32(stsz.body + 12 + i * 4); out.push({ pos, size, t: 0 }); pos += size; }
    }
  }
  let i = 0, time = 0;
  for (let r = 0, rows = d.getUint32(stts.body + 4); r < rows; r++) { const o = stts.body + 8 + r * 8, step = d.getUint32(o + 4); for (let k = d.getUint32(o); k > 0 && i < out.length; k--) { out[i++].t = time / t.scale + t.delay; time += step; } }
  const ctts = b('ctts'), stss = b('stss'); i = 0;
  if (ctts) for (let r = 0, rows = d.getUint32(ctts.body + 4); r < rows; r++) { const o = ctts.body + 8 + r * 8, late = d.getInt32(o + 4) / t.scale; for (let k = d.getUint32(o); k > 0 && i < out.length; k--) out[i++].t += late; }
  if (stss) for (let r = 0, rows = d.getUint32(stss.body + 4); r < rows; r++) { const s = out[d.getUint32(stss.body + 8 + r * 4) - 1]; if (s) s.key = true; } else for (const s of out) s.key = true;
  return out;
}

/** esdsの中にある、AACの設定（AudioSpecificConfig） */
function aacConfig(m, t) {
  const { d } = m;
  for (let o = t.entry.body; o + 8 < t.entry.end; o++) {
    if (str(d, o) !== 'esds') continue;
    for (let p = o + 8; p < t.entry.end - 2; p++) {
      if (d.getUint8(p) !== 4) continue; // DecoderConfigDescriptor
      let q = p + 1; while (d.getUint8(q) & 128) q++;
      if (d.getUint8(q + 1) !== 0x40) continue;
      q += 14; if (d.getUint8(q) !== 5) continue;
      q++; while (d.getUint8(q) & 128) q++;
      const n = d.getUint8(q); return new Uint8Array(d.buffer.slice(d.byteOffset + q + 1, d.byteOffset + q + 1 + n));
    }
  }
  throw new Error('この動画の音の形式には対応していません。');
}
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** 動画の音を先頭から順にモノラルで渡す: each(音, サンプルレート, 動画の中での時刻) */
export async function movieSound(m, each) {
  const t = m.audio; if (!t) throw new Error('この動画には音が入っていないので、自動で合わせられません。');
  const asc = aacConfig(m, t), kind = asc[0] >> 3, rate = RATES[(asc[0] & 7) << 1 | asc[1] >> 7], ch = asc[1] >> 3 & 15;
  if (!rate || !ch) throw new Error('この動画の音の形式には対応していません。');
  const list = samples(m, t), groups = [];
  for (const s of list) { const g = groups.at(-1); if (g && g.end === s.pos && g.end - g.pos < 1 << 20) { g.end += s.size; g.list.push(s); } else groups.push({ pos: s.pos, end: s.pos + s.size, list: [s] }); }
  let bad = null;
  const dec = new AudioDecoder({
    output(a) {
      const n = a.numberOfFrames, sum = new Float32Array(n), one = new Float32Array(n);
      for (let c = 0; c < a.numberOfChannels; c++) { a.copyTo(one, { planeIndex: c, format: 'f32-planar' }); for (let i = 0; i < n; i++) sum[i] += one[i] / a.numberOfChannels; }
      each(sum, a.sampleRate, a.timestamp / 1e6); a.close();
    },
    error: e => { bad ??= e; }
  });
  try {
    dec.configure({ codec: `mp4a.40.${kind}`, sampleRate: rate, numberOfChannels: ch, description: asc });
    for (let i = 0; i < groups.length; i += 16) {
      const part = groups.slice(i, i + 16), data = await Promise.all(part.map(g => m.f.read(g.pos, g.end)));
      part.forEach((g, k) => { for (const s of g.list) dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.t * 1e6), data: new Uint8Array(data[k], s.pos - g.pos, s.size) })); });
      if (bad) throw bad;
    }
    await dec.flush(); if (bad) throw bad;
  } catch (e) { console.error(e); throw new Error('動画の音を読めませんでした。'); }
  finally { if (dec.state !== 'closed') dec.close(); }
}

/** 映像を読むための設定。colorは色の情報の箱（あれば） */
export function videoConfig(m) {
  const { d, video: t } = m, kids = boxes(d, t.entry.body + 78, t.entry.end), hex = (v, n = 2) => v.toString(16).padStart(n, '0');
  const width = d.getUint16(t.entry.body + 24), height = d.getUint16(t.entry.body + 26), c = kids.find(b => b.type === 'avcC' || b.type === 'hvcC'), colr = kids.find(b => b.type === 'colr');
  if (!c) return null;
  const description = new Uint8Array(d.buffer.slice(d.byteOffset + c.body, d.byteOffset + c.end)), x = description; let codec;
  if (c.type === 'avcC') codec = `avc1.${hex(x[1])}${hex(x[2])}${hex(x[3])}`;
  else { let bits = 0, f = new DataView(x.buffer).getUint32(2); for (let i = 0; i < 32; i++, f >>>= 1) bits = (bits << 1 | f & 1) >>> 0; let last = 11; while (last > 5 && !x[last]) last--; codec = `hvc1.${['', 'A', 'B', 'C'][x[1] >> 6]}${x[1] & 31}.${hex(bits, 1)}.${x[1] & 32 ? 'H' : 'L'}${x[12]}${[...x.slice(6, last + 1)].map(v => '.' + hex(v, 1).toUpperCase()).join('')}`; }
  const k = video0(m), at = i => d.getInt32(k + i * 4) / 65536;
  return { codec, width, height, description, color: colr ? new Uint8Array(d.buffer.slice(d.byteOffset + colr.start, d.byteOffset + colr.end)) : null, turn: [at(0), at(1), at(3), at(4)] };
}
const video0 = m => m.video.tkhd.body + (m.d.getUint8(m.video.tkhd.body) === 1 ? 52 : 40); // 向きを表す表の場所

/* ---------- 音をAACにする ---------- */
export const canEncode = () => 'AudioEncoder' in window && 'AudioDecoder' in window;
const RATE = 48000;
async function encode(left, right) {
  const out = []; let asc = null, bad = null;
  const enc = new AudioEncoder({
    output(c, meta) { const b = new Uint8Array(c.byteLength); c.copyTo(b); out.push(b); if (meta?.decoderConfig?.description) { const x = meta.decoderConfig.description; asc = new Uint8Array(x.buffer ? x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength) : x.slice(0)); } },
    error: e => { bad ??= e; }
  });
  enc.configure({ codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: 2, bitrate: 192000 });
  for (let i = 0; i < left.length; i += 48 * 1024) {
    const n = Math.min(48 * 1024, left.length - i), data = new Float32Array(n * 2); data.set(left.subarray(i, i + n)); data.set(right.subarray(i, i + n), n);
    const a = new AudioData({ format: 'f32-planar', sampleRate: RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round(i / RATE * 1e6), data }); enc.encode(a); a.close();
    while (enc.encodeQueueSize > 8 && !bad) await new Promise(r => setTimeout(r, 2));
  }
  await enc.flush(); enc.close();
  if (bad || !out.length) throw new Error(`音を動画用に変換できませんでした（${bad?.message ?? ''}）`);
  return { frames: out, asc: asc ?? new Uint8Array([0x11, 0x90]) };
}
/** AACは頭に無音が付く。長さは変換する側によって違うので、一度だけ測る */
let prime = null;
async function delay() {
  if (prime !== null) return prime;
  const at = 9600, x = new Float32Array(RATE / 2); for (let i = 0; i < 48; i++) x[at + i] = (i % 2 ? -.8 : .8) * (1 - i / 48);
  const { frames, asc } = await encode(x, x); let n = 0, best = 0, top = 0;
  const dec = new AudioDecoder({ output(a) { const b = new Float32Array(a.numberOfFrames); a.copyTo(b, { planeIndex: 0, format: 'f32-planar' }); for (let i = 0; i < b.length; i++) if (Math.abs(b[i]) > best) { best = Math.abs(b[i]); top = n + i; } n += b.length; a.close(); }, error: console.error });
  dec.configure({ codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: 2, description: asc });
  frames.forEach((data, i) => dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(i * 1024 / RATE * 1e6), data }))); await dec.flush(); dec.close();
  const d = top - at; return prime = d > -64 && d < 8192 ? Math.max(0, d) : 1024; // 数サンプルの誤差で負になることがある
}

/* ---------- 書き出し ---------- */
const join = parts => { const b = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { b.set(p, o); o += p.length; } return b; };
const n32 = (...v) => { const d = new DataView(new ArrayBuffer(v.length * 4)); v.forEach((x, i) => d.setUint32(i * 4, x)); return new Uint8Array(d.buffer); };
const n16 = (...v) => { const d = new DataView(new ArrayBuffer(v.length * 2)); v.forEach((x, i) => d.setUint16(i * 2, x)); return new Uint8Array(d.buffer); };
const name = s => new TextEncoder().encode(s);
const box = (type, ...parts) => { const body = join(parts); return join([n32(body.length + 8), name(type), body]); };
const UNIT = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
const dinf = () => box('dinf', box('dref', n32(0, 1), box('url ', n32(1))));
const handler = (kind, text) => box('hdlr', n32(0, 0), name(kind), n32(0, 0, 0), name(text), new Uint8Array(1));

function esds(asc) {
  const desc = (tag, ...p) => { const b = join(p); return join([new Uint8Array([tag, b.length]), b]); };
  return box('esds', n32(0), desc(3, n16(1), new Uint8Array(1), desc(4, new Uint8Array([0x40, 0x15, 0, 0, 0]), n32(192000, 192000), desc(5, asc)), desc(6, new Uint8Array([2]))));
}

/** カットできるか（スローモーションなど、もう細かく編集されている動画はできない） */
export const canTrim = m => m.video.parts <= 1;
const PAD = 8192;
const aac = async (left, right) => { const pad = x => { const y = new Float32Array(x.length + PAD); y.set(x); return y; }; const skip = await delay(); return { skip, ...await encode(pad(left), pad(right)) }; };
/** 目次のうち、ひとかたまりの大きさと場所の表。PER個ずつ続けて並んでいる */
const PER = 48;
function places(sizes, base) {
  const starts = []; for (let i = 0, o = base; i < sizes.length; i++) { if (i % PER === 0) starts.push(o); o += sizes[i]; }
  const full = sizes.length % PER, runs = [[1, PER, 1]]; if (full && starts.length > 1) runs.push([starts.length, full, 1]); else if (full) runs[0][1] = full;
  return [box('stsc', n32(0, runs.length, ...runs.flat())), box('stsz', n32(0, 0, sizes.length), list32(sizes)),
    (starts.at(-1) ?? 0) >= 2 ** 32 ? box('co64', n32(0, starts.length), list32(starts.flatMap(x => [Math.floor(x / 2 ** 32), x % 2 ** 32]))) : box('stco', n32(0, starts.length), list32(starts))];
}
const list32 = v => { const d = new DataView(new ArrayBuffer(v.length * 4)); for (let i = 0; i < v.length; i++) d.setUint32(i * 4, v[i]); return new Uint8Array(d.buffer); };
/** 音のトラック。baseはファイルの中で音が始まる場所 */
function soundTrack({ frames, asc, skip }, base, id, show) {
  const stbl = box('stbl',
    box('stsd', n32(0, 1), box('mp4a', n32(0), n16(0, 1), n32(0, 0), n16(2, 16, 0, 0), n32(RATE * 65536), esds(asc))),
    box('stts', n32(0, 1, frames.length, 1024)), ...places(frames.map(x => x.length), base));
  return box('trak',
    box('tkhd', n32(3, 0, 0, id, 0, show, 0, 0), n16(0, 0, 0x100, 0), n32(...UNIT), n32(0, 0)),
    box('edts', box('elst', n32(0, 1, show, skip, 0x10000))),
    box('mdia', box('mdhd', n32(0, 0, 0, RATE, frames.length * 1024), n16(0x55c4, 0)), handler('soun', 'SoundHandler'), box('minf', box('smhd', n32(0, 0)), dinf(), stbl)));
}
/** 元の箱を写し、長さだけ書き換える */
function resized(m, b, o32, o64, show) { const c = new Uint8Array(m.d.buffer, m.d.byteOffset + b.start, b.end - b.start).slice(), w = new DataView(c.buffer), o = b.body - b.start; if (show !== null) { if (w.getUint8(o) === 1) w.setBigUint64(o + o64, BigInt(show)); else w.setUint32(o + o32, show); } return c; }
const videoId = m => m.d.getUint32(m.video.tkhd.body + (m.d.getUint8(m.video.tkhd.body) === 1 ? 20 : 12));
const movieHead = (m, show) => { const h = resized(m, m.mvhd, 16, 24, show); new DataView(h.buffer).setUint32(h.length - 4, videoId(m) + 2); return h; };
const total = (m, keep) => { const unit = t => Math.round(t * m.scale); return keep ? keep.reduce((n, [a, b]) => n + unit(b) - unit(a), 0) : unit(m.dur); };

/** 音を入れ替えた動画の作り方を返す。keepは、元の動画のうち残す範囲 [[始まり, 終わり], ...]（秒）。映像の中身は触らず、どこを見せるかの一覧だけを書く。なければ全部。
   left, rightは残す範囲をつないだ音。元のファイルをコピーし、patches（[場所, 中身]）を上書きし、tailを後ろに足すと完成する */
export async function replaceSound(m, left, right, keep = null) {
  const sound = await aac(left, right), { f, d, top, at, video } = m, raw = (from, to) => new Uint8Array(d.buffer, d.byteOffset + from, to - from), copy = b => raw(b.start, b.end);
  const patches = [], ftyp = top.find(b => b.type === 'ftyp'), last = top.at(-1), unit = t => Math.round(t * m.scale), show = total(m, keep);
  // 元の目次は「空き」に変えて、新しい目次を後ろに置く
  patches.push([at.start + 4, name('free')]);
  if (last.open) { if (last.size >= 2 ** 32) throw new Error(BROKEN); patches.push([last.start, n32(last.size)]); }
  // iPhoneのMOVも、中身は同じなのでMP4として扱えるように名札を替える
  if (ftyp) { const n = (ftyp.size - 16) >> 2; patches.push([ftyp.start + 8, join([name('mp42'), n32(0), ...Array.from({ length: n }, (_, i) => name(i % 2 ? 'isom' : 'mp42'))])]); }
  // 映像のトラックは、映像に要るものだけを残す（撮影場所などの情報はここで落ちる）
  const rows = [];
  for (let [a, b] of keep ?? []) {
    const late = Math.min(b, video.delay); if (late > a) { rows.push([unit(late) - unit(a), 0xffffffff]); a = late; } // 映像がまだ始まっていない所
    if (unit(b) > unit(a)) rows.push([unit(b) - unit(a), Math.max(0, Math.round((a - video.delay) * video.scale))]);
  }
  const edts = inside(d, video.box, 'edts'), vmhd = inside(d, video.box, 'mdia', 'minf', 'vmhd'), mdhd = copy(video.mdhd).slice();
  new DataView(mdhd.buffer).setUint16(video.mdhd.body - video.mdhd.start + (d.getUint8(video.mdhd.body) === 1 ? 32 : 20), 0x55c4);
  const from = keep ? [box('edts', box('elst', n32(0, rows.length, ...rows.flatMap(r => [...r, 0x10000]))))] : edts ? [copy(edts)] : [];
  const picture = box('trak', resized(m, video.tkhd, 20, 28, keep ? show : null), ...from,
    box('mdia', mdhd, handler('vide', 'VideoHandler'), box('minf', vmhd ? copy(vmhd) : box('vmhd', n32(1, 0, 0)), dinf(), copy(video.stbl))));
  const bytes = sound.frames.reduce((n, x) => n + x.length, 0);
  return { patches, tail: join([n32(bytes + 8), name('mdat'), ...sound.frames, box('moov', movieHead(m, keep ? show : null), picture, soundTrack(sound, f.size + 8, videoId(m) + 1, show))]) };
}

/** 映像も作り直した動画を書く。outは { write(中身), patch(場所, 中身) }。draw(put)は、1コマずつ put(中身, 見せる時刻, キーか) を呼び、最後に { avcC, width, height, color } を返す */
export async function writeMovie(m, left, right, keep, out, draw) {
  const V = 90000, head = box('ftyp', name('mp42'), n32(0), name('mp42'), name('isom'), name('avc1')), show = total(m, keep), base = head.length + 16, sizes = [], times = [], keys = []; let pos = base;
  await out.write(join([head, n32(1), name('mdat'), n32(0, 0)]));
  const info = await draw(async (data, t, key) => { if (key) keys.push(sizes.length + 1); sizes.push(data.length); times.push(Math.round(t * V)); pos += data.length; await out.write(data); });
  if (!sizes.length) throw new Error('映像を作れませんでした。');
  const sound = await aac(left, right), at = pos; for (const x of sound.frames) pos += x.length; await out.write(join(sound.frames));
  const end = Math.round(show / m.scale * V), runs = []; times[0] = 0;
  for (let i = 0; i < times.length; i++) { const step = (times[i + 1] ?? Math.max(end, times[i] + 1)) - times[i]; if (step < 0) throw new Error('映像の順番が合いませんでした。'); if (runs.at(-1)?.[1] === step) runs.at(-1)[0]++; else runs.push([1, step]); }
  const entry = box('avc1', n32(0), n16(0, 1), n32(0, 0, 0, 0), n16(info.width, info.height), n32(72 * 65536, 72 * 65536, 0), n16(1), new Uint8Array(32), n16(24, 0xffff), box('avcC', info.avcC), ...(info.color ? [info.color] : []));
  const picture = box('trak', resized(m, m.video.tkhd, 20, 28, show), box('edts', box('elst', n32(0, 1, show, 0, 0x10000))),
    box('mdia', box('mdhd', n32(0, 0, 0, V, end), n16(0x55c4, 0)), handler('vide', 'VideoHandler'), box('minf', box('vmhd', n32(1, 0, 0)), dinf(),
      box('stbl', box('stsd', n32(0, 1), entry), box('stts', n32(0, runs.length), list32(runs.flat())), box('stss', n32(0, keys.length), list32(keys)), ...places(sizes, base)))));
  await out.write(box('moov', movieHead(m, show), picture, soundTrack(sound, at, videoId(m) + 1, show)));
  const size = pos - head.length; await out.patch(head.length + 8, n32(Math.floor(size / 2 ** 32), size % 2 ** 32));
}
