const { randomUUID } = require('node:crypto');
const METHODS = {
  'item/commandExecution/requestApproval': 'command', 'item/fileChange/requestApproval': 'file-change',
  'item/permissions/requestApproval': 'permissions', 'item/tool/requestUserInput': 'question', 'mcpServer/elicitation/request': 'elicitation',
};
// The protocol's refusal for each kind (Codex 0.166 response schemas). A cancelled approval also interrupts its turn; a
// question has no decline or cancel, only an answer map, so it is refused with an empty one.
const CANCELLED = {
  command: { decision: 'cancel' }, 'file-change': { decision: 'cancel' }, permissions: { permissions: {}, scope: 'turn' },
  elicitation: { action: 'cancel', content: null, _meta: null }, question: { answers: {} },
};
const COMMAND_KINDS = new Set(['command', 'humanCommand', 'writeStdin']);
// An event names its item only by an ID of the session's form (native-session/validate.cjs), or the router drops the card. Another item
// ID links the card to no item; Codex is still answered by its own request ID.
const itemLink = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value) ? value : null;

function createRequests(rpc, events, state, isActive = () => true) {
  const pending = new Map(), fileChanges = new Map();
  function settle(requestId, resolution, resume = true) {
    const task = pending.get(requestId);
    if (!task) return;
    pending.delete(requestId);
    events.publish('request.resolved', { requestId, resolution, reason: null });
    if (resume && task.payload.blocking && isActive() && ![...pending.values()].some(entry => entry.payload.blocking)) state('running');
    return task;
  }
  function resolve(requestId, result, resolution) {
    const task = pending.get(requestId);
    if (!task) throw new Error('request_expired');
    try { rpc.respond(task.id, result); }
    catch (error) { settle(requestId, 'expired', false); throw error; }
    settle(requestId, resolution);
  }
  const cancel = requestId => resolve(requestId, CANCELLED[pending.get(requestId)?.kind], 'cancelled');
  return {
    observeFileChange(method, { item, turnId }) {
      if (item?.type !== 'fileChange' || typeof item.id !== 'string' || turnId && turnId !== events.binding.turnId) return;
      if (method === 'item/completed') fileChanges.delete(item.id);
      if (method !== 'item/started' || !Array.isArray(item.changes)) return;
      const paths = item.changes.flatMap(change =>
        [change?.path, ...[change?.kind?.move_path, change?.kind?.movePath].filter(destination => destination != null)]);
      fileChanges.set(item.id, paths);
      if (fileChanges.size > 400) fileChanges.delete(fileChanges.keys().next().value);
    },
    workerIntent(requestId) {
      const task = pending.get(requestId);
      if (task?.kind === 'file-change') return { operation: 'edit', paths: fileChanges.get(task.params.itemId) || [] };
      if (task?.kind !== 'command') return null;
      const { kind = 'command', command, commandActions } = task.params;
      if (!COMMAND_KINDS.has(kind)) return { operation: 'command' };
      // 0.170 uses the command field for the actual stdin text.
      if (kind === 'writeStdin') return { operation: 'command', command };
      const inner = Array.isArray(commandActions) ? commandActions.map(action => action?.command) : [];
      const commands = inner.concat(command).filter(value => typeof value === 'string' && value.trim());
      return { operation: 'command', command: commands.join('\n'), summary: inner.length === 1 ? inner[0] || command : command || commands[0] };
    },
    open(message) {
      const kind = METHODS[message.method], params = message.params || {};
      if (pending.size >= 100) return rpc.reject(message.id, -32000);
      if (!kind || params.threadId && params.threadId !== events.binding.providerSessionId || params.turnId && params.turnId !== events.binding.turnId) return rpc.reject(message.id);
      const requestId = randomUUID();
      const questions = kind === 'question' ? (params.questions || []).map(x => ({ id: x.id, header: x.header, question: x.question,
        isSecret: !!x.isSecret, allowFreeText: !!x.isOther, ...(x.options ? { options: x.options } : {}) })) : undefined;
      const payload = { requestId, kind, blocking: params.isBlocking !== false,
        title: kind === 'command' ? '命令审批' : kind === 'question' ? '问题' : '权限请求',
        preview: String(params.command || params.reason || params.message || '').slice(0, 8000), actions: ['allow', 'deny'],
        ...(questions ? { questions } : {}), providerData: { approvalId: params.approvalId ?? null, itemId: params.itemId ?? null,
          ...(kind === 'elicitation' ? { mode: params.mode, requestedSchema: params.requestedSchema ?? null, url: params.url ?? null } : {}) } };
      pending.set(requestId, { id: message.id, kind, params, payload });
      events.publish('request.opened', payload, { itemId: itemLink(params.itemId) });
      if (payload.blocking && isActive()) state('waiting');
    },
    answer(requestId, answer) {
      const task = pending.get(requestId);
      if (!task) throw new Error('request_expired');
      if (answer?.decision === 'deny' && ['question', 'elicitation'].includes(task.kind)) return cancel(requestId);
      if (task.kind === 'question' || task.kind === 'elicitation' && task.params.mode !== 'url') {
        const supplied = answer?.answers;
        if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new Error('invalid_answer');
        const expected = task.kind === 'question' ? task.params.questions || [] : Object.keys(task.params.requestedSchema?.properties || {}).map(id => ({ id }));
        const answers = {};
        if (Object.keys(supplied).some(id => !expected.some(q => q.id === id))) throw new Error('invalid_answer');
        for (const question of expected) {
          const value = supplied[question.id], values = typeof value === 'string' ? [value] : value;
          if (!Array.isArray(values) || !values.length || values.some(x => typeof x !== 'string' || !x.trim() || x.length > 16000)) throw new Error('invalid_answer');
          answers[question.id] = { answers: values };
        }
        if (task.kind === 'question') return resolve(requestId, { answers }, 'answered');
        const schema = task.params.requestedSchema;
        if (schema?.type !== 'object' || !expected.length) throw new Error('unsupported_answer');
        const content = {};
        for (const { id } of expected) {
          const value = answers[id].answers;
          const property = schema.properties[id];
          if (property.type !== 'string' || value.length !== 1 || property.enum && !property.enum.includes(value[0])) throw new Error('invalid_answer');
          content[id] = value[0];
        }
        return resolve(requestId, { action: 'accept', content, _meta: null }, 'answered');
      }
      if (!['allow', 'deny'].includes(answer?.decision)) throw new Error('invalid_answer');
      if (task.kind === 'command' || task.kind === 'file-change') return resolve(requestId, { decision: answer.decision === 'allow' ? 'accept' : 'decline' }, answer.decision === 'allow' ? 'allowed' : 'denied');
      if (answer.decision === 'deny') return cancel(requestId);
      if (task.kind === 'permissions') {
        const requested = task.params.permissions;
        if (!requested || typeof requested !== 'object') throw new Error('invalid_permissions');
        return resolve(requestId, { permissions: Object.fromEntries(['network', 'fileSystem'].filter(key => requested[key] != null).map(key => [key, requested[key]])), scope: 'turn' }, 'allowed');
      }
      if (task.kind === 'elicitation' && task.params.mode === 'url') return resolve(requestId, { action: 'accept', content: null, _meta: null }, 'answered');
      throw new Error('unsupported_answer');
    },
    resolved(id) {
      for (const [requestId, task] of pending) if (task.id === id) settle(requestId, 'expired');
    },
    cancel,
    cancelAll({ resume = false } = {}) {
      fileChanges.clear();
      for (const id of [...pending.keys()]) {
        const task = settle(id, 'cancelled', resume);
        try { rpc.respond(task.id, CANCELLED[task.kind]); } catch {}
      }
    },
    snapshot: () => [...pending.values()].map(x => x.payload),
  };
}

module.exports = { createRequests };
