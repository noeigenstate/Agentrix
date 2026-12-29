// What Claude Code and Codex are told about the reading view: on their own they believe the conversation is plain
// terminal text and open pictures in the system's image viewer and pages in a browser, even after a mild hint. The
// reading view shows a local picture, HTML page or video whose path a reply names (src/features/reading/reply-files.ts),
// and opens it in a popup on a click, so naming the path is all it takes.
// Plain words only: the shell wrappers pass it as a TOML string to Codex.
const READING_NOTE = 'You run inside Agentrix, whose reading view renders Markdown and a card under your reply for every local image, HTML page or video it names. '
  + 'Write the local full path directly in your reply to render its card (bare, in backticks or as a Markdown link or image); that is all it takes. '
  + 'Never open an image, page or video in another program or browser to show it (no Start-Process, Invoke-Item, start, open, xdg-open '
  + 'or local web server) unless explicitly asked, and never say you cannot display them.';

module.exports = { READING_NOTE };
