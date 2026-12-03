# Boundary: Standard I/O RPC

Carries newline-delimited JSON-RPC over a child process or equivalent byte streams.

## Owns
- `electron/shared/stdio-rpc.cjs`
- `electron/shared/native-events.cjs`
- `electron/shared/privacy-scrub.cjs`

## Interface
- `createRpc` (`electron/shared/stdio-rpc.cjs`) — connects stdin, stdout and process events. Set jsonrpc to true to tag outgoing frames with version 2.0.
- `MAX_FRAME` (`electron/shared/stdio-rpc.cjs`) — the 64 MiB frame limit.
- `SILENCE_DEADLINE` (`electron/shared/stdio-rpc.cjs`) — the default `{ silenceMs: 30000, limitMs: 300000 }` a request may take as its deadline instead of milliseconds.
- `createEventStream` (`electron/shared/native-events.cjs`) — publishes and snapshots events using the caller's explicit provider and transport.
- `scrubText` (`electron/shared/privacy-scrub.cjs`) — pure redactor `scrubText(text, { homes, users, hosts, words, secretsOnly })` that masks private keys, credentials, tokens, emails, ID numbers, phones, IPv4 addresses, home paths, and caller literals; re-exported by `electron/features/agents/skill-privacy.cjs`.

## May import
- `electron/oversized-record.cjs` (bounded frame reader)

## Invariants
- Replies preserve the peer's string ID — the peer must be able to match its reply — test: `tests/stdio-rpc.test.cjs` › "JSON-RPC 2.0 tags each write and preserves the peer request ID in answers"
- A request with a silence deadline restarts it on every stdout chunk, fails once with `rpc_timeout` and `waitedMs` after the silence or at the limit, is never sent again, and leaves no timer after a reply, close, write failure or timeout — a peer that is still loading must not be cut off — test: `tests/stdio-rpc.test.cjs` › "a silence deadline waits while the peer keeps sending and fails once, after the silence, without sending again"; test: `tests/stdio-rpc.test.cjs` › "a silence deadline ends at its limit, and a reply, a close or a fixed deadline leaves no timer behind"
- Exiting rejects every pending request and reports whether it was written — delivery may be uncertain after a write — test: `tests/stdio-rpc.test.cjs` › "process exit rejects written and queued requests with their delivery status"
- `electron/shared/privacy-scrub.cjs` and `electron/features/agents/skill-privacy.cjs` expose the exact same `scrubText` function and scrub idempotently without altering ordinary technical text — test: `tests/privacy-scrub.test.cjs` › "shared privacy-scrub and skill-privacy export the same scrubText function"

## Not ours
- RPC methods, error classification and process launch or shutdown — caller.
