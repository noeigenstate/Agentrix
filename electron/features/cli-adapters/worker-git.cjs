const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const blocked = new Set(['commit', 'push', 'restore', 'clean', 'stash', 'merge', 'rebase', 'cherry-pick', 'revert', 'update-ref', 'tag', 'switch', 'checkout']);
const gitOptionsWithValue = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);
const SHELLS = new Set(['cmd', 'powershell', 'pwsh', 'bash', 'sh', 'dash', 'zsh', 'ksh']);
// PowerShell options that take a value (`-ExecutionPolicy Bypass`).
const POWERSHELL_VALUE = /^(?:ex|ep|executionpolicy|w|windowstyle|wd|workingdirectory|of|outputformat|if|inputformat|v|version|psconsolefile|configurationname|custompipename|settingsfile)$/;
const commandName = value => value?.split(/[\\/]/).at(-1).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
const continuedLine = /(?:\\|`|\^)\r?\n/g;

// Keep quoted words together and retain the original argument text for shell wrappers.
// This recognizes explicit invocations without interpreting variables, aliases or scripts. A redirection to a stream (`2>&1`)
// stays one word.
const quote = /'([^']*)'|"((?:[^"\\]|\\.)*)"|(?:`|\^)(.)|\\([ \t'"\\;&|()])/g;
const token = /(?<word>(?:'[^']*'|"(?:[^"\\]|\\.)*"|(?:`|\^)[^\r\n]|\\[ \t'"\\;&|()]|[<>]&|[^\s;&|()'"])+)|(?<separator>[\r\n;&|()])/g;
// A `#` that starts a word comments out the rest of the line in a POSIX shell and PowerShell.
const textToken = new RegExp(`(?<comment>(?<![^\\s;&|()])#[^\\r\\n]*)|${token.source}`, 'g');
const unquote = raw => raw.replace(quote, (_match, single, double, escaped, backslash) => single
  ?? double?.replace(/\\(["\\])|`([^\r\n])/g, (_escape, slashChar, tickChar) => slashChar ?? tickChar) ?? escaped ?? backslash);

function gitMutation(args) {
  let index = 0;
  while (args[index]?.startsWith('-')) {
    const option = args[index++].toLowerCase();
    if (gitOptionsWithValue.has(option)) index++;
  }
  const subcommand = args[index++]?.toLowerCase();
  if (blocked.has(subcommand)) return true;
  if (subcommand !== 'reset' && subcommand !== 'branch') return false;
  const pathspec = args.indexOf('--', index);
  const options = args.slice(index, pathspec === -1 ? undefined : pathspec);
  if (subcommand === 'reset') return options.some(arg => /^--hard$/i.test(arg));
  return options.some(arg =>
    /^--(?:force|delete|move|copy)(?:=|$)|^-[a-z]*[fdmc]/i.test(arg));
}

// Where the script a shell is told to run starts among its arguments, or -1: after `cmd /c` (Git Bash's `//c`), after
// PowerShell's -Command or at its first plain argument (none after -File or -EncodedCommand), and at a POSIX shell's first
// plain argument once an option cluster holds c (`-c`, `-ec`, `-lc`).
function scriptAt(program, args) {
  if (program === 'cmd') return args.findIndex(arg => /^\/\/?[ck]$/i.test(arg)) + 1 || -1;
  const powershell = program === 'powershell' || program === 'pwsh';
  let told = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at], option = powershell && /^[-/]([a-z]+)$/i.exec(arg)?.[1].toLowerCase();
    if (powershell && !option) return at;
    if (powershell && 'command'.startsWith(option)) return at + 1;
    if (powershell && /^[ef]/.test(option) && !POWERSHELL_VALUE.test(option)) return -1;
    if (powershell ? POWERSHELL_VALUE.test(option) : /^[-+]o$/i.test(arg)) at++;
    else if (!powershell && /^-[a-z]+$/i.test(arg)) told ||= arg.includes('c');
    else if (!powershell && !/^[-+]/.test(arg)) return told ? at : -1;
  }
  return -1;
}

// One simple command: `visit(program, args, { words, line, fresh })` judges it (`line` is its text, `fresh` whether it starts a
// statement), and a shell wrapper's script is walked as its own command line, whose first statement continues the statement
// that runs the shell (`kill $(bash -c 'pgrep node')`, `pgrep node | sh -c 'xargs kill'`).
function simpleCommand(command, words, visit, depth, { text, fresh }) {
  let index = 0;
  while (/^[\w]+=.*/.test(words[index]?.value) || ['command', 'exec'].includes(words[index]?.value)) index++;
  const program = commandName(words[index]?.value);
  const args = words.slice(index + 1), line = command.slice(words[0].index, words.at(-1).index + words.at(-1).raw.length);
  if (visit(program, args.map(word => word.value), { words: words.map(word => word.value), line, fresh })) return true;
  const scriptIndex = depth < 8 && SHELLS.has(program) ? scriptAt(program, args.map(word => word.value)) : -1;
  // cmd has neither comments nor here-documents: its script is read as commands throughout.
  const script = args[scriptIndex], nested = value => someCommand(value, visit, depth + 1, { text: text && program !== 'cmd', fresh: false });
  if (!script) return false;
  const quoted = script.raw.startsWith('"') || script.raw.startsWith("'");
  if (quoted && program !== 'cmd') return nested(script.value);
  const raw = command.slice(script.index, args.at(-1).index + args.at(-1).raw.length);
  if (program === 'cmd' && raw.startsWith('""') && raw.endsWith('"')) return nested(raw.slice(1, -1));
  if (!['cmd', 'powershell', 'pwsh'].includes(program)) return nested(script.value);
  return nested(quoted && args.length === scriptIndex + 1 ? script.value : raw);
}

// How many `{ }` blocks a word opens, outside its quotes (`ForEach-Object {` opens one, `${PID}` none).
const braces = ({ raw }) => (bare => bare.split('{').length - bare.split('}').length)(raw.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, ''));
const asPattern = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A word a redirection names (`> scripts/sh`, `>scripts/sh`, `2>>log`): a file, never a shell that reads the line.
const redirected = (word, before) => /^\d*[<>]/.test(word.raw) || /^(?:\d*[<>]+|&>>?)$/.test(before?.raw ?? '');

// Whether `visit` holds for a simple command of the line, in its own words: text that only mentions a program never counts.
// A statement starts at the line's start and after `;`, `&&`, `||`, `&` or a line break outside parentheses and `{ }` blocks;
// `|` and parentheses continue it (`kill $(pgrep node)`). With `text`, a comment and the body of a here-document that no
// shell on its line reads (`cat <<'EOF' > README.md`, `cat <<'EOF' > scripts/sh`) are text too. `fresh: false` continues the
// caller's statement with the line's first one.
function someCommand(input, visit, depth = 0, { text = false, fresh: first = true } = {}) {
  const command = input.replace(continuedLine, '');
  const pattern = new RegExp(text ? textToken : token);
  let words = [], fresh = first, nesting = 0, heredoc = null, lineShell = false;
  const flush = () => {
    if (!words.length) return false;
    lineShell ||= words.some((word, at) => SHELLS.has(commandName(word.value)) && !redirected(word, words[at - 1]));
    nesting = Math.max(0, nesting + words.reduce((sum, word) => sum + braces(word), 0));
    const found = simpleCommand(command, words, visit, depth, { text, fresh });
    words = []; fresh = false;
    return found;
  };
  for (let match; (match = pattern.exec(command));) {
    const { 0: raw, index, groups } = match;
    if (groups.word) {
      const value = unquote(raw);
      if (text && heredoc?.delimiter === '') heredoc.delimiter = value;
      else if (text && /^<<(?!<)/.test(raw)) heredoc = { delimiter: value.replace(/^<<-?/, '') };
      words.push({ value, raw, index });
      continue;
    }
    if (groups.comment) continue;
    const separator = groups.separator, doubled = '&|'.includes(separator) && command[index + 1] === separator;
    if (doubled || separator === '\r' && command[index + 1] === '\n') pattern.lastIndex++;
    if (separator === '&' && !doubled && !words.length) continue; // PowerShell's call operator.
    if (flush()) return true;
    if (separator === '(' || separator === ')') nesting = Math.max(0, nesting + (separator === '(' ? 1 : -1));
    else if (separator !== '|' || doubled) fresh ||= !nesting;
    if (separator !== '\r' && separator !== '\n') continue;
    if (heredoc?.delimiter) {
      const rest = command.slice(pattern.lastIndex), end = new RegExp(`^[\\t ]*${asPattern(heredoc.delimiter)}[\\t ]*\\r?$`, 'm').exec(rest);
      if (lineShell && someCommand(end ? rest.slice(0, end.index) : rest, visit, depth + 1, { text })) return true;
      pattern.lastIndex += end ? end.index + end[0].length : rest.length;
    }
    heredoc = null; lineShell = false;
  }
  return flush();
}

// The forms of `git tag` and `git stash` that only read, as the literal text of one command. Names follow an option that makes `tag` a
// list: `git tag --sort=refname v9` creates a tag. An unquoted name starts with a letter or digit, so no wildcard becomes an option.
const NAME = String.raw`(?:\w[\w.*/~-]*|'[\w*][\w.*/~-]*'|"[\w*][\w.*/~-]*")`;
const FORMAT = String.raw`--format=(?:'(?:%\([\w:]+\) ?)+'|"(?:%\([\w:]+\) ?)+")`;
const STASH = String.raw`stash@\{\d+\}`;
const SHAPE = String.raw`--sort=-?[\w:]+|${FORMAT}`;
const LIST = String.raw`-l|--list|-n\d{0,3}|--contains|--merged|--no-merged|--points-at`;
const TAG = `tag(?: (?:${SHAPE}))*(?: (?:${LIST})(?: (?:${LIST}|${SHAPE}|${NAME}))*)?`;
const STASHES = `stash (?:list|show(?: (?:-p|--stat))?(?: (?:${STASH}|'${STASH}'|"${STASH}"))?)`;
const READ = new RegExp(String.raw`^git(?: --no-pager| -C [\w./~][\w.:/~-]*)* (?:${TAG}|${STASHES})(?: 2>(?:/dev/null|&1))*$`);
// What the reader may see differently from a shell: comments, escapes, substitutions, blocks, here-documents, splatting, `&>` and
// blanks a shell keeps in a word (a full-width space).
const NOT_PLAIN = /[#`^\\$<(){}@]|&>|[^\S \t\r\n]/;
const PLAIN_PARTS = new RegExp(`${STASH}|${FORMAT}`, 'g');
function plain(input) {
  const text = input.replace(PLAIN_PARTS, '');
  return !NOT_PLAIN.test(text) && !/['"]/.test(text.replace(/'[^']*'|"[^"]*"/g, '')); // No quote left open.
}
// A change named anywhere in a command that hands Git to another program (`xargs git tag -d`, `eval 'git stash'`).
const HANDED_ON = new RegExp(String.raw`\bgit\b[^]*\b(?:${[...blocked, 'reset', 'branch'].join('|')})\b`, 'i');
const READABLE_LENGTH = 4000; // Keeps the search for a change handed on quick; a longer line stays refused.

// A refused command line passes after all when it is plain text and its tag and stash commands only read.
function gitMutationInCommand(input) {
  const refused = someCommand(input, (program, args) => program === 'git' && gitMutation(args));
  if (!refused || input.length > READABLE_LENGTH || !plain(input)) return refused;
  return someCommand(input, (program, args, { words, line }) => !READ.test(line)
    && (program === 'git' && gitMutation(args) || HANDED_ON.test((program === 'git' ? args : words).join(' '))));
}

function isolatedRoot(cwd, knownRoot) {
  try {
    const git = args => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    const root = fs.realpathSync.native(knownRoot || git(['rev-parse', '--show-toplevel']));
    if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_COMMON_DIR
      && fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isDirectory()) return null;
    const main = fs.realpathSync.native(git(['worktree', 'list', '--porcelain', '-z']).split('\0')[0].slice('worktree '.length));
    return path.relative(root, main) ? root : null;
  } catch { return null; }
}

module.exports = { gitMutationInCommand, someCommand, commandName, isolatedRoot };
