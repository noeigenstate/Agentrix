// Several researchers answer one question at once. The desktop alone decides who they are and on which model (routing/discussion.cjs) or refuses
// in words; here each gets its brief and starts as an ordinary read-only role. Carried beside the local helper only: no server gets it.
const { randomUUID } = require('node:crypto');
const { DISCUSSION_FIELDS } = require('./edit-team.cjs');

// The agent, model and depth of one start, in place of its seat's own, and the discussion it belongs to (one group on the page). No argument of a model can hold a symbol.
const ROUTE = Symbol.for('route');
const QUESTION_LIMIT = 20000, TITLE_LIMIT = 60, SHOWN_LIMIT = 200;

const briefOf = (question, number) => `You are one of ${number} researchers who answer the same question on their own: none sees another's work, and one reader compares all answers.
Give your recommendation first, then your reasons. Show the evidence for each claim: file and line, a command's output, or a source. Say what you could not check.
Here you answer as a researcher, whatever your role otherwise does or says about commands. Read the project yourself, also by commands that only read or search. Change nothing.
If you cannot open something, name it in your answer and go on with what you have: do not ask for it, and hand back no needsDecision for it.

# The question

${question}`;

// The question's first words, cut between two words where it has any.
function headOf(question, limit) {
  const line = question.trim().replace(/\s+/g, ' '), chars = [...line];
  if (chars.length <= limit) return line;
  const cut = chars.slice(0, limit - 1).join('');
  return cut.slice(0, cut.includes(' ') ? cut.lastIndexOf(' ') : undefined) + '…';
}

// ask(method, payload): one request of this lead to main. startRoles({ roles }, signal): the start_roles tool.
function discussTool({ definition, validInput, ask, startRoles }) {
  const tool = definition('discuss', 'Several researchers answer one question at the same time, each on its own and read-only. Use it when the owner asks for several '
    + 'researchers, or names a number or models for it. Leave out what the owner did not name: the project\'s setting, else 3 read-only members on their own models, fills it. '
    + 'Two or more members named without a number all take part. '
    + 'Then tell the owner so in one line, with what a note in the answer says of the setting, and end your turn: '
    + 'Agentrix wakes you once with all answers, and you write one summary: what is agreed, what is disputed, your recommendation, the gaps. '
    + 'Credit a point only to those whose own answer says it.',
  { question: { type: 'string', minLength: 1, maxLength: QUESTION_LIMIT, description: 'The whole question with all the researchers must know: they see nothing of this conversation' },
    ...DISCUSSION_FIELDS }, ['question']);
  const unanswered = error => {
    if (error.category === 'dispatch.conductor_off') throw new Error('Conductor mode is off: discuss is unavailable.');
    return {};
  };
  return { tool, async run(args, signal) {
    if (!validInput(args, tool.inputSchema) || !args.question.trim()) {
      throw new Error('discuss takes a question of 1 to 20,000 characters and, if wanted, count (2 to 12), members (seat ids) and models '
        + '(1 to 12 of model, effort, count). Nothing was started.');
    }
    signal?.throwIfAborted();
    const { question, ...fields } = args;
    const { people, note, refused } = await ask('discussion.plan', fields).catch(unanswered);
    if (refused) throw new Error(refused);
    if (!people) throw new Error('Agentrix did not answer who takes part. Nothing was started: try again.');
    signal?.throwIfAborted();
    const brief = briefOf(question, people.length), head = headOf(question, TITLE_LIMIT);
    const discussion = { id: randomUUID(), of: people.length, question: headOf(question, SHOWN_LIMIT) };
    const roles = people.map(({ seat, ...route }, index) => ({ seat, title: `Discussion ${index + 1}/${people.length}: ${head}`, brief, readOnly: true, [ROUTE]: { ...route, discussion } }));
    const answer = await startRoles({ roles }, signal);
    // The started ones come in the order they were given, without those that failed.
    const failed = new Set(answer.failed.map(item => item.index)), begun = people.filter((_person, index) => !failed.has(index));
    return { ...answer, ...(note && { note }), researchers: answer.started.map(({ id, seat }, index) => ({ id, seat, model: begun[index].model, effort: begun[index].effort })) };
  } };
}

module.exports = { discussTool, ROUTE };
