import { useEffect, useRef, useState } from 'react';
import { forgetMarkdown, parseMarkdown, parsedMarkdown } from './markdown-parse.ts';

export const QUICK = 4000;
export { DOCUMENTS, parsedDocument, parsedMarkdown } from './markdown-parse.ts';

// Short answers are parsed at once. A long one is parsed in a worker (markdown-parse): the HTML of its newest version
// parsed, null while none is ready (Markdown keeps what it showed), false when its latest text could not be parsed in
// time and none newer is coming, so it shows plain rather than freezing the window. A version that fails while a newer
// one waits leaves the one before. One parse per answer runs at a time, always of its latest text. text may be only a block of the answer:
// what was parsed of another block, whose words do not begin this one's, is not given for it.
export function useLongMarkdown(text: string, short: boolean, softBreaks = false) {
  const [long, setLong] = useState<{ html: string | null | false; text: string; softBreaks: boolean }>(
    () => ({ html: short ? null : parsedMarkdown(text, softBreaks) ?? null, text, softBreaks }));
  const target = useRef({ text, softBreaks }), pumping = useRef(false), alive = useRef(true);
  target.current = { text, softBreaks };
  // Shown again (a pane brought back), the answer parses again.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (short || pumping.current) return;
    pumping.current = true;
    void (async () => {
      let value = target.current;
      while (alive.current) {
        const parsed = await parseMarkdown(value.text, value.softBreaks);
        if (!alive.current) break;
        const latest = target.current, newest = latest.text === value.text && latest.softBreaks === value.softBreaks;
        if (parsed !== null || newest) setLong({ html: parsed ?? false, ...value });
        if (newest || latest.text.length <= QUICK) break;
        if (latest.text !== value.text) forgetMarkdown(value.text, value.softBreaks);
        value = latest;
      }
      pumping.current = false;
    })();
  }, [text, short, softBreaks]);
  return long.softBreaks === softBreaks && text.startsWith(long.text) ? long.html : null;
}
