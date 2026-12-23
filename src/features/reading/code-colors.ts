// Colors for the code blocks of a reply: source in, ranges with a meaning out. A reply is colored while it is still being written, so
// every rule holds on half a token, and no rule may look at the same text twice: the time grows with the length whatever the text is.
export type CodeColor = 'comment' | 'string' | 'number' | 'keyword' | 'function' | 'type' | 'property' | 'added' | 'removed' | 'hunk';
export type CodeSpan = { start: number; end: number; color: CodeColor };

type Scan = {
  source: string;
  spans: CodeSpan[];
  unclosed: Set<Take>; // rules whose closing mark is known not to come any more
  word: string; // the last word, and where it ended
  wordEnd: number;
  depths: number[]; // open braces inside each ${ } being read
  tag: string; // the markup tag being read
  statement: number; // where the CSS statement being read ends
  noRegex: number; // no regular expression closes before here
};
// Colors what its pattern found and says where to read on.
type Take = (scan: Scan, start: number, end: number) => number;
type Rule = [pattern: string, take: Take];
type Grammar = { pattern: RegExp; takes: Take[] };
type Words = { keywords: Set<string>; types?: Set<string>; soft?: Set<string>; anyCase?: boolean; script?: boolean; cmdlets?: boolean };

const LIMIT = 40000;
const words = (text: string) => new Set(text.split(' '));
const isBlank = (char: string) => char === ' ' || char === '\t';

function add({ spans }: Scan, start: number, end: number, color: CodeColor | undefined) {
  if (color && end > start) spans.push({ start, end, color });
  return end;
}

function before(source: string, at: number) {
  do at--; while (isBlank(source[at]));
  return at;
}

function after(source: string, at: number) {
  while (isBlank(source[at])) at++;
  return at;
}

function find(source: string, pattern: RegExp, from: number) {
  pattern.lastIndex = from;
  return pattern.exec(source)?.index ?? source.length;
}

const lineEnd = (source: string, from: number) => find(source, /\r?\n/g, from);
const paragraphEnd = (source: string, from: number) => find(source, /\r?\n[ \t]*\r?\n/g, from);

function closing(source: string, from: number, close: string, escapes: boolean) {
  for (let at = source.indexOf(close, from); at >= 0; at = source.indexOf(close, at + 1)) {
    let slash = at;
    while (escapes && slash > from && source[slash - 1] === '\\') slash--;
    if ((at - slash) % 2 === 0) return at + close.length;
  }
  return -1;
}

const paint = (color: CodeColor): Take => (scan, start, end) => add(scan, start, end, color);
const skip: Take = (_scan, _start, end) => end;

// A token that may run over lines. One that never closes keeps to its line (a quote) or its paragraph, so the rest stays code.
function until(close: string | ((open: string) => string), color: CodeColor, escapes = false): Take {
  const take: Take = (scan, start, end) => {
    const { source, unclosed } = scan, mark = typeof close === 'string' ? close : close(source.slice(start, end));
    const closed = unclosed.has(take) ? -1 : closing(source, end, mark, escapes);
    if (closed >= 0) return add(scan, start, closed, color);
    unclosed.add(take);
    return add(scan, start, (mark === '"' || mark === "'" ? lineEnd : paragraphEnd)(source, end), color);
  };
  return take;
}

// A quoted string of one line, closed or not.
const quoted = (quote: string, escape = '\\\\') => `${quote}(?:[^${quote}${escape}\\r\\n]+|${escape}(?:\\r\\n|[^]))*${quote}?`;
const QUOTES: Rule = [`${quoted('"')}|(?<![A-Za-z])${quoted("'")}`, paint('string')];
const BLOCK: Rule = ['\\/\\*', until('*/', 'comment')];
const SLASHES: Rule = ['\\/\\/[^\\r\\n]*', paint('comment')];
const HASH: Rule = ['#[^\\r\\n]*', paint('comment')];
const NUMBER: Rule = [
  "(?:0[xX][\\da-fA-F_]+|0[bBoO][\\d_]+|\\d+(?:[_']\\d+)*(?:\\.\\d[\\d_]*)?(?:[eE][+-]?\\d+)?)[A-Za-z]*", paint('number'),
];
// A number that is a whole value, not a part of a version, a date or a path.
const LONE_NUMBER: Rule = ['(?<![\\w./:-])-?\\d+(?:\\.\\d+)?(?![\\w./:-])', paint('number')];
const WORD = '[A-Za-z_$\\u00aa-\\uffff][\\w$\\u00aa-\\uffff]*';

