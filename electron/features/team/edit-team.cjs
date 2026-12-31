// The lead's changes of its project's team. The desktop decides them (routing/team-edit.cjs) and answers a refusal in words.
// Carried beside the local helper only: no server gets it.

// The fields of a discussion, for its setting here and for the discuss tool. The desktop says in words what of them does not fit.
const seatId = { type: 'string', minLength: 1 }, entry = { type: 'object', additionalProperties: false, required: ['model'], properties: {
  model: { type: 'string', minLength: 1 }, effort: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1, maximum: 12 } } };
const DISCUSSION_FIELDS = {
  count: { type: 'integer', minimum: 2, maximum: 12, description: 'How many researchers' },
  members: { type: 'array', minItems: 1, maxItems: 12, items: seatId, description: 'Seat ids of read-only members whose duty fits, never more than the number; fewer take turns' },
  models: { type: 'array', minItems: 1, maxItems: 12, items: entry,
    description: 'Model ids or names. One without count is for everyone; else each has a count, and these add up to the number of researchers' },
};

function editTeamTool(definition, validInput) {
  const string = { type: 'string', minLength: 1 }, oneOf = (...values) => ({ type: 'string', enum: values });
  const tool = definition('edit_team', 'Change a role of this project\'s team. When the task needs a role the team lacks, tell the owner in one sentence, '
    + 'then start it in the same turn. Works in any turn. '
    + 'create takes name and description, or from (a role to copy), and answers the new seat id. '
    + 'change sets only what you pass. Leave model and effort out for the team\'s own choice. access all, or wider than before (new: scoped), answers asking: '
    + 'it holds only once the owner allows it in the conversation. The owner can undo each change. '
    + 'split_lead and join_leads take nothing else and only when the owner asked for it: split_lead gives the project two leads, a Researcher who talks with '
    + 'the owner and an Engineering Manager who runs the work; join_leads makes them one again. '
    + 'discussion sets what discuss takes when the owner names nothing ("from now on five, two of them on ..."): count, members, models; '
    + 'what you leave out stays, null clears a field. Two or more members named without a number all take part.',
    { action: oneOf('create', 'change', 'enable', 'disable', 'remove', 'split_lead', 'join_leads', 'discussion'), role: { ...string, description: 'Seat id, not for create' }, name: string,
      description: { ...string, description: 'What the role does and hands back' }, access: oneOf('read', 'scoped', 'all'),
      model: string, effort: string, from: string, ...DISCUSSION_FIELDS }, ['action']);
  return { tool, async run(args, conductor, control, bootstrap, cwd) {
    // Not every CLI takes a schema with null in it, so the description alone tells of it.
    const given = Object.fromEntries(Object.entries(args).filter(([key, value]) => value !== null || !Object.hasOwn(DISCUSSION_FIELDS, key)));
    if (!validInput(given, tool.inputSchema)) throw new Error('Invalid edit_team arguments');
    if (!conductor()) throw new Error('Conductor mode is off: edit_team is unavailable.');
    const answer = await control(bootstrap, { cwd, leadControl: true }, 'team.edit', args).catch(error => ({ available: false, reason: 'team_edit_unavailable', code: error.category }));
    if (answer.refused) throw new Error(answer.refused);
    return answer;
  } };
}

module.exports = { editTeamTool, DISCUSSION_FIELDS };
