const { MAX_FRAME, jsonFrames } = require('../oversized-record.cjs');
const STDERR_TAIL = 4096;
const WRITE_FAILURE_GRACE_MS = 250;
const PROCESS_ERROR_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EINVAL']);
// A call that waits on the peer's own loading (a backend sign-in, an index rebuild, a replayed conversation) fails after the peer has sent
// nothing for silenceMs, not after a fixed deadline; limitMs bounds a peer that keeps sending without ever answering.
const SILENCE_DEADLINE = Object.freeze({ silenceMs: 30000, limitMs: 5 * 60000 });
const noop = () => {};

function readMessages({ pending, write, fail, isClosed }, { onMessage, onNotification, onRequest, onDropped, oversizedResponseCode, errorDetails }) {
  return jsonFrames(message => {
    if (isClosed()) return;
    if (!message || typeof message !== 'object' || Array.isArray(message)) return fail('invalid_frame');
    const { id, method, error } = message;
    if (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id)) return fail('invalid_id');
    try {
      if (typeof method === 'string') {
        onMessage?.(message);
        if (id !== undefined) onRequest(message); else onNotification(method, message.params || {});
      } else if (id !== undefined) {
        const task = pending.get(id);
        if (!task) return;
        if (error || 'result' in message) onMessage?.(message, task.method);
        const rejection = error && Object.assign(new Error('rpc_rejected'), { code: error.code, uncertain: false,
          serverMessage: typeof error.message === 'string' ? error.message.slice(0, 1000) : null }, errorDetails?.(error));
        pending.delete(id); task.clear();
        if (rejection) task.reject(rejection);
        else if ('result' in message) task.resolve(message.result);
        else { task.reject(Object.assign(new Error('invalid_response'), { uncertain: task.sent })); fail('invalid_response'); }
      } else fail('invalid_frame');
    } catch { fail('invalid_payload'); }
  }, ({ id, method }, bytes) => {
    if (isClosed()) return;
    const task = pending.get(id), code = task && oversizedResponseCode?.(task.method);
    if (task && typeof method !== 'string') {
      pending.delete(id); task.clear();
      task.reject(Object.assign(new Error(code || 'frame_limit'), { code: code || 'frame_limit', bytes, uncertain: code ? false : task.sent }));
    } else if (id !== undefined && typeof method === 'string') {
      try { write({ id, error: { code: -32600, message: 'Frame too large' } }); } catch {}
    }
    if (!code) onDropped(bytes);
  }, fail);
}

function observeProcess(child, read, fail, passthroughErrorCodes) {
  let ending = false, stderrTail = '', processError = null;
  // Close follows exit and the last pipe data.
  const processClosed = new Promise(resolve => child.once('close', () => { ending = true; resolve(); fail('process_exited'); }));
  const pipes = [child.stdin, child.stdout, child.stderr];
  const pipesClosed = pipes.map(pipe => pipe?.once ? new Promise(resolve => pipe.once('close', resolve)) : null);
  const passthrough = new Set(passthroughErrorCodes);
  child.stdout.on('end', () => { ending = true; read.end(); fail('disconnected'); });
  child.stdin.on('error', error => fail(passthrough.has(error?.code) ? error.code : 'write_failed', error?.code));
  child.on('error', error => {
    ending = true; processError ||= error;
    fail(PROCESS_ERROR_CODES.has(error.code) || passthrough.has(error.code) ? error.code : 'process_failed');
  });
  child.once('exit', () => { ending = true; fail('process_exited'); });
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on('data', text => { stderrTail = (stderrTail + text).slice(-STDERR_TAIL); });
  return async function diagnostics({ stop, timers = globalThis, writeFailed = false } = {}) {
    if (ending || writeFailed) await new Promise((resolve, reject) => {
      // A bounded stop can release inherited pipes even when the process never reports close.
      const released = () => Promise.all(pipes.map((pipe, index) => pipe?.destroyed ? pipesClosed[index] : null));
      // Give a failed write time to report the exit status before cleanup can terminate the process.
      const timer = writeFailed ? timers.setTimeout(resolve, WRITE_FAILURE_GRACE_MS)
        : stop && timers.setTimeout(() => { Promise.resolve().then(stop).then(released).then(resolve, reject); }, 3000);
      processClosed.then(() => { timers.clearTimeout(timer); resolve(); });
    });
    return { stderr: stderrTail, processError: processError?.message || null, exitCode: child.exitCode ?? null, signal: child.signalCode ?? null };
  };
}

