import { PaperError } from './errors.js';
import { checkDocument, unitsOf } from './model.js';

export const DEFAULT_LIMITS = Object.freeze({ inputBytes: 67108864, blocks: 10000, units: 16777216 });

function limitsOf(options) {
  const given = options?.limits ?? {};
  for (const [name, value] of Object.entries(given)) {
    const good = Object.hasOwn(DEFAULT_LIMITS, name) && Number.isInteger(value) && value >= 1 && value <= DEFAULT_LIMITS[name];
    if (!good) throw new PaperError('INVALID', { path: `limits.${name}` });
  }
  return { ...DEFAULT_LIMITS, ...given };
}

// First line of every parse: checks the input and returns the meter that the blocks are counted on.
export function startReading(bytes, options) {
  const limits = limitsOf(options);
  if (!(bytes instanceof Uint8Array)) throw new PaperError('INVALID');
  if (bytes.length > limits.inputBytes) throw new PaperError('LIMIT', { offset: limits.inputBytes });
  const used = { blocks: 0, units: 0 };
  const count = (name, amount, offset) => {
    used[name] += amount;
    if (used[name] > limits[name]) throw new PaperError('LIMIT', { offset });
  };
  return {
    block: (offset) => count('blocks', 1, offset),
    units: (amount, offset) => count('units', amount, offset),
  };
}

// First line of every write: checks the document and its size.
export function startWriting(doc, options) {
  const limits = limitsOf(options);
  checkDocument(doc);
  const units = doc.blocks.reduce((sum, block) => sum + unitsOf(block), 0);
  if (doc.blocks.length > limits.blocks || units > limits.units) throw new PaperError('LIMIT');
}
