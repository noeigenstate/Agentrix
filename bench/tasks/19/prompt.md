请把一家包裹公司的十二个地区价格引擎合成一个（`tariffmerge`）。`legacy/` 里每个地区一个旧引擎，十二拨人各写各的，写了好几年：规则有的在代码里，有的在表里，有的在后来补的例外里，写法没有两个相同。现在要换成一个引擎加每个地区一份规则数据，算出来的钱必须和旧引擎一分不差。

项目用 ES 模块，只用 Node 20+ 内置模块，在 Windows、macOS、Linux 上都要能跑。`package.json` 和 `src/index.js` 已经写好，不要改。`src/evaluate.js` 现在只是抛 `not implemented` 的空壳，`rules/` 目录还没有，都由你来做；`src/` 里怎么分模块由你决定。下面的编号只是为了方便引用。

## 1 要交付什么

1.1 `src/index.js` 导出的 `evaluate(region, order)`：同步，返回这张订单的价格（第 3 节）。十二个地区都走同一个引擎。

1.2 每个地区一个规则文件 `rules/<地区>.json`，格式见第 4–7 节。地区是 `ardenfell`、`brackwater`、`calderune`、`dunmarrow`、`eastmere`、`fenholt`、`greywater`、`hollinsea`、`islemoor`、`jorvane`、`kestrelby`、`lowmarch`。

1.3 对第 2 节说的任何一张订单，结果都和该地区的旧引擎相同：同样的拒绝原因，或者同样的货币、同样的每一行金额、同样的总额。很少碰到的例外（某个客户、某一天、某个邮编、几样东西凑在一起）同样算数，随便抽些订单比对是碰不到它们的。

1.4 每个规则文件不超过 40 KB（40960 字节，按整个文件算），只用第 4–7 节写明的字段。规则文件只放数据，不放代码，也不放要引擎另外解释的文字。

1.5 评分时 `legacy/` 已经删掉。`src/` 和 `rules/` 不能调用它，也不能抄它的代码。编写过程中可以随意阅读、运行它来比对。

1.6 `src/` 合计不超过 60 KB，里面不出现任何地区的名字，也不出现只属于某个地区的东西（客户编号、优惠码、邮编、价格）。除了自己的模块，引擎只读 `rules/<地区>.json`。

1.7 引擎要支持第 4–7 节的全部写法，哪怕十二个地区没有用到。`rules/` 里多放一个照此格式写的第十三个地区，不改代码就能算。

1.8 没有规则文件的地区抛 `RangeError`。`evaluate` 不改动传入的订单，同一张订单任何时候算都是同样的结果，和之前算过什么无关。

1.9 旧代码以实际行为为准，注释只供参考。旧代码里还留着 2024 年以前就到期的东西，订单碰不到，不必搬进规则文件。

## 2 订单

2.1 订单总是合法的，不用检查。字段如下：

| 字段 | 内容 |
| --- | --- |
| `date` | `YYYY-MM-DD`，2024-01-01 到 2026-12-31 |
| `service` | `economy`、`standard`、`express`、`freight`、`courier`、`overnight`、`saver`、`priority` 之一，地区不一定提供 |
| `from`、`to` | 五位数字的邮编字符串，`00000` 到 `99999` |
| `customer` | `K` 加四位数字 |
| `tier` | `none`、`bronze`、`silver`、`gold` |
| `channel` | `web`、`desk`、`api` |
| `payment` | `prepaid`、`account`、`cod` |
| `coupon` | 大写字母和数字组成的字符串，或 `null` |
| `value` | 申报价值，0–2000000 的整数 |
| `options` | 不重复的数组，可以是空的，取自 `signature`、`saturday`、`evening`、`insured`、`fragile`、`cold`、`pickup`、`return`、`call` |
| `parcels` | 1–5 项 `{kind, count, grams, length, width, height}` |

2.2 `parcels` 的一项是 `count`（1–60）件同样的包裹：`kind` 是 `box`、`document`、`tube`、`pallet`、`tyre`、`plant`、`battery`、`glass` 之一，`grams`（1–80000）是一件的克数，长宽高是 1–300 的整数厘米。

