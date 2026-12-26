const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { routingCommand } = require('./features/agents/agent-command.cjs');
const { commandRefusal } = require('./features/agents/refused-commands.cjs');

// Built-in commands as the installed CLIs answer them (checked live with scripts/slash-live.mjs against Claude Code
// 2.1.294, which no longer knows /agents, /todos, /vim or /pr-comments).
const BUILTINS = {
  claude: {
    terminal: [
      ['help', '帮助与快捷键'], ['resume', '恢复之前的对话'], ['status', '版本、账号与连接状态'],
      ['config', '设置'], ['permissions', '工具权限'], ['mcp', 'MCP 服务器'], ['hooks', 'Hook 设置'],
      ['memory', '编辑记忆文件'], ['context', '上下文占用'], ['cost', '用量与费用'], ['usage', '套餐用量'], ['doctor', '检查安装'],
      ['clear', '清空对话'], ['compact', '压缩对话'], ['rewind', '回退到之前的位置'], ['export', '导出对话'], ['add-dir', '添加工作目录'],
      ['login', '登录'], ['logout', '退出登录'], ['bashes', '后台命令'], ['plugin', '插件'],
      ['output-style', '输出风格'], ['statusline', '状态栏'], ['terminal-setup', '终端设置'], ['release-notes', '更新说明'], ['exit', '退出 Claude Code'],
    ],
    reading: [['init', '生成 CLAUDE.md'], ['review', '审查代码'], ['security-review', '安全审查'], ['btw', '顺带问一个问题']],
  },
  // Codex CLI 0.161.0: rust-v0.161.0's tui/src/slash_command.rs and bottom_pane/command_popup.rs.
  // Use canonical popup names; omit hidden/debug commands, Daybreak (under development), the recovery-only
  // Windows sandbox setup and exit/logout actions. Stable feature/account-gated commands are included.
  codex: {
    terminal: [
      ['ide', '切换 IDE 上下文'], ['permissions', '工具权限'],
      ['keymap', '快捷键设置'], ['vim', '切换 Vim 模式'], ['experimental', '实验功能设置'], ['approve', '批准自动审查拒绝后的重试'],
      ['memories', '记忆设置'], ['skills', '选择技能'], ['import', '导入 Claude Code 配置与对话'], ['hooks', 'Hook 设置'],
      ['rename', '重命名对话'], ['new', '新对话'], ['archive', '归档对话'], ['delete', '永久删除对话'], ['resume', '恢复对话'],
      ['fork', '分支对话'], ['worktree', '工作树对话'], ['app', '在桌面应用中继续'], ['compact', '压缩对话'], ['recap', '生成对话摘要'],
      ['voice', '语音对话与设置'], ['agents', '代理指挥中心'], ['subagents', '切换子代理'],
      ['copy', '复制回复'], ['export', '导出对话'], ['raw', '切换原始终端输出'], ['tui', '下次启动的终端界面'],
      ['diff', '查看改动'], ['mention', '引用文件'], ['status', '会话状态与用量'], ['daemon', '管理后台服务'], ['warnings', '警告与诊断'],
      ['cd', '切换工作目录'], ['pwd', '查看工作目录'], ['usage', '账号用量与额度重置'], ['title', '终端标题设置'], ['statusline', '状态栏设置'],
      ['theme', '语法高亮主题'], ['pets', '选择或隐藏终端宠物'], ['mcp', 'MCP 工具与登录'], ['plugins', '浏览插件'],
      ['feedback', '反馈与日志'], ['ps', '后台终端'], ['stop', '停止后台终端'], ['clear', '清空终端并新建对话'],
    ],
    reading: [['init', '生成 AGENTS.md'], ['review', '审查改动'], ['plan', '规划任务'], ['goal', '设置长期任务目标'], ['side', '临时分支对话']],
  },
};
const byName = (a, b) => a.name.localeCompare(b.name);
const short = value => String(value || '').trim().slice(0, 80);
// Classifier-only names and aliases from installed CLI 2.1.326's offline command descriptors.
// They add no picker entries or descriptions. local-jsx alone is insufficient: /btw can run a model.
const CLAUDE_EXTRA_LOCAL_COMMANDS = new Set(['theme', 'ide', 'sandbox', 'privacy-settings', 'feedback', 'bug', 'upgrade',
  'cd', 'color', 'copy', 'desktop', 'diff', 'keybindings', 'install-github-app', 'install-slack-app',
  'mobile', 'voice', 'rename', 'session', 'scroll-speed', 'skills', 'tasks', 'skill-doctor', 'tui',
  'reload-plugins', 'reload-skills', 'chrome', 'stickers', 'radio', 'advisor', 'remote-env', 'use-case',
  'usage-credits', 'rate-limit-options', 'focus', 'cloud-plugins', 'artifacts',
  'allowed-tools', 'settings', 'reset', 'new', 'share', 'app', 'ios', 'android',
  'name', 'continue', 'remote', 'stats', 'plugins', 'marketplace', 'checkpoint', 'undo', 'quit', 'extra-usage']);
// The same bundle runs these as model prompts; preserve their legacy picker entries and positions.
const CLAUDE_MODEL_COMMANDS = new Set(['doctor', 'statusline']);

