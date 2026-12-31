const { randomUUID } = require('node:crypto');
const { WORDS, NAMES_LIMIT, oneLine, cutMiddle, secretCleaner, createReader, numbered, optionsOf, ownLabel, quoted, statementsOf, fieldsOf, lineRow, fit } = require('../../shared/readable-text.cjs');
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
// An ask turned down where no one stopped the work: an approval's decline lets its turn go on.
const DECLINED = { ...CANCELLED, command: { decision: 'decline' }, 'file-change': { decision: 'decline' }, elicitation: { action: 'decline', content: null, _meta: null } };
// What the Engineering Manager of a split lead (shared/positions.mjs) reads as the answer to each of its questions: they open no card.
const MANAGER_QUESTION = 'The Engineering Manager does not ask the owner. Call report with status "question", the question as text and its choices as options: '
  + 'the Researcher asks the owner. Go on with whatever does not depend on the answer.';
const managerAnswers = ({ questions = [] }) => ({ answers: Object.fromEntries(questions.map(({ id }) => [id, { answers: [MANAGER_QUESTION] }])) });
const COMMAND_KINDS = new Set(['command', 'humanCommand', 'writeStdin']);
const TITLES = { command: '它要运行命令', writeStdin: '它要向正在运行的程序输入内容', delete: '它要删除文件', 'file-change': '它要修改文件', permissions: '它要更多权限', question: '它有问题要问你', elicitation: '它需要你填写信息' };
// An event names its item only by an ID of the session's form (native-session/validate.cjs), or the router drops the card. Another item
// ID links the card to no item; Codex is still answered by its own request ID.
const itemLink = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value) ? value : null;

const word = value => typeof value === 'string' && value.trim() ? value : null;
// Input of nothing but line breaks and blanks, as the keys it presses: words that cannot be seen would look like none.
const KEYS = new Map([['\n', 'Enter'], ['\t', 'Tab'], [' ', '空格']]);
function keysOf(input, say) {
  if (typeof input !== 'string' || !/^[\s\u2800]+$/.test(input)) return null;
  return input.replace(/\r\n?/g, '\n').match(/(.)\1*/gs).map(run => {
    const [key] = run, name = KEYS.has(key) ? say(KEYS.get(key)) : 'U+' + key.charCodeAt().toString(16).toUpperCase().padStart(4, '0');
    return run.length > 1 ? `${name} × ${run.length}` : name;
  }).join(' · ');
}
const clip = (text, limit) => text.length > limit ? text.slice(0, limit - 1) + '…' : text;
// A card shows a command, a tool's arguments and the agent's reason whole up to these lengths. What Allow gives is never cut (statementsOf).
const PREVIEW_LIMIT = 16000, REASON_LIMIT = 4000, FILES = 100;
// What the agent wrote (pieces, masked), and how much of it is left out. A tool's message names the tool, so it stands before the arguments.
function previewOf(pieces, message) {
  const shown = fit(pieces, PREVIEW_LIMIT), said = cutMiddle(message, Math.max(REASON_LIMIT, PREVIEW_LIMIT - shown.text.length));
  return { preview: [said.text, shown.text].filter(Boolean).join('\n\n'), left: shown.left + said.left };
}
// The arguments of the MCP tool call an approval is about (Codex 0.180), a piece each.
function argumentsOf({ _meta: meta }, clean) {
  const given = meta?.tool_params;
  return given && typeof given === 'object' ? fieldsOf(given, clean) : [];
}
// What happens to a file: how a statement names one (an edited one stands in the list), and how it counts them past FILES.
// What cannot be undone stands first.
const DEEDS = new Map([['delete', ['会删除文件：', '其中删除的文件数：']], ['move', ['会移动文件（内容也可能修改）：', '其中移动的文件数：']],
  ['add', ['会新建文件：', '其中新建的文件数：']], ['update', [null, '其中修改内容的文件数：']],
  ['unknown', ['它没有说明会怎样改动这个文件：', '其中没有说明怎样改动的文件数：']]]);
