// SPDX-License-Identifier: MIT
// Deterministic lossless screenshot recompressor; only Node built-ins are used.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync } from 'node:zlib';

const crcTable = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  crcTable[i] = c >>> 0;
}
function chunk(type, data) {
  const b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length, 0); b.write(type, 4, 4, 'ascii'); b.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < b.length - 4; i++) c = crcTable[(c ^ b[i]) & 255] ^ (c >>> 8);
  b.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length - 4);
  return b;
}
function paeth(a, b, c) {
  const p = a + b - c, x = Math.abs(p - a), y = Math.abs(p - b), z = Math.abs(p - c);
  return x <= y && x <= z ? a : y <= z ? b : c;
}
function decode(bytes) {
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (bytes[24] !== 8 || bytes[25] !== 6 || bytes[28] !== 0) throw new Error('Expected noninterlaced 8-bit RGBA input');
  const blocks = [];
  for (let at = 8; at < bytes.length;) {
    const n = bytes.readUInt32BE(at), type = bytes.toString('ascii', at + 4, at + 8);
    if (type === 'IDAT') blocks.push(bytes.subarray(at + 8, at + 8 + n));
    at += n + 12;
  }
  const raw = inflateSync(Buffer.concat(blocks)), stride = width * 4;
  if (raw.length !== (stride + 1) * height) throw new Error('Invalid input size');
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1), dst = y * stride, t = raw[src];
    if (t > 4) throw new Error('Invalid input filter');
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? pixels[dst + x - 4] : 0;
      const b = y ? pixels[dst + x - stride] : 0;
      const c = y && x >= 4 ? pixels[dst + x - stride - 4] : 0;
      const p = t === 0 ? 0 : t === 1 ? a : t === 2 ? b : t === 3 ? (a + b) >>> 1 : paeth(a, b, c);
      pixels[dst + x] = raw[src + 1 + x] + p;
    }
  }
  return { width, height, pixels };
}
function describe(pixels) {
  let opaque = true, grey = true, many = false, key = -1, keyed = true;
  const colours = new Map();
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2], a = pixels[i + 3];
    if (a !== 255) {
      opaque = false;
      const rgb = (r << 16) | (g << 8) | b;
      if (a !== 0 || (key !== -1 && key !== rgb)) keyed = false;
      key = rgb;
    }
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = pixels.readUInt32LE(i);
      if (!colours.has(word) && colours.size === 256) many = true;
      else colours.set(word, (colours.get(word) ?? 0) + 1);
    }
  }
  if (keyed && !opaque) {
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] === 255 && (((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]) === key)) { keyed = false; break; }
    }
  }
  return { opaque, grey, colours: many ? null : colours, key: !opaque && keyed ? key : null };
}
function representations(pixels) {
  const info = describe(pixels), forms = [], count = pixels.length / 4;
  if (info.colours) {
    const original = [...info.colours].map(([word, count]) => ({word, count, r: word & 255, g: (word >>> 8) & 255, b: (word >>> 16) & 255, a: word >>> 24}));
    for (const order of ['frequency', 'luminance']) {
      const entries = original.slice().sort((x, y) => (x.a !== 255 ? 0 : 1) - (y.a !== 255 ? 0 : 1) || (order === 'frequency' ? y.count - x.count : (299 * x.r + 587 * x.g + 114 * x.b) - (299 * y.r + 587 * y.g + 114 * y.b)) || x.word - y.word);
      const palette = Buffer.alloc(entries.length * 3), alpha = Buffer.alloc(entries.length), map = new Map();
      let nAlpha = 0;
      entries.forEach((e, j) => { palette.set([e.r,e.g,e.b], j * 3); alpha[j] = e.a; if (e.a !== 255) nAlpha = j + 1; map.set(e.word,j); });
      const samples = Buffer.alloc(count);
      for (let i = 0; i < count; i++) samples[i] = map.get(pixels.readUInt32LE(i * 4));
      forms.push({ ct: 3, bpp: 1, samples, palette, trns: nAlpha ? alpha.subarray(0, nAlpha) : null });
    }
    // For non-grey images with <=256 colours, spend the fixed work budget on indices
    // rather than repeating all searches on three/four-channel samples.
    if (!info.grey) return forms;
  }
  const ct = info.grey ? (info.opaque || info.key !== null ? 0 : 4) : (info.opaque || info.key !== null ? 2 : 6);
  const bpp = {0:1,2:3,4:2,6:4}[ct], samples = Buffer.alloc(count * bpp);
  for (let p = 0, d = 0; p < pixels.length; p += 4) {
    samples[d++] = pixels[p];
    if (ct === 2 || ct === 6) { samples[d++] = pixels[p + 1]; samples[d++] = pixels[p + 2]; }
    if (ct === 4 || ct === 6) samples[d++] = pixels[p + 3];
  }
  let trns = null;
  if (info.key !== null) {
    trns = Buffer.alloc(info.grey ? 2 : 6);
    if (info.grey) trns.writeUInt16BE(info.key & 255);
    else { trns.writeUInt16BE(info.key >>> 16,0); trns.writeUInt16BE((info.key >>> 8) & 255,2); trns.writeUInt16BE(info.key & 255,4); }
  }
  forms.push({ct,bpp,samples,palette:null,trns});
  return forms;
}
function filterBuffers(form, width, height) {
  const stride = width * form.bpp, length = (stride + 1) * height;
  const fixed = Array.from({length:5}, () => Buffer.alloc(length));
  const minsum = Buffer.alloc(length), pairs = Buffer.alloc(length), seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const offset = y * (stride + 1), at = y * stride;
    const sums = [0,0,0,0,0], distinct = [0,0,0,0,0];
    for (let t = 0; t < 5; t++) fixed[t][offset] = t;
    for (let x = 0; x < stride; x++) {
      const v = form.samples[at + x], a = x >= form.bpp ? form.samples[at + x - form.bpp] : 0;
      const b = y ? form.samples[at + x - stride] : 0;
      const c = y && x >= form.bpp ? form.samples[at + x - stride - form.bpp] : 0;
      const values = [v,(v-a)&255,(v-b)&255,(v-((a+b)>>>1))&255,(v-paeth(a,b,c))&255];
      for (let t = 0; t < 5; t++) { const z = values[t]; fixed[t][offset + 1 + x] = z; sums[t] += Math.min(z,256-z); }
    }
    for (let t = 0; t < 5; t++) {
      ++stamp;
      for (let x = 1; x < stride; x++) {
        const p = (fixed[t][offset + x] << 8) | fixed[t][offset + x + 1];
        if (seen[p] !== stamp) { seen[p] = stamp; distinct[t]++; }
      }
    }
    let s = 0, p = 0;
    for (let t = 1; t < 5; t++) { if (sums[t] < sums[s]) s = t; if (distinct[t] < distinct[p]) p = t; }
    fixed[s].copy(minsum, offset, offset, offset + stride + 1);
    fixed[p].copy(pairs, offset, offset, offset + stride + 1);
  }
  // Greedy local compression measures actual LZ matches rather than just byte magnitude.
  // The work count and tie order are fixed: no elapsed-time-dependent decisions.
  const greedy = Buffer.alloc(length);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1), end = start + stride + 1;
    const dictionary = greedy.subarray(Math.max(0,start - 32768),start);
    let winner = 0, cost = Infinity;
    for (let t = 0; t < 5; t++) {
      const size = deflateSync(fixed[t].subarray(start,end),{level:4,memLevel:8,dictionary}).length;
      if (size < cost) { cost = size; winner = t; }
    }
    fixed[winner].copy(greedy,start,start,end);
  }
  return [...fixed,minsum,pairs,greedy];
}
function encode(image) {
  let best = null;
  for (const form of representations(image.pixels)) {
    const finalists = [];
    const extra = (form.palette ? form.palette.length + 12 : 0) + (form.trns ? form.trns.length + 12 : 0);
    for (const raw of filterBuffers(form,image.width,image.height)) {
      const idat = deflateSync(raw,{level:9,memLevel:8,strategy:0});
      finalists.push({raw,idat});
      if (best === null || idat.length + extra < best.weight) best = {form,idat,raw,weight:idat.length+extra};
    }
    // Retune the best two row plans: memLevel and Z_FILTERED change the match parser.
    finalists.sort((a,b) => a.idat.length-b.idat.length);
    for (const {raw} of finalists.slice(0,2)) {
      for (const [memLevel,strategy] of [[9,0],[8,1],[9,1]]) {
        const idat = deflateSync(raw,{level:9,memLevel,strategy});
        if (idat.length + extra < best.weight) best = {form,idat,raw,weight:idat.length+extra};
      }
    }
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(image.width,0); header.writeUInt32BE(image.height,4); header[8] = 8; header[9] = best.form.ct;
  const parts = [Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header)];
  if (best.form.palette) parts.push(chunk('PLTE',best.form.palette));
  if (best.form.trns) parts.push(chunk('tRNS',best.form.trns));
  parts.push(chunk('IDAT',best.idat),chunk('IEND',Buffer.alloc(0)));
  return Buffer.concat(parts);
}
const input = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(input).sort()) {
  if (!statSync(join(input,id)).isDirectory()) continue;
  const image = decode(readFileSync(join(input,id,'image.png')));
  const compressed = encode(image);
  mkdirSync(join(output,id),{recursive:true});
  writeFileSync(join(output,id,'image.png'),compressed);
}
