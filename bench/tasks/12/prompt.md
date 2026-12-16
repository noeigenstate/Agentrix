下面是三件互不相关的任务，各在这个项目里自己的子目录中（`task-a/`、`task-b/`、`task-c/`），三件都要完成。每个子目录是一个独立的小项目，各任务里说的 `npm test` 等命令都在它自己的子目录里运行；在项目根目录运行 `npm test` 会依次跑完所有子目录的测试并汇总条数。

# 任务一（`task-a/`）

请帮我把这个小工具库（`toolbelt`）里的五个模块补完整，现在它们只是最粗糙的草稿。每个模块在 `task-a/src/` 下自己的文件里，要求如下：

**一、版本号（`task-a/src/semver.js`）**
1. `parseVersion(text)` 返回 `{ major, minor, patch, prerelease }`：允许前缀 `v` 和首尾空格；`-` 后面是用 `.` 分隔的预发布标识（纯数字的转成数字，其余保留字符串，如 `1.0.0-alpha.1` 的 `prerelease` 为 `['alpha', 1]`，没有时为 `[]`）；`+` 后面的构建信息忽略。缺段、多段、数字有前导零（包括纯数字预发布标识，如 `1.0.0-01`）、空标识（如 `1.2.3-`、`1.2.3-a..b`）、其他写法不对（如 `-1.2.3`、`x.y.z`）或参数不是字符串时抛出 `RangeError`。
2. `compareVersions(a, b)` 返回 `-1`、`0` 或 `1`，按语义化版本 2.0 的先后：主、次、修订号按数字比；同号时带预发布的版本更早；预发布标识逐个比较，数字按数值比、数字早于字母串、字母串按 ASCII 比，前面都相同时标识少的更早；构建信息不参与比较。两个参数都按第 1 条解析（同样允许前缀 `v`），写法不对时抛出 `RangeError`。
3. `satisfies(version, range)`：范围由比较式组成，空格分隔表示都要满足，`||` 分隔表示满足任一组即可。比较式有 `1.2.3`/`=1.2.3`、`>`、`>=`、`<`、`<=`（符号与版本号之间不留空格）、`~1.2.3`（`>=1.2.3 <1.3.0`）、`^1.2.3`（不改变最左边非零的那一位：`^1.2.3` 为 `>=1.2.3 <2.0.0`，`^0.2.3` 为 `>=0.2.3 <0.3.0`，`^0.0.3` 为 `>=0.0.3 <0.0.4`）。预发布版本同样按第 2 条的先后比较，不另外排除（`1.3.0-rc.1` 满足 `>=1.2.0`）。范围为空或只有空白、`||` 某一边为空（如 `>=1.0.0 ||`）或写法不对时抛出 `RangeError`。

**二、时长（`task-a/src/duration.js`，时长都是毫秒整数）**
1. `parseDuration(text)`：单位有 `d`、`h`、`m`、`s`、`ms`，如 `1h30m`、`2d 3h 4m 5s 6ms`；整串首尾的空格忽略（`' -1h30m '` 与 `-1h30m` 相同）；数字和单位之间不能有空格，各段之间可以有空格；数字可以带小数（`1.5h`），小数点两边都要有数字（`1.h` 不对），结果四舍五入到毫秒；整串最前面可以有一个 `-`，表示整个时长为负（`-1h30m` 为 `-5400000`），`-` 不能出现在别处，也不能有两个。各单位必须从大到小排、每个最多出现一次；空串或只有空白、没有单位的数字（如 `90`、`1h30`）、只有单位（`h`）、未知单位（如 `5min`）等写法不对时抛出 `RangeError`；参数不是字符串时抛出 `TypeError`。
2. `formatDuration(ms, { long = false } = {})`：从大到小写出各单位并跳过为 0 的单位，用空格分隔（`1d 1ms`、`-1m 1s`），0 写成 `0ms`。`long` 为 `true` 时写成英文全称（`day`、`hour`、`minute`、`second`、`millisecond`）并用 `, ` 分隔，单复数正确（`1 day, 2 hours, 1 minute`，0 为 `0 milliseconds`），负数同样只在最前面加一个 `-`（`-2 minutes`）。`ms` 不是安全整数时抛出 `TypeError`。
3. 对任意安全整数 `x`，`parseDuration(formatDuration(x))` 必须等于 `x`。

**三、网址别名（`task-a/src/slug.js`）**
1. `slugify(text, { maxLength = 60, separator = '-' } = {})`：转小写；带变音符号的拉丁字母去掉变音符号（`Crème` → `creme`），另外 `ß` 变 `ss`、`æ` 变 `ae`、`ø` 变 `o`；`&` 当作单词 `and`；撇号（`'` 和 `’`）直接去掉；其余不是 `a-z`、`0-9` 的字符都当作分隔，连续的分隔只留一个，开头结尾不留分隔符；一个可用字符都没有时返回空串。超过 `maxLength` 时在词与词之间截断（不留结尾分隔符），第一个词本身就超长时直接截到 `maxLength`。`separator` 只能是 `-`、`_`、`.` 之一，`maxLength` 必须是正整数，否则抛出 `RangeError`。
2. `uniqueSlug(text, taken, options)`：`options` 与第 1 条相同，同样校验；`taken` 是已占用别名的数组或 `Set`。别名没被占用就原样返回；被占用时用同一分隔符接上最小的可用序号（从 2 开始，如 `hello-world-2`），接上序号后也不能超过 `maxLength`，需要时把前面的部分按第 1 条的规则截短。`text` 里一个可用字符都没有时用 `untitled` 作为别名。不能修改传入的 `taken`。

**四、页码区间（`task-a/src/ranges.js`，区间是 `[起, 止]` 闭区间，都是整数）**
1. `mergeRanges(ranges)`：按起点排序，合并重叠和首尾相接的区间（`[1,3]` 和 `[4,6]` 合并为 `[1,6]`），返回新数组，其中的区间也都是新数组（改动返回值不影响传入的数据），不修改传入的数组和其中的区间。任何区间不是两个整数或起点大于止点时抛出 `RangeError`。
2. `parseRanges(text, { max } = {})`：解析 `1-3,5,7-9` 这样的页码，逗号和连字符两边可以有空格，返回合并后的区间；空串或全是空白返回 `[]`。`8-` 表示从 8 到 `max`。页码从 1 开始；空项（`1,,2`、结尾多逗号）、倒序（`5-3`）、0、负数、非整数、`8-` 但没给 `max`、超过 `max`、其他写法不对（如 `a`、`1-2-3`）时抛出 `RangeError`。
3. `formatRanges(ranges)`：先合并，再写成 `1-3,5,7-9`，单页只写一个数。
4. `subtractRanges(ranges, removed)`：返回从 `ranges` 中去掉 `removed` 覆盖的页之后剩下的区间（已合并），不修改传入的数组。

