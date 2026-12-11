请帮我把这个纯 Node 工具项目（`workbench`）里的五个模块补完整，现在 `src/` 下只有最粗糙的空壳。每个模块在 `src/` 下有自己的文件，在 `test/` 下也有对应的测试文件。要求如下：

**一、表达式与公式表引擎（`src/expr.js`）**
导出 `ExprError`（继承 `Error`，`name` 为 `'ExprError'`）、`compile(source)`、`evaluate(source, vars = {})`、`extractVars(source)`、`evaluateSheet(cells, baseVars = {})`：
1. `source` 非字符串抛 `TypeError`；空串、纯空白或语法错抛 `ExprError`。`vars` 省略或 `undefined` 视作 `{}`，否则须为非 `null` 对象（否则抛 `TypeError`）。求值结果是 `number` 或 `boolean`。
2. 字面量：数字只支持十进制整数或小数（如 `0`、`42`、`3.14`，小数点前后都须有数字，不支持 `.5`、`5.`、`1e5`、`0x10`）；布尔为 `true`、`false`（区分大小写，二者是保留字，不可作变量名）；标识符匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`。记号之间可有任意空白。
3. 优先级高→低：`(...)` 与函数调用 → `**`（右结合；一元符号作用于幂结果，故 `-2 ** 2` 为 `-4`、`(-2) ** 2` 为 `4`；指数位允许一元，故 `2 ** -1` 为 `0.5`、`2 ** 3 ** 2` 为 `512`）→ 一元 `+` `-` `!`（右结合）→ `*` `/` `%`（左结合，`%` 同 JS）→ `+` `-` → `<` `<=` `>` `>=` → `==` `!=` → `&&` → `||` → 三元 `?:`（右结合）。
4. 严格类型与短路：算术（含一元 `+` `-`）与比较要求有限 `number`；`!`、`&&`、`||` 的两侧与三元条件要求 `boolean`；`==`/`!=` 接受 `number` 或 `boolean`，异类型恒不等（`1 == true` 为 `false`）；`&&`、`||`、`?:` 必须短路，未走的分支不求值；`/ 0`、`% 0` 或算术结果非有限数抛 `ExprError`；类型不符抛 `ExprError`；结果 `-0` 规范化为 `0`。
5. 内置函数：`abs(x)`、`floor(x)`、`ceil(x)`、`min(a, ...)`（至少 1 个参数）、`max(a, ...)`（至少 1 个参数）、`clamp(x, low, high)`（`low > high` 抛 `ExprError`）；参数须为有限 `number`。标识符后面的下一个记号是 `(` 时为函数调用，否则为变量。未知函数名或参数个数不对属于语法错，`compile` 时就抛 `ExprError`。
6. 变量只读 `vars` 的自有属性（`Object.hasOwn`，不读 `toString`/`constructor` 等继承来的），值须为有限 `number` 或 `boolean`，缺失或类型不符抛 `ExprError`。
7. `extractVars(source)` 静态提取全部变量引用（含短路后不会求值的分支，不含函数名），去重后按默认的 `sort()` 顺序返回新数组。
8. `compile(source)` 立即解析校验，返回 `{ evaluate(vars = {}), vars() }`（`vars()` 与 `extractVars` 结果相同，每次返回新数组）；同一个编译结果可以用不同的 `vars` 反复求值。
9. `evaluateSheet(cells, baseVars = {})`：`cells` 须为非 `null` 非数组对象（否则 `TypeError`），每个键须为合法且非保留字的标识符、值为字符串（否则 `ExprError`）。表达式里的名字先找单元格、再找 `baseVars`（单元格覆盖同名的 `baseVars`，所以 `a: 'a + 1'` 即使 `baseVars` 有 `a` 也算自己引用自己）。按 `extractVars` 得到的静态依赖排序求值并检测循环引用（有环抛 `ExprError`，静态依赖在不会求值的分支里也算）；不改入参，只返回以 `cells` 的键为键的结果对象。

**二、Cron 定时表达式与调度（`src/cron.js`，全部按 UTC 计算）**
导出 `CronError`（继承 `Error`，`name` 为 `'CronError'`）、`parseCron(expression)`、`matchesCron(expressionOrParsed, date)`、`nextRuns(expressionOrParsed, fromDate, count = 1)`、`prevRuns(expressionOrParsed, fromDate, count = 1)`、`betweenRuns(expressionOrParsed, startDate, endDate, { limit = 1000 } = {})`：
1. `expression` 既不是字符串也不是 `parseCron` 的返回对象时抛 `TypeError`；`date`/`fromDate`/`startDate`/`endDate` 不是有效 `Date`（含 `Invalid Date`）时抛 `TypeError`。
2. 别名（先去首尾空白，不区分大小写）：`@yearly`/`@annually`→`0 0 1 1 *`，`@monthly`→`0 0 1 * *`，`@weekly`→`0 0 * * 0`，`@daily`/`@midnight`→`0 0 * * *`，`@hourly`→`0 * * * *`；其它以 `@` 开头的抛 `CronError`。
3. 标准 5 字段，以空白分隔（首尾空白忽略）：分（`0`–`59`）、时（`0`–`23`）、日（`1`–`31`）、月（`1`–`12`，也可写不区分大小写的 `JAN`–`DEC`）、周几（`0`–`7`，`0` 和 `7` 都是周日并归一化为 `0`，也可写不区分大小写的 `SUN`–`SAT` 对应 `0`–`6`）。英文名只用于月和周几字段。段数不是 5、值越界或写法不对都抛 `CronError`。
4. 每个字段可用逗号分隔多项（不允许空项），每项是 `*`、`*/step`、`val`、`start-end`、`start-end/step` 之一。数字允许前导零，不允许正负号；`step` 须为 `>= 1` 的整数，且不能跟在单个值后（如 `5/2` 抛 `CronError`）；区间须 `start <= end`（`5-1`、`FRI-MON`、`FRI-SUN` 都抛错）；周几的 `*` 对应 `0`–`6`（`7` 只能作为显式值或区间端点，如 `5-7` 为 `[0, 5, 6]`）。
5. `parseCron` 返回 `{ minute, hour, dayOfMonth, month, dayOfWeek, domRestricted, dowRestricted }`，五个数组升序去重；`domRestricted` 为日字段原文是否不等于 `'*'`（`*/2`、`1-31` 都是 `true`），`dowRestricted` 同理看周几字段。
6. Vixie 语义：`domRestricted` 与 `dowRestricted` 都为 `true` 时，日与周几满足其一即可（OR），否则两者都要满足（AND）。`matchesCron` 按 UTC 校验五个字段，忽略秒和毫秒。
7. `nextRuns` 返回严格晚于 `fromDate` 的 `count` 个整分（秒、毫秒为 0）UTC `Date`，升序；`prevRuns` 返回严格早于 `fromDate` 的 `count` 个整分 UTC `Date`，降序（最近的在前）。`count` 须为非负整数（否则抛 `RangeError`）；`count` 为 `0` 时照常校验其它参数，然后返回 `[]`。从起点往后（或往前）10 年内找不到下一次（如 `0 0 31 2 *`）抛 `CronError`。
8. `betweenRuns` 返回闭区间 `[startDate, endDate]` 内全部整分匹配时刻（UTC `Date`，升序），最多 `limit` 条（超出时截断，不抛错），没有匹配返回 `[]`。`endDate < startDate` 或 `limit` 不是非负整数时抛 `RangeError`。

**三、保留注释的 INI 配置引擎（`src/ini.js`）**
导出 `IniError`（继承 `Error`，`name` 为 `'IniError'`）、`parseIni(text)`、`parseDocument(text)`、`stringifyIni(obj)`：
1. `parseIni` 和 `parseDocument` 的 `text` 非字符串时抛 `TypeError`；`stringifyIni` 的 `obj` 不是 `{ globals: {...}, sections: { 节名: {...} } }` 这种由普通对象组成的结构时抛 `TypeError`；其余语法错误、重名、非法节名/键名、值类型不符都抛 `IniError`。
2. 兼容 `\n` 与 `\r\n` 输入。空行只含空白；整行注释是可选的前导空白后跟 `#` 或 `;`。引号外的 `#` 或 `;`，如果位于 `=` 后的前导空白之后（值的开头），或前面紧挨着至少一个空格/制表符，就从它起到行尾为行内注释（`a = # c` 的值为 `''`，`a = red # c` 的值为 `'red'`，`url = http://x#1` 中的 `#1` 保留在值里）。
3. 节头 `[name]`（行首空白忽略，方括号内的空白裁掉；`]` 后只能有空白或以 `#`/`;` 开头的注释）。键值对只用第一个 `=` 分隔，键名裁掉首尾空白。节名与键名须匹配 `/^[A-Za-z0-9._-]+$/`，区分大小写；第一个节头之前的键属于全局区。重复节名、同一节（或全局区）内重复键名、缺 `=`、`[` 未闭合、`]` 后有非注释文字都抛 `IniError`。
4. 值有三种写法：首个非空白字符是 `"` 时按双引号解析（支持转义 `\\`、`\"`、`\n`、`\r`、`\t`，其它转义、未闭合都抛 `IniError`）；是 `'` 时按单引号原样取到下一个 `'`（不转义，未闭合抛 `IniError`）；两种引号闭合后都只能跟空白或以 `#`/`;` 开头的注释，否则抛 `IniError`。其余为裸值（去掉行内注释后裁掉首尾空白）。
5. `parseIni(text)` 与 `doc.toObject()` 返回新的普通对象 `{ globals: {...}, sections: { [name]: {...} } }`，所有值都是字符串，没有键的节保留为 `{}`；全局键与同名的节互不影响。
6. `parseDocument(text)` 返回保留注释、空行与顺序的文档对象，下面方法里 `section` 为 `null` 表示全局区，节名或键名不合法时抛 `IniError`：
   - `get(section, key)`（没有时返回 `undefined`）、`has(section, key)`、`sections()`（按出现顺序的节名数组）、`keys(section)`（该节按出现顺序的键名数组，节不存在返回 `[]`）、`toObject()`（返回的是副本，改它不影响文档）。
   - `getTyped(section, key, type)`：先校验 `type` 须为 `'string'`、`'number'`、`'boolean'`、`'list'` 之一（否则 `IniError`）；键不存在返回 `undefined`；值不符合所求类型时抛 `IniError`。`string` 返回原值；`boolean` 裁剪后不区分大小写认 `true/yes/on/1` 与 `false/no/off/0`；`number` 裁剪后须匹配 `/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/` 且是有限数（`-0` 返回 `0`）；`list` 裁剪后为空串返回 `[]`，否则按逗号拆分并裁剪每项，不允许空项。
   - `set(section, key, value)`：`value` 须为 `string`、有限 `number` 或 `boolean`（否则抛 `TypeError`），数字和布尔按 `String(value)` 存。写出的键值行格式为 `key = 值`；值为空串、有首尾空白、以 `"` `'` `#` `;` 开头、含换行符/回车符/制表符、或含“空白后紧跟 `#`/`;`”时，写成双引号形式（`\` `"` 换行 回车 制表符分别转义为 `\\` `\"` `\n` `\r` `\t`），否则原样写出。已有的键原地改写这一行：保留原行的缩进和行内注释（注释用一个空格接在值后面）。节内没有这个键时，新行插在该节最后一个键值行之后（该节还没有键值行时插在节头之后；全局区还没有键值行时插在文档最前面）。节不存在时在文档末尾追加：先去掉文档末尾的空行，文档还有内容时加一个空行，再加 `[name]` 和新的键值行。
   - `delete(section, key)` 删掉该键所在的行（注释和节头保留），返回是否删到；`deleteSection(section)` 删掉节头及其后直到下一个节头之前的所有行，返回是否删到（`section` 为 `null` 抛 `IniError`）。
   - `stringify()`：未改动的行原样保留（`\r\n` 输入的行尾 `\r` 去掉），去掉文档末尾的空行后用 `\n` 连接；有内容时以一个 `\n` 结尾，没有任何行时返回 `''`。
7. `stringifyIni(obj)`：值须为字符串（否则抛 `IniError`），每个键值行按第 6 条 `set` 的格式与加引号规则写出；全局键在前，各节在后，每个节头前加一个空行（节头是第一行时不加）；有内容时以一个 `\n` 结尾，空结构返回 `''`；`parseIni(stringifyIni(obj))` 与 `obj` 深相等。

**四、行级 Diff 与 Unified Patch 引擎（`src/diff.js`）**
导出 `PatchError`（继承 `Error`，`name` 为 `'PatchError'`）、`diffLines(oldText, newText)`、`createPatch(oldText, newText, { oldName = 'a', newName = 'b', context = 3 } = {})`、`parsePatch(patchText)`、`applyPatch(oldText, patchText)`、`reversePatch(patchText)`：
1. 文本参数非字符串抛 `TypeError`；`context` 不是非负整数抛 `RangeError`；补丁写法无效或应用失败抛 `PatchError`。
2. 行拆分与末尾换行：按 `\n` 拆分，`""` 为 0 行；`"\n"` 为 `['']` 且有末尾换行；`"a"` 为 `['a']` 无末尾换行；`"a\n"` 为 `['a']` 有末尾换行。只有一段文本的最后一行可能没有换行。还原：0 行为 `""`，否则为 `lines.join('\n') + (有末尾换行 ? '\n' : '')`。
3. `diffLines(oldText, newText)` 只比较行序列（`"a\n"` 与 `"a"` 都是 `['a']`），返回编辑步数（删除行数 + 插入行数）最少的编辑脚本 `{ type: 'equal' | 'delete' | 'insert', line }[]`；在两个 `equal` 之间（或开头、结尾）的每段连续修改里，所有 `delete` 都在 `insert` 前面。
4. `createPatch(oldText, newText, options)`：`oldText === newText` 返回 `''`；否则先写 `--- ${oldName}\n+++ ${newName}\n`，再写各个 hunk。编辑脚本按第 3 条得到，但如果某个 `equal` 行在一侧是没有换行的最后一行、在另一侧不是，就把它改成 `delete` + `insert`（并入相邻的修改段，段内 `delete` 仍在 `insert` 前）。每个 hunk 在修改前后各带最多 `context` 行 `equal` 作上下文；两处修改之间的 `equal` 行数 `<= 2 * context` 时合并为同一个 hunk，否则拆开。hunk 内每行以 `' '`（equal）、`'-'`（delete）、`'+'`（insert）开头。
   hunk 头总是写全为 `@@ -oldStart,oldCount +newStart,newCount @@`：`oldStart` 是 hunk 中第一个旧行的行号（从 1 起）；`oldCount === 0` 时 `oldStart` 是插入位置之前那一行的行号（插在最前面时为 `0`）；`newStart`/`newCount` 同理。没有换行的最后一行出现在 hunk 里时，紧跟这一行输出一行 `\ No newline at end of file`。补丁以 `\n` 结尾。
5. `parsePatch(patchText)`：`''` 返回 `{ oldName: '', newName: '', hunks: [] }`；否则第一行须为 `--- 名称`、第二行须为 `+++ 名称`，之后至少一个 hunk。hunk 头须完整匹配 `@@ -start[,count] +start[,count] @@`（省略 `,count` 表示 `1`，`@@` 之后不能有别的文字）。返回 `{ oldName, newName, hunks }`，每个 hunk 为 `{ oldStart, oldCount, newStart, newCount, lines: [{ type, line, noNewline }] }`（`line` 不含前缀；紧跟 `\ No newline at end of file` 的行 `noNewline` 为 `true`，其余为 `false`）。缺头、有头无 hunk、非法 hunk 头、hunk 内某行不以 `' '` `'-'` `'+'` 开头（空行也算）、`\ No newline at end of file` 出现在 hunk 第一行或连续出现、或 hunk 实际行数与 `oldCount`/`newCount` 不符，都抛 `PatchError`。补丁末尾的 `\n` 可有可无。
6. `applyPatch(oldText, patchText)`：空补丁原样返回 `oldText`；按 hunk 顺序和行号严格核对每个 `equal`/`delete` 行（不模糊搜索偏移）：内容须相同，且 `noNewline` 须与这一行在旧文本里是否缺换行一致。hunk 越界、与前一个 hunk 重叠或顺序颠倒、内容或换行状态不符都抛 `PatchError`。结果中每一行的换行状态：来自补丁的行（`equal`/`insert`）按它的 `noNewline`，未被补丁触及的行保留在旧文本里的状态；缺换行的行若不是结果的最后一行也抛 `PatchError`。
7. `reversePatch(patchText)`：空补丁返回 `''`；否则生成精确的反向补丁（互换新旧名称和起始/计数，`delete` 与 `insert` 互换且每段连续修改中 `delete` 仍在 `insert` 前，保留 `noNewline`），格式同第 4 条，使 `applyPatch(newText, reversePatch(patch))` 还原 `oldText`。

**五、HTTP 路径路由器与反向 URL 生成器（`src/router.js`）**
导出 `RouterError`（继承 `Error`，`name` 为 `'RouterError'`）、`createRouter({ caseSensitive = false, trailingSlash = 'ignore' } = {})`：
1. `caseSensitive` 非布尔或 `trailingSlash` 不是 `'ignore'`/`'strict'` 时抛 `RangeError`。方法不区分大小写并归一化为大写：注册时可用 `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`/`OPTIONS` 七个标准方法或 `*`（任意方法），`match` 只接受七个标准方法；方法非字符串抛 `TypeError`，其余不合法的抛 `RouterError`。
2. `router.add(method, pattern, handler, { name, constraints } = {})`：`pattern` 非字符串抛 `TypeError`；须以 `/` 开头，不能含 `?`、`#`、`//`，除根 `/` 外不能以 `/` 结尾（否则 `RouterError`）。每段可以是静态文字（不含 `:` 和 `*`）、`:param`（名字匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`）或只能作为最后一段的 `*wildcard`（名字规则同上）。同一路由内参数（含通配符）不能重名。`constraints` 的键须是已声明的参数名，值须为不带 `g`/`y` 标志的 `RegExp`；`name` 如果给出须为非空字符串且不与已注册的重名。同一方法下“规范段结构”相同的路由视为冲突并抛 `RouterError`：逐段比较，静态文字相同（`caseSensitive` 为 `false` 时按小写比），或同位置都是无约束参数，或同位置都是无约束通配符，或同位置的约束正则 `source` 与 `flags` 都相同（参数名不同不影响）。不同方法、或同位置约束正则不同的路由可以共存。以上不合法的写法都抛 `RouterError`。
3. `router.match(method, url)`：参数非字符串抛 `TypeError`，方法不合法或 `url` 不以 `/` 开头抛 `RouterError`。先丢掉 `#` 及之后的内容，再按第一个 `?` 拆成路径与查询串；路径含 `//` 直接返回 `null`；`trailingSlash` 为 `'ignore'` 时忽略非根路径末尾的一个 `/`，为 `'strict'` 时须精确匹配；`caseSensitive` 为 `false` 时静态段忽略大小写，参数值总是保留原样。路径逐段 `decodeURIComponent`，查询串按第 5 条解析，非法的 `%` 写法都抛 `RouterError`（无论是否有路由命中）；之后再匹配。`:param` 匹配恰好一个非空段；`*wildcard` 匹配剩下的至少 1 个非空段（`/files/*p` 匹配 `/files/a` 与 `/files/a/b`，不匹配 `/files` 与 `/files/`），值为各段解码后用 `/` 连接。`constraints` 用 `regex.test(值)` 校验解码后的值（不会自动加 `^`/`$`）。
4. 优先级：有精确方法的路由命中时只在它们之中选，否则才看 `*` 方法的路由；同一层里从第 0 段起逐段比较，同位置上 静态 > 有约束的参数 > 无约束的参数 > 有约束的通配符 > 无约束的通配符，第一个分出高下的位置决定结果；全部相同时先注册的优先。
5. 查询串：按 `&` 拆开并跳过空项；每项按第一个 `=` 拆成键和值（没有 `=` 时值为 `''`），键和值都先把 `+` 换成空格再 `decodeURIComponent`；只出现一次的键值为字符串，重复出现的为按出现顺序的字符串数组；结果是普通对象 `{}`，`toString`、`constructor` 这样的键也照常作为自己的属性。命中返回 `{ handler, name, params, query, pattern }`（`params` 是普通对象，`name` 未给时为 `null`，`pattern` 为注册时的原文），否则返回 `null`。
6. `router.allowedMethods(url)`：按第 3 条处理路径（忽略查询串），命中的路由里有 `*` 方法时返回全部 7 个标准方法的升序数组，否则返回命中路由方法去重后的升序数组，没有命中返回 `[]`。
7. `router.buildUrl(name, params = {}, query = {})`：`name` 未注册、缺参数、参数为空串、参数既不是字符串也不是有限数字、参数（转成字符串后）不满足 `constraints`、或通配符值含空段（`''`、`'/a'`、`'a//b'`、`'a/'`）都抛 `RouterError`；多余的参数忽略。静态段原样写出，`:param` 用 `encodeURIComponent` 编码，`*wildcard` 按 `/` 拆开逐段编码后用 `/` 连接。`query` 按键的顺序写成 `?k=v&k2=v2`（键和值都用 `encodeURIComponent`），值为 `null`/`undefined` 的跳过，数组展开为重复的键，其余值用 `String()` 转换；没有任何查询项时不加 `?`。

做完的标准：以上五个模块的规则全部生效；为每个模块补充对应的单元测试，运行 `npm test` 全部通过。
