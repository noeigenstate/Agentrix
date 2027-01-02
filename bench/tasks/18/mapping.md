# 题 18：每个隐藏得分点出自提示里的哪几条

`hidden/` 共 40 个得分点，每点是一条顶层测试，标题开头写着它依据的规则编号（如 `[3.5, 3.6, 3.7]`）：十二种格式各 3 点（读取与出错位置、写出与往返、丢失与限额），另有 4 点跨所有格式。要读的文件由测试自己逐字节拼出来，一份文件只放一处错（1.6）；写出的字节和 `hidden/<格式>.js` 里只按提示另写的写法逐字节比较。每点先用手算的例子，再用评分时抽的种子编几份文件。种子打印在测试输出里，批量对比时由 `BENCH_SEED` 给出，设 `PAPERPORT_SEED` 可重现；`PAPERPORT_ROUNDS` 改每点的随机份数。

每点在自己的线程里跑，自己引入要测的格式：没写、报错、死循环或占满内存的格式只丢自己的分，15 秒没有结果算没过。

`variants/variants.test.js` 核对：参考答案连过三次、起始项目全不过、每种格式单独放进起始项目时正好得自己的 3 点、标题与本表对得上、每个各错一处的变体至少丢一点、每点至少被一个变体弄丢。名字以 `known:` 开头的变体是“照记忆里的真实格式写”的写法。

没有得分点写到的规则（只作为别的检查的前提，或没法单独查）：1.1、1.2、1.13、4.13、5.12、6.13、7.10、9.12、10.10、11.12、12.12、13.11、15.1、15.2。

## 1.3

> `bytes` 是 `Uint8Array`（`Buffer` 也算）。返回的 `bytes`、`pixels` 是普通的 `Uint8Array`（不是 `Buffer`），`s……

- `hidden/across.js`：across: every probe knows its own mark alone, and convert finds the way from any format to any other
- `hidden/across.js`：across: what goes in stays as it was, what comes out is its own, and a document outside the model is refused

## 1.4

> 失败时抛 `PaperError`，看 `code`、`offset`、`path`。`parse` 的错误带 `offset`（`bytes` 里从 0 数的字节位置），`pat……

- `hidden/across.js`：across: every probe knows its own mark alone, and convert finds the way from any format to any other
- `hidden/across.js`：across: what goes in stays as it was, what comes out is its own, and a document outside the model is refused
- `hidden/across.js`：across: the limits hold to the unit in every format, for reading and for writing

## 1.5

> `parse` 的 `code` 有：

- `hidden/tar.js`：tar: headers, records and the end are read by their own numbers, and a fault is where it stands
- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order
- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte
- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte
- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field
- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits
- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound
- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused
- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found
- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found
- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body
- `hidden/across.js`：across: the limits hold to the unit in every format, for reading and for writing

## 1.6

> 一份输入有不止一处错时，报其中任何一处都算对。只有限额（1.8）先于其他一切错，各格式都一样：已经读到的块，哪怕只读到它声称的大小，超过限额就必须报 `LIMI……

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits
- `hidden/tape.js`：tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped
- `hidden/across.js`：across: the limits hold to the unit in every format, for reading and for writing

## 1.7

> `write` 先按 `src/limits.js` 的 `startWriting` 检查文档，不合模型抛 `INVALID`。能装的块一个也没有时，`pcx`、`dbf`、`s……

- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory
- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory
- `hidden/slk.js`：slk: unknown records and fields are told where they stand, and a table is measured by its B
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped
- `hidden/across.js`：across: every probe knows its own mark alone, and convert finds the way from any format to any other
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different
- `hidden/across.js`：across: what goes in stays as it was, what comes out is its own, and a document outside the model is refused

## 1.8

> 限额由 `src/limits.js` 的 `startReading` 给的计数器执行：`inputBytes` 是输入长度（超了 `offset` 是限额值）；`blocks`……

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits
- `hidden/hex.js`：hex: gaps, comments and files without a name are told, and no line makes more than the limits allow
- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory
- `hidden/gif.js`：gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked
- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory
- `hidden/slk.js`：slk: unknown records and fields are told where they stand, and a table is measured by its B
- `hidden/tape.js`：tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped
- `hidden/voc.js`：voc: notes are read as in gif, unknown blocks are told, and neither silence nor loops outgrow the limits
- `hidden/rtf.js`：rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread
- `hidden/ws.js`：ws: characters it cannot hold become question marks, and commands it does not know are told at their point
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph
- `hidden/across.js`：across: the limits hold to the unit in every format, for reading and for writing

## 1.9

> 从文件里读到的 `title`、`author`、`created` 都交给 `src/model.js` 的 `setMeta`：去掉首尾空格；空的当没有；同一项已经有了，或者不……

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits
- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory
- `hidden/gif.js`：gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked
- `hidden/slk.js`：slk: unknown records and fields are told where they stand, and a table is measured by its B
- `hidden/tape.js`：tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped
- `hidden/voc.js`：voc: notes are read as in gif, unknown blocks are told, and neither silence nor loops outgrow the limits
- `hidden/rtf.js`：rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread
- `hidden/ws.js`：ws: characters it cannot hold become question marks, and commands it does not know are told at their point
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph

## 1.10

> 丢失清单用 `src/losses.js` 的 `createLosses`。每条是 `{code, offset, path}`：`DROPPED` 是整个没有了，`CHANGE……

- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 1.11

> 某格式装不了的种类，每块记一条 `DROPPED` `blocks[i]`。只装一块的格式（`pcx`、`dbf`、`slk`、`aiff`）写第一个能装的块，其余各块都记 `DR……

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits
- `hidden/hex.js`：hex: gaps, comments and files without a name are told, and no line makes more than the limits allow
- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory
- `hidden/gif.js`：gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked
- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory
- `hidden/slk.js`：slk: unknown records and fields are told where they stand, and a table is measured by its B
- `hidden/tape.js`：tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped
- `hidden/voc.js`：voc: notes are read as in gif, unknown blocks are told, and neither silence nor loops outgrow the limits
- `hidden/rtf.js`：rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread
- `hidden/ws.js`：ws: characters it cannot hold become question marks, and commands it does not know are told at their point
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 1.12

