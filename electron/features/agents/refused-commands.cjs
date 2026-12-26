const { routingOwned, routingText } = require('./agent-command.cjs');

// The slash commands of a CLI that Agentrix refuses before sending: each cannot work here, or writes the owner's global settings.
// One whole sentence for each says why and what to use instead; the window shows it through t(), so it holds no values.
// `commands`: the CLI's own commands, by sentence. `personal`: the sentence for a command file of the owner's home folder, which
// the CLI's sessions do not load; left out where they do. `writes`: the commands that change the owner's global settings if the CLI
// takes its own command after all, so nothing listed under their names lifts them. A CLI without a table refuses nothing.
// Claude Code: each name was typed at 2.1.358 with a throwaway profile; config, settings and autocompact wrote settings.json there.
const RULES = new Map(Object.entries({
  claude: {
    writes: ['config', 'settings', 'autocompact'],
    personal: '个人命令不会加载到 Agentrix 的对话中，请把命令文件放到项目的 .claude/commands 文件夹。',
    commands: {
      '此命令会改写 Claude Code 的全局设置，请改用 Agentrix 的设置和模型路由。': 'config settings',
      '此命令会改写 Claude Code 的全局设置，对话会自动压缩，也可以用 /compact 立即压缩。': 'autocompact',
      '此处不能回退对话，请直接说明要撤销的改动，或用 Git 恢复文件。': 'rewind checkpoint undo',
      '此处不能选择以前的对话，重新打开窗格会自动接上它上次的对话。': 'resume continue',
      'Agentrix 的对话不使用 Claude Code 的个人记忆，请把项目约定写进 CLAUDE.md。': 'memory pause-memory',
      '此处不能用命令更改工具权限，请在“设置 → Claude Code 权限”中更改。': 'permissions allowed-tools',
      '此处不能登录或退出 Claude Code，请在它所在电脑的终端中运行 claude 来操作。': 'login logout',
      '帮助页只在 Claude Code 的终端界面中显示，请输入 / 查看此处可用的命令。': 'help',
      '此处不能打开 Hook 设置，请编辑项目的 .claude/settings.json。': 'hooks',
      '此处不能用命令导出对话，请直接选中并复制需要的内容。': 'export copy',
      'Agentrix 的对话不加载个人插件，请把需要的技能放到项目的 .claude/skills 文件夹。': 'plugin plugins marketplace',
      '此处没有技能菜单，请输入 / 直接选择技能。': 'skills',
      '此处不能用命令管理后台任务，请直接让 Claude 查看或停止它们。': 'tasks bashes stop background bg',
      '此处不支持顺带提问，请直接发送你的问题。': 'btw',
      '子代理菜单已被 Claude Code 移除，请直接让 Claude 创建或修改子代理。': 'agents',
      'Agentrix 的对话只连接自带的 MCP 服务器，要用其他服务器请在终端中运行 claude。': 'mcp',
      '此处不能更改输出风格，请直接说明你想要的回答方式。': 'output-style',
      '此命令只能在 Claude Code 的终端界面中使用，需要时请在终端中运行 claude。': 'add-dir advisor android app artifacts branch bug cd chrome desktop diff exit '
        + 'extra-usage feedback focus fork ide install-github-app install-slack-app ios keybindings limit-reset mobile passes plan powerup privacy-settings '
        + 'quit radio rate-limit-options rc release-notes remote-control remote-env sandbox scroll-speed session share statusline stickers teleport '
        + 'terminal-setup theme tp tui upgrade usage-credits vim voice web-setup workflows',
    },
  },
  // The rest of Codex's own commands is refused by its adapter (codex-app-server/compatibility.cjs).
  codex: {
    commands: {
      '此处不能用命令停止后台终端，请直接让 Codex 停止它们。': 'stop',
      '此处没有子代理菜单，请直接询问 Codex 各子代理的进展。': 'subagents',
      'Agentrix 的对话不加载插件，请把需要的技能放到项目的 .agents/skills 文件夹。': 'plugins',
    },
  },
}).map(([agent, { personal = null, writes = [], commands }]) => [agent, { personal, writes: new Set(writes),
  commands: new Map(Object.entries(commands).flatMap(([sentence, names]) => names.split(' ').map(name => [name, sentence]))) }]));

// A repository's skills are listed as `skill`, everything of the owner's home folder as `user`.
const REPOSITORY = new Set(['project', 'skill']), PERSONAL = 'user';
// Why `name` (without its slash) is refused, or null. `rows`: the commands known for the session, each { name, source } as in the /
// list, from its files and from its CLI. A repository's command or skill runs under every other name: the CLI puts its file first.
function commandRefusal(agent, name, rows = []) {
  const rules = RULES.get(agent), known = rows.filter(row => row?.name === '/' + name);
  if (rules?.writes.has(name)) return rules.commands.get(name);
  if (!rules || known.some(row => REPOSITORY.has(row.source))) return null;
  return rules.commands.get(name) ?? (known.length && known.every(row => row.source === PERSONAL) ? rules.personal : null);
}
// The error for a typed text whose command is refused, or null when it may be sent. Model routing's own commands come first.
function refusedCommand(agent, text, rows) {
  if (typeof text !== 'string') return null;
  if (routingText(text)) return routingOwned();
  const name = /^\/([^\s/]+)(?=\s|$)/.exec(text.trim())?.[1], sentence = name ? commandRefusal(agent, name, rows) : null;
  return sentence && Object.assign(new Error(sentence), { code: 'command-refused' });
}

module.exports = { commandRefusal, refusedCommand, REPOSITORY };
