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

/** 音のひとかたまりごとの場所・大きさ・時刻 */
function samples(m, t) {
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

/** 途中から始められるか（スローモーションなど、細かく編集された動画はできない） */
export const canTrim = m => m.video.parts <= 1;
/** 音を入れ替えた動画の作り方を返す。startは、元の動画の何秒から始めるか（映像の中身は残し、見せ始める位置だけを変える）。left, rightはstartからの音。元のファイルをコピーし、patches（[場所, 中身]）を上書きし、tailを後ろに足すと完成する */
export async function replaceSound(m, left, right, start = 0) {
  const pad = x => { const y = new Float32Array(x.length + 8192); y.set(x); return y; };
  const skip = await delay(), { frames, asc } = await encode(pad(left), pad(right)), { f, d, top, at, mvhd, video } = m;
  const raw = (from, to) => new Uint8Array(d.buffer, d.byteOffset + from, to - from), copy = b => raw(b.start, b.end);
  const patches = [], ftyp = top.find(b => b.type === 'ftyp'), last = top.at(-1);
  // 元の目次は「空き」に変えて、新しい目次を後ろに置く
  patches.push([at.start + 4, name('free')]);
  if (last.open) { if (last.size >= 2 ** 32) throw new Error(BROKEN); patches.push([last.start, n32(last.size)]); }
  // iPhoneのMOVも、中身は同じなのでMP4として扱えるように名札を替える
  if (ftyp) { const n = (ftyp.size - 16) >> 2; patches.push([ftyp.start + 8, join([name('mp42'), n32(0), ...Array.from({ length: n }, (_, i) => name(i % 2 ? 'isom' : 'mp42'))])]); }

  const sizes = frames.map(x => x.length), bytes = sizes.reduce((a, b) => a + b, 0), base = f.size + 8, PER = 48, starts = [];
  for (let i = 0, o = base; i < sizes.length; i++) { if (i % PER === 0) starts.push(o); o += sizes[i]; }
  const full = sizes.length % PER, runs = [[1, PER, 1]]; if (full && starts.length > 1) runs.push([starts.length, full, 1]); else if (full) runs[0][1] = full;
  const wide = base + bytes >= 2 ** 32, show = Math.round((m.dur - start) * m.scale), count = sizes.length * 1024;
  const stbl = box('stbl',
    box('stsd', n32(0, 1), box('mp4a', n32(0), n16(0, 1), n32(0, 0), n16(2, 16, 0, 0), n32(RATE * 65536), esds(asc))),
    box('stts', n32(0, 1, sizes.length, 1024)), box('stsc', n32(0, runs.length, ...runs.flat())), box('stsz', n32(0, 0, sizes.length), n32(...sizes)),
    wide ? box('co64', n32(0, starts.length), n32(...starts.flatMap(x => [Math.floor(x / 2 ** 32), x % 2 ** 32]))) : box('stco', n32(0, starts.length), n32(...starts)));
  const vid = d.getUint32(video.tkhd.body + (d.getUint8(video.tkhd.body) === 1 ? 20 : 12)), id = vid + 1;
  const sound = box('trak',
    box('tkhd', n32(3, 0, 0, id, 0, show, 0, 0), n16(0, 0, 0x100, 0), n32(...UNIT), n32(0, 0)),
    box('edts', box('elst', n32(0, 1, show, skip, 0x10000))),
    box('mdia', box('mdhd', n32(0, 0, 0, RATE, count), n16(0x55c4, 0)), handler('soun', 'SoundHandler'), box('minf', box('smhd', n32(0, 0)), dinf(), stbl)));
  // 映像のトラックは、映像に要るものだけを残す（撮影場所などの情報はここで落ちる）
  const edts = inside(d, video.box, 'edts'), vmhd = inside(d, video.box, 'mdia', 'minf', 'vmhd'), mdhd = raw(video.mdhd.start, video.mdhd.end).slice();
  new DataView(mdhd.buffer).setUint16(video.mdhd.body - video.mdhd.start + (d.getUint8(video.mdhd.body) === 1 ? 32 : 20), 0x55c4);
  const length = (b, o32, o64) => { const c = copy(b).slice(), w = new DataView(c.buffer), o = b.body - b.start; if (start) { if (w.getUint8(o) === 1) w.setBigUint64(o + o64, BigInt(show)); else w.setUint32(o + o32, show); } return c; };
  const from = start ? [box('edts', box('elst', n32(0, 1, show, Math.max(0, Math.round((start - video.delay) * video.scale)), 0x10000)))] : edts ? [copy(edts)] : [];
  const picture = box('trak', length(video.tkhd, 20, 28), ...from,
    box('mdia', mdhd, handler('vide', 'VideoHandler'), box('minf', vmhd ? copy(vmhd) : box('vmhd', n32(1, 0, 0)), dinf(), copy(video.stbl))));
  const head = length(mvhd, 16, 24); new DataView(head.buffer).setUint32(head.length - 4, id + 1);
  return { patches, tail: join([n32(bytes + 8), name('mdat'), ...frames, box('moov', head, picture, sound)]) };
}