> 写出的字节是唯一确定的：每章“写出”的规则定死了每一个字节。对任何文档都成立：读自己写出的文件没有丢失；读出来的文档等于原文档去掉 `DROPPED` 的、换掉 `CHANGED`……

- `hidden/tar.js`：tar: a written archive has one form, long names split at the leftmost slash that will do
- `hidden/hex.js`：hex: written lines take runs and noise apart in one way, page by page
- `hidden/pcx.js`：pcx: a written picture takes the fewest bits and the longest runs, and always has its table
- `hidden/gif.js`：gif: a written stream takes the longest match each time and clears the moment the table is full
- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole
- `hidden/slk.js`：slk: every table, title and text there can be is written in one way and loses nothing
- `hidden/tape.js`：tape: written tables pack their numbers and fill their records up to 4096 bytes
- `hidden/aiff.js`：aiff: a written sound has its chunks in order and 32768 bytes of whole frames in each
- `hidden/voc.js`：voc: written sounds turn 256 silent frames and more into one block and count the others anew
- `hidden/rtf.js`：rtf: written paragraphs stand on a line each, with a group for every style and one spelling for every character
- `hidden/ws.js`：ws: written lines end softly after 65 characters, and a word ends with its high bit set
- `hidden/mail.js`：mail: written lines are cut at 64 and 60 characters, and titles at 45 bytes, always between whole units
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 1.14

> `probe` 只看各章写的记号，从不抛错，再短的输入也返回布尔值。

- `hidden/across.js`：across: every probe knows its own mark alone, and convert finds the way from any format to any other

## 2.1

> 模型的全部约束见 `src/model.js` 的 `checkDocument`。文档是 `{title, author, created, blocks}`，`created`……

- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different
- `hidden/across.js`：across: what goes in stays as it was, what comes out is its own, and a document outside the model is refused
- `hidden/across.js`：across: the limits hold to the unit in every format, for reading and for writing

## 2.2

> `number` 列的单元格是整数，单位是 10 的 `-scale` 次方：`scale` 为 2 时 `1999` 就是 19.99。别的列 `scale` 是 0。`null……

- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole
- `hidden/slk.js`：slk: every table, title and text there can be is written in one way and loses nothing
- `hidden/tape.js`：tape: written tables pack their numbers and fill their records up to 4096 bytes

## 2.3

> 相邻两个 `run` 的样式不能相同，`text` 不为空；读的时候把样式相同的相邻文字并成一个。没有文字的段落 `runs` 是 `[]`。

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found
- `hidden/rtf.js`：rtf: written paragraphs stand on a line each, with a group for every style and one spelling for every character
- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph

## 2.4

> 文字里除换行 `\n` 和制表 `\t` 外没有控制字符（`U+0000`–`U+001F`、`U+007F`）；`U+0080`–`U+009F` 可以有。“一个字符”指一个码点……

- `hidden/rtf.js`：rtf: written paragraphs stand on a line each, with a group for every style and one spelling for every character
- `hidden/ws.js`：ws: written lines end softly after 65 characters, and a word ends with its high bit set
- `hidden/mail.js`：mail: written lines are cut at 64 and 60 characters, and titles at 45 bytes, always between whole units
- `hidden/across.js`：across: what goes in stays as it was, what comes out is its own, and a document outside the model is refused

## 2.5

> 数字写成十进制文字时（`dbf`、`slk`）：负号、整数部分（至少一位）、`scale` 大于 0 时加小数点和正好 `scale` 位小数，如 `-0.05`、`12.50`、……

- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole
- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 3.1

> 一个文件由 512 字节的头和内容组成，内容后面补 0 到 512 的倍数。头的字段（偏移，长度）：名字 0,100；`mode` 100,8；`uid` 108,8；`gid` ……

- `hidden/tar.js`：tar: a written archive has one form, long names split at the leftmost slash that will do

## 3.2

> 名字、前缀、链接目标是 UTF-8，到第一个 NUL 或字段末尾为止；不是合法 UTF-8 报 `SYNTAX` @ 该字段。有前缀时名字是 `前缀/名字`。

- `hidden/tar.js`：tar: headers, records and the end are read by their own numbers, and a fault is where it stands

## 3.3

> 数字字段是八进制：可以有前导空格，然后是数字，然后到末尾只能是空格和 NUL，否则 `SYNTAX` @ 该字段。整个字段都是 NUL 时，大小当 0，时间当 `null`。第一个……

- `hidden/tar.js`：tar: headers, records and the end are read by their own numbers, and a fault is where it stands

## 3.4

> `ustar\0` 不对报 `SYNTAX` @ 它的偏移 257。校验是头里 512 个字节之和，**其中校验字段自己的 8 个字节按 0 算**；不符报 `CHECKSUM` ……

- `hidden/tar.js`：tar: headers, records and the end are read by their own numbers, and a fault is where it stands
- `hidden/tar.js`：tar: a written archive has one form, long names split at the leftmost slash that will do

## 3.5

> 类型 `0` 或 NUL 是普通文件，成为一个 `file` 块。`1` 是硬链接：内容取此前已经读进文档、名字等于链接目标的最后一个文件，成为一个新块（名字和时间是自己的），记 ……

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits

## 3.6

> 名字和链接目标先整理：按 `/` 拆开，去掉空的和 `.` 的部分再接起来。整理后不合模型（`..`、反斜杠、太长、空、控制字符等）的记 `DROPPED` @ 头；整理后和原来不……

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits

## 3.7

> 类型 `x` 的内容是若干条记录，给紧接着的下一个条目用：`path` 代替名字和前缀，`mtime` 代替时间（`x`、`g` 条目自己的名字不看）。`mtime` 是 1–15……

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits

## 3.8

> 类型 `g` 的内容是同样的记录，给整个文档用：`title`、`author`、`created`。`created` 不是合法日期报 `SYNTAX` @ 该记录。

- `hidden/tar.js`：tar: links, odd names and other entries are kept, changed or dropped each by its rule, within the limits

## 3.9

> 一条记录是 `长度 键=值` 加换行，UTF-8。**长度从它后面的空格数到换行（都含），不含长度自己的数字**：`title=A` 的记录是 `9 title=A\n`。长度是没……

- `hidden/tar.js`：tar: headers, records and the end are read by their own numbers, and a fault is where it stands
- `hidden/tar.js`：tar: a written archive has one form, long names split at the leftmost slash that will do

## 3.10

> 结尾是**一个**全 0 的 512 字节块，之后只能是 0（多少个都行），否则 `SYNTAX` @ 第一个不是 0 的字节。没有结尾块是 `TRUNCATED`。

- `hidden/tar.js`：tar: headers, records and the end are read by their own numbers, and a fault is where it stands

## 3.11

> 写出：有 `title`、`author` 或 `created` 时，第一个条目是类型 `g`、名字 `paperport`，按这个次序各一条记录。然后每个 `file` 块一个……

- `hidden/tar.js`：tar: a written archive has one form, long names split at the leftmost slash that will do

## 3.12

> 写出的字段：`mode` 是 `0000644` 加 NUL，`uid`、`gid` 是 `0000000` 加 NUL，大小和时间是 11 位八进制加 NUL（时间为 `null……

