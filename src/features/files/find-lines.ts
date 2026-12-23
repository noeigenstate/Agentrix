// Where the lines of the editor's text start, and how far in its places are drawn. One TextLines is made for one text and
// shared by the gutter, the caret and the search, so going from match to match reads neither the whole text nor a width again.
export type TextLines = { text: string; starts: readonly number[]; widths: Map<number, number>; font: string };

export function textLines(text: string): TextLines {
  const starts = [0];
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) starts.push(index + 1);
  return { text, starts, widths: new Map(), font: '' };
}

// The line the position is on, counted from 0.
export function rowOf({ starts }: TextLines, position: number) {
  let low = 0, high = starts.length - 1;
  while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle] <= position) low = middle; else high = middle - 1; }
  return low;
}

// The widths from the start of its line to each position, as the textarea draws them: a hidden copy of its text styles beside
// it lays them out with the same fonts (Chinese ones included), spacing and tab stops, one block per position. All are written
// before any is read, so a whole screen of find marks costs one layout. They are kept until the font or the screen's scale changes.
const MIRRORED = ['fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'fontVariantLigatures',
  'fontFeatureSettings', 'fontKerning', 'letterSpacing', 'wordSpacing', 'tabSize', 'textRendering'] as const;
const mirrors = new WeakMap<HTMLTextAreaElement, HTMLSpanElement>();
export function widthsTo(node: HTMLTextAreaElement, lines: TextLines, positions: readonly number[]) {
  const style = getComputedStyle(node), font = [globalThis.devicePixelRatio, ...MIRRORED.map(name => style[name])].join('|');
  if (lines.font !== font) { lines.widths.clear(); lines.font = font; }
  const missing = [...new Set(positions)].filter(position => !lines.widths.has(position));
  if (missing.length) {
    let mirror = mirrors.get(node);
    if (!mirror?.isConnected) {
      mirror = document.createElement('span'); mirror.className = 'editor-measure'; mirror.setAttribute('aria-hidden', 'true');
      node.parentElement?.append(mirror); mirrors.set(node, mirror);
    }
    const copy = mirror.style;
    for (const name of MIRRORED) if (copy[name] !== style[name]) copy[name] = style[name];
    mirror.replaceChildren(...missing.map(position => {
      const line = document.createElement('span');
      line.textContent = lines.text.slice(lines.starts[rowOf(lines, position)], position);
      return line;
    }));
    Array.from(mirror.children, (line, at) => lines.widths.set(missing[at], line.getBoundingClientRect().width));
    mirror.replaceChildren();
  }
  return positions.map(position => lines.widths.get(position)!);
}
