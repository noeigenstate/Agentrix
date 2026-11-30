const { test } = require('node:test');
const assert = require('node:assert/strict');
const { roleTemplateMarkdown, parseRoleMarkdown, ROLE_TEMPLATE_LIMITS } = require('../src/features/agents/role-template.ts');

const FIELDS = ['objective', 'upstream', 'downstream', 'inputs', 'doNot', 'workflow', 'output', 'tools', 'doneWhen', 'escalateWhen'];
const reviewer = {
  objective: 'Review the changed files and report each problem with evidence',
  upstream: ['frontend', 'owner'], downstream: ['orchestrator'],
  inputs: ['The diff handed over at dispatch', 'The task brief'],
  doNot: ['DO NOT edit any file', 'DO NOT run the whole test suite'],
  workflow: ['Read the brief', 'Read the diff line by line', 'Write the findings'],
  output: 'Output exactly this JSON:\n```json\n{ "status": "pass | fail", "summary": "", "issues": [] }\n```',
  tools: { write: 'none', commands: false },
  doneWhen: 'Every changed file has been read and each finding has a file and line',
  escalateWhen: ['The diff is missing', 'Two fixes in a row failed'],
};
const chineseRole = {
  objective: '把主人的需求写成一份可执行的接口约定',
  upstream: ['owner'], downstream: ['backend', 'frontend'], inputs: [],
  doNot: ['严禁写具体函数', '不要替别的角色做决定'],
  workflow: ['读需求', '列出接口', '写约定'],
  output: '## 结论\n## 接口\n## 待定',
  tools: { write: 'scoped', commands: true },
  doneWhen: '每个接口都有输入、输出和错误情况',
  escalateWhen: ['需求互相矛盾'],
};

test('the template has the intro and all six sections with their limits, in Chinese and in English', () => {
  const zh = roleTemplateMarkdown('zh'), en = roleTemplateMarkdown('en');
  assert.match(zh, /只输出这份 Markdown/);
  assert.match(en, /Output only this Markdown/);
  for (const title of ['核心使命与协作位置', '职责红线', '标准执行步骤', '输出契约', '工具权限', '完工与上报']) assert.ok(zh.includes(title), title);
  for (const title of ['Mission & Position', 'Strict Boundaries', 'Workflow', 'Output Contract', 'Tool Permissions', 'Done & Escalation']) assert.ok(en.includes(title), title);
  assert.match(zh, /禁止输出任何开场白、客套话或总结性废话/);
  for (const limit of [12, 120, 600, 200, 80, 100]) assert.ok(zh.includes(String(limit)) && en.includes(String(limit)), String(limit));
  assert.equal(ROLE_TEMPLATE_LIMITS.output, 600);
});

test('the empty template recognises nothing and names every field as missing', () => {
  for (const language of ['zh', 'en']) {
    const result = parseRoleMarkdown(roleTemplateMarkdown(language));
    assert.deepEqual(result.definition, {}, language);
    assert.equal(result.name, undefined);
    assert.deepEqual(result.missing, FIELDS);
  }
});

test('a filled template parses back to the same role (round trip)', () => {
  for (const language of ['zh', 'en']) {
    for (const [name, definition] of [['Reviewer', reviewer], ['架构师', chineseRole]]) {
      const text = roleTemplateMarkdown(language, { name, definition });
      assert.deepEqual(parseRoleMarkdown(text), { definition, name, missing: [], clipped: [] }, `${language} ${name}`);
    }
  }
});

test('the template lists the team members so the AI can name upstream and downstream', () => {
  const text = roleTemplateMarkdown('zh', undefined, [{ id: 'frontend', name: '前端' }, { id: 'reviewer', name: '审查' }]);
  assert.match(text, /frontend（前端）/);
  assert.match(text, /owner（主人）/);
});

