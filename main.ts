// png-squeeze v3: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Strategy (all in this one file, Node built-ins only, deterministic, no clock):
//  1. Decode the stored input PNG (inflate + unfilter).
//  2. Screen candidate forms the way the kit's own scale compressor does, and
//     keep the smallest total (IDAT + PLTE/tRNS chunk overhead):
//       - palette (at most 256 distinct RGBA colours), tried in count order and
//         in luminance order, transparent entries first so tRNS stays short;
//       - grey (type 0) / grey+alpha (type 4) when every pixel is grey;
//       - RGB (type 2) / RGBA (type 6) otherwise; when every non-opaque pixel
//         is one fully transparent value no opaque pixel uses, the alpha
//         channel is dropped for a tRNS key instead.
//     A non-grey palette image is not also tried as RGB/RGBA (a palette holds
//     it in a third of the bytes or less); a grey image is tried both ways.
//  3. Per form, build nine filtered variants — one fixed filter per row
//     (None/Sub/Up/Average/Paeth), three per-row choices (smallest sum of
//     absolute signed bytes, smallest zero-order entropy, fewest distinct
//     neighbouring byte pairs) and brute force (per row, the filter whose row
//     deflates smallest with the previous 32 KiB as dictionary) — screen
//     each with zlib level 6, re-deflate the best two at level 9 (default +
//     filtered strategy), keep the smallest. Fixed-filter variants matter:
//     on these screenshots an unfiltered row often deflates smaller than any
//     filtered one, which no per-row proxy ever picks.
//  4. Write only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8, not
//     interlaced — exactly what the contest's checker accepts.
//
// Usage (as the grader runs it): node /bot/main.ts   (reads /input, writes /output)
// Local: MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts

import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---- CRC32 (PNG chunk checksums) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(type, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// ---- PNG decode (bit depth 8, colour types 0/2/3/4/6, non-interlaced) ----
const BPP_OF = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0x89 || bytes[1] !== 0x50) throw new Error('not a PNG');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  let plte = null, trns = null;
  while (off + 8 <= bytes.length) {
    const len = (bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3];
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const bpp = BPP_OF[colorType];
  const rowBytes = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(rowBytes);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + rowBytes);
    p += rowBytes;
    const cur = new Uint8Array(rowBytes);
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) {
        const pa = a + b - c;
        const paA = Math.abs(pa - a), paB = Math.abs(pa - b), paC = Math.abs(pa - c);
        const pr = (paA <= paB && paA <= paC) ? a : (paB <= paC ? b : c);
        v = (v + pr) & 0xff;
      }
      cur[x] = v;
    }
    prev.set(cur);
    const o = y * width * 4;
    if (colorType === 6) {
      rgba.set(cur, o);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        rgba[o + x * 4] = cur[x * 3];
        rgba[o + x * 4 + 1] = cur[x * 3 + 1];
        rgba[o + x * 4 + 2] = cur[x * 3 + 2];
        rgba[o + x * 4 + 3] = 255;
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const g = cur[x];
        rgba[o + x * 4] = g; rgba[o + x * 4 + 1] = g; rgba[o + x * 4 + 2] = g; rgba[o + x * 4 + 3] = 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const g = cur[x * 2];
        rgba[o + x * 4] = g; rgba[o + x * 4 + 1] = g; rgba[o + x * 4 + 2] = g; rgba[o + x * 4 + 3] = cur[x * 2 + 1];
      }
    } else if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        const i = cur[x];
        rgba[o + x * 4] = plte[i * 3];
        rgba[o + x * 4 + 1] = plte[i * 3 + 1];
        rgba[o + x * 4 + 2] = plte[i * 3 + 2];
        rgba[o + x * 4 + 3] = trns && i < trns.length ? trns[i] : 255;
      }
    }
  }
  return { width, height, rgba };
}

