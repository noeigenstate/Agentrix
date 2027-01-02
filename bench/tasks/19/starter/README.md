# tariffmerge

Twelve regional price engines of a parcel carrier, about to become one. Plain Node (20+), no dependencies.

- `legacy/` the twelve old engines, one folder each, written by different people over the years. `legacy/index.js` exports
  `legacyQuote(region, order)`, which asks the engine of that region. This folder is going to be deleted.
- `src/index.js` exports `evaluate(region, order)`, the one engine that replaces them
- `rules/<region>.json` what is particular to a region, as data; these files do not exist yet
- `test/examples.json` a few orders per region with the answers the old engines give

```sh
npm test
```