const deedOf = ({ type, moves }) => type !== 'delete' && moves.some(word) ? 'move' : DEEDS.has(type) ? type : 'unknown';
// Each change once: what is added, deleted or moved in a statement of its own, what is only edited in the list a statement names. Past FILES
// that list holds the deleted ones, and statements give the counts and all the folders, or the folders above those when they are too many too.
function filesOf(changes, say) {
  const named = changes.filter(({ path }) => word(path)), files = [...new Set(named.flatMap(({ path, moves }) => [path, ...moves.filter(word)]))];
  const unsaid = (!named.length || named.length < changes.length) && say('它没有说明要修改哪些文件。'), those = deed => named.filter(change => deedOf(change) === deed);
  const pathsOf = deed => [...new Set(those(deed).map(({ path }) => path))];
  if (files.length <= FILES) {
    const edited = pathsOf('update'), stated = deed => those(deed).flatMap(({ path, moves }) => [say(DEEDS.get(deed)[0]) + path, ...moves.filter(word).map(to => say('移动到：') + to)]);
    return { facts: [...stated('delete'), ...stated('move'), unsaid, ...stated('add'), ...stated('unknown'), edited.length && say('下面列出的文件会被修改内容。')], files: edited };
  }
  const parents = files.map(file => file.split(/[\\/]/).slice(0, -1));
  const deleted = pathsOf('delete');
  let depth = 32, folders;
  do folders = new Set(parents.map(parts => parts.slice(0, depth).join('/') || (parts.length ? '/' : '.'))); while (folders.size > FILES && --depth);
  return { facts: [deleted.length && say('下面列出的文件会被删除。'), say('它要修改 {count} 个文件，数量太多，没有逐个列出。').replace('{count}', files.length),
    ...[...DEEDS].filter(([deed]) => those(deed).length).map(([deed, [, label]]) => say(label) + those(deed).length), unsaid,
    ...[...folders].map(folder => say('会修改这个文件夹（含子文件夹）里的文件：') + folder)], files: deleted };
}
const ACCESS = new Map([['read', '可以读取：'], ['write', '可以读取和写入：'], ['deny', '不能访问：'], ['none', '不能访问：']]);
const PLACES = new Map([['root', '整台电脑'], ['minimal', '运行所需的系统文件'], ['project_roots', '项目文件夹'], ['tmpdir', '临时文件夹']]);
function placeOf(path, say) {
  if (typeof path === 'string' || path?.type === 'path') return word(path.path ?? path);
  if (path?.type === 'glob_pattern') return word(path.pattern);
  const { kind, path: named, subpath } = path?.type === 'special' && path.value || {};
  const base = PLACES.has(kind) ? say(PLACES.get(kind)) : kind === 'slash_tmp' ? '/tmp' : kind === 'unknown' && word(named);
  return base ? [base, subpath].filter(word).join('/') : null;
}
// A permission profile (Codex 0.180 types), a line for each thing it gives; what has no words here is told as it was sent.
function permissionsOf({ network, fileSystem, ...rest }, say) {
  const { enabled, ...more } = network ?? {}, { read, write, entries, globScanMaxDepth, ...others } = fileSystem ?? {};
  const listed = value => [value ?? []].flat(), rows = [...listed(read).map(path => ({ path, access: 'read' })), ...listed(write).map(path => ({ path, access: 'write' })), ...listed(entries)];
  const lines = rows.map(row => {
    const place = placeOf(row?.path, say);
    return place && ACCESS.has(row.access) ? say(ACCESS.get(row.access)) + place : JSON.stringify(row);
  });
  return [enabled && say('可以访问网络'), ...lines, globScanMaxDepth && say('查找不能访问的文件时最多进入的文件夹层数：') + globScanMaxDepth,
    ...Object.entries({ ...rest, ...more, ...others }).filter(([, value]) => value != null).map(([name, value]) => `${name}: ${JSON.stringify(value)}`)];
}
const hostOf = ({ protocol, host }, say) => say('可以访问网络：') + [protocol, host].filter(word).join(' · ');