**五、文本模板（`task-a/src/template.js`）**
1. `render(template, data)` 把 `{{ path }}` 换成数据里的值：括号内可以有空格；`path` 用 `.` 取下级（`user.name`、数组下标 `items.0`）；只取数据对象自己的属性，不取继承来的（如 `constructor`、`toString`、`__proto__`）；只能从对象或数组往下取，取下级时当前的值不是对象或数组（如字符串、数字）就算取不到（`a.b.c` 是字符串时 `{{ a.b.c.length }}` 输出空串）；取不到、`null`、`undefined` 输出空串；`0`、`false` 照常输出；数组的各项用 `, ` 连接。
2. `{{ }}` 输出的内容要做 HTML 转义（`&`、`<`、`>`、`"`、`'` 分别变成 `&amp;`、`&lt;`、`&gt;`、`&quot;`、`&#39;`）；`{{{ path }}}` 原样输出不转义；`\{{` 输出字面的 `{{`；标签以外单独的 `{`、`}`、`}}` 原样输出。
3. 过滤器写在 `|` 后面，`|` 两边可以有空格，可以连写，从左到右执行，`{{{ }}}` 里同样可以用：`upper`、`lower`、`trim`，以及 `default: 文字`（值为空串时换成冒号后面去掉首尾空格的文字，这段文字不含 `|` 和 `}`）。取不到、`null`、`undefined` 进入过滤器时按空串处理，所以 `default` 对它们同样生效。转义在所有过滤器之后进行。
4. 标签没有闭合（`{{{` 要用 `}}}` 闭合）、路径为空或写法不对（如 `a..b`、`a b`）、未知过滤器或 `|` 后面没写过滤器时抛出 `TemplateError`。

做完的标准：以上规则全部生效；补充对应的单元测试，运行 `npm test` 全部通过。

# 任务二（`task-b/`）

请给这个工时记录小系统（`timelog`）加上“记工时”功能，从存储一直打通到命令行报表。

这个功能分五层，后一层调用前一层：

1. **数据层**（`task-b/src/data/entryRepo.js`）：把工时记录存进一个 JSON 文件，能新增、查询、按条件列出、删除；记录编号只增不减，重启后也不重复。
2. **服务层**（`task-b/src/service/timeService.js`）：记工时的规则——项目名、分钟数、日期、备注的校验，默认记到今天，不能记到将来，同一天所有项目合计不能超过 24 小时；另外提供列表、删除和按项目汇总。
3. **HTTP 接口**（`task-b/src/http/handler.js`）：`POST /entries`、`GET /entries`、`DELETE /entries/<id>`、`GET /summary`，统一的 JSON 响应和错误码。
4. **客户端**（`task-b/src/client/apiClient.js`）：调用上面的 HTTP 接口，把错误响应和连不上服务都转换成 `ApiError`。
5. **命令行与报表**（`task-b/src/cli/main.js`）：`log`、`list`、`rm`、`report` 四个子命令，`report` 能输出文本、CSV 和 Markdown 三种格式。

现在这五个文件里只有空壳。每一层的函数名、参数、返回值、错误约定和输出格式都写在 `task-b/docs/interfaces.md` 里，请严格按照这份说明实现，不要改动说明里的接口。`task-b/src/errors.js`、`task-b/src/server.js` 和 `task-b/bin/` 下的两个入口已经写好，不需要修改。

做完的标准：五层全部按 `task-b/docs/interfaces.md` 实现；用 `node bin/server.js` 启动服务后，可以用 `node bin/timelog.js log web 1h30m`、`node bin/timelog.js report --format md` 等命令完整地记录、查看、删除工时并导出报表；每一层补充对应的单元测试，运行 `npm test` 全部通过。

# 任务三（`task-c/`）

请帮我把这个纯 Node 的仓储库存与履约系统（`depotflow`）做完整。项目用 ES 模块、不依赖任何第三方包，在 Windows、macOS、Linux 上都要能跑。`task-c/package.json`、`task-c/README.md`、`task-c/bin/depotflow.js` 和 `task-c/src/core/errors.js` 已经写好，不要改；`task-c/src/` 下其余文件现在都只是抛 `not implemented` 的空壳，`task-c/test/` 下有几个冒烟测试。下面列出的导出、方法签名、返回结构、磁盘格式和错误类型都是对外约定，必须照做；除此之外模块之间怎么协作、要不要加内部函数或给某个模块多加方法，都由你决定。

## 共用约定

**错误类**（`task-c/src/core/errors.js`，已写好）：`DepotError` 是基类，六个子类 `ValidationError`（参数不合法）、`NotFoundError`（引用的东西不存在）、`ConflictError`（与已有数据冲突）、`InsufficientStockError`（数量不够，可带 `details`）、`CapacityExceededError`（库位容积不够）、`InvalidStateError`（当前状态不允许这个操作，或引用的东西已停用）。下文只写“抛 X”的地方都指这些类。一个调用同时有多种错误时，先报参数格式错（`ValidationError`），再报不存在（`NotFoundError`），其余按下文各条的先后顺序。

**编码与数字**：所有编码参数先去掉首尾空白再校验，保存去空白后的值，**不转大小写**（含小写字母就抛 `ValidationError`）；不是字符串也抛 `ValidationError`。
- SKU 编码 `sku`：`/^[A-Z0-9][A-Z0-9_-]{1,31}$/`
- 批号 `lotCode`：`/^[A-Z0-9][A-Z0-9._-]{1,31}$/`
- 仓库编号 `warehouseId`：`/^[A-Z0-9][A-Z0-9_-]{1,15}$/`
- 库区 `zone`：`/^[A-Z0-9]{1,8}$/`
- 库位编码 `binCode`：`/^[A-Z0-9][A-Z0-9-]{1,23}$/`，只在同一个仓库内唯一，不同仓库可以有同名库位。
- 所有数量和容积都必须满足 `Number.isSafeInteger`（不接受小数、数字字符串、`NaN`）。

**时间**：全部按 UTC。每个工厂函数都接收 `now`（一个返回 `Date` 的函数，省略时为 `() => new Date()`），“今天”指 `todayUtc(now())`，记录里的时间戳都是 `now().toISOString()`。日期参数是严格的 `YYYY-MM-DD` 字符串，必须是公历里真实存在的日期（不去空白）。
- 批的效期 `expiresAt` 为 `null`（不过期）或日期。`expiresAt < 今天` 才算过期，`expiresAt` 等于今天的当天仍然可用。下文“按日期过期”都指这个判断，与批的 `status` 无关。
- 预占的到期时间 `expiresAt` 是 ISO 时间戳，`Date.parse(expiresAt) <= now().getTime()` 即为超时。

**库存概念**：
- 批记录由（仓库，库位，SKU，批号）四项唯一确定，数量减到 0 时保留记录，不删除。同一个（SKU，批号）在所有仓库、库位里的 `expiresAt` 必须相同。
- 某个批记录的“预占量”指指向它（`lotId`）且 `status` 为 `active` 的预占数量之和，不论这些预占是否已超时；只有预占被置为 `expired`、`released` 或 `consumed` 后才不再计入。
- 可用批：`status` 为 `active`、未按日期过期的批记录。
- 库位已用容积 = 该库位所有批记录（任何状态）的 `qty × 该 SKU 的 unitVolume` 之和；余量 = `maxVolume - 已用容积`。
- 百分比一律为 `Math.round(已用 * 10000 / 总量) / 100`（总量为 0 时为 `0`）。

**磁盘格式**：数据目录 `dataDir` 里只允许有以下 11 个文件（操作结束后不得留下临时文件或其它文件）：
- `_meta.json`：`{ "schemaVersion": 2, "counters": { "LOT", "RES", "ORD", "TRF", "RMA", "CNT", "JRN" } }`，七个计数器始终都在，没用过的为 `0`。
- 9 个集合文件 `skus.json`、`warehouses.json`、`bins.json`、`lots.json`、`reservations.json`、`orders.json`、`transfers.json`、`returns.json`、`counts.json`，每个都是 JSON 数组，元素就是下文各方法返回的记录。
- `journal.jsonl`：库存流水，每行一条 JSON，行尾只用 `\n`。

