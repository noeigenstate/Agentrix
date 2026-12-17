# vaultdb 外部规格

用纯 JavaScript、ES 模块和 Node.js 20+ 内置功能实现，兼容 Windows、macOS、Linux。对外操作全部同步。
严禁直接或间接导入 `node:sqlite`，严禁外部包、原生扩展、调用外部程序或服务代算。无需安装依赖。
`src/` 和 `bin/` 下的代码只允许 `node:` 内置模块和项目内相对路径导入，禁止 `sqlite`、`better-sqlite3`、`sql.js` 等实现和动态绕过限制。
`package.json` 不得声明 `dependencies`、`optionalDependencies` 或 `peerDependencies`，不得携带 `node_modules`。
内部结构和算法自定。结果须来自实际 SQL 执行和数据库内容，禁止识别测试、预置答案、篡改计数或在数据库外保存副本。

## 1. JavaScript 接口

`src/index.js` 仅有两个具名导出。

- `class VaultError extends Error` 的 `constructor(code, message, detail = null)` 设置 `name = 'VaultError'`、`code`、`message`、`detail`。
  引擎报错一律抛此类实例，按 `code` 判定。消息为可读文本，`detail` 可携带诊断信息。
- `openDatabase(dir, options = {}) → Database` 打开目录中的数据库，自动恢复。`dir` 为非空字符串。
  同一目录同一时刻使用一个数据库实例。并发指在这个实例上交错调用不同事务。
  `options` 可省略下列任何一项。

| 选项 | 默认 | 含义 |
| --- | --- | --- |
| `vfs` | 目录对应的 Node 文件系统 | 第 9 节的同步文件系统。传入后 `dir` 只是标识，可为 `virtual://db` |
| `createIfMissing` | `true` | 布尔值。库不存在时创建，设为 `false` 则报 `IO_ERROR` |
| `pageSize` | `4096` | 固定页大小，单位为字节。本题要求支持 4096 字节页 |
| `cachePages` | `256` | 可缓存的已读页数上限，非负安全整数 |
| `maxRecursionDepth` | `1000` | 单个递归查询允许的最大递归层数，非负安全整数 |

### Database

| 调用 | 返回及效果 |
| --- | --- |
| `exec(sql, params?)` | 执行一条语句，返回 `QueryResult`。空语句和多条语句报 `SYNTAX_ERROR`，忽略首尾多余分号 |
| `execMany(sql)` | 解析整个脚本，再依次执行，返回每条非空语句的 `QueryResult[]`。空脚本返回 `[]`。执行遇错即停，先前的成功提交仍有效 |
| `begin({ readOnly = false } = {})` | 新建独立的 `Transaction`。`readOnly` 为布尔值 |
| `checkpoint()` | 将已提交的页变更持久化到数据页，返回 `{ framesCheckpointed, walTruncated }`，分别为本次处理的变更记录数和是否已清空待处理记录的布尔值 |
| `vacuum()` | 回收空闲空间并缩小文件，返回 `{ pagesBefore, pagesAfter }`，分别为前后页数。表、约束、索引和数据不变 |
| `integrityCheck()` | 检查持久化数据、表和索引一致性，返回 `{ ok, errors }`，其中 `errors` 为字符串数组。健康时为 `{ ok: true, errors: [] }`，逻辑不一致时 `ok` 为 `false` 并列出问题。物理损坏见第 9 节 |
| `stats()` | 返回 `{ pageSize, pageCount, walFrames, activeTransactions, deadVersions }`。依次为页字节数、当前总页数、待做检查点的已提交页变更记录数、活跃事务数、尚未回收的旧行版本数 |
| `close()` | 回滚全部活跃事务并释放所有文件句柄，重复关闭无害。此后除 `close()` 外的方法均报 `DATABASE_CLOSED` |

`QueryResult` 恰为 `{ columns, rows, changes, lastInsertRowid }`，各语句独立计数。

- 查询返回列名数组 `columns: string[]` 与行数组 `rows: (number | string | boolean | null)[][]`。空结果仍有列名。非查询两项均为 `[]`。
- `changes` 为直接插入、更新、删除的行数。更新按命中行计，冲突改为更新计一次。跳过的行和外键级联不计。其余语句为 `0`。
- `lastInsertRowid` 为本句最后实际插入行的编号。单列 `INTEGER PRIMARY KEY` 的值即行号。其他表从 1 起分配递增的安全整数，可有空号。无实际插入为 `null`。

