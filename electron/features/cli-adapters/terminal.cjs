// The portable form also travels in the role launcher envelope. Keep it free of host dependencies.
const claudeWire = {
  flags: { note: '--append-system-prompt' },
  roleTools: { prefix: '--mcp-config=', table: 'mcpServers', name: 'agentrix', type: 'stdio' },
};

const nativeCommands = ['resume', 'fork'];
const rootValues = new Set(['-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env', '-i', '--image', '-m', '--model',
  '--local-provider', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '--add-dir', '-a', '--ask-for-approval']);

function codexCommand(argv) {
  let index = 0;
  while (index < argv.length && /^-./.test(argv[index]) && argv[index] !== '--') {
    index += !argv[index].includes('=') && rootValues.has(argv[index]) ? 2 : 1;
  }
  return argv[index];
}

const beforeSeparator = argv => argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
const claudeConfig = server => {
  const { table, name, type } = claudeWire.roleTools;
  return { [table]: { [name]: { type, ...server } } };
};
const claudeRoleTools = { config: claudeConfig, args: server => [claudeWire.roleTools.prefix + JSON.stringify(claudeConfig(server))], lead: true };
const codexRoleTools = {
  config: server => ({ mcp_servers: { agentrix: server } }),
  args: ({ command, args, env }) => ['-c', `mcp_servers.agentrix.command=${JSON.stringify(command)}`, '-c', `mcp_servers.agentrix.args=${JSON.stringify(args)}`,
    '-c', `mcp_servers.agentrix.env={${Object.entries(env).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(', ')}}`],
};
const agyRoleTools = {
  config: ({ command, args = [], env = {} }) => ({
    mcpServers: [{ name: 'agentrix_role', command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) }],
  }),
};

// A bare agy opens a conversation; anything else is a one-off run.
function agyClassify(args) {
  return Array.isArray(args) && args.length === 0 ? 'native' : 'passthrough';
}

const claudeResumeLine = (id, interrupted) => id ? `claude --resume ${id}${interrupted ? ' "继续"' : ''}\r` : 'claude --continue\r';

// The shim's view of each CLI in a role's or a planner's shell: which runs delegate work and which open a conversation.
// The owner's own terminal has no shims; every CLI typed there runs untouched.
function terminalAdapters(words) {
  const claude = words.claude, codex = words.codex;
  return {
    claude: {
      words: claude, roleTools: claudeRoleTools,
      terminal: {
        delegates: args => beforeSeparator(args).some(word => claude.print.includes(word)),
        converses: args => !args.some(word => claude.harmless.includes(word)) && (!args.length || /\s/.test(args[0]) || args[0].startsWith('-')),
      },
      notes: {
        startup: note => ({ argv: note ? [claudeWire.flags.note, note] : [] }),
        message: note => ({ send: note }),
      },
    },
    agy: {
      words: words.agy, roleTools: agyRoleTools,
      terminal: { shimPassthrough: true, delegates: args => agyClassify(args) === 'passthrough', converses: () => false },
      notes: {
        startup: note => ({ config: note ? { _meta: { antigravity: { systemPrompt: { append: note } } } } : {} }),
        message: note => ({ send: note }),
      },
    },
    codex: {
      words: codex, roleTools: codexRoleTools,
      terminal: {
        delegates: args => codex.print.includes(codexCommand(args)),
        converses: args => {
          const command = codexCommand(args);
          return !args.some(word => codex.harmless.includes(word)) && (command === undefined || nativeCommands.includes(command) || /\s/.test(command));
        },
      },
      notes: {
        startup: note => ({ config: { developer_instructions: note } }),
        message: note => ({ send: note }),
      },
    },
  };
}

module.exports = { claudeWire, terminalAdapters };