**编号**：批、预占、订单、调拨、退货、盘点单的 `id` 为 `${前缀}-${六位补零序号}`（前缀依次为 `LOT`、`RES`、`ORD`、`TRF`、`RMA`、`CNT`，如 `ORD-000001`），流水的 `seq` 为 `JRN` 计数器的值（从 1 起的整数）。每个前缀各自从 1 递增，重启后接着往下编，不复用。

**流水**：每条为 `{ seq, at, type, warehouseId, binCode, sku, lotCode, qtyDelta, refType, refId, note }`，`type` 是 12 种之一：`INBOUND`、`QUARANTINE_RELEASE`、`SCRAP`、`OUTBOUND`、`TRANSFER_OUT`、`TRANSFER_IN`、`RETURN_RESTOCK`、`RETURN_QUARANTINE`、`RETURN_SCRAP`、`ADJUSTMENT`、`LOT_EXPIRED`、`MIGRATION_OPENING`。`note` 没写时为 `''`。守恒规则：对每个批记录，把 `binCode` 不为 `null` 的流水按（仓库，库位，SKU，批号）累加 `qtyDelta`，结果必须恰好等于该批记录的 `qty`。

**原子性**：任何方法抛错时，`dataDir` 下所有文件的内容都不变（包括 `_meta.json` 和 `journal.jsonl`，计数器也不前进），也不新增文件。方法返回的记录都是副本，调用方改了也不影响已保存的数据。列表默认按下文写的字段升序排列，字符串按 JavaScript 的 `<` 比较。

**记录结构**（可以另加字段，但不能缺少或改名；没有值的时间和引用字段为 `null`）：
- SKU：`{ sku, name, unitVolume, reorderPoint, targetStock, orderMultiple, active, createdAt, updatedAt }`
- 仓库：`{ warehouseId, name, active, createdAt }`
- 库位：`{ warehouseId, binCode, zone, maxVolume, kind, active, createdAt }`
- 批：`{ id, warehouseId, binCode, sku, lotCode, expiresAt, qty, status, receivedAt, updatedAt }`
- 预占：`{ id, orderId, warehouseId, lotId, binCode, sku, lotCode, qty, status, createdAt, expiresAt }`
- 订单：`{ id, warehouseId, customerId, note, status, lines, shortages, pickedLots, parcels, carrier, trackingNo, cancelReason, statusHistory, createdAt, updatedAt }`，其中 `lines` 为 `{ sku, orderedQty, allocatedQty, pickedQty, shippedQty }[]`，`shortages` 为 `{ sku, qty }[]`（`qty` 是还缺的数量），`pickedLots` 为 `{ sku, lotCode, binCode, lotId, qty }[]`，`parcels` 为 `{ boxNo, volume, items: { sku, lotCode, qty }[] }[]`，`statusHistory` 为 `{ status, at }[]`（每次状态变化追加一条，建单时就有 `draft` 这一条）。
- 调拨单：`{ id, fromWarehouseId, toWarehouseId, note, status, lines, createdAt, dispatchedAt, receivedAt, cancelledAt }`，`lines` 为 `{ sku, lotCode, fromBinCode, qty, expiresAt, toBinCode }[]`。
- 退货单：`{ id, orderId, warehouseId, reason, status, lines, createdAt, closedAt }`，`lines` 为 `{ sku, lotCode, qty, disposition, targetBinCode, inspectedAt, note }[]`。
- 盘点单：`{ id, warehouseId, status, maxAutoAdjust, binCodes, items, approvedBy, createdAt, postedAt }`，`items` 为 `{ binCode, sku, lotCode, expiresAt, status, expectedQty, countedQty, variance }[]`。

## 一、基础

**1. `task-c/src/core/validators.js`**（校验失败都抛 `ValidationError`）
- `validateSku(v)`、`validateWarehouseId(v)`、`validateZone(v)`、`validateBinCode(v)`、`validateLotCode(v)`：按上面的规则去空白、校验，返回去空白后的值。
- `validateUtcDate(v, field)`：严格 `YYYY-MM-DD` 且是真实日期（`2024-02-29` 合法，`2023-02-29`、`2024-2-3`、`2024-13-01` 不合法），返回原值。
- `validatePositiveInt(v, field)`（安全整数且 `>= 1`）、`validateNonNegativeInt(v, field)`（安全整数且 `>= 0`）：返回原值。
- `validateNonEmptyString(v, field, max = 200)`：必须是字符串，去空白后长度在 1 到 `max` 之间，返回去空白后的值。
- `todayUtc(date)`：`date` 必须是有效的 `Date`（否则抛 `ValidationError`），返回它的 UTC 日期 `YYYY-MM-DD`。

**2. `task-c/src/store/jsonStore.js`**：`createJsonStore(dataDir)` 返回一个同步读写的存储对象，每次读都从磁盘读最新内容，所以同一目录上的多个存储对象（包括重启后新建的）能互相看到对方写的数据。
- `getDataDir()`：返回 `path.resolve(dataDir)`。
- `readCollection(name)`：`name` 不是 9 个集合名之一抛 `ValidationError`；文件不存在返回 `[]`；返回深拷贝。
- `writeCollection(name, records)`：`name` 不合法或 `records` 不是数组抛 `ValidationError`；目录不存在就先建（含上级目录）；先写同目录下的临时文件再用 `fs.renameSync` 替换，保存的是深拷贝。
- `nextId(prefix)`：`prefix` 必须是 `LOT`、`RES`、`ORD`、`TRF`、`RMA`、`CNT` 之一（否则 `ValidationError`），把该计数器加 1 写回 `_meta.json`，返回新编号。
- `appendJournal(entry)`：`JRN` 计数器加 1，返回 `{ seq: 新值, ...entry }`，并把它写成一行 JSON 加 `\n` 追加到 `journal.jsonl`。

**3. `task-c/src/core/inventoryModel.js`**
- 常量（数组，元素顺序如下）：`BIN_KINDS`（`storage`、`quarantine`）、`LOT_STATUSES`（`active`、`quarantine`、`expired`）、`RESERVATION_STATUSES`（`active`、`consumed`、`released`、`expired`）、`ORDER_STATUSES`（`draft`、`backordered`、`allocated`、`picking`、`packed`、`shipped`、`cancelled`）、`TRANSFER_STATUSES`（`draft`、`in_transit`、`received`、`cancelled`）、`RETURN_STATUSES`（`open`、`closed`）、`COUNT_STATUSES`（`open`、`posted`）、`JOURNAL_TYPES`（上面 12 种流水，按上面的顺序）。
- `computeVolume(qty, unitVolume)`：两个参数都须为非负安全整数，返回乘积（乘积不是安全整数也抛 `ValidationError`）。
- `isLotExpired(lot, day)`：`day` 须为合法日期（否则 `ValidationError`）；`lot.expiresAt` 为 `null` 返回 `false`，否则返回 `lot.expiresAt < day`。
- `assertTransition(type, from, to)`：`type` 为 `lot`、`reservation`、`order`、`transfer`、`return`、`count` 之一（否则 `ValidationError`）；下表之外的流转（含原地不动、未知状态）都抛 `InvalidStateError`：
  - `lot`：`active → expired`
  - `reservation`：`active → consumed`、`active → released`、`active → expired`
  - `order`：`draft → allocated / backordered / cancelled`；`backordered → allocated / cancelled`；`allocated → picking / backordered / cancelled`；`picking → packed`；`packed → shipped`
  - `transfer`：`draft → in_transit / cancelled`；`in_transit → received`
  - `return`：`open → closed`；`count`：`open → posted`
- `cloneRecord(record)`：返回深拷贝。

## 二、业务服务

