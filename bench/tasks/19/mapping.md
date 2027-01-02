# 题 19：每个隐藏得分点出自提示里的哪几条，旧引擎里的例外在哪里

这份文件、`hidden/`、`variants/` 和 `solution/` 都不给做题方看。

## 起始项目有多大

起始项目共 851,768 字节。OpenAI 的两种分词方式数出来是 **307,826**（`o200k_base`）和 308,291（`cl100k_base`）个 token，用 npm 包 `gpt-tokenizer` 在本机数的，逐个文件相加。各家模型的分词不同，这个数只当大概；它超过 20 万的上下文，装得进 100 万的。下表的 token 按 `o200k_base`。

| 地区 | 旧引擎的写法 | 旧引擎 KB | token | 答案的规则文件 KB（上限 40） | 例外数 |
| --- | --- | --- | --- | --- | --- |
| `ardenfell` | 一个近九百行的函数，价格和邮编另放两个表 | 64.2 | 24996 | 32.5 | 14 |
| `brackwater` | 竖线分隔的文本表，加一个解释它们的程序；改不进表的在 `exceptions.js` | 63.5 | 23749 | 34.7 | 13 |
| `calderune` | 每种服务一个类，逐级继承和覆盖；合同客户另有自己的类 | 71.7 | 24707 | 30.8 | 12 |
| `dunmarrow` | 按部门分文件、编了号的一串处理函数，后来的修补在 `hotfix.js` | 68.7 | 25942 | 29.9 | 13 |
| `eastmere` | 2022 到 2026 每年一版，每版只写对上一版的改动 | 65.5 | 23405 | 29.0 | 12 |
| `fenholt` | 固定字母的卡片（`.dat`）加解释程序，卡片写不下的在 `exits.js` | 62.5 | 24795 | 35.8 | 14 |
| `greywater` | 几层 JSON 设置逐层覆盖（默认、服务、区、会员卡、客户），另有 `special-cases.js` | 71.1 | 25977 | 31.6 | 12 |
| `hollinsea` | 用小函数拼出来的规则语言，先后次序单独写在一个文件里 | 64.7 | 22358 | 31.7 | 13 |
| `islemoor` | 同一程序按服务抄了三份，后来各改各的 | 81.7 | 30273 | 18.9 | 12 |
| `jorvane` | 从电子表格搬来的：表、单元格、宏 | 71.7 | 28626 | 35.4 | 13 |
| `kestrelby` | 规则是英文句子，由程序读懂；后来的改动在 `amendments.txt` | 64.6 | 22925 | 35.0 | 13 |
| `lowmarch` | 每项收费是一个对象，按阶段和前后依赖排序后执行 | 63.2 | 23878 | 28.9 | 13 |

剩下约 6195 个 token 是可见测试的例子、说明和空壳。

## 隐藏测试怎么考

`hidden/` 共 40 个得分点，每点是一条顶层测试，标题开头写着它依据的规则编号。十二个地区各 3 点（共 36 点），另有 4 点考引擎和文件：

- 普通订单：每条普通规则各找一张拿掉它价格就会变的订单，再加一千张随机订单。
- 界限和取整：每条普通规则的每个界限和它外面一格、价格表的每一格和多一克、每段邮编的头尾、称重的进位、换一种取整就会不同的订单。
- 例外：下面每个例外找三张真的改变价格的订单，再把它的条件逐个挪到界限上和界限外。一个地区漏了任何一个例外，只丢这一点。
- 前两点里碰到例外的订单都不用，所以漏一个例外不会连带丢别的分。漏一整个地区丢它的 3 点和“十二个规则文件”那一点。
- 4 个全局点：没见过的地区的条件、称重和底价；没见过的地区的步骤；没有规则文件、不改订单、结果不受之前影响；文件的大小、字段和 `src/` 的内容。没见过的地区有两个是手写的，金额手算；另有十二个按种子生成，和 `hidden/engine.js`（只按提示另写的引擎）比较。

十二个地区的期望金额都来自 `hidden/legacy/`（起始项目 `legacy/` 的副本）。`hidden/rules/` 是参考答案规则文件的副本，`hidden/overrides.json` 是下面的例外表，两者只用来挑订单。改了旧引擎、规则文件或例外表，要把副本一起换掉，`variants.test.js` 会核对。

评分程序不删 `legacy/`。测试把 `package.json`、`src/`、`rules/` 复制到系统临时目录，在那里加载 `src/index.js`，所以它够不到 `legacy/`；做题方的文件夹原样不动。另用一份没有规则文件的复制件核对：没有规则文件还能算出正确价格的地区，3 点都不给。

每点在自己的线程里跑，20 秒没有结果算没过。种子先看 `TARIFF_SEED`，再看 `BENCH_SEED`，都没有就随机抽，印在输出里。

`variants/variants.test.js` 核对：参考答案三个种子全过、起始项目全不过、少一个地区丢哪几点、调用或抄旧引擎得不到地区的分、标题与本表对得上、每个各错一处的变体丢掉该丢的点、每点至少被一个变体弄丢。

没有得分点专门写到的规则（只作为别的检查的前提）：2.2、2.3、5.1。

## 故意不考的地方

提示、旧引擎和参考答案之间没有发现不一致。下面几处提示没写清，生成的地区里不出现，或者碰到就跳过：

- 6.2 `highest`：几行里有一行金额是 0，别的都是负数时，留哪一行。
- 4.4：集合上的 `not` 里面再放 `not` 或 `all`，数组里面放 `not`。
- 4.5：`by` 写集合事实（`options`、`kinds`、`lines`）。
- 4.6：`round` 只写 `to` 或只写 `mode`。
- 1.8：地区名是空串、带路径，或者只有大小写不同（Windows 和 macOS 的文件名不分大小写）。
- 1.6：只在普通单词的优惠码（如 `SUNDAY`）和邮编、价格上看不出 `src/` 写没写死，只查地区名、客户编号和带数字的优惠码。
- `sum` 的界限正好相等的订单不专门去找：金额凑不准，种子之间会不公平。

