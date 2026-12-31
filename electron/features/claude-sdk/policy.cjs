const { deniedAction } = require('../agents/start-failure.cjs');
const { READ_TOOLS, EDIT_TOOLS, workerPolicy, serverFile } = require('../claude-runtime/decide.cjs');
const { killsByName, KILL_BY_NAME_HINT } = require('../cli-adapters/workers.cjs');
const roleMcpNames = server => (server.toolNames ?? ['finish_role']).map(name => `mcp__agentrix_role__${name}`);
const DENIALS = {
  unsupported_tool: '此角色不允许使用该工具。',
  read_only: '此角色是只读的，不能使用编辑工具。',
  git_forbidden: '任务策略禁止此 Git 操作。',
  kill_by_name: `按程序名或模式结束进程会结束本机所有同名进程，已拒绝。${KILL_BY_NAME_HINT}`,
  outside_worktree: '目标位于角色工作目录之外。',
  invalid_path: '任务策略无法验证目标路径。',
  invalid_command: '任务策略无法验证命令。',
  outside_scope: '目标文件不在任务授权的编辑范围内。',
};
// The Researcher of a split lead (shared/positions.mjs) is the owner's session, but reads as a read-only role does: what a role may not do is
// refused with no card. Beside that it has the lead's Agentrix tools, whose rights main decides, and asks the owner its questions.
const isResearcher = spec => spec.owner !== 'dispatch' && spec.position === 'researcher';
const LEAD_TOOL = 'mcp__agentrix__', QUESTION = 'AskUserQuestion';
// The Engineering Manager works as a single lead does, but its questions go to the Researcher and open no card.
const isManager = spec => spec.owner !== 'dispatch' && spec.position === 'manager';
const MANAGER_QUESTION = 'The Engineering Manager does not ask the owner. Call report with status "question", the question as text and its choices as options: '
  + 'the Researcher asks the owner. Go on with whatever does not depend on the answer.';
const READ = new Set(READ_TOOLS);
const EDIT = new Set(EDIT_TOOLS);
const workerTools = readOnly => [...READ_TOOLS, 'Bash', ...(readOnly ? [] : EDIT_TOOLS)];
function toolIntent(toolName, input, cwd) {
  const operation = READ.has(toolName) ? 'read' : EDIT.has(toolName) ? 'edit' : ['Bash', 'PowerShell'].includes(toolName) ? 'command'
    : /^(?:WebFetch$|WebSearch$|mcp__)/i.test(toolName) ? 'network' : 'other';
  const paths = ['file_path', 'path', 'notebook_path'].filter(key => typeof input?.[key] === 'string').map(key => input[key]);
  if (toolName === 'Glob' && typeof input?.pattern === 'string' && /(?:^|[\\/])\.\.(?:[\\/]|$)|^(?:[A-Za-z]:|[\\/]|~)/.test(input.pattern)) paths.push(input.pattern);
  return { operation, toolName, cwd, paths, command: typeof input?.command === 'string' ? input.command : null, argv: null, requestsNetwork: operation === 'network' ? true : null };
}
// A role of an SSH project edits the server's files: before its tool is checked, `prepare` has the server say where each edited
// path really leads (its channel's realPaths), and the check reads those answers as a local role's reads its own disk.
function createPolicy(spec, audit = () => {}) {
  const cwd = spec.worktree || spec.cwd;
  const { refusal: check } = workerPolicy(spec.readOnly || isResearcher(spec), undefined, undefined, spec.roleServer);
  const roleTools = spec.owner === 'dispatch' && spec.roleServer ? new Set(roleMcpNames(spec.roleServer)) : null;
  const resolved = spec.owner === 'dispatch' && spec.channel?.realPaths ? new Map() : null, researcher = isResearcher(spec);
  const policy = (name, input) => {
    if (roleTools?.has(name) || researcher && name.startsWith(LEAD_TOOL)) {
      const decision = { behavior: 'allow', reasonCode: 'allowed', reason: 'The role can use its Agentrix tools.' };
      audit({ toolName: name, operation: 'report', ...decision });
      return decision;
    }
    if (name === QUESTION && isManager(spec)) {
      const decision = { behavior: 'deny', reasonCode: 'manager_question', reason: MANAGER_QUESTION };
      audit({ toolName: name, operation: 'other', ...decision });
      return decision;
    }
    const intent = toolIntent(name, input, cwd);
    // An owner's session, lead or not, keeps its own rules for everything but a stop by program name, which reaches the whole computer.
    const owner = spec.owner !== 'dispatch' && (!researcher || name === QUESTION);
    if (owner && !(intent.operation === 'command' && killsByName(intent.command))) return { behavior: 'defer', reasonCode: 'owner', reason: '由 Claude Code 权限规则决定。' };
    const refusal = owner ? 'kill_by_name' : check({ cwd, allow: spec.allow, ...(resolved && { real: file => resolved.get(file) }) }, intent);
    const reasonCode = refusal === 'git_forbidden' || refusal === 'kill_by_name' ? refusal
      : intent.operation === 'network' || intent.operation === 'other' || name === 'PowerShell' ? 'unsupported_tool' : refusal || 'allowed';
    const decision = reasonCode === 'allowed' ? { behavior: 'allow', reasonCode, reason: '已按任务授权。' }
      : { behavior: 'deny', reasonCode, reason: DENIALS[reasonCode] + '请勿绕过此限制。',
        ...(intent.operation !== 'other' && { action: deniedAction({ ...intent, command: intent.operation === 'command' ? intent.command : null,
          paths: ['read', 'edit'].includes(intent.operation) ? intent.paths : [] }, spec.env) }) };
    audit({ toolName: name, operation: intent.operation, ...decision });
    return decision;
  };
  policy.prepare = resolved && (async (name, input) => {
    const intent = toolIntent(name, input, cwd);
    if (intent.operation !== 'edit' || spec.readOnly) return;
    const files = [cwd, ...intent.paths.filter(file => typeof file === 'string' && file && !file.includes('\0')).map(file => serverFile(cwd, file))];
    const answers = await spec.channel.realPaths(files).catch(() => []);
    files.forEach((file, index) => { if (typeof answers[index] === 'string') resolved.set(file, answers[index]); else resolved.delete(file); });
  });
  return policy;
}
module.exports = { createPolicy, toolIntent, workerTools, roleMcpNames, isResearcher, isManager };