- `hidden/tar.js`：tar: a written archive has one form, long names split at the leftmost slash that will do

## 3.13

> `probe`：至少 512 字节，偏移 257 是 `ustar\0`。

- `hidden/across.js`：across: every probe knows its own mark alone, and convert finds the way from any format to any other

## 4.1

> 文本，每行一条记录，行以 `\n` 或 `\r\n` 结束，空行忽略。行首是 `;` 的是注释，记 `DROPPED` @ 行首。其他行必须以 `:` 开头，否则 `SYNTAX`……

- `hidden/hex.js`：hex: gaps, comments and files without a name are told, and no line makes more than the limits allow

## 4.2

> 记录是 `:LLAAAATT数据CC`，全是十六进制数字，大小写都行：`LL` 数据字节数，`AAAA` 地址，`TT` 类型，`CC` 校验。不是十六进制的字符报 `SYNTAX……

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order

## 4.3

> 类型（没列的报 `UNSUPPORTED` @ `TT`）：

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order
- `hidden/hex.js`：hex: gaps, comments and files without a name are told, and no line makes more than the limits allow

## 4.4

> `00` 和 `12` 放的内容不许越过地址 65535：地址 + 个数 > 65536 报 `SYNTAX` @ `AAAA`（**不绕回开头**）。`12` 的个数为 0 报 ……

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order

## 4.5

> `10` 的地址是这一段名字在整个名字里的字节位置：0 开始一个新文件（基址回到 0），大于 0 接着写，必须紧跟在前一条 `10` 后面（中间只可以有空行、注释）并等于已有的字节……

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order
- `hidden/hex.js`：hex: written lines take runs and noise apart in one way, page by page
- `hidden/hex.js`：hex: gaps, comments and files without a name are told, and no line makes more than the limits allow

## 4.6

> 在第一条 `10` 之前出现的 `02`、`04`、`12`、`13` 或 `LL` 不为 0 的 `00`，开始一个名叫 `unnamed.bin` 的文件，这本身不算丢失；它的……

- `hidden/hex.js`：hex: gaps, comments and files without a name are told, and no line makes more than the limits allow

## 4.7

> `11` 要在文件名之后、该文件的 `00`（`LL` 不为 0）、`12`、`13` 之前，且只有一条，否则 `SYNTAX` @ 行首。值大于 8589934591 报 `RA……

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order

## 4.8

> `13` 说明文件到此为止：长度和 CRC 都要符合（在文件读完后检查），不符报 `CHECKSUM` @ 它的数据。同一文件在 `13` 之后再有 `02`、`04`、`11`、……

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order
- `hidden/hex.js`：hex: written lines take runs and noise apart in one way, page by page

## 4.9

> 一个文件的记录可以不按地址次序。文件内容从最低的地址到最高的地址，中间没放到的填 `0xFF`。最低地址不是 0，或中间有空缺，记一条 `CHANGED` @ 起点。两条记录重叠（……

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order
- `hidden/hex.js`：hex: gaps, comments and files without a name are told, and no line makes more than the limits allow

## 4.10

> `01` 之后只许有空行，否则 `SYNTAX` @ 行首。没有 `01` 是 `TRUNCATED`。最后一行没有换行符时，必须正好是 11 个字符的 `01` 记录，否则也是 ……

- `hidden/hex.js`：hex: records are checked one by one and put at base and address in any order

## 4.11

> 写出：全部大写，行以 `\n` 结束，没有用到的地址写 `0000`。每个文件依次是：名字，每 32 字节一条 `10`；`modified` 不为 `null` 时一条 `11`……

- `hidden/hex.js`：hex: written lines take runs and noise apart in one way, page by page

## 4.12

> 写内容：从位置 0 往后。位置是 65536 的倍数（0 除外）时先写一条 `04`。设从当前位置起、在文件和这个 65536 页之内相同字节的个数是 n（最多算 65535）：n……

- `hidden/hex.js`：hex: written lines take runs and noise apart in one way, page by page

## 5.1

> 头 128 字节：偏移 0 是 `0x0A`；1 版本；2 压缩方式；3 每面位数；4、6、8、10 是左、上、右、下（`u16 LE`，右和下是最后一列、一行）；16 起 48 ……

- `hidden/pcx.js`：pcx: a written picture takes the fewest bits and the longest runs, and always has its table

## 5.2

> `0x0A` 不对 `SYNTAX` @ 0。版本不是 5 `UNSUPPORTED` @ 1。压缩方式 1 是 5.5 的压缩，0 是不压缩，其他 `UNSUPPORTED` @……

- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte

## 5.3

> 右小于左 `SYNTAX` @ 8，下小于上 `SYNTAX` @ 10。宽大于 65535 `RANGE` @ 8，高大于 65535 `RANGE` @ 10。左或上不为 0 ……

- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte
- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory

## 5.4

> 标题是 UTF-8，到 NUL 或第 127 字节为止；不合法 `SYNTAX` @ 70，丢失也 @ 70。

- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory

## 5.5

> 头后面逐行是像素，一行是各面依次的“每行字节数”个字节。压缩时：字节 ≥ `0xC0` 表示把下一个字节重复 **(低 6 位 + 1)** 次，即 1–64 次；别的字节就是它自……

- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte
- `hidden/pcx.js`：pcx: a written picture takes the fewest bits and the longest runs, and always has its table

## 5.6

> 面数为 1 时，像素从字节的高位排起，就是颜色号。每面 1 位、多面时，第 p 面（从 0 数）给出颜色号的第 p 位。行末多出的位不看。

- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte

## 5.7

> 像素后面是颜色表：`0x0C`，个数（一个字节，**0 表示 256**），每色 R、G、B 三字节，正好这么多个。第一个字节不是 `0x0C` 报 `SYNTAX` @ 它；表后……

- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte
- `hidden/pcx.js`：pcx: a written picture takes the fewest bits and the longest runs, and always has its table

## 5.8

> 像素后面什么都没有时：颜色说明为 2 的是灰阶，共 2^(位数 × 面数) 级，第 i 级三个值都是 ⌊255 × i ÷ (级数 − 1)⌋；否则位数 × 面数不超过 4 的，用……

- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte

## 5.9

> 每面 8 位、3 面时，三面是每个像素的红、绿、蓝，没有颜色表，像素后面还有字节就 `SYNTAX` @ 第一个多余的。颜色号按颜色逐行第一次出现的次序从 0 编，颜色表就是这些颜……

- `hidden/pcx.js`：pcx: bits, planes, runs and the four sources of colours are read, each fault at its byte

## 5.10

> 写出：版本 5，压缩方式 1，面数 1，左上为 0，位数取 1、2、4、8 里装得下颜色表个数的最小的（2、4、16、256 色），每行字节数取最小的偶数，头里的颜色和颜色说明为 ……

- `hidden/pcx.js`：pcx: a written picture takes the fewest bits and the longest runs, and always has its table
- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory

## 5.11

> `title` 的 UTF-8 超过 58 字节时，留下装得下的尽量多的整个字符，再去掉末尾空格，记 `CHANGED`。不存 `author`、`created`。

- `hidden/pcx.js`：pcx: one picture is kept, its title cut between characters, and size is checked before memory
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 6.1

> 开头 `GIF89a`。前三个字节不是 `GIF` 报 `SYNTAX` @ 0，后三个不是 `89a` 报 `UNSUPPORTED` @ 3。然后是画面宽、高（`u16 LE`……

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte

## 6.2

> 颜色表是**一个字节的“个数减 1”**，然后每色三字节。标志位里不含个数。

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte
- `hidden/gif.js`：gif: a written stream takes the longest match each time and clears the moment the table is full

## 6.3

> 之后是一串块，由第一个字节区分：`0x2C` 图，`0x21` 扩展，`0x3B` 结束；其他 `SYNTAX` @ 该字节。结束后还有字节 `SYNTAX` @ 第一个多余的。

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte
- `hidden/gif.js`：gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked

## 6.4

> “子块串”是若干个 长度（1–255）+ 内容，以长度 0 结束。

- `hidden/gif.js`：gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked

## 6.5

> 图：`0x2C`，左、上、宽、高（`u16 LE`，在块内偏移 1、3、5、7），标志（偏移 9），标志有 `0x80` 时接自己的颜色表，然后是最小码宽（一个字节），再是子块串。……

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte
- `hidden/gif.js`：gif: a written stream takes the longest match each time and clears the moment the table is full
- `hidden/gif.js`：gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked

## 6.6

> 标志的 `0x40` 表示隔行：**先是所有偶数行（0、2、4……），再是所有奇数行**，只有这两遍。

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte

## 6.7

> 压缩码从每个字节的低位排起，跨子块相连。设最小码宽 m：码 0 到 2^m − 1 是颜色号，2^m 是“清表”，2^m + 1 是“结束”，新条目从 2^m + 2 编起。清表后……

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte
- `hidden/gif.js`：gif: a written stream takes the longest match each time and clears the moment the table is full

## 6.8

> 码宽变大的时机：**加条目、`next` 加 1 之后，若 `next` 等于 2^码宽 − 1 且码宽小于 12，从下一个码起码宽加 1**（比常见做法早一个）。

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte
- `hidden/gif.js`：gif: a written stream takes the longest match each time and clears the moment the table is full

## 6.9

> 第一个码必须是清表；清表后的第一个码必须是颜色码、结束或清表；其他时候码不能大于 `next`（表满后不能用没有的条目）。违反的报 `SYNTAX` @ 含这个码最低位的那个字节。……

- `hidden/gif.js`：gif: codes grow one step early, rows come in two passes, and a bad code is found in its byte

## 6.10

> 扩展：`0x21`，类型，子块串。类型 `0xFE` 且内容是 UTF-8 的 `title=…`、`author=…`、`created=…` 的，给出文档的这一项；`creat……

- `hidden/gif.js`：gif: notes give the title once, other extensions are told as lost, and a picture is measured before it is unpacked

## 6.11

> 写出：画面宽、高是各图最大的宽、高（没有图时为 0），标志为 0；`title`、`author`、`created` 依次各一个 `0xFE` 扩展；每张图左上为 0，标志 `0……

- `hidden/gif.js`：gif: a written stream takes the longest match each time and clears the moment the table is full

## 6.12

> 写出压缩码：先清表。每次取表里最长的匹配，写它的码，再把“这个串 + 下一个颜色”加进自己的表，编号是读的一方此刻的 `next`。写的一方按 6.7、6.8 读的一方的状态决定码……

- `hidden/gif.js`：gif: a written stream takes the longest match each time and clears the moment the table is full

## 7.1

> 头 32 字节：0 是 `0x03`，否则 `UNSUPPORTED` @ 0；1–3 是年（减 1900）、月、日，即 `created`，三个都为 0 是 `null`，不是合……

- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole

## 7.2

> 然后每列 32 字节：列名 11 字节（到第一个 NUL 为止，1–10 个 `0x21`–`0x7E` 的字符，否则 `SYNTAX` @ 该列；和前面的列重名也是 `SYNTA……

- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole

## 7.3

> 类型 `C` 是 `text`，宽 1–254；`N` 是 `number`，宽 1–19，小数位是 `scale`，大于 6 报 `RANGE` @ 小数位；`L` 是 `boo……

- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory

## 7.4

