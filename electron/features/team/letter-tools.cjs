// The tools of a project's two positions, carried beside the local helper only: no server gets them. Here a position's list and calls are
// kept to its rights; main decides once more, by the bound pane, on all that reaches it (dispatch-registration.cjs, letters.cjs).
const READS = ['memory_search', 'memory_get', 'task_board', 'file_history', 'check_result', 'propose_memory'];
const RESEARCHER = new Set(['start_role', 'start_roles', 'discuss', 'roles_status', 'wait_roles', 'role_result', 'stop_role', 'edit_team', 'schedule', ...READS]);
const WRITES = ['readOnly', 'allow', 'autoAllowTests', 'worktree', 'from'];
// A task letter on its way to start_role (role-tools.cjs): the owner's words, and the number the run is saved with (`link`). No argument of a model can hold a symbol.
const LETTER = Symbol.for('letter');
const LOST = 'Agentrix did not accept this conversation as the project\'s position, so nothing was done.';
const UNSURE = 'The connection broke while Agentrix worked on it. Look before you do it again: it may have been done.';

const without = (fields, names) => Object.fromEntries(Object.entries(fields).filter(([name]) => !names.includes(name)));
const withProperties = (schema, properties) => ({ ...schema, properties });

function letterTools(definition) {
  const words = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, ...(description && { description }) });
  const task = description => ({ type: 'integer', minimum: 1, description });
  const text = words(20000);
  return {
    researcher: [
      [definition('hand_over', 'Hand a task to the Engineering Manager as soon as the owner wants something changed. The owner\'s words and pictures of this turn '
        + 'go with it verbatim: never copy them. No parts, files or order of work. It is saved when this answers and never interrupts the manager. '
        + 'Then tell the owner in one sentence what you handed over.',
        { title: words(200), note: { ...text, description: 'Only what the owner\'s words do not say. Required in a turn without them.' },
          task: task('A change to this task instead of a new one'), first: { type: 'boolean', description: 'Before other waiting letters' } }, ['title']),
      ({ title, note, task: no, first }) => ['letters.send', { kind: no === undefined ? 'task' : 'change', title, text: note, task: no, first }]],
      [definition('tell_manager', 'Write to the Engineering Manager: advice, the answer to a question or objection, or a direct word of the owner. It never interrupts the manager.',
        { text, task: task('The task it is about; needed to answer a question or objection') }, ['text']),
      ({ text: said, task: no }) => ['letters.send', { kind: 'word', text: said, task: no }]],
      [definition('stop_manager', 'Stop the Engineering Manager and every member it started at once, as the stop button does; your own members go on. '
        + 'Changed files stay as they are, and nothing starts again until you hand over new work of the owner\'s, from this same message too; '
        + 'tasks under way or waiting then stay paused until you hand them over by number. Only when the owner asked for it.', { reason: words(1000) }, ['reason']),
        ({ reason }) => ['letters.stop', { reason }]],
      [definition('manager_status', 'Read the handed-over tasks with their state and last report, and the manager\'s members at work (status unknown: their record cannot be read). Wakes nobody.', {}, [], true),
        () => ['letters.status', {}]],
    ],
    manager: [
      [definition('report', 'Report on a task letter to the Researcher, who tells the owner: done or failed at its end, question when the owner has to decide, '
        + 'objection once when you advise against it. You never write to the owner.',
        { task: task('The number in the task letter; leave out only for work begun before there was a Researcher'),
          status: { type: 'string', enum: ['done', 'failed', 'question', 'objection'] }, text,
          options: { type: 'array', items: words(300), maxItems: 10, description: 'The choices of a question' } }, ['status', 'text']),
      ({ task: no, status, text: said, options = [] }) => ['letters.send', { task: no, text: [said, ...options.map(option => `- ${option}`)].join('\n'),
        ...(['done', 'failed'].includes(status) ? { kind: 'report', result: status } : { kind: status }) }]],
    ],
  };
}

