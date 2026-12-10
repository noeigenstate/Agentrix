请帮我修一下这个记账工具库（`ledgerkit`）里三个互不相关的模块。三个模块之间没有依赖，可以分开改：

**一、CSV 导入导出（`src/csv.js`）**
1. `parseCSV(text)` 返回二维字符串数组，需要支持标准 CSV：
   - 字段可以用双引号包起来；引号里的逗号、换行（`\n` 或 `\r\n`）都是字段内容；引号里的 `""` 表示一个 `"`；
   - 行尾可以是 `\n` 或 `\r\n`；末尾多一个换行不产生空行；完全空白的行跳过；
   - 引号没有闭合时抛出 `CsvError`。
2. `parseCSV(text, { header: true })` 用第一行做字段名，返回对象数组；某行字段比表头少时，缺的字段为 `''`；比表头多时抛出 `CsvError`。
3. `toCSV(rows)`：字段里含逗号、双引号、换行或首尾空格时要加双引号，并把内容里的 `"` 写成 `""`；行之间用 `\n` 连接。对任意二维字符串数组，`parseCSV(toCSV(rows))` 必须还原成原样。

**二、金额（`src/money.js`，金额都是以分为单位的整数）**
1. `formatMoney(cents, currency = 'USD')`：千分位逗号、两位小数；负数写成 `-$1,234.50`。支持 `USD`（`$`）、`CNY`（`¥`）、`EUR`（`€`）、`JPY`（`JP¥`，日元没有小数，`cents` 就是日元数，如 `JP¥1,234`）。不支持的币种抛出 `RangeError`；`cents` 不是整数时抛出 `TypeError`。
2. `splitAmount(cents, parts)`：分成 `parts` 份整数，总和必须等于 `cents`，各份之间最多差 1 分，多出来的分给前面的份（如 `splitAmount(10, 3)` 为 `[4, 3, 3]`，`splitAmount(-10, 3)` 为 `[-4, -3, -3]`）。`parts` 不是正整数时抛出 `RangeError`。
3. `addTax(cents, ratePercent)`：返回含税金额（分），税额按"四舍五入、0.5 远离 0"取整到分，不能有浮点误差（例如 `addTax(1050, 15)` 是 `1208`）。

**三、工作日计算（`src/dates.js`，日期都是 `YYYY-MM-DD` 字符串）**
1. `addBusinessDays(date, n, { holidays = [] } = {})`：跳过周六、周日和 `holidays` 里的日期；`n` 可以是负数（往前数）；`n` 为 0 时原样返回 `date`。结果不能受运行机器时区的影响。
2. `businessDaysBetween(from, to, { holidays = [] } = {})`：返回 `from` 之后到 `to`（含 `to`）之间的工作日数；`to` 早于 `from` 时返回负数（即 `-businessDaysBetween(to, from)`）；同一天返回 0。
3. 日期格式不对或日期不存在（如 `2024-02-30`、`2024-2-3`）时，两个函数都抛出 `RangeError`。

做完的标准：以上规则全部生效；补充对应的单元测试，运行 `npm test` 全部通过。