const englishReply = `Sure! Here is the role you asked for:

\`\`\`markdown
# Role: Reviewer

## 1. Mission & Position
- **Sole objective:** Review the changed files and report each problem with evidence
- **Upstream:** frontend, the owner
- **Downstream:** orchestrator
- **Trusted inputs:**
  * The diff handed over at dispatch
  * The task brief

## 2. Strict Boundaries
- DO NOT edit any file
- Don't run the whole test suite

## 3. Workflow
Step 1: Read the brief
Step 2: Read the diff
  line by line
Step 3: Write the findings

## 4. Output Contract
Output strictly in the following format, with no preamble, pleasantries or closing summary:
\`\`\`json
{ "status": "pass | fail", "summary": "", "issues": [] }
\`\`\`

## 5. Tool Permissions
- Modify files: Not allowed
- Run commands: no

## 6. Done & Escalation
- Done when: Every changed file has been read
- Escalate when:
  - The diff is missing
  - Two fixes in a row failed
\`\`\`

Let me know if you want any changes!`;

const chineseReply = `好的，下面是为你的项目写的角色。

# 角色：架构师

## 一、核心使命与协作位置
唯一目标：把主人的需求写成一份可执行的接口约定
上游输入：主人
下游交接：backend、frontend
只信任的输入：无

## 二、职责红线（严禁越界）
严禁写具体函数
不要替别的角色做决定
禁止修改测试

## 三、标准执行步骤
第一步：读需求
第二步：列出接口
（3）写约定

## 四、输出契约
严格按以下格式输出，禁止输出任何开场白、客套话或总结性废话：
## 结论
## 接口
## 待定

## 五、工具权限
- 修改文件：可以（只限派发时给的范围）
- 执行命令：允许

## 六、完工与上报
- 完工标准：每个接口都有输入、输出和错误情况
- 必须上报：需求互相矛盾；主人没有给范围

希望对你有帮助！`;

test('AI replies written in different shapes are recognised', () => {
  const english = parseRoleMarkdown(englishReply);
  assert.equal(english.name, 'Reviewer');
  assert.deepEqual(english.clipped, []);
  assert.deepEqual(english.missing, []);
  assert.deepEqual(english.definition, {
    ...reviewer, doNot: ['DO NOT edit any file', "Don't run the whole test suite"],
    workflow: ['Read the brief', 'Read the diff line by line', 'Write the findings'],
    output: '```json\n{ "status": "pass | fail", "summary": "", "issues": [] }\n```',
    doneWhen: 'Every changed file has been read',
  });

  const chinese = parseRoleMarkdown(chineseReply);
  assert.equal(chinese.name, '架构师');
  assert.deepEqual(chinese.missing, []);
  assert.deepEqual(chinese.definition, {
    ...chineseRole, doNot: ['严禁写具体函数', '不要替别的角色做决定', '禁止修改测试'], escalateWhen: ['需求互相矛盾', '主人没有给范围'],
  });
});

test('bold headings, owner-style bilingual titles, checkboxes and a four-backtick wrapper are recognised', () => {
  const text = `Here you go.
\`\`\`\`md
**Role: Planner**

**Mission & Position (核心使命与协作位置)**
* Objective: Turn the request into a plan
* Upstream: owner
* Downstream: none
* Inputs: none

### 2. Strict Boundaries (职责红线 - 严禁越界)
DO NOT write code.
DO NOT run commands.

### 3) Workflow (标准执行步骤)
1) Read the request
2) Write the plan

### Output Contract
\`\`\`
## Plan
## Risks
\`\`\`

### Tools
- [ ] Can modify files
- [ ] Can run commands

### Exit
Done when: The plan names every file
Escalate when: The request is unclear
\`\`\`\`
Hope this helps.`;
  const result = parseRoleMarkdown(text);
  assert.equal(result.name, 'Planner');
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.definition, {
    objective: 'Turn the request into a plan', upstream: ['owner'], downstream: [], inputs: [],
    doNot: ['DO NOT write code.', 'DO NOT run commands.'], workflow: ['Read the request', 'Write the plan'],
    output: '```\n## Plan\n## Risks\n```', tools: { write: 'none', commands: false },
    doneWhen: 'The plan names every file', escalateWhen: ['The request is unclear'],
  });
});

