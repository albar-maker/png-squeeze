// png-squeeze: a lossless PNG encoder that rewrites 1280x720 RGBA screenshots
// in as few bytes as it can.
//
// How it works, for every instance in /input/<id>/image.png:
//   1. Decode the PNG to RGBA (general decoder: chunks, inflate, unfilter).
//   2. Analyse the pixels: how many distinct colours, is it opaque, is it grey.
//   3. Try every representation the image allows and keep the smallest one
//      actually produced, by real deflate size, not by guess:
//        - palette (colour type 3 + tRNS) when at most 256 distinct colours,
//          in three entry orders (first seen, most frequent, by luminance)
//        - grey (type 0) when opaque and R == G == B everywhere
//        - grey+alpha (type 4) when R == G == B everywhere but not opaque
//        - RGB (type 2) when fully opaque, RGBA (type 6) otherwise
//      (Representations that hold the same pixels in strictly more bytes,
//      such as RGBA for an opaque image, are left out.) Each representation
//      is filtered two ways — row by row with the filter whose bytes have
//      the least signed sum, and with no filtering at all, which often wins
//      on flat areas because filtering breaks the long runs LZ77 matches
//      on — then deflated at zlib level 9. The winner is tried once more
//      with entropy-chosen filters, fixed Sub and Paeth filters, and the
//      filtered-data and run-length deflate strategies, and the smallest
//      file of all wins.
//   4. Write the winner as a PNG holding only IHDR, PLTE, tRNS, IDAT, IEND.
//
// Deterministic: no clock, no environment input, fixed candidate order, and
// a candidate only replaces the current best when strictly smaller.
// The output directory is only ever created, never removed: in the grader
// /output is a mount point owned by another user.
//
// Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const WIDTH = 1280;
const HEIGHT = 720;

/* ------------------------------------------------------------------ */
/* CRC-32 (ISO 3309, PNG's)                                            */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ------------------------------------------------------------------ */
/* PNG chunk writing                                                    */
/* ------------------------------------------------------------------ */

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8; // bit depth
  data[9] = colourType;
  return data;
}

