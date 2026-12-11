# shelfkeep

A small library lending system: books, members and loans kept in JSON files, with a command line. Node 20+, ES modules,
no dependencies. All dates and times are UTC; every text output ends lines with `\n`.

```
npm test                       # node --test
node bin/shelfkeep.js <command> [args...]   # data in $SHELFKEEP_DATA_DIR or ./.shelfkeep
```

## Layout

| Folder | What is in it |
| --- | --- |
| `src/core/` | `errors.js` (`ShelfkeepError` and its subclasses `ValidationError`, `NotFoundError`, `ConflictError`, `StateError`; each has `details`, `{}` by default), `clock.js` (UTC days), `id.js` (record ids and sort order), `validate.js`, `text.js` |
| `src/store/` | `jsonFile.js` (atomic JSON collections), one store per record type, `index.js` (`createStores(dataDir)` → `{ books, members, loans }`) |
| `src/domain/` | `policy.js` (`DEFAULT_POLICY`), pure rules for books, members and loans |
| `src/features/` | services: `catalog.js`, `members.js`, `circulation.js`, `search.js`, `stats.js` |
| `src/cli/` | `index.js` (`runCli`), `args.js`, `format.js`, `registry.js`, `commands/*Cmd.js` |

## Records

- Book `BK-0001`: `{ id, isbn, title, author, totalCopies, tags, archived, createdAt, updatedAt }`.
- Member `MB-0001`: `{ id, name, email, status: 'active' | 'frozen', maxLoans, createdAt, updatedAt }`.
- Loan `LN-0001`: `{ id, bookId, memberId, status: 'active' | 'returned', borrowedAt, dueDate, returnedAt, renewals }`
  (`dueDate` is a `YYYY-MM-DD` day, `borrowedAt`/`returnedAt` UTC ISO times).

Each store reads its file on every call, so stores and services opened on the same folder always see each other's
writes. Ids come from `nextId` in the file and are never reused.

## Command line

`runCli(argv, { dataDir, now, stdout, stderr })` returns the exit code: `0` done, `1` the request was refused
(any other `ShelfkeepError`), `2` the command was mistyped (`UsageError` from `src/cli/args.js`). Errors are written to
stderr as `error: <message>\n`. `--json` (anywhere) prints the result as JSON instead of text; `--data-dir <dir>`
overrides the folder. Each command module exports `{ name, summary, run(argv, ctx) }` and is listed in
`src/cli/registry.js`; `ctx` is `{ dataDir, now, stores, json, stdout, stderr }`.

| Command | Text output |
| --- | --- |
| `book add --isbn <i> --title <t> --author <a> --copies <n> [--tags a,b]` | `added <id>` |
| `book list [--all]`, `book search [--query <q>] [--tag <t>] [--available]` | table `ID TITLE AUTHOR AVAILABLE TOTAL STATUS`, or `no books` |
| `book show <id>`, `book archive <id>` | details / `archived <id>` |
| `member add --name <n> --email <e> [--max-loans <n>]` | `added <id>` |
| `member list [--status <s>]`, `member show <id>` | table `ID NAME EMAIL STATUS MAX_LOANS` / details |
| `member freeze <id>`, `member unfreeze <id>` | `frozen <id>` / `unfrozen <id>` |
| `loan borrow <memberId> <bookId>` | `loan <id> due <dueDate>` |
| `loan return <id>`, `loan renew <id>` | `returned <id>` / `renewed <id> due <dueDate>` |
| `loan list [--member <m>] [--book <b>] [--status <s>]` | table `ID BOOK MEMBER STATUS DUE`, or `no loans` |
