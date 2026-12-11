// Colour conversion and WCAG contrast. Draft: nothing works yet.

export class ColorError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ColorError';
  }
}

export function parseColor(input) {
  throw new Error('not implemented');
}

export function formatHex(color, options = {}) {
  throw new Error('not implemented');
}

export function formatRgb(color) {
  throw new Error('not implemented');
}

export function formatHsl(color) {
  throw new Error('not implemented');
}

export function rgbToHsl(color) {
  throw new Error('not implemented');
}

export function hslToRgb(hsl) {
  throw new Error('not implemented');
}

export function compositeOver(fg, bg) {
  throw new Error('not implemented');
}

export function mixColors(c1, c2, weight = 0.5) {
  throw new Error('not implemented');
}

export function relativeLuminance(color) {
  throw new Error('not implemented');
}

export function contrastRatio(fg, bg) {
  throw new Error('not implemented');
}

export function meetsWcag(fg, bg, options = {}) {
  throw new Error('not implemented');
}

export function pickReadableText(bg, candidates) {
  throw new Error('not implemented');
}
