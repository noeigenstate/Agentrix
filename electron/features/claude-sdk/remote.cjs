const { REQUIRED } = require('../claude-runtime/locator.cjs');

// What an SSH project's session says when the server's own Claude Code cannot run it; any other failure says its own words.
const FAILURES = {
  claude_cli_required: '远端未找到 Claude Code。请在远端登录 shell 中安装并登录 Claude Code，确认 type -P claude 能找到它。',
  claude_cli_outdated: '远端 Claude Code 版本过低，请在远端升级 Claude Code 后重试。',
};

// An SSH project's session runs the server's own Claude Code over the project's channel: found on the server's login PATH and
// checked against the version Agentrix needs, in the server's folder, with the server's startup note and role tools. Its
// sign-in stays on the server. The answer's `spawn(options)` starts one CLI process there (the Agent SDK's spawn seam), and
// `root` says whether it runs as root there.
async function openRemote(spec, launchRemote, signal) {
  const launched = await launchRemote(spec, { signal });
  try {
    launched.root = (await launched.connection.request('claude-check', { minimumVersion: REQUIRED }, { signal, timeout: 30000,
      timeoutMessage: '远端检查 Claude Code 超时，请重试。' }))?.root === true;
  } catch (error) { launched.connection.close(); throw error; }
  Object.assign(spec, { cwd: launched.cwd, context: launched.context || '', roleServer: launched.roleServer });
  return launched;
}

// The server's transcript of one saved conversation, as its JSONL entries; null when the server has none. The worker hands it over a
// page at a time and reads only its newest part, whose first line may be cut and is left out.
async function remoteTranscript(connection, sessionId, signal) {
  const pages = [];
  let offset = 0, page;
  try {
    do {
      page = await connection.request('claude-transcript', { sessionId, offset }, { signal, timeout: 30000,
        timeoutMessage: '读取远端 Claude Code 对话记录超时，请重试。' });
      pages.push(Buffer.from(page.data, 'base64'));
      offset += pages.at(-1).length;
    } while (pages.at(-1).length && offset < page.size);
  } catch (error) {
    if (error.code === 'claude_transcript_missing') return null;
    throw error;
  }
  const lines = Buffer.concat(pages).toString('utf8').split('\n').slice(page.skipped ? 1 : 0);
  return lines.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

function remoteFailure(error) {
  const message = FAILURES[error?.code] || (typeof error?.message === 'string' && error.message.trim()) || 'Claude API 会话无法启动。';
  return Object.assign(new Error(message), { code: error?.code || 'ssh_start_failed', beforeInput: true });
}

module.exports = { openRemote, remoteTranscript, remoteFailure };