### Transaction

`id` 为同一实例内唯一的事务编号。`status` 初始为 `'active'`，提交成功变为 `'committed'`，回滚或提交失败变为 `'aborted'`。
`exec(sql, params?) → QueryResult` 在此事务中执行一条语句；允许执行作用于该事务的 `SAVEPOINT`、`ROLLBACK TO`、`RELEASE`（遵循 SQL 标识符规则），执行 `BEGIN` 报 `TRANSACTION_ERROR`。
`savepoint(name)`、`rollbackTo(name)`、`release(name)`、`commit()`、`rollback()` 分别对应第 7 节的同名 SQL 操作，无返回值。
结束后仍可读 `id` 和 `status`，重复提交、回滚或执行任何事务操作报 `TRANSACTION_ERROR`。

## 2. 值与参数

`NULL` 是唯一空值。列可声明其余四种类型。SQL 返回的值按下表转换为 JavaScript 原始值，参数按相同规则反向转换。

| SQL 类型 | 字面量和 JavaScript 表示 |
| --- | --- |
| `NULL` | `NULL` 与 `null` |
| `BOOLEAN` | `TRUE`、`FALSE` 与 `boolean` |
| `TEXT` | 单引号字符串与 `string`。保留空串、大小写和所有码点，不做规范化 |
| `INTEGER` | 纯十进制整数字面量与满足 `Number.isSafeInteger(n)` 的 `number` |
| `REAL` | 带小数点或指数的字面量，如 `1.0`、`1e5`、`1.5e-2`。参数为其余有限 `number`，包括超出安全整数范围的有限数 |

`params` 省略等同 `[]`。`?` 按整句从左到右取数组元素。`$1` 指第一项，可重复或乱序使用。
同句混用两种占位符或下标为零报 `SYNTAX_ERROR`。数组长度须为问号个数或最大编号，参数容器或数量不对报 `INVALID_ARGUMENT`。
显式 `undefined`、`bigint`、对象等不支持的元素报 `TYPE_ERROR`。非有限数字报 `NUMERIC_OVERFLOW`。

**边界 1　数值。** `INTEGER` 为精确的 53 位有符号安全整数，范围 `[-9007199254740991, 9007199254740991]`。
整数字面量和每步整数运算越界即报 `NUMERIC_OVERFLOW`，不能自动改为 `REAL`。
两个整数的 `+ - * / %` 仍为整数，除法向零截断，余数同被除数符号，`-7 / 3 = -2`，`-7 % 3 = -1`。
含 `REAL` 的算术按有限 IEEE 754 双精度计算，余数仍按向零截商。除数或模数为零（含 `0.0`、`-0`）报 `DIVISION_BY_ZERO`。
非有限字面量或算术结果报 `NUMERIC_OVERFLOW`。所有数值负零均归一为正零。

**边界 2　类型。** 除 `NULL` 外只允许 `INTEGER` 隐式拓宽为 `REAL`。
赋值、比较、运算和函数参数须类型相容。两种数字可互比，布尔值按 `FALSE < TRUE` 排序，布尔与数字或字符串不隐式互转。
谓词只接受 `BOOLEAN` 或 `NULL`。不相容报 `TYPE_ERROR`。
`CAST(e AS type)` 保留同型值和 `NULL`，实数转整数向零截断，数字或布尔转文本用 JavaScript 的 `String(value)`。
文本转数字须完整匹配带可选正负号的目标数字字面量（转实数也接受整数文本）。
整数 `0`、`1` 和文本 `'false'`、`'true'`（不区分大小写）可分别显式转为布尔假、真。
转整数越界报 `NUMERIC_OVERFLOW`，实数文本非有限或转换值格式非法报 `INVALID_ARGUMENT`，不支持的转换类型报 `TYPE_ERROR`。

## 3. SQL 文法

大写单词为不区分大小写的关键字，双引号内为固定符号。`[ ]` 可选，`{ }` 重复零次或多次，`( )` 分组，`|` 表示选择。
空白、`--` 至行尾及不嵌套的 `/* … */` 注释可分隔词。引号或块注释未闭合报 `SYNTAX_ERROR`。
`id` 是未引号标识符（ASCII 字母、下划线或非 ASCII 字符开头，后可有数字，折叠为小写）或非空双引号标识符（保留大小写，`""` 表示一个双引号）。
以下保留字用作标识符时必须加双引号。

