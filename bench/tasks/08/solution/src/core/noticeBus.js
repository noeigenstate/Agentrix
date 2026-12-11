import path from 'node:path';
import { createCollection } from '../store/jsonFile.js';
import { toUtcIso } from './clock.js';
import { NotFoundError, ValidationError } from './errors.js';
import { byCreatedAtThenId } from './id.js';
import { requireNonEmptyString } from './validate.js';

const TYPE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/;
const isPlainObject = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

// Notices in `notices.json`: { id: 'NT-0001', type, memberId, message, payload, createdAt, readAt }.
// Subscribers live in this instance only; every instance on the same folder shares the stored notices.
export function createNoticeBus(dataDir, { now = () => new Date() } = {}) {
  const notices = createCollection(path.join(dataDir, 'notices.json'), 'NT');
  const subscribers = [];
  const requireMemberId = memberId => requireNonEmptyString(memberId, 'memberId', { max: 32 });
  const unread = memberId => notices.list(notice => notice.memberId === memberId && notice.readAt === null);

  return {
    // Stored first, then each subscriber gets its own copy in subscription order; a throwing subscriber is skipped.
    publish({ type, memberId, message, payload = {} } = {}) {
      const cleanType = typeof type === 'string' ? type.trim() : '';
      if (!TYPE.test(cleanType)) throw new ValidationError(`invalid notice type: ${type}`);
      const fields = {
        type: cleanType,
        memberId: requireMemberId(memberId),
        message: requireNonEmptyString(message, 'message', { max: 300 }),
      };
      if (!isPlainObject(payload)) throw new ValidationError('payload must be a plain object');
      const notice = notices.create({ ...fields, payload, createdAt: toUtcIso(now()), readAt: null });
      for (const { fn } of [...subscribers]) {
        try { fn(structuredClone(notice)); } catch { /* one subscriber's failure must not stop the others */ }
      }
      return notice;
    },

    list: ({ memberId, type, unreadOnly = false } = {}) => notices.list(notice => (memberId === undefined || notice.memberId === memberId)
      && (type === undefined || notice.type === type) && (!unreadOnly || notice.readAt === null)).sort(byCreatedAtThenId),

    markRead(id) {
      const notice = notices.get(id);
      if (!notice) throw new NotFoundError(`notice ${id} not found`);
      return notice.readAt === null ? notices.update(id, { readAt: toUtcIso(now()) }) : notice;
    },

    markAllRead(memberId) {
      const id = requireMemberId(memberId);
      const readAt = toUtcIso(now());
      const marked = unread(id);
      for (const notice of marked) notices.update(notice.id, { readAt });
      return { memberId: id, markedCount: marked.length };
    },

    getUnreadCount: memberId => unread(requireMemberId(memberId)).length,

    subscribe(fn) {
      if (typeof fn !== 'function') throw new ValidationError('subscriber must be a function');
      const entry = { fn };
      subscribers.push(entry);
      return () => {
        const index = subscribers.indexOf(entry);
        if (index !== -1) subscribers.splice(index, 1);
      };
    },
  };
}
