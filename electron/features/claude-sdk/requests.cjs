const { randomUUID } = require('node:crypto');
const { createReader, optionsOf, ownLabel, quoted, statementsOf, jsonOf, fieldsOf, untold, lineRow, changeRow, fit } = require('../../shared/readable-text.cjs');

// What an approval card tells the owner: a whole sentence for what Claude wants, what Agentrix itself states about it (facts, one line each),
// and the command, path, change or plan as the agent wrote it (preview). The two never mix, so no text can pass for a statement; the reason
// is a statement that quotes it, so it cannot pass for the command. A card holds about this many characters, a plan's more.
const PREVIEW_LIMIT = 16000, REASON_LIMIT = 4000, PLAN_LIMIT = 32000, FIELD_LIMIT = 1000;
const word = value => typeof value === 'string' && value.trim() ? value : null;
const joined = values => values.filter(word).join(' · ');
const pathOf = value => word(value) && lineRow(value);
const rows = (mark, text) => typeof text === 'string' && text !== '' && changeRow(mark, text);
const change = edit => [rows('- ', edit?.old_string), rows('+ ', edit?.new_string)];
// told: the names of the fields a card shows as text, and of those it tells some other way. The rest are listed by name.
const command = { kind: 'command', title: input => input.dangerouslyDisableSandbox === true ? '它要在沙箱外运行命令' : '它要运行命令',
  show: input => [input.command], told: () => [['command', 'description'], ['run_in_background', 'timeout', 'dangerouslyDisableSandbox']],
  facts: (input, say) => [!word(input.command) && say('它没有说明要运行什么命令。'), input.run_in_background === true && say('命令会在后台运行。'),
    input.timeout > 0 && say('命令的时间限制（秒）：') + input.timeout / 1000] };
const editsOf = input => Array.isArray(input.edits) ? input.edits : [input];
const edit = { kind: 'file-change', title: input => editsOf(input).some(row => row?.replace_all === true) ? '它要替换文件中所有匹配的内容' : '它要修改文件',
  show: input => word(input.file_path) && [pathOf(input.file_path), ...editsOf(input).flatMap(change)],
  told: input => Array.isArray(input.edits) ? [['file_path'], ['edits']] : [['file_path', 'old_string', 'new_string'], ['replace_all']],
  facts: (input, say) => [Array.isArray(input.edits) && say('共 {count} 处修改').replace('{count}', input.edits.length)] };
const search = { title: '它要搜索文件', show: input => word(input.pattern) && [input.pattern, pathOf(input.path), input.glob], told: () => [['pattern', 'path', 'glob']] };
const helper = { title: '它要派出助手', show: input => [input.description, input.prompt], told: () => [['description', 'prompt']] };
const CELLS = new Map([['code', '代码'], ['markdown', 'Markdown']]);
function cellFacts({ edit_mode: mode, cell_id: id, cell_type: type, new_source: source }, say) {
  const deed = mode === 'delete' ? '删除这个单元格。' : mode !== 'insert' ? '替换这个单元格的内容。' : word(id) ? '在这个单元格之后插入新单元格。' : '在笔记本开头插入新单元格。';
  return [say(deed), word(type) && say('单元格类型：') + say(CELLS.get(type) ?? type), mode !== 'delete' && source === '' && say('写入后单元格内容为空。')];
}
// What a plan asks to be allowed with it; what has no words here is told as it was sent.
const alsoAllowed = ({ allowedPrompts: asked }, say) => Array.isArray(asked)
  ? asked.map(row => quoted(say('计划还要求允许：'), joined([row?.tool, row?.prompt]) || JSON.stringify(row))) : [];
