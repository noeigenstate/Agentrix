// Dictation sessions recognized while they are spoken: the window sends each finished phrase as a segment, then the
// tail at stop, and gets the whole text back in segment order however the recognitions finished.
const { joinTranscripts } = require('../../voice.cjs');

// A session the window never finished or cancelled (closed window, crash) is forgotten after this long.
const SESSION_TTL = 10 * 60 * 1000;
const invalidRequest = () => new Error('无效的语音分段请求。');
const cancelled = () => new Error('识别已取消。');
const validSession = id => typeof id === 'string' && id.length > 0 && id.length <= 64;

// recognize(audio, options, skip): resolves the text of one piece of audio ('' for none); skip() true means the
// session ended and queued work can be dropped. finalize(text, options): the session's transcript, by default as heard.
const asHeard = text => ({ text, rawText: text, corrected: false });
function createVoiceSegments({ recognize, finalize = asHeard, ttl = SESSION_TTL }) {
  const sessions = new Map();
  function drop(sessionId) { clearTimeout(sessions.get(sessionId)?.timer); sessions.delete(sessionId); }
  function open(sessionId) {
    let session = sessions.get(sessionId);
    if (!session) sessions.set(sessionId, session = { parts: new Map(), pending: [], cancelled: false, finishing: false });
    clearTimeout(session.timer);
    session.timer = setTimeout(() => drop(sessionId), ttl); session.timer.unref?.();
    return session;
  }

  async function segment(sessionId, seq, audio, options) {
    if (!validSession(sessionId) || !Number.isSafeInteger(seq) || seq < 0) throw invalidRequest();
    const session = open(sessionId);
    // A cancelled session stays as a marker until it expires, so its late segments are dropped too.
    if (session.cancelled) return { sessionId, seq, text: '' };
    if (session.finishing || session.parts.has(seq)) throw invalidRequest();
    session.parts.set(seq, '');
    const work = recognize(audio, options, () => session.cancelled);
    session.pending.push(work);
    const text = await work;
    if (session.cancelled) return { sessionId, seq, text: '' };
    session.parts.set(seq, text);
    return { sessionId, seq, text };
  }

  async function finish(sessionId, tailAudio, options) {
    if (!validSession(sessionId)) throw invalidRequest();
    const session = open(sessionId);
    if (session.cancelled) throw cancelled();
    if (session.finishing) throw invalidRequest();
    session.finishing = true;
    try {
      const settled = await Promise.allSettled(session.pending);
      const tail = tailAudio == null || !tailAudio.byteLength ? '' : await recognize(tailAudio, options, () => session.cancelled);
      if (session.cancelled) throw cancelled();
      const failed = settled.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      const text = joinTranscripts([...[...session.parts].sort(([a], [b]) => a - b).map(([, part]) => part), tail]);
      if (!text) throw new Error('没有识别到文字，请靠近麦克风重试。');
      return await finalize(text, options);
    } finally { if (!session.cancelled) drop(sessionId); }
  }

  function cancel(sessionId) {
    if (!validSession(sessionId)) throw invalidRequest();
    const session = open(sessionId);
    session.cancelled = true; session.parts.clear(); session.pending = [];
    return true;
  }

  // Shutdown: every session ends as cancelled, so its queued recognitions are skipped and its timer is cleared.
  function close() { for (const [sessionId, session] of [...sessions]) { session.cancelled = true; drop(sessionId); } }

  return { segment, finish, cancel, close, get size() { return sessions.size; } };
}

module.exports = { createVoiceSegments, SESSION_TTL };