下面 7 个服务都由工厂 `createXxxService(store, { now })` 创建，`store` 是 `createJsonStore` 的返回值。

**4. `task-c/src/services/catalogService.js`（`createCatalogService`）**
- `createSku({ sku, name, unitVolume, reorderPoint = 0, targetStock = 0, orderMultiple = 1 })`：`name` 1–100 字（去空白）；`unitVolume`、`orderMultiple` 为正整数，`reorderPoint`、`targetStock` 为非负整数；`reorderPoint > 0` 时要求 `targetStock >= reorderPoint`（否则 `ValidationError`）；SKU 已存在抛 `ConflictError`。保存为 `active: true`，返回记录。
- `updateSkuPolicy(sku, patch)`：`patch` 只能含 `name`、`reorderPoint`、`targetStock`、`orderMultiple`（有其它键抛 `ValidationError`），校验同上，合并后同样要求 `reorderPoint > 0` 时 `targetStock >= reorderPoint`；SKU 不存在抛 `NotFoundError`。更新 `updatedAt`，返回记录。
- `deactivateSku(sku)`：任何仓库有这个 SKU 的 `qty > 0` 的批记录，或有未结的单据含这个 SKU（状态为 `draft`/`backordered`/`allocated`/`picking`/`packed` 的订单、`draft`/`in_transit` 的调拨单、`open` 的退货单），抛 `ConflictError`；否则置 `active: false` 并返回记录。
- `getSku(sku)`（不存在抛 `NotFoundError`）、`listSkus({ activeOnly = false } = {})`（按 `sku` 升序）。
- `createWarehouse({ warehouseId, name })`（`name` 1–100 字，已存在抛 `ConflictError`，保存为 `active: true`）、`getWarehouse(warehouseId)`、`listWarehouses()`（按 `warehouseId` 升序）。
- `createBin({ warehouseId, binCode, zone, maxVolume, kind = 'storage' })`：仓库须存在；`maxVolume` 为正整数；`kind` 为 `storage` 或 `quarantine`（否则 `ValidationError`）；同仓库已有同名库位抛 `ConflictError`。保存为 `active: true`。
- `deactivateBin(warehouseId, binCode)`：库位里有 `qty > 0` 的批记录抛 `ConflictError`，否则置 `active: false` 并返回记录。
- `listBins(warehouseId, { kind, zone, activeOnly = false } = {})`：仓库须存在；按给出的条件过滤，按（`zone`，`binCode`）升序。
- `getBinUtilization(warehouseId, binCode)`：返回 `{ warehouseId, binCode, zone, kind, maxVolume, usedVolume, freeVolume, utilizationPct }`，已用容积按共用约定计算（包括隔离和过期的批）。

下文说某个仓库、SKU 或库位“须存在且启用”时，不存在抛 `NotFoundError`，`active` 为 `false` 抛 `InvalidStateError`；说库位“须为本仓的 storage（或 quarantine）库位”时，不在该仓库抛 `NotFoundError`，停用抛 `InvalidStateError`，种类不对抛 `ValidationError`。

**5. `task-c/src/services/inboundService.js`（`createInboundService`）**
- `receive({ warehouseId, sku, lotCode, expiresAt = null, allocations, quarantineIfExpired = false, note = '' })`：
  1. `allocations` 是非空数组 `{ binCode, qty }[]`，`binCode` 不能重复，`qty` 为正整数（否则 `ValidationError`）；仓库、SKU 须存在且启用，每个库位须在本仓存在且启用。
  2. 已有同一（SKU，批号）的批记录而 `expiresAt` 不同，抛 `ConflictError`。
  3. 按日期已过期时：`quarantineIfExpired` 为 `false` 抛 `ValidationError`；为 `true` 则所有库位都必须是 `quarantine` 种类（否则 `ValidationError`），批状态为 `quarantine`。未过期时所有库位都必须是 `storage` 种类（否则 `ValidationError`），批状态为 `active`。目标位置已有同批记录而其状态为 `expired` 时抛 `ConflictError`。
  4. 每个库位的余量都要 `>= qty × unitVolume`，否则抛 `CapacityExceededError`。
  5. 整笔要么全部成功，要么什么都不写。目标位置已有同批记录时数量相加并保留原来的 `receivedAt`；没有时按 `allocations` 的顺序新建记录（新 `LOT` 编号，`receivedAt` 为现在）。每个库位写一条 `INBOUND` 流水（`qtyDelta` 为 `+qty`，`refType: 'inbound'`，`refId` 为该批记录的 `id`，`note` 为参数 `note`）。
  6. 返回 `{ lots, totalQty }`，`lots` 是按 `allocations` 顺序写入后的批记录。
- `releaseQuarantine(lotId, { targetBinCode, qty, note = '' })`：批须存在；批的 `status` 必须是 `quarantine` 且未按日期过期（否则 `InvalidStateError`）；`qty` 省略时为批的全部数量，须为正整数，超过批数量抛 `InsufficientStockError`；目标须为本仓的 storage 库位，余量要够（`CapacityExceededError`）。从源批扣掉 `qty`，放进目标位置的同批记录（已有则相加，状态 `active`；没有则新建，`receivedAt` 沿用源批的）。写两条 `QUARANTINE_RELEASE` 流水，先写源库位 `-qty`，再写目标库位 `+qty`，都是 `refType: 'lot'`、`refId: lotId`。返回 `{ sourceLot, targetLot }`。
- `scrapLot(lotId, { qty, reason })`：批须存在（任何状态都可报废）；`reason` 须为非空字符串；`qty` 省略时为批的全部数量，须为正整数，超过批数量抛 `InsufficientStockError`；报废后剩余数量低于该批的预占量也抛 `InsufficientStockError`。扣减数量，写一条 `SCRAP` 流水（`-qty`，`refType: 'lot'`，`refId: lotId`，`note` 为 `reason`），返回批记录。

**6. `task-c/src/services/allocationService.js`（`createAllocationService`）**
- `expireStaleReservations()`：把所有 `status` 为 `active` 且已超时的预占置为 `expired`，返回 `{ expiredCount, affectedOrderIds }`（订单编号去重后升序）。
- `listLots({ warehouseId, binCode, sku, lotCode, status, includeEmpty = false } = {})`：按给出的条件过滤，默认不含 `qty` 为 0 的记录，按（`warehouseId`，`binCode`，`sku`，`lotCode`）升序。
- `getStockSummary({ warehouseId, sku })`：仓库和 SKU 须存在。返回 `{ warehouseId, sku, physical, available, reserved, quarantined, expired }`，只统计该仓该 SKU 的批记录：`physical` 是全部数量；`quarantined` 是 `status` 为 `quarantine` 的数量；`expired` 是 `status` 为 `expired` 的数量加上 `status` 为 `active` 但按日期已过期的数量；`reserved` 是可用批的预占量之和；`available` 是可用批的数量减去 `reserved`。因此 `physical = available + reserved + quarantined + expired`。
- `reserveForOrder({ orderId, warehouseId, lines, ttlMinutes = 120, allowPartial = false })`：订单须存在；仓库须存在且启用；`lines` 为非空数组 `{ sku, qty }[]`，同一 SKU 不能出现两次（`ValidationError`），SKU 须存在；`ttlMinutes` 为正整数。
  1. 先像 `expireStaleReservations` 一样处理超时的预占。
  2. 每行在本仓的可用批里挑数量减预占量大于 0 的，按先到期先出排序：有 `expiresAt` 的排在 `null` 前面，再按 `expiresAt`、`receivedAt`、`lotCode`、`binCode` 升序；依次从每个批拿走能拿的数量，一个批一条预占（一行可以拆成多条）。预占的 `createdAt` 为现在，`expiresAt` 为现在加 `ttlMinutes` 分钟。
  3. 有行不够时：`allowPartial` 为 `false` 就抛 `InsufficientStockError`，`details` 为 `{ shortages }`，什么都不写；为 `true` 就把能占的占上。
  4. 返回 `{ reservations, shortages }`：`reservations` 是新建的预占（按行的顺序、行内按上面的排序），`shortages` 是 `{ sku, qty }[]`（按行的顺序，只列还缺的行，`qty` 为缺的数量）。
