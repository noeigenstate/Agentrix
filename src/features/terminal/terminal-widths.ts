import type { IUnicodeVersionProvider, Terminal } from '@xterm/xterm';
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes';

type Width = 0 | 1 | 2;

// Where Windows' bundled ConPTY counts a character otherwise than xterm's grapheme add-on (Unicode 15): first and last character, columns.
const windowsWidths: [first: number, last: number, columns: Width][] = [
  // Newer emoji, and skin tones by themselves
  [0x1f3fb, 0x1f3ff, 2], [0x1f6dc, 0x1f6df, 2], [0x1f7f0, 0x1f7f0, 2], [0x1f979, 0x1f979, 2], [0x1f9cc, 0x1f9cc, 2], [0x1fa75, 0x1fa77, 2],
  [0x1fa7b, 0x1fa7c, 2], [0x1fa87, 0x1fa89, 2], [0x1fa8f, 0x1fa8f, 2], [0x1faa9, 0x1faaf, 2], [0x1fab7, 0x1fabf, 2], [0x1fac3, 0x1fac6, 2],
  [0x1face, 0x1facf, 2], [0x1fad7, 0x1fadc, 2], [0x1fadf, 0x1fae9, 2], [0x1faf0, 0x1faf8, 2],
  // Yijing symbols and newer Chinese strokes
  [0x2630, 0x2637, 2], [0x268a, 0x268f, 2], [0x2ffc, 0x2fff, 2], [0x31e4, 0x31e5, 2], [0x31ef, 0x31ef, 2], [0x4dc0, 0x4dff, 2],
  // Marks with a column of their own: Indic vowel signs, Hangul tone marks, half-width Japanese voicing; the emoji mark adds one as well
  [0x9be, 0x9be, 1], [0x9d7, 0x9d7, 1], [0xb3e, 0xb3e, 1], [0xb57, 0xb57, 1], [0xbbe, 0xbbe, 1], [0xbd7, 0xbd7, 1], [0xcc2, 0xcc2, 1],
  [0xcd5, 0xcd6, 1], [0xd3e, 0xd3e, 1], [0xd57, 0xd57, 1], [0xdcf, 0xdcf, 1], [0xddf, 0xddf, 1], [0x1734, 0x1734, 1], [0x1b35, 0x1b35, 1],
  [0x302e, 0x302f, 1], [0xfe0f, 0xfe0f, 1], [0xff9e, 0xff9f, 1],
  // Invisible: Arabic number signs, newer marks, direction marks, joiners and zero-width spaces
  [0x600, 0x605, 0], [0x61c, 0x61c, 0], [0x6dd, 0x6dd, 0], [0x70f, 0x70f, 0], [0x890, 0x891, 0], [0x897, 0x89f, 0], [0x8ca, 0x8d2, 0],
  [0x8e2, 0x8e2, 0], [0xc3c, 0xc3c, 0], [0xece, 0xece, 0], [0x180e, 0x180f, 0], [0x1ac1, 0x1ace, 0], [0x1dfa, 0x1dfa, 0],
  [0x200b, 0x200b, 0], [0x200d, 0x200f, 0], [0x202a, 0x202e, 0], [0x2060, 0x2064, 0], [0x2066, 0x206f, 0], [0xfff9, 0xfffb, 0],
];
const AS_ADDON = 3, corrected = new Uint8Array(0x20000).fill(AS_ADDON);
for (const [first, last, columns] of windowsWidths) corrected.fill(columns, first, last + 1);
const correction = (code: number) => code < corrected.length ? corrected[code] : AS_ADDON;
const ownWidth = (code: number) => { const own = correction(code); return own === AS_ADDON ? graphemes.wcwidth(code) : own as Width; };

// The signs that join two consonants into one (क्ष), in Devanagari, Bengali, Gujarati, Oriya, Telugu and Malayalam; each script has 128 places,
// its consonants at the same ones.
const conjoiners = new Set([0x94d, 0x9cd, 0xacd, 0xb4d, 0xc4d, 0xd4d]);
const consonant = (code: number) => code >= 0x900 && code < 0xd80 && (code & 0x7f) >= 0x15 && (code & 0x7f) <= 0x39;

// xterm hands each character what was returned for the one before it: bit 0 joined to it, bits 1-2 columns so far, bits 3-6 the add-on's kind.
const JOINED = 1, WIDTH = 3 << 1, KIND = 0xf << 3, CONJOINS = 1 << 7;

// What a character that joins nothing gets, kept once known: most output is such characters, and the add-on's own look-up took most of their time.
const plain = new Uint8Array(0x20000);

let graphemes!: IUnicodeVersionProvider;
// The add-on exports no table, only what it registers with a terminal; the one that joins characters comes last.
new UnicodeGraphemesAddon().activate({ unicode: { register(provider: IUnicodeVersionProvider) { graphemes = provider; } } } as unknown as Terminal);

const windows: IUnicodeVersionProvider = {
  version: 'windows',
  wcwidth: ownWidth,
  charProperties(code, before) {
    if (before >> 3 === 0 && plain[code]) return plain[code];
    const found = graphemes.charProperties(code, before);
    const columns = before >> 1 & 3, own = correction(code);
    // An invisible character stays with the one before it and joins nothing after it, but xterm needs a column for it at the start of a line.
    if (own === 0 && before && !(found & JOINED)) return columns << 1 | JOINED;
    if (!(found & JOINED || before & CONJOINS && consonant(code))) {
      const alone = found & KIND | (own === AS_ADDON ? found & WIDTH : (own || 1) << 1);
      if (own !== 0 && !(alone & KIND)) plain[code] = alone;
      return alone;
    }
    // Windows adds up the columns of what it joins, to two at most; the add-on takes the widest.
    const width = Math.min(2, columns + ownWidth(code));
    return found & KIND | (conjoiners.has(code) ? CONJOINS : 0) | width << 1 | JOINED;
  },
};

// Text is laid out by the columns Windows' terminal layer counts: where xterm counted others, what came after was drawn over it or apart from it.
// Set before the first write: a character keeps the width it was written with, so history and live output need the same table.
export function setTerminalWidths(terminal: Terminal) {
  terminal.unicode.register(windows);
  terminal.unicode.activeVersion = windows.version;
}
