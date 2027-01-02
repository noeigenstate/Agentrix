// One benchmark task as bench/tasks/<id>/ lays it out: starter/ is the project the solver gets, prompt.md the one message it
// is sent, hidden/ the acceptance tests copied in only for grading, grade.json how to run them, solution/ the reference
// answer that never reaches the solver.
const fs = require('node:fs');
const path = require('node:path');

const TASK_ID = /^[\w.-]{1,80}$/;
// How long a run waits for the solver when grade.json gives no runTimeoutSec.
const RUN_TIMEOUT_SEC = 3600;

function isDirectory(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

function readGrade(file) {
  let grade;
  try { grade = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { throw new Error('读不了 ' + file + '：' + error.message); }
  if (typeof grade?.command !== 'string' || !grade.command.trim()) throw new Error(file + ' 缺少 command');
  if (!Number.isFinite(grade.timeoutSec) || grade.timeoutSec <= 0) throw new Error(file + ' 的 timeoutSec 必须是正数');
  const runTimeoutSec = grade.runTimeoutSec ?? RUN_TIMEOUT_SEC;
  if (!Number.isFinite(runTimeoutSec) || runTimeoutSec <= 0) throw new Error(file + ' 的 runTimeoutSec 必须是正数');
  if (grade.time !== undefined && typeof grade.time !== 'boolean') throw new Error(file + ' 的 time 只能是 true 或 false');
  // time: false is a task whose limit is its point: its runs are compared on points only.
  return { command: grade.command, timeoutSec: grade.timeoutSec, runTimeoutSec, ...(grade.time === false && { time: false }) };
}

// The task's files, checked before anything starts so a run never stops half way on a missing part.
function loadTask(tasksRoot, id) {
  if (!TASK_ID.test(id)) throw new Error('题号只能包含字母、数字、点、下划线和连字符：' + id);
  const dir = path.join(tasksRoot, id);
  if (!isDirectory(dir)) throw new Error('找不到题目目录 ' + dir);
  const task = { id, dir, starter: path.join(dir, 'starter'), hidden: path.join(dir, 'hidden'), solution: path.join(dir, 'solution') };
  for (const part of ['starter', 'hidden']) if (!isDirectory(task[part])) throw new Error('题目缺少 ' + part + '/：' + dir);
  task.prompt = fs.readFileSync(path.join(dir, 'prompt.md'), 'utf8');
  if (!task.prompt.trim()) throw new Error('prompt.md 是空的：' + dir);
  task.grade = readGrade(path.join(dir, 'grade.json'));
  return task;
}

module.exports = { loadTask, readGrade, isDirectory, RUN_TIMEOUT_SEC };
