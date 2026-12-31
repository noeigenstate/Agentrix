// Stands in for both CLIs in tests/discussion-check.test.cjs: node stand-in.cjs <claude|codex> <folder> <the CLI's own arguments>.
// <folder>/plan.json says what each call answers, by step and model; every call leaves what it was given in <folder>/calls/.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [cli, folder, ...args] = process.argv.slice(2), prompt = fs.readFileSync(0, 'utf8');
const model = args[args.indexOf('--model') + 1];
const step = prompt.includes('Merge their claims') ? prompt.includes('Verdicts:') ? 'summary-discuss' : 'summary-alone'
  : prompt.includes('Try to disprove') ? 'reply' : 'research';
const plan = JSON.parse(fs.readFileSync(path.join(folder, 'plan.json'), 'utf8')), does = plan[`${step} ${model}`] ?? plan[step];
fs.writeFileSync(path.join(folder, 'calls', `${step}-${process.pid}.json`), JSON.stringify({ cli, step, model, args, prompt, files: fs.readdirSync('.').sort() }));

const usage = { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 5, output_tokens: 7 };
if (does === 'hang') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(folder, 'hanging.tmp'), JSON.stringify([process.pid, child.pid]));
  fs.renameSync(path.join(folder, 'hanging.tmp'), path.join(folder, `hanging-${process.pid}.json`));
  setInterval(() => {}, 1000);
} else if (does === 'crash') {
  console.error('no more credit');
  process.exitCode = 3;
} else if (cli === 'claude') {
  const { input_tokens: inputTokens, cache_read_input_tokens: cacheReadInputTokens, cache_creation_input_tokens: cacheCreationInputTokens, output_tokens: outputTokens } = usage;
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: does, usage,
    modelUsage: { [model]: { inputTokens, cacheReadInputTokens, cacheCreationInputTokens, outputTokens } } }));
} else {
  // Codex counts cached reads inside its input.
  for (const record of [{ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(does) } },
    { type: 'turn.completed', usage: { input_tokens: 145, cached_input_tokens: 40, output_tokens: 7 } }]) console.log(JSON.stringify(record));
}
