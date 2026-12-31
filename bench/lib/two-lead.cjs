// A two-lead run (bench/run.cjs <task> two-lead): the project's lead is split into Researcher and Engineering Manager through the app's own bridge,
// the task goes to the Researcher, and the run is over once the manager's report on it was told to the owner.
const { leadMismatch } = require('./profile.cjs');
const { programText } = require('./program.cjs');
const { isAnswer } = require('./probe.cjs');

const START_MS = 120 * 1000;
const NAMES = { researcher: '研究员', manager: '工程经理' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// The project's pane of each position with its conversation's state, or null while the project is not split.
async function positionPanes(page, projectId) {
  return page.evaluate(async id => {
    const project = (await window.agentrix.getState()).value.projects.find(item => item.id === id);
    if (!project?.positions) return null;
    return Promise.all(Object.entries(project.positions).map(async ([position, terminalId]) => {
      const pane = project.terminals.find(item => item.id === terminalId), shown = await window.agentrix.nativeSession.snapshot(terminalId);
      return { position, terminalId, error: pane?.error ?? null, state: shown?.value?.state ?? null };
    }));
  }, projectId);
}

// Splits the lead and waits until both conversations are open. Nothing is sent to either.
async function splitLead(page, { projectId }, { program, lead, limitMs = START_MS, wait = pause }) {
  if (!await page.evaluate(() => typeof window.agentrix.leadPositions?.split === 'function')) {
    throw new Error('这个软件没有研究员和工程经理两个岗位，two-lead 跑不了：' + programText(program));
  }
  const split = await page.evaluate(id => window.agentrix.leadPositions.split(id), projectId);
  if (!split?.ok) throw new Error('没能分成研究员和工程经理：' + (split?.reason ?? JSON.stringify(split)));
  const end = Date.now() + limitMs;
  let panes;
  for (;;) {
    panes = await positionPanes(page, projectId);
    const failed = panes?.find(pane => pane.error);
    if (failed) throw new Error(NAMES[failed.position] + '没有启动成功：' + failed.error);
    if (panes?.every(pane => ['idle', 'ready'].includes(pane.state))) break;
    if (Date.now() >= end) {
      throw new Error('分成两个岗位后 ' + limitMs / 1000 + ' 秒内没有都准备好：'
        + (panes?.map(pane => NAMES[pane.position] + ' ' + (pane.state ?? '没有对话')).join('，') ?? '项目还是一个总指挥'));
    }
    await wait(1000);
  }
  const positions = Object.fromEntries(panes.map(pane => [pane.position, pane.terminalId]));
  const seats = await page.evaluate(([id, terminalId]) => window.agentrix.refreshRouting(id, terminalId, 'manual'), [projectId, positions.researcher]);
  const researcher = { seat: seats?.lead ?? null, ...seats?.effective?.[seats.lead] }, off = leadMismatch(researcher, lead);
  if (off.length) throw new Error('研究员的模型和总指挥不同：' + off.join('；'));
  return { positions, researcher };
}

// The recorded turns and messages of one pane, in the form usage.cjs reads a lead's.
const ofPane = (rec, terminalId) => ({ turns: rec.turns.filter(turn => turn.terminalId === terminalId),
  messages: [...new Set(rec.said.filter(item => item.terminalId === terminalId).map(item => item.itemId.replace(/:\d+$/, '')))] });

// Why a run at rest did not come to its end, or null: each task handed over needs a report as its last letter (advice aside), and the
// Researcher something written to the owner after the last of them that is not the answer to a question of --probe.
function notTold(rec, { researcher }) {
  const tasks = rec.letters.filter(letter => letter.kind === 'task');
  if (!tasks.length) return '研究员没有把任务交给工程经理，两个岗位就都停下了';
  const last = tasks.map(({ task }) => rec.letters.filter(({ kind, task: about }) => kind !== 'word' && (about === task || kind === 'report' && about == null))
    .sort((a, b) => a.at - b.at).at(-1));
  const open = last.findIndex(letter => letter.kind !== 'report');
  if (open >= 0) return '任务 ' + tasks[open].task + '“' + tasks[open].title + '”没有报告，两个岗位就都停下了（最后一封信：' + last[open].kind + '）';
  const reported = Math.max(...last.map(letter => letter.at));
  if (rec.said.some(item => item.terminalId === researcher && item.firstAt > reported && !isAnswer(item.text))) return null;
  return '工程经理报告了，研究员没有转达给主人';
}

// What results.json's twoLead says besides the panes: the time until the first task was handed over, the letters by direction and kind, and the turns.
function figures(rec, positions, sentAt) {
  const first = Math.min(...rec.letters.filter(letter => letter.kind === 'task').map(letter => letter.at)), kinds = {};
  for (const { kind } of rec.letters) kinds[kind] = (kinds[kind] ?? 0) + 1;
  const from = position => rec.letters.filter(letter => letter.from === position).length;
  return { handOverMs: Number.isFinite(first) ? first - sentAt : null, letters: { total: rec.letters.length, toManager: from('researcher'), toResearcher: from('manager'), kinds },
    turns: Object.fromEntries(Object.entries(positions).map(([position, id]) => [position, ofPane(rec, id).turns.length])) };
}

module.exports = { splitLead, ofPane, notTold, figures };