// A sent request may return a positive delay from deferMs(waitedMs) at either deadline. While deferred, one timer rechecks
// the decision. New output or the end of the wait starts fresh silence and limit windows, preserving total time for diagnostics.
function armDeadlines(task, deadline, { timers, now, listening, expire }) {
  const quiet = deadline && typeof deadline === 'object' ? { ...SILENCE_DEADLINE, ...deadline } : null;
  const hasLimit = quiet && Number.isSafeInteger(quiet.limitMs) && quiet.limitMs > 0;
  let started, silence, limit, deferred = false;
  const clearTimers = () => { timers.clearTimeout(silence); timers.clearTimeout(limit); };
  function timedOut() {
    const waitedMs = now() - started;
    let delay;
    try { if (task.sent) delay = quiet?.deferMs?.(waitedMs); } catch { /* No evidence to keep waiting. */ }
    if (quiet && !listening.has(task)) return;
    if (Number.isSafeInteger(delay) && delay > 0 && delay <= 0x7fffffff) {
      clearTimers();
      deferred = true;
      limit = timers.setTimeout(timedOut, delay);
      return;
    }
    if (deferred) return restart();
    expire(Object.assign(new Error('rpc_timeout'), { code: 'rpc_timeout', uncertain: task.sent, waitedMs }));
  }
  function restart() {
    deferred = false;
    clearTimers();
    silence = timers.setTimeout(timedOut, quiet ? quiet.silenceMs : deadline);
    if (hasLimit) limit = timers.setTimeout(timedOut, quiet.limitMs);
  }
  task.clear = () => { clearTimers(); listening.delete(task); };
  task.heard = () => {
    if (deferred) return restart();
    timers.clearTimeout(silence);
    silence = timers.setTimeout(timedOut, quiet.silenceMs);
  };
  task.arm = () => { started = now(); restart(); if (quiet) listening.add(task); };
  task.arm();
}

function createRpc(child, {
  jsonrpc = false, timeout = 8000, onMessage, onNotification = noop, onRequest = noop, onDisconnect = noop, onDropped = noop,
  oversizedResponseCode, errorDetails, passthroughErrorCodes = [], timers = globalThis, now = Date.now,
} = {}) {
  const pending = new Map(), listening = new Set();
  let counter = 0, closed = false, blocked = false, queue = [], queuedBytes = 0;
  function fail(code = 'disconnected', writeCode) {
    if (closed) return;
    closed = true;
    const pipe = code === 'write_failed' && (writeCode === 'ECONNRESET' || writeCode === 'EPIPE');
    for (const task of pending.values()) {
      task.clear();
      task.reject(Object.assign(new Error(code), { code, uncertain: task.sent, ...(pipe && { cause: writeCode }) }));
    }
    pending.clear(); queue = []; queuedBytes = 0;
    onDisconnect(code);
  }
  // An accepted write is never retried, including after backpressure or timeout.
  function flush() {
    while (!closed && !blocked && queue.length) {
      const { line, task, id, bytes } = queue.shift(); queuedBytes -= bytes;
      if (task && !pending.has(id)) continue;
      try {
        if (task) task.sent = true;
        blocked = !child.stdin.write(line);
        if (task?.timeoutFromWrite && pending.has(id)) task.arm();
        task?.onWritten?.();
      } catch (error) { fail('write_failed', error?.code); }
    }
  }
  function write(message, task) {
    if (closed) throw Object.assign(new Error('disconnected'), { code: 'disconnected' });
    const line = JSON.stringify(jsonrpc ? { jsonrpc: '2.0', ...message } : message) + '\n', bytes = Buffer.byteLength(line);
    if (bytes > MAX_FRAME || queuedBytes + bytes > MAX_FRAME * 2) throw Object.assign(new Error('frame_limit'), { code: 'frame_limit' });
    queue.push({ line, task, id: message.id, bytes }); queuedBytes += bytes; flush();
  }
  const read = readMessages({ pending, write, fail, isClosed: () => closed }, { onMessage, onNotification, onRequest, onDropped, oversizedResponseCode, errorDetails });
  const diagnostics = observeProcess(child, read, fail, passthroughErrorCodes);
  // Every chunk counts as the peer still working: a notification, a request of its own or one part of a large reply.
  child.stdout.on('data', chunk => { for (const task of listening) task.heard(); read(chunk); });
  child.stdin.on('drain', () => { blocked = false; flush(); });
  return {
    // deadline: milliseconds, or { silenceMs, limitMs } (SILENCE_DEADLINE fills a missing one; limitMs: null disables the total cap). A timed-out request is never sent again.
    request(method, params, deadline = timeout, { onWritten, timeoutFromWrite = false } = {}) {
      return new Promise((resolve, reject) => {
        const id = String(++counter), task = { resolve, reject, sent: false, method, onWritten, timeoutFromWrite };
        armDeadlines(task, deadline, { timers, now, listening, expire: error => { pending.delete(id); task.clear(); reject(error); } });
        pending.set(id, task);
        try { write({ id, method, params }, task); } catch (error) { pending.delete(id); task.clear(); reject(error); }
      });
    },
    notify: (method, params = {}) => write({ method, params }),
    respond: (id, result) => write({ id, result }),
    get closed() { return closed; },
    reject: (id, code = -32601, message = 'Unsupported request') => write({ id, error: { code, message } }),
    // The process owner stops the child and ends its input.
    close() { fail('closed'); read.clear(); },
    diagnostics,
  };
}

module.exports = { createRpc, MAX_FRAME, SILENCE_DEADLINE };
