# 题 23：每个隐藏得分点出自提示里的哪几条

`hidden/` 共 30 个得分点（断行 6、分页 6、脚注 6、表格 5、修改 7），每点是一条顶层测试，标题开头写着它依据的规则编号（如 `[4.2, 5.3, 6.4]`），都跨两章以上；只考单条规则的检查不设分。每点先用手算的例子，再用评分时抽的种子编一批随机文档，与只按提示另写的慢速引擎 `hidden/model.js` 逐字段比较；修改类的点逐次比较 `edit` 的返回值、`layout()`、`doc()`。种子打印在测试输出里，设 `GALLEY_SEED` 可重现；`GALLEY_DOCS` 改每点的文档数（默认 60）。

`variants/variants.test.js` 核对：参考答案全过、起始项目全不过、标题与本表对得上、`model.js` 的断行与穷举所有断法一致、每个各错一处的变体至少丢一点、每点至少被一个变体弄丢。

没有得分点写到编号的规则（只作为别的检查的前提，或由可见测试覆盖）：1.1、1.2、1.3、1.4、1.5、2.1、2.8、5.1、6.2、8.1、8.4、8.5。

## 1.6

> 参数在调用那一刻取值，调用后再改原对象没有影响；改返回值也不影响 `galley`。

- `hidden/edits.js`：a new font or page reaches everything it touches, and what is given and returned stays the caller's

## 1.7

> 文字按码点处理，下文的“字符”都指一个码点。

- `hidden/edits.js`：a text is changed by string length, and tidied and broken anew with the runs beside it

## 1.8

> `layout` 和 `openGalley` 有几种错误时，报这个顺序里最前的一种：`INVALID`、`EXISTS`（两个块编号相同）、`REF`（3.6）。

- `hidden/edits.js`：of several mistakes the first by the order of the rules is told, and nothing at all is changed

## 2.2

> `page` 的字段：

- `hidden/lines.js`：the page's costs of hyphens in a row and of tight beside loose lines decide the breaks
- `hidden/notes.js`：notes have the font, indent, place and space above that the page gives them, at its foot
- `hidden/tables.js`：shares, fixed columns and gaps give each cell the width its text is broken and placed in
- `hidden/edits.js`：a new font or page reaches everything it touches, and what is given and returned stays the caller's

## 2.3