function agentCommand(text) {
  const value = String(text || '');
  // Only the leading wrapper block is metadata; quoted tags in a normal prompt are content.
  const wrappers = /^\s*(?:<(command-name|command-message|command-args)>[\s\S]*?<\/\1>\s*)+/.exec(value)?.[0] || '';
  for (const [, tag, body] of wrappers.matchAll(/<(command-name|command-message|command-args)>([\s\S]*?)<\/\1>/g)) {
    if (tag === 'command-name') return /^\s*(\/[\w:.-]+)\s*$/.exec(body)?.[1] || '';
  }
  return /^\s*(\/[\w:.-]+)(?=\s|$)/.exec(value)?.[1] || '';
}

function metadata(text) {
  const match = /^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/.exec(text);
  const fields = {}, body = match ? text.slice(match[0].length) : text;
  const lines = (match?.[1] || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const field = /^(name|description|paths):\s*(.*)$/.exec(lines[i]);
    if (!field) continue;
    let value = field[2].trim();
    if (/^[>|][-+]?\s*(?:#.*)?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1])) block.push(lines[++i].trim());
      value = block.join(' ');
    } else if (value.startsWith('"') && value.endsWith('"')) {
      try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
    } else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replace(/''/g, "'");
    else value = value.replace(/\s+#.*$/, '');
    fields[field[1]] = value;
  }
  return { ...fields, bodyDescription: body.split(/\r?\n/).find(line => line.trim())?.replace(/^\s*#+\s*/, '').trim() || '' };
}

// A scan root may itself be a link (dotfile managers link ~/.claude), so it is read normally;
// linked folders found while walking it are skipped, which keeps a link loop from recursing.
async function* commandFiles(directory, depth = Infinity) {
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink() && depth > 0) yield* commandFiles(file, depth - 1);
    else if (entry.isFile() && entry.name.endsWith('.md')) yield file;
  }
}

// The name a skill runs under. Claude Code puts its own command before a skill's written name, but not before its folder's name,
// and loads one with `paths` only after a matching file was used: under such a name that skill is not listed.
function skillName(info, folder) {
  const written = String(info.name || folder).replace(/^\/+/, '');
  if (!commandRefusal('claude', written)) return written;
  return commandRefusal('claude', folder) && info.paths !== undefined ? null : folder;
}

async function listAgentCommands({ agent, projectPath, routing = true, home = os.homedir(), claudeHome = path.join(home, '.claude'), codexHome = path.join(home, '.codex') }) {
  const builtin = BUILTINS[agent] || BUILTINS.claude;
  const groups = { builtin: Object.entries(builtin).flatMap(([view, commands]) => commands.map(([name, description]) => ({ name: '/' + name, description, source: 'builtin', view }))), project: [], user: [], skill: [] };
  let reads = 0;
  async function scan(directory, source, kind, depth) {
    if (reads >= 300) return;
    for await (const file of commandFiles(directory, depth)) {
      if (reads >= 300) break;
      const relative = path.relative(directory, file), parts = relative.split(path.sep);
      if (kind === 'skill' && (parts.length !== 2 || parts[1] !== 'SKILL.md')) continue;
      try {
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size > 64 * 1024) continue;
        reads++;
        const text = await fs.readFile(file, 'utf8');
        if (Buffer.byteLength(text, 'utf8') > 64 * 1024) continue;
        const info = metadata(text);
        const name = kind === 'skill' ? skillName(info, parts[0]) : relative.slice(0, -3).split(path.sep).join(':');
        if (name === null) continue;
        groups[source].push({ name: '/' + (kind === 'prompt' ? 'prompts:' : '') + name, description: short(kind === 'skill' ? info.description : info.description ?? info.bodyDescription), source, view: 'reading' });
      } catch { }
    }
  }
  // SSH and missing projects must never expose this machine's user commands.
  if (projectPath) {
    if (agent === 'codex') await scan(path.join(codexHome, 'prompts'), 'user', 'prompt', 0);
    else {
      await scan(path.join(projectPath, '.claude', 'commands'), 'project', 'command', Infinity);
      await scan(path.join(claudeHome, 'commands'), 'user', 'command', Infinity);
      await scan(path.join(projectPath, '.claude', 'skills'), 'skill', 'skill', 1);
      await scan(path.join(claudeHome, 'skills'), 'user', 'skill', 1);
    }
  }
  // Of two with one name the CLI runs the repository's (Codex reads none).
  const { builtin: own, project, user, skill } = groups, winners = new Map();
  for (const command of [project, skill, own, user].flatMap(group => group.sort(byName))) if (!winners.has(command.name)) winners.set(command.name, command);
  return [own, project, user, skill].flat().filter(command => winners.get(command.name) === command
    && !(routing && routingCommand(command.name.slice(1))));
}

// Commands handled without an owner model turn. The legacy picker's view is not execution metadata.
// Claude Code still runs its prompt hooks for some of these, and no Stop follows.
function isLocalAgentCommand(agent, text) {
  const name = agentCommand(text).slice(1);
  if (!name || agent === 'claude' && CLAUDE_MODEL_COMMANDS.has(name)) return false;
  return (agent === 'claude' || agent === 'codex') && routingCommand(name) || (BUILTINS[agent]?.terminal || []).some(([command]) => command === name)
    || agent === 'claude' && CLAUDE_EXTRA_LOCAL_COMMANDS.has(name);
}

module.exports = { listAgentCommands, isLocalAgentCommand, agentCommand };
