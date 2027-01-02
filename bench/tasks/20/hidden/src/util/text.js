export const byteLength = text => Buffer.byteLength(text, 'utf8');

// The characters a terminal column shows, counted by code point rather than by UTF-16 unit.
const width = text => [...text].length;

export const padRight = (text, size) => text + ' '.repeat(Math.max(0, size - width(text)));
export const padLeft = (text, size) => ' '.repeat(Math.max(0, size - width(text))) + text;

export function shorten(text, size) {
  const signs = [...text];
  return signs.length <= size ? text : signs.slice(0, size - 1).join('') + '…';
}

export const oneLine = text => text.replace(/\s+/g, ' ').trim();

export const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
