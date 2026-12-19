// 映像を、残すコマだけでH.264に作り直す。決めた所は、あとから戻せないように強くぼかす。
import { samples, videoConfig } from './mp4.js';

/** ぼかしを入れられるか。だめなら理由 */
export async function cannotBlur(m) {
  const c = videoConfig(m); if (!c || !('VideoDecoder' in window) || !('VideoEncoder' in window)) return 'この動画の形式では、ぼかしを使えません。';
  const ok = await VideoDecoder.isConfigSupported({ codec: c.codec, codedWidth: c.width, codedHeight: c.height, description: c.description }).then(r => r.supported, () => false);
  return ok ? '' : 'ここでは、この動画の形式（HEVC）の映像を扱えないので、ぼかしを使えません。Chromeでブラウザ版を開くか、iPhoneの設定の「カメラ → フォーマット → 互換性優先」で撮った動画なら使えます。';
}

/** 見た目の上での四角（0〜1）を、ファイルの中の向きに直す。縦向きの動画は、中では横向きのまま入っている */
export function toCoded([x, y, w, h], [a, b, c, d]) {
  const p = [[x, y], [x + w, y + h]].map(([u, v]) => { u -= .5; v -= .5; return [a * u + b * v + .5, c * u + d * v + .5]; }), lo = i => Math.max(0, Math.min(p[0][i], p[1][i])), hi = i => Math.min(1, Math.max(p[0][i], p[1][i]));
  return [lo(0), lo(1), hi(0) - lo(0), hi(1) - lo(1)];
}

/** 四角の中を、長い方で6マス分の平均の色だけにして、なめらかにつなぐ。元の形は残らない */
function smear(p, off, stride, step, x0, y0, w, h) {
  const big = Math.max(w, h), nx = Math.max(2, Math.round(6 * w / big)), ny = Math.max(2, Math.round(6 * h / big)), sum = new Float64Array(nx * ny), num = new Float64Array(nx * ny);
  for (let y = 0; y < h; y++) { const r = Math.min(ny - 1, Math.floor(y / h * ny)) * nx, o = off + (y0 + y) * stride + x0 * step; for (let x = 0; x < w; x++) { const k = r + Math.min(nx - 1, Math.floor(x / w * nx)); sum[k] += p[o + x * step]; num[k]++; } }
  for (let i = 0; i < sum.length; i++) sum[i] /= num[i] || 1;
  for (let y = 0; y < h; y++) {
    const fy = Math.max(0, Math.min(ny - 1, (y + .5) / h * ny - .5)), j = Math.min(ny - 2, Math.floor(fy)), v = fy - j, o = off + (y0 + y) * stride + x0 * step;
    for (let x = 0; x < w; x++) { const fx = Math.max(0, Math.min(nx - 1, (x + .5) / w * nx - .5)), i = Math.min(nx - 2, Math.floor(fx)), u = fx - i, a = j * nx + i; p[o + x * step] = (sum[a] * (1 - u) + sum[a + 1] * u) * (1 - v) + (sum[a + nx] * (1 - u) + sum[a + nx + 1] * u) * v + .5; }
  }
}

/** 描き直した映像の、色の決まり */
function colour(s) {
  const p = { bt709: 1, bt470bg: 5, smpte170m: 6 }[s?.primaries] ?? 1, t = { bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 }[s?.transfer] ?? 13, m = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6 }[s?.matrix] ?? 1;
  return new Uint8Array([0, 0, 0, 19, 99, 111, 108, 114, 110, 99, 108, 120, 0, p, 0, t, 0, m, s?.fullRange ? 128 : 0]);
}

