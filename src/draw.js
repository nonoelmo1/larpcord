// A very small drawing board: outlines in, PNG out. No canvas, no browser, no dependencies.
import fs from 'node:fs';
import zlib from 'node:zlib';

const TYPE = JSON.parse(fs.readFileSync(new URL('./art/type.json', import.meta.url), 'utf8'));
const STAND_INS = { 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'ı': 'i', '→': '-', '‑': '-', ' ': ' ', ' ': ' ', '−': '–' };

/** Maps text to characters we have outlines for. Emoji and other exotics are left out. */
function letters(style, text) {
  const { glyphs } = TYPE[style];
  const out = [];
  for (const c of text) {
    const known = [c, STAND_INS[c], c.normalize('NFKD')[0]].find((x) => x && Object.hasOwn(glyphs, x));
    if (known) out.push(known);
  }
  return out;
}

function* advance(style, size, text, tracking) {
  const { glyphs, kern } = TYPE[style];
  const row = letters(style, text);
  let x = 0;
  for (let i = 0; i < row.length; i++) {
    yield [row[i], x];
    x += ((glyphs[row[i]][0] + (kern[row[i] + row[i + 1]] || 0)) / 1000 + tracking) * size;
  }
  yield [null, x];
}

export function width(text, { style = 'text', size = 20, tracking = 0 } = {}) {
  let end = 0;
  for (const [, x] of advance(style, size, text, tracking)) end = x;
  return end;
}