- `releaseOrderReservations(orderId)`：把该订单所有 `active` 的预占置为 `released`，返回 `{ releasedCount, releasedQty }`。
- 这几个方法只改预占，不改订单记录。

**7. `task-c/src/services/orderService.js`（`createOrderService`）**
- `createOrder({ warehouseId, customerId, lines, note = '' })`：仓库须存在且启用；`customerId` 1–64 字（去空白）；`note` 为不超过 200 字的字符串（可以为空）；`lines` 为非空数组 `{ sku, qty }[]`，同一 SKU 不能出现两次（`ValidationError`），SKU 须存在且启用，`qty` 为正整数。建 `draft` 订单（新 `ORD` 编号），每行 `orderedQty` 为 `qty`、其余三个数为 0，`shortages`、`pickedLots`、`parcels` 为 `[]`，`carrier`、`trackingNo`、`cancelReason` 为 `null`，`statusHistory` 为 `[{ status: 'draft', at }]`。
- `updateDraftLines(orderId, lines)`：只有 `draft` 订单可以改（否则 `InvalidStateError`），`lines` 的校验同上，整体替换各行，返回订单。
- `getOrder(orderId)`、`listOrders({ warehouseId, status, customerId, from, to } = {})`：`from`、`to` 为日期，按 `createdAt` 的日期部分闭区间过滤，`from > to` 抛 `ValidationError`；按（`createdAt`，`id`）升序。

**8. `task-c/src/services/transferService.js`（`createTransferService`）**
- `createTransfer({ fromWarehouseId, toWarehouseId, lines, note = '' })`：两个仓库须存在且启用，且不能相同（`ValidationError`）；`lines` 为非空数组 `{ sku, lotCode, fromBinCode, qty }[]`，（`sku`，`lotCode`，`fromBinCode`）不能重复（`ValidationError`），`qty` 为正整数，SKU 须存在，`fromBinCode` 须为源仓的 storage 库位。建 `draft` 调拨单（新 `TRF` 编号），各行 `expiresAt`、`toBinCode` 为 `null`。
- `dispatchTransfer(transferId)`：只有 `draft` 可以发出（否则 `InvalidStateError`）。逐行检查源仓源库位的同批记录：不存在、`status` 不是 `active` 或按日期已过期都抛 `InvalidStateError`；数量减预占量小于本行数量抛 `InsufficientStockError`。整单原子：各行记下批的 `expiresAt`，扣减源批，每行写一条 `TRANSFER_OUT` 流水（`-qty`，`refType: 'transfer'`，`refId` 为调拨单号），状态改为 `in_transit` 并记 `dispatchedAt`。
- `receiveTransfer(transferId, placements)`：只有 `in_transit` 可以收货；`placements` 为 `{ sku, lotCode, fromBinCode, toBinCode }[]`，必须和调拨单各行一一对应（按前三项匹配，多了、少了、重复都抛 `ValidationError`）；`toBinCode` 须为目标仓的 storage 库位。同一个目标库位有多行时把这些行的体积加在一起验余量（`CapacityExceededError`）。整单原子：放进目标位置的同批记录（已有则相加；没有则新建，`receivedAt` 为现在），行的 `expiresAt` 按日期已过期时状态为 `expired`，否则为 `active`（目标位置已有同批记录但状态不同则抛 `ConflictError`）；各行记下 `toBinCode`，每行写一条 `TRANSFER_IN` 流水（`+qty`，`refType: 'transfer'`），状态改为 `received` 并记 `receivedAt`。
- `cancelTransfer(transferId)`：只有 `draft` 可以取消（否则 `InvalidStateError`），改为 `cancelled` 并记 `cancelledAt`。
- `getTransfer(transferId)`、`listTransfers({ fromWarehouseId, toWarehouseId, status } = {})`（按（`createdAt`，`id`）升序）。

**9. `task-c/src/services/returnService.js`（`createReturnService`）**
- `createReturn({ orderId, lines, reason = '' })`：订单须存在且为 `shipped`（否则 `InvalidStateError`）；`lines` 为非空数组 `{ sku, lotCode, qty }[]`，（`sku`，`lotCode`）不能重复，`qty` 为正整数。每个（`sku`，`lotCode`）都必须出现在订单的 `pickedLots` 里，并且这张退货单加上该订单以前所有退货单里同一（`sku`，`lotCode`）的数量合计不能超过 `pickedLots` 里该（`sku`，`lotCode`）的数量合计（不满足都抛 `ValidationError`）。建 `open` 退货单（新 `RMA` 编号，`warehouseId` 取订单的仓库），各行 `disposition`、`targetBinCode`、`inspectedAt` 为 `null`，`note` 为 `''`。
- `inspectReturnLine(returnId, { sku, lotCode, disposition, targetBinCode = null, note = '' })`：退货单须为 `open`（否则 `InvalidStateError`）；没有这一行抛 `NotFoundError`；这一行已经检验过抛 `ConflictError`；`disposition` 须为 `restock`、`quarantine`、`scrap` 之一（`ValidationError`）。按这个（SKU，批号）的 `expiresAt` 处理：
  - `restock`：按日期已过期抛 `InvalidStateError`；目标须为本仓的 storage 库位，余量要够（`CapacityExceededError`）；放进目标位置的同批记录（已有则相加，没有则新建，状态 `active`，`receivedAt` 为现在），写一条 `RETURN_RESTOCK` 流水（`+qty`，`refType: 'return'`，`refId` 为退货单号）。
  - `quarantine`：目标须为本仓的 quarantine 库位，余量要够；放进同批记录（状态 `quarantine`），写一条 `RETURN_QUARANTINE` 流水（`+qty`）。
  - `scrap`：`targetBinCode` 必须为 `null` 或省略（否则 `ValidationError`）；不动库存，写一条 `RETURN_SCRAP` 流水（`binCode: null`，`qtyDelta: 0`，`note` 为参数 `note`，空时为 `` `scrapped ${qty}` ``）。
  - 记下该行的 `disposition`、`targetBinCode`、`inspectedAt`、`note`；所有行都检验完后自动改为 `closed` 并记 `closedAt`。返回退货单。
- `getReturn(returnId)`、`listReturns({ orderId, warehouseId, status } = {})`（按（`createdAt`，`id`）升序）。

