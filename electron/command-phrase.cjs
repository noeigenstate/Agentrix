// The first CHECKS check work: they count only where they start a command that runs, never in quotes or as another command's arguments.
const CHECKS = 4, COMMAND_PHRASES = [
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\b(?:vitest|jest|pytest|mocha)\b|\b(?:cargo|go|dotnet)\s+test\b|\bnode\s+(?:-\S+\s+)*--test\b/i, '运行测试'],
  [/\b(?:npm|pnpm|yarn|bun)\s+run\s+(?:build|dist|pack)\b|\b(?:vite|webpack|cargo|dotnet|go)\s+build\b|\bmsbuild\b|\belectron-builder\b/i, '构建项目'],
  [/\b(?:eslint|prettier|ruff|flake8|stylelint)\b|\bcargo\s+clippy\b|\b(?:npm|pnpm|yarn)\s+run\s+(?:lint|format)\b/i, '检查代码格式'],
  [/\btsc\b|\b(?:npm|pnpm|yarn)\s+run\s+(?:typecheck|check)\b|\bmypy\b/i, '检查类型'],
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:install|ci|add|i)\b|\bpip3?\s+install\b|\bcargo\s+add\b/i, '安装依赖'],
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:start|dev|serve|preview)\b/i, '启动项目'],
  [/\bgit\s+status\b/i, '查看 Git 状态'],
  [/\bgit\s+(?:diff|show)\b/i, '查看改动'],
  [/\bgit\s+log\b/i, '查看提交历史'],
  [/\bgit\s+commit\b/i, '提交改动'],
  [/\bgit\s+(?:add|restore|reset|rm)\b/i, '整理暂存区'],
  [/\bgit\s+push\b/i, '推送到远程仓库'],
  [/\bgit\s+(?:pull|fetch|clone)\b/i, '拉取代码'],
  [/\bgit\s+(?:checkout|switch|branch|merge|rebase|stash|tag|cherry-pick)\b/i, '处理分支'],
  [/\bgit\s+grep\b/i, '搜索代码'],
  [/\bgit\b/i, '执行 Git 命令'],
  [/\bgh\s+\w/i, '操作 GitHub'],
  [/\b(?:rg|grep|findstr|Select-String|ag)\b/i, '搜索代码'],
  [/\b(?:cat|Get-Content|head|tail|nl)\b|\bsed\s+-n\b/i, '读取文件'],
  [/\b(?:ls|dir|Get-ChildItem|gci|tree|fd)\b|\bfind\s+[.\/~]/i, '查看目录'],
  [/\b(?:rm|del|Remove-Item|rmdir)\b/i, '删除文件'],
  [/\b(?:mkdir|New-Item)\b/i, '新建文件或目录'],
  [/\b(?:cp|mv|Copy-Item|Move-Item|Rename-Item)\b/i, '移动或复制文件'],
  [/\b(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod)\b/i, '访问网络'],
  [/\b(?:Start-Sleep|sleep)\b/i, '等待'],
];
const SCRIPT = /\b(?:node|python3?|py|deno|bun|tsx|ts-node)\s+(?:-\S+\s+)*["']?([^\s"';&|]+)/i;
// Words that may stand before a command's program; the commands a shell is given in quotes; text that is only data.
const LEAD = new RegExp(String.raw`^(?:(?:-\S+|\$?[\w:]+=\S*|\$\w+|=|[A-Z_]+|\d+\w?|!|if|then|else|do|while|until|time(?:out)?|nohup`
  + String.raw`|sudo|env|cross-env|xargs|np?x|pnpx|bunx|py(?:thon3?)?|uv|poetry|exec|dlx|run|(?:p?npm|yarn|bun)(?!\s+(?:run|test)))\s+)+`);
const SHELL = /\b(?:(?:ba|z)?sh|powershell|pwsh|cmd)\b[^\n;|&"']*?\s(?:-\w*c|-command|\/c)\s+(["'])((?:\\[^]|(?!\1)[^])*)\1/gi;
const DATA = /<<-?\s*(["']?)([\w-]+)\1([^\n]*)[^]*?(?:\n\s*\2(?=\s|$)|$)|@(["'])\r?\n[^]*?\n\4@/g;
function commandsIn(text) {
  let line = text.replace(DATA, '$3').replace(/"[^"\n]*[\\/]([\w-]+)\.(?:exe|cmd)"/g, '$1');
  for (let depth = 0; depth < 3; depth++) line = line.replace(SHELL, (_, quote, words) => `\n${words.replace(/\\(["\\])/g, '$1')}\n`);
  // A prefix kept in a variable (T="node --test"; $T a.cjs) is read where it runs. Words after a closing bracket start no command.
  const kept = Object.fromEntries([...line.matchAll(/(\w+)=["']([^"'\n]+)/g)].map(found => found.slice(1)));
  return line.replace(/\$\{\w*\}|'[^']*'?|"(?:\\[^]|[^"\\])*"?|(?:^|\s)#.*/gm, '.').replace(/[)}]/g, '\n.').split(/[;|&\n({]/)
    .map(part => part.trim().replace(/^\$(\w+)(?=\s)/, (word, name) => kept[name] ?? word).replace(LEAD, '').replace(/^\S*[\\/]/, ''));
}
const shellSyntax = text => text.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, value => ' '.repeat(value.length));
function filePhrase(syntax) {
  // Quoted/escaped operators are data. Only stdout redirection writes the read
  // command's result; stderr redirects and descriptor duplication do not.
  for (let i = 0; i < syntax.length; i++) {
    if (syntax.slice(i, i + 2) === '<<') return '写入文件';
    if (syntax[i] !== '>') continue;
    const fd = /(?:^|[\s;&|()])(\d+)$/.exec(syntax.slice(0, i))?.[1] || '1';
    if (syntax[i + 1] === '>') i++;
    if (fd === '1' && !/^&(?:\d+|-)/.test(syntax.slice(i + 1))) return '写入文件';
  }
  return '读取文件';
}
const READ_PIPE = /(?:^|&&|\|\||[;\n])\s*(?:cat|head|tail)\b(?:(?!&&)[^|;\n])*\|(?!\|)/i;
// { phrase, object }: the phrase is one of COMMAND_PHRASES (or 运行脚本 / 运行命令), the object a script or program name.
function commandPhrase(command) {
  const text = String(command || '');
  const commands = commandsIn(text);
  for (const [index, [pattern, phrase]] of COMMAND_PHRASES.entries()) if (index < CHECKS ? commands.some(words => pattern.exec(words)?.index === 0) : pattern.test(text)) {
    const syntax = phrase === '读取文件' || phrase === '搜索代码' ? shellSyntax(text) : '';
    return { phrase: phrase === '读取文件' || phrase === '搜索代码' && READ_PIPE.test(syntax) ? filePhrase(syntax) : phrase, object: '' };
  }
  const script = SCRIPT.exec(text);
  if (script) return { phrase: '运行脚本', object: script[1].split(/[\\/]/).pop() };
  const program = /^\s*(?:&\s*)?["']?([^\s"']+)/.exec(text);
  return { phrase: '运行命令', object: program ? program[1].split(/[\\/]/).pop() : '' };
}
const PHRASES = [...COMMAND_PHRASES.map(([, phrase]) => phrase), '写入文件', '运行脚本', '运行命令'];

module.exports = { commandPhrase, PHRASES };
