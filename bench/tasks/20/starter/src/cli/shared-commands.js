// Commands that work in both kinds of folder.
import { formatValue } from '../domain/measures.js';
import { listWells } from '../domain/wells.js';
import { readingsCsv } from '../report/csv.js';
import { findGaps, joinDays } from '../report/gaps.js';
import { textTable } from '../report/text-table.js';
import { historyText } from '../report/well-history.js';
import { formatMinute } from '../time/format.js';
import { oneLine, shorten } from '../util/text.js';
import { useEither } from './config.js';

const READINGS = [{ title: 'Reading' }, { title: 'Well' }, { title: 'Taken' }, { title: 'Measure' }, { title: 'Value', right: true },
  { title: 'Quality' }, { title: 'Note' }];

const rowOf = reading => [reading.id + (reading.withdrawn ? ' (withdrawn)' : ''), reading.well, formatMinute(reading.takenAt),
  reading.measure, formatValue(reading.measure, reading.value), reading.quality, shorten(oneLine(reading.note), 50)];

export const sharedCommands = {
  wells: {
    params: ['stretch'], optional: 1, help: 'list the wells',
    run: ({ stretch }, { print }) => {
      for (const { id, name, stretch: part, depth } of listWells(stretch)) print(`${id} ${name} (${part}, ${depth} m)`);
    },
  },

  list: {
    options: { well: 'text', all: 'flag' }, help: 'list readings; --all shows withdrawn ones too',
    run: ({ well, all = false }, context) => {
      const readings = useEither(context.dir, context).readings({ withdrawn: all })
        .filter(reading => well === undefined || reading.well === well);
      context.print(textTable(READINGS, readings.map(rowOf)).trimEnd());
    },
  },

  csv: {
    help: 'print all readings for a spreadsheet',
    run: (_, context) => context.print(readingsCsv(useEither(context.dir, context).readings()).trimEnd()),
  },

  gaps: {
    params: ['first', 'last'], options: { stretch: 'text' }, help: 'wells without a level reading on some station days',
    run: ({ first, last, stretch }, context) => {
      const gaps = findGaps(useEither(context.dir, context).readings(), { first, last, stretch });
      for (const { well, name, days } of gaps) context.print(`${well} ${name}: ${joinDays(days)}`);
      if (!gaps.length) context.print('No gaps.');
    },
  },

  history: {
    params: ['well', 'measure'], help: 'one measure of a well day by day',
    run: ({ well, measure }, context) =>
      context.print(historyText(useEither(context.dir, context).readings(), well, measure).trimEnd()),
  },
};