// ---- Filters ----
function filterRow(src, prev, bpp, f, dst) {
  const n = src.length;
  if (f === 0) { dst.set(src); return; }
  if (f === 1) {
    for (let x = 0; x < n; x++) dst[x] = (src[x] - (x >= bpp ? src[x - bpp] : 0)) & 0xff;
    return;
  }
  if (f === 2) {
    for (let x = 0; x < n; x++) dst[x] = (src[x] - prev[x]) & 0xff;
    return;
  }
  if (f === 3) {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? src[x - bpp] : 0;
      dst[x] = (src[x] - ((a + prev[x]) >> 1)) & 0xff;
    }
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? src[x - bpp] : 0;
    const b = prev[x];
    const c = x >= bpp ? prev[x - bpp] : 0;
    const pa = a + b - c;
    const paA = Math.abs(pa - a), paB = Math.abs(pa - b), paC = Math.abs(pa - c);
    const pr = (paA <= paB && paA <= paC) ? a : (paB <= paC ? b : c);
    dst[x] = (src[x] - pr) & 0xff;
  }
}
// Sum of absolute values of filtered bytes interpreted as signed (-128..127).
function sad(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
// Zero-order entropy estimate (bits): n*log2(n) - sum c*log2(c).
const HIST = new Uint32Array(256);
const LOG2 = new Float64Array(8193);
for (let i = 2; i <= 8192; i++) LOG2[i] = Math.log2(i);
function entropyBits(buf) {
  HIST.fill(0);
  for (let i = 0; i < buf.length; i++) HIST[buf[i]]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    const c = HIST[i];
    if (c > 1) sum += c * LOG2[c];
  }
  return buf.length * LOG2[Math.min(buf.length, 8192)] - sum;
}
// Fewest distinct neighbouring byte pairs in the filtered row.
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(buf) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < buf.length; i++) {
    const pair = (buf[i - 1] << 8) | buf[i];
    if (PAIR_SEEN[pair] !== stamp) { PAIR_SEEN[pair] = stamp; n++; }
  }
  return n;
}

// ---- Encode one form ----
// samples: raw pixel bytes in the form's format (bpp bytes/px). Returns the
// smallest PNG (bytes) among the screened filter variants, with its IDAT.
function encodeForm(samples, width, height, colorType, bpp, plte, trns) {
  const rowBytes = width * bpp;
  const prev = new Uint8Array(rowBytes);
  // Nine variants: fixed filter 0..4, per-row SAD / entropy / pairs, and
  // brute force (per row, the filter whose row deflates smallest with the
  // previous 32 KiB as dictionary, as the kit's reference screens it).
  const variants = [];
  for (let v = 0; v < 9; v++) variants.push(new Uint8Array((rowBytes + 1) * height));
  const VARIANT_NAMES = ['none', 'sub', 'up', 'avg', 'paeth', 'sad', 'ent', 'pairs', 'brute'];
  const filt = [];
  for (let f = 0; f < 5; f++) filt.push(new Uint8Array(rowBytes));
  const trialBuf = new Uint8Array(rowBytes + 1);
  const pos = new Array(9).fill(0);
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    let sadF = 0, sadBest = Infinity;
    let entF = 0, entBest = Infinity;
    let pairsF = 0, pairsBest = Infinity;
    for (let f = 0; f <= 4; f++) {
      filterRow(row, prev, bpp, f, filt[f]);
      const v = variants[f];
      const at = pos[f]++;
      v[at] = f;
      v.set(filt[f], at + 1);
      pos[f] += rowBytes;
      const s = sad(filt[f]);
      if (s < sadBest) { sadBest = s; sadF = f; }
      const e = entropyBits(filt[f]);
      if (e < entBest) { entBest = e; entF = f; }
      const pr = pairsOf(filt[f]);
      if (pr < pairsBest) { pairsBest = pr; pairsF = f; }
    }
    for (let k = 0; k < 3; k++) {
      const f = k === 0 ? sadF : k === 1 ? entF : pairsF;
      const v = variants[5 + k];
      const at = pos[5 + k]++;
      v[at] = f;
      v.set(filt[f], at + 1);
      pos[5 + k] += rowBytes;
    }
    // Brute force: the filter whose row (filter byte + filtered bytes)
    // deflates smallest at level 4 with the previous 32 KiB as dictionary.
    let bruteF = 0, bruteBest = Infinity;
    const bpos = pos[8];
    const before = variants[8].subarray(Math.max(0, bpos - 32768), bpos);
    for (let f = 0; f <= 4; f++) {
      trialBuf[0] = f;
      trialBuf.set(filt[f], 1);
      const d = deflateSync(trialBuf, before.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: before });
      if (d.length < bruteBest) { bruteBest = d.length; bruteF = f; }
    }
    {
      const v = variants[8];
      const at = pos[8]++;
      v[at] = bruteF;
      v.set(filt[bruteF], at + 1);
      pos[8] += rowBytes;
    }
    prev.set(row);
  }

  // Screen at level 6, re-deflate the best two at level 9 (both strategies).
  const scored = variants.map((data, i) => ({ i, len: deflateSync(data, { level: 6 }).length }));
  scored.sort((a, b) => a.len - b.len);
  let bestDeflated = null;
  let bestName = '';
  let bestVariant = -1;
  for (const { i } of scored.slice(0, 2)) {
    for (const strategy of [0, 1]) {
      const d = deflateSync(variants[i], { level: 9, strategy });
      if (!bestDeflated || d.length < bestDeflated.length) {
        bestDeflated = d;
        bestName = `${VARIANT_NAMES[i]}:s${strategy}`;
        bestVariant = i;
      }
    }
  }
  if (process.env.PNG_DEBUG) {
    console.error(`  form ct=${colorType} bpp=${bpp} winner=${bestName} idat=${bestDeflated.length} (l6: ${scored.map((s) => VARIANT_NAMES[s.i] + '=' + s.len).join(' ')})`);
  }

  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk(new Uint8Array([0x49, 0x48, 0x44, 0x52]), ihdr),
  ];
  if (plte) parts.push(chunk(new Uint8Array([0x50, 0x4c, 0x54, 0x45]), plte));
  if (trns) parts.push(chunk(new Uint8Array([0x74, 0x52, 0x4e, 0x53]), trns));
  parts.push(chunk(new Uint8Array([0x49, 0x44, 0x41, 0x54]), new Uint8Array(bestDeflated)));
  parts.push(chunk(new Uint8Array([0x49, 0x45, 0x4e, 0x44]), new Uint8Array(0)));
  return concat(parts);
}

