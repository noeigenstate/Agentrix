# groups：把告警归成组再发

`createGroups({by, wait, interval, repeat, inhibit?})`（`src/services/groups.js`）。带时钟（1.9）。规则见题目第 5 节。

- `by`：0–5 个不重复的标签名；`wait` 0–3600 秒；`interval` 1–86400 秒；`repeat` 1–604800 秒。
- `inhibit`：0–20 条 `{source, target, equal}`，默认 `[]`。`source`、`target` 各是 1–10 个匹配条件，`equal` 是 0–5 个不重复的标签名。
- 匹配条件是 `{name, op, value}`：`name` 是标签名，`op` 是 `is`、`not`、`starts`，`value` 是 0–60 个字符。
- 标签 `labels` 是 1–10 项的对象，标签名是编号，值是 1–60 个字符。

| 方法 | 返回 |
| --- | --- |
| `alert({at, labels, status, ttl?})` | `{sends}`。`status` 是 `firing` 或 `resolved`；`ttl` 1–604800 秒或 `null`（默认），`resolved` 时写了数字报 `INVALID` |
| `silence({at, matchers, start, end})` | `{id, sends}`，编号 `S1`、`S2`……。`matchers` 是 1–10 个匹配条件；`start < end` 且 `end > at`，否则 `INVALID`；`start` 可以早于 `at` |
| `unsilence({at, id})` | `{sends}`。`id` 不是 `S` 加从 1 开始的整数报 `INVALID` |
| `tick({at})` | `{sends}` |
| `groups()` | `[{group, firing, resolved, nextCheck, lastSent}]`，按组的先后（5.2）。`firing`、`resolved` 是组里两种告警的个数，`lastSent` 没发过是 `null` |
| `alerts({matchers?})` | `[{labels, status, since, until, told, silencedBy, inhibitedBy}]`，按告警的先后（5.1）。`matchers` 0–10 个，默认 `[]` |
| `silences({state?})` | `[{id, matchers, start, end, state}]`，按编号的数字。`state` 是 `waiting`、`active`、`over` |
| `explain({labels})` | `{group, known, silencedBy, inhibitedBy}`。这组标签不用报过；`known` 表示现在有没有这个告警 |
| `sends({after?})` | 发送数组。`after` 是非负整数，默认 0，只要 `seq` 更大的 |

返回的 `sends` 是这次调用里新增的全部发送（含先到期的），按 `seq`。一次发送是 `{seq, at, reason, group, firing, resolved}`：`seq` 从 1 连续递增，`reason` 是 `new`、`change`、`repeat`，`group` 是组的标签对象，`firing`、`resolved` 是标签对象的数组，按告警的先后。

`alerts` 里：`since` 是变成现在这个状态的时刻，`until` 是自动结束的时刻或 `null`（已经结束的是 `null`），`told` 见 5.5，`silencedBy` 是压住它的静音编号（按编号的数字），`inhibitedBy` 是压住它的告警的标签对象，按告警的先后。后两样都按此刻的时钟算。

错误码：`INVALID`、`LATE`、`NOT_FOUND`（没有这个静音）、`STATE`（静音已经过了）。