const CARDS = new Map(Object.entries({
  Bash: command, PowerShell: command, Edit: edit, MultiEdit: edit, Grep: search, Glob: search, Agent: helper, Task: helper,
  Write: { kind: 'file-change', title: '它要写入文件', show: input => word(input.file_path) && [pathOf(input.file_path), rows('+ ', input.content)], told: () => [['file_path', 'content']],
    facts: (input, say) => [input.content === '' && say('写入后文件内容为空。')] },
  NotebookEdit: { kind: 'file-change', title: input => input.edit_mode === 'delete' ? '它要删除笔记本单元格' : '它要修改文件', facts: cellFacts,
    told: () => [['notebook_path', 'cell_id', 'new_source', 'edit_mode', 'cell_type']],
    show: input => word(input.notebook_path) && [pathOf(joined([input.notebook_path, input.cell_id])), input.edit_mode !== 'delete' && rows('+ ', input.new_source)] },
  Read: { title: '它要读取文件', show: input => [pathOf(input.file_path)], told: () => [['file_path']] },
  WebFetch: { title: '它要打开网页', show: input => [input.url, input.prompt], told: () => [['url', 'prompt']] },
  WebSearch: { title: '它要搜索网页', show: input => [input.query], told: () => [['query']] },
  Skill: { title: '它要使用技能', show: input => [input.skill, input.args], told: () => [['skill', 'args']] },
  EnterPlanMode: { title: '它想先制定计划', show: () => [] },
  ExitPlanMode: { kind: 'plan', title: '它写好了计划，等你确认', show: input => [input.plan], facts: alsoAllowed },
  AskUserQuestion: { kind: 'question', title: '它有问题要问你', show: input => input.questions.map(row => row.question) },
}));
function cardOf(name, context, named) {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  return CARDS.get(name) ?? { title: mcp ? '它要使用 MCP 工具' : '它要使用工具',
    show: () => [mcp ? `${mcp[1]} · ${mcp[2]}` : lineRow(word(context.displayName) ?? name), context.description, ...named()] };
}
// `context`: the CLI's own words with the call. All a card tells is masked. JSON is left for a call that nothing else describes. A question's
// words stand in the window, read by `questions`, so what its preview leaves out is not missing. Null: what Agentrix has to state is too long
// to show, and it is never cut.
function describe(name, given, asked, { mask, say, questions }) {
  const input = mask(given), context = mask(asked), card = cardOf(name, context, () => fieldsOf(given, mask));
  const kind = card.kind ?? 'tool', title = typeof card.title === 'function' ? card.title(input) : card.title;
  const shown = (card.show(input) || []).filter(entry => Array.isArray(entry) || word(entry)), more = card.told ? fieldsOf(untold(given, ...card.told(input)), mask) : [];
  const rest = kind === 'command' || !shown.length ? [] : more;
  const main = shown.length ? [...shown, ...rest] : [word(context.description) ?? word(context.title) ?? (Object.keys(given).length ? jsonOf(given, mask) : '')];
  const told = fit(main, kind === 'plan' ? PLAN_LIMIT : PREVIEW_LIMIT), why = !['plan', 'question'].includes(kind) && word(context.decisionReason);
  const facts = statementsOf([word(context.blockedPath) && say('触发这次询问的路径：') + context.blockedPath, ...card.facts?.(input, say) ?? [],
    ...(kind === 'command' ? more.map(([head, words]) => quoted(say('它还给出了：'), head + words, FIELD_LIMIT)) : [])],
  kind === 'question' ? questions.left : told.left, say, why && quoted(say('给出的原因：'), why, REASON_LIMIT));
  return facts && { kind, title, preview: told.text, ...(facts.length && { facts }) };
}
// What the agent is told of a refusal: the owner's, or Agentrix's own while the lead moves (native-session/router.cjs denyWhileMoving).
const REFUSED = '用户拒绝了此操作。', LEAD_MOVING = '正在更换总指挥，Agentrix 自动拒绝了此操作，并非用户拒绝。';
// translate: facts carry values, so they are written in the owner's language here; the window looks up the titles.
function createRequests({ publish, state, isActive = () => true, clean = null, translate = value => value }) {
  const pending = new Map(), held = new Set();
  function finish(id, resolution, answer) {
    const item = pending.get(id); if (!item) return false;
    pending.delete(id); item.cleanup();
    publish('request.resolved', { requestId: id, resolution, reason: null });
    state(pending.size ? 'waiting' : isActive() ? 'running' : 'idle');
    item.resolve(answer); return true;
  }
  return {
    // An ask that comes while the seat changes waits for `change` before its card opens. What cancels a card cancels it at once: false.
    async hold(change, { signal, agentID } = {}) {
      const cut = Promise.withResolvers(), item = { agentID, cancelled: false, cancel() { item.cancelled = true; cut.resolve(); } };
      held.add(item); signal?.addEventListener('abort', item.cancel, { once: true });
      if (signal?.aborted) item.cancel();
      try { await Promise.race([change, cut.promise]); return !item.cancelled; }
      finally { held.delete(item); signal?.removeEventListener('abort', item.cancel); }
    },
    // `refusal()`: why the call may no longer run, read when the owner allows it: a card can outlive the mode it was opened in.
    open(name, input, { signal, toolUseID, agentID, refusal, title, displayName, description, decisionReason, blockedPath } = {}) {
      if (pending.size >= 256) return Promise.resolve({ behavior: 'deny', message: '待确认请求过多。' });
      const questions = name === 'AskUserQuestion' ? input.questions : null;
      if (questions && (!Array.isArray(questions) || !questions.length || questions.length > 10 || questions.some(q => typeof q.question !== 'string' || q.question.length > 4000 || !Array.isArray(q.options) || q.options.length > 20 ||
        q.options.some(option => typeof option.label !== 'string' || option.label.length > 256 || option.description && (typeof option.description !== 'string' || option.description.length > 2000))))) return Promise.resolve({ behavior: 'deny', message: '不支持的问题格式。' });
      const requestId = randomUUID(), mask = value => typeof clean?.value === 'function' ? clean.value(value) : value;
      const read = createReader(mask), asked = questions?.map((q, i) => ({ id: String(i), question: read.text(q.question), header: read.line(q.header),
        options: optionsOf(q.options, read), multiSelect: !!q.multiSelect, allowFreeText: true }));
      const words = describe(name, input, { title, displayName, description, decisionReason, blockedPath }, { mask, say: translate, questions: read });
      if (!words) return Promise.resolve({ behavior: 'deny', message: '请求的说明过长，无法完整显示，已拒绝。' });
      return new Promise(resolve => {
        const abort = () => finish(requestId, 'cancelled', { behavior: 'deny', message: '请求已取消。' });
        pending.set(requestId, { agentID, input, resolve, questions, asked, refusal, cleanup: () => signal?.removeEventListener('abort', abort) });
        signal?.addEventListener('abort', abort, { once: true });
        publish('request.opened', { requestId, ...words, blocking: true, actions: questions ? ['answer', 'deny'] : ['allow', 'deny'],
          ...(asked && { questions: asked }), providerData: { toolUseID: toolUseID || null } });
        state('waiting'); if (signal?.aborted) abort();
      });
    },
    answer(id, answer) {
      const item = pending.get(id); if (!item) throw new Error('请求已失效。');
      if (answer?.decision === 'deny') return finish(id, 'denied', { behavior: 'deny', message: answer.reason === 'lead-moving' ? LEAD_MOVING : REFUSED });
      if (item.questions) {
        const answers = answer?.answers;
        if (!answers || Object.keys(answers).length !== item.questions.length || item.questions.some((q, i) => {
          const value = answers[String(i)]; return typeof value !== 'string' && !(q.multiSelect && Array.isArray(value) && value.every(v => typeof v === 'string'));
        })) throw new Error('请完整回答所有问题。');
        // An option goes back in the agent's own words, however the card had to write it.
        const mapped = Object.fromEntries(item.questions.map((q, i) => [q.question, [answers[i]].flat().map(label => ownLabel(q.options, item.asked[i].options, label)).join(', ')]));
        return finish(id, 'answered', { behavior: 'allow', updatedInput: { ...item.input, answers: mapped } });
      }
      if (answer?.decision !== 'allow') throw new Error('无效的请求回答。');
      const refused = item.refusal?.();
      if (refused) return finish(id, 'denied', { behavior: 'deny', message: refused });
      return finish(id, 'allowed', { behavior: 'allow', updatedInput: item.input });
    },
    cancel(keeps = () => false) {
      for (const item of held) if (!keeps(item.agentID)) item.cancel();
      for (const [id, item] of [...pending]) if (!keeps(item.agentID)) finish(id, 'cancelled', { behavior: 'deny', message: '会话已停止。' });
    },
    size: () => pending.size,
    holding: () => held.size > 0,
    every: matches => [...pending.values()].every(item => matches(item.agentID)),
  };
}
module.exports = { createRequests };