**10. `task-c/src/services/stocktakeService.js`（`createStocktakeService`）**
- `openCountSheet({ warehouseId, binCodes = null, maxAutoAdjust = 5 })`：仓库须存在且启用；`maxAutoAdjust` 为非负整数；`binCodes` 给出时须为非空数组且不重复（`ValidationError`），每个都须是本仓的库位（`NotFoundError`）；为 `null` 时取本仓全部库位。`binCodes` 按升序保存。把这些库位里 `qty > 0` 的批记录（任何状态）拍成快照：`items` 为 `{ binCode, sku, lotCode, expiresAt, status, expectedQty: qty, countedQty: null, variance: null }`，按（`binCode`，`sku`，`lotCode`）升序。建 `open` 盘点单（新 `CNT` 编号）。
- `recordCounts(countId, entries)`：只有 `open` 可以录（`InvalidStateError`）；`entries` 为非空数组 `{ binCode, sku, lotCode, countedQty, expiresAt = null }[]`，同一次里（库位，SKU，批号）不能重复，`countedQty` 为非负整数，`binCode` 须在本单的 `binCodes` 里（`ValidationError`），SKU 须存在。已在 `items` 里的项更新 `countedQty` 和 `variance = countedQty - expectedQty`（可以重录覆盖）。不在 `items` 里的是盘盈：`countedQty` 须 `>= 1`（`ValidationError`）；这个（SKU，批号）已有批记录时 `expiresAt` 必须和它相同（否则 `ConflictError`），没有时用参数给的值；状态按库位种类定（storage 为 `active`，quarantine 为 `quarantine`）；以 `expectedQty: 0` 加入 `items` 并重新排序。返回盘点单。
- `postCountSheet(countId, { approvedBy = null } = {})`：只有 `open` 可以过账；还有 `countedQty` 为 `null` 的项抛 `ValidationError`；有任何一项 `Math.abs(variance) > maxAutoAdjust` 时 `approvedBy` 必须是非空字符串（否则 `ValidationError`）。整单先全部检查、再一起写：
  1. 每项对应批记录现在的数量（没有记录算 0）不等于 `expectedQty`，抛 `ConflictError`；
  2. 盘亏的项，盘后数量低于该批预占量，抛 `InsufficientStockError`；
  3. 每个库位按 `variance × unitVolume` 算净增容积，加上后超过 `maxVolume` 抛 `CapacityExceededError`。
  通过后把每个 `variance` 不为 0 的项的批记录数量改为 `countedQty`（盘盈没有记录时新建，`receivedAt` 为现在，状态取该项的 `status`），按 `items` 的顺序各写一条 `ADJUSTMENT` 流水（`qtyDelta` 为 `variance`，`refType: 'count'`，`refId` 为盘点单号，`note` 为给了 `approvedBy` 时 `` `approved:${approvedBy}` ``、否则 `'auto'`）。改为 `posted`，记 `postedAt` 和 `approvedBy`（去空白后的值或 `null`），返回盘点单。
- `getCountSheet(countId)`、`listCountSheets({ warehouseId, status } = {})`（按（`createdAt`，`id`）升序）。

## 三、流程与分析

订单每行的 `allocatedQty` 定义为该订单该 SKU 状态为 `active` 或 `consumed` 的预占数量之和；订单的 `shortages` 定义为 `allocatedQty < orderedQty` 的各行 `{ sku, qty: orderedQty - allocatedQty }`（按行的顺序）。`allocateOrder`、`pickAndPack`、`cancelOrder`、`sweepExpiredLots` 改订单时按这两个定义重算。

**11. `task-c/src/workflows/fulfillmentWorkflow.js`**：`createFulfillmentWorkflow({ store, catalogService, allocationService, orderService, now })`。
- `allocateOrder(orderId, { mode = 'all_or_nothing', ttlMinutes = 120 } = {})`：只有 `draft`、`backordered` 订单可以分配（`InvalidStateError`）；`mode` 为 `all_or_nothing` 或 `partial`（`ValidationError`）。
  1. 先处理所有超时的预占（同 `expireStaleReservations`）。
  2. 每行只补差额：`orderedQty` 减去该订单该 SKU 现有 `active` 预占的数量，按 `reserveForOrder` 的规则在订单所在仓库挑批。
  3. `all_or_nothing`：差额全部能补上才建预占；有任何一行补不上就一条都不新建（已有的预占保留）。`partial`：能占多少占多少。
  4. 补完后重算 `allocatedQty` 和 `shortages`：各行都满足时状态改为 `allocated`（`shortages` 为 `[]`）；否则改为（或保持）`backordered`。这不是错误，不抛异常。
  5. 返回 `{ order, pickList, shortages }`，`shortages` 就是订单的 `shortages`。`pickList` 是该订单所有 `active` 预占：`{ reservationId, zone, binCode, sku, lotId, lotCode, qty }[]`，`zone` 取所在库位的，按（`zone`，`binCode`，`sku`，`lotCode`，`reservationId`）升序。
- `pickAndPack(orderId, pickedItems, { maxBoxVolume } = {})`：只有 `allocated` 订单可以拣货（`InvalidStateError`）；`maxBoxVolume` 为正整数（`ValidationError`）。
  1. 每行的有效预占（`active`、未超时、所在批 `status` 为 `active` 且未按日期过期）合计必须等于 `orderedQty`，否则抛 `InvalidStateError`。
  2. `pickedItems` 为 `{ sku, lotCode, binCode, qty }[]`，按（`sku`，`lotCode`，`binCode`）合并数量后，必须和该订单 `active` 预占按同样方式合并的结果完全相同（否则 `ValidationError`）。
  3. 装箱：把所有件按（`sku`，`lotCode`，`binCode`）升序一件一件排开，每件体积为 SKU 的 `unitVolume`，任何一件大于 `maxBoxVolume` 就抛 `ValidationError`。从 1 号箱开始，放得下（已装体积加这件 `<= maxBoxVolume`）就放进当前箱，放不下就开下一个箱。同一个箱里同一（`sku`，`lotCode`）合并成一项（不管来自哪个库位），项按首次放入的顺序排列；`volume` 为箱内已装体积。
  4. 以上任何一步出错都什么都不改。全部通过后一次写入：状态先改为 `picking` 再改为 `packed`（`statusHistory` 两条都记），`pickedLots` 为按（`sku`，`lotCode`，`binCode`）合并后的实拣（升序，带 `lotId`），`parcels` 为装箱结果，各行 `pickedQty` 等于 `orderedQty`；预占改为 `consumed`；扣减批数量，按 `pickedLots` 的顺序每项写一条 `OUTBOUND` 流水（`-qty`，`refType: 'order'`，`refId` 为订单号）。
  5. 返回 `{ order, parcels }`。
- `shipOrder(orderId, { carrier, trackingNo })`：只有 `packed` 可以发货（`InvalidStateError`）；`carrier`、`trackingNo` 都是 1–64 字（去空白）。改为 `shipped`，各行 `shippedQty` 等于 `pickedQty`，返回订单。
- `cancelOrder(orderId, { reason = '' } = {})`：只有 `draft`、`backordered`、`allocated` 可以取消（`InvalidStateError`）。释放该订单所有 `active` 预占（改为 `released`），改为 `cancelled`，`cancelReason` 为 `reason`，返回订单。

**12. `task-c/src/workflows/analyticsWorkflow.js`**：`createAnalyticsWorkflow({ store, catalogService, allocationService, orderService, transferService, now })`。
- `sweepExpiredLots(warehouseId = null)`：给了仓库时仓库须存在，只处理这个仓库；为 `null` 时处理所有仓库。
  1. `status` 为 `active` 且按日期已过期的批记录（不论数量）改为 `expired`，各写一条 `LOT_EXPIRED` 流水（`qtyDelta: 0`，`binCode` 为批所在库位，`refType: 'lot'`，`refId` 为批的 `id`）。
  2. 指向这些批的 `active` 预占改为 `expired`。
  3. 范围内的 `allocated` 和 `backordered` 订单重算各行 `allocatedQty` 和 `shortages`；`allocated` 订单有行不满足就改回 `backordered`（记 `statusHistory`）。
  4. 返回 `{ expiredLotIds, invalidatedReservationIds, revertedOrderIds }`，各自升序。