```text
all and as asc between by case cast check create cross delete desc distinct drop else end escape except exists false foreign from full group having in
inner insert intersect into is join left like limit not null offset on or order outer primary recursive references right select set then true union unique update values when where with
```
`str` 用单引号，`''` 转义一个单引号。`uint` 为一串十进制数字，`real` 的尾数至少有一位十进制数字，带小数点或指数或两者兼有。指数是 `e`/`E` 后接可选正负号和 `uint`。
`param` 为 `?` 或 `$` 紧接正整数。分号只在字符串、引号标识符和注释之外分隔语句。

```ebnf
script     = { [statement] ";" } [statement]
statement  = ddl | insert | update | delete | query | control
control    = BEGIN [READ ONLY] | COMMIT | ROLLBACK [TO [SAVEPOINT] id]
           | SAVEPOINT id | RELEASE [SAVEPOINT] id | CHECKPOINT | VACUUM

ddl        = CREATE TABLE [IF NOT EXISTS] id "(" definition {"," definition} ")"
           | DROP TABLE [IF EXISTS] id
           | CREATE [UNIQUE] INDEX [IF NOT EXISTS] id ON id columns
           | DROP INDEX [IF EXISTS] id
definition = id type {columnRule} | tableRule
type       = INTEGER | INT | REAL | FLOAT | DOUBLE | TEXT | BOOLEAN | BOOL
columnRule = PRIMARY KEY | NOT NULL | UNIQUE | DEFAULT expr | CHECK "(" expr ")" | reference
tableRule  = PRIMARY KEY columns | UNIQUE columns | CHECK "(" expr ")" | FOREIGN KEY columns reference
reference  = REFERENCES id [columns] {ON (DELETE | UPDATE) (RESTRICT | CASCADE | SET NULL)}
columns    = "(" id {"," id} ")"

insert     = INSERT INTO id [columns] (VALUES tuple {"," tuple} | query) [upsert]
tuple      = "(" exprs ")"
upsert     = ON CONFLICT [columns] DO (NOTHING | UPDATE SET assignments [WHERE expr])
update     = UPDATE id [alias] SET assignments [WHERE expr]
delete     = DELETE FROM id [alias] [WHERE expr]
assignments = id "=" expr {"," id "=" expr}
alias      = [AS] id

query      = [WITH [RECURSIVE] cte {"," cte}] operand {setOp operand} [order] [LIMIT expr [OFFSET expr]]
cte        = id [columns] AS "(" query ")"
operand    = core | "(" query ")"
setOp      = UNION [ALL] | INTERSECT | EXCEPT
core       = SELECT [DISTINCT] item {"," item} [FROM sources] [WHERE expr] [GROUP BY exprs [HAVING expr]]
item       = "*" | id "." "*" | expr [alias]
sources    = joined {"," joined}
joined     = source {joinType JOIN source [ON expr] | CROSS JOIN source}
joinType   = [INNER] | (LEFT | RIGHT | FULL) [OUTER]
source     = (id | "(" query ")") [alias] | "(" sources ")"
order      = ORDER BY sort {"," sort}
sort       = expr [ASC | DESC] [NULLS (FIRST | LAST)]

exprs      = expr {"," expr}
expr       = term {OR term}
term       = neg {AND neg}
neg        = NOT neg | predicate
predicate  = concat [ comparison concat | IS [NOT] NULL | IS [NOT] DISTINCT FROM concat
           | [NOT] IN "(" [query | exprs] ")" | [NOT] BETWEEN concat AND concat
           | [NOT] LIKE concat [ESCAPE concat] ]
comparison = "=" | "<>" | "!=" | "<" | ">" | "<=" | ">="
concat     = sum {"||" sum}
sum        = product {("+" | "-") product}
product    = unary {("*" | "/" | "%") unary}
unary      = ("+" | "-") unary | atom
atom       = uint | real | str | TRUE | FALSE | NULL | param | [id "."] id | "(" expr ")"
           | CAST "(" expr AS type ")" | "(" query ")" | EXISTS "(" query ")"
           | CASE [expr] WHEN expr THEN expr {WHEN expr THEN expr} [ELSE expr] END
           | scalar "(" exprs ")" | aggregate [window] | analytic window
scalar     = ABS | LENGTH | COALESCE | NULLIF
aggregate  = COUNT "(" "*" ")" | (COUNT | SUM | AVG | MIN | MAX) "(" [DISTINCT] expr ")"
analytic   = (ROW_NUMBER | RANK | DENSE_RANK) "(" ")"
           | (LAG | LEAD) "(" expr ["," expr ["," expr]] ")"
window     = OVER "(" [PARTITION BY exprs] [order] [ROWS (bound | BETWEEN bound AND bound)] ")"
bound      = CURRENT ROW | (UNBOUNDED | concat) (PRECEDING | FOLLOWING)
```

