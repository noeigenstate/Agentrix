export function formatTicketList(tickets) {
  if (tickets.length === 0) {
    return '暂无工单';
  }
  const header = 'ID | 状态 | 优先级 | 标题';
  const rows = tickets.map((t) => `#${t.id} | ${t.status} | ${t.priority} | ${t.title}`);
  return [header, ...rows].join('\n');
}

export function formatTicketDetail(ticket) {
  const lines = [
    `工单 #${ticket.id}`,
    `标题: ${ticket.title}`,
    `状态: ${ticket.status}`,
    `优先级: ${ticket.priority}`,
    `描述: ${ticket.description || '无'}`,
    `创建时间: ${ticket.createdAt}`,
    `更新时间: ${ticket.updatedAt}`,
  ];
  return lines.join('\n');
}
