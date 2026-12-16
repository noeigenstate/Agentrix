import { NotFoundError, ValidationError } from './errors.js';

export const VALID_STATUSES = ['open', 'in_progress', 'closed'];
export const VALID_PRIORITIES = ['low', 'medium', 'high'];

const ALLOWED_TRANSITIONS = {
  open: new Set(['in_progress', 'closed']),
  in_progress: new Set(['open', 'closed']),
  closed: new Set(['open']),
};

function normalizeTicket(ticket) {
  const closedAt =
    ticket.status === 'closed' ? ticket.closedAt || ticket.updatedAt : ticket.closedAt ?? null;
  const statusHistory = Array.isArray(ticket.statusHistory)
    ? ticket.statusHistory.map((entry) => ({ ...entry }))
    : [];
  return { ...ticket, closedAt, statusHistory };
}

function validateCreateInput({ title, description, priority }) {
  if (typeof title !== 'string' || title.trim().length === 0) {
    throw new ValidationError('工单标题不能为空');
  }
  if (typeof description !== 'string') {
    throw new ValidationError('工单描述必须为字符串');
  }
  if (!VALID_PRIORITIES.includes(priority)) {
    throw new ValidationError(`无效的优先级: ${priority}`);
  }
}

export function createTicketService(store) {
  function createTicket({ title, description = '', priority = 'medium' } = {}) {
    validateCreateInput({ title, description, priority });
    const data = store.load();
    const now = new Date().toISOString();
    const ticket = {
      id: data.nextId,
      title: title.trim(),
      description: description.trim(),
      priority,
      status: 'open',
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      statusHistory: [],
    };
    data.nextId += 1;
    data.tickets.push(ticket);
    store.save(data);
    return normalizeTicket(ticket);
  }

  function getTicket(id) {
    const numId = Number(id);
    const ticket = store.load().tickets.find((item) => item.id === numId);
    if (!ticket) {
      throw new NotFoundError(`未找到工单 #${id}`);
    }
    return normalizeTicket(ticket);
  }

  function listTickets({ status, priority } = {}) {
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      throw new ValidationError(`无效的状态过滤条件: ${status}`);
    }
    if (priority !== undefined && !VALID_PRIORITIES.includes(priority)) {
      throw new ValidationError(`无效的优先级过滤条件: ${priority}`);
    }
    return store
      .load()
      .tickets.filter((item) => (status ? item.status === status : true))
      .filter((item) => (priority ? item.priority === priority : true))
      .sort((a, b) => a.id - b.id)
      .map(normalizeTicket);
  }

  function updateTicketStatus(id, nextStatus) {
    if (!VALID_STATUSES.includes(nextStatus)) {
      throw new ValidationError(`无效的状态: ${nextStatus}`);
    }
    const numId = Number(id);
    const data = store.load();
    const ticket = data.tickets.find((item) => item.id === numId);
    if (!ticket) {
      throw new NotFoundError(`未找到工单 #${id}`);
    }
    const prevStatus = ticket.status;
    if (!ALLOWED_TRANSITIONS[prevStatus]?.has(nextStatus)) {
      throw new ValidationError(`不允许从 ${prevStatus} 流转到 ${nextStatus}`);
    }
    const now = new Date().toISOString();
    const history = Array.isArray(ticket.statusHistory) ? ticket.statusHistory : [];
    history.push({ from: prevStatus, to: nextStatus, at: now });
    ticket.status = nextStatus;
    ticket.updatedAt = now;
    ticket.closedAt = nextStatus === 'closed' ? now : null;
    ticket.statusHistory = history;
    store.save(data);
    return normalizeTicket(ticket);
  }

  return { createTicket, getTicket, listTickets, updateTicketStatus };
}
