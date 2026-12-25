export const ROLE_ACCESS = Object.freeze(/** @type {const} */ (['read', 'scoped', 'all']));
export const ROLE_CARD_MAX_BYTES = 256 * 1024;
export const ROLE_DEFINITION_LIMITS = Object.freeze({ description: [1, Infinity], cardBytes: ROLE_CARD_MAX_BYTES });

const encoder = new TextEncoder();
const permissionLabel = access => access === 'all' ? 'full project writes' : access === 'scoped' ? 'scoped writes' : 'read-only';
export const utf8Bytes = value => encoder.encode(String(value ?? '')).length;
export function roleCardBytes(name, { description = '', access = 'read' } = {}) {
  const note = access === 'read' ? '.' : '. Follow any narrower file scope in this task.';
  return utf8Bytes(['# Role: ' + (name ?? ''), description, '## Permissions\n' + permissionLabel(access) + note].join('\n\n'));
}

const LEGACY_LISTS = new Set(['upstream', 'downstream', 'doNot', 'inputs', 'workflow', 'escalateWhen']);
const LEGACY_STRINGS = new Set(['objective', 'output', 'doneWhen']);
const LEGACY_KEYS = new Set([...LEGACY_LISTS, ...LEGACY_STRINGS, 'tools']);

const DEFAULT_NAMES = Object.freeze({
  zh: Object.freeze({
    owner: '主人', orchestrator: '总指挥', product: '产品', architect: '架构师', designer: '设计师', developer: '开发',
    reviewer: '审查', qa: '测试', devops: '运维', security: '安全', frontend: '前端', backend: '后端', performance: '性能',
    'game-designer': '游戏策划', gameplay: '玩法程序', 'engine-tools': '引擎工具', 'game-qa': '游戏测试',
    'tech-art': '技术美术', 'level-content': '关卡内容', 'concept-art': '概念画师',
    researcher: '研究', desktop: '桌面端', database: '数据库', ai: '人工智能', docs: '文档', a11y: '无障碍',
  }),
  en: Object.freeze({
    owner: 'Owner', orchestrator: 'Orchestrator', product: 'Product', architect: 'Architect', designer: 'Designer', developer: 'Developer',
    reviewer: 'Reviewer', qa: 'QA Tester', devops: 'DevOps', security: 'Security', frontend: 'Frontend', backend: 'Backend', performance: 'Performance',
    'game-designer': 'Game Design', gameplay: 'Gameplay Dev', 'engine-tools': 'Engine Tools', 'game-qa': 'Game QA',
    'tech-art': 'Tech Art', 'level-content': 'Level Design', 'concept-art': 'Concept Artist',
    researcher: 'Researcher', desktop: 'Desktop', database: 'Database', ai: 'AI', docs: 'Docs', a11y: 'Accessibility',
  }),
});

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unsafe = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]|\p{Bidi_Control}|\p{Surrogate}/u;
const normalized = value => typeof value === 'string' ? value.replace(/\r\n/g, '\n').normalize('NFC').trim() : '';
const fits = (value, min) => !unsafe.test(value) && [...value].length >= min;
const problem = field => ({ error: { code: /** @type {const} */ ('role-definition'), field } });

/** @param {unknown} value @param {{ name?: string }} [options] */
export function normalizeRoleDefinition(value, { name = '' } = {}) {
  if (!record(value)) return problem('definition');
  if (Object.keys(value).some(key => key !== 'description' && key !== 'access')) return problem('definition');
  if (typeof value.description !== 'string') return problem('definition.description');
  const description = normalized(value.description);
  const [min] = ROLE_DEFINITION_LIMITS.description;
  if (!fits(description, min)) return problem('definition.description');
  if (!ROLE_ACCESS.includes(value.access)) return problem('definition.access');
  const bytes = roleCardBytes(name, { description, access: value.access });
  if (bytes > ROLE_CARD_MAX_BYTES) {
    return { error: { code: /** @type {const} */ ('role-card-too-large'), field: 'definition.description', bytes, limit: ROLE_CARD_MAX_BYTES } };
  }
  return { definition: { description, access: value.access } };
}

/** @param {unknown} value */
export const isLegacyRoleDefinition = value => record(value)
  && !Object.hasOwn(value, 'description') && !Object.hasOwn(value, 'access')
  && Object.keys(value).some(key => LEGACY_KEYS.has(key));

