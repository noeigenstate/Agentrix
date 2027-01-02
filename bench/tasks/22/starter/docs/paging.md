# paging：一步一步叫人

`createPaging()`（`src/services/paging.js`）。带时钟（1.9）。规则见题目第 4 节。

| 方法 | 返回 |
| --- | --- |
| `setPolicy({id, steps, rounds?})` | `{}`。`steps` 是 1–10 个 `{wait, people}`：`wait` 0–86400 秒，`people` 是 1–10 个不重复的编号；`rounds` 1–9，默认 1。同编号整个换掉 |
| `setContact({person, quiet?, standIn?})` | `{}`。`quiet` 是 `null`（默认）或 `{from, to}`，各是一天里的第几秒，0–86399，不能相等；`standIn` 是另一个人的编号或 `null`（默认），写自己报 `INVALID`。再设就整个换掉 |
| `open({id, policy, urgency, at})` | `{pages}`。`urgency` 是 `low` 或 `high` |
| `ack({id, person, at, hold?})` | `{pages}`。`hold` 60–604800 秒或 `null`（默认） |
| `escalate({id, at})` | `{pages}` |
| `resolve({id, at})` | `{pages}` |
| `tick({at})` | `{pages}` |
| `incident({id})` | `{id, policy, urgency, state, openedAt, ackedBy, ackUntil, next, waiting, paged}` |
| `log({after?, id?, person?})` | 呼叫记录数组。`after` 是非负整数，默认 0，只要 `seq` 更大的；条件都要满足 |
| `upcoming()` | `{at, id}` 或 `null` |
| `response({policy})` | `{opened, unresolved, acked, average, slowest}` |

返回的 `pages` 是这次调用里新增的全部记录（含先到期的），按 `seq`。一条记录是 `{seq, at, id, kind, person, for, step, round}`：`seq` 从 1 连续递增，`id` 是事故编号，`kind` 是 `page` 或 `done`，`person` 是实际收到的人，`for` 是本来要叫的人，`step`、`round` 从 1 数。

`incident` 里：`state` 是 `open`、`acked`、`spent`、`resolved`；`next` 是 `{at, step, round}`，状态不是 `open` 时是 `null`；`waiting` 是 `[{person, at}]`，按 `at`、再按人；`paged` 是收到过 `page` 的人，按第一次收到的先后。

`setPolicy`、`setContact` 不带 `at`，在此刻的时钟生效。方案和事故里的人不用先登记，没登记的人没有安静时段。

错误码：`INVALID`、`LATE`、`EXISTS`、`NOT_FOUND`（没有这个方案或事故）、`STATE`。