/* ------------------------------------------------------------------ */
/* PNG decoding to RGBA                                                 */
/* ------------------------------------------------------------------ */

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG file's bytes to { width, height, rgba }. Throws on bad input. */
function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG file');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
      };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) throw new Error('bad colour type');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unsupported chunk ${type}`);
    }
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR or IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] +
          (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* Pixel analysis                                                       */
/* ------------------------------------------------------------------ */

/**
 * Scan the pixels once: count distinct RGBA colours (stopping above 256),
 * and note whether every pixel is opaque and whether R == G == B everywhere.
 * A fully transparent pixel's colour still counts: it must round-trip exactly.
 */
function analyse(rgba) {
  const seen = new Map();
  let opaque = true;
  let grey = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (seen.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!seen.has(key)) seen.set(key, seen.size);
    }
  }
  return { colourCount: seen.size, opaque, grey, paletteIndex: seen };
}

/* ------------------------------------------------------------------ */
/* Filtering                                                            */
/* ------------------------------------------------------------------ */

/**
 * Filter one row of `cur` (stride samples, pixel width bpp) against the row
 * above (`prev`, or null) with filter `type`, into `out`, and return the sum
 * of the filtered bytes read as signed values, absolute. Filtering and the
 * sum happen in one pass, so a row costs one walk per filter tried.
 */
function filterRowSum(type, cur, prev, bpp, out) {
  const n = cur.length;
  let sum = 0;
  if (type === 0) {
    for (let i = 0; i < n; i++) {
      const v = cur[i];
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (type === 1) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (type === 2) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const v =
        (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const v = (cur[i] - paeth(a, b, c)) & 0xff;
      out[i] = v;
      sum += v < 128 ? v : 256 - v;
    }
  }
  return sum;
}

/** Filter one row with a fixed type, no sum. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] =
        (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paeth(a, b, c)) & 0xff;
    }
  }
}

/**
 * Filter a whole image, each row with the filter whose bytes have the least
 * signed sum (the lower type wins a tie). Returns the filtered stream:
 * one filter byte, then the row's bytes, per row.
 */
function filterMinSum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestSum = Infinity;
    for (let t = 0; t < 5; t++) {
      const s = filterRowSum(t, cur, prev, bpp, trial[t]);
      if (s < bestSum) {
        bestSum = s;
        bestType = t;
      }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(trial[bestType], y * (stride + 1) + 1);
  }
  return raw;
}

/**
 * Filter a whole image, each row with the filter whose bytes carry the least
 * estimated entropy: for each filter type, count the filtered bytes into a
 * 256-bin histogram and score sum(count * log2(count / stride)). This is the
 * filter rule zopfli-style encoders use, and it tracks the deflated size
 * better than the signed sum on gradients and photo-like rows, where a few
 * large residuals cost less than many medium ones.
 */
function filterEntropy(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const hist = new Int32Array(256);
  const log2 = Math.log2;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      hist.fill(0);
      const row = trial[t];
      for (let i = 0; i < stride; i++) hist[row[i]]++;
      let cost = 0;
      for (let v = 0; v < 256; v++) {
        const c = hist[v];
        if (c !== 0) cost += c * log2(stride / c);
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(trial[bestType], y * (stride + 1) + 1);
  }
  return raw;
}

/**
 * Filter a whole image, each row with the filter whose bytes cost least
 * under a running global model: a 256-bin histogram of every filtered byte
 * emitted so far (Laplace-smoothed), scored as sum(-log2 P(byte)). Unlike
 * the per-row entropy rule, this learns the image's byte distribution as it
 * goes, so a byte that is common across rows (0 in flat areas, for one)
 * counts as cheap everywhere. The per-byte costs come from a 256-entry
 * table rebuilt once per row, so scoring a row is additions, not log calls.
 */
function filterAdaptive(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const hist = new Float64Array(256);
  const costTable = new Float64Array(256);
  const log2 = Math.log2;
  let total = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const denom = total + 256;
    for (let v = 0; v < 256; v++) costTable[v] = -log2((hist[v] + 1) / denom);
    let bestType = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const row = trial[t];
      let cost = 0;
      for (let i = 0; i < stride; i++) cost += costTable[row[i]];
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
      }
    }
    raw[y * (stride + 1)] = bestType;
    const chosen = trial[bestType];
    raw.set(chosen, y * (stride + 1) + 1);
    for (let i = 0; i < stride; i++) hist[chosen[i]]++;
    total += stride;
  }
  return raw;
}

/** Filter a whole image with one fixed filter type for every row. */
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Representations                                                      */
/* ------------------------------------------------------------------ */

/**
 * Build the sample stream for one representation of the RGBA image.
 * Returns { colourType, bpp, samples, palette, trns } where palette is the
 * PLTE bytes (type 3 only) and trns the tRNS bytes (type 3 only).
 * For a palette, `order` picks how entries are arranged: 'first' (first
 * appearance, scan order), 'freq' (most frequent first) or 'luma' (by
 * luminance, dark to light). The order changes the index values the filters
 * see, and a good order makes neighbouring similar colours close in index.
 */
function represent(rgba, width, height, mode, info, order = 'first') {
  const n = width * height;
  if (mode === 'palette') {
    // Arrange the palette entries in the requested order and remap indices.
    const entries = [...info.paletteIndex.entries()]; // [key, firstIndex]
    if (order === 'freq') {
      const freq = new Map();
      for (let i = 0; i < n; i++) {
        const key =
          (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
        freq.set(key, (freq.get(key) ?? 0) + 1);
      }
      entries.sort((a, b) => freq.get(b[0]) - freq.get(a[0]) || a[0] - b[0]);
    } else if (order === 'luma') {
      const luma = (key) =>
        0.299 * ((key >>> 24) & 0xff) +
        0.587 * ((key >>> 16) & 0xff) +
        0.114 * ((key >>> 8) & 0xff);
      entries.sort((a, b) => luma(a[0]) - luma(b[0]) || a[0] - b[0]);
    }
    const remap = new Map(entries.map(([key], idx) => [key, idx]));
    const samples = new Uint8Array(n);
    const palette = new Uint8Array(info.colourCount * 3);
    const alphas = new Uint8Array(info.colourCount);
    // NOTE: entries are [key, firstIndex] pairs, so the palette slot is the
    // entry's position in the (possibly reordered) array, not its old index.
    entries.forEach(([key], pos) => {
      palette[pos * 3] = (key >>> 24) & 0xff;
      palette[pos * 3 + 1] = (key >>> 16) & 0xff;
      palette[pos * 3 + 2] = (key >>> 8) & 0xff;
      alphas[pos] = key & 0xff;
    });
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      samples[i] = remap.get(key);
    }
    // tRNS may end at the last entry whose alpha is not 255.
    let trnsLen = info.colourCount;
    while (trnsLen > 0 && alphas[trnsLen - 1] === 255) trnsLen--;
    const trns = trnsLen > 0 ? alphas.subarray(0, trnsLen) : null;
    return { colourType: 3, bpp: 1, samples, palette, trns };
  }
  if (mode === 'grey') {
    const samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
    return { colourType: 0, bpp: 1, samples, palette: null, trns: null };
  }
  if (mode === 'greyAlpha') {
    const samples = new Uint8Array(n * 2);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 3];
    }
    return { colourType: 4, bpp: 2, samples, palette: null, trns: null };
  }
  if (mode === 'rgb') {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 1];
      samples[s + 2] = rgba[d + 2];
    }
    return { colourType: 2, bpp: 3, samples, palette: null, trns: null };
  }
  return { colourType: 6, bpp: 4, samples: rgba, palette: null, trns: null };
}

/** Assemble a PNG file from a representation and a deflated filtered stream. */
function assemble(width, height, rep, compressed) {
  const chunks = [['IHDR', ihdrOf(width, height, rep.colourType)]];
  if (rep.colourType === 3) {
    chunks.push(['PLTE', rep.palette]);
    if (rep.trns !== null) chunks.push(['tRNS', rep.trns]);
  }
  chunks.push(['IDAT', new Uint8Array(compressed)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Deflate at level 9 with the deepest window, under one strategy. */
function deflate(raw, strategy) {
  return deflateSync(raw, { level: 9, memLevel: 9, strategy });
}

/* ------------------------------------------------------------------ */
/* One image                                                            */
/* ------------------------------------------------------------------ */

/**
 * Encode one decoded image and return its smallest PNG. Candidates are
 * compared by their real file size; a strictly smaller file wins, so the
 * choice is deterministic.
 */
function encodeImage(image) {
  const { width, height, rgba } = image;
  const info = analyse(rgba);

  // Every representation this image allows, in a fixed order. Dominated ones
  // are left out: when the image is opaque, RGB holds the same pixels as
  // RGBA in 25% fewer bytes, and grey holds them in a third of RGB's; when
  // it is grey, grey+alpha holds the same pixels as RGBA in half the bytes.
  const modes = [];
  if (info.colourCount <= 256) modes.push('palette');
  if (info.grey && info.opaque) modes.push('grey');
  else if (info.grey) modes.push('greyAlpha');
  else if (info.opaque) modes.push('rgb');
  else modes.push('rgba');

  let best = null; // { bytes, rep, raw }
  for (const mode of modes) {
    // A palette is tried in three entry orders; the others have one order.
    const orders = mode === 'palette' ? ['first', 'freq', 'luma'] : ['first'];
    for (const order of orders) {
      const rep = represent(rgba, width, height, mode, info, order);
      // Two filterings per representation: the min-sum choice, and no
      // filtering at all. Flat areas and sharp edges often compress far
      // better unfiltered, because filtering breaks the long runs of equal
      // bytes that LZ77 matches on; the real file size decides.
      for (const raw of [
        filterMinSum(rep.samples, width, height, rep.bpp),
        filterFixed(rep.samples, width, height, rep.bpp, 0),
      ]) {
        const file = assemble(width, height, rep, deflate(raw, 0));
        if (best === null || file.length < best.bytes.length) {
          best = { bytes: file, rep, raw };
        }
      }
    }
  }

  // More shots at the winner's representation, each judged by real file
  // size: the entropy-chosen filters, the filtered-data and run-length
  // deflate strategies, and fixed Sub and Paeth filters. Different images
  // prefer different ones, and each shot costs one deflate.
  const { rep, raw } = best;
  const extraFilters = [
    filterAdaptive(rep.samples, width, height, rep.bpp),
    filterEntropy(rep.samples, width, height, rep.bpp),
    filterFixed(rep.samples, width, height, rep.bpp, 1),
    filterFixed(rep.samples, width, height, rep.bpp, 2),
    filterFixed(rep.samples, width, height, rep.bpp, 3),
    filterFixed(rep.samples, width, height, rep.bpp, 4),
  ];
  for (const candidate of extraFilters) {
    const file = assemble(width, height, rep, deflate(candidate, 0));
    if (file.length < best.bytes.length) best = { bytes: file, rep, raw: candidate };
  }
  for (const strategy of [1, 3]) {
    const file = assemble(width, height, rep, deflate(raw, strategy));
    if (file.length < best.bytes.length) best = { bytes: file, rep, raw };
  }

  if (process.env.PNG_SQUEEZE_DEBUG) {
    console.error(
      `modes=${modes.join(',')} colours=${info.colourCount} opaque=${info.opaque} grey=${info.grey} ` +
        `type=${best.rep.colourType} bytes=${best.bytes.length}`,
    );
  }
  return best.bytes;
}

/* ------------------------------------------------------------------ */
/* Driver                                                               */
/* ------------------------------------------------------------------ */

for (const id of readdirSync(INPUT).sort()) {
  const src = join(INPUT, id, 'image.png');
  const image = decodePng(new Uint8Array(readFileSync(src)));
  if (image.width !== WIDTH || image.height !== HEIGHT) {
    throw new Error(`${id}: expected ${WIDTH}x${HEIGHT}, got ${image.width}x${image.height}`);
  }
  const bytes = encodeImage(image);
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'image.png'), bytes);
}