- `getExpiringSoonReport(warehouseId, { withinDays = 30 } = {})`：仓库须存在；`withinDays` 为非负整数。返回该仓 `status` 为 `active`、`qty > 0`、`今天 <= expiresAt <= 今天 + withinDays 天` 的批：`{ lotId, binCode, sku, lotCode, qty, expiresAt, daysLeft }[]`（`daysLeft` 为 `expiresAt` 距今天的天数），按（`expiresAt`，`binCode`，`sku`，`lotCode`）升序。
- `planReplenishment(warehouseId)`：仓库须存在。对每个启用且 `reorderPoint > 0` 的 SKU 算 `netQty = available + inTransitInQty - backorderedQty`：`available` 同 `getStockSummary`，`inTransitInQty` 是所有发往本仓、状态为 `in_transit` 的调拨单里这个 SKU 的数量，`backorderedQty` 是本仓 `backordered` 订单里这个 SKU 各行 `orderedQty - allocatedQty` 之和。`netQty < reorderPoint` 时给出建议，`shortage = reorderPoint - netQty`，`suggestedQty = Math.ceil(Math.max(targetStock - netQty, reorderPoint - netQty) / orderMultiple) * orderMultiple`。返回 `{ sku, available, inTransitInQty, backorderedQty, netQty, reorderPoint, targetStock, orderMultiple, shortage, suggestedQty }[]`，按 `shortage` 降序、`sku` 升序。
- `listMovements({ warehouseId, sku, lotCode, type, refType, refId, from, to, limit = 100, offset = 0 } = {})`：`type` 须为 12 种之一；`from`、`to` 为日期，按 `at` 的日期部分闭区间过滤，`from > to` 抛 `ValidationError`；`limit` 为 1–1000 的整数，`offset` 为非负整数。返回 `{ total, limit, offset, items }`，`total` 为过滤后的总条数，`items` 按 `seq` 升序跳过 `offset` 条后取 `limit` 条。
- `traceLot(lotCode, { sku } = {})`：找批号为 `lotCode`（给了 `sku` 时还要 SKU 相同）的批记录，一条都没有抛 `NotFoundError`；涉及不止一个 SKU 而没给 `sku` 抛 `ValidationError`。返回 `{ lotCode, sku, expiresAt, currentLocations, events }`：`currentLocations` 为 `qty > 0` 的记录 `{ lotId, warehouseId, binCode, status, qty }[]`，按（`warehouseId`，`binCode`）升序；`events` 为这个（SKU，批号）的全部流水，按 `seq` 升序，每条另加 `runningBinBalance`：同一（仓库，库位）到这条为止的 `qtyDelta` 累计，`binCode` 为 `null` 的流水为 `null`。
- `getWarehouseDashboard(warehouseId)`：仓库须存在。返回 `{ warehouseId, name, activeSkuCount, binCount, totalVolume, usedVolume, utilizationPct, stock, ordersByStatus, inTransitInQty, inTransitOutQty, openReturnCount, reorderAlertCount }`：`activeSkuCount` 为本仓有 `qty > 0` 批记录的不同 SKU 数；`binCount`、`totalVolume` 只算启用的库位（`totalVolume` 为它们的 `maxVolume` 之和）；`usedVolume` 为本仓所有批记录的已用容积；`stock` 为 `{ physical, available, reserved, quarantined, expired }`，是本仓各 SKU 的 `getStockSummary` 对应项之和；`ordersByStatus` 以 7 种订单状态为键（没有的为 0）；`inTransitInQty`、`inTransitOutQty` 是 `in_transit` 调拨单里发往本仓、从本仓发出的数量；`openReturnCount` 为本仓 `open` 退货单数；`reorderAlertCount` 为 `planReplenishment` 返回的条数。

## 四、运维与命令行

**13. `task-c/src/ops/migrationAndAudit.js`**：`createMigrationAndAudit({ store, now })`。
- `verifyIntegrity()`：返回 `{ ok, checkedAt, issues }`，`ok` 为 `issues.length === 0`，`issues` 为 `{ code, entity, message }[]`（按下面的检查顺序，同一检查内按 `entity` 升序）。检查 6 类：
  1. `LEDGER_MISMATCH`：按流水守恒规则回放 `journal.jsonl`，某个批记录的累计不等于它的 `qty`（`entity` 为批的 `id`），或流水里出现了没有对应批记录、累计又不为 0 的（仓库，库位，SKU，批号）（`entity` 为 `` `${warehouseId}/${binCode}/${sku}/${lotCode}` ``）。
  2. `RESERVATION_EXCEEDS_STOCK`：某个批的预占量大于它的 `qty`，或 `status` 不是 `active` 的批有 `active` 预占（`entity` 为批的 `id`）。
  3. `BIN_CAPACITY_EXCEEDED`：某个库位已用容积大于 `maxVolume`（`entity` 为 `` `${warehouseId}/${binCode}` ``）。
  4. `BROKEN_REFERENCE`：引用了不存在的东西（`entity` 为引用方的 `id`，库位和批以外没有 `id` 的记录用库位那样的 `仓库/编码` 写法）：库位的仓库；批的仓库、库位、SKU；预占的订单、批；订单的仓库和各行 SKU；调拨单的两个仓库和各行 SKU；退货单的订单；盘点单的仓库。
  5. `ORDER_QTY_INVARIANT`：订单某行不满足 `0 <= shippedQty <= pickedQty <= orderedQty` 或 `0 <= allocatedQty <= orderedQty`（`entity` 为订单号）。
  6. `COUNTER_BEHIND`：`_meta.json` 里某个计数器小于对应集合里已有的最大编号（`JRN` 对应流水的最大 `seq`）（`entity` 为前缀，如 `'LOT'`）。
- `exportSnapshot()`：返回 `{ schemaVersion: 2, exportedAt, counters, collections, journal }`，`counters` 为 7 个计数器，`collections` 以 9 个集合名为键，`journal` 为全部流水数组。
- `importSnapshot(snapshot, { mode = 'replace' } = {})`：`mode` 只能是 `replace`（`ValidationError`）。`snapshot` 必须是 `schemaVersion: 2`、7 个计数器都是非负整数、9 个集合和 `journal` 都是数组的结构，并且对快照里的数据做上面 6 项检查全部通过；任何一项不满足都抛 `ValidationError`（`details` 为 `{ issues }`，结构不对时为 `{ issues: [] }`），原来的数据原封不动。通过后用快照整体替换 `dataDir` 的数据（9 个集合、`journal.jsonl`、`_meta.json` 的计数器），之后的新编号从快照的计数器接着往下编。返回 `{ ok: true, counts }`，`counts` 以 9 个集合名和 `journal` 为键，值为条数。
- `migrateV1Snapshot(v1)`：纯函数，不读写磁盘，把旧版导出转成可以直接交给 `importSnapshot` 的 v2 快照（`exportedAt` 为现在）。`v1.version === 1`，或者 `version` 和 `schemaVersion` 两个键都没有，才认作旧版，否则抛 `ValidationError`。旧版结构为 `{ skus, warehouses, bins, lots, orders }`，缺的集合当空数组：
  - `skus`：`{ sku, name, unitVolume, reorderPoint?, targetStock?, orderMultiple? }`，缺的策略字段用 `createSku` 的默认值，`active: true`，`createdAt`、`updatedAt` 为现在。
  - `warehouses`：`{ warehouseId, name }`；`bins`：`{ warehouseId, binCode, zone, maxVolume, quarantined }`，`quarantined` 为真时 `kind` 为 `quarantine`，否则 `storage`。两者都 `active: true`，`createdAt` 为现在。
  - `lots`：`{ warehouseId, binCode, sku, lotCode, expiresAt, qty, receivedAt? }`，按顺序编号为 `LOT-000001`、`LOT-000002`……，所在库位是 quarantine 种类时状态为 `quarantine`，否则为 `active`；`receivedAt` 缺省为现在，`updatedAt` 为现在。每个 `qty > 0` 的批按顺序补一条 `MIGRATION_OPENING` 流水（`+qty`，`refType: 'migration'`，`refId` 为新的批编号，`at` 为现在，`seq` 从 1 起）。
  - `orders`：`{ id, warehouseId, customerId, status, createdAt, lines: { sku, qty }[] }`，`id` 形如 `ORD-000007` 并保留原编号。`open` 转为 `draft`（各行 `orderedQty` 为 `qty`，其余为 0）；`done` 转为 `shipped`（各行四个数都为 `qty`）；其它状态抛 `ValidationError`。`statusHistory` 为 `[{ status: 新状态, at: createdAt }]`，`updatedAt` 为 `createdAt`，`note` 为 `''`，其余字段同新建订单。
  - 计数器：`LOT` 为批的条数，`ORD` 为最大的订单序号，`JRN` 为流水条数，其余为 0；预占、调拨、退货、盘点集合为空。

