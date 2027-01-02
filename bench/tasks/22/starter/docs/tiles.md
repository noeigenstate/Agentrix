# tiles：看板的版面

`createTiles({columns})`（`src/services/tiles.js`）。`columns` 1–24。没有时钟。规则见题目第 10 节。

列 `x` 0–23，行 `y` 0–9999，都从 0 数，行往下变大；宽 `w` 1–24 列，高 `h` 1–20 行。`title` 是 0–40 个字符（按 `string.length`），不含 `U+0000`–`U+001F` 和 `U+007F`。

| 方法 | 返回 |
| --- | --- |
| `add({id, w, h, x?, y?, pinned?, title?})` | `{}`。`x`、`y` 要写就都写；`pinned` 默认 `false`，为 `true` 时必须写 `x`、`y`；否则 `INVALID`。`title` 默认空 |
| `remove({id})` | `{}` |
| `move({id, x, y})` | `{}` |
| `resize({id, w, h})` | `{}` |
| `swap({first, second})` | `{}`。两个编号相同报 `INVALID` |
| `pin({id, pinned})` | `{}` |
| `rename({id, title})` | `{}` |
| `setColumns({columns})` | `{}` |
| `pack()` | `{}` |
| `undo()`、`redo()` | `{}` |
| `tiles()` | `[{id, x, y, w, h, pinned, title}]`，按阅读顺序（10.1） |
| `size()` | `{columns, rows, used, empty}`：`rows` 是版面高度（10.1），`used` 是被占的格子数，`empty` 是高度以内空着的格子数 |
| `find({x, y})` | `{id}`，盖住这一格的牌子或 `null` |
| `near({id})` | `{left, right, above, below}`，各是编号的数组，按编号 |
| `screens({rows})` | `[{from, to, tiles}]`。`rows` 1–100 |
| `render({wide, high})` | 字符串数组，每行一个。`wide` 是一列占几个字，3–20；`high` 是一行格子占几行字，2–6 |

错误码：`INVALID`、`EXISTS`、`NOT_FOUND`（没有这块牌子）、`STATE`、`WIDE`（放在那里超出右边）、`TAKEN`（压住另一块钉住的牌子）。