test('a missing section is named field by field', () => {
  const full = roleTemplateMarkdown('zh', { name: 'Reviewer', definition: reviewer });
  const without = (heading, next) => full.slice(0, full.indexOf(heading)) + full.slice(next ? full.indexOf(next) : full.length);
  assert.deepEqual(parseRoleMarkdown(without('## 3.', '## 4.')).missing, ['workflow']);
  assert.deepEqual(parseRoleMarkdown(without('## 5.', '## 6.')).missing, ['tools']);
  assert.deepEqual(parseRoleMarkdown(without('## 1.', '## 2.')).missing, ['objective', 'upstream', 'downstream', 'inputs']);
  assert.deepEqual(parseRoleMarkdown(without('## 6.')).missing, ['doneWhen', 'escalateWhen']);
  const result = parseRoleMarkdown(without('## 3.', '## 4.'));
  assert.equal(result.definition.workflow, undefined);
  assert.deepEqual(result.definition.doNot, reviewer.doNot);
});

test('text over a limit is clipped and reported', () => {
  const long = (count, char = '长') => char.repeat(count);
  const definition = {
    ...reviewer, objective: long(200), doNot: Array.from({ length: 10 }, (_, index) => 'Do not ' + index),
    workflow: [long(150)], output: long(700), doneWhen: long(250), escalateWhen: ['x'.repeat(90)],
  };
  const result = parseRoleMarkdown(roleTemplateMarkdown('en', { name: long(20), definition }));
  assert.deepEqual(result.clipped, ['name', 'objective', 'doNot', 'workflow', 'output', 'doneWhen', 'escalateWhen']);
  assert.equal(result.name, long(12));
  assert.equal([...result.definition.objective].length, 120);
  assert.equal(result.definition.doNot.length, 8);
  assert.equal([...result.definition.workflow[0]].length, 100);
  assert.equal([...result.definition.output].length, 600);
  assert.equal([...result.definition.doneWhen].length, 200);
  assert.equal(result.definition.escalateWhen[0].length, 80);
  assert.deepEqual(result.missing, []);
});

test('hostile or meaningless pastes are only text and never throw', () => {
  const script = parseRoleMarkdown(roleTemplateMarkdown('en', {
    name: '<img onerror=x>', definition: { ...reviewer, objective: '<script>alert(1)</script>', output: '<iframe src="javascript:alert(1)"></iframe>' },
  }));
  assert.equal(script.definition.objective, '<script>alert(1)</script>');
  assert.equal(script.definition.output, '<iframe src="javascript:alert(1)"></iframe>');
  assert.equal(script.name, '<img onerror');
  assert.deepEqual(script.clipped, ['name']);

  const huge = parseRoleMarkdown('## Workflow\n' + '- '.repeat(500_000) + '\n' + '#'.repeat(300_000) + '*'.repeat(300_000) + '\n' + '`'.repeat(200_000));
  assert.ok(huge.missing.includes('objective') && huge.clipped.every(field => field === 'workflow'));
  // A huge paste costs no more than its first 100,000 characters: what comes after them is never read.
  const past = parseRoleMarkdown(' '.repeat(100_000) + '\n## Mission\nObjective: Review files\n');
  assert.ok(past.missing.includes('objective'), 'text past the first 100,000 characters is not read');
  assert.deepEqual(parseRoleMarkdown('hello\nworld').missing, FIELDS);

  const hidden = parseRoleMarkdown('## Mission\nObjective: Re\u0000view‮ files​\n');
  assert.equal(hidden.definition.objective, 'Review files');
  for (const input of ['', '   ', 'hello', '```', '# Role:', '## Output Contract\n```json\n{', null, undefined, 42]) {
    const result = parseRoleMarkdown(input);
    assert.ok(Array.isArray(result.missing) && Array.isArray(result.clipped), String(input));
  }
});
