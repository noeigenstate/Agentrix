// Colour parsing, conversion, compositing and WCAG contrast.

export class ColorError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ColorError';
  }
}

const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNC = /^(rgba?|hsla?)\((.*)\)$/i;
const CHANNEL = /^\d+$/;
const ALPHA = /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/;
const HUE = /^-?\d+(?:\.\d+)?$/;
const PERCENT = /^(\d+(?:\.\d+)?)%$/;
const LEVELS = { AA: [4.5, 3], AAA: [7, 4.5] };

const round4 = value => Math.round(value * 10000) / 10000 || 0;
const isChannel = value => Number.isInteger(value) && value >= 0 && value <= 255;
const isAlpha = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

function fromObject(color) {
  const { r, g, b, a = 1 } = color;
  if (![r, g, b].every(isChannel)) throw new ColorError('r, g and b must be integers from 0 to 255');
  if (!isAlpha(a)) throw new ColorError('a must be a number from 0 to 1');
  return { r: r || 0, g: g || 0, b: b || 0, a: a || 0 };
}

function toColor(input) {
  if (typeof input === 'string') return parseColor(input);
  if (input === null || typeof input !== 'object') throw new TypeError('a colour must be a string or an object');
  return fromObject(input);
}

function parseHex(text) {
  let digits = text.slice(1);
  if (digits.length <= 4) digits = [...digits].map(ch => ch + ch).join('');
  const bytes = digits.match(/../g).map(pair => parseInt(pair, 16));
  return { r: bytes[0], g: bytes[1], b: bytes[2], a: bytes.length === 4 ? round4(bytes[3] / 255) : 1 };
}

function parseAlpha(text, source) {
  if (text === undefined) return 1;
  if (!ALPHA.test(text)) throw new ColorError(`invalid alpha in ${source}`);
  return Number(text);
}

function parseFunction(name, args, source) {
  if (args.length !== 3 && args.length !== 4) throw new ColorError(`expected 3 or 4 arguments in ${source}`);
  if (name.startsWith('rgb')) {
    if (!args.slice(0, 3).every(arg => CHANNEL.test(arg) && Number(arg) <= 255)) throw new ColorError(`invalid channel in ${source}`);
    return { r: Number(args[0]), g: Number(args[1]), b: Number(args[2]), a: parseAlpha(args[3], source) };
  }
  const s = PERCENT.exec(args[1]);
  const l = PERCENT.exec(args[2]);
  if (!HUE.test(args[0]) || !s || !l || Number(s[1]) > 100 || Number(l[1]) > 100) throw new ColorError(`invalid hsl value in ${source}`);
  return hslToRgb({ h: Number(args[0]), s: Number(s[1]), l: Number(l[1]), a: parseAlpha(args[3], source) });
}

export function parseColor(input) {
  if (typeof input !== 'string') throw new TypeError('input must be a string');
  const text = input.trim();
  if (HEX.test(text)) return parseHex(text);
  const match = FUNC.exec(text);
  if (!match) throw new ColorError(`unrecognised colour: ${input}`);
  return parseFunction(match[1].toLowerCase(), match[2].split(',').map(arg => arg.trim()), input);
}

export function rgbToHsl(color) {
  const { r, g, b, a } = toColor(color);
  const [rr, gg, bb] = [r / 255, g / 255, b / 255];
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: Math.round(l * 100), a };
  const d = max - min;
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (max === rr) h = ((gg - bb) / d) % 6;
  else if (max === gg) h = (bb - rr) / d + 2;
  else h = (rr - gg) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h: Math.round(h) % 360, s: Math.round(s * 100), l: Math.round(l * 100), a };
}