// MCP forms: each property of the schema is one question, and its answer, always text, becomes the schema's value.
const FORM_MODES = new Set(['form', 'openai/form', 'openaiForm']), FIELD_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const FIELDS = 50, CHOICES = 200, URL_LIMIT = 8000;
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const invalid = () => Object.assign(new Error('invalid_answer'), { code: 'invalid_answer' });
// The choices of a property as { value, label }: undefined when it has none, null when they cannot be shown.
function choicesOf({ enum: values, enumNames, oneOf, anyOf }, read) {
  const titled = oneOf ?? anyOf;
  const rows = Array.isArray(values) ? values.map((value, index) => [value, enumNames?.[index]]) : Array.isArray(titled) ? titled.map(row => [row?.const, row?.title]) : null;
  if (!rows) return undefined;
  if (!rows.length || rows.length > CHOICES || rows.some(([value]) => !word(value) && !Number.isFinite(value))) return null;
  // Choices that read the same are told apart by a number: a value is never shown raw.
  const labels = numbered(rows.map(([value, title]) => read.line(word(title) ?? String(value), WORDS.label)));
  return rows.map(([value], index) => ({ value, label: labels[index] }));
}
const rangeOf = ({ minimum: from, maximum: to }) => Number.isFinite(from) && Number.isFinite(to) ? `${from}–${to}`
  : Number.isFinite(from) ? `≥ ${from}` : Number.isFinite(to) ? `≤ ${to}` : null;
function fieldOf([id, schema], required, read) {
  const list = schema?.type === 'array', choices = choicesOf((list ? schema.items : schema) ?? {}, read);
  const type = list || choices ? 'string' : schema?.type;
  if (!word(id) || id.length > 200 || choices === null || list && !choices || !FIELD_TYPES.has(type)) return null;
  const question = [read.line(word(schema.title) ?? id), word(schema.description) && read.text(schema.description), rangeOf(schema)].filter(Boolean).join(' · ');
  return { id, schema, list, choices, type, required, question: { id, question, type, required,
    ...(choices && { options: choices.map(({ label }) => ({ label })), allowFreeText: false }), ...(list && { multiSelect: true }) } };
}
// The fields of a form, or null for one that cannot be shown whole.
function formOf(schema, read) {
  const properties = schema?.properties ?? {};
  if (schema?.type !== 'object' || typeof properties !== 'object' || Array.isArray(properties) || Object.keys(properties).length > FIELDS) return null;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const fields = Object.entries(properties).map(entry => fieldOf(entry, required.includes(entry[0]), read));
  return fields.every(Boolean) ? fields : null;
}
const within = (size, from, to) => !(size < from) && !(size > to);
// An answer as its schema's value; undefined for an optional one left empty.
function valueOf({ schema, list, choices, type, required }, given = []) {
  const all = Array.isArray(given) ? given : [given];
  if (all.some(text => typeof text !== 'string' || text.length > 16000)) throw invalid();
  const texts = all.filter(text => text.trim()), [text] = texts;
  if (!texts.length && !required) return undefined;
  if (!texts.length || !list && texts.length > 1) throw invalid();
  if (choices) {
    const picked = texts.map(label => choices.find(choice => choice.label === label) ?? choices.find(choice => String(choice.value) === label));
    if (!picked.every(Boolean) || list && !within(picked.length, schema.minItems, schema.maxItems)) throw invalid();
    return list ? picked.map(choice => choice.value) : picked[0].value;
  }
  if (type === 'string') { if (!within(text.length, schema.minLength, schema.maxLength)) throw invalid(); return text; }
  const plain = text.trim();
  if (type === 'boolean') { if (!['true', 'false'].includes(plain)) throw invalid(); return plain === 'true'; }
  const number = NUMBER.test(plain) ? Number(plain) : NaN;
  if (!Number.isFinite(number) || type === 'integer' && !Number.isSafeInteger(number) || !within(number, schema.minimum, schema.maximum)) throw invalid();
  return number;
}
function linkOf(url) {
  if (typeof url !== 'string' || url.length > URL_LIMIT || !URL.canParse(url)) return null;
  return ['http:', 'https:'].includes(new URL(url).protocol) ? { url } : null;
}
// Only the permissions that were asked for, for this turn.
function granted({ permissions: requested }) {
  if (!requested || typeof requested !== 'object') return null;
  return { permissions: Object.fromEntries(['network', 'fileSystem'].filter(key => requested[key] != null).map(key => [key, requested[key]])), scope: 'turn' };
}
// A Codex question's options are all it takes, unless it asks for other words too (isOther) or has none.
const closedTo = ({ options, isOther }) => !isOther && options?.length ? options.map(option => option.label) : null;
const allowance = (kind, params) => kind === 'permissions' ? granted(params) : ['command', 'file-change'].includes(kind) ? { decision: 'accept' } : null;

