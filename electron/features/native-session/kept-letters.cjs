// Where the letters a project keeps stand in a conversation that is read again. An item's time says it; a history without times (Codex) says it
// by the message that carried a letter or the tool call that wrote it, and a letter it does not name is left out.
const TOOLS = { hand_over: ['task', 'change'], tell_manager: ['word'], report: ['report', 'question', 'objection'] };
const COMPARED = 500;
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();

function wrote({ name, arguments: given }, letter) {
  if (!given || !TOOLS[String(name).replace(/^.*__/, '')]?.includes(letter.kind)) return false;
  return ['task', 'change'].includes(letter.kind) ? oneLine(given.title) === letter.title
    : typeof given.text === 'string' && !!given.text && letter.text.startsWith(given.text.slice(0, COMPARED));
}

// letters: as the feed shows them, each with its `notice`, the text its receiver got.
function letterPlaces(letters) {
  const read = new Set();
  let rest = [...letters].sort((a, b) => a.at - b.at), dated = false;
  function take(wanted) {
    const taken = rest.filter(wanted);
    rest = rest.filter(letter => !taken.includes(letter));
    return taken;
  }
  return {
    // The letters that stand before this item, and the one its tool call wrote, after it. Those older than the first dated item belong to an
    // earlier page, or to another conversation.
    around({ itemId, occurredAtMs: at = null, payload: { kind, content } }) {
      const calls = kind === 'tool' && content && !read.has(itemId), written = calls ? rest.find(letter => wrote(content, letter)) : null;
      if (calls) read.add(itemId);
      const after = written ? take(letter => letter === written) : [], first = at !== null && !dated;
      dated ||= first;
      const carried = kind === 'user-message' ? take(({ notice }) => content?.text?.includes(notice.slice(0, COMPARED))) : [];
      const older = at === null ? [] : take(letter => letter.at <= at);
      return { before: first ? carried : [...older, ...carried].sort((a, b) => a.at - b.at), after };
    },
    // Those between the last item and what is shown after it.
    until: at => dated ? take(letter => letter.at <= at) : [],
  };
}

module.exports = { letterPlaces };