// start_role and start_roles as a position sees them.
function shownTool(tool, position) {
  const { inputSchema } = tool, { properties } = inputSchema, { roles } = properties;
  if (position === 'researcher') {
    const items = roles && withProperties(roles.items, without(roles.items.properties, WRITES));
    return { ...tool, description: 'Start a member that only reads: it changes no file, whatever its role may do elsewhere. Agentrix wakes you when it ends.'
      + (roles ? ' 1-20 roles with start_role\'s fields, up to 4 per seat.' : ' Up to 4 parallel runs per seat.'),
    inputSchema: withProperties(inputSchema, { ...without(properties, WRITES), ...(roles && { roles: { ...roles, items } }) }) };
  }
  return { ...tool, inputSchema: withProperties(inputSchema, { ...without(properties, ['toOwner']),
    ownerMessage: { type: 'boolean', description: 'Attach the owner\'s words and pictures of your task letter verbatim. Use brief only for this role\'s part.' },
    ownerTask: { type: 'integer', minimum: 1, description: 'The number of the task letter this work and ownerMessage belong to; needed when several are open' } }) };
}

function readOnlyStart(role) {
  if (role?.readOnly === false || role?.allow?.length || role?.worktree !== undefined || role?.from !== undefined) {
    throw new Error('The Researcher starts only members that read. Hand work that changes files to the Engineering Manager with hand_over.');
  }
  return { ...role, readOnly: true, allow: [] };
}

// Each tool takes its own form alone, so what starts is what was looked at here.
function readOnlyStarts(name, args) {
  if (name === 'start_role' ? 'roles' in args : !Array.isArray(args.roles)) throw new Error('Start one member with start_role, or several with start_roles and its list.');
  if (name === 'start_role') return readOnlyStart(args);
  const { roles, ...shared } = args;
  readOnlyStart(shared);
  return { ...args, roles: roles.map(readOnlyStart) };
}

// roles: the lead's tools of today. A project with one lead keeps them and never loads this file.
function positionTools(roles, { position, bootstrap, cwd, conductor, control, definition, validInput }) {
  const researcher = position === 'researcher';
  async function ask(method, payload) {
    if (!conductor()) throw new Error('Conductor mode is off: the positions are unavailable.');
    const answer = await control(bootstrap, { cwd, leadControl: true }, method, payload).catch(error => { throw new Error(error.uncertain ? UNSURE : LOST); });
    if (answer?.refused || answer?.available === false) throw new Error(answer.refused ?? 'Agentrix cannot do this right now. Nothing was done.');
    return answer;
  }
  async function managerStart({ ownerTask, ...args }) {
    if (args.toOwner || args.roles?.some?.(role => role?.toOwner)) throw new Error('The Engineering Manager starts no role that answers the owner: report to the Researcher with report.');
    const { inputs, task } = await ask(args.ownerMessage === true ? 'letters.words' : 'letters.task', { task: ownerTask });
    const letter = { inputs, link: task && { ownerTask: task } };
    return Array.isArray(args.roles) ? { ...args, roles: args.roles.map(role => ({ ...role, [LETTER]: letter })) } : { ...args, [LETTER]: letter };
  }
  const starts = (name, args) => researcher ? readOnlyStarts(name, args) : managerStart(args);
  const own = letterTools(definition)[position];
  const tools = Object.fromEntries(Object.entries(roles.tools).map(([name, run]) => {
    if (researcher && !RESEARCHER.has(name)) {
      return [name, async () => { throw new Error(`The Researcher has no ${name}: this work is the Engineering Manager's. Hand it over with hand_over.`); }];
    }
    return [name, ['start_role', 'start_roles'].includes(name) ? async (args = {}, signal) => run(await starts(name, args), signal) : run];
  }));
  for (const [{ name, inputSchema }, request] of own) {
    tools[name] = async (args = {}) => {
      if (!validInput(args, inputSchema)) throw new Error(`Invalid ${name} arguments`);
      return ask(...request(args));
    };
  }
  const shown = own.map(([tool]) => ({ ...tool, _meta: { 'anthropic/alwaysLoad': true } }));
  return { tools, list: () => [...shown, ...roles.list().filter(tool => !researcher || RESEARCHER.has(tool.name))
    .map(tool => ['start_role', 'start_roles'].includes(tool.name) ? shownTool(tool, position) : tool)] };
}

module.exports = { positionTools };
