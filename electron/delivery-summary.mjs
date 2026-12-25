// How the summary a finished task ends with is written (the startup note asks for it, features/agents/handoff.cjs), in either language:
// the one reader of its heading, its labels and the code fences around an example of it, for the homework card and for the name of a round.
const FIX = [['问题', 'problem'], ['原因', 'cause'], ['结果', 'result']];
const OPTIMIZE = [['优化', 'optimization'], ['解决', 'solves'], ['对比', 'before and after']];
export const KINDS = { fix: FIX.map(([key]) => key), optimize: OPTIMIZE.map(([key]) => key) };
const KEYS = new Map([...FIX, ...OPTIMIZE].flatMap(([key, english]) => [[key, key], [english, key]]));

const BOLD = '(?:\\*\\*|__)?';
// "【交付】", "## Delivery:", "**交付**": alone on its line; only the bracketed and the bold Chinese forms may have words after them.
const HEADING = new RegExp(`^\\s*(?:#+\\s*)?(?:【交付】|\\*\\*交付\\*\\*|${BOLD}\\s*(?:【\\s*(?:交付|delivery)\\s*】|交付|delivery)\\s*[:：]?\\s*${BOLD}\\s*[:：]?\\s*$)`, 'i');
// A line that starts one part: "问题：…", "- **原因**: …", "Result: …".
const PART = new RegExp(`^[\\s\\-*•>#]*(?:__)?\\s*(${[...KEYS.keys()].join('|')})\\s*${BOLD}\\s*[:：]\\s*${BOLD}\\s*(.*)$`, 'i');

export function partOf(line) {
  const start = PART.exec(line);
  return start && { key: KEYS.get(start[1].toLowerCase()), text: start[2].trim() };
}

// A code fence (CommonMark): opened by three or more of one mark, closed by the same mark, at least as many, with nothing after them. A run of
// backticks with another backtick later on its line is code within the line and opens no fence.
const FENCE = /^(\s*)(`{3,}(?!.*`)|~{3,})/;
export function fencedLines(lines) {
  let close = null;
  return lines.map(line => {
    if (close) { if (close.test(line)) close = null; return true; }
    const opened = FENCE.exec(line);
    if (opened) close = new RegExp(`^\\s{0,${opened[1].length + 3}}${opened[2][0]}{${opened[2].length},}\\s*$`);
    return !!opened;
  });
}

// Where the last heading of a summary is, -1 without one; a line `skipped` names is none.
export const headingAt = (lines, skipped = []) => lines.findLastIndex((line, index) => !skipped[index] && HEADING.test(line));

export const linesOf = reply => String(reply ?? '').replace(/\r\n?/g, '\n').split('\n');

// What the round was about, in the summary's own words: its problem or its optimization, also when the agent left another part out. The parts
// stand right under the heading: words between them and it make it an ordinary answer.
export function deliveryTitle(reply) {
  const lines = linesOf(reply), fenced = fencedLines(lines), from = headingAt(lines, fenced);
  let told = false;
  for (let index = from + 1; from >= 0 && index < lines.length && !fenced[index]; index++) {
    const part = partOf(lines[index]);
    if (part?.key === KINDS.fix[0] || part?.key === KINDS.optimize[0]) return part.text;
    if (!part && !told && lines[index].trim()) return '';
    told ||= !!part;
  }
  return '';
}