> 头的总长必须等于 32 + 32 × 列数 + 1，否则 `SYNTAX` @ 8；行长必须等于 1 + 各列宽之和（包括不要的列），否则 `SYNTAX` @ 10。

- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole

## 7.5

> 每行第一个字节是空格（有效）或 `*`（已删除：不要，记 `DROPPED` @ 该行，其余内容不看），其他 `SYNTAX` @ 该行。然后是各列，不合写法的都报 `SYNTAX……

- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory

## 7.6

> 最后一行之后是 `0x1A`，再后面什么都没有。`0x1A` 可以没有。那个位置是别的字节，或 `0x1A` 后面还有字节，`SYNTAX` @ 该字节。

- `hidden/dbf.js`：dbf: every spelling of a cell that rule 7.5 allows is read, and nothing else
- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole

## 7.7

> 写出：没有 Latin-1 对应的字符（大于 `U+00FF`）各换成一个 `?`。表名先换字符，再截到 16 个，再去掉末尾空格；和原来不同记 `CHANGED` `blocks……

- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 7.8

> 写出列名：不是 ASCII 字母、数字、`_` 的每个字符换成 `_`，字母改大写，截到 10 个。若和前面已经写出的列名相同，依次试 `_1`、`_2`……：把名字截短到放得下这……

- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory

## 7.9

> 写出单元格：`text` 换字符后截到 254 个，再去掉末尾空格，和原来不同记 `CHANGED`，左对齐补空格；`null` 是整格 NUL。`number` 照 2.5，右对……

- `hidden/dbf.js`：dbf: a table that fits is written in columns just wide enough and comes back whole
- `hidden/dbf.js`：dbf: names and texts are cut to fit and told one by one, and a claim of rows costs no memory

## 8.1

> 文本，行以 `\n` 或 `\r\n` 结束，空行忽略。每行是记录类型，后面若干个字段，每个字段是 `;` 加一个大写字母加值。值里面两个相连的 `;;` 是一个字面的 `;`。`……

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 8.2

> 认识的记录（`ID`、`B`、`F`、`C`）里：`;` 后面不是大写字母 `SYNTAX` @ 该位置的字母处（后面没有字符或又是 `;` 时 @ 这个 `;`）；`ESC` 写……

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 8.3

> 带引号的文字是 `"` 开头 `"` 结尾，里面的 `"` 写两个。该有引号的没有或写错，`SYNTAX` @ 字段。

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 8.4

> 第一行必须是 `ID`，否则 `SYNTAX` @ 0。它的字段：`P` 不看；`N`、`A` 是带引号的 `title`、`author`；`D` 是 `YYYY-MM-DD` ……

- `hidden/slk.js`：slk: unknown records and fields are told where they stand, and a table is measured by its B

## 8.5

> `B` 给出大小：`Y` 行数（**含第 1 行，第 1 行是列名**），`X` 列数（1–255），`N` 带引号的表名（可省，不合模型 `SYNTAX` @ 字段）。缺 `X`……

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 8.6

> `F` 给出一列的类型：`X` 列号，`F` 是 `T`（`text`）、`N` 加一位 0–6（`number` 和 `scale`）、`B`（`bool`）、`D`（`date……

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field
- `hidden/slk.js`：slk: unknown records and fields are told where they stand, and a table is measured by its B

## 8.7

> `C` 给出一格：`X`、`Y` 是位置，省略的**沿用上一条 `C` 的**（最初都是 1），`K` 是值，次序随意。没有 `K` 的只移动位置。同一格写两次，后面的算数。没写到……

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 8.8

> `X`、`Y` 和行列数是 1–9 位数字，写法不对 `SYNTAX`，是 0 或超出范围 `RANGE`，都 @ 字段。

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 8.9

> 值：第 1 行是带引号的列名，不合模型或和别的列重名 `SYNTAX` @ 字段。其他行按列的类型：`text` 带引号；`number` 照 2.5；`bool` 是 `TRUE……

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field
- `hidden/slk.js`：slk: every table, title and text there can be is written in one way and loses nothing

## 8.10

> 认识的记录里不认识的字段记 `DROPPED` @ 字段（例如 `C` 里的公式 `E`）。不认识的记录类型（第一个 `;` 之前的部分）记 `DROPPED` @ 行首，内容不看……

- `hidden/slk.js`：slk: unknown records and fields are told where they stand, and a table is measured by its B

## 8.11

> 最后是一行正好为 `E` 的，之后只许有空行，否则 `SYNTAX` @ 行首。没有 `E`，或最后一行没有换行符又不是 `E`（断在引号或 `ESC` 中间也一样），是 `TRU……

- `hidden/slk.js`：slk: fields are taken apart first and then read by their column, and a fault is at its field

## 8.12

> 写出：行以 `\r\n` 结束。依次是 `ID;Ppaperport` 加 `;N"…"`、`;A"…"`、`;D…`（没有的省略）；`B;Y…;X…` 加 `;N"…"`（表名空……

- `hidden/slk.js`：slk: every table, title and text there can be is written in one way and loses nothing

## 8.13

> 写出文字：先把 `"` 写两个，再把 `;` 写两个，不在 `0x20`–`0x7E` 的字符写成 `ESC`、大写十六进制码点（没有前导零）、`.`。

- `hidden/slk.js`：slk: every table, title and text there can be is written in one way and loses nothing

## 8.14

> `probe`：前 4 个字节是 `ID;P`。

- `hidden/across.js`：across: every probe knows its own mark alone, and convert finds the way from any format to any other

## 9.1

> 磁带是一串记录：长度 n（`u32 BE`），n 个字节，n 是奇数时补一个字节，再一次长度 n。第二次的长度不同 `SYNTAX` @ 它。n 大于 32760 报 `RANGE……

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits
- `hidden/tape.js`：tape: written tables pack their numbers and fill their records up to 4096 bytes

## 9.2

> 文字是 EBCDIC。每段从给出的字节起依次加 1：

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits
- `hidden/tape.js`：tape: written tables pack their numbers and fill their records up to 4096 bytes

## 9.3

> 标签是 80 字节的记录，前 4 个字符是种类，没用到的位置是空格。该是标签的地方长度不是 80，`SYNTAX` @ 记录。

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits

## 9.4

> 第一条是 `VOL1`，否则 `SYNTAX` @ 0：4–33 `title`，34–63 `author`，64–71 `created`（`YYYYMMDD` 或全空格，不合……

- `hidden/tape.js`：tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand

## 9.5

> 然后每张表是：一条 `HDR1`；每列一条 `FLD1`；带标；数据记录；带标。在该出现 `HDR1` 的地方：带标表示磁带结束，后面还有字节 `SYNTAX` @ 第一个；`VO……

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits
- `hidden/tape.js`：tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand

