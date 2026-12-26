import markedCjkFriendly from 'marked-cjk-friendly';
import { Tokenizer, type MarkedExtension, type Tokens } from 'marked';

// Keep multiplication readable instead of letting marked interpret the middle number as emphasis.
const productAtStart = /^\d+(?:\*\d+){2,}/;
const productTail = /^(?:\*\d+){2,}/;
const longStars = '*'.repeat(64);
const emStrong = markedCjkFriendly().tokenizer!.emStrong!;
// A file or folder named with two underscores (__init__.py, __tests__/a.ts) is no bold word.
const underscoredName = /^__\w+?__(?=[\\/]|\.[a-z])/i;
// Where a bare address ends that marked reads on through: at Chinese punctuation, or at any such character right after its port.
const afterAddress = /[\u3001-\u3003\u3008-\u3011\u3014-\u301f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff3d\uff5b-\uff65“”‘’…]|(?<=^[a-z]+:\/\/[^/]+:\d+)[^\x00-\x7f]/i;

export const markdownEmphasis: MarkedExtension = {
  // Only take the emphasis tokenizer: the package also changes GFM strikethrough.
  tokenizer: {
    emStrong(source, masked, before) {
      const name = underscoredName.exec(source)?.[0];
      return name ? { type: 'text', raw: name, text: name } as unknown as Tokens.Strong : emStrong.call(this, source, masked, before);
    },
    // One "~" is a range or "about" (1~2 天，3~4 天); only two strike.
    del: source => /^~(?!~)/.test(source) ? undefined : false,
    url(source) {
      const token = Tokenizer.prototype.url.call(this, source), end = token ? token.raw.search(afterAddress) : -1;
      return end < 0 ? token : Tokenizer.prototype.url.call(this, source.slice(0, end));
    },
    inlineText(source) {
      const token = Tokenizer.prototype.inlineText.call(this, source);
      if (!token || source[token.raw.length] !== '*') return token;
      let digitStart = token.raw.length;
      while (digitStart) {
        const code = token.raw.charCodeAt(digitStart - 1);
        if (code < 48 || code > 57) break;
        digitStart--;
      }
      if (digitStart === token.raw.length || !digitStart || !productTail.test(source.slice(token.raw.length))) return token;
      // Marked's text token ends before the first star. Stop before its digits so the product tokenizer runs next.
      token.raw = token.raw.slice(0, digitStart);
      token.text = token.text.slice(0, digitStart);
      return token;
    },
  },
  extensions: [
    {
      name: 'numericProduct', level: 'inline',
      tokenizer(source) {
        const raw = productAtStart.exec(source)?.[0];
        if (raw) return { type: 'text', raw, text: raw };
      },
    },
    {
      name: 'unmatchedStarRun', level: 'inline',
      tokenizer(source) {
        if (!source.startsWith(longStars)) return;
        const raw = /^\*+/.exec(source)![0];
        // No later star can close this run. Consume it once instead of rescanning every suffix.
        if (source.indexOf('*', raw.length) === -1) return { type: 'text', raw, text: raw };
      },
    },
  ],
};
