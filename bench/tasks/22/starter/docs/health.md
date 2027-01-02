# health：谁坏了，连累了谁

`createHealth()`（`src/services/health.js`）。没有时钟。规则见题目第 8 节。

状态从好到坏是 `ok`、`lost`（没有消息）、`warn`、`down`。

| 方法 | 返回 |
| --- | --- |
| `setNode({id, needs?, pools?})` | `{changes}`。`needs` 是 0–20 个 `{id, hard}`，`id` 不重复，`hard` 是布尔值，默认 `[]`；`pools` 是 0–5 个 `{ids, least}`，`ids` 是 1–20 个不重复的编号，`least` 是 1 到 `ids` 的个数，默认 `[]`。同一个节点可以既在 `needs` 里又在池里，也可以在几个池里。写到自己报 `INVALID`。已有同编号的节点就换掉它的 `needs` 和 `pools` |
| `removeNode({id})` | `{changes}` |
| `report({id, status, note?})` | `{changes}`。`note` 0–200 个字符，默认空 |
| `pin({id, status})` | `{changes}`。`status` 是状态或 `null`（取消） |
| `look({id})` | `{id, status, own, note, pinned, needs, pools, users, causes}` |
| `board({status?})` | `[{id, status}]`，从坏到好，再按编号；写了 `status` 只要这一种 |
| `why({id, cause})` | `{path}`，编号的数组 |
| `whatIf({reports})` | `{changes}`，每项 `{id, from, to}`，按编号。`reports` 是 1–50 个 `{id, status}`，`id` 不重复 |
| `critical({id})` | 编号的数组，按编号 |
| `levels()` | 编号数组的数组 |
| `changes({after?, id?})` | 变化记录的数组。`after` 是非负整数，默认 0，只要 `seq` 更大的；`id` 也可以是已删除或没有过的编号，不报 `NOT_FOUND` |

`setNode`、`removeNode`、`report`、`pin` 返回的 `changes` 是这次产生的变化记录。一条是 `{seq, id, from, to, because}`：`seq` 从 1 连续递增，`because` 是被调用的那个节点。

`look` 里：`own` 是它自己报的状态，`pinned` 是钉住的状态或 `null`，`needs`、`pools` 照写的原样，`users` 是直接需要它的节点，`causes` 见 8.6，都按编号。

错误码：`INVALID`、`NOT_FOUND`（没有这个节点，包括 `needs`、`ids` 里写的）、`STATE`（见 8.9、8.7；8.9 的错误带 `users`）、`LOOP`（见 8.8，错误带 `path`）。