## 9.6

> `HDR1`：4–33 表名，34–36 列数（1–255，否则 `RANGE` @ 该字段），37–44 行数。`FLD1`：4–33 列名，34 类型，35–37 宽（字节数）……

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits
- `hidden/tape.js`：tape: written tables pack their numbers and fill their records up to 4096 bytes

## 9.7

> 类型 `C` 是 `text`，宽 1–120；`P` 是 `number`，宽 1–9；`L` 是 `bool`，宽 1；`D` 是 `date`，宽 8。其他 `UNSUPPO……

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits

## 9.8

> 每条数据记录装一行或多行，长度必须是行长（各列宽之和）的整数倍，总行数不许超过 `HDR1` 的行数，否则 `SYNTAX` @ 该记录。到带标时行数不够，`SYNTAX` @ 带……

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits

## 9.9

> 单元格**整格是 `0x00` 就是 `null`**，任何类型都一样。否则 `C` 是文字；`L` 是字符 `1` 或 `0`；`D` 是 8 个数字的 `YYYYMMDD`；`……

- `hidden/tape.js`：tape: lengths, labels and marks have to agree, and a cell is zero bytes, letters or a sign and digits
- `hidden/tape.js`：tape: written tables pack their numbers and fill their records up to 4096 bytes

## 9.10

> 写出：不在 `0x20`–`0x7E` 的每个字符换成 `?`。`title`、`author`、表名、列名换字符后截到 30 个，再去掉末尾空格。列名若和前面已经写出的相同，依次……

- `hidden/tape.js`：tape: what EBCDIC or the labels cannot hold is told, and other labels are dropped where they stand
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 9.11

> 写出：`P` 的宽是装得下该列最多位数（不算符号，`null` 不算，至少 1 位）的最少字节，符号写 `C` 或 `D`；`C` 的宽是处理后最长的长度，至少 1，右边补空格。不……

- `hidden/tape.js`：tape: written tables pack their numbers and fill their records up to 4096 bytes

## 10.1

> 开头是 `FORM`，总长 `u32 BE`，`AIFF` 或 `AIFC`，然后是若干块。`FORM` 不对 `SYNTAX` @ 0，后一个不对 `SYNTAX` @ 8。块是……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound

## 10.2

> **所有长度都包括自己的名字和长度这 8 个字节**，不含补的字节（但总长含里面各块补的字节）。总长小于 12 报 `SYNTAX` @ 4，块长小于 8 报 `SYNTAX` @……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound
- `hidden/aiff.js`：aiff: a written sound has its chunks in order and 32768 bytes of whole frames in each

## 10.3

> 块的次序随意。`NAME`、`AUTH`（UTF-8）和 `CRDT`（`YYYYMMDD`）是 `title`、`author`、`created`，不是 UTF-8 或不是合法……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound
- `hidden/aiff.js`：aiff: a written sound has its chunks in order and 32768 bytes of whole frames in each
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped

## 10.4

> `COMM` 必须正好一个：没有 `SYNTAX` @ 8，第二个 `SYNTAX` @ 它。块内偏移 8 声道数 `u16 BE`（1–8，否则 `RANGE`），10 帧数 `……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound

## 10.5

> 样本位数 0 或大于 32 报 `SYNTAX`，17–32 报 `UNSUPPORTED`，都 @ 它。1–8 位得到 `bits` 8，文件里每样本 1 字节；9–16 位得到……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped

## 10.6

> 采样率是 80 位浮点：`u16 BE`（最高位符号，低 15 位指数 e），`u64 BE` 尾数 m；值是 m × 2^(e − 16446)，m 不必规格化。四舍五入到整数（……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound
- `hidden/aiff.js`：aiff: a written sound has its chunks in order and 32768 bytes of whole frames in each
- `hidden/aiff.js`：aiff: odd bits and rates are kept as far as they go and told, other chunks and blocks are dropped

## 10.7

> 存法：`AIFF` 和 `NONE` 是 2 字节样本 `BE` 有符号、**1 字节样本无符号，减 128 得到值**。`sowt` 只是 2 字节样本改成 `LE`。`ulaw……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound

## 10.8

> `SSND` 块内偏移 8 是空隙 `u32 BE`，12 保留 4 字节，16 起先跳过空隙那么多字节，其余是样本。块长小于 16 `SYNTAX` @ 块的长度，空隙越过块尾 ……

- `hidden/aiff.js`：aiff: chunks in any order, four ways to store samples and rates of any shape come to the same sound

## 10.9

> 写出：总是 `AIFF`。块依次是 `NAME`、`AUTH`、`CRDT`（没有的省略）、`COMM`、`SSND`。采样率的尾数最高位为 1。每个 `SSND` 装尽量多的整帧……

- `hidden/aiff.js`：aiff: a written sound has its chunks in order and 32768 bytes of whole frames in each

## 11.1

> 头 26 字节：`Creative Voice File` 加 `0x1A`（共 20 字节，不对 `SYNTAX` @ 0）；20 是数据起点 `u16 LE`，小于 26 报 ……

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused
- `hidden/voc.js`：voc: written sounds turn 256 silent frames and more into one block and count the others anew

## 11.2

> 从数据起点起是一串块：类型一个字节，长度 `u24 LE`，内容。类型 `0` 是结束，只有一个字节，必须有，后面还有字节 `SYNTAX` @ 第一个。下面写了固定长度的，长度不……

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused

## 11.3

