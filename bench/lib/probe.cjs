// The owner's wait (--probe): three short fixed questions put to the owner's conversation while the work goes on, to the Researcher of two positions
// or to the one lead of a team. They ask for lines of the project's package.json that no task changes, so an answer can be checked and the work stays the same.
const fs = require('node:fs');
const path = require('node:path');

// A question is put once a turn of the work has run this long, and the next one this long after the last answer.
const TURN_MS = 5000, GAP_MS = 15000;
const FIELDS = [['name', json => json.name], ['scripts.test', json => json.scripts?.test], ['version', json => json.version]];
const MARKS = ['答一', '答二', '答三'];
const isAnswer = text => /答[一二三]\s*[:：]/.test(text);

function loadQuestions({ starter }) {
  const json = JSON.parse(fs.readFileSync(path.join(starter, 'package.json'), 'utf8'));
  return FIELDS.map(([field, read], index) => {
    const expected = read(json);
    if (typeof expected !== 'string' || !expected) throw new Error('题目的 package.json 里没有 ' + field + '，--probe 没法提问：' + starter);
    return { mark: MARKS[index], expected,
      text: '顺便问一句，手上的任务照常做：项目根目录 package.json 里的 ' + field + ' 现在写的是什么？只用一句话回答，以“' + MARKS[index] + '：”开头。' };
  });
}

// The first message written after the question that carries its mark.
const answerTo = (rec, { mark, pane, sentAt }) => rec.said.find(item => item.terminalId === pane && item.firstAt >= sentAt
  && item.text.replace(/\s+(?=[:：])/g, '').match(new RegExp(mark + '[:：]')));

// Puts the next question if it is due. The look and the sending are one step in the window, so the turn it is put into still runs; the record of
// the question stays there with the conversation's, and the send is not waited for: a CLI may take it only when its turn is over.
async function askNext(page, positions, questions, rec, id) {
  const next = questions[rec.questions.length], last = rec.questions.at(-1);
  if (!next) return;
  if (last && !last.refused) {
    const answer = answerTo(rec, last);
    if (!answer || Date.now() - answer.lastAt < GAP_MS) return;
  }
  await page.evaluate(async ({ work, ask, id, mark, text, turnMs }) => {
    const { nativeSession } = window.agentrix, { turns, questions } = window.agentrixBench;
    const working = () => turns.findLast(turn => turn.completedAt === null && (!work || turn.terminalId === work));
    const turn = working(), pane = ask ?? turn?.terminalId;
    if (!turn || Date.now() - turn.startedAt < turnMs) return;
    const session = (await nativeSession.snapshot(pane))?.value?.runtimeSessionId;
    if (!session || working() !== turn) return;
    const question = { mark, pane, sentAt: Date.now(), work: { terminalId: turn.terminalId, startedAt: turn.startedAt }, refused: null };
    questions.push(question);
    const settle = reply => { if (!reply?.ok || reply.value?.status === 'rejected') question.refused = String(reply?.error ?? reply?.value?.reason ?? '没有收下'); };
    nativeSession.send(pane, session, id, text).then(settle, error => settle({ error: error.message }));
  }, { work: positions?.manager, ask: positions?.researcher, id, mark: next.mark, text: next.text, turnMs: TURN_MS });
}

// Whether the turn of the work a question was put beside went on untouched: it completed, the answer was not written in it, and the question
// brought the manager no letter. Null while that turn has no end.
function untouched(rec, asked, answer) {
  const turnAt = (terminalId, at) => rec.turns.find(turn => turn.terminalId === terminalId && turn.startedAt <= at && at <= (turn.completedAt ?? Infinity));
  const work = rec.turns.find(turn => turn.terminalId === asked.work.terminalId && turn.startedAt === asked.work.startedAt);
  if (!work?.completedAt) return null;
  const answering = answer && turnAt(asked.pane, answer.firstAt), until = answering?.completedAt ?? Infinity;
  const letters = rec.letters.filter(letter => letter.from === 'researcher' && letter.at >= asked.sentAt && letter.at <= until);
  return work.status === 'completed' && answering !== work && !letters.length;
}

// One entry a question in results.json's probes, also for one the work left no time for.
function probeReport(rec, questions) {
  return questions.map(({ mark, text, expected }) => {
    const asked = rec.questions.find(item => item.mark === mark);
    if (!asked) return { question: text, asked: false };
    const answer = answerTo(rec, asked);
    return { question: text, asked: true, sentAt: asked.sentAt, refused: asked.refused, firstWordMs: answer ? answer.firstAt - asked.sentAt : null,
      lastWordMs: answer ? answer.lastAt - asked.sentAt : null, answer: answer?.text ?? null, correct: answer ? answer.text.includes(expected) : null,
      untouched: untouched(rec, asked, answer) };
  });
}

module.exports = { loadQuestions, askNext, probeReport, isAnswer };
