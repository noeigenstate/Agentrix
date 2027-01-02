# filter：看板上的搜索框

`createFilter({fields})`（`src/services/filter.js`）。`fields` 是 1–30 项的对象：字段名是编号，不能是 9.2 的关键字；值是类型 `text`、`number`、`flag`、`list`。没有时钟。规则见题目第 9 节。

一行 `row` 是以字段名为键的对象：`text` 是 0–2000 个字符，`number` 是有限的数，`flag` 是布尔值，`list` 是 0–50 个字符串（各 0–200 个字符）。没写和 `null` 都是没有值；出现别的字段报 `INVALID`。搜索文字 `text` 是 0–2000 个字符。

| 方法 | 返回 |
| --- | --- |
| `check({text})` | `{text, fields, limit}`：规范写法（9.11）；用到的字段（条件和排序里的，不含 `@` 引用里面的），不重复，按编号；`limit` 没写是 `null` |
| `run({text, rows})` | `{total, rows}`：`total` 是满足条件的行数，不受 `limit` 影响；`rows` 是排好、截好以后各行在参数 `rows` 里的下标，从 0 数。`rows` 参数 0–5000 行 |
| `explain({text, row})` | `{match, terms}`：`terms` 是 `[{term, match}]`，按出现的先后列出每个最小的条件，`term` 是它的规范写法，`match` 是它自己成不成立，不管外面的 `not`。`@` 引用算一个条件，不展开 |
| `save({name, text})` | `{text}`，规范写法。`name` 是编号，已有就换掉 |
| `forget({name})` | `{}` |
| `saved()` | `[{name, text}]`，规范写法，按编号 |

错误码：`INVALID`、`NOT_FOUND`（`forget` 没有这个名字）、`STATE`（见 9.10，错误带 `users`），以及读文字时的 `SYNTAX`、`UNKNOWN`、`TYPE`、`LOOP`，这四种错误都带 `at`（见 9.9）。
