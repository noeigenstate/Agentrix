// A multi-<CLI> run (bench/run.cjs --own-agents): the solo lead asked to work with its CLI's own sub-agents. Whether the app
// lets it is the app's own rule (ownAgentsOff): a role never, a lead only while the mode file the app writes beside the
// session's bootstrap says native. The usage of those sub-agents comes from the dashboard records the app keeps for them.
const fs = require('node:fs');
const path = require('node:path');
const { ownAgentsOff, sessionMode } = require('../../electron/features/agent-projection/own-agents.cjs');
const { adapterOf } = require('../../electron/features/cli-adapters/registry.cjs');

// The one sentence appended to the task's prompt, the same for every CLI.
const OWN_AGENTS_ASK = '请使用你自带的多代理（子代理）能力并行完成这项任务。';
const UNREAD = '未取到';
const MODE_SUFFIX = '.mode.env';

const ownAgentsPrompt = prompt => prompt.replace(/\s+$/, '') + '\n\n' + OWN_AGENTS_ASK;

// The lead of a run with its own sub-agents: a CLI whose lead takes ultracode (Claude) runs with it on.
const ownAgentsLead = lead => adapterOf(lead.agent)?.manifest.models.ultracodeLead === true ? { ...lead, ultracode: true } : lead;

const listDir = dir => { try { return fs.readdirSync(dir); } catch { return []; } };

// The bootstrap files of the pane's sessions that have a mode file: <runtime-*>/<terminal>.json and <terminal>-<session>.json.
function sessionBootstraps(profile, terminalId) {
  const mine = name => name.endsWith('.json' + MODE_SUFFIX) && (name === terminalId + '.json' + MODE_SUFFIX || name.startsWith(terminalId + '-'));
  return listDir(profile).filter(name => name.startsWith('runtime-')).flatMap(dir => listDir(path.join(profile, dir))
    .filter(mine).map(name => path.join(profile, dir, name.slice(0, -MODE_SUFFIX.length))));
}

// The app's verdict on the lead's own sub-agents. Before its session starts there is no mode file, and the rule reads the
// project's mode, which the app writes into that file when the session starts.
function ownAgentsCheck(profile, terminalId, conductor) {
  const files = sessionBootstraps(profile, terminalId);
  if (!files.length) {
    return { by: '项目模式（会话还没启动）', off: ownAgentsOff({ owner: 'gui', sessionMode: () => conductor ? 'conductor' : 'native' }), sessions: [] };
  }
  const sessions = files.map(file => ({ file, mode: sessionMode(file), off: ownAgentsOff({ owner: 'gui', bootstrapFile: file }) }));
  return { by: '会话模式文件', off: sessions.some(item => item.off), sessions };
}

// How many own sub-agents the lead ran and their tokens. The app writes their records only for a CLI whose sub-agents it
// observes (its adapter's nativePolicy.observeSubagents: Claude Code); for another CLI it keeps none, so every value is
// 未取到, never a 0 that was not measured.
function ownAgentsUsage(agent, subagents) {
  if (!adapterOf(agent)?.nativePolicy?.observeSubagents) {
    return { recorded: false, runs: UNREAD, inputTokens: UNREAD, cachedTokens: UNREAD, outputTokens: UNREAD };
  }
  const sum = key => !subagents.length || subagents.some(run => run[key] !== null) ? subagents.reduce((total, run) => total + (run[key] ?? 0), 0) : UNREAD;
  return { recorded: true, runs: subagents.length, inputTokens: sum('inputTokens'), cachedTokens: sum('cachedTokens'), outputTokens: sum('outputTokens'),
    unreportedRuns: subagents.filter(run => ['inputTokens', 'cachedTokens', 'outputTokens'].some(key => run[key] === null)).length };
}

module.exports = { OWN_AGENTS_ASK, ownAgentsPrompt, ownAgentsLead, ownAgentsCheck, ownAgentsUsage };