// permissions(): what the owner's session may do now (full, config, ask), or null where someone else decides (a role's helper).
// A sub-agent of this conversation (events.helper) asks through the same cards, named as `asker`. ownFolder(cwd): it is the session's own.
// own: the session's spec, with its position and its two secrets, all that an approval masks. A question, a form with fields and a notice are masked as events are.
function createRequests(rpc, events, state, isActive = () => true, permissions = () => null, ownFolder = () => false, own = {}) {
  const { clean: cleanEvent = value => value, translate = value => value } = events, clean = secretCleaner({ ...own, env: {} });
  const pending = new Map(), fileChanges = new Map();
  // The turn a stop ended. Its helpers get no more cards until the next turn.
  let halted;
  const isLead = threadId => !threadId || threadId === events.binding.providerSessionId;
  const changeKey = ({ threadId }, itemId) => `${isLead(threadId) ? '' : threadId}/${itemId}`;
  const changesOf = params => fileChanges.get(changeKey(params, params.itemId)) || [];
  // The cards the session's state waits on: a helper's also while the lead is idle.
  const holds = ({ payload, asker }) => payload.blocking && !!(asker || isActive());
  const waits = () => [...pending.values()].some(holds);
  function settle(requestId, resolution, resume = true) {
    const task = pending.get(requestId);
    if (!task) return;
    pending.delete(requestId);
    events.publish('request.resolved', { requestId, resolution, reason: null });
    if (resume && holds(task) && !waits()) state(isActive() ? 'running' : 'idle');
    return task;
  }
  function resolve(requestId, result, resolution) {
    const task = pending.get(requestId);
    if (!task) throw new Error('request_expired');
    try { rpc.respond(task.id, result); }
    catch (error) { settle(requestId, 'expired', false); throw error; }
    settle(requestId, resolution);
  }
  // A card that goes without the owner's answer: Codex gets its one refusal, if it still listens.
  function dismiss(requestId, resolution, replies, resume) {
    const task = settle(requestId, resolution, resume);
    try { rpc.respond(task.id, replies[task.kind]); } catch {}
  }
  const cancel = requestId => resolve(requestId, CANCELLED[pending.get(requestId)?.kind], 'cancelled');
  const unfit = error => Object.assign(error, { message: translate('回答不符合要求，请检查后再提交。') });
  // An option goes back in the agent's own words, however the card had to write it.
  function questionAnswers({ params, payload }, supplied) {
    const expected = params.questions || [], answers = {};
    if (Object.keys(supplied).some(id => !expected.some(question => question.id === id))) throw invalid();
    for (const [index, question] of expected.entries()) {
      const { id, options } = question, value = supplied[id], only = closedTo(question);
      const values = [value].flat().map(label => ownLabel(options, payload.questions[index].options ?? [], label));
      if (!values.length || values.some(x => typeof x !== 'string' || !x.trim() || x.length > 16000)) throw invalid();
      if (only && !values.every(x => only.includes(x))) throw unfit(invalid());
      answers[id] = { answers: values };
    }
    return { answers };
  }
  function formContent({ form }, supplied) {
    if (Object.keys(supplied).some(id => !form.some(field => field.id === id))) throw invalid();
    try {
      return Object.fromEntries(form.map(field => [field.id, valueOf(field, Object.hasOwn(supplied, field.id) ? supplied[field.id] : undefined)]).filter(([, value]) => value !== undefined));
    } catch (error) { throw unfit(error); }
  }
  // All that Allow gives besides the command and the edited files, a statement each: a name can neither add one nor hide a character. A path or
  // host is not masked: <secret> would hide what is granted.
  function accessOf(kind, params) {
    const { cwd, grantRoot, networkApprovalContext: network, additionalPermissions } = params;
    const profile = kind === 'permissions' ? granted(params)?.permissions : kind === 'command' && additionalPermissions;
    const { facts, files } = kind === 'file-change' ? filesOf(changesOf(params), translate) : { facts: [], files: [] };
    if (kind === 'file-change' && grantRoot) facts.unshift(translate('这次会话里可以写入：') + grantRoot);
    const keys = kind === 'command' && params.kind === 'writeStdin' && keysOf(params.command, translate);
    if (keys) facts.push(translate('会依次按下这些键：') + keys);
    else if (kind === 'command' && !word(params.command)) facts.push(translate(params.kind === 'writeStdin' ? '它没有说明要输入什么。' : '它没有说明要运行什么命令。'));
    if (['command', 'permissions'].includes(kind)) facts.push(word(cwd) && !ownFolder(cwd) && translate('工作文件夹：') + cwd,
      network && hostOf(network, translate), ...profile ? permissionsOf(profile, translate) : []);
    return { facts, files };
  }
  function titleOf(kind, params, { form, link }) {
    if (link) return '它请你打开一个网页';
    // Codex asks for an MCP tool call's approval as a form without fields.
    if (form && !form.length) return '它要使用工具';
    if (kind === 'command' && params.kind === 'writeStdin') return TITLES.writeStdin;
    const changes = kind === 'file-change' ? changesOf(params) : [];
    return changes.length && changes.every(change => deedOf(change) === 'delete') ? TITLES.delete : TITLES[kind];
  }
  // Null when what Agentrix has to state is too long to show. A reason is a statement that quotes it, so it cannot pass for the command.
  function cardOf(kind, params, { form, link, asker, read }) {
    const questions = kind === 'question' ? (params.questions || []).map(x => ({ id: x.id, header: read.line(x.header), question: read.text(x.question),
      isSecret: !!x.isSecret, allowFreeText: !closedTo(x), ...(x.options ? { options: optionsOf(x.options, read) } : {}) })) : form?.length ? form.map(field => field.question) : null;
    const { facts: given, files } = accessOf(kind, params), listed = fit(files.map(lineRow), NAMES_LIMIT);
    const message = kind === 'elicitation' && word(params.message), why = word(params.reason);
    const { preview, left } = previewOf(form && !form.length ? argumentsOf(params, clean) : [clean(word(params.command) ?? '')], message ? clean(message) : '');
    const facts = statementsOf(given, left + listed.left + read.left, translate, why && quoted(translate('给出的原因：'), clean(why), REASON_LIMIT));
    return facts && { requestId: randomUUID(), kind, blocking: params.isBlocking !== false, title: titleOf(kind, params, { form, link }), ...(facts.length && { facts }),
      preview: [listed.text, preview].filter(Boolean).join('\n\n'), actions: ['allow', 'deny'], ...(asker && { asker }), ...(link && { link }), ...(questions && { questions }),
      providerData: { approvalId: params.approvalId ?? null, itemId: params.itemId ?? null, ...(kind === 'elicitation' && { mode: params.mode }) } };
  }
  // Codex gets a request's one refusal, and nothing opens.
  const refuse = ({ id, method }) => METHODS[method] ? rpc.respond(id, CANCELLED[METHODS[method]]) : rpc.reject(id);
  return {
    refuse,
    // The files a change names, for its card: called with every item notice, a helper's too.
    observeFileChange(method, params) {
      const { item, turnId, threadId } = params;
      if (item?.type !== 'fileChange' || typeof item.id !== 'string') return;
      if (isLead(threadId) ? turnId && turnId !== events.binding.turnId : !events.helper?.(threadId)) return;
      const key = changeKey(params, item.id);
      if (method === 'item/completed') fileChanges.delete(key);
      if (method !== 'item/started' || !Array.isArray(item.changes)) return;
      fileChanges.set(key, item.changes.map(change => ({ path: change?.path, type: change?.kind?.type,
        moves: [change?.kind?.move_path, change?.kind?.movePath].filter(destination => destination != null) })));
      if (fileChanges.size > 400) fileChanges.delete(fileChanges.keys().next().value);
    },
    workerIntent(requestId) {
      const task = pending.get(requestId);
      if (task?.kind === 'file-change') return { operation: 'edit', paths: changesOf(task.params).flatMap(({ path, moves }) => [path, ...moves]) };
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
      const lead = isLead(params.threadId), asker = lead ? null : events.helper?.(params.threadId);
      if (!kind || (lead ? params.turnId && params.turnId !== events.binding.turnId : !asker)) return rpc.reject(message.id);
      if (asker && events.helperEnded(params.threadId)) return rpc.respond(message.id, DECLINED[kind]);
      if (asker && halted === events.binding.turnId) return rpc.respond(message.id, CANCELLED[kind]);
      if (kind === 'question' && own.position === 'manager') return rpc.respond(message.id, managerAnswers(params));
      // A helper keeps the permissions it was sent out with; the owner may have allowed everything since.
      const allowed = asker && permissions() === 'full' && allowance(kind, params);
      if (allowed) return rpc.respond(message.id, allowed);
      const elicited = kind === 'elicitation', read = createReader(clean);
      const form = elicited && FORM_MODES.has(params.mode) ? formOf(params.requestedSchema, read) : null, link = elicited && params.mode === 'url' ? linkOf(params.url) : null;
      const payload = elicited && !form && !link ? null : cardOf(kind, params, { form, link, asker, read });
      if (!payload) {
        rpc.respond(message.id, DECLINED[kind]);
        events.notice?.(`${clip(oneLine(cleanEvent(word(params.serverName) ?? (elicited ? 'MCP' : 'Codex'))), 80)} · ${translate('它发来的请求无法在这里显示，已拒绝。')}`);
        return;
      }
      pending.set(payload.requestId, { id: message.id, kind, params, form, link, asker, payload });
      events.publish('request.opened', payload, { itemId: asker ? null : itemLink(params.itemId) });
      if (holds(pending.get(payload.requestId))) state('waiting');
    },
    answer(requestId, answer) {
      const task = pending.get(requestId);
      if (!task) throw new Error('request_expired');
      const { kind, form, link } = task, allow = answer?.decision === 'allow';
      if (answer?.decision === 'deny' && ['question', 'elicitation'].includes(kind)) return cancel(requestId);
      if (allow && link) return resolve(requestId, { action: 'accept', content: null, _meta: null }, 'answered');
      if (allow && form && !form.length) return resolve(requestId, { action: 'accept', content: {}, _meta: null }, 'allowed');
      if (kind === 'question' || kind === 'elicitation') {
        const supplied = answer?.answers;
        if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied) || kind === 'elicitation' && !form?.length) throw invalid();
        return resolve(requestId, kind === 'question' ? questionAnswers(task, supplied) : { action: 'accept', content: formContent(task, supplied), _meta: null }, 'answered');
      }
      if (!['allow', 'deny'].includes(answer?.decision)) throw invalid();
      if (allow) {
        const result = allowance(kind, task.params);
        if (!result) throw new Error('invalid_permissions');
        return resolve(requestId, result, 'allowed');
      }
      return kind === 'permissions' ? cancel(requestId) : resolve(requestId, DECLINED[kind], 'denied');
    },
    resolved(id) {
      for (const [requestId, task] of pending) if (task.id === id) settle(requestId, 'expired');
    },
    // A helper that ended asks nothing more, also when Codex did not take its request back.
    declineEnded() {
      for (const [requestId, { asker, params }] of [...pending]) if (asker && events.helperEnded(params.threadId)) dismiss(requestId, 'expired', DECLINED);
    },
    waits, cancel,
    // keepHelpers: the lead's turn ended by itself. Its helpers go on, and so do their cards; anything else ends them too. halt: what a helper
    // asks after this is refused until the next turn. A new seat refuses only what is open now.
    cancelAll({ resume = false, keepHelpers = false, halt = !keepHelpers } = {}) {
      if (halt) halted = events.binding.turnId;
      for (const key of [...fileChanges.keys()]) if (!keepHelpers || key.startsWith('/')) fileChanges.delete(key);
      for (const [id, { asker }] of [...pending]) if (!keepHelpers || !asker) dismiss(id, 'cancelled', CANCELLED, resume);
    },
    snapshot: () => [...pending.values()].map(x => x.payload),
  };
}

module.exports = { createRequests };