`INT` 等同 `INTEGER`，`FLOAT`、`DOUBLE` 等同 `REAL`，`BOOL` 等同 `BOOLEAN`。
同层二元运算左结合。一元正负号优先级最高，依次为乘除余、加减、拼接、谓词、`NOT`、`AND`、`OR`。

## 4. 表达式与三值逻辑

普通比较、数值运算、`||` 文本拼接和严格标量函数遇空返回 `NULL`。算术、拼接、逻辑与模式匹配仍须校验非空操作数的类型。
`ABS(x)` 取数值绝对值，`LENGTH(s)` 返回文本的 Unicode 码点数。
`WHERE`、`HAVING`、`ON` 和搜索式 `CASE WHEN` 仅接受真。下表的 T、F、U 分别为真、假、`NULL`。

| p | NOT p | p AND T | p AND F | p AND U | p OR T | p OR F | p OR U |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T | F | T | F | U | T | T | T |
| F | T | F | F | F | T | F | U |
| U | U | U | F | U | T | U | U |

- `IS NULL` 只对空值为真。`IS NOT DISTINCT FROM` 在两边都空或非空且相等时为真。`IS NOT NULL`、`IS DISTINCT FROM` 分别取反，四者均不返回空。
- `x BETWEEN a AND b` 等同 `x >= a AND x <= b`。`IN` 对各项做等值比较，任一真即真，否则有未知返回未知，全假为假。空集恒假，即使左边为空。`NOT BETWEEN`、`NOT IN`、`NOT LIKE` 对相应结果作三值取反。
- `LIKE` 区分大小写并匹配整个文本，`%` 匹配任意多个码点，`_` 匹配一个。无默认转义符。`ESCAPE` 须为单个码点，后接的字符按字面匹配，非法长度或悬空转义报 `INVALID_ARGUMENT`。
- 表达式从左到右求值，`AND` 和 `OR` 两侧均求值。`CASE` 按书写顺序选首个命中分支，简单式用 `=` 比较，`NULL` 与 `NULL` 不命中。无命中取 `ELSE`，省略则为空。
  `COALESCE` 依次取首个非空参数，全空返回空。两者都跳过不需要的表达式。`NULLIF(a,b)` 在 `a = b` 为真时返回空，否则返回 `a`。
- 标量子查询须为一列，零行得 `NULL`，一行取该值，多行报 `CARDINALITY_ERROR`。`IN` 子查询也须为一列。`EXISTS` 只看是否有行，即使全为空也为真。

## 5. 表、索引、约束与写入

- 表至少一列，列名唯一，至多一个主键。表级键和外键可由多列组成，列序有意义。索引名在库内唯一。`IF NOT EXISTS` 和 `IF EXISTS` 仅使对应的重名创建和缺失删除成为空操作。
  建索引须包括旧行，已有重复键时创建唯一索引报 `CONSTRAINT_VIOLATION` 且不留下索引。约束自动建立的索引不能单独删除，违反时报 `CATALOG_ERROR`。
  删表一并删除其索引。若仍被其他表的外键引用，删表报 `CONSTRAINT_VIOLATION`。自引用不阻止删表。
- **边界 3　空值。** 主键隐含 `NOT NULL`。`UNIQUE` 和唯一索引允许多个 `NULL`，复合键任一列为空就不冲突。
  `CHECK` 按候选行求值，仅假违反约束。`DISTINCT`、分组、分区和集合运算按列比较时两个 `NULL` 视作相同。
