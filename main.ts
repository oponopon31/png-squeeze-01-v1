// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Strategy (all in this one file, Node built-ins only, deterministic, no clock):
//  1. Decode the stored input PNG (inflate + unfilter).
//  2. Pick the smallest exact colour type: palette (<=256 distinct RGBA colours,
//     with tRNS when any alpha < 255), grey (R=G=B), grey+alpha, RGB (opaque) or RGBA.
//  3. Per row, choose the PNG filter (None/Sub/Up/Average/Paeth) with the smallest
//     sum of absolute signed filtered bytes; also build an all-Paeth variant.
//  4. Deflate each variant with zlib level 9 (default + filtered strategy) and
//     keep the smallest output. Write IHDR/PLTE/tRNS/IDAT/IEND only.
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
    // Expand to RGBA.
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
// Filter one row (src = raw pixel bytes, bpp bytes per pixel) with filter f into dst.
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
  // Paeth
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
// Zero-order entropy estimate (bits) of filtered bytes, via a 256-bin histogram.
// entropy = n*log2(n) - sum c*log2(c); log2(c) precomputed for c up to 8192.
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

// ---- Encode one image ----
// pixels: Uint8Array of raw pixel bytes in the chosen format (bpp bytes/px), w x h.
// Returns the full PNG bytes.
function encodePng(pixels, width, height, colorType, bpp, plte, trns) {
  const rowBytes = width * bpp;
  const tmp = new Uint8Array(rowBytes);
  const prev = new Uint8Array(rowBytes);

  // Build three filtered variants: per-row SAD-best, per-row entropy-best, all-Paeth.
  const best = new Uint8Array((rowBytes + 1) * height);
  const ent = new Uint8Array((rowBytes + 1) * height);
  const paeth = new Uint8Array((rowBytes + 1) * height);
  const cand = new Uint8Array(rowBytes);
  let bp = 0, ep = 0, pp = 0;
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * rowBytes, (y + 1) * rowBytes);
    // Paeth variant.
    paeth[pp++] = 4;
    filterRow(row, prev, bpp, 4, paeth.subarray(pp, pp + rowBytes));
    pp += rowBytes;
    // SAD-best and entropy-best variants.
    let bestF = 0, bestS = Infinity, entF = 0, entE = Infinity;
    for (let f = 0; f <= 4; f++) {
      filterRow(row, prev, bpp, f, cand);
      const s = sad(cand);
      if (s < bestS) { bestS = s; bestF = f; tmp.set(cand); }
      const e = entropyBits(cand);
      if (e < entE) { entE = e; entF = f; }
    }
    best[bp++] = bestF;
    best.set(tmp, bp);
    bp += rowBytes;
    ent[ep++] = entF;
    filterRow(row, prev, bpp, entF, ent.subarray(ep, ep + rowBytes));
    ep += rowBytes;
    prev.set(row);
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

  // Deflate the variants, keep the smallest. Both strategies for each variant:
  // the filtered strategy wins often enough to pay for the extra passes.
  let bestDeflated = null;
  let bestVariant = -1, bestStrategy = -1;
  const variants = [best, ent, paeth];
  for (let vi = 0; vi < variants.length; vi++) {
    for (const strategy of [0, 1]) {
      const d = deflateSync(variants[vi], { level: 9, strategy });
      if (!bestDeflated || d.length < bestDeflated.length) {
        bestDeflated = d; bestVariant = vi; bestStrategy = strategy;
      }
    }
  }
  if (process.env.PNG_DEBUG) {
    console.error(`encode: type=${colorType} bpp=${bpp} variant=${bestVariant} strategy=${bestStrategy} bytes=${bestDeflated.length}`);
  }
  parts.push(chunk(new Uint8Array([0x49, 0x44, 0x41, 0x54]), new Uint8Array(bestDeflated)));
  parts.push(chunk(new Uint8Array([0x49, 0x45, 0x4e, 0x44]), new Uint8Array(0)));
  return concat(parts);
}

function compressImage(rgba, width, height) {
  const n = width * height;
  // Analyse: unique colours, grey?, opaque?
  const seen = new Map();
  let grey = true, opaque = true;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (seen.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) seen.set(key, 1);
    }
  }
  if (process.env.PNG_DEBUG) console.error(`analyse: unique=${seen.size} grey=${grey} opaque=${opaque}`);

  if (seen.size <= 256) {
    // Palette. Order by luminance so neighbouring indices track brightness.
    const cols = [...seen.keys()].map((k) => [
      (k >>> 24) & 0xff, (k >>> 16) & 0xff, (k >>> 8) & 0xff, k & 0xff,
    ]);
    cols.sort((p, q) => {
      const lp = 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2];
      const lq = 0.299 * q[0] + 0.587 * q[1] + 0.114 * q[2];
      return lp - lq || p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || p[3] - q[3];
    });
    const index = new Map();
    cols.forEach((c, i) => index.set((c[0] << 24) | (c[1] << 16) | (c[2] << 8) | c[3], i));
    const pixels = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      pixels[i] = index.get(key);
    }
    const plte = new Uint8Array(cols.length * 3);
    const trns = new Uint8Array(cols.length);
    let needTrns = false;
    cols.forEach((c, i) => {
      plte[i * 3] = c[0]; plte[i * 3 + 1] = c[1]; plte[i * 3 + 2] = c[2];
      trns[i] = c[3];
      if (c[3] !== 255) needTrns = true;
    });
    return encodePng(pixels, width, height, 3, 1, plte, needTrns ? trns : null);
  }
  if (grey) {
    if (opaque) {
      const pixels = new Uint8Array(n);
      for (let i = 0; i < n; i++) pixels[i] = rgba[i * 4];
      return encodePng(pixels, width, height, 0, 1, null, null);
    }
    const pixels = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) { pixels[i * 2] = rgba[i * 4]; pixels[i * 2 + 1] = rgba[i * 4 + 3]; }
    return encodePng(pixels, width, height, 4, 2, null, null);
  }
  if (opaque) {
    const pixels = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      pixels[i * 3] = rgba[i * 4];
      pixels[i * 3 + 1] = rgba[i * 4 + 1];
      pixels[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return encodePng(pixels, width, height, 2, 3, null, null);
  }
  return encodePng(rgba, width, height, 6, 4, null, null);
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
