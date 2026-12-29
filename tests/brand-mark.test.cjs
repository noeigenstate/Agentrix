const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const asset = name => fs.readFileSync(path.join(__dirname, '..', 'assets', name));
const { MARKS, BrandMark, BrandTile } = rendererLoader()('src/shared/BrandMark.tsx');
const markup = (component, props) => renderToStaticMarkup(React.createElement(component, props));
const pathsOf = html => [...html.matchAll(/<path d="([^"]+)"( transform="[^"]+")?/g)].map(([, d, turn]) => [d, turn?.trim()]);

// An icon PNG as this repository writes it (8-bit RGBA, no row filter): its size and the colour at a pixel.
function decode(png) {
  const size = png.readUInt32BE(16), parts = [];
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12) if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const raw = zlib.inflateSync(Buffer.concat(parts));
  return { size, raw, at: (x, y) => { const start = y * (size * 4 + 1) + 1 + x * 4; return [...raw.subarray(start, start + 4)]; } };
}
const TILE = [48, 32, 237, 255], MARK = [225, 255, 107, 255], CORAL = [239, 118, 129, 255];

test('the interface mark and the icon script share one geometry and one pair of colours', async () => {
  const icons = await import('../scripts/icons.mjs');
  for (const [grid, shape] of Object.entries(MARKS)) assert.deepEqual(shape, icons.MARKS[grid], `grid ${grid}`);
  const tile = markup(BrandTile, { className: 'about-tile' });
  // The chosen drawing's own numbers: a flat side at 70, radii 40 and 16, a cut at 45° ending at 89.129, 20.871, and the same half turned round the middle.
  const [[right], [left, turn]] = pathsOf(tile), [, cut] = right.match(/^M70 40l([\d.]+) -\1A40 40 0 0 1 70 96V72A16 16 0 0 0 70 40Z$/);
  assert.ok(Math.abs(70 + Number(cut) - 89.12932) < 1e-4);
  assert.equal(left, right); assert.equal(turn, 'transform="rotate(180 64 64)"');
  assert.match(tile, /class="about-tile" viewBox="0 0 128 128" aria-hidden="true"><rect width="128" height="128" rx="29"/);
  const hex = ([r, g, b]) => '#' + Buffer.from([r, g, b]).toString('hex');
  assertRule(readCss('src/shared/styles/themes.css'), ':root', { '--brand-tile': hex(TILE), '--brand-mark': hex(MARK) });
});

test('the title bar draws one mark in the title’s colour, with a drawing on whole pixels at each scale', () => {
  const html = markup(BrandMark);
  assert.deepEqual([...html.matchAll(/viewBox="([^"]+)"/g)].map(match => match[1]), ['1 1 16 16', '2 2 20 20']);
  assert.doesNotMatch(html, /fill=|<rect/);
  // At 100% every straight edge is an odd number of pixels, so 150% puts them all on a half pixel and one half-pixel move sharpens them; at 125% they are whole in 20.
  const edges = ({ x, y, outer, inner }, rim) => [x, y + outer, y + inner, y - inner].map(value => value - rim);
  assert.ok(edges(MARKS[18], 1).every(value => value % 2 === 1), String(edges(MARKS[18], 1)));
  assert.ok(edges(MARKS[24], 2).every(Number.isInteger), String(edges(MARKS[24], 2)));
  const css = readCss('src/shared/styles/styles.css');
  assertRule(css, '.brand-mark', { width: '16px', height: '16px' });
  assertRule(css, '.brand-mark svg', { fill: 'currentColor' });
});

test('the asset files are the script’s drawings: seven icon sizes, the macOS margin and an alert that stands apart', async () => {
  const { makeIcon, MARKS: shapes } = await import('../scripts/icons.mjs');
  const icon = decode(asset('icon.png')), alert = decode(asset('icon-alert.png')), mac = decode(asset('icon-mac.png')), ico = asset('icon.ico');
  assert.deepEqual([icon.size, alert.size, mac.size], [256, 256, 1024]);
  assert.ok(icon.raw.equals(decode(makeIcon(256, shapes[18])).raw)); assert.ok(alert.raw.equals(decode(makeIcon(256, shapes[18], { alert: true })).raw));
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, index) => {
    const entry = 6 + index * 16, start = ico.readUInt32LE(entry + 12), image = decode(ico.subarray(start, start + ico.readUInt32LE(entry + 8)));
    assert.ok(image.raw.equals(decode(makeIcon(image.size, shapes[image.size] ?? shapes[128])).raw), `icon.ico at ${image.size}`);
    return image.size;
  });
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256]);
  assert.deepEqual([icon.at(0, 0)[3], icon.at(128, 20), icon.at(200, 128)], [0, TILE, MARK]);
  assert.deepEqual([mac.at(99, 512)[3], mac.at(100, 512), mac.at(923, 512), mac.at(924, 512)[3]], [0, TILE, TILE, 0]);
  // The dot, the see-through gap round it, and the rest of the icon as it was.
  assert.deepEqual([alert.at(206, 206), alert.at(206, 149)[3], alert.at(60, 128), icon.at(206, 206)], [CORAL, 0, icon.at(60, 128), TILE]);
});

test('nothing keeps the four-square mark’s styles or its coral', () => {
  for (const file of ['src/shared/styles/styles.css', 'src/shared/styles/themes.css', 'src/features/settings/settings.css', 'src/features/guide/guide.css']) {
    const { declarations } = readCss(file);
    assert.deepEqual(declarations.filter(({ selector, property }) => /brand-mark i\b|guide-logo-(?:tile|cell)/.test(selector) || property === '--brand-coral'), [], file);
  }
});
