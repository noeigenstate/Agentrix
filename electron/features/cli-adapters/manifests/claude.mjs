import { UNSUPPORTED } from '../capabilities.mjs';

const subcommands = ['update', 'upgrade', 'install', 'migrate-installer', 'doctor', 'mcp', 'config', 'plugin', 'setup-token', 'login', 'logout', 'auth'];
const harmless = ['--version', '-v', '--help', '-h'];
const versionHelp = [...harmless, '-V'];
const print = ['-p', '--print'];

export default Object.freeze({
  id: 'claude', label: 'Claude Code', shortLabel: 'Claude', command: 'claude',
  brand: 'anthropic',
  usage: { label: 'Claude', showUnavailable: true, apiSpend: true, provider: 'Anthropic', inputExcludesCache: true },
  install: {
    npm: '@anthropic-ai/claude-code', page: 'https://code.claude.com/docs/en/setup', diagnostics: 'split-install',
    versionPattern: /\b(\d+)\.(\d+)\.(\d+)\b/, minVersion: '2.1.317', label: 'Claude Code',
    // npm's global package is updated by npm; the official installer's program updates itself.
    update: { npm: ['npm', 'platform-package'], self: ['local-bin', 'claude-local'], selfArgs: ['update'] },
  },
  models: {
    match: /^(opus|sonnet|haiku|fable|claude-)/, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], ultracodeLead: true,
    prefix: '', fallback: 'opus', preferred: null, fastDefault: false,
    fastNotes: { billing: '快速模式可能按不同价格计费（例如 Opus 快速）' },
    fileEfforts: ['adaptive'], catalogAge: { startup: null, dialog: 24 * 3600000, manual: 0 }, aliases: ['opus', 'sonnet', 'haiku'],
    // In an SSH project its models are this list, available when the server's own Claude Code passes its check (nativePolicy.remoteCheck).
    sshCheck: true,
  },
  words: {
    utilities: [...subcommands, ...versionHelp, ...print], harmless, print, subcommands, versionHelp,
    welcome: ['/init', '/help', '/status', '/review'],
  },
  // On Windows Claude Code refuses a command too long for one piece while bash reads a start-up file first, so a planner's
  // environment gives it no BASH_ENV of Agentrix's (integration/shims withShims bashEnv).
  shell: { windowsBashEnv: false },
  // The oldest Claude Code proved to accept `alwaysLoad` on a server of its --mcp-config (2.1.341). A lead on it or later has its
  // role tools loaded as a whole, so the CLI connects them before the first turn; an older one, or one whose version is not
  // known, is given the server without it (claude-sdk/query.cjs).
  roleServer: { alwaysLoadFrom: '2.1.341' },
  // Agentrix runs Claude only through the Agent SDK: on this computer, or in an SSH project on the server over its channel.
  supports: {
    screenReading: { unsupported: UNSUPPORTED.screenReading }, terminal: { unsupported: UNSUPPORTED.terminal },
    native: { via: 'api' }, resume: { via: 'api' }, roleTools: { via: 'api' }, startupNote: { via: 'api' }, messageNote: { via: 'api' },
    liveModel: { via: 'api' }, liveEffort: { via: 'api' }, fast: { via: 'api' }, ultracode: { via: 'api' },
    permissionChoice: { unsupported: UNSUPPORTED.permissionChoice }, approvals: { via: 'api' },
    transcript: { via: 'api' }, accountLimits: { via: 'api' }, tokenRate: { via: 'api' }, subagents: { via: 'api' },
    readOnlyRole: { via: 'api' }, writableRole: { via: 'api' },
    'ssh.terminal': { unsupported: UNSUPPORTED['ssh.terminal'] }, 'ssh.native': { via: 'api' },
  },
});
