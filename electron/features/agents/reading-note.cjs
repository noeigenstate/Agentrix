const { REPLY_OPENING } = require('./role-definition.cjs');

// What Claude Code and Codex are told about the reading view: on their own they believe the conversation is plain
// terminal text and open pictures in the system's image viewer and pages in a browser, even after a mild hint. The
// reading view shows a local picture, HTML page or video whose path a reply names (src/features/reading/reply-files.ts),
// and opens it in a popup on a click, so naming the path is all it takes.
// Plain words only: the shell wrappers pass it as a TOML string to Codex.
const READING_NOTE = 'You run inside Agentrix. The user reads this conversation in its reading view, which renders Markdown '
  + 'and renders a preview card right under your reply for every local image, HTML page or video full path written directly in your reply '
  + '(bare full path, backticks, Markdown link or ![description](C:/full/path/picture.png)): the picture itself, a page preview or a playable video. '
  + 'Write the local full path directly in your reply to render its card; that is all it takes. '
  + 'Never open an image, page or video in another program or browser to show it (no Start-Process, Invoke-Item, start, open, xdg-open, '
  + 'or a local web server for viewing), unless explicitly asked, and never say you cannot display images or pages. '
  + REPLY_OPENING;

module.exports = { READING_NOTE };