function detectLocale(legacy) {
  const sample = [
    legacy.objective, legacy.output, legacy.doneWhen,
    ...legacy.inputs, ...legacy.doNot, ...legacy.workflow, ...legacy.escalateWhen,
  ].join('\n');
  return /[\u4e00-\u9fff]/.test(sample) ? 'zh' : 'en';
}

/** @param {unknown} value @param {{ mapId?: (id: string) => string }} [options] */
export function normalizeLegacyRoleDefinition(value, { mapId } = {}) {
  if (!record(value) || Object.keys(value).some(key => !LEGACY_KEYS.has(key))) return problem('definition');
  const legacy = {};
  for (const key of LEGACY_STRINGS) {
    const input = value[key];
    if (input !== undefined && typeof input !== 'string') return problem('definition.' + key);
    const text = normalized(input ?? '');
    if (unsafe.test(text) || key !== 'output' && text.includes('\n')) return problem('definition.' + key);
    legacy[key] = text;
  }
  for (const key of LEGACY_LISTS) {
    const input = value[key] ?? [];
    if (!Array.isArray(input) || !input.every(item => typeof item === 'string')) return problem('definition.' + key);
    let items = input.map(normalized).filter(Boolean);
    if (items.some(item => unsafe.test(item) || item.includes('\n'))) return problem('definition.' + key);
    if (key === 'upstream' || key === 'downstream') {
      if (mapId) items = items.map(id => mapId(id));
      items = [...new Set(items)].slice(0, 6);
    }
    legacy[key] = items;
  }
  const { tools } = value;
  if (!record(tools) || Object.keys(tools).some(key => key !== 'write' && key !== 'commands')) return problem('definition.tools');
  if (tools.write !== 'none' && tools.write !== 'scoped') return problem('definition.tools.write');
  if (typeof tools.commands !== 'boolean') return problem('definition.tools.commands');
  return { legacy: { ...legacy, tools: { write: tools.write, commands: tools.commands } } };
}

/** @param {any} legacy @param {{ locale?: 'zh' | 'en', names?: Record<string, string>, name?: string }} [options] */
export function mergeLegacyRoleDefinition(legacy, { locale, names = {}, name = '' } = {}) {
  const lang = locale === 'zh' || locale === 'en' ? locale : detectLocale(legacy);
  const label = id => names[id] ?? DEFAULT_NAMES[lang][id] ?? id;
  const joiner = lang === 'zh' ? '、' : ', ';
  const body = [];
  if (legacy.upstream.length || legacy.downstream.length) {
    const parts = lang === 'zh'
      ? [legacy.upstream.length && `从${legacy.upstream.map(label).join(joiner)}接活`,
        legacy.downstream.length && `结果交给${legacy.downstream.map(label).join(joiner)}`]
      : [legacy.upstream.length && `takes work from ${legacy.upstream.map(label).join(joiner)}`,
        legacy.downstream.length && `hands to ${legacy.downstream.map(label).join(joiner)}`];
    body.push((lang === 'zh' ? '协作：' : 'Collaboration: ') + parts.filter(Boolean).join(lang === 'zh' ? '，' : '; ') + (lang === 'zh' ? '。' : '.'));
  }
  const listSection = (heading, items, numbered = false) => {
    if (!items.length) return;
    body.push(heading + '\n' + items.map((item, index) => (numbered ? `${index + 1}. ` : '- ') + item).join('\n'));
  };
  listSection(lang === 'zh' ? '只以这些材料为准：' : 'Trusted sources:', legacy.inputs);
  listSection(lang === 'zh' ? '不要做：' : 'Do not:', legacy.doNot);
  listSection(lang === 'zh' ? '做法：' : 'Workflow:', legacy.workflow, true);
  if (legacy.output) body.push((lang === 'zh' ? '交出：' : 'Output: ') + legacy.output);
  if (legacy.doneWhen) body.push((lang === 'zh' ? '做完的标准：' : 'Done when: ') + legacy.doneWhen);
  listSection(lang === 'zh' ? '遇到这些情况先停下来上报：' : 'Stop and escalate when:', legacy.escalateWhen);
  if (!legacy.tools.commands) body.push(lang === 'zh' ? '不要运行命令。' : 'Do not run commands.');
  const sections = [...(legacy.objective ? [legacy.objective] : []), ...(body.length ? [body.join('\n')] : [])];
  const access = legacy.tools.write === 'scoped' ? 'scoped' : 'read';
  return normalizeRoleDefinition({ description: sections.join('\n\n'), access }, { name });
}