- 外键按列位置引用同型的主键或唯一键，省略引用列则使用主键。允许自引用。子键任一列为空即免检，其余须有父行。
  父行删除或被引用键改变时，`ON DELETE` 和 `ON UPDATE` 各至多声明一次，均默认 `RESTRICT`（有依赖就拒绝）。
  `CASCADE` 分别删除子行或同步新键，`SET NULL` 将整组子键置空。多级级联递归生效，同一行的同一变更不重复执行。所有派生写入也须满足约束，失败回滚整句。
- `INSERT` 未列出目标列时按表定义顺序提供所有列，`VALUES` 每组或查询结果宽度必须匹配目标列数。
  省略的列逐行取 `DEFAULT` 表达式，无默认值取 `NULL`。显式 `NULL` 不触发默认值。默认表达式不引用行，`CHECK` 只引用本表列。
- `ON CONFLICT` 仅处理主键或唯一性冲突。指定列须按序匹配某个唯一键，未指定则匹配任一唯一键。未命中该目标的冲突照常报错。
  `DO NOTHING` 跳过冲突行。`DO UPDATE` 的目标为已有行，`excluded.列名` 表示待插入值，未限定列或 `<目标表名>.列名` 均指已有行。`WHERE` 非真则跳过，更新后仍须满足全部约束。
  多行插入按输入顺序处理，约束和冲突判断能看到本句之前已处理的行。
- `UPDATE` 和 `DELETE` 只操作语句开始时命中的行，省略 `WHERE` 匹配所有行。各 `SET` 右侧都按原行求值，再同时赋值。一个目标列不能重复指定。

## 6. 查询

### 名称、连接与投影

- 无 `FROM` 时输入一行零列。别名遮蔽原表名。列名从当前查询层向外查找，内层可引用外层行，当前层多重匹配报 `CATALOG_ERROR`。
  无关子查询独立求值，相关子查询按当前外行解释。派生表和公共表表达式的列取其查询输出名，显式列名列表覆盖这些名字。
- 连接自左至右，括号改变组合。`CROSS JOIN` 和优先级更低的逗号连接都取笛卡尔积。其他连接省略 `ON` 时条件为真。`JOIN` 即 `INNER JOIN`，保留 `ON` 为真的每对行。
  `LEFT`、`RIGHT`、`FULL` 再分别保留左、右、两边未匹配的行，缺失的一侧全部补 `NULL`。`WHERE` 在补空后执行。
- 显式别名（含 `AS alias`）优先。未命名列引用用去掉限定符的列名。`*` 按来源从左到右、各表定义顺序展开，`t.*` 只展开指定来源。
  无别名的 `COUNT(*)` 叫 `count(*)`。其余表达式用简短小写文本，具体文本不作判定，需固定列名时使用别名。保留重复输出名。
- 先做连接和过滤，再分组、聚合、`HAVING`，再计算窗口与投影、`DISTINCT`。无 `ORDER BY` 不保证输出顺序。
  `ORDER BY` 可用输出别名，同名时优先取唯一输出名。多项按书写顺序比较。`OFFSET` 先跳过，`LIMIT` 再截取，两者须为非负 `INTEGER`，否则报 `INVALID_ARGUMENT`。
- **边界 4　排序。** 默认 `ASC NULLS LAST`，`DESC` 默认 `NULLS FIRST`。显式空值位置覆盖默认。`TEXT` 按 UTF-8 无符号字节字典序（Unicode 码点序）比较，区分大小写。

### 分组、聚合与窗口

`GROUP BY` 按分组表达式等值划分，`HAVING` 过滤整组。分组查询中未聚合的输入列须由分组项给出。
无分组项但有普通聚合时，全部输入组成一组，空输入也返回一行。指定分组时空输入返回零行。

- `COUNT(*)` 计所有行，`COUNT(e)` 计非空行，均返回整数，空集为 0。其他聚合忽略空值，无非空项时返回 `NULL`。
  聚合内 `DISTINCT` 先对非空参数去重。`MIN`、`MAX` 取最小、最大值。
  `SUM` 汇总数字，全整数结果为整数，越界报 `NUMERIC_OVERFLOW`。有实数则用实数。`AVG` 为实数算术平均值。
- `OVER` 将 `ROW_NUMBER`、`RANK`、`DENSE_RANK`、`LAG`、`LEAD` 及 `SUM`、`COUNT`、`AVG` 用作窗口函数，保留每一行。窗口聚合不带 `DISTINCT`。
  省略 `PARTITION BY` 为单个分区。窗口排序只决定分区内位置，排序项全等的行并列，并列行保持输入次序。
