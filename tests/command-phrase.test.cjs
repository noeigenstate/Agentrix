const { test } = require('node:test');
const assert = require('node:assert/strict');
const { commandPhrase, PHRASES } = require('../electron/command-phrase.cjs');
const en = require('../electron/locales/en.json');

for (const command of [
  'mkdir -p "$TEMP/x" && cat > "$TEMP/x/brief.md"',
  'cat > brief.md', 'cat >> brief.md', 'head file > brief.md', 'tail file >> brief.md',
  'cat file 1> brief.md', 'cat file 1>> brief.md 2>&1', 'cat file &> brief.md',
  'cat <<EOF\ncontents\nEOF', "cat <<'EOF'\ncontents\nEOF", 'cat <<-EOF\ncontents\nEOF',
  'head file >out 2>/dev/null', 'tail file 2>&1 >>out', 'cat a | grep b >out',
  'head <<EOF\ncontents\nEOF', 'tail <<EOF\ncontents\nEOF',
]) test(`file output is writing: ${command.split('\n')[0]}`, () => {
  assert.deepEqual(commandPhrase(command), { phrase: '写入文件', object: '' });
});

for (const command of [
  'cat file', 'head -n 20 file', 'tail -f file', 'cat a | grep b', 'head a | grep b',
  'cat file 2>/dev/null', 'head file 2>>errors.log', 'tail file 2>&1',
  'cat file 2> /dev/null 2>&1', 'cat file 1>&2', 'cat file 2>&1 | grep b',
  'cat ">"', "head 'a>>b'", 'tail "<<EOF"', 'cat a\\>b',
]) test(`file input stays reading: ${command}`, () => {
  assert.deepEqual(commandPhrase(command), { phrase: '读取文件', object: '' });
});

test('other rule priorities and script fallback stay unchanged; the write phrase is translated', () => {
  for (const [command, phrase] of [
    ['npm test && cat >out', '运行测试'], ['git diff | cat', '查看改动'],
    ['rg needle file | head', '搜索代码'], ['grep b a | head', '搜索代码'],
    ['cat "a|b" && rg needle file', '搜索代码'],
    ['cat file && rg needle file | head', '搜索代码'],
    ['mkdir -p directory', '新建文件或目录'], ['ls > listing.txt', '查看目录'],
  ]) assert.equal(commandPhrase(command).phrase, phrase, command);
  assert.deepEqual(commandPhrase('node script.cjs'), { phrase: '运行脚本', object: 'script.cjs' });
  assert.ok(PHRASES.includes('写入文件')); assert.equal(en['写入文件'], 'Write a file');
});

for (const [command, phrase] of [
  ['grep -n "npm test" a.md', '搜索代码'],
  ['echo "run npm test later"', '运行命令'],
  ['echo npm test', '运行命令'],
  ['cat package.json | grep "npm test"', '读取文件'],
  ['npm install vitest', '安装依赖'],
  ['node script.cjs --test', '运行脚本'],
  ['node -e "console.log(\'node --test\')"', '运行脚本'],
  ["cat <<'EOF' > README.md\nnpm test\nEOF", '写入文件'],
  ['# npm test\necho done', '运行命令'],
  ['bash -lc \'grep -n "npm test" a.md\'', '搜索代码'],
  ['powershell -Command "Write-Output \'run npm test later\'"', '运行命令'],
  ['powershell -File tsc.ps1', '运行命令'],
  ['cmd /c "echo npm test"', '运行命令'],
  ['cmd /c "findstr \\"npm test\\" a.md"', '搜索代码'],
  ['echo hi > tsc', '运行命令'],
  ['grep -n "npm run build" package.json', '搜索代码'],
  ['echo "vite build && msbuild"', '运行命令'],
  ['git commit -m "fix npm run build"', '提交改动'],
  ['rg -n "eslint" src', '搜索代码'],
  ['echo "run prettier and cargo clippy"', '运行命令'],
  ['npm install eslint prettier', '安装依赖'],
  ['rg tsc src/', '搜索代码'],
  ['echo "npx tsc --noEmit"', '运行命令'],
  ['command -v tsc', '运行命令'],
  ['pip install mypy', '安装依赖'],
  ['R="node --test"; echo $R', '运行脚本'],
  ['echo $(date) npm test', '运行命令'],
]) test(`non-executed check mention stays non-check: ${command.split('\n')[0]}`, () => {
  assert.equal(commandPhrase(command).phrase, phrase);
});

