// Commands for a notebook's folder. Each gets its parsed arguments and a context { dir, print, now, link, readFile }.
import { TidewellError } from '../errors.js';
import { importPaperSheet } from '../import/paper-sheet.js';
import { formatSpan, parseTime } from '../time/format.js';
import { toNumber } from './args.js';
import { initFolder, useNotebook } from './config.js';

const changesFrom = ({ value, note, quality }) => ({
  ...(value !== undefined && { value: toNumber(value, '--value') }),
  ...(note !== undefined && { note }),
  ...(quality !== undefined && { quality }),
});

export const notebookCommands = {
  'init-notebook': {
    params: ['id', 'hub'], help: 'set the folder up as a notebook of the hub at an address',
    run: ({ id, hub }, { dir, print }) => {
      initFolder(dir, { role: 'notebook', id, hub });
      print(`Notebook ${id} is ready. Enrol it at the hub before the first sync.`);
    },
  },

  record: {
    params: ['well', 'measure', 'value'], options: { note: 'text', quality: 'text', at: 'text' }, help: 'record a reading',
    run: ({ well, measure, value, note, quality, at }, context) => {
      const id = useNotebook(context.dir, context).record({ well, measure, value: toNumber(value, 'value'),
        ...changesFrom({ note, quality }), ...(at !== undefined && { takenAt: parseTime(at) }) });
      context.print(id);
    },
  },

  amend: {
    params: ['reading'], options: { value: 'text', note: 'text', quality: 'text' }, help: 'change a reading',
    run: ({ reading, ...changes }, context) => {
      useNotebook(context.dir, context).amend(reading, changesFrom(changes));
      context.print(`${reading} amended`);
    },
  },

  withdraw: {
    params: ['reading'], help: 'withdraw a reading',
    run: ({ reading }, context) => {
      useNotebook(context.dir, context).withdraw(reading);
      context.print(`${reading} withdrawn`);
    },
  },

  'import-paper': {
    params: ['file'], help: 'record a typed-up paper sheet',
    run: ({ file }, context) => {
      const ids = importPaperSheet(useNotebook(context.dir, context), context.readFile(file));
      context.print(`${ids.length} readings recorded`);
    },
  },

  sync: {
    help: 'exchange changes with the hub',
    run: async (_, context) => {
      const { ok, reason, received, delivered } = await useNotebook(context.dir, context).sync();
      if (!ok) throw new TidewellError(reason, `the sync stopped after ${delivered} sent and ${received} received; run it again`);
      context.print(`${delivered} sent, ${received} received`);
    },
  },

  waiting: {
    help: 'what the notebook still has to send',
    run: (_, context) => {
      const { id, waiting, refused, ahead } = useNotebook(context.dir, context).status();
      context.print(`${id}: ${waiting} waiting, ${refused} refused${ahead ? `, stamps ${formatSpan(ahead)} ahead` : ''}`);
    },
  },

  refused: {
    help: 'the changes the hub would not take',
    run: (_, context) => {
      for (const { op, reason } of useNotebook(context.dir, context).refused()) {
        context.print(`${op.number} ${op.type} ${op.reading}: ${reason}`);
      }
    },
  },
};
