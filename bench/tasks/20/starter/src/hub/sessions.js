// Open sessions, in memory only. A notebook has one at a time; it runs out when it has not been used for `sessionMs`.
import { TidewellError } from '../errors.js';

export function createSessions({ now, sessionMs }) {
  const sessions = new Map();

  return {
    open(notebook) {
      for (const [id, session] of sessions) if (session.notebook === notebook) sessions.delete(id);
      const id = `${notebook}-${now().toString(36)}`;
      sessions.set(id, { notebook, usedAt: now() });
      return id;
    },

    // The notebook of a session, which counts as used by this.
    use(id) {
      const session = sessions.get(id);
      if (!session || now() - session.usedAt > sessionMs) {
        sessions.delete(id);
        throw new TidewellError('SESSION', 'the session is not open any more');
      }
      session.usedAt = now();
      return session.notebook;
    },

    size: () => sessions.size,
  };
}
