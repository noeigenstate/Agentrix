const { routingCommand } = require('../agents/agent-command.cjs');
const { commandRefusal, REPOSITORY } = require('../agents/refused-commands.cjs');
const { listAgentCommands } = require('../../agent-commands.cjs');
const path = require('node:path');
const local = new Set(['compact', 'context', 'clear', 'reset', 'new']);
const controls = new Set(['clear', 'reset', 'new']);
const nameOf = value => typeof value === 'string' ? value.replace(/^\//, '') : '';
function claudeCommands(rows, fallback, terminal, clean = value => value) {
  const files = new Map(fallback.map(row => [nameOf(row.name), row]));
  const blocked = new Set((terminal || []).map(nameOf));
  // No session loads the owner's personal command files, so before the CLI has listed its commands they are left out.
  const candidates = [...(rows ?? fallback.filter(row => row.source !== 'user' && (row.view === 'reading' || local.has(nameOf(row.name))))),
    ...fallback.filter(row => controls.has(nameOf(row.name)))];
  const clear = files.get('clear');
  if (clear) for (const name of ['reset', 'new']) candidates.push({ ...clear, name });
  // A CLI that marks its own commands lists the repository's unmarked.
  const marked = new Set((rows || []).filter(row => row?.builtin).map(row => nameOf(row.name)));
  const ofRepository = name => REPOSITORY.has(files.get(name)?.source) || !!rows && marked.size > 0 && !marked.has(name);
  const result = new Map();
  // SDK built-ins win a same-name collision, as the CLI resolves typed input.
  for (const row of candidates.filter(row => row && typeof row === 'object').slice(0, 600).sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin))) {
    const name = nameOf(row.name), file = files.get(name);
    if (!/^[\w][\w:.-]{0,159}$/.test(name) || routingCommand(name) || name.startsWith('__') || blocked.has(name) && !controls.has(name) || result.has(name)
      || row.builtin && /^\(removed\)/i.test(row.description || '')) continue;
    if (!terminal && file?.view === 'terminal' && !local.has(name)) continue;
    const refused = commandRefusal('claude', name);
    if (refused && (!ofRepository(name) || commandRefusal('claude', name, [{ name: '/' + name, source: 'project' }]))) continue;
    // What the CLI lists under a personal file's name is not that file. A repository's command under a refused name says it is one.
    const known = rows && file?.source === 'user' ? null : file?.source;
    const source = row.builtin ? 'builtin' : refused ? 'project' : known || row.source || 'skill';
    result.set(name, { name: clean('/' + name), description: clean(String(row.description || file?.description || '')).slice(0, 1024),
      source: ['builtin', 'project', 'user', 'skill'].includes(source) ? source : 'skill', view: 'reading' });
  }
  return [...result.values()].slice(0, 300);
}
// The repository's own commands and skills from its files, for a CLI that is not open yet. No personal folder is read: none is named.
async function repositoryCommands(cwd) {
  const rows = await listAgentCommands({ agent: 'claude', projectPath: cwd, claudeHome: path.join(cwd, '.claude', 'none') });
  return rows.filter(row => REPOSITORY.has(row.source));
}
module.exports = { claudeCommands, repositoryCommands };
