const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { workerRefusal, killsByName } = require('../cli-adapters/workers.cjs');
const { commandPhrase } = require('../../command-phrase.cjs');
const { scrubText } = require('../../shared/privacy-scrub.cjs');
const { WORDS, secretCleaner, createReader, numbered, quoted, statementsOf, fieldsOf, untold, lineRow, changeRow, fit } = require('../../shared/readable-text.cjs');
const { sameDirectory } = require('../../session-files.cjs');
const { ROLE_SERVER, ROLE_TOOLS, errorWithCode } = require('./session.cjs');

const READ_TOOLS = new Set(['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'grep_search', 'find_by_name']);
const EDIT_TOOLS = new Set(['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const PATH_FIELDS = ['AbsolutePath', 'FilePath', 'TargetFile', 'SearchPath', 'SearchDirectory', 'DirectoryPath', 'WorkingDirectory', 'Cwd',
  'Path', 'path', 'paths', 'cwd', 'file_path'];
// An event names its item only by an ID of the session's form (native-session/validate.cjs), or the router drops the card. Another tool
// call ID links the card to no item; agy is still answered by its own request ID.
const itemLink = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value) ? value : null;
const kindOf = operation => ({ command: 'command', edit: 'file-change' })[operation] || 'tool';
const optionOf = (options, decision) => options.find(option => option?.kind === (decision === 'allow' ? 'allow_once' : 'reject_once'))?.optionId
  ?? options.find(option => option?.optionId === decision)?.optionId;

// agy's MCP wrapper call is judged as the tool it names (mcp_<server>_<tool>); an unread one logs its field names.
const MCP_CALL = 'call_mcp_tool';
const SERVER_FIELDS = ['ServerName', 'serverName', 'server_name', 'server'], TOOL_FIELDS = ['ToolName', 'toolName', 'tool_name', 'name'];
const field = (input, names) => names.map(name => input[name]).find(value => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value));
function wrappedTool(input) {
  const server = field(input, SERVER_FIELDS), name = field(input, TOOL_FIELDS);
  return !name ? MCP_CALL : name.startsWith('mcp_') || !server ? name : `mcp_${server}_${name}`;
}

function toolIntent(toolCall) {
  const { rawInput, args, locations } = toolCall;
  const input = rawInput ?? args ?? {};
  const tool = toolCall.name === MCP_CALL && input instanceof Object ? wrappedTool(input) : toolCall.name;
  const listed = Array.isArray(locations) ? locations.map(location => location?.path) : [];
  const paths = [...new Set([...PATH_FIELDS.flatMap(key => [input[key]].flat()), ...listed]
    .filter(value => typeof value === 'string' && value))];
  if (tool === 'run_command') return { operation: 'command', command: input.CommandLine, paths, tool };
  if (EDIT_TOOLS.has(tool)) return { operation: 'edit', paths, tool };
  if (READ_TOOLS.has(tool)) return { operation: 'read', paths, tool };
  return { operation: 'tool', paths, tool, ...(tool === MCP_CALL && input instanceof Object && { fields: Object.keys(input).slice(0, 16) }) };
}

// What a call was given, by the names the other agents' steps use; agy's MCP wrapper holds the real arguments of the tool it names.
const FIELD_NAMES = { Path: 'path', AbsolutePath: 'path', FilePath: 'path', TargetFile: 'path', SearchPath: 'path', SearchDirectory: 'path', DirectoryPath: 'path',
  Query: 'query', Pattern: 'pattern', Url: 'url' };
function toolInput({ name, rawInput, args }) {
  const given = rawInput ?? args;
  if (!(given instanceof Object) || Array.isArray(given)) return null;
  if (name !== MCP_CALL) return Object.fromEntries(Object.entries(given).map(([key, value]) => [FIELD_NAMES[key] ?? key, value]));
  let inner = given.Arguments ?? given.arguments ?? {};
  if (typeof inner === 'string') try { inner = JSON.parse(inner); } catch { inner = { input: inner }; }
  return inner instanceof Object && !Array.isArray(inner) ? inner : { input: inner };
}

const word = value => typeof value === 'string' && value.trim() ? value : null;
// The steps' own words lose whatever looks like a secret. A card never does: there a pattern would hide what is approved.
const cleanText = text => scrubText(text, { secretsOnly: true }).text;

// An approval card holds a sentence for what agy wants, what Agentrix itself states about it (facts, one line each) and what agy gave, as it
// wrote it (preview). The two never mix, so no text can pass for a statement. The limits are those of Claude's cards (claude-sdk/requests.cjs).
// tell: { clean, say }, where clean takes only our own secrets out.
const PREVIEW_LIMIT = 16000, FIELD_LIMIT = 1000;
// The preview and the facts of a card, or null when what Agentrix has to state is too long to show: it is never cut.
function cardWords(pieces, stated, say, unseen = 0) {
  const { text, left } = fit(pieces, PREVIEW_LIMIT), facts = statementsOf(stated, left + unseen, say);
  return facts && { preview: text, ...(facts.length && { facts }) };
}

const textsOf = (given, names) => names.map(name => given?.[name]).filter(value => typeof value === 'string');
const entries = (texts, clean) => [...new Set(texts.filter(word))].map(clean);
const lines = (texts, clean) => entries(texts, clean).map(lineRow);
// agy writes a value as itself or as its text ("true").
const bare = value => String(value).replaceAll('"', '').trim().toLowerCase();
const isFlag = value => ['true', 'false'].includes(bare(value)), isTrue = value => bare(value) === 'true';
// A tool by its name, with every field it was given.
function namedPieces(tool, given, toolCall, clean) {
  if (toolCall.name !== MCP_CALL) return [...lines([tool ?? ''], clean), ...fieldsOf(given, clean)];
  const named = [SERVER_FIELDS, TOOL_FIELDS].map(names => names.find(name => word(given[name]))), inside = ['Arguments', 'arguments'].find(name => given[name] != null);
  const label = textsOf(given, named).join(' · ') || tool;
  return [...lines([label], clean), ...fieldsOf(toolInput(toolCall) ?? {}, clean), ...fieldsOf(untold(given, [], [inside, ...named]), clean)];
}

const REMOVED = ['TargetContent', 'Target', 'old_string'], WRITTEN = ['CodeContent', 'Content', 'content'], ADDED = ['ReplacementContent', 'Replacement', 'new_string', ...WRITTEN];
const changeOf = (row, clean) => [['- ', REMOVED], ['+ ', ADDED]].flatMap(([mark, names]) => textsOf(row, names).filter(Boolean).map(text => changeRow(mark, clean(text))));
// The flags of a change its title tells.
const flagsOf = row => isFlag(row?.AllowMultiple) ? ['AllowMultiple'] : [];
// A file change: its paths, then what goes and what is written, then every other field it was given.
function editCard(given, files, { clean, say }) {
  const chunks = Array.isArray(given.ReplacementChunks) ? given.ReplacementChunks : null, changes = [...changeOf(given, clean), ...(chunks ?? []).flatMap(row => {
    const change = changeOf(row, clean);
    return change.length ? [...change, ...fieldsOf(untold(row, [...REMOVED, ...ADDED], flagsOf(row)), clean)] : fieldsOf({ ReplacementChunks: row }, clean);
  })];
  const emptied = !changes.length && textsOf(given, WRITTEN).length > 0;
  return { title: [given, ...chunks ?? []].some(row => isTrue(row?.AllowMultiple)) ? '它要替换文件中所有匹配的内容' : '它要修改文件',
    pieces: files.length ? [...files, ...changes] : [], words: [...PATH_FIELDS, ...REMOVED, ...ADDED], others: [...flagsOf(given), chunks && 'ReplacementChunks'],
    facts: [chunks && say('共 {count} 处修改').replace('{count}', chunks.length), emptied && say('写入后文件内容为空。')] };
}

// The name agy gives a step, on every call: it changes nothing the call does.
const STEP_LABELS = ['toolSummary', 'toolAction'];
const SEARCH_TOOLS = new Set(['list_dir', 'grep_search', 'find_by_name']), FOLDERS = ['Cwd', 'WorkingDirectory', 'cwd'];
// A command, its folder unless that is the session's own, when it runs in the background, and every other field it was given.
function commandCard(command, given, ownFolder, { clean, say }) {
  const folders = new Set(textsOf(given, FOLDERS).filter(folder => word(folder) && !ownFolder(folder)));
  const wait = given.WaitMsBeforeAsync != null && /^\d+$/.test(bare(given.WaitMsBeforeAsync)) && bare(given.WaitMsBeforeAsync);
  const more = fieldsOf(untold(given, ['CommandLine', ...FOLDERS], [isFlag(given.IsDaemon) && 'IsDaemon', wait && 'WaitMsBeforeAsync', ...STEP_LABELS]), clean);
  return { title: '它要运行命令', pieces: word(command) ? [clean(command)] : [], facts: [!word(command) && say('它没有说明要运行什么命令。'),
    ...[...folders].map(folder => say('工作文件夹：') + clean(folder)), isTrue(given.IsDaemon) && say('命令会在后台运行。'),
    wait && say('运行超过这个时间后会转到后台（毫秒）：') + wait, ...more.map(([head, words]) => quoted(say('它还给出了：'), head + words, FIELD_LIMIT))] };
}
// The title, preview and facts of an approval card, in the words of the other agents' cards.
function cardOf({ operation, tool, command, paths }, toolCall, ownFolder, tell) {
  const raw = toolCall.rawInput ?? toolCall.args ?? {}, given = raw instanceof Object ? raw : { input: raw }, { clean, say } = tell, files = lines(paths, clean);
  const QUERIES = ['Query', 'query'], PATTERNS = ['Pattern', 'pattern'], URLS = ['Url', 'url'], shown = names => ({ pieces: entries(textsOf(given, names), clean), words: names });
  const { title, pieces = [], facts = [], words, others = [] } = operation === 'command' ? commandCard(command, given, ownFolder, tell)
    : operation === 'edit' ? editCard(given, files, tell)
    : SEARCH_TOOLS.has(tool) ? { title: '它要搜索文件', pieces: [...shown([...QUERIES, ...PATTERNS]).pieces, ...files], words: [...QUERIES, ...PATTERNS, ...PATH_FIELDS] }
    : operation === 'read' ? { title: '它要读取文件', pieces: files, words: PATH_FIELDS }
    : tool === 'read_url_content' ? { title: '它要打开网页', ...shown(URLS) }
    : tool === 'search_web' ? { title: '它要搜索网页', ...shown(QUERIES) }
    : { title: /^mcp_/.test(tool) || toolCall.name === MCP_CALL ? '它要使用 MCP 工具' : '它要使用工具' };
  const more = pieces.length && words ? fieldsOf(untold(given, words, [...others, ...STEP_LABELS]), clean) : [];
  const told = cardWords(pieces.length ? [...pieces, ...more] : namedPieces(tool, given, toolCall, clean), facts, say);
  return told && { title, ...told };
}

// A form of agy's: each property of its schema is one question, and its answer, always text, becomes the schema's value.
const FIELDS = 50, CHOICES = 200, FIELD_TYPES = new Set(['string', 'number', 'integer', 'boolean']);
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const invalid = () => errorWithCode('invalid_answer', '回答不符合要求，请检查后再提交。');
// Choices that read the same are told apart by their values, and by a number where those read the same too.
function distinct(rows, read) {
  const labels = rows.map(({ value, title }) => read.line(word(title) ?? String(value), WORDS.label));
  return numbered(rows.map(({ value, title }, index) => labels.indexOf(labels[index]) !== labels.lastIndexOf(labels[index]) && word(title)
    ? `${labels[index]} · ${read.line(String(value), WORDS.label)}` : labels[index]));
}
// The choices of a property as { value, label }: undefined when it has none, null when they cannot be shown.
function choicesOf({ enum: values, enumNames, oneOf, anyOf }, read) {
  const titled = oneOf ?? anyOf;
  const rows = Array.isArray(values) ? values.map((value, index) => ({ value, title: enumNames?.[index] }))
    : Array.isArray(titled) ? titled.map(row => ({ value: row?.const, title: row?.title, description: row?.description })) : null;
  if (!rows) return undefined;
  if (!rows.length || rows.length > CHOICES || rows.some(({ value }) => !word(value) && !Number.isFinite(value))) return null;
  const labels = distinct(rows, read);
  return rows.map(({ value, description }, index) => ({ value, label: labels[index], ...(word(description) && { description: read.text(description) }) }));
}
function fieldOf([id, schema], required, read) {
  const list = schema?.type === 'array', choices = choicesOf((list ? schema.items : schema) ?? {}, read), type = list || choices ? 'string' : schema?.type;
  if (!word(id) || id.length > 200 || choices === null || list && !choices || !FIELD_TYPES.has(type)) return null;
  const question = [read.line(word(schema.title) ?? id), word(schema.description) && read.text(schema.description)].filter(Boolean).join(' · ');
  return { id, schema, list, choices, type, required, question: { id, question, type, required,
    ...(choices && { allowFreeText: false, options: choices.map(({ value, ...option }) => option) }), ...(list && { multiSelect: true }) } };
}
// The fields of a form, or null for one that cannot be shown whole.
function formOf(schema, read) {
  const properties = schema?.properties;
  if (!(properties instanceof Object) || Array.isArray(properties) || Object.keys(properties).length > FIELDS) return null;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const fields = Object.entries(properties).map(entry => fieldOf(entry, required.includes(entry[0]), read));
  return fields.length && fields.every(Boolean) ? fields : null;
}
const within = (size, from, to) => !(size < from) && !(size > to);
// An answer as its schema's value; undefined for an optional one left empty.
function valueOf({ schema, list, choices, type, required }, given = []) {
  const all = [given].flat();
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
function formContent(form, supplied) {
  if (!(supplied instanceof Object) || Array.isArray(supplied) || Object.keys(supplied).some(id => !form.some(field => field.id === id))) throw invalid();
  return Object.fromEntries(form.map(field => [field.id, valueOf(field, Object.hasOwn(supplied, field.id) ? supplied[field.id] : undefined)])
    .filter(([, value]) => value !== undefined));
}

const formReply = (decision, content) => content ? { action: 'accept', content } : { action: decision === 'deny' ? 'decline' : 'cancel' };

// A form as a request that waits for the owner, or null when it cannot be shown whole.
function formTask(id, params, { clean, say }) {
  const read = createReader(clean), form = [undefined, 'form'].includes(params?.mode) ? formOf(params.requestedSchema, read) : null;
  if (!form) return null;
  const itemId = itemLink(params.toolCallId);
  return { id, itemId, form, intent: { operation: 'question', paths: [] }, payload: { requestId: randomUUID(), kind: 'elicitation', blocking: true,
    title: '它有问题要问你', ...cardWords([clean(word(params.message) ?? '')], [], say, read.left), actions: ['allow', 'deny'],
    questions: form.map(field => field.question), providerData: { itemId } } };
}

function refusal(spec, intent) {
  if (intent.operation === 'tool') return 'unknown_tool';
  return workerRefusal(spec, intent);
}

// A tool call that waits for its approval, as its card shows it, or null when the card cannot state all it has to.
function approvalTask(id, { toolCall, options }, intent, authorized, ownFolder, tell) {
  const itemId = itemLink(toolCall.toolCallId), card = cardOf(intent, toolCall, ownFolder, tell);
  return card && { id, itemId, options, intent, authorized, payload: { requestId: randomUUID(), kind: kindOf(intent.operation), blocking: true,
    ...card, actions: ['allow', 'deny'], providerData: { itemId } } };
}

// What a request that was refused by a rule asked for, for the role's run.
function askedFor({ operation, command, tool, fields }) {
  if (operation === 'command' && typeof command === 'string') return commandPhrase(command).phrase;
  return operation === 'tool' ? `Unknown tool request${fields ? ` (${fields})` : ''}` : tool;
}

// What the Engineering Manager of a split lead (shared/positions.mjs) is told should a question of its come as a form: none is offered to it.
const MANAGER_QUESTION = 'The Engineering Manager does not ask the owner. Call report with status "question", the question as text and its choices as options: '
  + 'the Researcher asks the owner. Go on with whatever does not depend on the answer.';
// translate: facts carry values, so they are written in the owner's language here; the window looks up the titles.
function createRequests({ spec, rpc, events, providerSessionId, active, setState, translate = value => value }) {
  const pending = new Map(), tell = { clean: secretCleaner({ ...spec, env: {} }), say: translate };
  const trustedRoleTool = spec.mcpServers?.filter(server => server.name === ROLE_SERVER).length === 1;
  const owner = spec.owner === 'gui';
  // The Researcher of a split lead (shared/positions.mjs) reads as a read-only role does, by the same rules and with no card, whatever Settings say.
  // Beside that it has the lead's Agentrix tools, whose rights main decides, and its questions to the owner.
  const researcher = owner && spec.position === 'researcher';
  // A folder agy names is read from the session's own.
  function ownFolder(folder) {
    const { cwd, kind } = spec;
    if (!cwd) return false;
    return kind === 'ssh' ? path.posix.resolve(cwd, folder) === path.posix.resolve(cwd) : sameDirectory(path.resolve(cwd, folder), cwd);
  }
  function respond(id, options, decision) {
    const optionId = decision && (owner ? optionOf(options, decision) : options.find(option => option?.optionId === decision)?.optionId);
    return rpc.respond(id, { outcome: typeof optionId === 'string' ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
  }

  function publishResolved(requestId, { intent, itemId }, resolution, reason) {
    events.publish('request.resolved', { requestId, resolution, reason, ...(reason && { action: askedFor(intent) }) }, { itemId });
  }

  function settle(requestId, decision, resolution, reason = null, content) {
    const task = pending.get(requestId);
    if (!task || task.settling) throw errorWithCode('request_expired');
    task.settling = true;
    try {
      if (!rpc.closed) task.form ? rpc.respond(task.id, formReply(decision, content)) : respond(task.id, task.options, decision);
    } finally {
      pending.delete(requestId);
      publishResolved(requestId, task, resolution, reason);
      if (!pending.size && active()) setState('running');
    }
  }

  // Whether the request still waits once the session said so.
  function wait(task) {
    const { itemId, payload } = task;
    pending.set(payload.requestId, task);
    setState('waiting');
    if (!pending.has(payload.requestId)) return false;
    events.publish('request.opened', payload, { itemId });
    return true;
  }

  // agy asks its questions in the chat instead when the form is refused, so one that cannot be shown whole is.
  function openForm(id, params) {
    if (owner && spec.position === 'manager') return rpc.reject(id, undefined, MANAGER_QUESTION);
    const task = owner && params?.sessionId === providerSessionId() && active() && pending.size < 100 ? formTask(id, params, tell) : null;
    if (!task) return rpc.reject(id);
    wait(task);
  }

  function open(message) {
    const { id, method, params } = message;
    if (method === 'elicitation/create') return openForm(id, params);
    if (method !== 'session/request_permission') return rpc.reject(id);
    if (params?.sessionId !== providerSessionId() || !active() || !params.toolCall || !Array.isArray(params.options) || pending.size >= 100)
      return rpc.respond(id, { outcome: { outcome: 'cancelled' } });
    const intent = toolIntent(params.toolCall);
    if (!owner && trustedRoleTool && ROLE_TOOLS.has(intent.tool)) return respond(id, params.options, 'allow');
    if (researcher) {
      const reason = trustedRoleTool && intent.tool?.startsWith(`mcp_${ROLE_SERVER}_`) ? null : refusal({ ...spec, readOnly: true }, intent);
      respond(id, params.options, reason ? 'deny' : 'allow');
      return reason && publishResolved(randomUUID(), { intent, itemId: itemLink(params.toolCall.toolCallId) }, 'denied', reason);
    }
    // An owner's session keeps its own permission choice for everything but a stop by program name, which reaches the whole computer.
    const killing = owner && intent.operation === 'command' && killsByName(intent.command);
    if (owner && spec.permissions !== 'ask' && !killing) return respond(id, params.options, 'allow');
    const policyReason = owner ? killing ? 'kill_by_name' : null : refusal(spec, intent);
    const decided = owner || !spec.decidePermission, task = policyReason ? null : approvalTask(id, params, intent, decided, ownFolder, tell);
    // A refusal known at once is answered at once: no approval card opens and the session does not wait. Only a folder no path can be is too
    // long for a card.
    if (!task) {
      respond(id, params.options, 'deny');
      return publishResolved(randomUUID(), { intent, itemId: itemLink(params.toolCall.toolCallId) }, 'denied', policyReason ?? 'invalid_path');
    }
    const { requestId } = task.payload;
    if (!wait(task) || decided) return;
    void Promise.resolve().then(() => spec.decidePermission(intent)).catch(() => 'approval_check_failed').then(decision => {
      if (!pending.has(requestId)) return;
      const reason = decision === null ? null : typeof decision === 'string' && decision ? decision : 'approval_required';
      task.authorized = !reason;
      settle(requestId, task.authorized ? 'allow' : 'deny', task.authorized ? 'allowed' : 'denied', reason);
    }).catch(() => {});
  }

  return {
    open,
    answer(requestId, answer) {
      const task = pending.get(requestId);
      if (!task) throw errorWithCode('request_expired');
      if (answer?.decision === 'deny') return settle(requestId, 'deny', 'denied');
      if (task.form) return settle(requestId, 'allow', 'answered', null, formContent(task.form, answer?.answers));
      if (answer?.decision === 'allow' && task.authorized) return settle(requestId, 'allow', 'allowed');
      throw errorWithCode('invalid_answer');
    },
    cancel: requestId => settle(requestId, pending.get(requestId)?.form ? null : 'deny', 'cancelled'),
    // Every request goes, each on its own: an answer that cannot be written keeps none of the others waiting and does not stop the turn's end or the close.
    clear: () => {
      for (const [id, task] of [...pending]) if (!task.settling) try { settle(id, null, 'cancelled'); } catch {}
    },
    workerIntent: requestId => pending.get(requestId)?.intent,
    snapshot: () => [...pending.values()].map(task => task.payload),
  };
}

module.exports = { createRequests, toolIntent, toolInput, cleanText };
