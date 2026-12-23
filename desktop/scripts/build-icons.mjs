
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const iconDir = path.join(root, 'resources', 'icon');

// ---------------- 基础工具 ----------------
function hexToRgb(hex) {
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function parseColor(spec) {
  spec = spec.trim();
  let m = spec.match(/^#([0-9a-fA-F]{3,8})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    if (h.length === 6) return [...hexToRgb(h), 1];
    if (h.length === 8) return [...hexToRgb(h.slice(0, 6)), parseInt(h.slice(6, 8), 16) / 255];
  }
  m = spec.match(/^rgba?\(([^)]+)\)$/);
  if (m) {
    const parts = m[1].split(',').map(s => parseFloat(s));
    return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
  }
  return [0, 0, 0, 1];
}
function num(v, d = 0) { return v === undefined || v === '' ? d : parseFloat(v); }
function parseAttrs(s) {
  const out = {};
  for (const m of s.matchAll(/([a-zA-Z0-9-]+)="([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}
function parseOffset(v) {
  const s = String(v);
  return s.endsWith('%') ? parseFloat(s) / 100 : parseFloat(s);
}

// ---------------- SVG 解析（受限子集） ----------------
export function parseSvg(svgText) {
  const gradients = new Map();
  for (const m of svgText.matchAll(/<linearGradient\b([^>]*)>([\s\S]*?)<\/linearGradient>/g)) {
    const a = parseAttrs(m[1]);
    const stops = [...m[2].matchAll(/<stop\b([^>]*)\/?>/g)].map(x => {
      const s = parseAttrs(x[1]);
      const c = parseColor(s['stop-color'] || '#000');
      const op = s['stop-opacity'] === undefined ? 1 : parseFloat(s['stop-opacity']);
      return { offset: parseOffset(s.offset), r: c[0], g: c[1], b: c[2], a: c[3] * op };
    });
    gradients.set(a.id, { x1: num(a.x1, 0), y1: num(a.y1, 0), x2: num(a.x2, 1), y2: num(a.y2, 1), stops });
  }
  const elements = [];
  for (const m of svgText.matchAll(/<(rect|circle|line|polygon)\b([^>]*?)\/*>/g)) {
    elements.push({ tag: m[1], attrs: parseAttrs(m[2]) });
  }
  return { gradients, elements };
}

// ---------------- 图元 ----------------
function gradColorAt(grad, bx, by, bw, bh, x, y) {
  const x1 = bx + grad.x1 * bw, y1 = by + grad.y1 * bh;
  const x2 = bx + grad.x2 * bw, y2 = by + grad.y2 * bh;
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy || 1;
  let t = ((x - x1) * dx + (y - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const st = grad.stops;
  if (st.length === 0) return [0, 0, 0, 1];
  if (t <= st[0].offset) return [st[0].r, st[0].g, st[0].b, st[0].a];
  for (let i = 0; i < st.length - 1; i++) {
    const s0 = st[i], s1 = st[i + 1];
    if (t >= s0.offset && t <= s1.offset) {
      const f = s1.offset === s0.offset ? 0 : (t - s0.offset) / (s1.offset - s0.offset);
      return [s0.r + (s1.r - s0.r) * f, s0.g + (s1.g - s0.g) * f, s0.b + (s1.b - s0.b) * f, s0.a + (s1.a - s0.a) * f];
    }
  }
  const last = st[st.length - 1];
  return [last.r, last.g, last.b, last.a];
}

function makeRoundRectTest(x, y, w, h, rx) {
  const r = Math.max(0, Math.min(rx, w / 2, h / 2));
  const x0 = x + r, y0 = y + r, x1 = x + w - r, y1 = y + h - r;
  return (px, py) => {
    if (px < x || px > x + w || py < y || py > y + h) return false;
    const cx = px < x0 ? x0 : (px > x1 ? x1 : px);
    const cy = py < y0 ? y0 : (py > y1 ? y1 : py);
    const dx = px - cx, dy = py - cy;
    return dx * dx + dy * dy <= r * r;
  };
}

export function buildPrims(svg) {
  const prims = [];
  let bgTest = null;
  for (const el of svg.elements) {
    const a = el.attrs;
    const clip = a.clip === 'bg';
    let prim = null;
    if (el.tag === 'rect') {
      const x = num(a.x), y = num(a.y), w = num(a.width), h = num(a.height);
      const rx = num(a.rx, 0);
      const fill = parseColor(a.fill || '#000');
      const grad = a.fill && a.fill.startsWith('url(#') ? svg.gradients.get(a.fill.slice(5, -1)) : null;
      const op = a['fill-opacity'] === undefined ? 1 : parseFloat(a['fill-opacity']);
      const test = makeRoundRectTest(x, y, w, h, rx);
      const color = grad
        ? (px, py) => { const c = gradColorAt(grad, x, y, w, h, px, py); return [c[0], c[1], c[2], c[3] * op]; }
        : () => [fill[0], fill[1], fill[2], fill[3] * op];
      prim = { test, color, minX: x, minY: y, maxX: x + w, maxY: y + h, clip };
    } else if (el.tag === 'circle') {
      const cx = num(a.cx), cy = num(a.cy), r = num(a.r);
      const hasFill = a.fill !== 'none' && a.fill !== undefined && a.fill !== '';
      const strokeW = a.stroke !== 'none' && a.stroke !== undefined && a.stroke !== '' ? num(a['stroke-width'], 1) : 0;
      const color = parseColor(hasFill ? a.fill : (a.stroke || '#000'));
      if (hasFill) {
        const r2 = r * r;
        const test = (x, y) => { const dx = x - cx, dy = y - cy; return dx * dx + dy * dy <= r2; };
        prim = { test, color: () => color, minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r, clip };
      } else if (strokeW > 0) {
        const ro = r + strokeW / 2, ri = Math.max(0, r - strokeW / 2);
        const ro2 = ro * ro, ri2 = ri * ri;
        const test = (x, y) => { const dx = x - cx, dy = y - cy; const d2 = dx * dx + dy * dy; return d2 <= ro2 && d2 >= ri2; };
        prim = { test, color: () => color, minX: cx - ro, minY: cy - ro, maxX: cx + ro, maxY: cy + ro, clip };
      }
    } else if (el.tag === 'line') {
      const x1 = num(a.x1), y1 = num(a.y1), x2 = num(a.x2), y2 = num(a.y2);
      const w = num(a['stroke-width'], 1);
      const color = parseColor(a.stroke || '#000');
      const r = w / 2;
      const dx = x2 - x1, dy = y2 - y1;
      const len2 = dx * dx + dy * dy || 1;
      const test = (x, y) => {
        const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
        const px = x1 + dx * t, py = y1 + dy * t;
        const ex = x - px, ey = y - py;
        return ex * ex + ey * ey <= r * r;
      };
      prim = { test, color: () => color, minX: Math.min(x1, x2) - r, minY: Math.min(y1, y2) - r, maxX: Math.max(x1, x2) + r, maxY: Math.max(y1, y2) + r, clip };
    } else if (el.tag === 'polygon') {
      const pts = a.points.trim().split(/[\s,]+/).map(Number);
      const xs = [], ys = [];
      for (let i = 0; i < pts.length; i += 2) { xs.push(pts[i]); ys.push(pts[i + 1]); }
      const n = xs.length;
      const color = parseColor(a.fill || '#000');
      const test = (x, y) => {
        let sign = 0;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          const cr = (xs[j] - xs[i]) * (y - ys[i]) - (ys[j] - ys[i]) * (x - xs[i]);
          if (cr !== 0) {
            const s = cr > 0 ? 1 : -1;
            if (sign === 0) sign = s; else if (s !== sign) return false;
          }
        }
        return true;
      };
      prim = { test, color: () => color, minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys), clip };
    }
    if (prim) {
      // clip="bg" 的参照是「背景圆角矩形」本身（第一个非 clip 图元），
      // 不能取 clip 图元自己的 test，否则高光矩形会按自身方形裁剪失效。
      if (!clip && bgTest === null) bgTest = prim.test;
      prims.push(prim);
    }
  }
  return { prims, bgTest };
}

// ---------------- 渲染 ----------------
function renderPrims(prims, viewBox, size, sample) {
  const scale = size / viewBox;
  const W = size, H = size;
  const buf = Buffer.alloc(W * H * 4);
  // Painter's algorithm：从顶（prims 末尾）到底遍历，把遇到的每一层叠到已合成链的下方。
  // 一旦累积 alpha 达到 1，说明更下面的层已被完全遮挡，可以提前停止（正确且高效）。
  const evalAt = (x, y) => {
    let rA = 0, gA = 0, bA = 0, aA = 0;
    for (let i = prims.length - 1; i >= 0; i--) {
      const p = prims[i];
      if (!p.test(x, y)) continue;
      if (p.clip && !p.bgTest(x, y)) continue;
      const c = p.color(x, y);
      const a = c[3];
      const k = 1 - aA;
      rA += c[0] * a * k;
      gA += c[1] * a * k;
      bA += c[2] * a * k;
      aA += a * k;
      if (aA >= 0.9999) break;
    }
    return [rA, gA, bA, aA];
  };
  const inv = 1 / sample;
  for (let py = 0; py < H; py++) {
    for (let px = 0; px < W; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < sample; sy++) {
        const y = (py + (sy + 0.5) * inv) / scale;
        for (let sx = 0; sx < sample; sx++) {
          const x = (px + (sx + 0.5) * inv) / scale;
          const c = evalAt(x, y);
          r += c[0]; g += c[1]; b += c[2]; a += c[3];
        }
      }
      const n = sample * sample;
      const o = (py * W + px) * 4;
      // 累加值 r/g/b 是「预乘 alpha」的 0..255 颜色，a 是 0..1 的 alpha 均值。
      // PNG 的 RGBA 是「非预乘」直通道，alpha 要写 0..255：先反预乘，再把 alpha *255。
      const avgA = a / n;
      const invA = avgA > 0 ? 1 / avgA : 0;
      buf[o] = Math.min(255, Math.round((r / n) * invA));
      buf[o + 1] = Math.min(255, Math.round((g / n) * invA));
      buf[o + 2] = Math.min(255, Math.round((b / n) * invA));
      buf[o + 3] = Math.round(avgA * 255);
    }
  }
  return buf;
}

// ---------------- PNG 编码 ----------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
export function encodePng(size, rgba) {
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9, memLevel: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function encodeIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(count, 4);
  let offset = 6 + 16 * count;
  const parts = [header];
  for (const e of entries) {
    const d = Buffer.alloc(16);
    d[0] = e.size >= 256 ? 0 : e.size;
    d[1] = e.size >= 256 ? 0 : e.size;
    d.writeUInt16LE(1, 4); d.writeUInt16LE(32, 6);
    d.writeUInt32LE(e.png.length, 8); d.writeUInt32LE(offset, 12);
    offset += e.png.length;
    parts.push(d, e.png);
  }
  return Buffer.concat(parts);
}

function sampleFor(size) { return size >= 512 ? 4 : size >= 128 ? 5 : 6; }

export function renderToPng(svgText, viewBox, size) {
  const svg = parseSvg(svgText);
  const { prims, bgTest } = buildPrims(svg);
  for (const p of prims) if (p.clip) p.bgTest = bgTest;
  const rgba = renderPrims(prims, viewBox, size, sampleFor(size));
  return encodePng(size, rgba);
}

function renderIcon(svgText, viewBox, size, name, outDir) {
  fs.writeFileSync(path.join(outDir, name), renderToPng(svgText, viewBox, size));
}

export function buildAll(outDir = iconDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const appSvg = fs.readFileSync(path.join(iconDir, 'kp-icon.svg'), 'utf8');
  const traySvg = fs.readFileSync(path.join(iconDir, 'kp-tray-template.svg'), 'utf8');
  const appSizes = [16, 32, 48, 64, 128, 256, 512, 1024];
  const pngs = {};
  for (const s of appSizes) {
    const png = renderToPng(appSvg, 1024, s);
    pngs[s] = png;
    fs.writeFileSync(path.join(outDir, `kp-icon-${s}.png`), png);
  }
  const iconset = path.join(outDir, 'kp-icon.iconset');
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });
  const spec = [[16, 16, 'icon_16x16.png'], [32, 32, 'icon_16x16@2x.png'], [32, 32, 'icon_32x32.png'], [64, 64, 'icon_32x32@2x.png'], [128, 128, 'icon_128x128.png'], [256, 256, 'icon_128x128@2x.png'], [256, 256, 'icon_256x256.png'], [512, 512, 'icon_256x256@2x.png'], [512, 512, 'icon_512x512.png'], [1024, 1024, 'icon_512x512@2x.png']];
  for (const [s, , name] of spec) fs.writeFileSync(path.join(iconset, name), pngs[s]);
  try {
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(outDir, 'kp-icon.icns')]);
  } catch (e) {
    console.warn('iconutil failed（仅生成 PNG）:', e.message);
  }
  const ico = encodeIco([16, 32, 48, 64, 128, 256].map(s => ({ size: s, png: pngs[s] })));
  fs.writeFileSync(path.join(outDir, 'kp-icon.ico'), ico);
  renderIcon(traySvg, 32, 18, 'kp-tray-template.png', outDir);
  renderIcon(traySvg, 32, 36, 'kp-tray-template@2x.png', outDir);
  renderIcon(appSvg, 1024, 16, 'kp-tray-windows-16.png', outDir);
  renderIcon(appSvg, 1024, 32, 'kp-tray-windows-32.png', outDir);
  fs.rmSync(iconset, { recursive: true, force: true });
  return pngs;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  buildAll();
  console.log('icons written to', iconDir);
}
