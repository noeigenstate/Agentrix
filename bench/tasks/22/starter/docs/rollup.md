# rollup：一桶一桶看读数

`createRollup({late, levels})`（`src/services/rollup.js`）。没有时钟。规则见题目第 7 节。

- `levels` 是 1–4 级 `{size, keep}`，从细到粗：`size` 1–86400 秒，后一级的 `size` 是前一级的整数倍并且更大；`keep` 1–345600000 秒，后一级不小于前一级。
- `late` 0–86400 秒，不大于第一级的 `keep`。不合以上要求都报 `INVALID`。

| 方法 | 返回 |
| --- | --- |
| `addSeries({id, kind})` | `{}`。`kind` 是 `gauge`（一般的量）或 `counter`（只增的计数器） |
| `removeSeries({id})` | `{}` |
| `add({series, points})` | `{added, replaced, late}`，三种点的个数。`points` 是 1–1000 个 `{at, value}`，`value` 是 −1000000000 到 1000000000 的整数 |
| `series()` | `[{id, kind, points, newest}]`，按编号；`points` 是收下的点数（同一时刻只算一个），`newest` 是最晚的时刻或 `null` |
| `query({series, from, to, size?, fill?})` | `{size, buckets}`。`fill` 是 `none`（默认）、`zero`、`hold` |
| `stats({series, from, to, size?})` | `{size, count, sum, min, max, average, rise, hourly}` |
| `percentile({series, from, to, size?, of, per})` | `{buckets, value}`。`of` 是 `min`、`max`、`last`，`per` 0–100 |
| `peaks({series, from, to, size?, least})` | `[{start, end, max, buckets}]`。`least` 取值同 `value` |
| `align({series, from, to, size, of, how})` | `[{start, value, missing}]`。`series` 是 1–10 个不重复的编号；`of` 是 `sum`、`min`、`max`、`first`、`last`、`rise`、`count`；`how` 是 `sum`、`min`、`max` |

带 `from`、`to` 的方法要求 `from < to`；`size` 必须是某一级的 `size`；否则 `INVALID`。

一个桶是 `{start, end, count, sum, min, max, first, last, rise}`。

错误码：`INVALID`、`EXISTS`、`NOT_FOUND`（没有这个序列）、`CONFLICT`（见 7.2、7.10）、`LIMIT`（见 7.6）。
