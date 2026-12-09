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
    .map((t) => {
      const commentCount = Array.isArray(t.comments) ? t.comments.length : 0;
      return (
        `<tr><td>${t.id}</td><td><a href="/tickets/${t.id}">${escapeHtml(t.title)}</a></td>` +
        `<td>${escapeHtml(t.status)}</td><td>${escapeHtml(t.priority)}</td><td>${commentCount}</td></tr>`
      );
    })
    .join('\n');

  const body =
    tickets.length === 0
      ? '<p>暂无工单</p>'
      : `<table><thead><tr><th>编号</th><th>标题</th><th>状态</th><th>优先级</th><th>评论数</th></tr></thead>` +
        `<tbody>${rows}</tbody></table>`;

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>工单列表</title></head><body><h1>工单列表</h1>${body}</body></html>`;
}

export function renderTicketDetailHtml(ticket) {
  const desc = ticket.description ? `<p>${escapeHtml(ticket.description)}</p>` : '<p>无描述</p>';
  const comments = Array.isArray(ticket.comments) ? ticket.comments : [];
  const commentsHtml =
    comments.length === 0
      ? '<p>暂无评论</p>'
      : `<ul>${comments
          .map(
            (c) =>
              `<li><strong>${escapeHtml(c.author)}</strong>: ${escapeHtml(c.body)}</li>`
          )
          .join('\n')}</ul>`;

  return (
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
    `<title>工单 #${ticket.id}</title></head><body>` +
    `<h1>#${ticket.id} ${escapeHtml(ticket.title)}</h1>` +
    `<p>状态: ${escapeHtml(ticket.status)} | 优先级: ${escapeHtml(ticket.priority)}</p>` +
    desc +
    `<h2>评论</h2>` +
    commentsHtml +
    `</body></html>`
  );
}