const NAMES_TYPE = words('new class struct interface enum trait record extends implements');
const NAMES_FUNCTION = words('def fn func function');

function codeWord({ keywords, types, soft, anyCase, script }: Words): Take {
  const colorOf = ({ source, word: last, wordEnd }: Scan, start: number, end: number, word: string): CodeColor | undefined => {
    const previous = before(source, start), next = source[after(source, end)];
    const member = (source[previous] === '.' && source[previous - 1] !== '.') || (source[previous] === '>' && source[previous - 1] === '-');
    if (script && source[end] === ':' && word !== 'default') return 'property';
    if (!member && keywords.has(word) && !(soft?.has(word) && next && '(=.,;)'.includes(next))) return 'keyword';
    if (!member && types?.has(word)) return 'type';
    if (wordEnd === previous + 1 && NAMES_TYPE.has(last)) return 'type';
    if (wordEnd === previous + 1 && NAMES_FUNCTION.has(last)) return 'function';
    if (next === '(' || (next === '!' && source[end + 1] === '(')) return 'function';
    if (script && source[end] === '=' && (source[end + 1] === '"' || source[end + 1] === '{')) return 'property';
    if (/^[A-Z](?:$|.*[a-z])/.test(word)) return 'type';
    if (script && /(?:^|[^\w$)\]])<\/?$/.test(source.slice(Math.max(0, start - 3), start))) return 'keyword';
    return member ? 'property' : undefined;
  };
  return (scan, start, end) => {
    const text = scan.source.slice(start, end), word = anyCase ? text.toLowerCase() : text;
    add(scan, start, end, colorOf(scan, start, end, word));
    scan.word = word;
    scan.wordEnd = end;
    return end;
  };
}

const grammar = (...rules: Rule[]): Grammar =>
  ({ pattern: new RegExp(rules.map(([pattern]) => `(${pattern})`).join('|'), 'gm'), takes: rules.map(([, take]) => take) });

function spansOf(source: string, { pattern, takes }: Grammar) {
  const scan: Scan = { source, spans: [], unclosed: new Set(), word: '', wordEnd: -1, depths: [], tag: '', statement: -1, noRegex: 0 };
  for (let at = 0; ;) {
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (!match) return scan.spans;
    let group = 1;
    while (match[group] === undefined) group++;
    at = takes[group - 1](scan, match.index, pattern.lastIndex);
  }
}

// JavaScript and TypeScript, with JSX.
const SCRIPT_KEYWORDS = words('abstract as async await break case catch class const continue debugger declare default delete do else enum '
  + 'export extends false finally for from function get if implements import in infer instanceof interface is keyof let namespace new null '
  + 'of override private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var '
  + 'while with yield');
const SCRIPT_WORDS = {
  keywords: SCRIPT_KEYWORDS,
  types: words('any bigint boolean never number object string symbol unknown void'),
  soft: words('abstract as async declare from get is namespace of override readonly set type'),
  script: true,
};