/** writeMovieに渡す、映像の作り直し。keepは残す範囲、rectsは見た目の上での四角、tellは進み具合（0〜1）、stopはやめるか */
export const blurred = (m, keep, rects, tell, stop) => async put => {
  const c = videoConfig(m), list = samples(m, m.video), boxes = rects.map(r => toCoded(r, c.turn)), span = keep.reduce((n, [a, b]) => n + b - a, 0), fps = Math.max(1, list.length / m.video.dur);
  // 元と同じくらいの細かさを保つ
  const source = list.reduce((n, s) => n + s.size, 0) * 8 / m.video.dur, bitrate = Math.round(Math.min(8e7, Math.max(source * 1.25, c.width * c.height * Math.min(fps, 60) * .13, 2e6)));
  const pixels = c.width * c.height * fps, level = pixels > 2.6e8 ? '34' : pixels > 1.3e8 || c.width * c.height > 2228224 ? '33' : '2a';
  let bad = null, avcC = null, w = 0, h = 0, enc = null, keyAt = -9, space = null, plain = null; const frames = [], ready = [];
  const dec = new VideoDecoder({ output: f => frames.push(f), error: e => { bad ??= e; } });
  const rest = () => new Promise(r => setTimeout(r, 1));
  const pump = async () => {
    if (bad) throw new Error(`映像を作れませんでした（${bad.message}）`); if (stop()) throw new Error('やめました。');
    while (ready.length) { const { data, t, key } = ready.shift(); await put(data, t, key); }
    const f = frames.shift(); if (!f) { await rest(); return; }
    try { await one(f); } finally { f.close(); }
  };
  let seg = null, gone = 0, buf = null; // 今つないでいる範囲と、できあがりでの始まり
  const one = async f => {
    const [a, b] = seg, t = f.timestamp / 1e6, until = t + (f.duration ? f.duration / 1e6 : 1 / fps); if (until <= a + .005 || t >= b - .005) return; // 端の一瞬だけのコマは入れない
    if (!enc) {
      w = f.visibleRect.width & ~1; h = f.visibleRect.height & ~1;
      enc = new VideoEncoder({ output(x, meta) { const u = new Uint8Array(x.byteLength); x.copyTo(u); if (meta?.decoderConfig?.description) { const y = meta.decoderConfig.description; avcC ??= new Uint8Array(y.buffer ? y.buffer.slice(y.byteOffset, y.byteOffset + y.byteLength) : y.slice(0)); space ??= meta.decoderConfig.colorSpace; } ready.push({ data: u, t: x.timestamp / 1e6, key: x.type === 'key' }); }, error: e => { bad ??= e; } });
      enc.configure({ codec: `avc1.6400${level}`, width: w, height: h, bitrate, framerate: fps, latencyMode: 'quality', avc: { format: 'avc' } });
    }
    const at = gone + Math.max(t, a) - a, key = at - keyAt >= 2; if (key) keyAt = at;
    // 色の面は半分の細かさなので、四角の端は2の倍数に広げる
    const areas = boxes.map(([x, y, bw, bh]) => { const x0 = Math.floor(x * w / 2) * 2, y0 = Math.floor(y * h / 2) * 2; return [x0, y0, Math.min(w, Math.ceil((x + bw) * w / 2) * 2) - x0, Math.min(h, Math.ceil((y + bh) * h / 2) * 2) - y0]; }).filter(r => r[2] >= 4 && r[3] >= 4);
    const stamp = Math.round(at * 1e6); let g;
    if (f.format === 'I420' || f.format === 'NV12') {
      const rect = { x: f.visibleRect.x, y: f.visibleRect.y, width: w, height: h }, n = f.allocationSize({ rect }); if (buf?.length !== n) buf = new Uint8Array(n);
      const planes = await f.copyTo(buf, { rect }), nv = f.format === 'NV12';
      for (const [x, y, bw, bh] of areas) {
        smear(buf, planes[0].offset, planes[0].stride, 1, x, y, bw, bh);
        for (const [p, k, s] of nv ? [[planes[1], 0, 2], [planes[1], 1, 2]] : [[planes[1], 0, 1], [planes[2], 0, 1]]) smear(buf, p.offset + k, p.stride, s, x / 2, y / 2, bw / 2, bh / 2);
      }
      g = new VideoFrame(buf, { format: f.format, codedWidth: w, codedHeight: h, timestamp: stamp, layout: planes, colorSpace: f.colorSpace });
    } else {
      // HDRなど、そのまま触れない形のコマは、普通の色の絵に描き直す
      plain ??= new OffscreenCanvas(w, h).getContext('2d', { alpha: false }); plain.imageSmoothingQuality = 'high'; plain.drawImage(f, 0, 0, w, h);
      for (const [x, y, bw, bh] of areas) {
        // 長い方で6マスまで縮めてから、引き伸ばす
        const big = Math.max(bw, bh), cw = Math.max(2, Math.round(6 * bw / big)), ch = Math.max(2, Math.round(6 * bh / big)); let from = plain.canvas, at = [x, y, bw, bh];
        for (const k of [8, 4, 2, 1]) { const c = new OffscreenCanvas(cw * k, ch * k), g2 = c.getContext('2d', { alpha: false }); g2.imageSmoothingQuality = 'high'; g2.drawImage(from, ...at, 0, 0, c.width, c.height); from = c; at = [0, 0, c.width, c.height]; }
        plain.drawImage(from, 0, 0, cw, ch, x, y, bw, bh);
      }
      g = new VideoFrame(plain.canvas, { timestamp: stamp });
    }
    enc.encode(g, { keyFrame: key }); g.close();
    tell(Math.min(1, at / span)); while (enc.encodeQueueSize > 6 && !bad) await rest();
  };
  try {
    for (const s of keep) {
      seg = s; dec.configure({ codec: c.codec, codedWidth: c.width, codedHeight: c.height, description: c.description, optimizeForLatency: false });
      // 残す範囲の頭より前の、一番近いキーから読み始める
      let from = 0, to = 0; list.forEach((x, i) => { if (x.key && x.t <= s[0] + 1e-4) from = i; if (x.t < s[1]) to = i + 1; });
      for (let i = from; i < to;) {
        let e = i, size = 0; while (e < to && size < 4 << 20) size += list[e++].size;
        const lo = Math.min(...list.slice(i, e).map(x => x.pos)), hi = Math.max(...list.slice(i, e).map(x => x.pos + x.size)), whole = hi - lo < 32 << 20 ? await m.f.read(lo, hi) : null;
        for (; i < e; i++) {
          const x = list[i], data = whole ? new Uint8Array(whole, x.pos - lo, x.size) : new Uint8Array(await m.f.read(x.pos, x.pos + x.size));
          dec.decode(new EncodedVideoChunk({ type: x.key ? 'key' : 'delta', timestamp: Math.round(x.t * 1e6), duration: Math.round(1e6 / fps), data })); while (dec.decodeQueueSize > 6 || frames.length > 3) await pump();
        }
      }
      let done = false; dec.flush().then(() => { done = true; }, e => { bad ??= e; }); while (!done || frames.length) await pump();
      gone += s[1] - s[0];
    }
    if (!enc) throw new Error('映像を作れませんでした。');
    let done = false; enc.flush().then(() => { done = true; }, e => { bad ??= e; }); while (!done || ready.length) await pump();
    if (!avcC) throw new Error('映像を作れませんでした。');
    return { avcC, width: w, height: h, color: plain ? colour(space) : c.color };
  } finally { for (const f of frames) f.close(); for (const x of [dec, enc]) if (x && x.state !== 'closed') x.close(); }
};