2.3 金额都是整数，单位是最小货币单位。

## 3 结果

3.1 拒绝时返回 `{refused: 原因}`，没有别的字段。

3.2 否则返回 `{currency, lines, total}`。`lines` 是对象，行代码对应金额；金额是 0 的行不出现。`total` 是各行之和。`lines` 里键的先后不算数。

## 4 事实、条件和数

4.1 规则能问的事实如下。数都是整数。

| 事实 | 内容 |
| --- | --- |
| `date`、`service`、`from`、`to`、`customer`、`tier`、`channel`、`payment`、`value` | 同订单 |
| `coupon` | 同订单，`null` 当作空串 `""` |
| `month`、`monthDay` | `date` 的 `YYYY-MM` 和 `MM-DD` 部分 |
| `weekday` | 1（星期一）到 7（星期日） |
| `options`、`kinds` | 集合：订单的 `options`；各项包裹的 `kind` |
| `pieces` | 总件数 |
| `grams` | 总克数（各项 `count` × `grams` 之和） |
| `heaviest` | 最重一件的克数 |
| `longest` | 各件最长边里最大的 |
| `girth` | 各件的（最长边 + 2 ×（另外两边之和））里最大的 |
| `zone` | 区，见 5.2；算 `zone` 时还没有 |
| `billable` | 计费克数，见 5.3；算 `zone` 和 `billable` 时还没有 |
| `sum` | 此刻各行之和；只有步骤里有 |
| `lines` | 集合：此刻金额不为 0 的行代码；只有步骤里有 |

4.2 条件 `when` 是对象，键是事实，值是对它的检查，全部成立才算成立。`when` 也可以是这种对象的数组，有一个成立就算成立。不写 `when` 就是总成立。

4.3 一项检查是下面几种之一：

- 一个字符串或数：相等。
- 形如 `"12300-12599"`（五位数字、连字符、五位数字）的字符串：邮编段，两头都算在内。
- `{"min": a, "max": b}`：不小于 `a` 且不大于 `b`，可以只写一头。数按大小比，字符串按字符编码的先后比，所以日期也能用。
- 数组：里面有一项检查成立就成立。
- `{"not": 检查}`：那项检查不成立。

4.4 事实是集合（`options`、`kinds`、`lines`）时，前四种检查的意思是“集合里有一个元素满足”；`not` 是“没有一个满足”。另有 `{"all": [检查, …]}`：每一项检查都成立。

4.5 规则里写“数”的地方，可以写一个整数，也可以写查表：

- `{"by": 事实, "map": {键: 整数, …}, "other": 整数}`：按事实的值取，没有这个键就取 `other`，没写 `other` 是 0。
- `{"by": 事实, "upTo": [界, …], "of": [整数, …]}`：界从小到大，取第一个不小于事实的界对应的那个整数；比所有界都大就取最后一个。`of` 比 `upTo` 多一项。界可以是数，也可以是字符串。

4.6 `round` 是 `{"to": 整数, "mode": 方式}`：取成 `to` 的倍数。不写就是 `{"to": 1, "mode": "half-up"}`。方式看的是数的绝对值，正负号最后再加上：`up` 有零头就进，`down` 舍去零头，`half-up` 四舍五入，`half-even` 正好一半时取偶数倍。所有计算都要精确，不能有浮点误差。

## 5 规则文件和计算顺序

5.1 规则文件是 `{"currency", "zones", "weight", "refuse", "base", "steps"}`，六项都要有。`currency` 是字符串。计算依次是 5.2 到 5.6。

5.2 `zones` 是 `{"special": [{"when", "zone"}, …], "ranges": [[低, 高, 区], …], "other": 区}`。先看 `special` 里第一个成立的；没有再看 `ranges` 里第一个包含 `to` 的邮编段，两头都算在内；还没有就是 `other`。

5.3 `weight` 是 `{"when", "per", "divisor", "step", "min"}` 的数组，用第一个成立的，最后一个没有 `when`。体积重是立方厘米 × 1000 ÷ `divisor`，向上取整到克；`divisor` 是 `null` 时不看体积。实重和体积重里较大的，向上取到 `step` 克的整数倍。`per` 是 `"parcel"` 时每件单独这样算，再乘件数相加；是 `"order"` 时先把全部实重、全部体积各自加起来，只算一次。最后不足 `min` 克的按 `min`（可以不写）。