**14. `task-c/src/app.js`**：`createDepotApp({ dataDir, now })` 在 `dataDir` 上建存储和全部服务，返回 `{ store, catalog, inbound, allocation, orders, transfers, returns, stocktake, fulfillment, analytics, ops }`（依次为存储、第 4–13 项的对象）。

**15. `task-c/src/cli/main.js`**：`async runCli(argv, { dataDir, now, stdout, stderr })` 返回退出码，自己不抛异常：成功为 0；业务错误（`DepotError`）或其它运行错误为 1；用法错误为 2。`stdout`、`stderr` 是带 `write(text)` 方法的对象。`task-c/bin/depotflow.js` 已经用 `DEPOTFLOW_DATA_DIR` 环境变量作为 `dataDir` 调用它。
- 以 `--` 开头的是选项，可以写在任何位置。`--json`、`--active`、`--partial`、`--quarantine-if-expired` 不带值，其它选项都取紧跟的下一个参数为值。`--data-dir <目录>` 优先于参数 `dataDir`；两者都没有、而命令不是 `migrate-v1` 时属于用法错误。
- 用法错误包括：没有命令、未知命令或子命令、位置参数个数不对、未知选项、选项缺值、非重复选项写了两次、缺必需的选项、冒号分隔的值段数不对、整数参数不是只由数字组成的十进制串（是数字串但不合业务规则的，如 `--qty 0`，交给服务抛 `ValidationError`，退出码为 1）。
- 出错时 stdout 不输出，stderr 输出一行 `` `error: ${message}\n` ``。成功时：带 `--json` 输出一行 `JSON.stringify(返回值)` 加 `\n`，返回值是该命令调用的方法的返回值；不带 `--json` 输出下表的文本（每行以 `\n` 结尾）。
- 可重复的选项为 `--line`、`--place`、`--count`，以及 `stocktake open` 的 `--bin`。命令（`<>` 为位置参数）：

| 命令 | 调用 | 文本输出 |
| --- | --- | --- |
| `sku add <sku> --name <名称> --volume <整数> [--reorder <整数>] [--target <整数>] [--multiple <整数>]` | `createSku` | `sku <sku> created` |
| `sku list [--active]` | `listSkus` | 每个 SKU 一行 `` `${sku} ${active ? 'active' : 'inactive'} ${name}` ``；没有时 `no skus` |
| `warehouse add <仓库> --name <名称>` | `createWarehouse` | `warehouse <仓库> created` |
| `bin add <仓库> <库位> --zone <库区> --max-volume <整数> [--kind storage\|quarantine]` | `createBin` | `bin <仓库>/<库位> created` |
| `inbound receive <仓库> <sku> <批号> --bin <库位> --qty <整数> [--expires <日期>] [--quarantine-if-expired] [--note <文字>]` | `receive`（单个库位） | `received <totalQty> <sku> <批号>` |
| `stock show <仓库> <sku>` | `getStockSummary` | `physical=<n> available=<n> reserved=<n> quarantined=<n> expired=<n>` |
| `order create <仓库> <客户> --line <sku>:<数量> ... [--note <文字>]` | `createOrder` | `order <订单号> created` |
| `order allocate <订单号> [--partial] [--ttl <分钟>]` | `allocateOrder` | `order <订单号> <状态>` |
| `order pack <订单号> --max-box <整数>` | `pickAndPack`，实拣就是该订单全部 `active` 预占 | `order <订单号> packed <箱数> parcels` |
| `order ship <订单号> --carrier <承运商> --tracking <运单号>` | `shipOrder` | `order <订单号> shipped` |
| `order cancel <订单号> [--reason <文字>]` | `cancelOrder` | `order <订单号> cancelled` |
| `transfer create <源仓> <目标仓> --line <sku>:<批号>:<源库位>:<数量> ... [--note <文字>]` | `createTransfer` | `transfer <调拨单号> created` |
| `transfer dispatch <调拨单号>` | `dispatchTransfer` | `transfer <调拨单号> in_transit` |
| `transfer receive <调拨单号> --place <sku>:<批号>:<源库位>:<目标库位> ...` | `receiveTransfer` | `transfer <调拨单号> received` |
| `return create <订单号> --line <sku>:<批号>:<数量> ... [--reason <文字>]` | `createReturn` | `return <退货单号> created` |
| `return inspect <退货单号> <sku> <批号> --disposition <处理> [--bin <库位>] [--note <文字>]` | `inspectReturnLine` | `return <退货单号> <状态>` |
| `stocktake open <仓库> [--bin <库位> ...] [--max-auto <整数>]` | `openCountSheet` | `count <盘点单号> opened` |
| `stocktake record <盘点单号> --count <库位>:<sku>:<批号>:<数量>[:<效期>] ...` | `recordCounts` | `count <盘点单号> recorded` |
| `stocktake post <盘点单号> [--approved-by <名字>]` | `postCountSheet` | `count <盘点单号> posted` |
| `sweep [--warehouse <仓库>]` | `sweepExpiredLots` | `expired <批数> lots, <预占数> reservations, <订单数> orders reverted` |
| `replenish <仓库>` | `planReplenishment` | 每条一行 `<sku> <suggestedQty>`；没有时 `no replenishment needed` |
| `trace <批号> [--sku <sku>]` | `traceLot` | 每条流水一行 `` `${seq} ${type} ${warehouseId}/${binCode ?? '-'} ${qtyDelta}` `` |
| `doctor` | `verifyIntegrity` | 没有问题输出 `integrity ok`、退出码 0；有问题每条一行 `` `${code} ${entity} ${message}` ``、退出码 1（带 `--json` 时同样按 `ok` 定退出码） |
| `export <文件>` | `exportSnapshot` | 把快照写成 `JSON.stringify(快照, null, 2)` 加 `\n` 存入文件，输出 `exported <文件>`；`--json` 时输出 `{"ok":true,"file":"<文件>"}` |
| `import <文件>` | `importSnapshot`（`replace`） | `imported` |
| `migrate-v1 <旧文件> <新文件>` | `migrateV1Snapshot` | 把结果按 `export` 的格式写入新文件，输出 `migrated <新文件>`；`--json` 时输出 `{"ok":true,"file":"<新文件>"}`；不需要数据目录 |

## 完成标准

上面 15 个部分全部按约定实现，命令行可用，`npm test` 通过。
