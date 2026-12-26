const fs = require('node:fs');
const { readJson, writeJson } = require('../native-session/storage.cjs');
const { agentEnvironment } = require('../agent-projection/env.cjs');
function createCredentials({ file, safeStorage, platform = process.platform, onChange = () => {} }) {
  function secure() {
    if (!safeStorage?.isEncryptionAvailable() || platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') throw new Error('系统安全存储不可用。');
  }
  // status() is asked on every refresh and send: the file is read again only when its time, size or identity changed.
  const stampOf = () => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : 'none';
  };
  let known = null;
  const write = (value, saved) => { writeJson(file, value); known = { stamp: stampOf(), saved }; onChange(); return { saved }; };
  return {
    status() {
      const stamp = stampOf();
      if (known?.stamp !== stamp) known = { stamp, saved: typeof readJson(file, {}).encrypted === 'string' };
      return { saved: known.saved };
    },
    save(key) {
      if (typeof key !== 'string' || !/^sk-ant-(?!admin)[\w-]{16,500}$/.test(key)) throw new Error('请输入有效的 Anthropic API 密钥。');
      secure(); return write({ version: 1, encrypted: safeStorage.encryptString(key).toString('base64') }, true);
    },
    clear() { return write({ version: 1 }, false); },
    read() {
      const { encrypted } = readJson(file, {}); if (!encrypted) return null;
      secure();
      try { return safeStorage.decryptString(Buffer.from(encrypted, 'base64')); }
      catch { throw new Error('API 密钥无法解密，请重新保存。'); }
    },
  };
}
// Never mutate process.env. The host's own keys and tokens never reach Claude Code (agent-projection). With a saved key, the
// remaining authentication and routing variables go too before the key is selected (routing.cjs pins the route); without one
// (key null) Claude Code runs on its own stored sign-in and the host's route.
const AUTH = /^(ANTHROPIC_|CLAUDE_CODE_(OAUTH|USE_|API_KEY|AUTH|SESSION_ACCESS_TOKEN)|CLAUDE_(OAUTH|AUTH|API_KEY))/i;
// The entry point is the SDK's to name, and a depth set on the computer would override the one chosen in Agentrix.
const NOT_INHERITED = /^CLAUDE_CODE_(ENTRYPOINT|EFFORT_LEVEL)$/i;
function apiEnvironment(env, key, owner = 'dispatch') {
  const clean = agentEnvironment(env);
  for (const name of Object.keys(clean)) if (key && AUTH.test(name) || /^AGENTRIX_(SESSION|CONTROL|CAPABILITY|EVENT)/i.test(name)
    || owner === 'dispatch' && /^AGENTRIX_BOOTSTRAP$/i.test(name)) delete clean[name];
  if (key) clean.ANTHROPIC_API_KEY = key;
  for (const name of Object.keys(clean)) if (NOT_INHERITED.test(name)) delete clean[name];
  clean.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = owner === 'dispatch' ? '1' : '0';
  return clean;
}
module.exports = { createCredentials, apiEnvironment };