> `fonts` 是字体名到字体的对象，至少一种。字体是 `{lead, space, shrink, other, widths?}`：`lead` 是行高，1–1000；`space` 是空格的宽，0–1000；`sh……

- `hidden/lines.js`：spaces give way one by one, each as far as its own font allows, and only so a tight line fits
- `hidden/lines.js`：the fonts of what a line shows give its height and width, a space lost at its end does not

## 2.4

> 提到没有的字体报 `INVALID`。

- `hidden/edits.js`：a new font or page reaches everything it touches, and what is given and returned stays the caller's

## 2.5

> 三种块共有的字段：`id`；`font?`；`before?`、`after?` 是块前、块后的空白，0–10000，默认 0；`newPage?` 是布尔值，默认 `false`，表示从新的一页开始。

- `hidden/pages.js`：the larger of two spaces counts only inside a page, and a block that wants a new page gets no empty one
- `hidden/pages.js`：whole documents of paragraphs and headings come out line for line

## 2.6

> `para` 另有：`runs`（第 3 章）；`align?`，默认 `justify`；`left?`、`right?` 是左右缩进，0–10000，默认 0；`first?` 是首行在 `left` 之外再缩进多少……

- `hidden/lines.js`：the first line has its own width and place, a line after a break in the text does not
- `hidden/pages.js`：a paragraph is parted only with enough lines on both sides and never after a soft hyphen
- `hidden/pages.js`：whole documents of paragraphs and headings come out line for line
- `hidden/notes.js`：with notes left over and no allowed end that fits, a page holds notes alone and the text waits

## 2.7

> `head` 另有：`runs`；`level`，1–4；`numbered?`，布尔值，默认 `true`；`align?`，默认 `left`。标题没有缩进。

- `hidden/pages.js`：a chain that must stay together moves on as a whole, or is parted on one page only

## 3.1

> `runs` 是 0–100000 项的数组，每项恰好是下面一种。`font?` 都默认用所在处的字体：段落和标题是块的，单元格是单元格的（7.2），脚注里是 `noteFont`，不管脚注的标记在哪里、用什么字体。`{……

- `hidden/lines.js`：runs are tidied as one string before the places to break are looked for

## 3.2

> `text` 是字符串，可以为空，可以含换行 `U+000A`，不能含别的 `U+0000`–`U+001F` 和 `U+007F`。

- `hidden/lines.js`：equal costs are settled by the rules for ties, and a paragraph of 20000 words is exact in 5 seconds

## 3.3

> 脚注从 1 起在整份文档里连续编号，按出现的先后：块的先后，表格里先按行、再按 `cells` 里的先后，同一处按 `runs` 的先后。脚注在正文里显示成标记 `[n]`，例如 `[12]`。

- `hidden/notes.js`：notes are numbered through the document and stand in order, those left over first, whatever holds their markers
- `hidden/notes.js`：a marker is part of the text: it widens with its number and takes no break or hyphen before it
- `hidden/tables.js`：notes of a table are numbered cell by cell, those of its head belong to the first row, and only once
- `hidden/edits.js`：a note put in or taken out moves the later ones on, over the pages that took its lines

## 3.4

> `numbered` 不是 `false` 的标题有编号：`level` 为 k 的标题让第 k 级计数加 1，更深的各级归零，编号是第 1 到第 k 级计数用 `.` 连起来，例如 `2.1`；中间跳过的级是 0，例如……

- `hidden/pages.js`：numbers of headings, before or after the place that names them, are text that breaks lines and pages
- `hidden/edits.js`：a heading put in, moved or taken out renumbers every heading and reference, and names the pages it changed

## 3.5

> 有编号的标题，内容前面加上编号和一个空格；脚注的内容前面加上 `[n]` 和一个空格。加上的字符用所在处的字体（3.1），和写在 `runs` 里的一样参与排版。

- `hidden/pages.js`：numbers of headings, before or after the place that names them, are text that breaks lines and pages
- `hidden/notes.js`：notes have the font, indent, place and space above that the page gives them, at its foot

## 3.6

> `ref` 可以出现在任何 `runs` 里，可以指向前面、后面或自己。指向不存在的块、不是标题的块或没有编号的标题，报 `REF`。

- `hidden/pages.js`：numbers of headings, before or after the place that names them, are text that breaks lines and pages
- `hidden/edits.js`：a heading put in, moved or taken out renumbers every heading and reference, and names the pages it changed
- `hidden/edits.js`：of several mistakes the first by the order of the rules is told, and nothing at all is changed

## 3.7

> 空格是 `U+0020`，软连字符是 `U+00AD`，空格、换行、软连字符之外的都是可见字符，包括 `U+00A0`、标记和编号里的字符。各项 `runs` 连成一串字符后，先后做两步整理，都不管字符来自哪一项：第一步……

- `hidden/lines.js`：runs are tidied as one string before the places to break are looked for
- `hidden/notes.js`：a marker is part of the text: it widens with its number and takes no break or hyphen before it
- `hidden/edits.js`：a text is changed by string length, and tidied and broken anew with the runs beside it

## 4.1

> 整理后的一串字符在这些地方可以断行：

- `hidden/lines.js`：runs are tidied as one string before the places to break are looked for
- `hidden/lines.js`：the fonts of what a line shows give its height and width, a space lost at its end does not
- `hidden/pages.js`：a paragraph is parted only with enough lines on both sides and never after a soft hyphen
- `hidden/notes.js`：a marker is part of the text: it widens with its number and takes no break or hyphen before it
- `hidden/edits.js`：a text is changed by string length, and tidied and broken anew with the runs beside it

## 4.2

> 一行的可用宽度 L 是版心宽减去 `left`、`right`，段落首行再减去 `first`；不足 1 时按 1 算。脚注的第一行是整个版心宽，后面各行减去 `noteIndent`。单元格见 7.3。首行只指整段的第……

- `hidden/lines.js`：the first line has its own width and place, a line after a break in the text does not
- `hidden/pages.js`：whole documents of paragraphs and headings come out line for line
- `hidden/notes.js`：a page needs one line of its last note, then takes as much of it as there is room for
- `hidden/tables.js`：shares, fixed columns and gaps give each cell the width its text is broken and placed in

## 4.3

> 一行的自然宽度 W 是这一行所有字符的宽度和，含末尾加的 `-`。余量 d = L − W。`justify` 的行在 W 减去行内各空格的 `shrink` 之和不大于 L 时放得下；别的对齐方式要 W 不大于 L 才……

- `hidden/lines.js`：spaces give way one by one, each as far as its own font allows, and only so a tight line fits

## 4.4

> 放不下的一行，只有在它中间没有任何可以断行的地方时才允许，叫超宽行。

- `hidden/lines.js`：spaces give way one by one, each as far as its own font allows, and only so a tight line fits

## 4.5

> 一行的基本代价：超宽行是 10000000000；否则 d 为负时是 9 × d²；d 不为负时是 d²，但整段最后一行和以换行结束的行是 0。

- `hidden/lines.js`：the page's costs of hyphens in a row and of tight beside loose lines decide the breaks

## 4.6

> 以软连字符断开的行加 `hyphenCost`；上一行也以软连字符断开的，再加一次。

- `hidden/lines.js`：the page's costs of hyphens in a row and of tight beside loose lines decide the breaks

## 4.7

> d 为负的行是“紧”的，包括超宽行；4 × d 大于 L 的是“松”的，但整段最后一行和以换行结束的行不算松。紧行和松行相邻，不管谁在前，加一次 `clashCost`。

- `hidden/lines.js`：the page's costs of hyphens in a row and of tight beside loose lines decide the breaks

## 4.8

> 在所有允许的断法里取总代价最小的。一样时取行数最少的；再一样时取第一行断得更靠后的，第一行也一样就看第二行，依此类推。

- `hidden/lines.js`：the first line has its own width and place, a line after a break in the text does not
- `hidden/lines.js`：equal costs are settled by the rules for ties, and a paragraph of 20000 words is exact in 5 seconds

## 4.9

> `justify` 的行 d 为负且不超宽时，从左到右每个空格各减 1，已经减掉自己 `shrink` 的空格跳过，一轮一轮直到减够。d 为正时，整段最后一行和以换行结束的行不变，其余的行从左到右每个空格各加 1，一轮一……

- `hidden/lines.js`：spaces give way one by one, each as far as its own font allows, and only so a tight line fits

## 4.10

> 一行的 `x`：`justify` 和 `left` 是这一行的左缩进；`right` 再加 d，`center` 再加 d 的一半（向下取整），d 为负时不加。左缩进在段落是 `left`（首行再加 `first`），……

- `hidden/lines.js`：the first line has its own width and place, a line after a break in the text does not
- `hidden/notes.js`：notes have the font, indent, place and space above that the page gives them, at its foot
- `hidden/tables.js`：shares, fixed columns and gaps give each cell the width its text is broken and placed in

## 4.11

> 一行的高是这一行所有字符（含空格和末尾加的 `-`）的字体里最大的 `lead`。空行的高是所在处的字体（3.1）的 `lead`。

- `hidden/lines.js`：the fonts of what a line shows give its height and width, a space lost at its end does not
- `hidden/pages.js`：a line higher than the page stands alone on it from the top, and the next page starts afresh
- `hidden/notes.js`：a marker is part of the text: it widens with its number and takes no break or hyphen before it
- `hidden/tables.js`：a row too high for the page is parted between its lines, each part a row with its own inner space
- `hidden/edits.js`：a new font or page reaches everything it touches, and what is given and returned stays the caller's

## 5.2

> 同一页上前后相邻的两个块之间，空白是前一块的 `after` 和后一块的 `before` 中较大的一个。页首的 `before` 和页尾的 `after` 都不算。

- `hidden/pages.js`：the larger of two spaces counts only inside a page, and a block that wants a new page gets no empty one
- `hidden/tables.js`：the head stays with the first row and comes again on later pages unless it is too high

## 5.3

> 一页的正文高加上脚注区的高（6.2）不超过 `height`，这一页才放得下。

- `hidden/pages.js`：a line higher than the page stands alone on it from the top, and the next page starts afresh
- `hidden/notes.js`：a page needs one line of its last note, then takes as much of it as there is room for

## 5.4

> 两个单位之间是合法断点的条件：

- `hidden/pages.js`：a paragraph is parted only with enough lines on both sides and never after a soft hyphen
- `hidden/pages.js`：a chain that must stay together moves on as a whole, or is parted on one page only
- `hidden/pages.js`：numbers of headings, before or after the place that names them, are text that breaks lines and pages
- `hidden/notes.js`：with notes left over and no allowed end that fits, a page holds notes alone and the text waits

## 5.5

> 一页放到放得下的合法断点里最靠后的一个为止，每页至少放一个单位（6.5 除外）。`newPage` 的块前面必须换页，它已经在页首时不多空一页。

- `hidden/pages.js`：the larger of two spaces counts only inside a page, and a block that wants a new page gets no empty one
- `hidden/pages.js`：whole documents of paragraphs and headings come out line for line
- `hidden/tables.js`：a cell over several rows makes the last one higher and keeps them all on one page
- `hidden/tables.js`：the head stays with the first row and comes again on later pages unless it is too high
- `hidden/edits.js`：a heading put in, moved or taken out renumbers every heading and reference, and names the pages it changed
- `hidden/edits.js`：fifty small edits of 2000 paragraphs cost less than ten layouts, and give the same pages

## 5.6

> 一页没有放得下的合法断点时，这一页改为放到任意两个单位之间，仍取放得下的里面最靠后的。

- `hidden/pages.js`：a chain that must stay together moves on as a whole, or is parted on one page only
- `hidden/pages.js`：whole documents of paragraphs and headings come out line for line
- `hidden/tables.js`：a row too high for the page is parted between its lines, each part a row with its own inner space

## 5.7

> 连第一个单位都放不下时，这一页只放这一个单位，照样从 `y` = 0 开始，允许超出页底。

- `hidden/pages.js`：a line higher than the page stands alone on it from the top, and the next page starts afresh
- `hidden/notes.js`：under a line that does not fit with its notes, they go on line by line while there is room
- `hidden/tables.js`：the head stays with the first row and comes again on later pages unless it is too high

## 5.8

> 5.6 和 5.7 只用在没有上页剩下的脚注（6.5）的页上，而且只管这一页，下一页重新从 5.5 开始。

- `hidden/pages.js`：a chain that must stay together moves on as a whole, or is parted on one page only
- `hidden/notes.js`：with notes left over and no allowed end that fits, a page holds notes alone and the text waits

## 6.1

> 脚注自己断行，可用宽度见 4.2，不受它所在的块的缩进影响。

- `hidden/notes.js`：notes are numbered through the document and stand in order, those left over first, whatever holds their markers

## 6.3

> 标记在哪一页，脚注就从哪一页开始。一页上可以有上页剩下的脚注行，它们在最前面，按原来的次序；后面是标记在这一页的脚注，按编号从小到大。

- `hidden/notes.js`：notes are numbered through the document and stand in order, those left over first, whatever holds their markers
- `hidden/tables.js`：notes of a table are numbered cell by cell, those of its head belong to the first row, and only once
- `hidden/edits.js`：a note put in or taken out moves the later ones on, over the pages that took its lines

## 6.4

> 按 5.3 判断放不放得下时，脚注区这样算：上页剩下的脚注行全部放下，标记在这一页的脚注除编号最大的一条外全部放下，编号最大的一条至少放一行。正文的断点定下以后，编号最大的一条放尽可能多的行，放不下的留给下一页。

- `hidden/notes.js`：a page needs one line of its last note, then takes as much of it as there is room for
- `hidden/tables.js`：notes of a table are numbered cell by cell, those of its head belong to the first row, and only once
- `hidden/edits.js`：a note put in or taken out moves the later ones on, over the pages that took its lines

## 6.5

> 有上页剩下的脚注行的页，如果没有放得下的合法断点，或者正文已经放完，这一页就只放脚注，不放正文：按次序放尽可能多的剩下的行，至少一行，再剩下的留给下一页。这一页的脚注区照样有 `noteGap`。

- `hidden/notes.js`：with notes left over and no allowed end that fits, a page holds notes alone and the text waits
- `hidden/notes.js`：notes have the font, indent, place and space above that the page gives them, at its foot

## 6.6

> 按 5.7 只放一个单位的页，标记在这一页的脚注按编号从小到大一行行放，放到下一行放不下为止，可以一行都没有；剩下的都留给下一页。

- `hidden/notes.js`：under a line that does not fit with its notes, they go on line by line while there is room

## 6.7

> 脚注区贴着页底：最后一行的底边在 `height`。6.5 的页上一行就超出时，第一行的 `y` 是 `noteGap`。

- `hidden/notes.js`：under a line that does not fit with its notes, they go on line by line while there is room
- `hidden/notes.js`：notes have the font, indent, place and space above that the page gives them, at its foot

## 7.1

> `table` 另有：`cols`，1–20 列，每列是 `{width}`（1–10000）或 `{share}`（1–100）；`rows`，1–10000 行，每行是 `{cells}`；`head?`，开头几行是……

- `hidden/edits.js`：rows and cells change while the head keeps its size and the table stays whole after each step

## 7.2

> 单元格是 `{runs, font?, align?, span?, down?}`：`font` 默认用表格的；`align` 默认 `left`；`span` 是占几列，1–20，默认 1；`down` 是占几行，1……

- `hidden/tables.js`：a cell over several rows makes the last one higher and keeps them all on one page
- `hidden/edits.js`：rows and cells change while the head keeps its size and the table stays whole after each step

## 7.3

> 写了 `width` 的列就是那么宽。版心宽减去这些列和所有列间空白，剩下的（不足 0 按 0）按 `share` 的比例分给其余的列，各自向下取整，余下的从左边第一个 `share` 列起各加 1；最后不足 1 的列按……

- `hidden/tables.js`：shares, fixed columns and gaps give each cell the width its text is broken and placed in

## 7.4

> 单元格需要的高是它各行的高加上 2 × `pad`。一行的高先取 `down` 为 1 的单元格里需要最多的，没有这样的单元格时是 0。然后按最后一行从上到下处理 `down` 大于 1 的单元格：它占的各行加上中间的行……

- `hidden/tables.js`：a cell over several rows makes the last one higher and keeps them all on one page

## 7.5

> 表身的行分成组：被同一个单元格跨过的行在一组，其余的行各自一组。多行的组是一个单位，从不拆开。只有一行的组，每个单元格的第 k 行文字合起来是第 k 个单位，单位数等于文字行数最多的单元格的行数。

- `hidden/tables.js`：a cell over several rows makes the last one higher and keeps them all on one page

## 7.6

> 表格中间的合法断点只在组与组之间，表格有 `keep` 时没有合法断点。一行中间的断点只在 5.6 里用。

- `hidden/tables.js`：a row too high for the page is parted between its lines, each part a row with its own inner space

## 7.7

> 一行拆在几页时，每页的那一段自成一行：高是各单元格在这一段里的文字行高之和的最大值，加上 2 × `pad`，文字从顶部的 `pad` 之后往下排。

- `hidden/tables.js`：a row too high for the page is parted between its lines, each part a row with its own inner space

## 7.8

> 表头不是单位，它跟着表身的第一个单位走，两者之间任何时候都不断开。表格在一页上接着上页往下排时，页首先重复整个表头，再隔一个 `gap` 放表身；表头的高（含它各行之间的空白）的两倍超过 `height` 时不重复。

- `hidden/tables.js`：the head stays with the first row and comes again on later pages unless it is too high
- `hidden/edits.js`：rows and cells change while the head keeps its size and the table stays whole after each step

## 7.9

> 表头里的脚注算在表身第一个单位上。重复的表头照样显示标记，但不再带出脚注。

- `hidden/tables.js`：notes of a table are numbered cell by cell, those of its head belong to the first row, and only once

## 8.2

> `body` 的每一项是一行文字：`{block, row, col, line, x, y, width, height, text, gaps}`。`block` 是块的编号。段落和标题的 `row`、`col` 是……

- `hidden/pages.js`：whole documents of paragraphs and headings come out line for line

## 8.3

> `x`、`y` 是这一行左上角在版心里的位置，`height` 是行高。`text` 是这一行显示的字符，含空格和末尾加的 `-`，不含没断开的软连字符。`gaps` 是这一行每个空格最后的宽，从左到右；`width` ……

- `hidden/lines.js`：the fonts of what a line shows give its height and width, a space lost at its end does not

## 9.1

> `galley.layout()` 返回当前文档的 `{pages}`。`galley.page(n)` 返回第 n 页，n 不是正整数报 `INVALID`，没有这一页报 `NOT_FOUND`。`galley.doc……

- `hidden/edits.js`：a new font or page reaches everything it touches, and what is given and returned stays the caller's

## 9.2

> `galley.edit(ops)` 依次做一组改动，`ops` 是 1–1000 步的数组。返回 `{pages, changed}`：`pages` 是新的页数；`changed` 是新排版里和改动前同一页号的页不完……

- `hidden/edits.js`：a heading put in, moved or taken out renumbers every heading and reference, and names the pages it changed
- `hidden/edits.js`：a note put in or taken out moves the later ones on, over the pages that took its lines
- `hidden/edits.js`：fifty small edits of 2000 paragraphs cost less than ten layouts, and give the same pages

## 9.3

> 任何时候 `galley.layout()` 都和 `layout(galley.doc())` 完全一样。

- `hidden/edits.js`：a heading put in, moved or taken out renumbers every heading and reference, and names the pages it changed
- `hidden/edits.js`：a note put in or taken out moves the later ones on, over the pages that took its lines
- `hidden/edits.js`：a text is changed by string length, and tidied and broken anew with the runs beside it
- `hidden/edits.js`：fifty small edits of 2000 paragraphs cost less than ten layouts, and give the same pages

## 9.4

> 各种改动：

- `hidden/edits.js`：rows and cells change while the head keeps its size and the table stays whole after each step
- `hidden/edits.js`：a new font or page reaches everything it touches, and what is given and returned stays the caller's

## 9.5

> `splice` 的 `at`、`remove` 按 `string.length` 的单位数，`rows` 的按行数，都是非负整数，`at + remove` 不能超过原来的长度。`run`、`row`、`cell` ……

- `hidden/edits.js`：a text is changed by string length, and tidied and broken anew with the runs beside it

## 9.6

> 每做完一步，文档都要符合除 3.6 以外的全部规则；3.6 在整组做完后才查。`rows` 改动后 `head` 不变，表格仍要符合 7.1 和 7.2。

- `hidden/edits.js`：rows and cells change while the head keeps its size and the table stays whole after each step
- `hidden/edits.js`：of several mistakes the first by the order of the rules is told, and nothing at all is changed

## 9.7

> 一次调用有几种错误时，先查 `ops` 是不是长度合适的数组，再报最先出错的那一步，最后才是 `REF`。同一步里的先后是：这一步自己写的内容不合规则（`INVALID`）；`id` 或 `before` 指的块不存在（……

- `hidden/edits.js`：of several mistakes the first by the order of the rules is told, and nothing at all is changed

## 9.8

> `edit` 失败时什么都不改，前面几步也不算。

- `hidden/edits.js`：of several mistakes the first by the order of the rules is told, and nothing at all is changed

## 9.9

> `edit` 不能每次从头重排。文档有 2000 个段落、每段约 100 个词时，连续 50 次各改一个段落里几个字的 `edit`，总用时不超过对同一文档调用 `layout` 一次的 10 倍。

- `hidden/edits.js`：fifty small edits of 2000 paragraphs cost less than ten layouts, and give the same pages

## 9.10

> 一个有 20000 个词的段落，`layout` 在 5 秒内完成。

- `hidden/lines.js`：equal costs are settled by the rules for ties, and a paragraph of 20000 words is exact in 5 seconds
