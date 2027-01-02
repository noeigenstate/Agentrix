# roster：今晚谁值班

`createRoster()`（`src/services/roster.js`）返回下面的方法。没有时钟，时刻随便问。规则见题目第 2 节。

编号 `A1`、`O12` 这类由服务给：字母加从 1 开始的整数，参数里写别的样子报 `INVALID`。

| 方法 | 返回 |
| --- | --- |
| `setRotation({id, level, start, end?, turn, people, hours?})` | `{}`。`level` 1–9；`end` 时刻或 `null`（默认，不结束），要晚于 `start`；`turn` 是一班的秒数，3600–2419200；`people` 是 1–20 个编号，可以重复；`hours` 是 `null`（默认，全天）或 `{from, to}`，各是一天里的第几秒，0–86399，两者不能相等。已有同编号的轮值就整个换掉 |
| `removeRotation({id})` | `{}` |
| `addAway({person, start, end})` | `{id}`，`A` 编号。`start < end` |
| `removeAway({id})` | `{}` |
| `addOverride({person, start, end})` | `{id}`，`O` 编号。`start < end` |
| `removeOverride({id})` | `{}` |
| `cover({person, by, from, to})` | `{overrides}`，新的 `O` 编号，按时间先后。`person` 和 `by` 是同一个人报 `INVALID` |
| `trade({first, second, from, to})` | 同上。两个人相同报 `INVALID` |
| `duty({at})` | `{person, source}` |
| `schedule({from, to})` | `[{start, end, person, source}]` |
| `gaps({from, to, least?})` | `[{start, end}]`。`least` 1–34560000，默认 1 |
| `handovers({from, to})` | `[{at, from, to}]`，`from`、`to` 是人或 `null` |
| `load({from, to})` | `[{person, seconds, night, weekend, stretches, longest}]` |
| `tight({from, to, rest})` | `[{person, off, on, rest}]`。参数 `rest` 1–604800 |
| `next({person, at})` | `{start, end}` 或 `null` |
| `entries()` | `{rotations, aways, overrides}`：轮值的全部字段（没写的是默认值），按 `level` 从大到小、再按编号；另两种是 `{id, person, start, end}`，按编号的数字 |

所有带 `from`、`to` 的方法要求 `from < to`，且不超过 34560000 秒（400 天），否则 `INVALID`。

错误码：`INVALID`、`NOT_FOUND`（没有这个编号的轮值、请假、换班）、`STATE`（见 2.9）。
