// png-squeeze-01: squeeze a set of 1280x720 RGBA screenshots into the smallest
// lossless PNGs. One run answers all eight instances in /input/<id>/image.png
// by writing /output/<id>/image.png for each. Every pixel's RGBA must decode
// exactly, transparent pixels included, so the encoder only ever re-writes
// the same pixels in a tighter form: a smaller colour type where the image
// allows it, a palette where it has few colours, and per-row filters chosen
// by weighing the real compressed size.
//
// How it wins bytes over a fixed-filter RGBA write:
//   - colour type reduction: grey images go to type 0 (or 4 with alpha),
//     opaque colour images to type 2, a single transparent colour to a
//     tRNS key instead of an alpha channel, and images with at most 256
//     colours to a palette (type 3) with its transparent entries first.
//   - filter search: for the channel form, one pass computes all five PNG
//     filters for every row and keeps eight candidate streams (five fixed
//     filters, minimum-sum, fewest-distinct-pairs, and a brute-force row
//     choice weighed by a real deflate of the row against the 32 KiB
//     before it). Candidates are ranked by a level-6 deflate; the best
//     one or two are re-compressed at level 9 with both the default and
//     the filtered strategy, and the smallest wins.
//   - everything is a fixed amount of work per image: no clock, no
//     environment reading, no randomness, so two runs write identical bytes.

import { readdirSync, readFileSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const WIDTH = 1280;
const HEIGHT = 720;
const BRUTE_LEVEL = 6;
const DICT_BYTES = 32768;

// ---------------------------------------------------------------- CRC-32

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG write

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter method
  d[12] = 0; // no interlace
  return d;
}

// ---------------------------------------------------------------- PNG read

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function unfilterRow(type, cur, prev, bpp) {
  const n = cur.length;
  if (type === 0) return;
  if (type === 1) {
    for (let i = bpp; i < n; i++) cur[i] = (cur[i] + cur[i - bpp]) & 0xff;
  } else if (type === 2) {
    if (prev) for (let i = 0; i < n; i++) cur[i] = (cur[i] + prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      cur[i] = (cur[i] + ((left + up) >> 1)) & 0xff;
    }
  } else if (type === 4) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      cur[i] = (cur[i] + paethPredictor(left, up, upLeft)) & 0xff;
    }
  } else {
    throw new Error('unknown filter ' + type);
  }
}

function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported bit depth or interlace');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('unsupported colour type ' + colourType);
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const total = idat.reduce((a, d) => a + d.length, 0);
  const stream = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    stream.set(d, off);
    off += d.length;
  }
  const raw = inflateSync(stream);
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const samples = new Uint8Array(width * height * bpp);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const cur = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    unfilterRow(filter, cur, prev, bpp);
    samples.set(cur, y * stride);
    prev = samples.subarray(y * stride, (y + 1) * stride);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (!plte) throw new Error('palette image without PLTE');
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = plte[idx * 3];
      rgba[d + 1] = plte[idx * 3 + 1];
      rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
    return;
  }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    if (!prev) {
      out.set(cur);
    } else {
      for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev ? prev[i] : 0;
      const upLeft = prev && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paethPredictor(left, up, upLeft)) & 0xff;
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const b = row[i];
    s += b < 128 ? b : 256 - b;
  }
  return s;
}

// ---------------------------------------------------------------- analysis

function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else {
        counts.set(key, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      colours.push({
        r: Math.floor(key / 16777216),
        g: Math.floor(key / 65536) % 256,
        b: Math.floor(key / 256) % 256,
        a: key % 256,
        count,
      });
    }
  }
  return { opaque, grey, colours };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is that exact value at alpha 0,
// and no opaque pixel shares the value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : rgba[d] * 65536 + rgba[d + 1] * 256 + rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : rgba[d] * 65536 + rgba[d + 1] * 256 + rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function rgbaCmp(a, b) {
  if (a.r !== b.r) return a.r - b.r;
  if (a.g !== b.g) return a.g - b.g;
  if (a.b !== b.b) return a.b - b.b;
  return a.a - b.a;
}

