// Layer 5 — the command line and its reports, over the client of layer 4.
// Contract: docs/interfaces.md, "5. 命令行与报表".

class UsageError extends Error {}

const hm = minutes => `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
const hours = minutes => (minutes / 60).toFixed(2);
const csvField = text => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function parseMinutes(text) {
  if (/^\d+$/.test(text)) return Number(text);
  const match = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text);
  if (!match || (match[1] === undefined && match[2] === undefined)) throw new UsageError(`bad duration: ${text}`);
  return Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
}

const REPORTS = {
  text: ({ projects, totalMinutes }) => [...projects.map(item => `${hm(item.minutes)}  ${item.project}`), `${hm(totalMinutes)}  total`],
  csv: ({ projects, totalMinutes }) => [
    'project,minutes,hours,entries',
    ...projects.map(item => [csvField(item.project), item.minutes, hours(item.minutes), item.entries].join(',')),
    ['TOTAL', totalMinutes, hours(totalMinutes), projects.reduce((sum, item) => sum + item.entries, 0)].join(','),
  ],
  md: ({ projects, totalMinutes }) => [
    '| Project | Time | Share |',
    '| --- | ---: | ---: |',
    ...projects.map(item => `| ${item.project.replaceAll('|', '\\|')} | ${hm(item.minutes)} | ${(item.minutes * 100 / totalMinutes).toFixed(1)}% |`),
    `| **Total** | ${hm(totalMinutes)} | 100.0% |`,
  ],
};

const COMMANDS = {
  log: {
    args: 2, options: ['date', 'note'],
    async run(client, [project, duration], { date, note }) {
      const entry = await client.logTime(defined({ project, minutes: parseMinutes(duration), date, note }));
      return [`logged #${entry.id} ${entry.project} ${hm(entry.minutes)} on ${entry.date}`];
    },
  },
  list: {
    args: 0, options: ['project', 'from', 'to'],
    async run(client, _, filter) {
      const entries = await client.listEntries(filter);
      if (!entries.length) return ['no entries'];
      return entries.map(entry => `#${entry.id}  ${entry.date}  ${hm(entry.minutes)}  ${entry.project}${entry.note ? `  ${entry.note}` : ''}`);
    },
  },
  rm: {
    args: 1, options: [],
    async run(client, [id]) {
      if (!/^\d+$/.test(id)) throw new UsageError(`bad id: ${id}`);
      await client.deleteEntry(Number(id));
      return [`removed #${id}`];
    },
  },
  report: {
    args: 0, options: ['from', 'to', 'format'],
    async run(client, _, { format = 'text', ...range }) {
      if (!Object.hasOwn(REPORTS, format)) throw new UsageError(`unknown format: ${format}`);
      const summary = await client.summary(range);
      return summary.projects.length ? REPORTS[format](summary) : ['no entries'];
    },
  },
};

function parseArgs(argv, allowed) {
  const positional = [], options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const name = arg.slice(2);
    if (!allowed.includes(name)) throw new UsageError(`unknown option ${arg}`);
    if (index + 1 >= argv.length) throw new UsageError(`${arg} needs a value`);
    options[name] = argv[++index];
  }
  return { positional, options };
}

export async function runCli(argv, { client, stdout, stderr }) {
  try {
    const [command, ...rest] = argv;
    if (!Object.hasOwn(COMMANDS, command ?? '')) throw new UsageError(command ? `unknown command ${command}` : 'missing command');
    const spec = COMMANDS[command];
    const { positional, options } = parseArgs(rest, spec.options);
    if (positional.length !== spec.args) throw new UsageError(`${command} takes ${spec.args} argument(s)`);
    stdout.write((await spec.run(client, positional, options)).join('\n') + '\n');
    return 0;
  } catch (error) {
    stderr.write(`error: ${error.message}\n`);
    return error instanceof UsageError ? 2 : 1;
  }
}
