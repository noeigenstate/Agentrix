import { toUtcIso } from '../core/clock.js';
import { ConflictError, NotFoundError } from '../core/errors.js';
import { byCreatedAtThenId } from '../core/id.js';
import { requireEnum } from '../core/validate.js';
import { DEFAULT_POLICY } from '../domain/policy.js';
import { validateMemberInput } from '../domain/memberRules.js';
import { MEMBER_STATUSES } from '../store/memberStore.js';

export function createMemberService({ members, policy = DEFAULT_POLICY, now = () => new Date() }) {
  const getMember = id => {
    const member = members.get(id);
    if (!member) throw new NotFoundError(`member ${id} not found`);
    return member;
  };

  return {
    registerMember(input) {
      const fields = validateMemberInput(input, policy);
      if (members.getByEmail(fields.email)) throw new ConflictError(`email ${fields.email} already registered`);
      const at = toUtcIso(now());
      return members.create({ ...fields, status: 'active', createdAt: at, updatedAt: at });
    },

    getMember,

    listMembers({ status } = {}) {
      if (status !== undefined) requireEnum(status, 'status', MEMBER_STATUSES);
      return members.list(member => status === undefined || member.status === status).sort(byCreatedAtThenId);
    },

    setStatus(id, status) {
      getMember(id);
      requireEnum(status, 'status', MEMBER_STATUSES);
      return members.update(id, { status, updatedAt: toUtcIso(now()) });
    },
  };
}