- `ROW_NUMBER` 从 1 连续编号。`RANK` 给并列行相同的首行序号，`DENSE_RANK` 按不同排序值从 1 连续编号。
  `LAG(e[, n[, d]])`、`LEAD(e[, n[, d]])` 取分区内向前、向后 `n` 行的值。`n` 为非负整数，默认 1，0 指本行。越界取 `d`，默认空。目标行的空值原样返回。
- **边界 5　窗口帧。** 仅支持 `ROWS`，按行位置计算，含两端，裁至分区边界。省略帧时，有窗口排序默认 `ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`，即使并列也逐行累计。无排序默认整个分区。
  单边界的结束位置为 `CURRENT ROW`。偏移量须为非负整数，否则报 `INVALID_ARGUMENT`。`PRECEDING` 向前，`FOLLOWING` 向后，`UNBOUNDED` 取对应分区端点。起点晚于终点为空帧。
  仅窗口聚合受帧限制。空帧沿用空集聚合规则，排名和位移仍看整个分区。

### 集合与公共表表达式

**边界 6　集合与递归。** `UNION`、`UNION ALL`、`INTERSECT`、`EXCEPT` 同优先级且左结合。列数须一致，对应类型须相容。
结果列名取最左查询。`UNION ALL` 保留重复，另三种分别为去重并集、交集、左差集。末尾的排序及限量作用于整个结果。

`WITH` 中的名称只在本查询有效，后项可引用前项。递归项须用 `WITH RECURSIVE` 和“初始查询 `UNION [ALL]` 递归查询”形式。
初始项不引用自身，递归查询只允许在 `FROM` 中引用自身一次，代表上一轮新行。
`UNION` 在初始项、同一轮以及所有历史结果间去重，`UNION ALL` 全部保留。没有新行即停止。
初始项深度为 0，第 `n` 轮产生的新行深度为 `n`，产生超出 `maxRecursionDepth` 的行时报 `INVALID_ARGUMENT`。

## 7. 事务与可串行化隔离

`db.exec` 和 `db.execMany` 共用一个 SQL 事务上下文。`BEGIN [READ ONLY]` 开始，`COMMIT` 提交，`ROLLBACK` 整体回滚。
无显式事务时每条查询或写入独立自动提交。`db.begin()` 创建的事务由各自的对象控制，不改变 SQL 上下文。
嵌套 `BEGIN`、无事务的事务结束或保存点操作、只读事务中的数据或结构写入均报 `TRANSACTION_ERROR`。

`SAVEPOINT name` 建立保存点。同名可嵌套，后进先出（LIFO），总是命中最近的同名点。
`ROLLBACK TO name` 撤销该点之后的数据和结构变更，丢弃较新的点，保留目标点可再次回滚。
`RELEASE name` 删除目标及所有较新的点，保留修改且不提交事务。找不到目标报 `TRANSACTION_ERROR`。
API 的保存点名为非空字符串，按原值匹配。SQL 名遵守标识符规则。

**边界 7　冲突在提交时裁定。** 实现多版本并发控制（MVCC）和可串行化快照隔离（SSI）。

1. `BEGIN` 或 `begin()` 返回时立即固定快照，即使首次读取发生在别人提交后，也只见开始时已提交的版本和自己的先前修改。未提交写入不阻塞或污染其他事务的读取。
2. 生存期相交即并发。并发事务写同一行或争用同一非空唯一键，先提交者胜（FCW）。后提交者在 `COMMIT` 报 `SERIALIZATION_FAILURE`。自身快照中已可见的约束冲突仍在执行语句时报错。
3. 谓词读（SIREAD）覆盖点查键、扫描区间（含开闭端点和空隙）或全表。全表读及无条件聚合覆盖整表。未命中也算读，不相交的索引键或区间不互相冲突。
   若 B 的插入、删除或更新前后的键命中并发 A 的读范围，记从读者到写者的反依赖 `A → B`。先写后读也须识别，包括读到旧版本和快照中不存在的新增行。
4. 两个事务构成 `A → B → A`，先提交者成功，后提交者中止。三个不同且未中止的事务形成 `A → B → C` 时，按提交时已形成的边判断。
   C 先提交，B 再提交时中止 B。B 已提交，C 再提交时中止 C。若 B 和 C 均已提交，A 才补齐结构，则 A 提交时中止，即使 A 只读。
   仅一条单向反依赖不足以中止。中止统一报 `SERIALIZATION_FAILURE`，不发布任何修改。
