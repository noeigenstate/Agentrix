# feed：带编号的变化

`createFeed({keep})`（`src/services/feed.js`）。`keep` 1–10000。带时钟（1.9）。规则见题目第 11 节。

键 `key` 匹配 `^[a-z0-9][a-z0-9/-]{0,79}$`。内容 `value` 是 0–30 项的对象：名字是编号，值是 0–200 个字符的字符串、安全整数或布尔值。`prefix` 是 0–80 个字符的字符串，默认空串，只要以它开头的键（按字符，不管 `/`）。`ttl` 是 1–604800 秒或 `null`。`expect` 是非负整数。

| 方法 | 返回 |
| --- | --- |
| `put({key, at, value, ttl?, expect?})` | `{rev, changed}`。`ttl` 默认 `null` |
| `patch({key, at, fields, ttl?, expect?})` | `{rev, changed}`。`fields` 是 1–30 项，值同上或 `null` |
| `remove({key, at, expect?})` | `{rev, changed}` |
| `batch({at, steps})` | `{rev, changed, keys}`。`steps` 是 1–100 步 `{op, …}`：`op` 是 `put`、`patch`、`remove`，其余字段同那个方法但没有 `at`。`keys` 是内容有变化的键，按键 |
| `tick({at})` | `{rev, gone}`。`gone` 是这次调用里到期的键，不重复，按键 |
| `get({key})` | `{key, value, rev, until}`。`rev` 是这个键最近一次变化的编号，`until` 是到期时刻或 `null`；没有这个键报 `NOT_FOUND` |
| `view({rev?, prefix?})` | `{rev, items}`。`items` 是 `[{key, rev, value}]`，按键，各键的 `rev` 是到那时为止它最近一次变化的编号。`rev` 默认当前编号 |
| `history({key})` | `[{rev, value}]`，从早到晚，没有了的那次 `value` 是 `null`；从没有过的键返回 `[]` |
| `changes({after, limit?, prefix?})` | `{reset, changes, next, more}`。`after` 是非负整数；`limit` 1–1000，默认 100 |
| `join({id, prefix?, from?})` | `{position}`。`from` 是 `start`（默认）或 `now` |
| `pull({id, limit?})` | 同 `changes` |
| `confirm({id, rev})` | `{}` |
| `leave({id})` | `{}` |
| `readers()` | `[{id, prefix, position, behind, reset}]`，按编号 |

`put`、`patch`、`remove`、`batch`、`tick` 返回的 `rev` 是调用之后的当前编号。`changes` 里的一项是 `{rev, key, type, value}`：`type` 是 `put` 或 `gone`，`gone` 的 `value` 是 `null`。

错误码：`INVALID`、`LATE`、`EXISTS`（已有这个读者）、`NOT_FOUND`（没有这个键或读者）、`STALE`（见 11.5，错误带 `rev`）、`CONFLICT`（见 11.8、11.11）、`GONE`（见 11.8）、`LIMIT`（见 11.3）。
