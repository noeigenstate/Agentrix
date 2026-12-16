export function formatTicketList(tickets) {
  if (tickets.length === 0) {
    return '暂无工单';
  }
  const header = 'ID | 状态 | 优先级 | 评论数 | 标题';
  const rows = tickets.map((t) => {
    const commentCount = Array.isArray(t.comments) ? t.comments.length : 0;
    return `#${t.id} | ${t.status} | ${t.priority} | ${commentCount} | ${t.title}`;
  });
  return [header, ...rows].join('\n');
}

export function formatTicketDetail(ticket) {
  const comments = Array.isArray(ticket.comments) ? ticket.comments : [];
  const lines = [
    `工单 #${ticket.id}`,
    `标题: ${ticket.title}`,
    `状态: ${ticket.status}`,
    `优先级: ${ticket.priority}`,
    `描述: ${ticket.description || '无'}`,
    `创建时间: ${ticket.createdAt}`,
    `更新时间: ${ticket.updatedAt}`,
    '评论:',
  ];
  if (comments.length === 0) {
    lines.push('  暂无评论');
  } else {
    for (const c of comments) {
      lines.push(`  #${c.id} ${c.author}: ${c.body}`);
    }
  }
  return lines.join('\n');
}
