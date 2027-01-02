import fsp from 'node:fs/promises';
import { FORMATS, convert, detect } from './index.js';
import { PaperError } from './errors.js';

const USAGE = `usage: paperport detect <file>
       paperport convert <file> <format> <new file>
formats: ${FORMATS.join(' ')}
`;

export async function runCli(args, { out, err }) {
  const [command, file, to, target] = args;
  const known = (command === 'detect' && args.length === 2) || (command === 'convert' && args.length === 4);
  if (!known) {
    err.write(USAGE);
    return 2;
  }
  try {
    const bytes = new Uint8Array(await fsp.readFile(file));
    if (command === 'detect') {
      out.write(`${detect(bytes) ?? 'unknown'}\n`);
      return 0;
    }
    const result = convert(bytes, to);
    await fsp.writeFile(target, result.bytes, { flag: 'wx' });
    out.write(`${JSON.stringify({ from: result.from, reading: result.reading, writing: result.writing })}\n`);
    return 0;
  } catch (error) {
    const place = error.offset ?? error.path;
    err.write(error instanceof PaperError ? `${error.code}${place === null ? '' : ` at ${place}`}\n` : `${error.message}\n`);
    return 1;
  }
}
