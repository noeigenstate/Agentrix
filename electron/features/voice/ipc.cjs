const { buildHotwords } = require('./hotwords.cjs');
const { createVoiceSegments } = require('./segments.cjs');
const { deliverCorrection } = require('./corrector.cjs');

const given = options => options && typeof options === 'object' && !Array.isArray(options) ? options : {};
const strings = (list, count) => Array.isArray(list) ? list.filter(item => typeof item === 'string').slice(0, count) : [];

// findProject, getSettings and send are optional: without them hotwords come from the window and the built-in terms
// only, and no correction is delivered later.
function registerVoiceIpc({ handle, voiceManager, findProject, getSettings, send }) {
  voiceManager.configure?.(getSettings?.() || {});
  const project = options => {
    if (typeof given(options).projectId !== 'string' || !findProject) return null;
    try { return findProject(given(options).projectId) || null; } catch { return null; }
  };
  // Project files are read only for a local project.
  const projectHotwords = options => {
    const found = project(options);
    return buildHotwords({ projectPath: found?.kind === 'ssh' ? undefined : found?.path, hotwords: strings(given(options).hotwords, 100),
      settingsHotwords: getSettings?.()?.voiceHotwords });
  };
  // Only Qwen3-ASR takes hotwords, so the project files are read only while it is the model in use.
  async function hotwordsFor(options) { return await voiceManager.usesHotwords?.() ? projectHotwords(options) : ''; }
  // Stage 2 when a corrector is chosen and ready: the final transcript, or for a progressive window the heard text
  // first and the correction later as voice:corrected.
  async function finalize(rawText, options) {
    if (!voiceManager.correctorModel?.()) return null;
    const found = project(options), { activeFiles, beforeCursor, progressive } = given(options);
    const hotwords = (await projectHotwords(options)).split(',').filter(Boolean);
    const correction = voiceManager.correct(rawText, { projectName: found?.name, activeFiles: strings(activeFiles, 8), hotwords, beforeCursor });
    return deliverCorrection({ rawText, correction, progressive: progressive === true, notify: event => send?.('voice:corrected', event) });
  }
  const segments = createVoiceSegments({
    recognize: async (audio, options, skip) => voiceManager.recognizeAudio(audio, { hotwords: await hotwordsFor(options), partial: true, skip }),
    finalize: async (text, options) => await finalize(text, options) || { text, rawText: text, corrected: false },
  });

  handle('voice:state', () => voiceManager.getState());
  handle('voice:prepare', () => voiceManager.prepare());
  handle('voice:warm', () => voiceManager.warm());
  // Without a correction the text alone, as before; with one the whole transcript.
  handle('voice:transcribe', async (audio, options) => {
    const text = await (voiceManager.usesHotwords
      ? voiceManager.transcribe(audio, { hotwords: await hotwordsFor(options) })
      : voiceManager.transcribe(audio));
    return await finalize(text, options) || text;
  });
  handle('voice:segment', (sessionId, seq, audio, options) => segments.segment(sessionId, seq, audio, options));
  handle('voice:finish', (sessionId, tailAudio, options) => segments.finish(sessionId, tailAudio, options));
  handle('voice:cancel', sessionId => segments.cancel(sessionId));
  handle('voice:prepareCorrector', id => voiceManager.prepareCorrector(id));
  handle('voice:cancelCorrector', () => voiceManager.cancelCorrector());
  return { segments };
}

module.exports = { registerVoiceIpc };
