import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const assets = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets');

// The mark on its tile: two equal half rings, the left one the right one turned half a circle. Each entry is one grid (units across the tile, the tile's corner)
// and the right half: its flat side at x, its centre at y, its two radii. 128 is the drawing; the others lay it on whole pixels, 18 for the macOS menu bar.
// src/shared/BrandMark.tsx draws from the same numbers (tests/brand-mark.test.cjs).
export const MARKS = {
  128: { grid: 128, corner: 29, x: 70, y: 56, outer: 40, inner: 16 },
  24: { grid: 24, corner: 5.5, x: 13, y: 10.5, outer: 7.5, inner: 2.5 },
  18: { grid: 18, corner: 4, x: 10, y: 8, outer: 6, inner: 2 },
  16: { grid: 16, corner: 4, x: 9, y: 7, outer: 5, inner: 2 },
};
const TILE = [48, 32, 237], MARK = [225, 255, 107], CORAL = [239, 118, 129];
// Something waits: a coral dot at the lower right, cut free of the tile by a gap. In parts of the tile, so that both are whole pixels on the 18-pixel grid.
const DOT = { at: 14.5 / 18, radius: 3.5 / 18, gap: 1 / 18 };
const SAMPLES = 8;

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(name, data) {
  const kind = Buffer.from(name); const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([kind, data])));
  return Buffer.concat([length, kind, data, crc]);
}
function inHalf({ x, y, outer, inner }, u, v) {
  const far = (u - x) ** 2 + (v - y) ** 2;
  return u >= x && far >= inner ** 2 && far <= outer ** 2 && u + v >= x + y - inner;
}
// The colour at a point of the tile's grid, or nothing outside the tile and in the gap round the dot.
function colorAt(shape, alert, u, v) {
  const { grid, corner } = shape;
  if (alert) {
    const far = Math.hypot(u - DOT.at * grid, v - DOT.at * grid);
    if (far <= DOT.radius * grid) return CORAL;
    if (far <= (DOT.radius + DOT.gap) * grid) return null;
  }
  if (u < 0 || v < 0 || u > grid || v > grid) return null;
  if (Math.hypot(Math.max(corner - u, 0, u - grid + corner), Math.max(corner - v, 0, v - grid + corner)) > corner) return null;
  return inHalf(shape, u, v) || inHalf(shape, grid - u, grid - v) ? MARK : TILE;
}
function encodePng(raw, size) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
// Edges are sampled 8 x 8 per pixel so they stay smooth.
export function makeIcon(size, shape = MARKS[128], { alert = false, margin = 0 } = {}) {
  const raw = Buffer.alloc((size * 4 + 1) * size), scale = shape.grid / (size - margin * 2);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const sum = [0, 0, 0]; let covered = 0;
    for (let sample = 0; sample < SAMPLES ** 2; sample++) {
      const px = x + (sample % SAMPLES + .5) / SAMPLES, py = y + (Math.floor(sample / SAMPLES) + .5) / SAMPLES;
      const color = colorAt(shape, alert, (px - margin) * scale, (py - margin) * scale);
      if (!color) continue;
      covered++; for (let i = 0; i < 3; i++) sum[i] += color[i];
    }
    if (covered) raw.set([...sum.map(value => Math.round(value / covered)), Math.round(covered * 255 / SAMPLES ** 2)], y * (size * 4 + 1) + 1 + x * 4);
  }
  return encodePng(raw, size);
}
function makeIco(sizes) {
  const images = sizes.map(size => makeIcon(size, MARKS[size] ?? MARKS[128]));
  const ico = Buffer.alloc(6 + sizes.length * 16); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(sizes.length, 4);
  let offset = ico.length;
  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16; ico[entry] = ico[entry + 1] = size === 256 ? 0 : size;
    ico.writeUInt16LE(1, entry + 4); ico.writeUInt16LE(32, entry + 6);
    ico.writeUInt32LE(images[index].length, entry + 8); ico.writeUInt32LE(offset, entry + 12); offset += images[index].length;
  }
  return Buffer.concat([ico, ...images]);
}
// macOS draws application icons as a rounded square inside a transparent margin (824 of 1024 pixels, corner radius 185).
const macShape = { ...MARKS[128], corner: 185 * 128 / 824 };
export const drawAssets = () => ({
  'icon-mac.png': makeIcon(1024, macShape, { margin: 100 }),
  // The tray scales these two down, so they are the 18-pixel grid drawn large.
  'icon.png': makeIcon(256, MARKS[18]),
  'icon-alert.png': makeIcon(256, MARKS[18], { alert: true }),
  'icon.ico': makeIco([16, 24, 32, 48, 64, 128, 256]),
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(assets, { recursive: true });
  for (const [name, bytes] of Object.entries(drawAssets())) fs.writeFileSync(path.join(assets, name), bytes);
}