// A palette form: { plte, trns, indices }. Transparent entries first so
// tRNS stays short; the rest ordered by `order` ('count' or 'luminance'),
// ties broken by `tie`: 'lex' (red, green, blue, alpha) or 'word' (the
// little-endian word order: alpha, blue, green, red). Both are tried —
// which ties first can move the compressed size either way.
function paletteForm(rgba, colours, order, tie) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const word = (c) => c.a * 16777216 + c.b * 65536 + c.g * 256 + c.r;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    const tb = tie === 'word' ? word(x) - word(y) : rgbaCmp(x, y);
    if (order === 'luminance') return lum(x) - lum(y) || tb;
    return y.count - x.count || tb;
  });
  const index = new Map(entries.map((c, i) => [c.r * 16777216 + c.g * 65536 + c.b * 256 + c.a, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3]);
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- encoding

const chunkOverhead = (plte, trns) => (plte ? 12 + plte.length : 0) + (trns ? 12 + trns.length : 0);

// Filtered data for a samples buffer with every row unfiltered.
function unfilteredData(samples, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    out[y * (stride + 1)] = 0;
    out.set(samples.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return out;
}

// The channel form's candidate streams: five fixed filters, minimum-sum,
// fewest-distinct-pairs, and brute force weighed by a real level-6 deflate
// of each row against the 32 KiB before it. One pass computes all five
// filters per row and fills every candidate at once.
function channelCandidates(samples, width, height, bpp) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const names = ['f0', 'f1', 'f2', 'f3', 'f4', 'minsum', 'pairs', 'brute'];
  const data = names.map(() => new Uint8Array(height * rowLen));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    const at = y * rowLen;
    for (let t = 0; t < 5; t++) {
      data[t][at] = t;
      data[t].set(trial[t], at + 1);
    }
    let bestSum = Infinity;
    let sumType = 0;
    let bestPairs = Infinity;
    let pairsType = 0;
    let bestBrute = Infinity;
    let bruteType = 0;
    const dict = data[7].subarray(Math.max(0, at - DICT_BYTES), at);
    for (let t = 0; t < 5; t++) {
      const s = signedSum(trial[t]);
      if (s < bestSum) {
        bestSum = s;
        sumType = t;
      }
      stamp++;
      let pairs = 0;
      const row = trial[t];
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (seen[pair] !== stamp) {
          seen[pair] = stamp;
          pairs++;
        }
      }
      if (pairs < bestPairs) {
        bestPairs = pairs;
        pairsType = t;
      }
      const cost =
        dict.length === 0
          ? deflateSync(trial[t], { level: BRUTE_LEVEL, memLevel: 9 }).length
          : deflateSync(trial[t], { level: BRUTE_LEVEL, memLevel: 9, dictionary: dict }).length;
      if (cost < bestBrute) {
        bestBrute = cost;
        bruteType = t;
      }
    }
    for (const [slot, type] of [[5, sumType], [6, pairsType], [7, bruteType]]) {
      data[slot][at] = type;
      data[slot].set(trial[type], at + 1);
    }
  }
  return names.map((name, i) => ({ name, data: data[i] }));
}

function encodeImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const candidates = [];

  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      for (const tie of ['lex', 'word']) {
        const p = paletteForm(rgba, colours, order, tie);
        candidates.push({
          colourType: 3,
          plte: p.plte,
          trns: p.trns,
          data: unfilteredData(p.indices, width, height, 1),
        });
      }
    }
  }

  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const samples = samplesOf(rgba, ct);
  for (const c of channelCandidates(samples, width, height, bpp)) {
    candidates.push({ colourType: ct, plte: null, trns, data: c.data });
  }

  // Rank by a level-6 deflate; re-compress at level 9 every candidate
  // within 2% of the best (at most three), since level 9 can flip a
  // close order.
  const ranked = candidates
    .map((c) => ({
      ...c,
      size: deflateSync(c.data, { level: 6, memLevel: 9 }).length + chunkOverhead(c.plte, c.trns),
    }))
    .sort((a, b) => a.size - b.size);
  const finalists = ranked.filter((c) => c.size <= ranked[0].size * 1.02).slice(0, 4);

  let best = null;
  for (const c of finalists) {
    for (const strategy of [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED]) {
      const zlib = deflateSync(c.data, { level: 9, memLevel: 9, strategy });
      const size = zlib.length + chunkOverhead(c.plte, c.trns);
      if (best === null || size < best.size) best = { ...c, zlib, size };
    }
  }

  const chunks = [['IHDR', ihdrOf(width, height, best.colourType)]];
  if (best.plte !== null) chunks.push(['PLTE', best.plte]);
  if (best.trns !== null) chunks.push(['tRNS', best.trns]);
  chunks.push(['IDAT', new Uint8Array(best.zlib)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT).sort()) {
  const inPath = join(INPUT, id, 'image.png');
  const outDir = join(OUTPUT, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const image = decodePng(new Uint8Array(readFileSync(inPath)));
    writeFileSync(outPath, encodeImage(image.rgba, image.width, image.height));
  } catch {
    // Never leave an instance unanswered when the input itself is a valid
    // PNG: fall back to the stored copy, which is exact at 0 points.
    try {
      copyFileSync(inPath, outPath);
    } catch {
      // Nothing to write; the instance stays unanswered.
    }
  }
}