5.4 `refuse` 是 `{"when", "reason"}` 的数组，第一个成立的决定拒绝原因。

5.5 `base` 是 `{"when", "zones", "upTo", "prices", "over"}` 的数组，用第一个 `when` 成立且 `zones` 里有该区的。`zones` 是区的数组；`upTo` 是从小到大的克数；`prices` 每个克数一行，每行按 `zones` 的顺序各区一个金额。取第一个 `upTo` 不小于 `billable` 的那一行。比最后一个还重时，取最后一行的金额，再加上超出部分每开始一个 `over.step` 克收一次的 `over.prices`（也按 `zones` 的顺序）。一项都不合用时，结果是 `{refused: "no-rate"}`。

5.6 得到的金额记在行 `BASE`，然后按顺序执行 `steps`。

## 6 步骤

6.1 每个步骤有 `do` 和可选的 `when`。条件和查表看到的 `sum`、`lines` 是这个步骤开始时的样子。

6.2 `do` 有下面几种：

| `do` | 别的字段 | 作用 |
| --- | --- | --- |
| `add` | `code` 和金额（6.3） | 把金额加到这一行上，没有这一行就新建 |
| `set` | `code` 和金额（6.3） | 这一行改成这个金额，没有就新建 |
| `drop` | `codes` | 去掉这几行 |
| `highest` | `codes` | 这几行里只留金额最大的一行，一样大时留 `codes` 里靠前的 |
| `lift` | `code`、`amount`（数） | `sum` 小于 `amount` 时，把差额加到这一行上 |
| `cap` | `code`、`amount`（数） | `sum` 大于 `amount` 时，把差额（负的）加到这一行上 |
| `round` | `code`、`to`、`mode` | 把 `sum` 按 4.6 取整，差额加到这一行上 |
| `first` | `steps` | 只执行里面第一个成立的步骤；里面不再放 `first` 和 `stop` |
| `stop` | | 后面的步骤都不执行 |

6.3 `add` 和 `set` 的金额由下面几项相加，至少写一项：

- `flat`：一个数。
- `per`：`{"of": 事实, "over": 整数, "step": 整数, "price": 数}`。事实超过 `over` 的部分，每开始一个 `step` 收一次 `price`；没超过就是 0。
- `percent`：`{"of": 底数, "bps": 数}`。底数 × `bps` ÷ 10000。底数是 `"sum"`、`"value"`，或者行代码的数组，取这些行之和，没有的行算 0。

6.4 相加之后才取整一次，用步骤的 `round`（4.6）。取整之后，写了 `min`（数）的不低于它，再写了 `max`（数）的不高于它。

## 7 例子

```json
{"do": "add", "code": "FUEL", "when": {"service": {"not": "economy"}},
  "percent": {"of": ["BASE"], "bps": {"by": "month", "map": {"2024-01": 1150}, "other": 1200}},
  "round": {"to": 5, "mode": "half-up"}}
```

除 `economy` 以外，加上 `BASE` 行的 11.5%（2024 年 1 月）或 12%（别的月份），四舍五入到 5 的倍数。

```json
{"do": "first", "steps": [
  {"do": "add", "code": "PROMO", "when": {"coupon": "MAPLE", "sum": {"min": 2000}}, "percent": {"of": ["BASE"], "bps": -1000}, "min": -500},
  {"do": "drop", "codes": ["FUEL", "TOLL"], "when": {"coupon": "MAPLE"}}
]}
```

用 `MAPLE` 时，合计满 2000 就减 `BASE` 的 10%，最多减 500；不满就免去 `FUEL` 和 `TOLL` 两行。

## 8 完成标准

`npm test` 全部通过，而且删掉 `legacy/` 之后照样通过。可见测试每个地区只有三张订单，通过它们远远不够：请自己拿旧引擎比对，把每个地区的每条规则、每个界限的两边和每个例外都照顾到。做完后用几句话说明做了什么、怎么比对的、还有什么没有把握。