> 类型 `9` 开始一段新声音：采样率 `u32 LE`（1–192000，否则 `RANGE` @ 它），位数一个字节（内容偏移 4），声道数一个字节（偏移 5，1–8，否则 `R……

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused
- `hidden/voc.js`：voc: written sounds turn 256 silent frames and more into one block and count the others anew

## 11.4

> 8 位样本无符号，减 128 得到值；16 位有符号 `LE`。样本字节数不是整帧 `SYNTAX` @ 块。

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused
- `hidden/voc.js`：voc: written sounds turn 256 silent frames and more into one block and count the others anew

## 11.5

> 类型 `1` 也开始一段新声音，8 位：时间常数 t 一个字节，编码一个字节（不是 0 报 `UNSUPPORTED` @ 它），样本。长度小于 2 报 `SYNTAX` @ 长度……

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused

## 11.6

> 类型 `8`（4 字节）替紧接着的类型 `1` 定格式（那时 `1` 自己的 t 不看，编码照样检查）：t `u16 LE`，编码一个字节（不是 0 报 `UNSUPPORTED`……

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused

## 11.7

> 类型 `2` 是接着当前声音的样本。类型 `3`（**4 字节**）是静音：**帧数 `u32 LE`**，不减 1，也没有自己的采样率，给当前声音加这么多帧 0。前面还没有声音，……

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused
- `hidden/voc.js`：voc: written sounds turn 256 silent frames and more into one block and count the others anew
- `hidden/voc.js`：voc: notes are read as in gif, unknown blocks are told, and neither silence nor loops outgrow the limits

## 11.8

> 类型 `6`（2 字节）开始重复：次数 n `u16 LE`，是**总共播放的遍数**。类型 `7`（0 字节）结束重复：把两者之间加进当前声音的样本凑成 n 遍。n 为 `0xF……

- `hidden/voc.js`：voc: sounds are put together from blocks, silence and loops, and a block out of place is refused
- `hidden/voc.js`：voc: notes are read as in gif, unknown blocks are told, and neither silence nor loops outgrow the limits

## 11.9

> 类型 `5` 是 UTF-8 文字 `title=…`、`author=…`、`created=…`，规则和 6.10 一样（`created` 不合法 `SYNTAX` @ 块，……

- `hidden/voc.js`：voc: notes are read as in gif, unknown blocks are told, and neither silence nor loops outgrow the limits

## 11.10

> 写出：起点 26，版本 `0x0114`；`title`、`author`、`created` 依次各一个 `5`；然后各段声音；最后 `0`。

- `hidden/voc.js`：voc: written sounds turn 256 silent frames and more into one block and count the others anew

## 11.11

> 写一段声音：把所有 ≥ 256 帧的、不能再长的全 0 帧段写成一个类型 `3`，其余各段写成样本块。第一个块总是类型 `9`：声音以样本段开头时，装第一块样本；以静音开头或没有样……

- `hidden/voc.js`：voc: written sounds turn 256 silent frames and more into one block and count the others anew

## 12.1

> 单字节文本，`{` `}` 分组。必须以 `{\rtf` 开头，接着的控制词正好是 `rtf`，否则 `SYNTAX` @ 0；它的数不是 1（或没有数）报 `UNSUPPORTE……

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found

## 12.2

> 控制词是 `\`、一串字母（区分大小写）、可选的数（可带 `-`，最多 10 位数字，多了 `SYNTAX` @ `\`），后面若有一个空格，它属于控制词，不是文字。源文件里的 `……

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found

## 12.3

> 组里改的粗体、斜体、角色、`\uc` 到 `}` 为止，恢复成组外的。组深（最外层算 1）超过 100 报 `LIMIT` @ 那个 `{`。

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found

## 12.4

> 控制词：

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found
- `hidden/rtf.js`：rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread

## 12.5

> `\uN`：一个 UTF-16 单位，N 是 0–65535，−32768 到 −1 先加 65536，别的 `RANGE`，没有数 `SYNTAX`。然后跳过 k 个替代字符，k……

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found

## 12.6

> 高位代理必须和后面产生的下一个文字是一对，否则 `SYNTAX` @ 那个高位的 `\u`（包括到了 `\par` 或组里的标题、段落结束时还没配上）；单独的低位 `SYNTAX`……

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found

## 12.7

> 符号：`\\`、`\{`、`\}` 是字符自己；`\~` `U+00A0`；`\_` `U+2011`；`\-` 什么都没有；`\'hh` 是 **Latin-1** 的那个字符（……

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found
- `hidden/rtf.js`：rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread

## 12.8

> 文字字节按 Latin-1 读，制表字节就是 `\t`。文字（包括 `\u`、`\'hh`）是模型不许的控制字符，`SYNTAX` @ 它。

- `hidden/rtf.js`：rtf: styles last until their group ends, fallbacks are counted from nought, and broken text is found

## 12.9

> 组按紧跟在 `{` 后面的第一个控制词或符号分：`\*`、`\fonttbl`、`\colortbl`、`\stylesheet`、`\pict`、`\header`、`\foot……

- `hidden/rtf.js`：rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread

## 12.10

> `\info` 组里直接有的 `\title`、`\author` 组是文字，按正文的写法读（样式不看，`\par` 当 `\n`）；`\creatim` 组里 `\yrN`、`\……

- `hidden/rtf.js`：rtf: unknown words lose themselves, unknown groups everything in them, and bytes are skipped unread

## 12.11

> 写出（`⏎` 是一个 `\n`，没有的部分省略，三项全没有就没有 `info` 这一行）：

- `hidden/rtf.js`：rtf: written paragraphs stand on a line each, with a group for every style and one spelling for every character

## 13.1

> 第一行是 `.ws 1` 加 `0D 0A`。`.ws ` 后面是别的数 `UNSUPPORTED` @ 4，其他不对 `SYNTAX` @ 0。下面讲的都在这一行之后。

- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found

## 13.2

> `0D 0A` 是硬回车，**每个硬回车结束一段**，空行就是空段落。`8D 0A` 是软回车，只是排版换行，读时什么都不留（它前面的空格留着）。`0D`、`8D` 后面不是 `0……

- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found

## 13.3

> 遇到 `0x1A` 就结束，后面的不看；没有 `0x1A` 就到输入末尾。最后一段没有硬回车时，有文字才算一段。

- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found

## 13.4

> 段落里的字节：`0x20`–`0x7E` 和 `0x09` 是自己；`0xA1`–`0xFE` 去掉最高位；`0xA0` 是排版补的空格，不要，也不算丢失；`0x0B` 是段内换行……

- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found
- `hidden/ws.js`：ws: characters it cannot hold become question marks, and commands it does not know are told at their point

## 13.5

> 粗体、斜体在**每段开头都是关的**，不延续到下一段。

- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found

## 13.6

> 硬回车之后（或第一行之后）的行以 `.` 开头是点命令，到硬回车为止；软回车、`0x0B` 之后的 `.` 是文字。点命令里只许 `0x20`–`0x7E` 和 `1B cc 1C……

