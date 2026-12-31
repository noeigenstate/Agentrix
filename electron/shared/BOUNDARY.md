# Boundary: Standard I/O RPC

Carries newline-delimited JSON-RPC over a child process or equivalent byte streams.

## Owns
- `electron/shared/stdio-rpc.cjs`
- `electron/shared/native-events.cjs`
- `electron/shared/privacy-scrub.cjs`
- `electron/shared/readable-text.cjs`
- `electron/shared/program-refused.cjs`

## Interface
- `createRpc` (`electron/shared/stdio-rpc.cjs`) — connects stdin, stdout and process events. Set jsonrpc to true to tag outgoing frames with version 2.0.
- `MAX_FRAME` (`electron/shared/stdio-rpc.cjs`) — the 64 MiB frame limit; `SILENCE_DEADLINE` — the default `{ silenceMs: 30000, limitMs: 300000 }` a request may take as its deadline instead of milliseconds.
- `createEventStream` (`electron/shared/native-events.cjs`) — publishes and snapshots events using the caller's explicit provider and transport.
- `scrubText` (`electron/shared/privacy-scrub.cjs`) — pure redactor `scrubText(text, { homes, users, hosts, words, secretsOnly })` that masks private keys, credentials, tokens, emails, ID numbers, phones, IPv4 addresses, home paths, and caller literals; re-exported by `electron/features/agents/skill-privacy.cjs`.
- `cutMiddle` (`electron/shared/readable-text.cjs`) — an agent's text as the owner reads it, hidden characters written out and a run of over 10 blank lines or 200 blanks as a …; of over 400 lines the first and last 200; over its limit its beginning and end; and how many of the agent's own characters are left out. `oneLine` keeps a name on one line that cannot look like two.
- `createReader` (`electron/shared/readable-text.cjs`) — reads the words of a question or a form (`text`, `line`) within `WORDS` limits and sums in `left` what they leave out; `optionsOf` and `numbered` give the options as shown, `ownLabel` the agent's own words for a picked one.
- `statementsOf` (`electron/shared/readable-text.cjs`) — a card's statements with the one that counts all that is left out and, last, the agent's `reason`; null when too long to show; `quoted` puts an agent's words inside one.
- `secretCleaner` (`electron/shared/readable-text.cjs`) — masks the session's `sessionKey` and `controlCapability`, and for steps the values of an environment's secret variables; an approval card passes an empty `env`.
- `fit` (`electron/shared/readable-text.cjs`) — the pieces of a card’s preview (words, `[head, words, mark]`, or a `lineRow` of one line) within one limit, every head kept, and how much is left out; `NAMES_LIMIT` is the most characters of names a card lists.
- `fieldsOf` (`electron/shared/readable-text.cjs`) — a piece for each field a call was given, masked by the caller’s `clean(text)`; `untold` picks the fields a card does not tell yet, `jsonOf` writes a value as JSON.
- `changeRow` (`electron/shared/readable-text.cjs`) — a piece for the rows of a change, each with its `- ` or `+ `.
- `programWhy` (`electron/shared/program-refused.cjs`) — the owner's words, as a text and its values, for a program file the system refused to run, and null for any other failure; `whyText` fills them in, `fromSpawn` tells a failed start from a failed file.

## May import
- `electron/oversized-record.cjs` (bounded frame reader)

## Invariants
- Replies preserve the peer's string ID — the peer must be able to match its reply — test: `tests/stdio-rpc.test.cjs` › "JSON-RPC 2.0 tags each write and preserves the peer request ID in answers"
- A request with a silence deadline restarts it on every stdout chunk, fails once with `rpc_timeout` and `waitedMs` after the silence or at the limit, is never sent again, and leaves no timer after a reply, close, write failure or timeout — a peer that is still loading must not be cut off — test: `tests/stdio-rpc.test.cjs` › "a silence deadline waits while the peer keeps sending and fails once, after the silence, without sending again"; test: `tests/stdio-rpc.test.cjs` › "a silence deadline ends at its limit, and a reply, a close or a fixed deadline leaves no timer behind"
- Exiting rejects every pending request and reports whether it was written — delivery may be uncertain after a write — test: `tests/stdio-rpc.test.cjs` › "process exit rejects written and queued requests with their delivery status"
- `electron/shared/privacy-scrub.cjs` and `electron/features/agents/skill-privacy.cjs` expose the exact same `scrubText` function and scrub idempotently without altering ordinary technical text — test: `tests/privacy-scrub.test.cjs` › "shared privacy-scrub and skill-privacy export the same scrubText function"
- A character that would hide or reorder what the owner reads is written out, blanks cannot push the rest out of sight, and a cut text says how many characters of the agent's are left out — an approval must not grant what was not seen — test: `tests/readable-text.test.cjs` › "hidden characters are written out; line breaks, tabs and an emoji’s own colour mark stay"; test: `tests/readable-text.test.cjs` › "a text over its limit keeps both ends around a lone … line and tells how much is left out"; test: `tests/readable-text.test.cjs` › "over 10 blank lines or 200 blanks become a …, all of them counted; ordinary blanks and indentation stay"; test: `tests/readable-text.test.cjs` › "a text of over 400 lines keeps its first and last 200 around one …, the rest counted"
- An agent's words inside a statement stand in quotation marks on one line — none may read as Agentrix's own — test: `tests/readable-text.test.cjs` › "an agent’s words in a statement stay on one line inside their marks, and a statement’s own blanks count too"
- The same call reads the same on every agent’s approval card, and a further line of a value or a change never looks like another field or row — one implementation lists and shortens them — test: `tests/readable-text.test.cjs` › "the same call reads the same on every agent’s card"; test: `tests/readable-text.test.cjs` › "a cut in marked rows gives the row after it its mark, once, wherever the cut falls"

## Not ours
- RPC methods, error classification and process launch or shutdown — caller.
