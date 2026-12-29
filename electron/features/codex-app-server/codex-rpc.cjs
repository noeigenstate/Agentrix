const { createRpc: createStdioRpc, MAX_FRAME, SILENCE_DEADLINE } = require('../../shared/stdio-rpc.cjs');
const HISTORY_READS = new Set(['thread/turns/list', 'thread/items/list']);
// Calls answered after Codex has read its own records fail only after a silence (stdio-rpc), never after a control call's short deadline.
// Measured with Codex 0.173 on Windows in an isolated CODEX_HOME holding a real 2.8 GB store of 981 conversations and no index yet: initialize
// waits for the state database backfill, 14.6 s for one server and 20 to 25.5 s for five at once, then thread/resume of a 105 MB conversation
// takes 4 to 6 s more. Codex writes nothing to stdout meanwhile (stderr only announces the backfill), and a busier computer took 32 to 43 s
// in all. Those two calls wait 120 s of silence, about three times the slowest seen; the others the shared 30 s.
const LOADING_DEADLINE = Object.freeze({ ...SILENCE_DEADLINE, silenceMs: 120000 });
const OPEN_DEADLINE = SILENCE_DEADLINE;

function createRpc(child, options) {
  return createStdioRpc(child, {
    ...options,
    jsonrpc: false,
    oversizedResponseCode: method => HISTORY_READS.has(method) ? 'history_frame_limit' : null,
    passthroughErrorCodes: ['codex_cli_required'],
    errorDetails: ({ code, message, data }) => ({
      // Codex steers neither a review nor a compaction, and says so by class (0.180: "cannot steer a review turn").
      notSteerable: !!data?.codexErrorInfo?.activeTurnNotSteerable,
      // 0.166 reports parameter deserialization failures as Invalid Request. Keep only the static classification.
      missingThreadId: code === -32600 && message === 'Invalid request: missing field `threadId`',
      missingThread: code === -32600 && /^no rollout found for thread id [a-f\d-]{36}$/i.test(message),
    }),
  });
}

const tierOfFast = fast => fast === 'ultrafast' ? fast : fast === true ? 'fast' : fast === false ? 'default' : null;
const fastFromTier = tier => {
  if (tier === 'ultrafast') return tier;
  if (tier === 'fast' || tier === 'priority') return true;
  return ['standard', 'default', 'flex', 'auto'].includes(tier) ? false : null;
};

const lowerTier = { ultrafast: 'fast', fast: 'default' };
async function requestWithServiceTier(request, params) {
  for (;;) {
    try { return { result: await request(params), serviceTier: params.serviceTier }; }
    catch (error) {
      const tier = Object.hasOwn(lowerTier, params.serviceTier) && lowerTier[params.serviceTier];
      if (!tier || error.uncertain || ![-32600, -32602].includes(error.code)
        || !/service[_ ]?tier|\b(?:ultrafast|fast|priority)\b/i.test(error.serverMessage || '')) throw error;
      params = { ...params, serviceTier: tier };
    }
  }
}

module.exports = { createRpc, MAX_FRAME, LOADING_DEADLINE, OPEN_DEADLINE, tierOfFast, fastFromTier, requestWithServiceTier };
