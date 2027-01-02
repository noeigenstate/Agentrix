# splitbook

Monthly commission closing for a sales office, in plain Node (20+) with no dependencies. One book lives in memory and
can be saved as one piece of text; every amount is an integer number of minor units.

- `src/index.js` exports `createBook`, `loadBook`, `runCli` and `BookError`
- `src/book.js` the book; `src/cli.js` the command line
- `src/errors.js` the error class, `src/dates.js` days and months, `src/csv.js` table text, `src/files.js` safe saving

```sh
npm test
node bin/splitbook.js ./book.json call overview
```
