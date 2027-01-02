// The runtime modules carried beside the dispatch helper (integration/dispatch.cjs): packaging takes the whole map, an SSH
// host the shared modules alone. Only this computer builds the map, so no server receives this file.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const DISPATCH_MEMORY_FILE = 'features/agents/dispatch-memory.cjs';
const dir = (base, list) => list.map(file => base + '/' + file);
const RUNTIME_FILES = ['boundaries.cjs', 'command-phrase.cjs', 'generated-image-path.cjs', 'session-files.cjs', 'transcript-tail.cjs',
  'transcript-window.cjs', 'completion-history.cjs', 'oversized-record.cjs', 'prompt-queue.cjs', 'features/dashboard/records-routing.cjs', 'features/codex-runtime/locator.cjs',
  ...dir('features/agents', ['token-rate.cjs', 'agent-settings.cjs', 'agent-command.cjs', 'dispatch-control.cjs', 'dispatch-events.cjs', 'dispatch-scope.cjs',
    'call-seat.cjs', 'role-definition.cjs', 'codex-account-usage.cjs', 'usage-observation.cjs', 'start-failure.cjs', 'skill-privacy.cjs']),
  ...dir('features/team', ['team.cjs', 'inbox.cjs', 'run-liveness.cjs']),
  ...dir('features/agent-projection', ['own-agents.cjs', 'env.cjs', 'codex.cjs']),
  ...dir('features/codex-app-server', ['index.cjs', 'codex-rpc.cjs', 'events.cjs', 'requests.cjs', 'account.cjs', 'compatibility.cjs', 'environment.cjs', 'status.cjs', 'process-guard.cjs']),
  ...dir('features/claude-runtime', ['locator.cjs', 'path-env.cjs']),
  ...dir('features/cli-adapters', ['workers.cjs', 'worker-git.cjs', 'manifests/worker.cjs', 'process-kill.cjs']),
  ...dir('shared', ['reason.cjs', 'reasons/claude.cjs', 'reasons/dispatch.cjs', 'reasons/codex.cjs', 'agentrix-shims.cjs', 'stdio-rpc.cjs', 'native-events.cjs', 'privacy-scrub.cjs', 'readable-text.cjs', 'own-child.cjs']),
  ...dir('features/agy-acp', ['index.cjs', 'session.cjs', 'events.cjs', 'requests.cjs', 'locator.cjs', 'models.cjs', 'history.cjs', 'turns.cjs', 'usage-reader.cjs', 'profile.cjs', 'messages.cjs'])];
const RUN_STEPS_CJS = 'features/run-steps/run-steps.cjs', RUN_STEPS_MJS = 'features/run-steps/run-steps.mjs';
const LOCAL_RUNTIME_FILES = [DISPATCH_MEMORY_FILE, 'features/cli-adapters/ssh-runtime.cjs',
  ...dir('features/memory', ['db.cjs', 'write.cjs', 'query.cjs', 'predicates.cjs', 'path-scopes.cjs', 'entry-shape.cjs', 'team-entries.cjs', 'team-evidence.cjs', 'team-projection.cjs']),
  'features/cli-adapters/manifests/families.cjs', 'features/agents/lead-runs.cjs', 'features/run-steps/redact.cjs',
  'features/team/edit-team.cjs', 'features/team/letter-tools.cjs', 'features/team/discuss-tool.cjs', 'features/schedules/tool.cjs', 'features/agy-acp/wal.cjs'];

function carriedEsm(runtime, cjsPath, mjsPath) {
  const cjs = path.join(runtime, cjsPath);
  if (fs.existsSync(cjs)) return fs.readFileSync(cjs, 'utf8');
  const source = fs.readFileSync(path.join(runtime, mjsPath), 'utf8');
  const projected = source.replace(/^export\s*(\{[^}]+\});[ \t]*\r?$/m, 'module.exports = $1;');
  if (projected === source) throw new Error(`Expected export block in ${path.basename(mjsPath)}`);
  return projected;
}

// A server runs the code, not the notes on it: whole-line comments go out as blank lines, so an error there still names the line it has
// here. The indentation and a Windows checkout's line endings go too. The shims keep both, as their launchers hold scripts of other languages.
const COMMENT_LINE = /^[ \t]*\/\/[^\r\n]*/gm;
const INDENTATION = /^[ \t]+/gm;
// '${}' is harmless in a comment and a syntax error in a template string: a module that no longer compiles with it has text there.
function compiles(text) {
  try { new vm.Script('(() => {' + text + '\n})'); return true; }
  catch { return false; }
}
// The text of a module as a server gets it. A quoted string that goes on over a line's end would lose its spaces unseen, so such a module keeps all.
function sentText(source) {
  const text = source.replaceAll('\r\n', '\n'), code = compiles(text.replace(COMMENT_LINE, '//${}')) ? text.replace(COMMENT_LINE, '') : text;
  return !code.includes('\\\n') && compiles(code.replace(INDENTATION, '/*${}*/')) ? code.replace(INDENTATION, '') : code;
}
const codeOnly = files => Object.fromEntries(Object.entries(files).map(([file, text]) => [file, file.startsWith('shims/') ? text : sentText(text)]));

function runtimeFiles({ runtime, outboxFile, shims }) {
  const read = file => fs.readFileSync(path.join(runtime, file), 'utf8');
  const shared = {
    ...Object.fromEntries(RUNTIME_FILES.map(file => [file, read(file)])),
    'features/agents/owner-mention.cjs': carriedEsm(runtime, 'features/agents/owner-mention.cjs', 'features/agents/owner-mention.mjs'),
    'dispatch-outbox.cjs': fs.readFileSync(outboxFile, 'utf8'),
    ...shims,
  };
  // SSH leaves desktop memory, run steps and pane role ownership out.
  const files = { ...shared };
  for (const file of LOCAL_RUNTIME_FILES) Object.defineProperty(files, file, { enumerable: true, get: () => read(file) });
  Object.defineProperty(files, RUN_STEPS_CJS, { enumerable: true, get: () => carriedEsm(runtime, RUN_STEPS_CJS, RUN_STEPS_MJS) });
  return Object.defineProperty(files, 'toJSON', { value: () => codeOnly(shared) });
}

module.exports = { runtimeFiles, sentText };
