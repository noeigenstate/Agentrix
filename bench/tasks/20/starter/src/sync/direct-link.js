// A link to a hub in the same process, for a single computer and for tests.
export const createDirectLink = hub => ({ send: async text => hub.handle(text) });
