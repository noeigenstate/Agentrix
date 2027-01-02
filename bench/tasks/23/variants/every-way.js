// Every way to break one text in one font, each priced from rules 4.1 to 4.7; the best by rule 4.8 is returned.
export function everyWay(text, { width, hyphenCost, clashCost }, font, isJustified) {
  const parts = text.split(/(\n| |\u00ad|(?<=[^ \n\u00ad]-)(?=[^ \n\u00ad-]))/).filter((part) => part !== undefined);
  const ways = [], widthIn = (line) => [...line].reduce((all, c) => all + (c === ' ' ? font.space : font.other), 0);
  const walk = (index, lines) => {
    if (index >= parts.length) return ways.push(lines);
    let line = '';
    for (let at = index; at < parts.length; at += 2) {
      line += parts[at];
      const sign = parts[at + 1], shown = sign === '\u00ad' ? `${line}-` : line, natural = widthIn(shown);
      const fits = natural - (isJustified ? shown.split(' ').length - 1 : 0) * font.shrink <= width;
      if (fits || at === index) walk(at + 2, [...lines, { shown, rest: width - natural, isOver: !fits, isSoft: sign === '\u00ad', isClosed: sign === '\n' || sign === undefined, size: line.length }]);
      if (sign === '\n') break;
      if (sign === ' ') line += ' ';
    }
  };
  walk(0, []);
  const tight = ({ rest }) => rest < 0, loose = ({ rest, isClosed }) => rest * 4 > width && !isClosed;
  const price = (lines) => lines.reduce((all, line, index) => {
    const last = lines[index - 1], isClash = last && ((tight(last) && loose(line)) || (loose(last) && tight(line)));
    return all + (line.isOver ? 1e10 : line.rest < 0 ? 9 * line.rest ** 2 : line.isClosed ? 0 : line.rest ** 2)
      + (line.isSoft ? hyphenCost * (last?.isSoft ? 2 : 1) : 0) + (isClash ? clashCost : 0);
  }, 0);
  const order = (a, b) => a.cost - b.cost || a.lines.length - b.lines.length
    || b.lines.find((line, index) => line.size !== a.lines[index].size)?.size - a.lines.find((line, index) => line.size !== b.lines[index].size)?.size;
  const [best] = ways.map((lines) => ({ lines, cost: price(lines) })).sort(order);
  return best.lines.map(({ shown }) => shown).join(' / ');
}
