# craftkit

A set of small, dependency-free Node utilities (Node 20 or later, ES modules).

- `src/glob.js` — glob patterns and include/exclude path rules
- `src/cidr.js` — IPv4 addresses, CIDR blocks and subnet planning
- `src/jpatch.js` — JSON Pointer and JSON Patch
- `src/dag.js` — task graphs, ordering and critical path
- `src/codec.js` — Base32, Base64URL, varints, CRC-32 and TLV frames
- `src/cache.js` — in-memory LRU cache with a byte budget and TTLs
- `src/schema.js` — a small JSON Schema validator
- `src/color.js` — colour conversion and WCAG contrast

Each module has its tests in `test/<name>.test.js`. Run all tests with `npm test`.
