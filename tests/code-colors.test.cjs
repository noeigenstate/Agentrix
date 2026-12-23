const { test } = require('node:test');
const assert = require('node:assert/strict');
const { codeSpans, languageName } = require('../src/features/reading/code-colors.ts');

const LANGUAGES = ('js ts jsx tsx json jsonc python sh bash powershell cmd css scss html xml go rust java c c++ c# sql yaml toml ini diff patch').split(' ');

function colored(source, language) {
  const spans = codeSpans(source, language);
  let end = 0;
  for (const span of spans) {
    assert.ok(span.start >= end && span.end > span.start && span.end <= source.length, `${language}: ${JSON.stringify(span)} in ${source.slice(0, 80)}`);
    end = span.end;
  }
  return spans.map(span => `${span.color}:${source.slice(span.start, span.end)}`);
}

function shows(language, source, expected, absent = []) {
  const found = colored(source, language);
  for (const entry of expected) assert.ok(found.includes(entry), `${language}: no ${entry} in ${JSON.stringify(found)}`);
  for (const entry of absent) assert.ok(!found.includes(entry), `${language}: unexpected ${entry} in ${JSON.stringify(found)}`);
}

const SAMPLES = {
  js: ['// hi\nconst n = 0xff; obj.name = run(`a ${b({ c: 1 })} z`); x = s.replace(/[\'"/]/g, "") / 2; a.delete(1)',
    ['comment:// hi', 'keyword:const', 'number:0xff', 'property:name', 'function:run', 'string:`a ', 'property:c', 'number:1', 'string: z`',
      'string:/[\'"/]/g', 'string:""', 'number:2', 'function:delete']],
  tsx: ['type P = { id: string }; const a = <div className="x" id={1}>Don\'t</div>; return <Card />; new Map<string>()',
    ['keyword:type', 'type:P', 'property:id', 'type:string', 'keyword:div', 'property:className', 'string:"x"', 'type:Card', 'type:Map']],
  json: ['{ "a" : "b", "n": -1.5e3, "t": true }', ['property:"a"', 'string:"b"', 'number:1.5e3', 'keyword:true']],
  jsonc: ['{ // note\n "a": null }', ['comment:// note', 'property:"a"', 'keyword:null']],
  python: ['@app.get("/x")\nclass A(Base):\n  """Doc\n\n  it\'s"""\n  def go(self): # no\n    return f"{x}" + str(1)',
    ['function:@app.get', 'type:A', 'type:Base', 'string:"""Doc\n\n  it\'s"""', 'function:go', 'comment:# no', 'string:f"{x}"', 'type:str']],
  sh: ['# hi\nFOO=1 && npm run build --force | grep "a\nb" $HOME\nfor f in *.js; do\n  echo done \\\n  more\ndone',
    ['comment:# hi', 'property:FOO', 'number:1', 'function:npm', 'property:--force', 'function:grep', 'string:"a\nb"', 'property:$HOME',
      'keyword:for', 'keyword:in', 'function:echo', 'keyword:done'], ['function:run', 'function:more']],
  powershell: ['<# a\nb #>\nGet-ChildItem -Path "a`"b" | Where-Object { $_.Name -eq \'x\' }',
    ['comment:<# a\nb #>', 'function:Get-ChildItem', 'property:-Path', 'string:"a`"b"', 'property:$_', 'property:Name', 'keyword:-eq', "string:'x'"]],
  cmd: ['@echo off\r\nREM hi\r\nset A=%PATH%\r\n:end\r\nxcopy /s "a b"',
    ['keyword:echo', 'comment:REM hi', 'keyword:set', 'property:A', 'property:%PATH%', 'type::end', 'function:xcopy', 'property:/s', 'string:"a b"']],
  css: ['/* c */ a:hover, .box { color: #fff; width: calc(10px + 5%) !important; --gap: 2px }\n@media (min-width: 9px) { p { margin:0 } }',
    ['comment:/* c */', 'keyword:a', 'type:.box', 'property:color', 'number:#fff', 'function:calc', 'number:10px', 'number:5%', 'keyword:!important',
      'property:--gap', 'keyword:@media', 'property:min-width', 'keyword:p', 'property:margin']],
  html: ['<!-- c --><p class="a">Don\'t "quote" class</p><script>const a = 1</script><style>b { top: 0 }</style>',
    ['comment:<!-- c -->', 'keyword:p', 'property:class', 'string:"a"', 'keyword:const', 'number:1', 'property:top', 'keyword:style'],
    ['string:"quote"']],
  xml: ['<?xml version="1.0"?><a:b x=\'1\'><![CDATA[<i>]]>&amp;</a:b>', ['keyword:xml', 'keyword:a:b', "string:'1'", 'string:<![CDATA[<i>]]>', 'number:&amp;']],
  go: ['func (s *Srv) Run() error { x := `a\nb`; fmt.Println(\'c\', 1) }',
    ['keyword:func', 'type:Srv', 'function:Run', 'type:error', 'string:`a\nb`', 'function:Println', "string:'c'"]],
  rust: ['fn f<\'a>(x: &\'a str) -> Vec<u8> { println!("{}", r#"a"b"#); let c = \'x\'; 0..10 }',
    ['keyword:fn', 'function:f', "type:'a", 'type:str', 'type:Vec', 'function:println', 'string:r#"a"b"#', "string:'x'", 'number:0', 'number:10']],
  java: ['@Override public class A extends B { String s = """\n a "b"\n"""; int n = 10L; }',
    ['function:@Override', 'keyword:class', 'type:A', 'type:String', 'string:"""\n a "b"\n"""', 'type:int', 'number:10L']],
  c: ['#include <stdio.h>\nint main(void) { p->next = 1\'000; return MAX; }',
    ['keyword:#include', 'string:<stdio.h>', 'type:int', 'function:main', 'property:next', "number:1'000", 'keyword:return']],
  'c++': ['auto s = R"x(a )" b)x"; std::vector<int> v;', ['keyword:auto', 'string:R"x(a )" b)x"', 'type:int']],
  'c#': ['var p = @"C:\\"; string q = $"{a}"; Console.WriteLine(p);', ['keyword:var', 'string:@"C:\\"', 'string:$"{a}"', 'function:WriteLine']],
  sql: ["SELECT u.id, count(*) FROM users u WHERE name = 'it''s' -- end", ['keyword:SELECT', 'property:id', 'function:count', "string:'it'", 'comment:-- end']],
  yaml: ['# c\non:\n  - name: don\'t # n\n    url: http://x.y\n    ok: true\n    v: 1.2.3\n    "k": \'s\'\n    m: { a: 1 }',
    ['comment:# c', 'property:on', 'property:name', 'comment:# n', 'property:url', 'keyword:true', 'property:"k"', "string:'s'", 'property:a', 'number:1'],
    ['number:1.2']],
  toml: ['[a.b] # c\nkey = "v"\nn = 3\nt = { x = true }', ['type:[a.b]', 'comment:# c', 'property:key', 'string:"v"', 'number:3', 'property:x']],
  ini: ['; c\n[main]\nname=it\'s\nport = 80', ['comment:; c', 'type:[main]', 'property:name', 'property:port', 'number:80']],
  diff: ['diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n same\n-old\n+new',
    ['hunk:diff --git a/x b/x', 'hunk:--- a/x\n+++ b/x', 'hunk:@@ -1 +1 @@', 'removed:-old', 'added:+new']],
};

