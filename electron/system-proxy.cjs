// Started from a desktop launcher, the Dock or Explorer, this process lacks the proxy variables a desktop terminal
// exports (GNOME Terminal turns the GNOME system proxy into https_proxy and friends). Without them Claude Code and
// Codex connect directly and fail ("API Error: 403", "workspace routing discovery timed out"). Chromium reads the
// same system settings, so its answer for the agents' endpoints supplies the variables they and npm read.
const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY'];
const ENDPOINTS = ['https://api.anthropic.com', 'https://chatgpt.com'];

// Chromium answers with a PAC-style list such as "PROXY 127.0.0.1:7897; DIRECT"; the first entry is the one it uses.
const firstRule = rules => typeof rules === 'string' ? rules.split(';', 1)[0].trim() : '';
function proxyUrl(rules) {
  const [type, address] = firstRule(rules).split(/\s+/);
  if (!address) return null;
  const scheme = { PROXY: 'http', HTTPS: 'https', SOCKS: 'socks5h', SOCKS5: 'socks5h', SOCKS4: 'socks4' }[type.toUpperCase()];
  return scheme ? `${scheme}://${address}` : null;
}

function explicitProxy(env, injected = {}) {
  const keys = Object.keys(env).filter(key => PROXY_KEYS.includes(key.toUpperCase()) && env[key] && env[key] !== injected[key]);
  return keys.length ? Object.fromEntries(keys.map(key => [key, env[key]])) : null;
}

// The variables to add to env for the resolved rules, or none when env already names a proxy or the system has none.
function systemProxyEnvironment(env, rules) {
  const url = explicitProxy(env) ? null : rules.map(proxyUrl).find(Boolean);
  if (!url) return {};
  const names = url.startsWith('socks') ? ['ALL_PROXY'] : ['HTTPS_PROXY', 'HTTP_PROXY'];
  if (!Object.keys(env).some(key => key.toUpperCase() === 'NO_PROXY')) names.push('NO_PROXY');
  const added = {};
  for (const name of names) {
    const value = name === 'NO_PROXY' ? 'localhost,127.0.0.1,::1' : url;
    added[name] = value;
    added[name.toLowerCase()] = value;
  }
  return added;
}

// Only remove values we wrote and that nobody has changed since. In particular a switch to SOCKS or DIRECT
// must not leave a stale HTTPS_PROXY taking precedence over the new answer.
const discoveries = new WeakMap();
function replaceProxy(env, previous, rules, explicit) {
  for (const [key, value] of Object.entries(previous)) if (env[key] === value) delete env[key];
  if (explicit && explicitProxy(env)) return {};
  const added = explicit || systemProxyEnvironment(env, rules);
  Object.assign(env, added);
  return added;
}

// The launch, its shell and the role server snapshot process.env before waiting for a slot. Remember which
// values those copies inherited, even if another pane refreshes the proxy while this one waits.
function sessionProxy(spec, env = process.env) {
  const inherited = discoveries.get(env)?.added || {}, previous = new WeakMap();
  return () => {
    const current = discoveries.get(env);
    const explicit = explicitProxy(env, current?.added);
    if (!explicit && !current?.rules) return;
    for (const target of [spec.env, spec.shellEnv, spec.roleServer?.env]) {
      if (!target || target === env || typeof target !== 'object') continue;
      previous.set(target, replaceProxy(target, previous.get(target) || inherited, current?.rules, explicit));
    }
  };
}

async function discover(session, env, timeout, entry) {
  let timer, late = false;
  const lookup = ++entry.lookup;
  const rules = [];
  function apply() {
    if (lookup <= entry.applied || explicitProxy(env, entry.added)) return;
    if (!rules.some(proxyUrl) && !ENDPOINTS.every((_, i) => firstRule(rules[i]).toUpperCase() === 'DIRECT')) return;
    entry.rules = rules.slice();
    entry.added = replaceProxy(env, entry.added, entry.rules);
    entry.applied = lookup;
  }
  const resolved = Promise.all(ENDPOINTS.map(async (url, index) => {
    try { rules[index] = await session.resolveProxy(url); } catch { }
    if (late) apply();
  }));
  const expired = new Promise(resolve => { timer = setTimeout(resolve, timeout); });
  // The deadline releases startup. Only a newer proxy or confirmed DIRECT supersedes a late answer.
  await Promise.race([resolved, expired]).finally(() => clearTimeout(timer));
  late = true;
  apply();
}

async function adoptSystemProxy({ session, env = process.env, timeout = 3000 } = {}) {
  let entry = discoveries.get(env);
  if (explicitProxy(env, entry?.added)) return {};
  if (!entry) {
    entry = { added: {}, lookup: 0, applied: 0 };
    discoveries.set(env, entry);
  }
  if (!entry.pending) {
    entry.pending = discover(session, env, timeout, entry).finally(() => { entry.pending = null; });
  }
  await entry.pending;
  return explicitProxy(env, entry.added) ? {} : entry.added;
}

module.exports = { proxyUrl, systemProxyEnvironment, adoptSystemProxy, sessionProxy };
