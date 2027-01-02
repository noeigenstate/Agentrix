// The one document every codec reads into and writes from. See chapter 2 of the task.
import { PaperError } from './errors.js';

export const KINDS = ['para', 'table', 'picture', 'file', 'sound'];
export const ROLES = ['body', 'head', 'quote'];
export const TYPES = ['text', 'number', 'bool', 'date'];
export const LAST_SECOND = 8589934591;

export const emptyDocument = () => ({ title: '', author: '', created: null, blocks: [] });

const between = (value, low, high) => Number.isSafeInteger(value) && !Object.is(value, -0) && value >= low && value <= high;
const wellFormed = (value) => typeof value === 'string' && value.isWellFormed();

// Running text: no control characters but the line feed and the tab.
export const isText = (value) => wellFormed(value) && !/[\0-\x08\x0b-\x1f\x7f]/.test(value);

// Titles and names: one line, no space at either end, at most `longest` UTF-16 units.
export const isLabel = (value, longest = 200) => wellFormed(value) && value.length <= longest
  && !/[\0-\x1f\x7f]|^ | $/.test(value);

export const isFileName = (value) => isLabel(value) && !value.includes('\\')
  && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

// A real day from 1900-01-01 to 2099-12-31, written YYYY-MM-DD.
export function isDate(value) {
  if (typeof value !== 'string' || !/^(19|20)\d\d-\d\d-\d\d$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

const CELLS = {
  text: isText,
  number: (value) => between(value, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  bool: (value) => typeof value === 'boolean',
  date: isDate,
};

function need(good, path) {
  if (!good) throw new PaperError('INVALID', { path });
}

function needFields(value, names, path) {
  need(value !== null && typeof value === 'object' && !Array.isArray(value), path);
  const keys = Object.keys(value);
  need(keys.length === names.length && names.every((name) => Object.hasOwn(value, name)), path);
}

const CHECKS = {
  para(block, path) {
    needFields(block, ['kind', 'role', 'runs'], path);
    need(ROLES.includes(block.role), `${path}.role`);
    need(Array.isArray(block.runs), `${path}.runs`);
    block.runs.forEach((run, index) => {
      const at = `${path}.runs[${index}]`;
      needFields(run, ['text', 'bold', 'italic'], at);
      need(isText(run.text) && run.text !== '', `${at}.text`);
      need(typeof run.bold === 'boolean', `${at}.bold`);
      need(typeof run.italic === 'boolean', `${at}.italic`);
      const before = block.runs[index - 1];
      need(!before || before.bold !== run.bold || before.italic !== run.italic, at);
    });
  },
  table(block, path) {
    needFields(block, ['kind', 'name', 'columns', 'rows'], path);
    need(isLabel(block.name, 60), `${path}.name`);
    need(Array.isArray(block.columns) && between(block.columns.length, 1, 255), `${path}.columns`);
    block.columns.forEach((column, index) => {
      const at = `${path}.columns[${index}]`;
      needFields(column, ['name', 'type', 'scale'], at);
      need(isLabel(column.name, 60) && column.name !== '', `${at}.name`);
      need(block.columns.findIndex(({ name }) => name === column.name) === index, `${at}.name`);
      need(TYPES.includes(column.type), `${at}.type`);
      need(between(column.scale, 0, column.type === 'number' ? 6 : 0), `${at}.scale`);
    });
    need(Array.isArray(block.rows), `${path}.rows`);
    block.rows.forEach((row, r) => {
      need(Array.isArray(row) && row.length === block.columns.length, `${path}.rows[${r}]`);
      for (let c = 0; c < row.length; c += 1) {
        need(row[c] === null || CELLS[block.columns[c].type](row[c]), `${path}.rows[${r}][${c}]`);
      }
    });
  },
  picture(block, path) {
    needFields(block, ['kind', 'width', 'height', 'palette', 'pixels'], path);
    need(between(block.width, 1, 65535), `${path}.width`);
    need(between(block.height, 1, 65535), `${path}.height`);
    need(Array.isArray(block.palette) && between(block.palette.length, 1, 256), `${path}.palette`);
    block.palette.forEach((color, index) => {
      const good = Array.isArray(color) && color.length === 3 && color.every((part) => between(part, 0, 255));
      need(good, `${path}.palette[${index}]`);
    });
    const { pixels, palette } = block;
    need(pixels instanceof Uint8Array && pixels.length === block.width * block.height, `${path}.pixels`);
    need(pixels.every((pixel) => pixel < palette.length), `${path}.pixels`);
  },
  file(block, path) {
    needFields(block, ['kind', 'name', 'modified', 'bytes'], path);
    need(isFileName(block.name), `${path}.name`);
    need(block.modified === null || between(block.modified, 0, LAST_SECOND), `${path}.modified`);
    need(block.bytes instanceof Uint8Array, `${path}.bytes`);
  },
  sound(block, path) {
    needFields(block, ['kind', 'rate', 'channels', 'bits', 'samples'], path);
    need(between(block.rate, 1, 192000), `${path}.rate`);
    need(between(block.channels, 1, 8), `${path}.channels`);
    need(block.bits === 8 || block.bits === 16, `${path}.bits`);
    const { samples } = block;
    need(samples instanceof Int16Array && samples.length % block.channels === 0, `${path}.samples`);
    need(block.bits === 16 || samples.every((sample) => sample >= -128 && sample <= 127), `${path}.samples`);
  },
};

// Throws INVALID with the path of the first thing that breaks the model.
export function checkDocument(doc) {
  needFields(doc, ['title', 'author', 'created', 'blocks'], '');
  need(isLabel(doc.title), 'title');
  need(isLabel(doc.author), 'author');
  need(doc.created === null || isDate(doc.created), 'created');
  need(Array.isArray(doc.blocks), 'blocks');
  for (let index = 0; index < doc.blocks.length; index += 1) {
    const block = doc.blocks[index];
    const path = `blocks[${index}]`;
    need(block !== null && typeof block === 'object' && KINDS.includes(block.kind), path);
    CHECKS[block.kind](block, path);
  }
}

// How much a block counts against the `units` limit.
export function unitsOf(block) {
  if (block.kind === 'para') return block.runs.reduce((sum, run) => sum + run.text.length, 0);
  if (block.kind === 'table') return block.rows.length * block.columns.length;
  if (block.kind === 'picture') return block.width * block.height;
  return block.kind === 'file' ? block.bytes.length : block.samples.length;
}

// Puts a title, author or day found in a file into the document (rule 1.9).
export function setMeta(doc, losses, field, value, offset) {
  const text = value.replace(/^ +| +$/g, '');
  if (text === '') return;
  if (doc[field] || !isLabel(text)) losses.dropped(offset);
  else doc[field] = text;
}
