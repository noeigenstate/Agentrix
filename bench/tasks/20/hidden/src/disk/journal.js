// A file of sealed lines that only grows, until it is rewritten as a whole. One line is written in one go, so whatever
// belongs together goes into one line.
import { TidewellError } from '../errors.js';
import { openLine, sealLine } from '../util/checksum.js';

// The values of a journal text and whether its end was cut off in the middle of a line.
export function parseJournal(text, name) {
  const lines = text.split('\n');
  const torn = lines.pop() !== '';
  const values = lines.map((line, at) => {
    const value = openLine(line);
    if (value === undefined) throw new TidewellError('DAMAGED', `${name}, line ${at + 1}, does not pass its checksum`, { file: name });
    return value;
  });
  return { values, torn };
}

const textOf = values => values.map(value => `${sealLine(value)}\n`).join('');

export function openJournal(disk, name) {
  const { values, torn } = parseJournal(disk.read(name) ?? '', name);
  // A line without its end was never confirmed to anybody. It has to go before the next one is written behind it.
  if (torn) disk.write(name, textOf(values));
  let length = values.length;

  return {
    initial: values,
    length: () => length,
    append(value) {
      disk.append(name, `${sealLine(value)}\n`);
      length += 1;
    },
    rewrite(next) {
      disk.write(name, textOf(next));
      length = next.length;
    },
  };
}
