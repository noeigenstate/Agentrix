import { fencedLines, headingAt, KINDS, linesOf, partOf, type DeliveryKey } from '../../../electron/delivery-summary.mjs';

// The delivery summary an agent ends a finished task with (the startup note asks for it, electron/features/agents/
// handoff.cjs): for a fix, the problem, its cause and the result; for an optimization, what was optimized, what problem
// it solves and the comparison before and after. These three are what the homework card shows first.
export type Delivery = { kind: 'fix' | 'optimize'; parts: { label: string; text: string }[] };

const LABELS = { 问题: '要解决的问题', 原因: '具体原因', 结果: '结果', 优化: '做了什么优化', 解决: '解决了什么问题', 对比: '前后对比' } as const;

// The last summary in the reply, read once for both uses: the summary (null when the agent wrote none, or only part of
// one), where its heading line is (-1 when there is none) and whether anything other than its three parts follows the
// heading, which is then no closing block. strict (for hiding only) reads the way a closing block is written: a heading
// inside a code fence is no heading, a fence line after it is stray, and a part's words end at their first line unless the
// next lines are indented or list items, so a closing question after the last part is stray, not part of it.
const CONTINUES = /^\s+\S|^\s*(?:[-*•]|\d+[.)])\s/;
function scan(reply: string, strict = false) {
  const lines = linesOf(reply), fenced = fencedLines(lines), from = headingAt(lines, strict ? fenced : []);
  const found = new Map<DeliveryKey, string[]>();
  let current: DeliveryKey | null = null, stray = false;
  for (const [offset, line] of lines.slice(from + 1).entries()) {
    if (strict && fenced[from + 1 + offset] && line.trim()) stray = true;
    const start = partOf(line);
    if (start) { current = start.key; found.set(current, [start.text]); continue; }
    if (current && line.trim() && !/^\s*#/.test(line) && (!strict || CONTINUES.test(line))) found.get(current)!.push(line.trim());
    else if (!line.trim() && current && found.get(current)!.join('').trim()) current = null;
    else if (line.trim()) stray = true;
  }
  for (const kind of ['fix', 'optimize'] as const) {
    const parts = KINDS[kind].map(key => ({ key, text: (found.get(key) ?? []).join('\n').trim() }));
    if (parts.every(part => part.text)) return { delivery: { kind, parts: parts.map(part => ({ label: LABELS[part.key], text: part.text })) } as Delivery, from, stray, lines };
  }
  return { delivery: null, from, stray, lines };
}

export function parseDelivery(reply: string): Delivery | null { return scan(reply).delivery; }

// The reply without the summary that closes it, for the reading view (the homework card still reads the whole reply).
// Only a complete summary under its own heading, with nothing after its three parts, is cut; any other reply comes back as it was.
export function withoutDelivery(reply: string): string {
  const { delivery, from, stray, lines } = scan(reply, true);
  const shown = delivery && from >= 0 && !stray ? lines.slice(0, from).join('\n').trimEnd() : reply;
  // A reply that is nothing but the block keeps it, so its card is never empty.
  return shown.trim() ? shown : reply;
}