for (const [command, phrase] of [
  ['cd x && npm test', '运行测试'],
  ['FOO=1 npm test', '运行测试'],
  ['NODE_ENV=production BAR="a b" npm run build', '构建项目'],
  ['npx tsc', '检查类型'],
  ['npx tsc --noEmit -p .', '检查类型'],
  ['npx eslint src', '检查代码格式'],
  ['npx vitest run', '运行测试'],
  ['node --test a b', '运行测试'],
  ['env -u AGENTRIX_BOOTSTRAP node --test a.cjs', '运行测试'],
  ['npm test | tee out.log', '运行测试'],
  ['npx tsc --noEmit 2>&1 | head -n 20', '检查类型'],
  ['npm test |& cat', '运行测试'],
  ['npm test &', '运行测试'],
  ['nohup npm run build > build.log 2>&1 &', '构建项目'],
  ['(cd x && npm test)', '运行测试'],
  ['bash -lc "npm test"', '运行测试'],
  ['bash -lc "cd x && npx tsc --noEmit"', '检查类型'],
  ['powershell -Command "npm test"', '运行测试'],
  ['"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command \'Set-Location x; npm run build\'', '构建项目'],
  ['pwsh -NoProfile -Command "& { npm run lint }"', '检查代码格式'],
  ['cmd /c "npm test"', '运行测试'],
  ['cmd /d /s /c "cd /d x && npx tsc"', '检查类型'],
  ['cmd /c ""C:\\Program Files\\nodejs\\npm.cmd" test"', '运行测试'],
  ['cargo clippy', '检查代码格式'],
  ['python -m pytest tests/', '运行测试'],
  ['.\\node_modules\\.bin\\tsc --noEmit', '检查类型'],
  ['npm run build && npm test', '运行测试'],
  ['U="env -u FOO -u BAR"\n$U node --test a.cjs 2>&1 | tail -3', '运行测试'],
  ['R="env -u FOO node --test --test-timeout=60000"; $R a.cjs', '运行测试'],
  ['$out = npm test', '运行测试'],
  ['O=$(npm test)', '运行测试'],
  ['git commit -m "fix #12" && npm test', '运行测试'],
  ["# don't stop here\nnpm test # it's quick", '运行测试'],
  ['xargs node --test < list.txt', '运行测试'],
  ['npx tsc && npm run build', '构建项目'],
]) test(`executed check command is recognized: ${command}`, () => {
  assert.equal(commandPhrase(command).phrase, phrase);
});

test('long commands stay accurate without slowing down', { timeout: 2000 }, () => {
  const repeated = 'npm test '.repeat(25000);
  assert.equal(commandPhrase(`echo "${repeated}"`).phrase, '运行命令');
  assert.equal(commandPhrase(`echo "${repeated}`).phrase, '运行命令');
  assert.equal(commandPhrase(`cat <<'EOF' > doc.md\n${'npm test\n'.repeat(20000)}EOF`).phrase, '写入文件');
  assert.equal(commandPhrase(`${'echo ok && '.repeat(10000)}npm test`).phrase, '运行测试');
  assert.equal(commandPhrase(`node --test ${'tests/a.test.cjs '.repeat(10000)}`).phrase, '运行测试');
  let nested = 'npm test';
  for (let i = 0; i < 10; i++) nested = `bash -c "${nested.replace(/["\\]/g, '\\$&')}"`;
  assert.equal(commandPhrase(nested).phrase, '运行命令');
});
