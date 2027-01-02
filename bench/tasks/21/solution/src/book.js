// One book: checks a call, runs it on the data, and keeps a log that can rebuild everything.
import * as check from './check.js';
import { closing } from './closing.js';
import { BookError } from './errors.js';
import { facts } from './facts.js';
import { queries } from './queries.js';
import { emptyState } from './state.js';
import { enterRows } from './tables.js';
import { terms } from './terms.js';

const { int, object, optional } = check;
const STEPS = { ...terms, ...facts, ...closing };
const OPTIONS = { home: check.currency, digits: int(0, 3), firstMonth: check.anyMonth, payUnit: optional(int(1, 1_000_000)) };
const anything = (value) => value;
const ROOT = { format: check.oneOf('splitbook'), version: int(1, 1), options: anything, log: check.list(0, Infinity, anything) };
const stepList = check.list(1, 200, object({ op: check.oneOf(...Object.keys(STEPS)), input: optional(anything) }));
const entry = object({ op: check.oneOf(...Object.keys(STEPS), 'batch', 'importSales'), input: anything });

const readInput = ({ spec }, input, state) => object(spec)(input === undefined ? {} : input, state.firstMonth);

// Runs steps on `state`; an error says which step it came from. Inputs are put into their plain form on the way.
function runSteps(state, steps) {
  return steps.map((step, index) => {
    try {
      step.input = readInput(STEPS[step.op], step.input, state);
      return structuredClone(STEPS[step.op].run(state, step.input) ?? {});
    } catch (error) {
      if (error instanceof BookError) error.index = index;
      throw error;
    }
  });
}

class Book {
  constructor(options) {
    this.options = object(OPTIONS)(options);
    this.state = emptyState(this.options);
    this.log = [];
  }

  // Steps check everything before they change anything, so only calls made of several steps need a copy to work on.
  write(op, given) {
    if (op === 'batch') return this.batch(given);
    if (op === 'importSales') return this.importSales(given);
    const input = readInput(STEPS[op], given, this.state), result = STEPS[op].run(this.state, input) ?? {};
    this.log.push({ op, input });
    return structuredClone(result);
  }

  batch(given) {
    const input = readInput({ spec: { steps: stepList } }, given, this.state), draft = structuredClone(this.state);
    const results = structuredClone(runSteps(draft, input.steps));
    this.state = draft;
    this.log.push({ op: 'batch', input });
    return { results };
  }

  importSales(given) {
    const input = readInput({ spec: { text: check.anyText, dryRun: optional(check.flag) } }, given, this.state);
    const draft = structuredClone(this.state), counts = enterRows(draft, input.text);
    if (!input.dryRun) {
      this.state = draft;
      this.log.push({ op: 'importSales', input: { text: input.text } });
    }
    return counts;
  }

  read(name, given) {
    return structuredClone(queries[name].run(this.state, readInput(queries[name], given, this.state)));
  }

  text() {
    return JSON.stringify({ format: 'splitbook', version: 1, options: this.options, log: this.log });
  }
}

const WRITES = [...Object.keys(STEPS), 'batch', 'importSales'];
export const METHODS = [...WRITES, ...Object.keys(queries), 'exportBook'];

function open(inner) {
  const book = {};
  for (const op of WRITES) book[op] = (input) => inner.write(op, input);
  for (const name of Object.keys(queries)) book[name] = (input) => inner.read(name, input);
  book.exportBook = (input) => {
    readInput({ spec: {} }, input, inner.state);
    return inner.text();
  };
  return book;
}

export const createBook = (options) => open(new Book(options));

const refuse = (index) => check.fail('IMPORT', index === null ? 'not a book' : `log entry ${index} cannot be done`, { index });

// Runs `work`, turning a refusal into IMPORT at `index`.
function importing(index, work) {
  try {
    return work();
  } catch (error) {
    if (error instanceof BookError || error instanceof SyntaxError) refuse(index);
    throw error;
  }
}

export function loadBook(text) {
  const [inner, log] = importing(null, () => {
    const root = object(ROOT)(JSON.parse(check.anyText(text)));
    return [new Book(root.options), root.log];
  });
  log.forEach((logged, index) => importing(index, () => {
    const { op, input } = entry(logged);
    if (op === 'importSales' && input?.dryRun) refuse(index);
    inner.write(op, input);
  }));
  return open(inner);
}
