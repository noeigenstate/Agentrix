请帮我把这个纯 Node 工具项目（`craftkit`）里的八个模块补完整，现在 `src/` 下只有最粗糙的空壳。每个模块在 `src/` 下有自己的文件，在 `test/` 下也有对应的测试文件。要求如下：

**一、Glob 路径通配符与多规则过滤器（`src/glob.js`）**
导出 `GlobError`（继承 `Error`，`name` 为 `'GlobError'`）、`expandBraces(pattern)`、`compileGlob(pattern, { dot = false, nocase = false } = {})`、`matchGlob(pattern, filePath, options = {})`、`filterPaths(paths, rules, options = {})`：
1. 类型校验：`pattern`、`filePath` 不是字符串时抛 `TypeError`；`options` 省略或为 `undefined` 时用默认值，否则须为非 `null` 对象，其中给出的 `dot`、`nocase` 须为布尔值（否则都抛 `TypeError`）；`paths`、`rules` 须为字符串数组（否则抛 `TypeError`）。`compileGlob` 和 `matchGlob` 的 `pattern` 为空串或纯空白时抛 `GlobError`；`expandBraces('')` 返回 `['']`。
2. 路径规范化：匹配前对 `filePath` 依次做：把所有 `\` 换成 `/`；去掉开头连续的 `./`；把连续多个 `/` 合并为一个；去掉末尾的 `/`（只剩根 `'/'` 时保留）。规范化后为空串的 `filePath` 不匹配任何模式（返回 `false`）。`pattern` 不做这种规范化：其中的 `\` 始终是转义符（`\x` 表示字面字符 `x`，不是路径分隔符）；只去掉末尾一个未转义的 `/`（`pattern` 本身是 `'/'` 时保留）。
3. `expandBraces(pattern)` 展开花括号，返回字符串数组：
   - 逗号分组 `{a,b}`，可以嵌套，分支可以为空。
   - 整数区间 `{start..end}`：花括号里整体是 `start..end`，`start`、`end` 都匹配 `/^-?\d+$/`；按闭区间展开，`start > end` 时降序（如 `{3..1}` 得 `['3', '2', '1']`）；每个数按普通十进制写出，不补零。不支持步长：形如 `{1..5..2}`（三个整数以 `..` 相连）抛 `GlobError`。
   - 花括号里既没有未转义的逗号（嵌套花括号里的逗号不算）、又不是合法区间时（如 `{single}`），整个 `{...}` 连同两侧花括号原样保留为字面量，其中嵌套的花括号照常展开。
   - 未闭合的 `{`、多余的 `}`、或展开结果总数超过 1024 都抛 `GlobError`。
   - 被 `\` 转义的字符（如 `\{`、`\}`、`\,`）不参与花括号解析，并且在结果里保留反斜杠。
   - 多个分组按从左到右的笛卡尔积顺序返回（左边的分组变化最慢），不去重。
4. 通配语法（模式按未转义的 `/` 分段，与路径逐段对应，整个路径必须被完整匹配）：
   - `*` 匹配 0 个或多个非 `/` 字符；`?` 匹配恰好 1 个非 `/` 字符。
   - `**` 只能独占一整段，匹配 0 个或多个完整路径段（`a/**/b` 既匹配 `a/b` 也匹配 `a/x/y/b`）；在段内和其它字符混用（如 `a**b`）抛 `GlobError`。
   - 字符类 `[...]` 匹配 1 个非 `/` 字符：开头的 `!` 或 `^` 表示取反；支持区间 `a-z`（起点码点大于终点抛 `GlobError`）；`-` 位于类的开头（取反符号之后）或结尾时是字面 `-`；类内可用 `\` 转义（字面 `]` 写 `\]`，未转义的 `]` 总是结束字符类）。空类 `[]`、`[!]`、`[^]` 或未闭合的 `[` 抛 `GlobError`。
   - 模式末尾孤立的 `\` 抛 `GlobError`。其余字符（包括被 `\` 转义的字符）都按字面匹配。
5. 点文件与大小写：`dot` 为 `false` 时，以 `.` 开头的路径段只能被同一位置上以字面 `.` 开头（`\.` 也算）的模式段匹配：`*`、`?`、字符类都不能匹配这种段开头的 `.`，`**` 也不能匹配或跨过这种段；`dot` 为 `true` 时 `.` 按普通字符处理。`nocase` 为 `true` 时先把模式和路径都转成小写再匹配；默认 `false`，区分大小写。
6. `compileGlob(pattern, options)` 立即展开花括号并校验整个模式（有错立刻抛出），返回 `{ pattern, test(filePath) }`：`pattern` 是传入的原串；`test` 按上述规则返回布尔值（`filePath` 非字符串抛 `TypeError`），可以对不同路径反复调用；展开出的多个模式命中任意一个即算匹配。`matchGlob(pattern, filePath, options)` 的结果与 `compileGlob(pattern, options).test(filePath)` 相同。
7. `filterPaths(paths, rules, options)` 按顺序应用规则：
   - 空串、纯空白、以 `#` 开头的规则跳过。以 `!` 开头的是排除规则，`!` 之后的部分是模式（`!` 之后为空或纯空白抛 `GlobError`）；要匹配以 `!` 开头的字面文件名写 `\!`。规则不裁剪首尾空格。所有规则使用同一个 `options`。
   - 每个路径的初始状态：只要有一条正向（非排除）规则就是“不选”；否则（全是排除规则，或没有有效规则）是“选中”。然后依次看每条规则，命中正向规则改为选中，命中排除规则改为不选，后面的覆盖前面的。
   - 返回由选中的路径组成的新数组，保留原字符串（不是规范化后的）和原顺序，不去重。

**二、IPv4 与 CIDR 子网规划器（`src/cidr.js`）**
导出 `CidrError`（继承 `Error`，`name` 为 `'CidrError'`）、`parseIpv4(ip)`、`formatIpv4(value)`、`parseCidr(cidr)`、`containsIp(cidr, ip)`、`overlapsCidr(cidrA, cidrB)`、`splitCidr(cidr, newPrefix)`、`summarizeCidrs(cidrs)`、`allocateSubnets(supernet, requests)`：
1. 校验：`ip`、`cidr`、`cidrA`、`cidrB`、`supernet` 不是字符串时抛 `TypeError`；`formatIpv4` 的 `value` 不是 `number` 时抛 `TypeError`，不是整数或超出 `0..4294967295` 时抛 `RangeError`；`splitCidr` 的 `newPrefix` 不是整数（包括不是数字）或超出 `0..32` 时抛 `RangeError`；`cidrs`、`requests` 不是数组时抛 `TypeError`，`cidrs` 里的元素不是字符串时也抛 `TypeError`。所有地址和网段字符串都按下面第 2、3 条严格解析，不合法抛 `CidrError`。
2. `parseIpv4(ip)`：严格的 4 段点分十进制：不允许任何空白、正负号、空段或前导零（如 `01`、`00`），每段 `0..255`，否则抛 `CidrError`；返回无符号 32 位整数（`0..4294967295`，不会是负数）。`formatIpv4(value)` 把这样的整数写回点分十进制字符串。
3. `parseCidr(cidr)`：严格的 `ip/prefix` 格式：无空白、恰好一个 `/`，`ip` 按第 2 条，`prefix` 为不带前导零和符号的 `0..32` 整数，否则抛 `CidrError`；`ip` 部分可以带主机位（如 `192.168.1.77/24`）。返回对象 `{ input, normalized, ip, network, broadcast, mask, prefix, networkInt, broadcastInt, firstHost, lastHost, totalCount, usableCount }`：
   - `input` 为原串；`ip`、`network`、`broadcast`、`mask`、`firstHost`、`lastHost` 为点分十进制字符串；`prefix`、`networkInt`、`broadcastInt`、`totalCount`、`usableCount` 为数字。
   - `networkInt` 为 `ip` 按掩码对齐后的值（`/0` 的掩码是 `0`，即 `0.0.0.0`），`broadcastInt` 为网段最后一个地址；`normalized` 为 `` `${network}/${prefix}` ``；`totalCount = 2 ** (32 - prefix)`（`/0` 为 `4294967296`）。
   - 主机规则：`prefix <= 30` 时 `firstHost` 为网络地址加 1，`lastHost` 为广播地址减 1，`usableCount = totalCount - 2`；`/31` 按 RFC 3021 两个地址都可用：`firstHost` 为网络地址，`lastHost` 为广播地址，`usableCount` 为 `2`；`/32` 的 `firstHost`、`lastHost` 都是网络地址本身，`usableCount` 为 `1`。
4. `containsIp(cidr, ip)` 判断 `ip` 是否在网段 `[networkInt, broadcastInt]` 闭区间内；`overlapsCidr(cidrA, cidrB)` 判断两个网段的闭区间是否相交。
5. `splitCidr(cidr, newPrefix)`：`newPrefix` 小于网段自身的前缀，或比它大 12 以上（会超过 4096 个子网）时抛 `CidrError`；否则按网络地址升序返回全部子网的规范 CIDR 字符串数组（`newPrefix` 等于自身前缀时返回 `[normalized]`）。
6. `summarizeCidrs(cidrs)`：空数组返回 `[]`。先把每个网段规范化（去掉主机位），去重，去掉被其它网段包含的网段；再反复合并“对齐的同前缀相邻兄弟”：两个前缀同为 `p`（`p >= 1`）的网段，低的那个网络地址是 `2 ** (33 - p)` 的整数倍、高的那个紧接在低的之后，就合并为一个 `/(p-1)`，直到不能再合并。按 `networkInt` 升序返回规范 CIDR 字符串数组。相邻但不对齐的网段不合并。
7. `allocateSubnets(supernet, requests)`：先校验 `supernet`，`requests` 为空数组时返回 `[]`。
   - 每项须为 `{ name, hosts }` 对象：`name` 为非空字符串且各项不重名，`hosts` 为正整数且 `<= 4294967294`；不是对象或不满足这些条件都抛 `CidrError`。
   - 每项所需的最小网段：`usableCount >= hosts` 的最长前缀，即 `hosts` 为 1 用 `/32`，为 2 用 `/31`，`>= 3` 时取满足 `2 ** k - 2 >= hosts` 的最小 `k`，用 `/(32 - k)`。
   - 按所需网段从大到小（一样大时按输入先后）依次分配：从 `supernet` 的网络地址（去掉主机位）开始，每个网段放在当前位置之后第一个按自身大小对齐的地址上，互不重叠；放不进 `supernet` 时抛 `CidrError`。
   - 按原始输入顺序返回 `{ name, hosts, cidr, network, broadcast, usableCount }` 数组（`cidr` 为规范 CIDR 字符串，`network`、`broadcast` 为点分十进制字符串，`usableCount` 按第 3 条）。

**三、JSON Pointer 与不可变 JSON Patch（`src/jpatch.js`）**
导出 `JsonPatchError`（继承 `Error`，`name` 为 `'JsonPatchError'`）、`parsePointer(pointer)`、`formatPointer(tokens)`、`getPointer(doc, pointer)`、`applyJsonPatch(doc, ops)`、`createJsonPatch(source, target)`：
1. 校验：`pointer` 不是字符串、`tokens` 不是字符串数组、`ops` 不是数组时抛 `TypeError`。所有函数都不修改传入的参数，返回的结果也不与参数共享对象或数组。
2. `parsePointer(pointer)`（RFC 6901）：`''` 返回 `[]`；非空时须以 `/` 开头（否则抛 `JsonPatchError`），按 `/` 拆成若干段（`'/'` 得 `['']`），每段把 `~1` 解码为 `/`、`~0` 解码为 `~`；`~` 后面不是 `0` 或 `1`（如 `~2`，或段末尾的 `~`）抛 `JsonPatchError`。`formatPointer(tokens)`：`[]` 返回 `''`，否则每段把 `~` 编码为 `~0`、`/` 编码为 `~1`，再在每段前加 `/` 拼起来。
3. `getPointer(doc, pointer)`：按指针定位，返回目标值的深拷贝。对象只认自有属性（`Object.hasOwn`，不认 `toString` 等继承来的）；数组的段须匹配 `/^(?:0|[1-9]\d*)$/` 且小于数组长度（`'-'` 不能用来取值）。目标缺失、下标越界或格式不对、在基本类型上继续下钻、或任意一段是 `'__proto__'`，都抛 `JsonPatchError`。
4. `applyJsonPatch(doc, ops)`（RFC 6902）：返回打完补丁的新文档。
   - 合法 JSON 值是：`null`、布尔、有限数字、字符串、数组、原型为 `Object.prototype` 或 `null` 的普通对象，且内部各层都是合法 JSON 值；`undefined`、`NaN`、`Infinity`、函数、`Date`、`Map` 等都不是。`doc` 和各操作的 `value` 都须为合法 JSON 值，否则抛 `JsonPatchError`。
   - 每个操作须为普通对象，含合法的 `op`（下面六种之一）和字符串 `path`（按第 2 条解析），需要 `from` 的操作同样要求字符串 `from`；`path`、`from` 里任意一段为 `'__proto__'` 都抛 `JsonPatchError`。
   - 先深拷贝 `doc` 再依次执行；任何一步失败都抛 `JsonPatchError`，传入的 `doc` 和 `ops` 都保持原样。写入文档的值都是拷贝。
5. 六种操作的语义（下标规则同第 3 条，另有说明的除外）：
   - `add`：须有自有属性 `value`。`path` 为 `''` 时用 `value` 替换整个文档；父级须存在且是对象或数组：对象上设置该自有属性（已存在则覆盖）；数组上段为 `'-'` 时追加到末尾，或下标 `0 <= idx <= length` 时插入到该位置，其它下标抛 `JsonPatchError`。
   - `remove`：`path` 为 `''` 时抛错；目标须存在；对象删除该键，数组删除该元素并让后面的元素前移。
   - `replace`：须有 `value`。`path` 为 `''` 时替换整个文档，否则目标须已存在，在原位置替换。
   - `move`：须有合法 `from`。`from` 的段是 `path` 的段的真前缀（即把值移进它自己里面）时抛错；`from` 与 `path` 相同时只检查目标存在，不做任何改动；否则等价于先 `remove` 掉 `from`，再把取出的值 `add` 到 `path`。
   - `copy`：须有合法 `from`；取 `from` 处值的深拷贝，再按 `add` 写到 `path`。
   - `test`：须有 `value`；目标须存在，并且与 `value` 按 JSON 深度相等（`-0` 等于 `0`；对象按自有键的集合比较，忽略键的顺序；数组按顺序逐项比较），否则抛 `JsonPatchError`。
6. `createJsonPatch(source, target)`：两侧都须为合法 JSON 值（否则抛 `JsonPatchError`），返回确定性的补丁数组，使 `applyJsonPatch(source, patch)` 与 `target` 深度相等；补丁里的 `value` 都是拷贝。按下面的规则递归生成（指针按第 2 条编码）：
   - 两边按第 5 条 `test` 的标准深度相等：不生成任何操作（整体相等时返回 `[]`）。
   - 一边是数组、另一边不是，或两边类型不同，或都是基本值但不相等：在该位置生成一条 `replace`。
   - 都是普通对象：把双方自有键的并集用默认的 `sort()` 升序排好后逐个处理：只在 `source` 里的生成 `remove`，只在 `target` 里的生成 `add`，两边都有的递归。
   - 都是数组：先对下标 `0..minLen-1` 逐个递归；`target` 更长时把多出的元素按顺序逐个 `add` 到 `该数组路径/-`；`source` 更长时按下标从大到小逐个 `remove` 多出的元素。

**四、有向无环图（DAG）与关键路径调度（`src/dag.js`）**
导出 `DagError`（继承 `Error`，`name` 为 `'DagError'`）、`createDag()`。`createDag()` 返回一个空的图实例，支持下面的方法。下文“字典序”指字符串按 UTF-16 码元用 `<` 比较（与默认的 `sort()` 相同）；所有方法里的节点 `id`、`from`、`to` 参数不是字符串时都抛 `TypeError`。
1. 节点与边：
   - `addNode(id, { duration = 0 } = {})`：`id` 为空串或带首尾空白（`id.trim() !== id`）时抛 `DagError`（中间的空白可以），已有同名节点抛 `DagError`；`duration` 不是 `number` 抛 `TypeError`，负数或非有限数（含 `NaN`）抛 `RangeError`，`-0` 当作 `0`。校验失败时不添加任何东西。
   - `addEdge(from, to)`：任一端点不存在，或 `from === to`（自环）时抛 `DagError`；重复添加已有的边不报错、不重复；允许形成长度 `>= 2` 的环（供 `findCycle()` 检测）。
2. 删除与查询：
   - `removeNode(id)` 删除节点及它的全部入边和出边，返回是否删到了（节点不存在返回 `false`）；`removeEdge(from, to)` 删除这条边，返回是否删到了（边或端点不存在返回 `false`）。
   - `hasNode(id)`、`hasEdge(from, to)` 返回布尔值；`nodes()` 返回全部节点按字典序升序的新数组；`edges()` 返回全部边 `[from, to]` 组成的新数组，先按 `from`、再按 `to` 字典序升序。
3. `findCycle()`：无环返回 `null`；有环返回 `[v0, v1, ..., vk, v0]`（每对相邻元素都是一条有向边，中间不重复）。用确定性的深度优先搜索：按字典序依次从每个尚未访问的节点出发，每个节点的后继也按字典序访问；第一次遇到指向当前递归栈上某节点的边时，栈上从该节点到当前节点的这一段就是找到的环。把它旋转成字典序最小的节点排在索引 `0`，再在末尾重复这个节点。
4. `topologicalSort()`：有环抛 `DagError`；无环时按 Kahn 算法返回拓扑序数组，每一步都从当前所有入度为 0 的就绪节点里取字典序最小的一个。
5. `parallelLevels()`：有环抛 `DagError`；空图返回 `[]`；否则返回二维数组：第 0 层为所有入度 0 的节点，第 `k` 层为所有前驱都在 `< k` 的层里、且至少有一个前驱在第 `k - 1` 层的节点；每层内按字典序升序。
6. `ancestors(id)` 与 `descendants(id)`：`id` 不存在抛 `DagError`；分别返回全部直接和间接的前驱或后继（不含 `id` 自身，即使它在环上），按字典序升序的新数组。图里有环时也要正常结束，不能死循环。
7. `criticalPath()`：有环抛 `DagError`；空图返回 `{ duration: 0, path: [], schedule: {} }`。
   - 正向：`es`（最早开始）对没有前驱的节点为 `0`，否则为所有前驱 `ef` 的最大值；`ef = es + duration`；`totalDuration` 为所有 `ef` 的最大值。
   - 反向：`lf`（最晚结束）对没有后继的节点为 `totalDuration`，否则为所有后继 `ls` 的最小值；`ls = lf - duration`；`slack = ls - es`（`-0` 当作 `0`）。
   - 返回 `{ duration: totalDuration, path, schedule }`：`schedule` 为普通对象，把每个节点 `id` 映射到 `{ duration, es, ef, ls, lf, slack, critical: slack === 0 }`。
   - `path` 为一条关键路径：从一个入度为 0、`es === 0` 且 `slack === 0` 的节点出发，每一步沿着满足 `ef[u] === es[v]` 且 `slack[v] === 0` 的边 `u -> v` 走，到一个出度为 0 且 `ef === totalDuration` 的节点结束（单个节点同时满足起点和终点条件时，路径就是它自己）。有多条时取节点数组字典序最小的一条（逐个元素按字典序比较，第一个不同的元素决定先后）。

**五、二进制编码与 TLV 帧协议（`src/codec.js`）**
导出 `CodecError`（继承 `Error`，`name` 为 `'CodecError'`）、`encodeBase32(bytes, { padding = true } = {})`、`decodeBase32(str, { ignoreCase = false } = {})`、`encodeBase64Url(bytes)`、`decodeBase64Url(str)`、`encodeVarint(value)`、`decodeVarint(bytes, offset = 0)`、`crc32(bytes)`、`encodeTlvFrame(records)`、`decodeTlvFrame(bytes)`：
1. 校验：`bytes` 须为 `Uint8Array`（`Buffer` 也算），否则抛 `TypeError`；`str` 不是字符串、选项对象给出但不是非 `null` 对象、或 `padding`/`ignoreCase` 给出但不是布尔值时抛 `TypeError`；`encodeVarint` 的 `value` 不是 `number` 抛 `TypeError`，不是安全整数或小于 0 抛 `RangeError`；`offset` 不是非负安全整数（包括不是数字）抛 `RangeError`。所有返回字节的函数都返回新的普通 `Uint8Array`（原型就是 `Uint8Array.prototype`，不是 `Buffer`，也不与输入共享内存）。
2. Base32（RFC 4648，字母表 `A-Z2-7`，填充符 `=`）：
   - `encodeBase32`：空输入返回 `''`；`padding: true` 时用 `=` 补到 8 的倍数，`false` 时不补。
   - `decodeBase32`：`''` 返回空的 `Uint8Array(0)`；不允许任何空白；`ignoreCase: false` 时小写字母算非法字符，`true` 时大小写都接受。带填充的输入：`=` 只能连续出现在末尾，总长度须为 8 的倍数，`=` 的个数只能是 1、3、4、6；也接受不带填充的输入。去掉 `=` 后的长度除以 8 的余数不能是 1、3、6；最后一个字符里多出来、凑不满一个字节的尾部比特须全为 0。违反任何一条都抛 `CodecError`。
3. Base64URL（字母表 `A-Za-z0-9-_`，不使用 `=`）：`encodeBase64Url` 不补 `=`；`decodeBase64Url` 遇到 `=`、`+`、`/`、空白或其它非法字符，长度除以 4 余 1，或尾部比特不全为 0，都抛 `CodecError`；`''` 返回空的 `Uint8Array(0)`。
4. 无符号 LEB128 Varint：
   - `encodeVarint(value)`：把 `0` 到 `Number.MAX_SAFE_INTEGER` 的整数编成 1–8 字节：每字节存 7 位，低位在前，除最后一个字节外每个字节的最高位 `0x80` 置 1。
   - `decodeVarint(bytes, offset = 0)`：从 `offset` 开始读一个 varint，返回 `{ value, bytesRead }`。`offset >= bytes.length` 时抛 `CodecError`；数据在最高位为 0 的字节出现之前就结束（截断）、超过 8 个字节、值超过 `Number.MAX_SAFE_INTEGER`、或非规范的过长编码（多字节编码的最后一个字节为 `0x00`，如 `[0x80, 0x00]`）都抛 `CodecError`。
5. `crc32(bytes)`：IEEE 802.3 CRC-32（反射多项式 `0xEDB88320`，初值 `0xFFFFFFFF`，最后异或 `0xFFFFFFFF`），返回无符号 32 位整数（UTF-8 编码的 `'123456789'` 得 `0xCBF43926`）。
6. 带校验的 TLV 帧：
   - `encodeTlvFrame(records)`：`records` 不是数组抛 `TypeError`；每项须为对象 `{ tag, value }`，`tag` 为 `0..Number.MAX_SAFE_INTEGER` 的安全整数，`value` 为 `Uint8Array`，否则抛 `CodecError`。载荷为各条记录按顺序拼接的 `encodeVarint(tag) + encodeVarint(value.length) + value`；整帧为 4 字节帧头 `[0x54, 0x4C, 0x56, 0x01]` + 载荷 + 4 字节大端无符号的 `crc32(帧头 + 载荷)`。没有记录时整帧就是帧头加 CRC 共 8 字节。
   - `decodeTlvFrame(bytes)`：长度小于 8、帧头不符（含最后一个版本字节）、CRC-32 不符、或载荷里的记录被截断或 varint 非法，都抛 `CodecError`。返回 `{ tag, value }` 数组，每条 `value` 都是独立拷贝的普通 `Uint8Array`。

**六、带字节预算与 TTL 的内存 LRU 缓存（`src/cache.js`）**
导出 `CacheError`（继承 `Error`，`name` 为 `'CacheError'`）、`createCache({ maxEntries = Infinity, maxBytes = Infinity, defaultTtlMs = null, touchOnGet = true, now = () => Date.now(), sizeOf } = {})`，返回缓存实例。缓存按“最近使用”排序：最近使用的一端叫 MRU，最久未使用的一端叫 LRU。
1. 选项校验：选项不是非 `null` 对象、`touchOnGet` 不是布尔值、`now` 不是函数、或给出了 `sizeOf` 但不是函数时抛 `TypeError`。`maxEntries`、`maxBytes` 须为 `Infinity` 或 `>= 1` 的安全整数，`defaultTtlMs` 须为 `null` 或 `> 0` 的有限数字，否则抛 `RangeError`。所有时间都只通过 `now()` 读取。
2. 字节估算：未给 `sizeOf` 时：`Uint8Array` 取 `byteLength`；字符串取 UTF-8 字节数；数字、布尔值算 `8`；`null`、`undefined` 算 `0`；对象和数组取 `JSON.stringify` 结果的 UTF-8 字节数（`JSON.stringify` 抛错或不返回字符串时抛 `CacheError`）；其它类型（函数、Symbol、BigInt）抛 `CacheError`。给了 `sizeOf` 时用它的返回值，返回值须为非负安全整数，否则抛 `CacheError`。
3. 键与 TTL：`key` 不是字符串抛 `TypeError`，为 `''` 抛 `CacheError`。写入时 `ttlMs` 省略或为 `undefined` 时用 `defaultTtlMs`，为 `null` 表示永不过期，否则须为 `> 0` 的有限数字（否则抛 `RangeError`）；写入选项给出时须为非 `null` 对象（否则抛 `TypeError`）。条目的 `expiresAt = now() + ttlMs`（永不过期为 `null`），`now() >= expiresAt` 时条目已过期。
4. `set(key, value, { ttlMs } = {})`：先校验参数并算出大小，单条大小 `> maxBytes` 时抛 `CacheError`，不删除同名旧值，什么都不改。校验通过后先清理全部已过期条目（每条 `expirations` 加 1）；键已存在时更新值、大小和过期时间并移到 MRU（不算淘汰），否则插入到 MRU。之后只要条目数超过 `maxEntries` 或总字节超过 `maxBytes`，就从 LRU 端逐条淘汰，每条 `evictions` 加 1。返回缓存实例本身（可链式调用）。
5. 读、删与加载：
   - `get(key)`：键不存在时 `misses` 加 1，返回 `undefined`；已过期时删除它，`expirations` 加 1、`misses` 加 1，返回 `undefined`；有效时 `hits` 加 1，`touchOnGet` 为 `true` 时移到 MRU，返回值。
   - `peek(key)`：纯只读：有效时返回值，否则返回 `undefined`；不改变顺序、不删除过期条目、不改统计。
   - `has(key)`：有效时返回 `true`；已过期时删除它、`expirations` 加 1，返回 `false`；不存在返回 `false`。不改 `hits`/`misses`，不改变顺序。
   - `delete(key)`：有效时删除并返回 `true`；已过期时删除它、`expirations` 加 1，返回 `false`；不存在返回 `false`。
   - `getOrSet(key, loader, options = {})`：`loader` 不是函数抛 `TypeError`。键有效（值为 `undefined` 也算命中）时 `hits` 加 1，按 `touchOnGet` 决定是否移到 MRU，返回缓存的值，不调用 `loader`；否则（已过期的先删除并让 `expirations` 加 1）`misses` 加 1，调用 `loader()`，把结果按 `set(key, 结果, options)` 写入后返回结果。`loader` 抛错时原样抛出，不写入。
6. 维护：`prune()` 删除全部已过期条目，`expirations` 加上删除的条数，返回删除的条数；`clear()` 删除全部条目，统计数字保留；`keys()` 和 `entries()` 先执行 `prune()`，再按 MRU 到 LRU 的顺序分别返回键数组和 `[key, value]` 数组（都是新数组）；`stats()` 返回新对象 `{ size, currentBytes, hits, misses, evictions, expirations }`，只读，不清理过期条目（`size` 和 `currentBytes` 是当前实际存着的条目数和总字节数）。
7. 快照：
   - `exportState()`：先 `prune()`，返回 `{ exportedAt: now(), entries: [{ key, value, expiresAt }, ...] }`，`entries` 按 MRU 到 LRU 排列，`expiresAt` 为数字或 `null`。
   - `importState(snapshot)`：先校验整个快照：须为非 `null` 对象且 `entries` 为数组（`exportedAt` 不检查），每项须为对象，`key` 为非空字符串且各项不重复，`expiresAt` 为 `null` 或有限数字，值的大小按第 2 条计算且 `<= maxBytes`；任何一项不合法都抛 `CacheError`，缓存保持原样。校验通过后清空现有条目（统计数字保留），跳过已过期的项，把其余项按快照顺序装入（快照第一项为 MRU），最后从 LRU 端删掉超出 `maxEntries`/`maxBytes` 的条目。导入时跳过和删掉的条目都不计入 `evictions` 或 `expirations`。

**七、JSON Schema 子集校验器（`src/schema.js`）**
导出 `SchemaError`（继承 `Error`，`name` 为 `'SchemaError'`）、`compileSchema(schema)`、`validate(schema, data)`。下文“普通对象”指原型为 `Object.prototype` 或 `null` 的非 `null` 非数组对象；“深度相等”指 JSON 式的深度相等：`-0` 等于 `0`，数组按顺序逐项比较，对象按自有键的集合比较（忽略键的顺序），`NaN` 不等于任何值。
1. 编译：`schema` 不是普通对象时抛 `TypeError`。`compileSchema` 立即递归检查整个 schema，返回 `{ validate(data) }`；`validate(schema, data)` 等价于 `compileSchema(schema).validate(data)`。每个子 schema 都须为普通对象，且只能使用下文列出的关键字。出现未知关键字、关键字的值类型不对、范围倒置（`minLength > maxLength`、`minimum > maximum`、`minItems > maxItems`、`minProperties > maxProperties`）或 `pattern` 不是能编译的正则，都在编译时抛 `SchemaError`。
2. `$defs` 与 `$ref`：
   - `$defs` 只能出现在根 schema 上（出现在其它位置抛 `SchemaError`），值为普通对象，键须匹配 `/^[A-Za-z_][A-Za-z0-9_-]*$/`，每个值是一个子 schema。
   - `$ref` 须为匹配 `/^#\/\$defs\/([A-Za-z_][A-Za-z0-9_-]*)$/` 的字符串，且所指的定义存在，否则抛 `SchemaError`。`$ref` 可以和其它关键字并存，此时都要满足：用所指定义在同一位置校验同一份数据。
   - 只经过 `$ref`、`allOf`、`anyOf`、`oneOf`、`not` 就能从某个定义回到它自己的直接或间接引用环，编译时抛 `SchemaError`（检查全部定义，不管有没有被用到）。经过 `properties`、`items` 或 `additionalProperties` 进入下一层数据的递归（如树、链表）是允许的。
3. 类型与值：
   - `type` 为一个类型名字符串，或由类型名组成的非空、无重复数组（满足任一即可）。类型名为 `'string'`、`'number'`（有限数字，含整数）、`'integer'`（`Number.isInteger` 为真）、`'boolean'`、`'null'`、`'array'`、`'object'`（普通对象）；`NaN`、`Infinity` 不属于任何类型。
   - `const`：数据与它深度相等；`enum`：非空数组，数据与其中任一项深度相等。
   - 字符串关键字（只作用于字符串）：`minLength`、`maxLength`（非负整数，按 `str.length` 计）；`pattern`（字符串，按 `new RegExp(pattern)` 编译，不加标志，用 `test` 判断，不自动加 `^`/`$`）。
4. 数值、容器与组合关键字：
   - 数值关键字（只作用于有限数字）：`minimum`、`maximum`、`exclusiveMinimum`、`exclusiveMaximum`（值为有限数字）；`multipleOf`（值为 `> 0` 的有限数字；满足 `Math.abs(data / m - Math.round(data / m)) <= 1e-9` 即算整倍数）。
   - 数组关键字（只作用于数组）：`minItems`、`maxItems`（非负整数）；`uniqueItems`（布尔值，为 `true` 时任意两项都不能深度相等）；`items`（子 schema，校验每个元素）。
   - 对象关键字（只作用于普通对象，只看自有属性，用 `Object.hasOwn`）：`properties`（普通对象，键到子 schema 的映射，校验数据里存在的对应自有属性）；`required`（无重复的字符串数组，每个缺少的自有属性各记一条错误）；`additionalProperties`（布尔值或子 schema，作用于不在 `properties` 自有键里的数据自有键：为 `false` 时每个这样的键各记一条错误，为子 schema 时用它校验这些属性的值，为 `true` 时不限制）；`minProperties`、`maxProperties`（非负整数，按自有键个数）。
   - 组合关键字：`allOf`（非空 schema 数组，每个分支都在同一位置校验，所有分支产生的错误都收集进结果）；`anyOf`（非空 schema 数组，至少一个分支通过，否则只记 1 条 `keyword` 为 `'anyOf'` 的错误）；`oneOf`（非空 schema 数组，恰好一个分支通过，否则只记 1 条 `keyword` 为 `'oneOf'` 的错误）；`not`（子 schema，数据通过它时记 1 条 `keyword` 为 `'not'` 的错误）。
5. 结果：`validate` 返回 `{ valid: errors.length === 0, errors }`，每条错误为 `{ path, keyword, message }`：
   - `path` 为出错的数据位置的 RFC 6901 指针（根为 `''`，键里的 `~` 写成 `~0`、`/` 写成 `~1`，数组下标写十进制）；关键字本身作用在哪个数据上，错误就记在哪个位置（`required`、`additionalProperties: false`、`uniqueItems`、`minItems` 等都记在对象或数组自身的位置，`properties`、`items`、`additionalProperties` 子 schema 的错误记在对应属性或元素的位置）；`keyword` 为出错的关键字名；`message` 为非空字符串，`required` 的 `message` 里包含缺少的属性名。
   - 不短路，收集全部错误：数组按下标升序，对象的键与 `required` 都按升序处理。同一位置上 `type` 不满足时，跳过该位置的字符串、数值、数组、对象关键字，但 `const`、`enum`、`$ref` 和组合关键字照常执行。
   - 最终的 `errors` 先按 `path`、再按 `keyword`（都用 UTF-16 码元 `<` 比较）升序做稳定排序，两者都相同的保持收集时的先后。

**八、色彩转换与 WCAG 对比度（`src/color.js`）**
导出 `ColorError`（继承 `Error`，`name` 为 `'ColorError'`）、`parseColor(input)`、`formatHex(color, { alpha = 'auto' } = {})`、`formatRgb(color)`、`formatHsl(color)`、`rgbToHsl(color)`、`hslToRgb(hsl)`、`compositeOver(fg, bg)`、`mixColors(c1, c2, weight = 0.5)`、`relativeLuminance(color)`、`contrastRatio(fg, bg)`、`meetsWcag(fg, bg, { level = 'AA', largeText = false } = {})`、`pickReadableText(bg, candidates)`：
1. 颜色值：内部统一用 `{ r, g, b, a }`：`r`、`g`、`b` 为 `0..255` 的整数，`a` 为 `0..1` 的有限数字，`-0` 都当作 `0`。除 `parseColor` 和 `hslToRgb` 外，所有接收颜色的参数都接受合法颜色字符串（按 `parseColor` 解析）或对象 `{ r, g, b, a = 1 }`：既不是字符串也不是非 `null` 对象时抛 `TypeError`；对象里的值缺失、类型不对或越界，以及字符串不合法，都抛 `ColorError`。返回颜色的函数都返回新的 `{ r, g, b, a }` 对象。下文“保留 4 位小数”指 `Math.round(x * 10000) / 10000`，“保留 2 位小数”指 `Math.round(x * 100) / 100`。
2. `parseColor(input)`：`input` 不是字符串抛 `TypeError`。先去掉首尾空白；十六进制数字和函数名都不区分大小写；只支持下面三类写法，其它一律抛 `ColorError`：
   - 十六进制：`#RGB`、`#RGBA`、`#RRGGBB`、`#RRGGBBAA`（3、4 位写法每位重复一次，如 `#abc` 即 `#aabbcc`）；有 alpha 字节时 `a = Math.round((byte / 255) * 10000) / 10000`，否则 `a = 1`。
   - `rgb(...)` 或 `rgba(...)`：函数名与 `(` 之间不能有空白；括号内以逗号分隔 3 个或 4 个参数（两个名字都接受 3 或 4 个参数），每个参数两侧可以有空白。`r`、`g`、`b` 为只含数字的无符号整数且 `<= 255`（不允许小数、百分号、正负号）；第 4 个参数 `a` 须完整匹配 `/^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/`，取 `Number(a)`；没有第 4 个参数时 `a = 1`。
   - `hsl(...)` 或 `hsla(...)`：格式同上，3 个或 4 个参数。`h` 须匹配 `/^-?\d+(?:\.\d+)?$/`，按 `((h % 360) + 360) % 360` 归一化；`s`、`l` 为紧跟 `%` 的非负数（数字部分匹配 `/^\d+(?:\.\d+)?$/`）且 `<= 100`；`a` 同上。结果经 `hslToRgb` 换算后返回。
3. 转换与格式化：
   - `rgbToHsl(color)` 返回 `{ h, s, l, a }`：设 `R = r / 255`、`G = g / 255`、`B = b / 255`，`max`、`min` 为三者的最大、最小值，`L = (max + min) / 2`。`max === min`（灰色）时 `h = 0`、`s = 0`；否则 `d = max - min`，`S = d / (1 - Math.abs(2 * L - 1))`，色相 `H`：`max` 是 `R` 时为 `60 * (((G - B) / d) % 6)`，是 `G` 时为 `60 * ((B - R) / d + 2)`，是 `B` 时为 `60 * ((R - G) / d + 4)`，为负时加 `360`；最后 `h = Math.round(H) % 360`，`s = Math.round(S * 100)`，`l = Math.round(L * 100)`（都在 `0..100`），`a` 原样保留。（按先比 `R`、再比 `G` 的顺序判断 `max` 是哪个。）
   - `hslToRgb(hsl)`：`hsl` 不是非 `null` 对象抛 `TypeError`；`h` 须为有限数字（任意大小，按上面的方式归一化），`s`、`l` 须为 `0..100` 的有限数字，`a` 默认 `1`、须为 `0..1` 的有限数字，否则抛 `ColorError`。换算用 CSS Color 4 的公式：`S = s / 100`，`L = l / 100`，`A = S * Math.min(L, 1 - L)`，`f(n) = L - A * Math.max(-1, Math.min(k - 3, 9 - k, 1))`，其中 `k = (n + h / 30) % 12`；`r = Math.round(f(0) * 255)`、`g = Math.round(f(8) * 255)`、`b = Math.round(f(4) * 255)`。
   - `formatHex(color, { alpha })`：选项给出时须为非 `null` 对象（否则 `TypeError`），`alpha` 只能是 `'auto'`、`'always'`、`'never'`（否则抛 `RangeError`）。输出小写的 `#rrggbb` 或 `#rrggbbaa`，alpha 字节为 `Math.round(a * 255)`：`'always'` 总写 8 位，`'never'` 总写 6 位，`'auto'` 在 alpha 字节小于 255 时写 8 位、否则写 6 位。
   - `formatRgb(color)`：`a === 1` 时写 `rgb(r, g, b)`，否则写 `rgba(r, g, b, a)`（逗号后各有一个空格，`a` 按 `Number(a.toFixed(4))` 写出）。`formatHsl(color)` 按 `rgbToHsl` 的结果，`a === 1` 时写 `hsl(h, s%, l%)`，否则写 `hsla(h, s%, l%, a)`，格式同上。
4. 合成与混合：
   - `compositeOver(fg, bg)`：把 `fg` 叠在 `bg` 上：`outA = fg.a + bg.a * (1 - fg.a)`；`outA` 为 `0` 时返回 `{ r: 0, g: 0, b: 0, a: 0 }`；否则每个通道 `c` 为 `Math.round((fg.c * fg.a + bg.c * bg.a * (1 - fg.a)) / outA)`，`a` 为 `outA` 保留 4 位小数。
   - `mixColors(c1, c2, weight)`：`weight` 不是 `number` 抛 `TypeError`，是 `NaN` 或超出 `[0, 1]` 抛 `RangeError`；每个通道为 `Math.round(c1.c * (1 - weight) + c2.c * weight)`，`a` 为 `c1.a * (1 - weight) + c2.a * weight` 保留 4 位小数。
5. WCAG 对比度：
   - `relativeLuminance(color)`：颜色须完全不透明（`a === 1`，否则抛 `ColorError`）；每个通道 `s = c / 255`，线性值为 `s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4`；结果为 `0.2126 * R + 0.7152 * G + 0.0722 * B`（用线性值）。
   - 对比度：背景 `bg` 须完全不透明（否则抛 `ColorError`）；前景 `a < 1` 时先用 `compositeOver(fg, bg)` 合成到背景上；比值为 `(Lmax + 0.05) / (Lmin + 0.05)`，`Lmax`、`Lmin` 为两者亮度的较大、较小值。`contrastRatio(fg, bg)` 返回比值保留 2 位小数。
   - `meetsWcag(fg, bg, { level, largeText })`：选项给出时须为非 `null` 对象（否则 `TypeError`）；`level` 只能是 `'AA'` 或 `'AAA'`（否则抛 `RangeError`），`largeText` 须为布尔值（否则抛 `TypeError`）。用未舍入的比值与阈值比较（`>=` 即达标）：`AA` 普通文字 4.5、大字 3；`AAA` 普通文字 7、大字 4.5。
   - `pickReadableText(bg, candidates)`：`candidates` 不是数组抛 `TypeError`，为空数组抛 `ColorError`，`bg` 不是完全不透明抛 `ColorError`，每个候选都须为合法颜色。按未舍入的比值选出对比度最高的候选（并列时取靠前的），返回 `{ color, ratio }`：`color` 为该候选的原始输入值（原样返回，不转换），`ratio` 为它与 `bg` 的比值保留 2 位小数。

做完的标准：以上八个模块的规则全部生效；为每个模块补充对应的单元测试，运行 `npm test` 全部通过。
