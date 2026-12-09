import { NotFoundError, ValidationError } from './errors.js';

export const VALID_STATUSES = ['open', 'in_progress', 'closed'];
export const VALID_PRIORITIES = ['low', 'medium', 'high'];

function cloneTicket(ticket) {
  return { ...ticket };
}

export function createTicketService(store) {
  async function createTicket({ title, description = '', priority = 'medium' } = {}) {
    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new ValidationError('工单标题不能为空');
    }
    if (typeof description !== 'string') {
      throw new ValidationError('工单描述必须为字符串');
    }
    if (!VALID_PRIORITIES.includes(priority)) {
      throw new ValidationError(`无效的优先级: ${priority}`);
    }

    const data = await store.load();
    const now = new Date().toISOString();
    const ticket = {
      id: data.nextId,
      title: title.trim(),
      description: description.trim(),
      priority,
      status: 'open',
      createdAt: now,
      updatedAt: now,
    };

    data.nextId += 1;
    data.tickets.push(ticket);
    await store.save(data);
    return cloneTicket(ticket);
  }

  async function getTicket(id) {
    const numId = Number(id);
    const data = await store.load();
    const ticket = data.tickets.find((item) => item.id === numId);
    if (!ticket) {
      throw new NotFoundError(`未找到工单 #${id}`);
    }
    return cloneTicket(ticket);
  }

  async function listTickets({ status, priority } = {}) {
    if (status !== undefined && !VALID_STATUSES.includes(status)) {
      throw new ValidationError(`无效的状态过滤条件: ${status}`);
    }
    if (priority !== undefined && !VALID_PRIORITIES.includes(priority)) {
      throw new ValidationError(`无效的优先级过滤条件: ${priority}`);
    }

    const data = await store.load();
    return data.tickets
      .filter((item) => (status ? item.status === status : true))
      .filter((item) => (priority ? item.priority === priority : true))
      .sort((a, b) => a.id - b.id)
      .map(cloneTicket);
  }

  async function updateTicketStatus(id, nextStatus) {
    if (!VALID_STATUSES.includes(nextStatus)) {
      throw new ValidationError(`无效的状态: ${nextStatus}`);
    }

    const numId = Number(id);
    const data = await store.load();
    const ticket = data.tickets.find((item) => item.id === numId);
    if (!ticket) {
      throw new NotFoundError(`未找到工单 #${id}`);
    }

    ticket.status = nextStatus;
    ticket.updatedAt = new Date().toISOString();
    await store.save(data);
    return cloneTicket(ticket);
  }

  async function deleteTicket(id) {
    const numId = Number(id);
    const data = await store.load();
    const index = data.tickets.findIndex((item) => item.id === numId);
    if (index === -1) {
      throw new NotFoundError(`未找到工单 #${id}`);
    }

    const [removed] = data.tickets.splice(index, 1);
    await store.save(data);
    return cloneTicket(removed);
  }

  return {
    createTicket,
    getTicket,
    listTickets,
    updateTicketStatus,
    deleteTicket,
  };
}