/** Breaks text into lines. Words longer than a line are broken with force. */
export function wrap(text, max, font) {
  const lines = [];
  let line = '';
  for (let word of text.split(/\s+/).filter((w) => letters(font.style || 'text', w).length)) {
    const joined = line ? `${line} ${word}` : word;
    if (width(joined, font) <= max) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    while (width(word, font) > max && word.length > 1) {
      let n = word.length - 1;
      while (n > 1 && width(word.slice(0, n) + '-', font) > max) n--;
      lines.push(word.slice(0, n) + '-');
      word = word.slice(n);
    }
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

/** Parses a path (M, L, H, V, C, Q, Z, absolute and relative) into polygons. */
function flatten(d) {
  const polygons = [];
  const tokens = d.match(/[a-z]|-?(?:\d+\.?\d*|\.\d+)/gi) || [];
  let i = 0;
  let [x, y, op, now] = [0, 0, 'M', null];
  const num = () => Number(tokens[i++]);
  const to = (nx, ny) => now.push([(x = nx), (y = ny)]);
  while (i < tokens.length) {
    if (/[a-z]/i.test(tokens[i])) op = tokens[i++];
    const [rx, ry] = op === op.toLowerCase() ? [x, y] : [0, 0];
    const kind = op.toUpperCase();
    if (kind === 'M') {
      polygons.push((now = []));
      to(rx + num(), ry + num());
      op = op === 'm' ? 'l' : 'L';
    } else if (kind === 'L') to(rx + num(), ry + num());
    else if (kind === 'H') to(rx + num(), y);
    else if (kind === 'V') to(x, ry + num());
    else if (kind === 'Q' || kind === 'C') {
      const p = [[x, y]];
      for (let k = 0; k < (kind === 'Q' ? 2 : 3); k++) p.push([rx + num(), ry + num()]);
      for (let s = 1; s <= 8; s++) {
        let q = p;
        while (q.length > 1) q = q.slice(1).map((b, k) => [q[k][0] + ((b[0] - q[k][0]) * s) / 8, q[k][1] + ((b[1] - q[k][1]) * s) / 8]);
        to(...q[0]);
      }
    } else if (kind === 'Z') {
      if (now?.length) [x, y] = now[0];
    } else throw new Error(`path command ${op}`);
  }
  return polygons;
}

const outlines = new Map();
const outline = (d) => outlines.get(d) || (outlines.set(d, flatten(d)), outlines.get(d));
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const ROWS = 5; // samples per pixel, vertically. Horizontally the coverage is exact.

export class Board {
  constructor(w, h, color) {
    this.w = Math.round(w);
    this.h = Math.round(h);
    this.px = Buffer.alloc(this.w * this.h * 3);
    const c = rgb(color);
    for (let i = 0; i < this.px.length; i++) this.px[i] = c[i % 3];
    this.move = (x, y) => [x, y];
  }

  /** Everything drawn from here on is turned around a point. */
  tilt(degrees, cx, cy) {
    const [s, c] = [Math.sin((degrees * Math.PI) / 180), Math.cos((degrees * Math.PI) / 180)];
    this.move = (x, y) => [cx + (x - cx) * c - (y - cy) * s, cy + (x - cx) * s + (y - cy) * c];
  }

  /** Fills polygons (non-zero winding, so overlapping letter parts stay solid). */
  fill(polygons, color, alpha = 1) {
    const edges = [];
    let [top, bottom] = [Infinity, -Infinity];
    for (const poly of polygons) {
      const pts = poly.map(([x, y]) => this.move(x, y));
      pts.forEach(([x1, y1], i) => {
        const [x2, y2] = pts[(i + 1) % pts.length];
        if (y1 === y2) return;
        edges.push(y1 < y2 ? [y1, y2, x1, (x2 - x1) / (y2 - y1), 1] : [y2, y1, x2, (x1 - x2) / (y1 - y2), -1]);
        top = Math.min(top, y1, y2);
        bottom = Math.max(bottom, y1, y2);
      });
    }
    const c = rgb(color);
    const cover = new Float32Array(this.w);
    for (let y = Math.max(0, Math.floor(top)); y < Math.min(this.h, Math.ceil(bottom)); y++) {
      cover.fill(0);
      let [from, to] = [this.w, 0];
      for (let r = 0; r < ROWS; r++) {
        const sy = y + (r + 0.5) / ROWS;
        const hits = edges.filter((e) => e[0] <= sy && sy < e[1]).map((e) => [e[2] + (sy - e[0]) * e[3], e[4]]).sort((a, b) => a[0] - b[0]);
        let wind = 0;
        for (let i = 0; i + 1 < hits.length; i++) {
          wind += hits[i][1];
          if (!wind) continue;
          const a = Math.max(0, hits[i][0]);
          const b = Math.min(this.w, hits[i + 1][0]);
          if (b <= a) continue;
          from = Math.min(from, Math.floor(a));
          to = Math.max(to, Math.ceil(b));
          for (let x = Math.floor(a); x < b; x++) cover[x] += (Math.min(b, x + 1) - Math.max(a, x)) / ROWS;
        }
      }
      for (let x = from; x < to; x++) {
        const k = Math.min(1, cover[x]) * alpha;
        const at = (y * this.w + x) * 3;
        for (let j = 0; j < 3; j++) this.px[at + j] = Math.round(this.px[at + j] + (c[j] - this.px[at + j]) * k);
      }
    }
  }

  rect(x, y, w, h, color, alpha) {
    this.fill([[[x, y], [x + w, y], [x + w, y + h], [x, y + h]]], color, alpha);
  }

  path(d, color, { x = 0, y = 0, scale = 1, flip = false } = {}) {
    this.fill(outline(d).map((p) => p.map(([px, py]) => [x + (flip ? -px : px) * scale, y + py * scale])), color);
  }

  /** Draws one line of text, y is the baseline. */
  text(line, x, y, color, { style = 'text', size = 20, tracking = 0 } = {}) {
    for (const [c, dx] of advance(style, size, line, tracking)) {
      if (!c) break;
      const k = size / 1000;
      this.fill(outline(TYPE[style].glyphs[c][1]).map((p) => p.map(([px, py]) => [x + dx + px * k, y - py * k])), color);
    }
  }

  png() {
    const chunk = (type, data) => {
      const body = Buffer.concat([Buffer.from(type), data]);
      const out = Buffer.alloc(body.length + 8);
      out.writeUInt32BE(data.length);
      body.copy(out, 4);
      out.writeUInt32BE(crc(body), body.length + 4);
      return out;
    };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(this.w, 0);
    head.writeUInt32BE(this.h, 4);
    head.set([8, 2, 0, 0, 0], 8);
    const rows = Buffer.alloc((this.w * 3 + 1) * this.h);
    for (let y = 0; y < this.h; y++) this.px.copy(rows, y * (this.w * 3 + 1) + 1, y * this.w * 3, (y + 1) * this.w * 3);
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
  }
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
// zlib.crc32 only exists since Node 22.
function crc(data) {
  let c = 0xffffffff;
  for (const b of data) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
