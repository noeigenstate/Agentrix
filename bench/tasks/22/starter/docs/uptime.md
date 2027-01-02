# uptime：答应的做到了多少

`createUptime()`（`src/services/uptime.js`）。没有时钟。规则见题目第 6 节。

编号 `O1`、`P1` 这类由服务给：字母加从 1 开始的整数，参数里写别的样子报 `INVALID`。

| 方法 | 返回 |
| --- | --- |
| `addService({id, since, target, slowWeight?})` | `{}`。`target` 是十万分之几，0–99999；`slowWeight` 是百分之几，0–100，默认 0 |
| `addOutage({service, start, end?, level})` | `{id}`，`O` 编号。`end` 晚于 `start`，或 `null`（默认，还没完）；`level` 是 `down` 或 `slow` |
| `endOutage({id, end})` | `{}` |
| `dropOutage({id})` | `{}` |
| `addPause({kind, services, start, end})` | `{id}`，`P` 编号。`kind` 是 `planned` 或 `blind`；`services` 是 1–50 个不重复的服务，或 `null`（全部服务，包括以后加的）；`start < end` |
| `dropPause({id})` | `{}` |
| `outages({service, ongoing?})` | `[{id, start, end, level}]`，按编号的数字。`ongoing` 是布尔值，写了就只要还没完的（`true`）或已经完的（`false`） |
| `figure({service, from, to})` | `{before, planned, blind, down, slow, good, counted, availability, allowed, spent, left, outages, longest}` |
| `days({service, first, count, offset?})` | `[{day, counted, down, slow, availability}]`。`first` 是 1970-01-01 到 2099-12-31 之间真实存在的 `YYYY-MM-DD`；`count` 1–366；`offset` 是比 UTC 早多少分钟，−840 到 840，默认 0 |
| `together({services, need, from, to})` | `{down, slow, good, uncounted, counted, availability}`。`services` 1–20 个不重复的服务，`need` 是 1 到服务个数 |
| `burn({service, at, long, short, rate})` | `{long, short, alarm}`。参数 `long`、`short` 1–7776000 秒且 `short < long`，`rate` 1–1000000 |
| `exhausted({service, from, to})` | `{at}`，时刻或 `null` |
| `worst({from, to, limit?})` | `[{service, availability, target, kept}]`。`limit` 1–100，默认 10 |

带 `from`、`to` 的方法要求 `from < to`，否则 `INVALID`。

错误码：`INVALID`、`EXISTS`、`NOT_FOUND`（没有这个服务、故障、停计）、`STATE`（故障已经完了）、`CONFLICT`（`endOutage` 的 `end` 不晚于故障的 `start`）。
