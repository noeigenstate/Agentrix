import * as tar from './codecs/tar.js';
import * as hex from './codecs/hex.js';
import * as pcx from './codecs/pcx.js';
import * as gif from './codecs/gif.js';
import * as dbf from './codecs/dbf.js';
import * as slk from './codecs/slk.js';
import * as tape from './codecs/tape.js';
import * as aiff from './codecs/aiff.js';
import * as voc from './codecs/voc.js';
import * as rtf from './codecs/rtf.js';
import * as ws from './codecs/ws.js';
import * as mail from './codecs/mail.js';
import { PaperError } from './errors.js';

export { PaperError } from './errors.js';
export { checkDocument } from './model.js';

const CODECS = { tar, hex, pcx, gif, dbf, slk, tape, aiff, voc, rtf, ws, mail };
export const FORMATS = Object.keys(CODECS);

export function codecOf(format) {
  if (!Object.hasOwn(CODECS, format)) throw new PaperError('INVALID', { path: 'format' });
  return CODECS[format];
}

// The first format whose probe says yes, or null.
export const detect = (bytes) => FORMATS.find((format) => CODECS[format].probe(bytes)) ?? null;

export function convert(bytes, to, { from = detect(bytes), limits } = {}) {
  const target = codecOf(to);
  const read = codecOf(from).parse(bytes, { limits });
  const written = target.write(read.doc, { limits });
  return { from, bytes: written.bytes, reading: read.losses, writing: written.losses };
}
