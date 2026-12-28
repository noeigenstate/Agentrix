const { adapterOf } = require('../cli-adapters/registry.mjs');
const { readUsage, isUsageGroup } = require('./usage-reader.cjs');

const { usage: { provider: source } } = adapterOf('agy').manifest;
const QUOTA_INTERVAL = 5 * 60 * 1000, REMOTE_RETRY_PAUSE = 15 * 1000;

async function readAgyAccount({ now = Date.now, ...options } = {}) {
  const reading = await readUsage(options);
  const at = now();
  return { ...reading, at, source, connection: { kind: reading.limits.length ? 'subscription' : 'unknown', source, observedAt: at } };
}

function agyAccountLimits(account) {
  const limitsById = {};
  for (const [index, value] of account.limits.entries()) {
    const id = value.minutes === null ? `${value.id}-${index + 1}` : value.id;
    const group = limitsById[id] ??= {};
    const slot = value.minutes === 10080 ? 'secondary' : 'primary';
    if ((group[slot]?.usedPercent ?? -1) < value.percent) {
      group[slot] = { usedPercent: value.percent, windowDurationMins: value.minutes, resetsAtMs: value.resetsAt };
    }
  }
  const ready = account.limits.length > 0;
  const limits = { scopeId: 'agy-account', accountScopeId: null, billingRoute: ready ? 'subscription' : 'unknown', observedAtMs: account.at,
    ...(account.reason && { reason: account.reason }),
    state: ready ? 'ready' : 'unavailable', limitsById, resetCredits: null, ordinaryUsageAllowed: null, source: account.source };
  return Object.defineProperty(limits, 'accountConnection', { value: account.connection });
}

// An SSH project's agy quota, read on the server by the worker (agy_usage) at most once per QUOTA_INTERVAL, as local reads it.
// A read that ends without windows (timed out, empty, failed) keeps the last reading and is tried again REMOTE_RETRY_PAUSE after
// its end, each further one after twice that pause, up to QUOTA_INTERVAL; a server where agy is missing or not signed in says so.
const remoteSentences = {
  agy_cli_required: '服务器上没有安装 Antigravity CLI（agy），读不到它的额度。',
  agy_auth_required: '服务器上的 Antigravity CLI（agy）没有登录，登录后才能看到额度。',
};
const remoteReads = new WeakMap();
function remoteAgyLimits(remote, now = Date.now) {
  if (!remote || remote.closed) return Promise.resolve(null);
  const at = now(), previous = remoteReads.get(remote);
  if (previous && at < previous.until) return previous.reading;
  const entry = { until: at + QUOTA_INTERVAL, value: previous?.value ?? null, pause: REMOTE_RETRY_PAUSE };
  const failed = () => {
    entry.until = now() + (previous?.pause ?? REMOTE_RETRY_PAUSE);
    entry.pause = Math.min((previous?.pause ?? REMOTE_RETRY_PAUSE) * 2, QUOTA_INTERVAL);
    return entry.value;
  };
  entry.reading = Promise.resolve().then(() => remote.request('agy-usage', {}, { timeout: 16000 })).then(rows => {
    const reason = remoteSentences[rows?.reason];
    if (reason) return entry.value = { ...agyAccountLimits({ limits: [], reason, at: now(), source }), scopeId: 'agy-ssh-account' };
    if (!Array.isArray(rows)) return failed();
    const limits = rows.slice(0, 64).flatMap(row => {
      if (!row || !isUsageGroup(row.id)
        || !Number.isFinite(row.percent) || row.percent < 0 || row.percent > 100) return [];
      return [{ id: row.id, percent: row.percent, minutes: [300, 10080].includes(row.minutes) ? row.minutes : null,
        resetsAt: Number.isSafeInteger(row.resetsAt) && row.resetsAt > 0 ? row.resetsAt : null }];
    });
    return limits.length ? entry.value = { ...agyAccountLimits({ limits, at: now(), source }), scopeId: 'agy-ssh-account' } : failed();
  }).catch(failed).then(value => remote.closed ? null : value);
  remoteReads.set(remote, entry);
  return entry.reading;
}

module.exports = { readAgyAccount, agyAccountLimits, remoteAgyLimits, isUsageGroup, QUOTA_INTERVAL };
