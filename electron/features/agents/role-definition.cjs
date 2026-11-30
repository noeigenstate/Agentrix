const list = values => values.map(value => '- ' + value).join('\n');
const relation = values => values.join(', ') || '—';
const { createHash } = require('node:crypto');

function permissionWords({ write, commands }) {
  return (write === 'scoped' ? 'scoped writes' : 'read-only') + ', ' + (commands ? 'commands allowed' : 'commands disabled');
}

function roleDefinitionText({ name, definition }, tools = definition.tools) {
  const { objective, upstream, downstream, doNot, inputs, workflow, output, doneWhen, escalateWhen } = definition;
  return [
    '# Role: ' + name,
    '## 1. Mission & Position\n' + list([
      'Objective: ' + objective, 'Upstream: ' + relation(upstream), 'Downstream: ' + relation(downstream),
      ...(inputs.length ? ['Trusted inputs:\n' + inputs.map(value => '  - ' + value).join('\n')] : []),
    ]),
    '## 2. Strict Boundaries\n' + list(doNot),
    '## 3. Workflow\n' + workflow.map((value, index) => (index + 1) + '. ' + value).join('\n'),
    '## 4. Output Contract\nFollow this format exactly. Omit introductions, pleasantries and filler summaries.\n\n' + output,
    '## Tool Permissions\n' + permissionWords(tools) + '. Follow any narrower file scope in this task.'
      + (tools.commands ? '' : ' Do not execute terminal commands, even if the CLI exposes a command tool.'),
    '## Completion and Escalation\n' + doneWhen + '\n\nStop and escalate when:\n' + list(escalateWhen),
  ].join('\n\n');
}

const roleCardKey = text => createHash('sha256').update(text).digest('hex').slice(0, 32);
const roleCardMarker = (key, text) => '<!-- agentrix:role:' + key + ' ' + Buffer.from(text).toString('base64') + ' -->';

module.exports = { roleDefinitionText, permissionWords, roleCardKey, roleCardMarker };
