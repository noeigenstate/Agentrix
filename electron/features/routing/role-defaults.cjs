const shipped = require('./role-defaults.json');
const retiredRoles = require('./retired-roles.json');

const retiredRole = id => Object.hasOwn(retiredRoles, id) ? retiredRoles[id] : undefined;
const roleIds = entry => [...new Set([...entry.seats, ...entry.library || [], ...Object.keys(retiredRoles)])];

function factoryDefinition(entry, id, locale = 'zh') {
  const definition = Object.hasOwn(shipped, id) ? shipped[id][locale] : retiredRole(id)?.definition[locale];
  if (definition) return structuredClone(definition);
  const role = entry.roles?.find(role => role.id === id);
  const writes = (entry.authors ?? ['developer']).includes(id);
  const tests = id === 'qa' || id === 'game-qa';
  return {
    objective: locale === 'zh' && role?.duty || 'Deliver the assigned ' + id + ' work', upstream: id === 'orchestrator' ? ['owner'] : ['orchestrator'],
    downstream: writes ? ['qa', 'orchestrator'] : [id === 'orchestrator' ? 'owner' : 'orchestrator'],
    doNot: [tests ? 'Do not fix product code' : writes ? 'Do not run broad regressions, all guards or repeated environment checks' : 'Do not change project files'],
    inputs: ['Use the task brief and the attached evidence'],
    workflow: ['Identify the requested deliverable', 'Check the relevant evidence', writes ? 'Run a focused functional check' : 'Record the result'],
    output: tests || id === 'reviewer' || id === 'security' ? '{"status":"pass|fail","summary":"…","issues":[]}' : '## Result\n## Verification\n## Open issues',
    tools: { write: writes ? 'scoped' : 'none', commands: !['product', 'orchestrator'].includes(id) },
    doneWhen: 'The requested deliverable and evidence are ready for handoff',
    escalateWhen: ['Required information is missing or a prerequisite is unmet'],
  };
}

module.exports = { factoryDefinition, retiredRole, roleIds };
