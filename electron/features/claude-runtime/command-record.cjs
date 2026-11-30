// How Claude Code records a slash command it ran: a block of <command-name>, <command-message> and <command-args>
// tags, and the command's output in <local-command-stdout> or <local-command-stderr> after a <local-command-caveat>.
// None of them is a request to the model; every view and the project record say the command, never the tags.
const BLOCK = /^\s*(?:<(command-name|command-message|command-args)>[\s\S]*?<\/\1>\s*)+/;
const TAG = /<(command-name|command-message|command-args)>([\s\S]*?)<\/\1>/g;
const OUTPUT = /^\s*<local-command-(?:stdout|stderr|caveat)>/;

// The command line a command record ran ("/effort high"), or '' for any other text. Only the leading block is the
// record; tags quoted later in an ordinary prompt are its words.
function commandLine(text) {
  const block = BLOCK.exec(typeof text === 'string' ? text : '')?.[0];
  if (!block) return '';
  const tags = new Map();
  for (const [, tag, body] of block.matchAll(TAG)) if (!tags.has(tag)) tags.set(tag, body.trim());
  const name = /^\/[\w:.-]+$/.exec(tags.get('command-name') ?? '')?.[0];
  return name ? [name, tags.get('command-args')?.replace(/\s+/g, ' ')].filter(Boolean).join(' ') : '';
}

// A local command's output or its caveat: what the command printed, not anything sent to the model.
const commandOutput = text => typeof text === 'string' && OUTPUT.test(text);

module.exports = { commandLine, commandOutput };
