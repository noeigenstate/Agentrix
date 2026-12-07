// The result list of real-roles-check.mjs: results.json and index.html in the report folder. A scene's automatic result comes from the
// app's own records and window; a person's verdict from --notes ({ "s1": { "verdict": "通过", "note": "依据……" } }) is shown beside it.
import fs from 'node:fs/promises';
import path from 'node:path';

const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
export const outcome = row => row.error || !row.checks.length ? '未完成' : row.checks.every(check => check.pass) ? '通过' : '没过';

function sceneHtml(row, note) {
  const steps = row.steps.map(step => '<li><p>' + escape(step.did) + '</p>' + (step.saw ? '<blockquote>' + escape(step.saw) + '</blockquote>' : '')
    + '<p><a href="' + escape(path.basename(step.screenshot)) + '">窗口截图</a> · <a href="' + escape(path.basename(step.record)) + '">项目记录</a></p></li>').join('');
  const checks = row.checks.map(check => '<li>' + (check.pass ? '✓ ' : '✗ ') + escape(check.name)
    + (check.detail ? '<small> · ' + escape(check.detail) + '</small>' : '') + '</li>').join('');
  return '<section><h2>' + escape(row.id + ' ' + row.title) + '：' + escape(row.result) + (note ? ' · 人工结论：' + escape(note.verdict) : '') + '</h2>'
    + '<p>预期：' + escape(row.expect) + '</p>' + (note?.note ? '<p>判断依据：' + escape(note.note) + '</p>' : '')
    + (row.error ? '<p>出错：' + escape(row.error) + '</p>' : '') + '<ol>' + steps + '</ol><ul>' + checks + '</ul>'
    + '<p><a href="' + escape(row.id) + '-memory.json">场景结束时的项目数据库</a></p></section>';
}

export async function writeReport(report) {
  for (const row of report.rows) row.result = outcome(row);
  const { dir, ...saved } = report;
  await fs.writeFile(path.join(dir, 'results.json'), JSON.stringify(saved, null, 2));
  const models = report.models ? 'Codex ' + report.models.codex + ' · Claude ' + report.models.claude : '';
  const html = '<!doctype html><meta charset="utf-8"><title>真实模型角色走查</title>'
    + '<style>body{font:15px/1.6 system-ui;margin:2rem;max-width:72rem}blockquote{white-space:pre-wrap;border-left:3px solid #ccc;margin:.5em 0;padding-left:1em}'
    + 'small{color:#666;word-break:break-all}section{border-top:1px solid #ddd;margin-top:1.5rem}</style>'
    + '<h1>真实模型角色走查</h1><p>' + escape(report.started + ' · ' + report.source + ' · ' + models) + '</p>'
    + (report.error ? '<p>整体出错：' + escape(report.error) + ' · <a href="setup-error.png">出错时的窗口</a></p>' : '')
    + '<p>自动结果只看应用的记录和窗口文字；角色用自己的话回答的内容，以人工结论为准。</p>'
    + report.rows.map(row => sceneHtml(row, report.notes?.[row.id])).join('');
  await fs.writeFile(path.join(dir, 'index.html'), html);
}