const template: Take = (scan, start, end) => {
  const { source, unclosed, depths } = scan;
  const text = /(?:[^`\\$]+|\\[^]|\$(?!\{))*/y;
  text.lastIndex = end;
  text.exec(source);
  const stop = text.lastIndex;
  if (!unclosed.has(template) && source[stop] === '`') return add(scan, start, stop + 1, 'string');
  if (!unclosed.has(template) && source[stop] === '$') {
    add(scan, start, stop, 'string');
    depths.push(0);
    return stop + 2;
  }
  unclosed.add(template);
  return add(scan, start, Math.min(stop, paragraphEnd(source, end)), 'string');
};

const brace: Take = (scan, start, end) => {
  const { source, depths } = scan, inner = depths.length - 1;
  if (inner < 0) return end;
  if (source[start] === '{') depths[inner]++;
  else if (depths[inner]) depths[inner]--;
  else {
    depths.pop();
    return template(scan, end, end);
  }
  return end;
};

const regex: Take = (scan, start, end) => {
  const { source } = scan, previous = before(source, start), char = source[previous];
  const opens = !char || '(,=:[!&|?{;+*%~^\n'.includes(char) || (char === '>' && source[previous - 1] === '=')
    || (scan.wordEnd === previous + 1 && SCRIPT_KEYWORDS.has(scan.word));
  if (!opens || start < scan.noRegex) return end;
  const literal = /\/(?:[^/\\[\r\n]|\\[^\r\n]|\[(?:[^\]\\\r\n]|\\[^\r\n])*\])+\/[a-z]*/y;
  literal.lastIndex = start;
  if (literal.test(source)) return add(scan, start, literal.lastIndex, 'string');
  scan.noRegex = lineEnd(source, start);
  return end;
};

const SCRIPT = grammar(SLASHES, BLOCK, QUOTES, ['`', template], ['[{}]', brace], ['\\/', regex], NUMBER, [WORD, codeWord(SCRIPT_WORDS)]);

// A quoted name before a colon is a key.
const quotedKey: Take = (scan, start, end) => {
  let next = end;
  while (/\s/.test(scan.source[next] ?? '')) next++;
  return add(scan, start, end, scan.source[next] === ':' ? 'property' : 'string');
};
const JSON_LIKE = grammar(SLASHES, BLOCK, [`${quoted('"')}|${quoted("'")}`, quotedKey], NUMBER, ['\\b(?:true|false|null)\\b', paint('keyword')]);

const PYTHON = grammar(
  HASH,
  ['(?:\\b[rbfuRBFU]{1,2})?"""', until('"""', 'string', true)],
  ["(?:\\b[rbfuRBFU]{1,2})?'''", until("'''", 'string', true)],
  [`(?:\\b[rbfuRBFU]{1,2})?(?:${quoted('"')}|(?<![a-zA-Z]{3})${quoted("'")})`, paint('string')],
  ['(?<![\\w)\\]] ?)@[A-Za-z_][\\w.]*', paint('function')],
  NUMBER,
  [WORD, codeWord({
    keywords: words('False None True and as assert async await break case class cls continue def del elif else except finally for from '
      + 'global if import in is lambda match nonlocal not or pass raise return self try while with yield'),
    types: words('bool bytes complex dict float frozenset int list object set str tuple'),
    soft: words('match case'),
  })],
);

const GO = grammar(SLASHES, BLOCK, ['`', until('`', 'string')], QUOTES, NUMBER, [WORD, codeWord({
  keywords: words('break case chan const continue default defer else fallthrough false for func go goto if import interface iota map nil '
    + 'package range return select struct switch true type var'),
  types: words('any bool byte complex128 complex64 error float32 float64 int int16 int32 int64 int8 rune string uint uint16 uint32 uint64 '
    + 'uint8 uintptr'),
})]);

const RUST = grammar(
  SLASHES, BLOCK,
  ['\\bb?r#{0,8}"', until(open => `"${open.replace(/[^#]/g, '')}`, 'string')],
  ['(?:\\bb)?"', until('"', 'string', true)],
  ["(?:\\bb)?'(?:\\\\u\\{[\\da-fA-F_]{1,8}\\}|\\\\x[\\da-fA-F]{2}|\\\\[^]|[\\ud800-\\udbff][\\udc00-\\udfff]|[^'\\\\\\r\\n])'", paint('string')],
  ["'[A-Za-z_]\\w*", paint('type')],
  NUMBER,
  [WORD, codeWord({
    keywords: words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub '
      + 'ref return self static struct super trait true type unsafe use where while'),
    types: words('bool char f32 f64 i128 i16 i32 i64 i8 isize str u128 u16 u32 u64 u8 usize Self'),
  })],
);

const TEXT_BLOCK: Rule = ['"""', until('"""', 'string', true)];
const JAVA = grammar(SLASHES, BLOCK, TEXT_BLOCK, QUOTES, ['@[A-Za-z_]\\w*', paint('function')], NUMBER, [WORD, codeWord({
  keywords: words('abstract assert break case catch class const continue default do else enum extends false final finally for goto if '
    + 'implements import instanceof interface native new null package permits private protected public record return sealed static strictfp '
    + 'super switch synchronized this throw throws transient true try var volatile while yield'),
  types: words('boolean byte char double float int long short void'),
  soft: words('record permits sealed'),
})]);

const C = grammar(
  SLASHES, BLOCK,
  ['\\b(?:u8|[uUL])?R"[^()\\\\\\s"]{0,16}\\(', until(open => `)${open.slice(open.indexOf('"') + 1, -1)}"`, 'string')],
  ['(?<=#[ \\t]{0,9}include[ \\t]{0,9})<[^>\\r\\n]*>?', paint('string')],
  ['#[ \\t]*[a-z]+', paint('keyword')],
  [`(?:\\b(?:u8|[uUL]))?(?:${quoted('"')}|${quoted("'")})`, paint('string')],
  NUMBER,
  [WORD, codeWord({
    keywords: words('NULL alignas alignof auto break case catch class co_await co_return co_yield concept const const_cast consteval '
      + 'constexpr continue decltype default delete do dynamic_cast else enum explicit export extern false final for friend goto if inline '
      + 'mutable namespace new noexcept nullptr operator override private protected public register reinterpret_cast requires restrict '
      + 'return sizeof static static_assert static_cast struct switch template this throw true try typedef typeid typename union using '
      + 'virtual volatile while'),
    types: words('bool char char16_t char32_t char8_t double float int int16_t int32_t int64_t int8_t long short signed size_t ssize_t '
      + 'uint16_t uint32_t uint64_t uint8_t unsigned void wchar_t'),
  })],
);

const CSHARP = grammar(
  SLASHES, BLOCK,
  ['\\$*"""', until('"""', 'string')],
  ['(?:\\$@|@\\$?)"', until('"', 'string')],
  [`\\$${quoted('"')}`, paint('string')], QUOTES,
  ['#[ \\t]*[a-z]+', paint('keyword')],
  NUMBER,
  [WORD, codeWord({
    keywords: words('abstract as async await base break case catch checked class const continue default delegate do else enum event explicit '
      + 'extern false finally fixed for foreach get goto if implicit in init interface internal is lock nameof namespace new null operator '
      + 'out override params partial private protected public readonly record ref required return sealed set sizeof stackalloc static '
      + 'struct switch this throw true try typeof unchecked unsafe using var virtual volatile when where while with yield'),
    types: words('bool byte char decimal double dynamic float int long nint nuint object sbyte short string uint ulong ushort void'),
    soft: words('get init record required set when'),
  })],
);

const SQL = grammar(
  ['--[^\\r\\n]*', paint('comment')], BLOCK,
  ["'", until("'", 'string')],
  [quoted('"'), paint('string')],
  ['`[^`\\r\\n]*`?', paint('property')],
  NUMBER,
  [WORD, codeWord({
    anyCase: true,
    keywords: words('add all alter and any as asc begin between by cascade case check column commit constraint create cross database default '
      + 'delete desc distinct drop else end except exists explain false fetch first for foreign from full function grant group having if '
      + 'ilike in index inner insert intersect into is join key left like limit natural not null offset on or order outer over partition '
      + 'primary procedure references replace returning returns revoke right rollback row rows select set table then transaction trigger '
      + 'true truncate union unique update using values view when where window with'),
    types: words('bigint binary bit blob boolean bool char date datetime decimal double float int integer interval json jsonb numeric '
      + 'nvarchar real serial smallint text time timestamp timestamptz tinyint uuid varchar'),
  })],
);

// Shells: the word a command starts with is the one to see.
const LEADS_COMMAND = words('if then else elif while until do time sudo exec nohup');

function shellWord(names: Words): Take {
  const inCode = codeWord(names);
  return (scan, start, end) => {
    const { source } = scan, previous = before(source, start), char = source[previous], next = source[after(source, end)];
    const continued = char === '\n' && /[\\`^]\r?$/.test(source.slice(Math.max(0, previous - 2), previous));
    const command = !continued && (!char || '\n|&;({!@$`'.includes(char) || (scan.wordEnd === previous + 1 && LEADS_COMMAND.has(scan.word)));
    const word = names.anyCase ? source.slice(start, end).toLowerCase() : source.slice(start, end);
    if (names.keywords.has(word) && (command || names.anyCase)) add(scan, start, end, 'keyword');
    else if (word === 'in' && /\b(?:for|case|select)[ \t]+\S+[ \t]+$/.test(source.slice(Math.max(0, start - 80), start))) add(scan, start, end, 'keyword');
    else if (source[end] === '=') add(scan, start, end, 'property');
    else if ((names.cmdlets && word.includes('-')) || (command && next !== '=')) add(scan, start, end, 'function');
    else if (names.cmdlets) return inCode(scan, start, end);
    scan.word = command ? word : '';
    scan.wordEnd = end;
    return end;
  };
}

const SHELL = grammar(
  ['(?<![^\\s;&|()])#[^\\r\\n]*', paint('comment')],
  ['\\\\[^]', skip],
  ["'", until("'", 'string')],
  ['"', until('"', 'string', true)],
  ['\\$(?:\\w+|\\{[^}\\r\\n]*\\}?|[#?@*!$-])', paint('property')],
  ['(?<![^\\s(\\[])--?[A-Za-z][\\w-]*', paint('property')],
  LONE_NUMBER,
  ['(?:[A-Za-z_~]|\\.{0,2}\\/)[\\w./@:+~-]*', shellWord({
    keywords: words('alias break case continue declare do done elif else esac eval exit export fi for function if local readonly return '
      + 'select set shift source then time trap unset until while'),
  })],
);

const POWERSHELL = grammar(
  ['<#', until('#>', 'comment')], HASH,
  ['@"', until('\n"@', 'string')], ["@'", until("\n'@", 'string')],
  [`${quoted('"', '`')}|'[^'\\r\\n]*'?`, paint('string')],
  ['`[^]', skip],
  ['\\$(?:\\{[^}\\r\\n]*\\}?|[\\w:?]+)', paint('property')],
  ['(?<![\\w-])-(?:[ci]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)|and|or|not|join|is|isnot|as|f)\\b',
    paint('keyword')],
  ['(?<![\\w-])-[A-Za-z]\\w*', paint('property')],
  NUMBER,
  ['[A-Za-z_]\\w*(?:-\\w+)*', shellWord({
    anyCase: true,
    cmdlets: true,
    keywords: words('begin break catch class continue do else elseif end enum exit filter finally for foreach function if in param process '
      + 'return switch throw trap try until using while'),
    types: words('array bool byte char datetime double hashtable int long object pscustomobject string switch void'),
  })],
);

const CMD = grammar(
  ['(?:::|[rR][eE][mM]\\b)(?<=^[ \\t@]*(?:::|[rR][eE][mM]))[^\\r\\n]*', paint('comment')],
  ['^[ \\t]*:\\w+', paint('type')],
  ['"[^"\\r\\n]*"?', paint('string')],
  ['%[^%\\s]+%|%%?~?\\w+|![A-Za-z_]\\w*!', paint('property')],
  ['(?<=\\s)\\/[A-Za-z?][\\w-]*|(?<=\\s)--?[A-Za-z][\\w-]*', paint('property')],
  LONE_NUMBER,
  ['[A-Za-z_.][\\w.:\\\\/-]*', shellWord({
    anyCase: true,
    keywords: words('call defined do echo else endlocal errorlevel exist exit for goto if in not pause set setlocal shift'),
  })],
);

// CSS, with the // comments of SCSS and Less.
const cssStatement = (scan: Scan, from: number) => {
  if (scan.statement < from) scan.statement = find(scan.source, /[;{}]/g, from);
  return scan.source[scan.statement];
};
const cssWord: Take = (scan, start, end) => {
  const { source } = scan, char = source[before(source, start)], next = source[after(source, end)];
  if (next === '(') return add(scan, start, end, 'function');
  const selects = cssStatement(scan, end) === '{';
  if (next === ':' && (char === '(' || (!selects && (!char || '{};/\n'.includes(char))))) return add(scan, start, end, 'property');
  return selects && char !== ':' && char !== '(' ? add(scan, start, end, 'keyword') : end;
};
const cssName: Take = (scan, start, end) => {
  if (cssStatement(scan, end) === '{') return add(scan, start, end, 'type');
  return scan.source[start] === '#' ? add(scan, start, end, 'number') : end;
};
const CSS = grammar(
  BLOCK, ['(?<![:\\w(])\\/\\/[^\\r\\n]*', paint('comment')], QUOTES,
  ['@[\\w-]+|!(?:important|default)\\b', paint('keyword')],
  ['--[\\w-]+|\\$[\\w-]+', paint('property')],
  ['[.#]-?[A-Za-z_][\\w-]*|#\\d[\\da-fA-F]*', cssName],
  ['(?<![\\w-])[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:%|[a-zA-Z]+)?', paint('number')],
  ['-?[A-Za-z_][\\w-]*', cssWord],
);

// Markup: names and quotes count inside a tag only, and a script or a style is colored as what it is.
const openTag: Take = (scan, start, end) => {
  scan.tag = scan.source.slice(start, end).toLowerCase();
  if (scan.source[start - 1] === '/') scan.tag = '/';
  return add(scan, start, end, 'keyword');
};
const closeTag: Take = (scan, start, end) => {
  const { source, tag } = scan;
  scan.tag = '';
  if ((tag !== 'script' && tag !== 'style') || source[start - 1] === '/') return end;
  const stop = find(source, tag === 'script' ? /<\/script/gi : /<\/style/gi, end);
  for (const span of spansOf(source.slice(end, stop), tag === 'script' ? SCRIPT : CSS)) add(scan, span.start + end, span.end + end, span.color);
  return stop;
};
const inTag = (take: Take): Take => (scan, start, end) => scan.tag ? take(scan, start, end) : end;
const MARKUP = grammar(
  ['<!--', until('-->', 'comment')],
  ['<!\\[CDATA\\[', until(']]>', 'string')],
  ['(?<=<[/!?]?)[A-Za-z][\\w:.-]*', openTag],
  ['>', closeTag],
  ['"', inTag(until('"', 'string'))], ["'", inTag(until("'", 'string'))],
  ['&(?:[A-Za-z]\\w{1,31}|#\\w{1,8});', paint('number')],
  ['[A-Za-z_@:][\\w:.@-]*', inTag(paint('property'))],
);

// Settings: a key is what its line starts with, up to its colon or equals sign.
const lineKey: Take = (scan, start, end) => {
  const { source } = scan;
  while (isBlank(source[start]) || (source[start] === '-' && isBlank(source[start + 1]))) start++;
  add(scan, start, before(source, end) + 1, 'property');
  return end;
};
// A key inside braces.
const innerKey = (mark: string): Take => (scan, start, end) =>
  scan.source[after(scan.source, end)] === mark ? add(scan, start, end, 'property') : end;
const VALUE_START = '(?<![^\\s,[{(=])';
const VALUE_WORD: Rule = ['\\b(?:true|false|null)\\b(?=[ \\t]*(?:[,\\]}#\\r\\n]|$))', paint('keyword')];
const YAML = grammar(
  ['(?<!\\S)#[^\\r\\n]*', paint('comment')],
  ['^[ \\t]*(?:-[ \\t]+)*(?!-[ \\t])[^\\s:#"\'{}[\\],&*!|>%@`][^:\\r\\n]*(?=:(?:\\s|$))', lineKey],
  [`${VALUE_START}(?:${quoted('"')}|'[^'\\r\\n]*'?)`, quotedKey],
  ['(?<![^\\s,[{])[&*!][A-Za-z!][\\w!./:-]*', paint('type')],
  ['^(?:---|\\.\\.\\.)(?=\\s|$)', skip],
  VALUE_WORD, LONE_NUMBER,
  ['[A-Za-z_][\\w-]*', innerKey(':')],
);
const settings = (comment: string) => grammar(
  [`(?<!\\S)${comment}[^\\r\\n]*`, paint('comment')],
  ['^[ \\t]*\\[[^\\]\\r\\n]*\\]{1,2}(?=[ \\t]*(?:[#;\\r\\n]|$))', paint('type')],
  ['^[ \\t]*[^\\s=#;["\'{}\\],][^=\\r\\n]*(?==)', lineKey],
  TEXT_BLOCK, ["'''", until("'''", 'string')],
  [`${VALUE_START}(?:${quoted('"')}|'[^'\\r\\n]*'?)`, paint('string')],
  VALUE_WORD, LONE_NUMBER,
  ['[A-Za-z_][\\w-]*', innerKey('=')],
);

const DIFF = grammar(
  ['^(?:@@|diff |index |\\*\\*\\* |--- [^\\r\\n]*\\r?\\n\\+\\+\\+ |(?:---|\\+\\+\\+) (?:[ab]\\/|\\/dev\\/null))[^\\r\\n]*', paint('hunk')],
  ['^[+>][^\\r\\n]*', paint('added')],
  ['^[-<][^\\r\\n]*', paint('removed')],
);

const TOML = settings('#'), INI = settings('[#;]');
const LANGUAGES = new Map<string, { name: string; grammar: Grammar }>();
const register = (name: string, rules: Grammar, aliases: string) => {
  for (const alias of aliases.split(' ')) LANGUAGES.set(alias, { name, grammar: rules });
};
register('JavaScript', SCRIPT, 'js javascript mjs cjs node ecmascript');
register('TypeScript', SCRIPT, 'ts typescript mts cts');
register('JSX', SCRIPT, 'jsx javascriptreact');
register('TSX', SCRIPT, 'tsx typescriptreact');
register('JSON', JSON_LIKE, 'json jsonl ndjson');
register('JSONC', JSON_LIKE, 'jsonc json5');
register('Python', PYTHON, 'py python python3 py3 pyi');
register('Shell', SHELL, 'sh shell bash zsh ksh console shellscript shell-session');
register('PowerShell', POWERSHELL, 'powershell pwsh ps1 ps psm1');
register('CMD', CMD, 'cmd bat batch dos');
register('CSS', CSS, 'css');
register('SCSS', CSS, 'scss');
register('Less', CSS, 'less');
register('HTML', MARKUP, 'html htm xhtml');
register('XML', MARKUP, 'xml svg xaml xsd xsl plist');
register('Go', GO, 'go golang');
register('Rust', RUST, 'rust rs');
register('Java', JAVA, 'java');
register('C', C, 'c h');
register('C++', C, 'c++ cpp cc cxx hpp hh hxx');
register('C#', CSHARP, 'c# cs csharp');
register('SQL', SQL, 'sql mysql postgres postgresql pgsql plsql tsql sqlite');
register('YAML', YAML, 'yaml yml');
register('TOML', TOML, 'toml');
register('INI', INI, 'ini cfg conf env dotenv properties');
register('Diff', DIFF, 'diff patch udiff');

const known = (name: string) => LANGUAGES.get(name.trim().toLowerCase());

/** The colored ranges of a code block, in order and apart, or null for a language it does not know or a block too long to color. */
export function codeSpans(source: string, language: string): CodeSpan[] | null {
  const found = known(language);
  return found && source.length <= LIMIT ? spansOf(source, found.grammar) : null;
}

/** The name a code block's language is shown by. */
export const languageName = (language: string): string => known(language)?.name ?? language;
