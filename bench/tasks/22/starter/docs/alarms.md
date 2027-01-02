# alarms：读数越线就报警

`createAlarms({flap?})`（`src/services/alarms.js`）。`flap` 是 `null`（默认）或 `{count, within}`：`count` 1–100，`within` 1–604800 秒。带时钟（1.9）。规则见题目第 3 节。

读数、`limit`、`clear` 都是 −1000000000 到 1000000000 的整数。

| 方法 | 返回 |
| --- | --- |
| `addRule({id, at, sensor, side, limit, clear, hold, ease, quiet?, severity?})` | `{events}`。`sensor` 是编号；`side` 是 `above` 或 `below`；`above` 时 `clear` 不能大于 `limit`，`below` 时不能小于，否则 `INVALID`；`hold`、`ease` 0–86400 秒；`quiet` 1–604800 秒或 `null`（默认）；`severity` 1–5，默认 3 |
| `changeRule({id, at, limit?, clear?, hold?, ease?, quiet?, severity?})` | `{events}`。至少改一项，否则 `INVALID` |
| `removeRule({id, at})` | `{events}` |
| `read({sensor, at, value})` | `{events}` |
| `mute({id, at, until})` | `{events}`。`until` 是晚于 `at` 的时刻，否则 `INVALID`；`null` 取消静音 |
| `tick({at})` | `{events}` |
| `rule({id})` | `{id, sensor, severity, state, since, value, readAt, muted, flapping}` |
| `rules({sensor?, state?})` | 同上的数组，条件都要满足，按 `severity` 从大到小、`since` 从早到晚、编号 |
| `summary()` | `{calm, pending, firing, easing, silent, burning, worst}` |
| `events({after?, id?})` | 事件数组。`after` 是非负整数，默认 0，只要 `seq` 更大的 |
| `burned({id, from, to})` | `{seconds, longest, times}`。`from < to`，否则 `INVALID` |
| `timeline({id, from, to})` | `[{start, end, state}]`。同上 |

返回的 `events` 是这次调用里发生的全部事件（含先到期的），按 `seq`。一条事件是 `{seq, at, id, from, to, value, loud}`：`seq` 从 1 连续递增，`from`、`to` 是状态名，`value` 是这条规则那时最近的读数，没有是 `null`，`loud` 是布尔值。

状态名：`calm`、`pending`、`firing`、`easing`、`silent`；事件的 `to` 还可以是 `removed`。

错误码：`INVALID`、`LATE`、`EXISTS`、`NOT_FOUND`（没有这条规则）、`CONFLICT`（见 3.10、3.13）。
