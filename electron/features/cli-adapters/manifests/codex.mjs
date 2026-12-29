import { UNSUPPORTED } from '../capabilities.mjs';

const harmless = ['--version', '-V', '--help', '-h', 'help'];

export default Object.freeze({
  id: 'codex', label: 'Codex', shortLabel: 'Codex', command: 'codex',
  brand: 'openai',
  usage: { resetCredits: true },
  signedOut: 'Codex 尚未登录。请在终端运行 codex login，登录后再发。',
  install: {
    npm: '@openai/codex', page: 'https://learn.chatgpt.com/docs/codex/cli', diagnostics: 'drive-scan',
    versionPattern: /\b\d+\.\d+\.\d+(?:-[\w.]+)?/, minVersion: '0.166.0', label: 'Codex CLI',
    // The windowless services that keep running the program file and so block its replacement on Windows, by their leading
    // arguments: the resident daemon, which the CLI stops itself, and an exec-server whose launcher has exited. `script` is the
    // package's bin file, which npm's shim and Node run above the program. Any other holder is left running.
    update: { npm: ['npm-shim', 'npm-vendor', 'npm-hoisted', 'npm-prefix'], script: 'bin/codex.js', background: [
      { args: ['app-server'], flag: '--managed-daemon', stop: ['app-server', 'daemon', 'stop'] },
      { args: ['app-server', 'daemon'], stop: ['app-server', 'daemon', 'stop'] },
      { args: ['exec-server'], orphaned: true }] },
  },
  // Keep this catch-all after the specific model rules.
  models: {
    match: /^/, efforts: ['low', 'medium', 'high', 'xhigh'], ultracodeLead: false,
    prefix: '', fallback: 'gpt-6.1-sol', preferred: /^gpt-(\d+)(?:\.(\d+))?-sol$/, fastDefault: true, ultrafastTier: 'ultrafast',
    sshRoutingCatalog: true, defaultRoles: ['developer', 'devops', 'gameplay', 'engine-tools', 'tech-art'],
    fileEfforts: ['minimal', 'max', 'ultra'], catalogAge: { startup: 6 * 3600000, dialog: 3600000, manual: 0 }, aliases: [],
  },
  words: {
    utilities: [...harmless, 'login', 'logout', 'mcp', 'plugin', 'app-server', 'remote-control', 'app', 'completion',
      'update', 'doctor', 'sandbox', 'debug', 'apply', 'a', 'archive', 'delete', 'unarchive', 'migrate-rollouts', 'migrate-nfs-db', 'exec-server', 'features'],
    harmless, print: ['exec', 'e'], welcome: ['/init', '/status', '/review', '/permissions'],
    nativeRejected: ['upgrade', 'mcp-server', 'review', 'cloud', 'fork', 'agents', 'queue'],
  },
  supports: {
    screenReading: { via: 'screen', verified: ['0.161.0', '0.166.0'] },
    terminal: { unsupported: UNSUPPORTED.terminal }, native: { via: 'api' }, resume: { via: 'api' }, roleTools: { via: 'api' },
    startupNote: { via: 'api' }, messageNote: { via: 'api' }, liveModel: { via: 'api' }, liveEffort: { via: 'api' }, fast: { via: 'api' },
    ultracode: { unsupported: UNSUPPORTED.ultracode }, permissionChoice: { via: 'api' }, approvals: { via: 'api' },
    transcript: { via: 'api' }, accountLimits: { via: 'api' }, tokenRate: { via: 'api' }, subagents: { via: 'api' },
    readOnlyRole: { via: 'api' }, writableRole: { via: 'api' },
    'ssh.terminal': { unsupported: UNSUPPORTED['ssh.terminal'] }, 'ssh.native': { via: 'api' },
  },
});