- `hidden/ws.js`：ws: high bits, soft ends and filled spaces vanish, styles end with the paragraph, and stray bytes are found
- `hidden/ws.js`：ws: characters it cannot hold become question marks, and commands it does not know are told at their point

## 13.7

> 写出：第一行；有 `title`、`author`、`created` 时依次 `.ti`、`.au`、`.da`；每段前面，角色不是 `body` 时一行 `.ro`；段落加硬回……

- `hidden/ws.js`：ws: written lines end softly after 65 characters, and a word ends with its high bit set

## 13.8

> 写出字符：`\n` 是 `0x0B`，`\t` 是 `0x09`，`0x20`–`0x7E` 是自己，`U+00A0`–`U+00FF` 是 `1B cc 1C`，其余每个字符换成……

- `hidden/ws.js`：ws: written lines end softly after 65 characters, and a word ends with its high bit set
- `hidden/ws.js`：ws: characters it cannot hold become question marks, and commands it does not know are told at their point
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 13.9

> 写出软回车：把段落按 `\n` 分开，每份分成若干“词”，词是一串非空格字符加它后面的所有空格（开头的空格自成一个词）。一行已有的字符数加上这个词去掉末尾空格后的长度大于 65，且……

- `hidden/ws.js`：ws: written lines end softly after 65 characters, and a word ends with its high bit set

## 13.10

> 写出时，段落里值为 `0x21`–`0x7E` 的字符字节（点命令和 `1B cc 1C` 里的不算），如果下一个字节不是这样的字符字节，就把最高位置 1。例如段落 `ab c` ……

- `hidden/ws.js`：ws: written lines end softly after 65 characters, and a word ends with its high bit set

## 14.1

> 一封信是头、一个空行、正文。行以 `\r\n` 或 `\n` 结束。没有空行是 `TRUNCATED`。头里只许 `0x20`–`0x7E` 和制表，否则 `SYNTAX` @ 该……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body

## 14.2

> 信的头认识 `Subject`（`title`）、`From`（`author`）、`Date`（`created`，**写作 `YYYY-MM-DD`**，别的 `SYNTAX`……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph

## 14.3

> `Subject`、`From` 里 `=?字符集?B?…?=` 或 `=?字符集?Q?…?=` 是编码词（`B`、`Q` 不分大小写，里面没有空格和 `?`），在值里任何位置都要……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body

## 14.4

> 字符集有 `utf-8`、`us-ascii`（只许小于 `0x80`）、`iso-8859-1`，不分大小写，其他 `UNSUPPORTED` @ 头。

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body

## 14.5

> `Content-Type` 和 `Content-Disposition` 的值是 主值，再若干个 `; 名字=参数`，参数不带引号（没有空格、`;`、`"`）或用 `"` 括起……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body

## 14.6

> `Content-Type` 主值以 `multipart/` 开头时，正文由边界分成几部分；这时信头里另外三个 `Content-` 头不看，也不算丢失。没有 `boundary……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph

## 14.7

> 每部分也是头、空行、正文；一部分里没有完整的空行（空行自己的换行不能兼作边界前的换行）`SYNTAX` @ 这部分的第一个字节。不是 `multipart/` 的信，整封信就是一部……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body

## 14.8

> 一部分的 `Content-Type` 主值以 `multipart/` 或 `message/` 开头的，记 `DROPPED` @ 这部分，正文不看。`Content-Disp……

- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph

## 14.9

> `Content-Transfer-Encoding`（不分大小写）：没有、`7bit`、`8bit`、`binary` 是原样；`quoted-printable`；`base6……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body

## 14.10

> `para`：按 `Content-Type` 的 `charset` 解码，没写是 `utf-8`；`\r\n` 变成 `\n`；解不开或有模型不许的字符，`SYNTAX` @ ……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph

## 14.11

> `file`：名字先看 `filename*`（`字符集'语言'` 加百分号编码，写法不对或解不开 `SYNTAX` @ 头），没有再看 `filename`。没有名字或不合模型，……

- `hidden/mail.js`：mail: folded heads, encoded words and nested quotes are taken apart, and a fault is at its head, byte or body
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph

## 14.12

> 写出，行都以 `\r\n` 结束，没有的行省略：

- `hidden/mail.js`：mail: written lines are cut at 64 and 60 characters, and titles at 45 bytes, always between whole units
- `hidden/mail.js`：mail: what stands around and between the parts is told once, and styles are lost paragraph by paragraph
- `hidden/across.js`：across: any document goes into any format, and the list of losses is exactly what comes back different

## 14.13

> 写出标题和作者：全是 `0x20`–`0x7E` 且不含 `=?` 的原样写，不折行。否则整个写成 `=?UTF-8?B?…?=` 编码词：每个词装尽量多的整个字符，但 UTF-8……

- `hidden/mail.js`：mail: written lines are cut at 64 and 60 characters, and titles at 45 bytes, always between whole units

## 14.14

> 写出段落：文字的 `\n` 是换行。每行的 UTF-8 字节里，`0x21`–`0x7E` 除 `=` 外是自己；空格和制表不在行末时是自己；其他是 `=XX`（大写）。**写出的……

- `hidden/mail.js`：mail: written lines are cut at 64 and 60 characters, and titles at 45 bytes, always between whole units

## 14.15

> 写出文件：`base64` **每行 60 个字符**。名字全是 `0x20`–`0x7E` 时写 `filename="…"`，`"` 写成 `\"`；否则写 `filename……

- `hidden/mail.js`：mail: written lines are cut at 64 and 60 characters, and titles at 45 bytes, always between whole units

## 14.16

> `probe`：前 80 个字节以一个 ASCII 字母开头，接着是若干字母、数字、`-`，然后是 `:`。

- `hidden/across.js`：across: every probe knows its own mark alone, and convert finds the way from any format to any other