5. 旧版本与谓词读必须保留到所有可能依赖它们的重叠事务结束。回收时被替换版本的提交序号须早于最老活跃快照，且不能破坏仍需判断的反依赖。当最老活跃快照推进时，`commit()`/`rollback()` 或 `checkpoint()` 应及时增量回收早于该快照的旧行版本（无需等到全部事务结束或调用 `vacuum()`）；所有事务结束后 `deadVersions` 应归零。

**边界 8　语句原子性。** 每条语句取得递增的命令序号 `cmdId`。查询和写入的源行选择只见自己更早命令的写入。
同句写入不会使行被再次选中。任一行出错，整句（含索引和级联修改）自动回滚，外层事务仍为 `active`，可继续执行。

**边界 9　结构与维护。** 建删表和索引可在单个活跃事务中执行，随事务或保存点回滚。执行时另有活跃事务报 `TRANSACTION_ERROR`。
`CHECKPOINT` 只处理已提交内容。`VACUUM` 和 `vacuum()` 均要求没有活跃事务，显式事务内或有并发事务时报 `TRANSACTION_ERROR`。
两条维护语句分别执行同名 API 的效果，SQL 返回普通非查询结果。

## 8. 错误码及优先级

同一操作有多处错误时按下列阶段优先判断。选项和 API 实参形状在进入相应操作时校验。执行期按求值次序报第一个实际触发的错误，不求值的分支不触发运行期错误。

| 顺序 | `VaultError.code` | 判定 |
| --- | --- | --- |
| 1 | `DATABASE_CLOSED` | 已关闭 |
| 2 | `TRANSACTION_ERROR` | 事务状态、只读限制、保存点或维护操作不合法 |
| 3 | `SYNTAX_ERROR` | 词法、语法、单句限制或占位符形式错误 |
| 4 | `CATALOG_ERROR` | 名称缺失、重复或歧义，非法主键、外键、索引、冲突目标或列引用 |
| 5 | `CARDINALITY_ERROR` | 静态可知的列数不匹配，包括插入、集合、公共表列名和单列子查询 |
| 6 | `TYPE_ERROR` | 类型不兼容、非法参数值类型或非布尔谓词 |
| 7 | `INVALID_ARGUMENT`、`NUMERIC_OVERFLOW`、`DIVISION_BY_ZERO`、`CARDINALITY_ERROR` | 非法选项、参数数量、函数实参数量或取值、递归深度等、数值越界、零除或零取余、标量子查询多行。按实际发生顺序 |
| 8 | `CONSTRAINT_VIOLATION` | 依次检查 `NOT NULL`、`CHECK`、主键或唯一性、外键 |
| 9 | `SERIALIZATION_FAILURE` | 提交时判定的写写冲突或危险结构 |
| 10 | `IO_ERROR`、`CORRUPTION_ERROR` | 底层操作失败、持久化数据损坏。读取必需数据时失败立即中止，不得当作查询无结果 |

## 9. 文件系统与故障恢复

`src/vfs.js` 导出 `createNodeVfs(rootDir)`，必要时创建根目录。指定 `options.vfs` 时，**全部磁盘 I/O** 必须使用传入对象的以下方法。
禁止直接访问宿主文件系统，连探测路径、建目录、临时存储、恢复和清理也须遵守。文件描述符 `fd` 由该对象提供。

| 同步方法 | 契约 |
| --- | --- |
| `open(name, mode) → fd` | `r` 只读、`rw` 读写，均要求已存在。`rwc` 读写且不存在则创建，保留已有内容。`rwct` 同时截断为零 |
| `close(fd)` | 关闭句柄 |
| `read(fd, u8, offset, length, position) → bytesRead` | 从文件绝对字节位置读至 `Uint8Array` 的 `offset` 起，最多 `length` 字节，返回实读数，末尾为 0 |
| `write(fd, u8, offset, length, position) → bytesWritten` | 从数组指定区间向文件绝对字节位置写入，返回实写数 |
| `sync(fd)` | 持久化该文件内容与长度 |
| `truncate(fd, length)` | 将文件长度调整为给定字节数 |
| `size(fd) → number` | 取当前字节数 |
| `exists(name) → boolean` | 查询文件是否存在 |
| `unlink(name)` | 删除文件 |
| `rename(oldName, newName)` | 原子更名，可替换已有目标 |
| `syncDir()` | 持久化目录项变更。Windows 上目录同步遇 `EINVAL`、`EPERM`、`EISDIR` 时安全返回 |
| `list() → string[]` | 按 JavaScript 默认字符串升序列出逻辑文件名 |