for (const [language, [source, expected, absent]] of Object.entries(SAMPLES)) {
  test(`${language} code is colored by meaning, and every unfinished start of it is safe`, () => {
    shows(language, source, expected, absent);
    for (let length = 0; length < source.length; length++) colored(source.slice(0, length), language);
  });
}

test('an unfinished string, comment or template leaves the code after it alone', () => {
  for (const language of ['js', 'java', 'go', 'c', 'c#', 'rust']) shows(language, 'x = "open\nreturn 1', ['string:"open', 'keyword:return']);
  for (const quote of ['"', "'"]) shows('sh', `echo ${quote}open\nexit 1`, [`string:${quote}open`, 'keyword:exit']);
  shows('js', '/* open\nstill\n\nreturn 1', ['comment:/* open\nstill', 'keyword:return']);
  shows('js', 'a = `open ${b}\nstill\n\nreturn 1', ['string:`open ', 'string:\nstill', 'keyword:return']);
  shows('python', '"""open\nstill\r\n\r\nreturn 1', ['string:"""open\nstill', 'keyword:return']);
  shows('html', '<!-- open\n\n<p title="open\n<b>', ['comment:<!-- open', 'keyword:p', 'string:"open', 'keyword:b']);
  shows('js', 'a = b / c; d = /[open; return "s"', ['string:"s"', 'keyword:return']);
});

test('aliases and letter case name one language; anything else is left alone', () => {
  const names = { ts: 'TypeScript', JS: 'JavaScript', py: 'Python', sh: 'Shell', Bash: 'Shell', ps1: 'PowerShell', yml: 'YAML', 'C++': 'C++', cs: 'C#',
    golang: 'Go', RS: 'Rust', patch: 'Diff', constructor: 'constructor', Mermaid: 'Mermaid', '': '' };
  for (const [alias, name] of Object.entries(names)) assert.equal(languageName(alias), name);
  assert.deepEqual(codeSpans('let a = 1', 'TypeScript'), codeSpans('let a = 1', 'ts'));
  for (const unknown of ['', 'mermaid', 'constructor']) assert.equal(codeSpans('let a = 1', unknown), null);
  for (const language of LANGUAGES) assert.deepEqual(codeSpans('', language), []);
  assert.ok(codeSpans(' '.repeat(40000), 'js'));
  assert.equal(codeSpans(' '.repeat(40001), 'js'), null);
});

test('no text makes coloring slow', () => {
  const pieces = ['a', ' ', '\n', '1', '"', "'", '`', '\\', '/', '(/[', '/*', '<!--', '`${', '${', '{', '}', '#', '- ', '-', '=', ':', '[', '<', '<a ', '%', '$', '$ {',
    '"""\n\n', '/*\n\n', '`\n\n', '`\\`', '"\\', 'R"a(', 'r#"', '@"', '<#', "'\n", '"\n', '\na:', 'a: ', 'a=', '\n  -', '#include <', '\n--- ', '<script>', '1.', 'in '];
  const slowest = { time: 0 };
  for (const language of LANGUAGES) {
    const text = SAMPLES[language]?.[0];
    for (const piece of text ? [...pieces, `${text}\n`] : pieces) {
      for (const source of [piece.repeat(40000).slice(0, 40000), `a${piece.repeat(40000)}`.slice(0, 39999) + '!']) {
        // The best of a few runs is the module's own time; a busy machine only adds to it.
        let time = Infinity;
        for (let run = 0; run < 6 && time > 15; run++) {
          const start = performance.now();
          codeSpans(source, language);
          time = Math.min(time, performance.now() - start);
        }
        if (time > slowest.time) Object.assign(slowest, { time, language, piece });
      }
    }
  }
  assert.ok(slowest.time < 60, JSON.stringify(slowest));
});