// ---- Forms ----
// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function compressImage(rgba, width, height) {
  const n = width * height;
  const counts = new Map();
  let grey = true, opaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (counts.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const palette = counts.size <= 256;
  if (process.env.PNG_DEBUG) console.error(`analyse: unique=${counts.size} grey=${grey} opaque=${opaque}`);

  const forms = [];
  if (palette) {
    // Palette in count order and in luminance order; transparent entries
    // first so tRNS covers only the leading entries.
    const cols = [...counts.entries()].map(([k, c]) => ({
      word: k,
      rgba: [(k >>> 24) & 0xff, (k >>> 16) & 0xff, (k >>> 8) & 0xff, k & 0xff],
      count: c,
    }));
    for (const order of ['count', 'luminance']) {
      const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
      const entries = [...cols].sort((x, y) => {
        const ta = x.rgba[3] === 255 ? 1 : 0;
        const tb = y.rgba[3] === 255 ? 1 : 0;
        if (ta !== tb) return ta - tb;
        if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
        if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
        return y.count - x.count || x.word - y.word;
      });
      const index = new Map(entries.map((c, i) => [c.word, i]));
      const pixels = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
        pixels[i] = index.get(key);
      }
      const plte = new Uint8Array(entries.length * 3);
      let transparent = 0;
      entries.forEach((c, i) => {
        plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
        if (c.rgba[3] !== 255) transparent = i + 1;
      });
      const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
      forms.push({ colorType: 3, bpp: 1, samples: pixels, plte, trns });
    }
    if (!grey) {
      // A non-grey palette image is not also tried as RGB/RGBA.
      let best = null;
      for (const f of forms) {
        const png = encodeForm(f.samples, width, height, f.colorType, f.bpp, f.plte, f.trns);
        if (!best || png.length < best.length) best = png;
      }
      return best;
    }
  }

  // Channel form (grey or colour), dropping the alpha channel for a tRNS
  // key when the image allows it.
  const key = opaque ? null : transparentKey(rgba, grey);
  let colorType, trns = null;
  if (grey) {
    colorType = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colorType = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  const samples = new Uint8Array(n * bpp);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += bpp) {
    if (colorType === 0) samples[s] = rgba[d];
    else if (colorType === 4) { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 3]; }
    else if (colorType === 2) { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2]; }
    else { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2]; samples[s + 3] = rgba[d + 3]; }
  }
  forms.push({ colorType, bpp, samples, plte: null, trns });

  let best = null;
  for (const f of forms) {
    const png = encodeForm(f.samples, width, height, f.colorType, f.bpp, f.plte, f.trns);
    if (!best || png.length < best.length) best = png;
  }
  return best;
}

// ---- Main ----
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const out = compressImage(rgba, width, height);
  if (process.env.PNG_DEBUG) console.error(`${id}: ${width}x${height} -> ${out.length} bytes`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
