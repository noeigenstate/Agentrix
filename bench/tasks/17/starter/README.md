# makerhall

Bookings and accounts for a shared workshop, in plain Node (20+) with no dependencies. One data folder holds one hall;
every time is UTC milliseconds.

- `src/index.js` exports `openHall`, `runCli` and `HallError`
- `src/hall.js` opens a data folder; `src/cli.js` is the command line
- `src/errors.js` the error class, `src/io.js` the four file operations every write goes through, `src/crc32.js` the checksum

```sh
npm test
node bin/makerhall.js ./data call state
```