export function hslToRgb(hsl) {
  if (hsl === null || typeof hsl !== 'object') throw new TypeError('hsl must be an object');
  const { h, s, l, a = 1 } = hsl;
  const inRange = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
  if (typeof h !== 'number' || !Number.isFinite(h) || !inRange(s) || !inRange(l)) throw new ColorError('invalid hsl values');
  if (!isAlpha(a)) throw new ColorError('a must be a number from 0 to 1');
  const hue = ((h % 360) + 360) % 360;
  const sat = s / 100;
  const light = l / 100;
  const amount = sat * Math.min(light, 1 - light);
  const channel = n => {
    const k = (n + hue / 30) % 12;
    return Math.round((light - amount * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255) || 0;
  };
  return { r: channel(0), g: channel(8), b: channel(4), a: a || 0 };
}

const hex2 = value => value.toString(16).padStart(2, '0');

export function formatHex(color, options = {}) {
  const { r, g, b, a } = toColor(color);
  if (options === null || typeof options !== 'object') throw new TypeError('options must be an object');
  const { alpha = 'auto' } = options;
  if (!['auto', 'always', 'never'].includes(alpha)) throw new RangeError(`invalid alpha mode: ${alpha}`);
  const byte = Math.round(a * 255);
  const withAlpha = alpha === 'always' || (alpha === 'auto' && byte < 255);
  return `#${hex2(r)}${hex2(g)}${hex2(b)}${withAlpha ? hex2(byte) : ''}`;
}

export function formatRgb(color) {
  const { r, g, b, a } = toColor(color);
  return a === 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number(a.toFixed(4))})`;
}

export function formatHsl(color) {
  const { h, s, l, a } = rgbToHsl(color);
  return a === 1 ? `hsl(${h}, ${s}%, ${l}%)` : `hsla(${h}, ${s}%, ${l}%, ${Number(a.toFixed(4))})`;
}

function composite(fg, bg) {
  const outA = fg.a + bg.a * (1 - fg.a);
  if (outA === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const mix = key => Math.round((fg[key] * fg.a + bg[key] * bg.a * (1 - fg.a)) / outA);
  return { r: mix('r'), g: mix('g'), b: mix('b'), a: round4(outA) };
}

export function compositeOver(fg, bg) {
  return composite(toColor(fg), toColor(bg));
}

export function mixColors(c1, c2, weight = 0.5) {
  const a = toColor(c1);
  const b = toColor(c2);
  if (typeof weight !== 'number') throw new TypeError('weight must be a number');
  if (!(weight >= 0 && weight <= 1)) throw new RangeError('weight must be between 0 and 1');
  const mix = key => Math.round(a[key] * (1 - weight) + b[key] * weight);
  return { r: mix('r'), g: mix('g'), b: mix('b'), a: round4(a.a * (1 - weight) + b.a * weight) };
}

function luminance({ r, g, b, a }) {
  if (a !== 1) throw new ColorError('luminance needs an opaque colour');
  const linear = c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function relativeLuminance(color) {
  return luminance(toColor(color));
}

// The unrounded contrast ratio; a translucent foreground is first composited over the opaque background.
function exactRatio(fgInput, bgInput) {
  const fg = toColor(fgInput);
  const bg = toColor(bgInput);
  if (bg.a !== 1) throw new ColorError('the background must be opaque');
  const l1 = luminance(fg.a < 1 ? composite(fg, bg) : fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const round2 = value => Math.round(value * 100) / 100;

export function contrastRatio(fg, bg) {
  return round2(exactRatio(fg, bg));
}

export function meetsWcag(fg, bg, options = {}) {
  if (options === null || typeof options !== 'object') throw new TypeError('options must be an object');
  const { level = 'AA', largeText = false } = options;
  if (!Object.hasOwn(LEVELS, level)) throw new RangeError(`invalid level: ${level}`);
  if (typeof largeText !== 'boolean') throw new TypeError('largeText must be a boolean');
  return exactRatio(fg, bg) >= LEVELS[level][largeText ? 1 : 0];
}

export function pickReadableText(bg, candidates) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (!candidates.length) throw new ColorError('candidates must not be empty');
  if (toColor(bg).a !== 1) throw new ColorError('the background must be opaque');
  let best = null;
  for (const candidate of candidates) {
    const ratio = exactRatio(candidate, bg);
    if (!best || ratio > best.ratio) best = { color: candidate, ratio };
  }
  return { color: best.color, ratio: round2(best.ratio) };
}
