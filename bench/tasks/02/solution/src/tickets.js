import { NotFoundError, ValidationError } from './errors.js';

export const VALID_STATUSES = ['open', 'in_progress', 'closed'];
export const VALID_PRIORITIES = ['low', 'medium', 'high'];

function normalizeComments(comments) {
  if (!Array.isArray(comments)) {
    return [];
  }
  return comments.map((comment) => ({ ...comment }));
}

function cloneTicket(ticket) {
  return {
    ...ticket,
    comments: normalizeComments(ticket.comments),
  };
}

export function createTicketService(store) {
  function createTicket({ title, description = '', priority = 'medium' } = {}) {
    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new ValidationError('工单标题不能为空');
    }
    if (typeof description !== 'string') {
      throw new ValidationError('工单描述必须为字符串');
    }
    if (!VALID_PRIORITIES.includes(priority)) {
      throw new ValidationError(`无效的优先级: ${priority}`);
    }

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
      comments: [],
    };

    data.nextId += 1;
    data.tickets.push(ticket);
    store.save(data);
    return cloneTicket(ticket);
  }

  function getTicket(id) {
    const numId = Number(id);
    const data = store.load();
    const ticket = data.tickets.find((item) => item.id === numId);
    if (!ticket) {
      throw new NotFoundError(`未找到工单 #${id}`);
    }
    return cloneTicket(ticket);
  }

  function listTickets({ status, priority } = {}) {
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      throw new ValidationError(`无效的状态过滤条件: ${status}`);
    }
    if (priority !== undefined && !VALID_PRIORITIES.includes(priority)) {
      throw new ValidationError(`无效的优先级过滤条件: ${priority}`);
    }

    const data = store.load();
    return data.tickets
      .filter((item) => (status ? item.status === status : true))
      .filter((item) => (priority ? item.priority === priority : true))
      .sort((a, b) => a.id - b.id)
      .map(cloneTicket);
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

    ticket.status = nextStatus;
    ticket.updatedAt = new Date().toISOString();
    store.save(data);
    return cloneTicket(ticket);
  }

  function addComment(ticketId, { author, body } = {}) {
    if (typeof author !== 'string' || author.trim().length === 0) {
      throw new ValidationError('评论作者不能为空');
    }
    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new ValidationError('评论内容不能为空');
    }

    const numId = Number(ticketId);
    const data = store.load();
    const ticket = data.tickets.find((item) => item.id === numId);
    if (!ticket) {
      throw new NotFoundError(`未找到工单 #${ticketId}`);
    }

    if (!Array.isArray(ticket.comments)) {
      ticket.comments = [];
    }
    const maxId = ticket.comments.reduce((max, item) => Math.max(max, Number(item.id) || 0), 0);
    const now = new Date().toISOString();
    const comment = {
      id: maxId + 1,
      author: author.trim(),
      body: body.trim(),
      createdAt: now,
    };

    ticket.comments.push(comment);
    ticket.updatedAt = now;
    store.save(data);
    return { ...comment };
  }

  return {
    createTicket,
    getTicket,
    listTickets,
    updateTicketStatus,
    addComment,
  };
}
