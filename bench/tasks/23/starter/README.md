# galley

A page layout engine in plain Node (20+) with no dependencies. It takes a document of paragraphs, headings, tables and
footnotes and says where every line breaks and on which page it stands. Every measure is an integer.

- `src/engine.js` exports `layout(doc)` and `openGalley(doc)`; the whole engine lives in this file
- `src/errors.js` the error class
- `bin/galley.js` prints the layout of a document file, one line of text per row, for a quick look

```sh
npm test
node bin/galley.js ./document.json
```
