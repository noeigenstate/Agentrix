// A notebook's session with the hub. It is opened when first needed, and opened anew when the hub no longer knows it:
// sessions run out after half a day, and a restarted hub has forgotten them all.
import { isCode } from '../errors.js';

const MAX_REOPENED = 2;

export function createSession({ notebookId, call, report = () => {} }) {
  let id = null;

  async function open() {
    ({ session: id } = await call({ type: 'open', notebook: notebookId }));
    report('session', { session: id });
  }

  return {
    // Sends the request `build` makes for the current session id.
    async ask(build) {
      for (let reopened = 0; ; reopened++) {
        if (id === null) await open();
        try {
          return await call(build(id));
        } catch (error) {
          if (!isCode(error, 'SESSION') || reopened === MAX_REOPENED) throw error;
          id = null;
        }
      }
    },
  };
}
