# paperport

An archive's reader and writer for twelve old file formats, in plain Node (20+) with no dependencies. Every format goes
through one document model, so any of them can be turned into any other, with a list of what was lost on the way.

- `src/index.js` lists the formats, detects one and converts between two; `src/cli.js` is the command line
- `src/model.js` the document model and its check
- `src/errors.js` the one error class, `src/losses.js` the loss report, `src/limits.js` the size limits
- `src/bytes.js` small helpers for bytes and text
- `src/codecs/<format>.js` one codec each: `probe`, `parse`, `write`

```sh
npm test
node bin/paperport.js detect old.bin
node bin/paperport.js convert old.bin slk new.slk
```