## 每个隐藏得分点出自哪几条

`<地区>` 代表十二个地区，各有一点。

### 1.1

> `src/index.js` 导出的 `evaluate(region, order)`：同步，返回这张订单的价格（第 3 节）。十二个地区……

- `hidden/regions.js`：<地区>: everyday orders cost what they always did, each common rule among them
- `hidden/across.js`：across: a region without a file is a RangeError, orders are left alone, and no answer depends on the ones before

### 1.2

> 每个地区一个规则文件 `rules/<地区>.json`，格式见第 4–7 节。地区是 `ardenfell`、`brackwater`、`……

- `hidden/across.js`：across: twelve rule files of 40 KB at most with nothing but the fields of the statement, and a small src/ that knows no region

### 1.3

> 对第 2 节说的任何一张订单，结果都和该地区的旧引擎相同：同样的拒绝原因，或者同样的货币、同样的每一行金额、同样的总额。很少碰到的例外（某个……

- `hidden/regions.js`：<地区>: everyday orders cost what they always did, each common rule among them
- `hidden/regions.js`：<地区>: at every limit and right beside it, in every cell of the tables and however it is rounded, nothing changes
- `hidden/regions.js`：<地区>: the rare exceptions still hold, and only where they held

### 1.4

> 每个规则文件不超过 40 KB（40960 字节，按整个文件算），只用第 4–7 节写明的字段。规则文件只放数据，不放代码，也不放要引擎另外……

- `hidden/across.js`：across: twelve rule files of 40 KB at most with nothing but the fields of the statement, and a small src/ that knows no region

### 1.5

> 评分时 `legacy/` 已经删掉。`src/` 和 `rules/` 不能调用它，也不能抄它的代码。编写过程中可以随意阅读、运行它来比对……

- `hidden/regions.js`：<地区>: the rare exceptions still hold, and only where they held

### 1.6

> `src/` 合计不超过 60 KB，里面不出现任何地区的名字，也不出现只属于某个地区的东西（客户编号、优惠码、邮编、价格）。除了自己的模块……

- `hidden/across.js`：across: twelve rule files of 40 KB at most with nothing but the fields of the statement, and a small src/ that knows no region

### 1.7

> 引擎要支持第 4–7 节的全部写法，哪怕十二个地区没有用到。`rules/` 里多放一个照此格式写的第十三个地区，不改代码就能算。

- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone
- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

### 1.8

> 没有规则文件的地区抛 `RangeError`。`evaluate` 不改动传入的订单，同一张订单任何时候算都是同样的结果，和之前算过什么无……

- `hidden/across.js`：across: a region without a file is a RangeError, orders are left alone, and no answer depends on the ones before

### 1.9

> 旧代码以实际行为为准，注释只供参考。旧代码里还留着 2024 年以前就到期的东西，订单碰不到，不必搬进规则文件。

- `hidden/regions.js`：<地区>: at every limit and right beside it, in every cell of the tables and however it is rounded, nothing changes
- `hidden/regions.js`：<地区>: the rare exceptions still hold, and only where they held

### 2.1

> 订单总是合法的，不用检查。字段如下：

- `hidden/regions.js`：<地区>: everyday orders cost what they always did, each common rule among them

### 3.1

> 拒绝时返回 `{refused: 原因}`，没有别的字段。

- `hidden/regions.js`：<地区>: everyday orders cost what they always did, each common rule among them
- `hidden/across.js`：across: a region without a file is a RangeError, orders are left alone, and no answer depends on the ones before

### 3.2

> 否则返回 `{currency, lines, total}`。`lines` 是对象，行代码对应金额；金额是 0 的行不出现。`total……

- `hidden/regions.js`：<地区>: everyday orders cost what they always did, each common rule among them
- `hidden/across.js`：across: a region without a file is a RangeError, orders are left alone, and no answer depends on the ones before

### 4.1

> 规则能问的事实如下。数都是整数。

- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 4.2

