// The lead's `schedule` tool. The desktop keeps and tells the jobs (index.cjs) and refuses in words. Carried beside the local helper only, so this file loads no other.
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const UNSURE = 'The connection broke while Agentrix worked on it. Call schedule with list before you do it again: it may have been done.';

const NATIVE = 'Conductor mode is off: schedule is unavailable.';

// run: conductor() tells the mode this lead runs in; control (agents/dispatch-control.cjs requestControl) makes one request of it to main.
function scheduleTool(definition, validInput) {
  const time = description => ({ type: 'string', minLength: 1, maxLength: 20, description });
  const part = (properties, description) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties, description });
  const tool = definition('schedule', 'Keep a job of this conversation for later or for again and again, as a standing order of the owner: unlike the jobs of your own program it '
    + 'outlives a restart and an update of the app. Agentrix tells you its text when it is due and you are idle; what came due while the app was closed is told once after the start. '
    + 'add takes text and exactly one of at, every, daily, weekly. remove takes the id list shows. All times are this computer\'s local time. At most 20 jobs.',
  { action: { type: 'string', enum: ['add', 'list', 'remove'] },
    text: { type: 'string', minLength: 1, maxLength: 4000, description: 'What to do then, complete in itself: this conversation may not be remembered' },
    at: time('Once: YYYY-MM-DD HH:MM'),
    every: part({ minutes: { type: 'integer', minimum: 10, maximum: 527040 } }, 'Again and again after so many minutes'),
    daily: time('Every day: HH:MM'),
    weekly: part({ days: { type: 'array', minItems: 1, maxItems: 7, items: { type: 'string', enum: DAYS } }, time: time('HH:MM') }, 'On these days of every week'),
    id: { type: 'string', minLength: 1, maxLength: 40 } }, ['action']);
  return { tool, async run(args, conductor, control, bootstrap, cwd) {
    if (!conductor()) throw new Error(NATIVE);
    if (!validInput(args, tool.inputSchema)) throw new Error('Invalid schedule arguments');
    const answer = await control(bootstrap, { cwd, leadControl: true }, 'schedule', args).catch(error => {
      if (error.category === 'dispatch.conductor_off') throw new Error(NATIVE);
      return error.uncertain ? { refused: UNSURE } : null;
    });
    if (!answer || answer.refused || answer.available === false) throw new Error(answer?.refused ?? 'Agentrix cannot do this right now. Nothing was done.');
    return answer;
  } };
}

module.exports = { scheduleTool };
