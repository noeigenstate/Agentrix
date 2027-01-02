// Commands for a hub's folder.
import { TidewellError } from '../errors.js';
import { serveHub } from '../hub/http.js';
import { sheetText } from '../report/day-sheet.js';
import { permitText } from '../report/permit.js';
import { textTable } from '../report/text-table.js';
import { HOUR } from '../time/day.js';
import { toNumber } from './args.js';
import { initFolder, useHub } from './config.js';

const DEFAULT_PORT = 7420;
const HOUSEKEEPING_MS = 6 * HOUR;

function requireMonth(month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new TidewellError('USAGE', `not a month like 2026-03: ${month}`);
  return month;
}

export const hubCommands = {
  'init-hub': {
    help: 'set the folder up as a hub',
    run: (_, { dir, print }) => {
      initFolder(dir, { role: 'hub' });
      print('The hub is ready.');
    },
  },

  enrol: {
    params: ['id', 'owner'], optional: 1, help: 'let a notebook sync with this hub',
    run: ({ id, owner }, context) => {
      useHub(context.dir, context).enrol(id, owner);
      context.print(`${id} enrolled`);
    },
  },

  notebooks: {
    help: 'list the enrolled notebooks',
    run: (_, context) => {
      const rows = useHub(context.dir, context).notebooks().map(({ id, owner }) => [id, owner]);
      context.print(textTable([{ title: 'Id' }, { title: 'Owner' }], rows).trimEnd());
    },
  },

  sheet: {
    params: ['well', 'day'], help: 'print the sheet of a well for a station day',
    run: ({ well, day }, context) => context.print(sheetText(well, day, useHub(context.dir, context).sheet(well, day)).trimEnd()),
  },

  sheets: {
    help: 'list the sheets there are',
    run: (_, context) => {
      for (const { well, day } of useHub(context.dir, context).sheets()) context.print(`${well} ${day}`);
    },
  },

  permit: {
    params: ['month'], help: 'the discharge report of a month',
    run: ({ month }, context) => context.print(permitText(useHub(context.dir, context), requireMonth(month)).trimEnd()),
  },

  housekeeping: {
    help: 'compact the log and store the sheet index',
    run: (_, context) => {
      const { dropped } = useHub(context.dir, context).housekeeping();
      context.print(`${dropped} entries dropped`);
    },
  },

  'hub-status': {
    help: 'figures about the hub',
    run: (_, context) => {
      for (const [name, value] of Object.entries(useHub(context.dir, context).status())) context.print(`${name}: ${value}`);
    },
  },

  serve: {
    options: { port: 'text', host: 'text' }, help: `answer notebooks over HTTP, on port ${DEFAULT_PORT} unless told otherwise`,
    run: async ({ port = String(DEFAULT_PORT), host }, context) => {
      const hub = useHub(context.dir, context);
      const server = await serveHub(hub, { port: toNumber(port, '--port'), ...(host && { host }) });
      context.print(`Listening on port ${server.port}`);
      const timer = setInterval(() => hub.housekeeping(), HOUSEKEEPING_MS);
      await context.untilStopped();
      clearInterval(timer);
      await server.close();
    },
  },
};