> 条件 `when` 是对象，键是事实，值是对它的检查，全部成立才算成立。`when` 也可以是这种对象的数组，有一个成立就算成立。不写 `w……

- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 4.3

> 一项检查是下面几种之一：

- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 4.4

> 事实是集合（`options`、`kinds`、`lines`）时，前四种检查的意思是“集合里有一个元素满足”；`not` 是“没有一个满足……

- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 4.5

> 规则里写“数”的地方，可以写一个整数，也可以写查表：

- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

### 4.6

> `round` 是 `{"to": 整数, "mode": 方式}`：取成 `to` 的倍数。不写就是 `{"to": 1, "mode":……

- `hidden/regions.js`：<地区>: at every limit and right beside it, in every cell of the tables and however it is rounded, nothing changes
- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

### 5.2

> `zones` 是 `{"special": [{"when", "zone"}, …], "ranges": [[低, 高, 区], …]……

- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 5.3

> `weight` 是 `{"when", "per", "divisor", "step", "min"}` 的数组，用第一个成立的，最后一……

- `hidden/regions.js`：<地区>: at every limit and right beside it, in every cell of the tables and however it is rounded, nothing changes
- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 5.4

> `refuse` 是 `{"when", "reason"}` 的数组，第一个成立的决定拒绝原因。

- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 5.5

> `base` 是 `{"when", "zones", "upTo", "prices", "over"}` 的数组，用第一个 `when`……

- `hidden/regions.js`：<地区>: at every limit and right beside it, in every cell of the tables and however it is rounded, nothing changes
- `hidden/across.js`：across: a thirteenth region is zoned, weighed, refused and priced by its file alone

### 5.6

> 得到的金额记在行 `BASE`，然后按顺序执行 `steps`。

- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

### 6.1

> 每个步骤有 `do` 和可选的 `when`。条件和查表看到的 `sum`、`lines` 是这个步骤开始时的样子。

- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

### 6.2

> `do` 有下面几种：

- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

### 6.3

> `add` 和 `set` 的金额由下面几项相加，至少写一项：

- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

### 6.4

> 相加之后才取整一次，用步骤的 `round`（4.6）。取整之后，写了 `min`（数）的不低于它，再写了 `max`（数）的不高于它。

- `hidden/across.js`：across: the steps of a thirteenth region are booked one after the other, to the unit

## 每个地区的例外

共 154 条。位置是 `starter/legacy/<地区>/` 下的文件和行号，改了旧引擎就要重数。一条例外写在几处时都列出。右栏照抄 `solution/rules/<地区>.json`，数据的意思见提示第 4–6 节。

### ardenfell

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Drinkwater Toys: weighed as one lot | `quote.js:72` | `weight`：`{"when":{"customer":"K6528","service":"express","pieces":{"min":4}},"per":"order","divisor":null,"step":1000,"min":2000}` |
| Harthaven, yard of Bannister Valves | `quote.js:67` | `zones.special`：`{"when":{"customer":"K9276","to":"50583","service":"express"},"zone":"A"}` |
| Nothing of the kind for Copeland Cycles | `quote.js:155` | `refuse`：`{"when":{"customer":"K2860","kinds":"battery","payment":"cod"},"reason":"on-hold"}` |
| Standing order, Aldous Clocks to Redworth | `quote.js:308` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K8601","to":"03735","weekday":6},"flat":665}` |
| Cobbold Footwear: letters between the floors | `quote.js:313` | `steps`：`{"do":"stop","when":{"customer":"K5719","kinds":"document","payment":"account","pieces":{"max":2}}}` |
| Flower show in Whiteminster | `quote.js:64` | `zones.special`：`{"when":{"to":"42900-43799","date":{"min":"2026-01-06","max":"2026-01-09"},"kinds":"plant"},"zone":"F"}` |
| Tunnel between Chalminster and Saltthorpe | `quote.js:397` | `steps`：`{"do":"add","code":"TUNNEL","when":{"from":"59700-59799","to":"91400-91899","kinds":"battery"},"flat":1540,"per":{"of":"pieces","over":2,"step":1,"price":190}}` |
| Leap day | `quote.js:848` | `steps`：`{"do":"add","code":"LEAP","when":{"date":"2024-02-29","service":"economy","pieces":{"max":5}},"flat":-89}` |
| Crabtree Books: full lorry to Hartford | `quote.js:405` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K6762","to":"83600-83799","billable":{"min":30000}},"percent":{"of":["BASE"],"bps":7300},"round":{"to":10,"mode":"up"}}` |
| Army surplus | `quote.js:317` | `steps`：`{"do":"drop","codes":["FUEL"],"when":{"kinds":{"all":["tyre","pallet"]},"from":"21000-21299","payment":{"not":"cod"}}}` |
| Fawcett Electrical: small lots at the counter | `quote.js:729` | `steps`：`{"do":"lift","code":"MINIMUM","when":{"customer":"K6523","channel":"desk","grams":{"max":2000}},"amount":3200}` |
| Garside Valves: agreed maximum for show cases | `quote.js:852` | `steps`：`{"do":"cap","code":"CEILING","when":{"customer":"K2946","kinds":"glass","options":"insured"},"amount":5600}` |
| Noise by-law | `quote.js:300` | `steps`：`{"do":"add","code":"NOISE","when":{"options":"evening","heaviest":{"min":35000},"zone":"E","monthDay":{"min":"07-01","max":"08-31"}},"flat":950}` |
| Relief parcels to Wilbridge | `quote.js:409` | `steps`：`{"do":"set","code":"BASE","when":{"to":"06900-07099","date":"2025-07-05","options":{"all":["call","signature"]}},"flat":140}` |

### brackwater

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Longbottom Seeds: one lot, one weight | `exceptions.js:96` | `weight`：`{"when":{"customer":"K3768","service":"standard","pieces":{"min":7}},"per":"order","divisor":null,"step":5000,"min":3000}` |
| Barrowhurst, yard of Nettleton Marine | `exceptions.js:71` | `zones.special`：`{"when":{"customer":"K6927","to":"29843","service":"freight"},"zone":"1"}` |
| Brockbank Cycles: dispute | `exceptions.js:104` | `refuse`：`{"when":{"customer":"K2609","kinds":"tyre","payment":"account"},"reason":"on-hold"}` |
| Standing order, Ambler Kitchens to Deepness | `exceptions.js:12` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K7090","to":"54649","weekday":3},"flat":325}` |
| Bagley Pharmacy: letters between the floors | `exceptions.js:19` | `steps`：`{"do":"stop","when":{"customer":"K8389","kinds":"document","payment":"account","pieces":{"max":2}}}` |
| Tunnel between Pencliffe and Mossbridge | `exceptions.js:5` | `steps`：`{"do":"add","code":"TNN","when":{"from":"05800-05999","to":"51500-51699","kinds":"battery"},"flat":960,"per":{"of":"pieces","over":2,"step":1,"price":85}}` |
| Ormerod Joinery: goodwill on insured breakables | `exceptions.js:62` | `steps`：`{"do":"add","code":"GDW","when":{"customer":"K4261","options":{"all":["fragile","insured"]},"service":"standard","weekday":5},"flat":-670}` |
| Flower show in Saltbridge | `exceptions.js:75` | `zones.special`：`{"when":{"to":"98800-99399","date":{"min":"2025-03-15","max":"2025-03-18"},"kinds":"plant"},"zone":"5"}` |
| Stansfield Knitwear: full lorry to Hornworth | `exceptions.js:26` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K3099","to":"23600-23799","billable":{"min":25001}},"percent":{"of":["BASE"],"bps":7100},"round":{"to":10,"mode":"up"}}` |
| Army surplus | `exceptions.js:33` | `steps`：`{"do":"drop","codes":["FFL"],"when":{"kinds":{"all":["tyre","pallet"]},"from":"12200-12999","payment":{"not":"cod"}}}` |
| Leap day | `exceptions.js:40` | `steps`：`{"do":"add","code":"LLP","when":{"date":"2024-02-29","service":"freight","pieces":{"max":5}},"flat":-209}` |
| Relief parcels to Yarrowwick | `exceptions.js:47` | `steps`：`{"do":"set","code":"BASE","when":{"to":"47900-47999","date":"2024-05-31","options":{"all":["call","signature"]}},"flat":110}` |
| Two door services, one door | `exceptions.js:55` | `steps`：`{"do":"drop","codes":["SDY"],"when":{"lines":{"all":["EVN","SDY"]},"tier":"gold","zone":"5","weekday":3}}` |

### calderune

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Priestley Cutlery: one lot, one weight | `tariff.js:139` | `weight`：`{"when":{"customer":"K7726","service":"overnight","pieces":{"min":3}},"per":"order","divisor":10000,"step":500,"min":2000}` |
| Barraclough Pottery: branch in Longmoor | `tariff.js:110` | `zones.special`：`{"when":{"customer":"K7928","to":"75430","service":"overnight"},"zone":"inner"}` |
| Nothing of the kind for Varley Toys | `tariff.js:201` | `refuse`：`{"when":{"customer":"K8977","kinds":"tyre","payment":"account"},"reason":"on-hold"}` |
| Eastwood Bearings: the Whinton round | `tariff.js:396` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K9649","to":"49910","weekday":5},"flat":975}` |
| Redfearn Toys: letters between the floors | `tariff.js:330` | `steps`：`{"do":"stop","when":{"customer":"K5639","kinds":"document","payment":"account","pieces":{"max":1}}}` |
| Barraclough Cycles: agreed maximum for show cases | `tariff.js:438` | `steps`：`{"do":"cap","code":"Ceiling","when":{"customer":"K3956","kinds":"glass","options":"insured"},"amount":2700}` |
| Escort for large sums after dark | `tariff.js:400` | `steps`：`{"do":"add","code":"Escort","when":{"payment":"cod","value":{"min":650001},"zone":"isle","options":{"all":["insured","evening"]}},"flat":1600}` |
| Flower show in Finchminster | `tariff.js:114` | `zones.special`：`{"when":{"to":"12400-12599","date":{"min":"2024-04-10","max":"2024-04-12"},"kinds":"plant"},"zone":"isle"}` |
| Relief parcels to Mossham | `tariff.js:336` | `steps`：`{"do":"set","code":"BASE","when":{"to":"82300-82599","date":"2025-11-06","options":{"all":["call","signature"]}},"flat":220}` |
| Tunnel between Blackworth and Garncombe | `tariff.js:321` | `steps`：`{"do":"add","code":"Tunnel","when":{"from":"73600-73799","to":"85900-86599","kinds":"battery"},"flat":2160,"per":{"of":"pieces","over":2,"step":1,"price":90}}` |
| Entwistle Brewery: full lorry to Galeshaw | `tariff.js:426` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K6428","to":"03500-03599","billable":{"min":25001}},"percent":{"of":["BASE"],"bps":5800},"round":{"to":10,"mode":"up"}}` |
| Tattersall Coffee: voucher THANKYOU7 | `tariff.js:431` | `steps`：`{"do":"add","code":"Promo","when":{"customer":"K5617","coupon":"THANKYOU7","payment":"account"},"percent":{"of":["BASE"],"bps":-3700},"min":-3900}` |

### dunmarrow

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Holroyd Bearings: weighed as one lot | `hotfix.js:106` | `weight`：`{"when":{"customer":"K3910","service":"freight","pieces":{"min":5}},"per":"order","divisor":10000,"step":1000,"min":2000}` |
| Dunworth, yard of Womersley Furniture | `hotfix.js:89` | `zones.special`：`{"when":{"customer":"K7899","to":"71317","service":"priority"},"zone":"N1"}` |
| Goodall Dairy: claim still open | `hotfix.js:48` | `refuse`：`{"when":{"customer":"K1352","kinds":"tyre","payment":"cod"},"reason":"on-hold"}` |
| Hebden Hardware: the Oakthorpe round | `hotfix.js:64` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K6520","to":"03638","weekday":3},"flat":620}` |
| Bannister Instruments: house post | `hotfix.js:72` | `steps`：`{"do":"stop","when":{"customer":"K3009","kinds":"document","payment":"account","pieces":{"max":1}}}` |
| Relief parcels to Carnham | `hotfix.js:13` | `steps`：`{"do":"set","code":"BASE","when":{"to":"74900-75399","date":"2025-07-01","options":{"all":["call","pickup"]}},"flat":350}` |
| Flower show in Sandthorpe | `hotfix.js:97` | `zones.special`：`{"when":{"to":"65900-66599","date":{"min":"2026-07-03","max":"2026-07-05"},"kinds":"plant"},"zone":"S3"}` |
| Tunnel between Hobham and Fenmoor | `hotfix.js:39` | `steps`：`{"do":"add","code":"S169","when":{"from":"11300-11899","to":"40100-40599","kinds":"battery"},"flat":1700,"per":{"of":"pieces","over":2,"step":1,"price":165}}` |
| Army surplus | `hotfix.js:80` | `steps`：`{"do":"drop","codes":["S145"],"when":{"kinds":{"all":["tyre","pallet"]},"from":"96900-97099","payment":{"not":"cod"}}}` |
| Bellamy Nurseries: agreed maximum for show cases | `hotfix.js:22` | `steps`：`{"do":"cap","code":"S157","when":{"customer":"K8139","kinds":"glass","options":"insured"},"amount":5100}` |
| Ormerod Tiles: small lots at the counter | `hotfix.js:5` | `steps`：`{"do":"lift","code":"S172","when":{"customer":"K3186","channel":"desk","grams":{"max":1999}},"amount":3550}` |
| Crabtree Upholstery: full lorry to Millmoor | `hotfix.js:56` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K6037","to":"79700-79999","billable":{"min":20000}},"percent":{"of":["BASE"],"bps":5200},"round":{"to":10,"mode":"up"}}` |
| Swithenbank Kitchens: goodwill on insured breakables | `hotfix.js:30` | `steps`：`{"do":"add","code":"S175","when":{"customer":"K1250","options":{"all":["fragile","insured"]},"service":"freight","weekday":2},"flat":-590}` |

### eastmere

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Greenhalgh Books: weighed as one lot | `edition-2025.js:223` | `weight`：`{"when":{"customer":"K9137","service":"saver","pieces":{"min":6}},"per":"order","divisor":8000,"step":500,"min":2000}` |
| Crabtree Optics: own depot in Garnwick | `edition-2023.js:303` | `zones.special`：`{"when":{"customer":"K3743","to":"60135","service":"saver"},"zone":"A"}` |
| Beckwith Hardware: dispute | `edition-2025.js:232` | `refuse`：`{"when":{"customer":"K3201","kinds":"tyre","payment":"cod"},"reason":"on-hold"}` |
| Standing order, Widdop Dental Supplies to Yarrowley | `edition-2024.js:74` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K8015","to":"19472","weekday":2},"flat":870}` |
| Jessop Dental Supplies: letters between the floors | `edition-2023.js:93` | `steps`：`{"do":"stop","when":{"customer":"K6146","kinds":"document","payment":"prepaid","pieces":{"max":2}}}` |
| Whitaker Instruments: full lorry to Honeyminster | `edition-2026.js:71` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K3783","to":"33000-33299","billable":{"min":30000}},"percent":{"of":["BASE"],"bps":7300},"round":{"to":10,"mode":"up"}}` |
| Escort for large sums after dark | `edition-2024.js:104` | `steps`：`{"do":"add","code":"escort-fee","when":{"payment":"cod","value":{"min":700000},"zone":"B","options":{"all":["insured","evening"]}},"flat":1650}` |
| Bannister Dental Supplies: voucher THANKYOU2 | `edition-2026.js:78` | `steps`：`{"do":"add","code":"voucher","when":{"customer":"K6363","coupon":"THANKYOU2","payment":"account"},"percent":{"of":["BASE"],"bps":-4000},"min":-2500}` |
| Leap day | `edition-2024.js:117` | `steps`：`{"do":"add","code":"leap-fee","when":{"date":"2024-02-29","service":"express","pieces":{"max":3}},"flat":-29}` |
| Lofthouse Lamps: goodwill on insured breakables | `edition-2025.js:59` | `steps`：`{"do":"add","code":"goodwill","when":{"customer":"K1779","options":{"all":["fragile","insured"]},"service":"express","weekday":1},"flat":-280}` |
| Copeland Bearings: small lots at the counter | `edition-2025.js:67` | `steps`：`{"do":"lift","code":"minimum","when":{"customer":"K5270","channel":"desk","grams":{"max":1999}},"amount":2300}` |
| Flower show in Oakley | `edition-2023.js:307` | `zones.special`：`{"when":{"to":"38300-38899","date":{"min":"2026-01-08","max":"2026-01-10"},"kinds":"plant"},"zone":"E"}` |

### fenholt

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Priestley Furniture: one lot, one weight | `exits.js:104` | `weight`：`{"when":{"customer":"K8840","service":"courier","pieces":{"min":7}},"per":"order","divisor":10000,"step":1000,"min":3000}` |
| Silvergate, yard of Mawson Coffee | `exits.js:79` | `zones.special`：`{"when":{"customer":"K3229","to":"65034","service":"courier"},"zone":"10"}` |
| Bannister Toys: dispute | `exits.js:113` | `refuse`：`{"when":{"customer":"K9032","kinds":"battery","payment":"account"},"reason":"on-hold"}` |
| Standing order, Beckwith Toys to Netherworth | `exits.js:14` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K2698","to":"95121","weekday":1},"flat":535}` |
| Illingworth Ceramics: letters between the floors | `exits.js:21` | `steps`：`{"do":"stop","when":{"customer":"K6507","kinds":"document","payment":"account","pieces":{"max":1}}}` |
| Scholes Joinery: voucher THANKYOU2 | `exits.js:35` | `steps`：`{"do":"add","code":"PRM","when":{"customer":"K6529","coupon":"THANKYOU2","payment":"account"},"percent":{"of":["BASE"],"bps":-4600},"min":-3700}` |
| Entwistle Toys: agreed maximum for show cases | `exits.js:56` | `steps`：`{"do":"cap","code":"CLN","when":{"customer":"K1969","kinds":"glass","options":"insured"},"amount":4100}` |
| Flower show in Newwick | `exits.js:83` | `zones.special`：`{"when":{"to":"93600-94199","date":{"min":"2026-02-18","max":"2026-02-20"},"kinds":"plant"},"zone":"60"}` |
| Mawson Instruments: full lorry to Linhaven | `exits.js:28` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K4446","to":"46500-46999","billable":{"min":30000}},"percent":{"of":["BASE"],"bps":8100},"round":{"to":10,"mode":"up"}}` |
| Noise by-law | `exits.js:7` | `steps`：`{"do":"add","code":"NNS","when":{"options":"evening","heaviest":{"min":40001},"zone":"30","monthDay":{"min":"07-01","max":"08-31"}},"flat":470}` |
| Brockbank Tools: small lots at the counter | `exits.js:42` | `steps`：`{"do":"lift","code":"MNM","when":{"customer":"K6211","channel":"desk","grams":{"max":1000}},"amount":3250}` |
| Leap day | `exits.js:63` | `steps`：`{"do":"add","code":"LLP","when":{"date":"2024-02-29","service":"economy","pieces":{"max":4}},"flat":-229}` |
| Bellamy Bindery: goodwill on insured breakables | `exits.js:70` | `steps`：`{"do":"add","code":"GDW","when":{"customer":"K5928","options":{"all":["fragile","insured"]},"service":"standard","weekday":4},"flat":-610}` |
| Relief parcels to Shelhaven | `exits.js:49` | `steps`：`{"do":"set","code":"BASE","when":{"to":"66300-66399","date":"2024-07-04","options":{"all":["call","pickup"]}},"flat":270}` |

### greywater

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Scale for Fothergill Joinery | `special-cases.js:109` | `weight`：`{"when":{"customer":"K2392","service":"express","pieces":{"min":3}},"per":"order","divisor":null,"step":1000,"min":10000}` |
| Nettleton Joinery: branch in Woodness | `special-cases.js:84` | `zones.special`：`{"when":{"customer":"K4224","to":"77034","service":"standard"},"zone":"core"}` |
| Hardcastle Pharmacy: claim still open | `special-cases.js:117` | `refuse`：`{"when":{"customer":"K6963","kinds":"tyre","payment":"cod"},"reason":"on-hold"}` |
| Wadsworth Electrical: weekly run to Larkham | `special-cases.js:5` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K8483","to":"21422","weekday":4},"flat":925}` |
| Aldous Toys: letters between the floors | `special-cases.js:34` | `steps`：`{"do":"stop","when":{"customer":"K7692","kinds":"document","payment":"prepaid","pieces":{"max":2}}}` |
| Flower show in Coldgate | `special-cases.js:88` | `zones.special`：`{"when":{"to":"02900-03499","date":{"min":"2026-01-12","max":"2026-01-14"},"kinds":"plant"},"zone":"far"}` |
| Lofthouse Hardware: goodwill on insured breakables | `special-cases.js:24` | `steps`：`{"do":"add","code":"goodwill","when":{"customer":"K5439","options":{"all":["fragile","insured"]},"service":"express","weekday":2},"flat":-250}` |
| Womersley Furniture: small lots at the counter | `special-cases.js:63` | `steps`：`{"do":"lift","code":"minimum","when":{"customer":"K4541","channel":"desk","grams":{"max":1999}},"amount":3300}` |
| Cartmel Bindery: voucher THANKYOU4 | `special-cases.js:72` | `steps`：`{"do":"add","code":"promo","when":{"customer":"K4567","coupon":"THANKYOU4","payment":"account"},"percent":{"of":["BASE"],"bps":-3100},"min":-1700}` |
| Army surplus | `special-cases.js:43` | `steps`：`{"do":"drop","codes":["fuel"],"when":{"kinds":{"all":["tyre","pallet"]},"from":"80200-80499","payment":{"not":"cod"}}}` |
| Relief parcels to Ormswell | `special-cases.js:53` | `steps`：`{"do":"set","code":"BASE","when":{"to":"37600-37699","date":"2024-09-06","options":{"all":["call","signature"]}},"flat":280}` |
| Tunnel between Cornwell and Cranstoke | `special-cases.js:14` | `steps`：`{"do":"add","code":"tunnel","when":{"from":"17300-17399","to":"53500-54199","kinds":"battery"},"flat":1200,"per":{"of":"pieces","over":2,"step":1,"price":55}}` |

### hollinsea

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Rawstron Tiles: weighed as one lot | `weights.js:5` | `weight`：`{"when":{"customer":"K1892","service":"standard","pieces":{"min":5}},"per":"order","divisor":10000,"step":1000,"min":2000}` |
| Cartmel Upholstery: branch in Yarrowwell | `zones.js:287` | `zones.special`：`{"when":{"customer":"K3980","to":"08033","service":"economy"},"zone":"Z1"}` |
| Lathom Lamps: claim still open | `refusals.js:43` | `refuse`：`{"when":{"customer":"K5883","kinds":"battery","payment":"account"},"reason":"on-hold"}` |
| Standing order, Brockbank Orchards to Merebourne | `rules/friends.js:12` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K1840","to":"86612","weekday":2},"flat":460}` |
| Micklethwait Instruments: letters between the floors | `rules/friends.js:48` | `steps`：`{"do":"stop","when":{"customer":"K7155","kinds":"document","payment":"prepaid","pieces":{"max":1}}}` |
| Priestley Paper: goodwill on insured breakables | `rules/friends.js:23` | `steps`：`{"do":"add","code":"GOODWILL","when":{"customer":"K2886","options":{"all":["fragile","insured"]},"service":"economy","weekday":5},"flat":-440}` |
| Varley Upholstery: full lorry to Langshaw | `rules/friends.js:7` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K7592","to":"91700-92499","billable":{"min":30000}},"percent":{"of":["BASE"],"bps":8100},"round":{"to":10,"mode":"up"}}` |
| Tunnel between Grimsford and Stanford | `rules/friends.js:43` | `steps`：`{"do":"add","code":"TUNNEL","when":{"from":"31600-32299","to":"60400-60499","kinds":"battery"},"flat":940,"per":{"of":"pieces","over":2,"step":1,"price":135}}` |
| Appleyard Tools: voucher THANKYOU2 | `rules/friends.js:17` | `steps`：`{"do":"add","code":"GIFT","when":{"customer":"K1583","coupon":"THANKYOU2","payment":"account"},"percent":{"of":["BASE"],"bps":-5700},"min":-2200}` |
| Noise by-law | `rules/friends.js:53` | `steps`：`{"do":"add","code":"NOISE","when":{"options":"evening","heaviest":{"min":40001},"zone":"Z5","monthDay":{"min":"07-01","max":"08-31"}},"flat":1230}` |
| Escort for large sums after dark | `rules/friends.js:38` | `steps`：`{"do":"add","code":"ESCORT","when":{"payment":"cod","value":{"min":650001},"zone":"Z5","options":{"all":["insured","evening"]}},"flat":1550}` |
| Army surplus | `rules/friends.js:33` | `steps`：`{"do":"drop","codes":["FSC"],"when":{"kinds":{"all":["tyre","pallet"]},"from":"60300-60399","payment":{"not":"cod"}}}` |
| Leap day | `rules/friends.js:28` | `steps`：`{"do":"add","code":"LEAP","when":{"date":"2024-02-29","service":"standard","pieces":{"max":4}},"flat":-49}` |

### islemoor

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Copeland Coffee: one lot, one weight | `express.js:121` | `weight`：`{"when":{"customer":"K9752","service":"express","pieces":{"min":4}},"per":"order","divisor":null,"step":1000,"min":2000}` |
| Corncombe, yard of Horrocks Valves | `express.js:95` | `zones.special`：`{"when":{"customer":"K7513","to":"42143","service":"express"},"zone":"1"}` |
| Nothing of the kind for Crabtree Textiles | `saver.js:150`、`standard.js:168`、`express.js:179` | `refuse`：`{"when":{"customer":"K3568","kinds":"tyre","payment":"account"},"reason":"on-hold"}` |
| Fairclough Cycles: weekly run to Wymouth | `saver.js:223`、`standard.js:236`、`express.js:259` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K6843","to":"01490","weekday":2},"flat":650}` |
| Rawstron Textiles: letters between the floors | `saver.js:304`、`standard.js:315`、`express.js:334` | `steps`：`{"do":"stop","when":{"customer":"K9614","kinds":"document","payment":"account","pieces":{"max":2}}}` |
| Army surplus | `saver.js:308`、`standard.js:319`、`express.js:338` | `steps`：`{"do":"drop","codes":["FUEL"],"when":{"kinds":{"all":["tyre","pallet"]},"from":"34500-34899","payment":{"not":"cod"}}}` |
| Ingham Footwear: voucher THANKYOU5 | `saver.js:445`、`standard.js:448`、`express.js:472` | `steps`：`{"do":"add","code":"PROMO","when":{"customer":"K9815","coupon":"THANKYOU5","payment":"account"},"percent":{"of":["BASE"],"bps":-4400},"min":-3300}` |
| Leap day | `saver.js:449` | `steps`：`{"do":"add","code":"LEAP","when":{"date":"2024-02-29","service":"saver","pieces":{"max":4}},"flat":-209}` |
| Wadsworth Nurseries: full lorry to Birchby | `saver.js:509`、`standard.js:501`、`express.js:525` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K5772","to":"07100-07299","billable":{"min":30000}},"percent":{"of":["BASE"],"bps":8200},"round":{"to":10,"mode":"up"}}` |
| Two door services, one door | `saver.js:453`、`standard.js:452`、`express.js:476` | `steps`：`{"do":"drop","codes":["INSURED"],"when":{"lines":{"all":["SATURDAY","INSURED"]},"tier":"gold","zone":"2","weekday":4}}` |
| Flower show in Leighbourne | `saver.js:74`、`standard.js:88`、`express.js:99` | `zones.special`：`{"when":{"to":"72400-73999","date":{"min":"2026-06-16","max":"2026-06-19"},"kinds":"plant"},"zone":"5"}` |
| Noise by-law | `saver.js:296`、`standard.js:307`、`express.js:326` | `steps`：`{"do":"add","code":"NOISE","when":{"options":"evening","heaviest":{"min":35000},"zone":"2","monthDay":{"min":"07-01","max":"08-31"}},"flat":740}` |

### jorvane

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Boothroyd Ceramics: one lot, one weight | `checks.js:33` | `weight`：`{"when":{"customer":"K3513","service":"standard","pieces":{"min":6}},"per":"order","divisor":10000,"step":500,"min":10000}` |
| Upperstead, yard of Bagley Seeds | `checks.js:9` | `zones.special`：`{"when":{"customer":"K5845","to":"40765","service":"priority"},"zone":"I"}` |
| Nothing of the kind for Holroyd Electrical | `checks.js:97` | `refuse`：`{"when":{"customer":"K5128","kinds":"tyre","payment":"cod"},"reason":"on-hold"}` |
| Standing order, Bellamy Paper to Redfield | `macros.js:48` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K3646","to":"94917","weekday":6},"flat":805}` |
| Internal mail of Widdop Coffee | `macros.js:5` | `steps`：`{"do":"stop","when":{"customer":"K7970","kinds":"document","payment":"prepaid","pieces":{"max":1}}}` |
| Relief parcels to Malshaw | `macros.js:34` | `steps`：`{"do":"set","code":"BASE","when":{"to":"23500-23599","date":"2025-04-09","options":{"all":["call","signature"]}},"flat":290}` |
| Noise by-law | `macros.js:12` | `steps`：`{"do":"add","code":"Noise","when":{"options":"evening","heaviest":{"min":35000},"zone":"I","monthDay":{"min":"07-01","max":"08-31"}},"flat":970}` |
| Ormerod Upholstery: goodwill on insured breakables | `macros.js:19` | `steps`：`{"do":"add","code":"Goodwill","when":{"customer":"K2873","options":{"all":["fragile","insured"]},"service":"priority","weekday":4},"flat":-580}` |
| Hallam Electrical: full lorry to Silverford | `macros.js:41` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K7552","to":"19000-19499","billable":{"min":25001}},"percent":{"of":["BASE"],"bps":8400},"round":{"to":10,"mode":"up"}}` |
| Sutcliffe Linen: voucher THANKYOU3 | `macros.js:27` | `steps`：`{"do":"add","code":"Promo","when":{"customer":"K5154","coupon":"THANKYOU3","payment":"account"},"percent":{"of":["BASE"],"bps":-3300},"min":-2800}` |
| Leap day | `macros.js:55` | `steps`：`{"do":"add","code":"Leap","when":{"date":"2024-02-29","service":"economy","pieces":{"max":5}},"flat":-89}` |
| Flower show in Redbridge | `checks.js:13` | `zones.special`：`{"when":{"to":"44300-44999","date":{"min":"2024-08-24","max":"2024-08-25"},"kinds":"plant"},"zone":"V"}` |
| Two door services, one door | `macros.js:62` | `steps`：`{"do":"drop","codes":["Signature"],"when":{"lines":{"all":["Call","Signature"]},"tier":"gold","zone":"V","weekday":4}}` |

### kestrelby

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Holroyd Coffee: weighed as one lot | `text/weight.txt:4` | `weight`：`{"when":{"customer":"K7671","service":"express","pieces":{"min":4}},"per":"order","divisor":null,"step":500,"min":2000}` |
| Wathurst, yard of Illingworth Furniture | `text/places.txt:269` | `zones.special`：`{"when":{"customer":"K1319","to":"08103","service":"economy"},"zone":"green"}` |
| Cartmel Marine: claim still open | `text/refusals.txt:108` | `refuse`：`{"when":{"customer":"K5054","kinds":"tyre","payment":"account"},"reason":"on-hold"}` |
| Askew Instruments: weekly run to Otterstead | `text/amendments.txt:8` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K2395","to":"30325","weekday":3},"flat":525}` |
| Oddy Saddlery: house post | `text/amendments.txt:24` | `steps`：`{"do":"stop","when":{"customer":"K4009","kinds":"document","payment":"prepaid","pieces":{"max":1}}}` |
| Leap day | `text/amendments.txt:105` | `steps`：`{"do":"add","code":"LEAP","when":{"date":"2024-02-29","service":"freight","pieces":{"max":4}},"flat":-189}` |
| Flower show in Westley | `text/places.txt:275` | `zones.special`：`{"when":{"to":"55700-55999","date":{"min":"2025-08-18","max":"2025-08-19"},"kinds":"plant"},"zone":"white"}` |
| Uttley Bindery: full lorry to Lowerford | `text/amendments.txt:47` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K7074","to":"53100-53599","billable":{"min":20000}},"percent":{"of":["BASE"],"bps":7500},"round":{"to":10,"mode":"up"}}` |
| Tattersall Tiles: voucher THANKYOU8 | `text/amendments.txt:120` | `steps`：`{"do":"add","code":"PROMO","when":{"customer":"K5479","coupon":"THANKYOU8","payment":"account"},"percent":{"of":["BASE"],"bps":-5200},"min":-1700}` |
| Padgett Knitwear: goodwill on insured breakables | `text/amendments.txt:56` | `steps`：`{"do":"add","code":"GOODWILL","when":{"customer":"K4625","options":{"all":["fragile","insured"]},"service":"economy","weekday":1},"flat":-410}` |
| Relief parcels to Cornwick | `text/amendments.txt:36` | `steps`：`{"do":"set","code":"BASE","when":{"to":"77800-77999","date":"2024-11-01","options":{"all":["call","signature"]}},"flat":380}` |
| Gathercole Electrical: agreed maximum for show cases | `text/amendments.txt:75` | `steps`：`{"do":"cap","code":"CEILING","when":{"customer":"K8974","kinds":"glass","options":"insured"},"amount":6300}` |
| Sagar Footwear: small lots at the counter | `text/amendments.txt:93` | `steps`：`{"do":"lift","code":"MINIMUM","when":{"customer":"K3385","channel":"desk","grams":{"max":1999}},"amount":3700}` |

### lowmarch

| 例外 | 在哪 | 规则文件里的写法 |
| --- | --- | --- |
| Uttley Joinery: weighed as one lot | `gate.js:33` | `weight`：`{"when":{"customer":"K9072","service":"courier","pieces":{"min":8}},"per":"order","divisor":10000,"step":500,"min":3000}` |
| Deepwell, yard of Oldroyd Footwear | `gate.js:8` | `zones.special`：`{"when":{"customer":"K5631","to":"36832","service":"standard"},"zone":"P"}` |
| Nothing of the kind for Blenkin Paper | `gate.js:84` | `refuse`：`{"when":{"customer":"K5072","kinds":"glass","payment":"account"},"reason":"on-hold"}` |
| Standing order, Sugden Clocks to Blackworth | `favours.js:53` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K6445","to":"41203","weekday":2},"flat":415}` |
| Illingworth Tools: house post | `favours.js:25` | `steps`：`{"do":"stop","when":{"customer":"K3600","kinds":"document","payment":"prepaid","pieces":{"max":1}}}` |
| Noise by-law | `favours.js:13` | `steps`：`{"do":"add","code":"S166","when":{"options":"evening","heaviest":{"min":40001},"zone":"R","monthDay":{"min":"07-01","max":"08-31"}},"flat":350}` |
| Sugden Valves: voucher THANKYOU9 | `favours.js:4` | `steps`：`{"do":"add","code":"C02","when":{"customer":"K4713","coupon":"THANKYOU9","payment":"account"},"percent":{"of":["BASE"],"bps":-5800},"min":-2600}` |
| Flower show in Harethorpe | `gate.js:12` | `zones.special`：`{"when":{"to":"82500-82999","date":{"min":"2024-11-15","max":"2024-11-16"},"kinds":"plant"},"zone":"T"}` |
| Tunnel between Norstead and Wyhaven | `favours.js:83` | `steps`：`{"do":"add","code":"S169","when":{"from":"85600-85799","to":"97400-97599","kinds":"battery"},"flat":1960,"per":{"of":"pieces","over":2,"step":1,"price":90}}` |
| Dinsdale Clocks: full lorry to Ottergate | `favours.js:74` | `steps`：`{"do":"set","code":"BASE","when":{"customer":"K5444","to":"54700-55299","billable":{"min":25001}},"percent":{"of":["BASE"],"bps":6700},"round":{"to":10,"mode":"up"}}` |
| Escort for large sums after dark | `favours.js:62` | `steps`：`{"do":"add","code":"S172","when":{"payment":"cod","value":{"min":700000},"zone":"R","options":{"all":["insured","evening"]}},"flat":3600}` |
| Pickersgill Brewery: agreed maximum for show cases | `favours.js:44` | `steps`：`{"do":"cap","code":"X03","when":{"customer":"K9903","kinds":"glass","options":"insured"},"amount":6200}` |
| Army surplus | `favours.js:32` | `steps`：`{"do":"drop","codes":["F01"],"when":{"kinds":{"all":["tyre","pallet"]},"from":"70000-70899","payment":{"not":"cod"}}}` |
