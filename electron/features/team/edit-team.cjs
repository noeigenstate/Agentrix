// The lead's changes of its project's team. The desktop decides them (routing/team-edit.cjs) and answers a refusal in words.
// Carried beside the local helper only: no server gets it.
function editTeamTool(definition, validInput) {
  const string = { type: 'string', minLength: 1 }, oneOf = (...values) => ({ type: 'string', enum: values });
  const tool = definition('edit_team', 'Change a role of this project\'s team. When the task needs a role the team lacks, tell the owner in one sentence, '
    + 'then start it in the same turn. Works in any turn. '
    + 'create takes name and description, or from (a role to copy), and answers the new seat id. '
    + 'change sets only what you pass. Leave model and effort out for the team\'s own choice. access all, or wider than before (new: scoped), answers asking: '
    + 'it holds only once the owner allows it in the conversation. The owner can undo each change. '
    + 'split_lead and join_leads take nothing else and only when the owner asked for it: split_lead gives the project two leads, a Researcher who talks with '
    + 'the owner and an Engineering Manager who runs the work; join_leads makes them one again.',
    { action: oneOf('create', 'change', 'enable', 'disable', 'remove', 'split_lead', 'join_leads'), role: { ...string, description: 'Seat id, not for create' }, name: string,
      description: { ...string, description: 'What the role does and hands back' }, access: oneOf('read', 'scoped', 'all'), model: string, effort: string, from: string }, ['action']);
  return { tool, async run(args, conductor, control, bootstrap, cwd) {
    if (!validInput(args, tool.inputSchema)) throw new Error('Invalid edit_team arguments');
    if (!conductor()) throw new Error('Conductor mode is off: edit_team is unavailable.');
    const answer = await control(bootstrap, { cwd, leadControl: true }, 'team.edit', args).catch(error => ({ available: false, reason: 'team_edit_unavailable', code: error.category }));
    if (answer.refused) throw new Error(answer.refused);
    return answer;
  } };
}

module.exports = { editTeamTool };