**边界 10　文件名与损坏界线。** 文件名为单层非空逻辑名，不得为 `.` 或含 `/`、`\`、`..`、零字节。所有名称参数（包括更名两端）都须校验。
非法名或模式抛 `code = 'EINVAL'` 的 `Error`。底层错误保留原始 `.code`，如 `ENOENT`、`EBADF`、`EIO`、`ENOSPC`。

- 未 `sync` 的写入或截断、未 `syncDir` 的目录变更在崩溃时可能丢失。提交的首次 `sync` 失败时该次写入不得生效。尾部可能只保留写入前缀，或末尾 512 字节扇区发生撕裂、截断或损坏。
  重开时自动丢弃未持久化的不完整修改及撕裂尾部，恢复至最后完整提交。未提交事务不留痕迹，不因这些尾部残片报损坏。
- 同步提交成功即持久，进程被强制终止后也不得丢失。正在提交或正在做检查点、空间回收时中断，重开后每个事务只能整体存在或整体消失，已确认提交始终可见。
  `EIO`、`ENOSPC` 等失败在引擎接口报 `IO_ERROR`，不能损坏先前的已提交状态，解除故障后可继续正常提交。
- 在 `checkpoint()` 后最大的数据文件发生位翻转时，读取受损数据或执行 `integrityCheck()` 必须报 `CORRUPTION_ERROR`（打开时读到损坏也适用）。不得把持久数据损坏当作正常尾部丢弃。

## 10. 确定性 I/O 预算

按文件系统的实际读写字节数、`sync(fd)` 调用次数和所有文件的逻辑长度总和计量，`syncDir()` 单独计数。
`1 KB = 1024` 字节，`1 MB = 1024 KB`。不按耗时判定。数据库必须分页持久化，支持跨页大文本（包括 2 至 12 KB 的文本值），能在冷启动后直接查询，不能依赖上个实例的内存。

使用默认页大小，表含 10,000 行，每行约 100 字节（其中 `payload` 约 80 字节）。结构如下。

```sql
CREATE TABLE items (id INTEGER PRIMARY KEY, code TEXT UNIQUE, grp INTEGER, payload TEXT);
CREATE INDEX idx_grp ON items(grp);
```

完成 `checkpoint()` 并关闭，以 `cachePages: 64` 冷缓存重开后清零计数。不得在打开时预载全库。
读预算按单次查询计，范围查询按主键连续命中 100 行。写预算按下列操作开始到提交返回计，不含建库和初始装载。

| 操作 | 硬上限或下限 |
| --- | --- |
| 按主键或二级索引点查一行 | 每次读取 ≤ 64 KB |
| 索引范围查 100 行 | 读取 ≤ 160 KB |
| 单行插入或更新并提交 | 写入 ≤ 64 KB，`sync` 1 至 3 次 |
| 连续 100 次单行提交 | 合计写入 ≤ 4 MB |
| 另起空库插入 5,000 行（载荷约 120 字节），做检查点。删除 4,500 行，再做检查点并 `vacuum()` | `pagesAfter < pagesBefore`，总文件字节数比插入后检查点时缩减至少 50% |

## 11. 命令行

`node bin/vaultdb.js <dir> [--json] [-c sql | -f file]`

`--json` 也可放在 `-c sql` 或 `-f file` 之后。`-c` 接受整段 SQL，`-f` 读取 UTF-8 文件，二者互斥。省略则从标准输入读到末尾。按 `execMany` 执行并关闭数据库。
成功退出码 0。`--json` 时标准输出始终为 `JSON.stringify(results)` 加换行，单句也返回 `QueryResult[]`，未成功取得结果时为 `[]`。
数据库或输入文件出错退出码 1，标准错误为 `ERROR [CODE]: msg` 加换行，文件读取失败使用 `IO_ERROR`。用法错向标准错误输出用法，退出码 2。
