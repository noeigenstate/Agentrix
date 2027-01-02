# nightboard

Ten small services behind the night shift's status board, in plain Node (20+) with no dependencies. They do not know each
other; each keeps its state in memory and works on its own.

- `src/services/<name>.js` one service each; `docs/<name>.md` what it offers
- `src/errors.js` the error class, `src/input.js` reading arguments, `src/sort.js` ordering

```sh
npm test
node --test test/roster.test.js
```
