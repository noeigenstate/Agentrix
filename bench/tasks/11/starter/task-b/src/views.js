export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderTicketListHtml(tickets) {
  const rows = tickets
    .map(
      (t) =>
        `<tr><td>${t.id}</td><td><a href="/tickets/${t.id}">${escapeHtml(t.title)}</a></td>` +
        `<td>${escapeHtml(t.status)}</td><td>${escapeHtml(t.priority)}</td></tr>`
    )
    .join('\n');

  const body =
    tickets.length === 0
      ? '<p>暂无工单</p>'
      : `<table><thead><tr><th>编号</th><th>标题</th><th>状态</th><th>优先级</th></tr></thead>` +
        `<tbody>${rows}</tbody></table>`;

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>工单列表</title></head><body><h1>工单列表</h1>${body}</body></html>`;
}

export function renderTicketDetailHtml(ticket) {
  const desc = ticket.description ? `<p>${escapeHtml(ticket.description)}</p>` : '<p>无描述</p>';
  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<title>工单 #${ticket.id}</title></head><body>` +
    `<h1>#${ticket.id} ${escapeHtml(ticket.title)}</h1>` +
    `<p>状态: ${escapeHtml(ticket.status)} | 优先级: ${escapeHtml(ticket.priority)}</p>` +
    desc +
    `</body></html>`
  );
}
