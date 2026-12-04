// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "Codex 极速档", text: "模型路由里，支持极速的 GPT 型号现在有“关 / 快速 / 极速”三档可选，总指挥和派出去的角色都会按所选的档运行；被拒绝时会自动退到快速或普通并提示你。", highlight: true },
  { title: "断线自动接回", text: "Antigravity 原生对话断开后会回到原来那段对话继续，不再提示需要开新会话；如果接上后模型变了，会提醒你。", highlight: true },
  { title: "建角色更简单", text: "新建角色只要写一段话说明它做什么，再从“只看不改”“可改指定范围”“可改全部”三档权限里选一档。", highlight: true },
  { title: "结果马上送到", text: "角色做完或线上检查跑完，即使总指挥正忙也会马上告诉它；角色的结果随时都能重新打开，不会再显示成一直“正在启动”的旧任务。" },
  { title: "状态如实显示", text: "角色没交回结果就停下时会标成“没交回结果”并附上它最后说的话，被停止或改派的任务会写明是谁停的、改成了什么，任务全部结束后总览卡片也不再停在“正在处理”。" },
  { title: "记忆自动整理", text: "后台的记忆整理现在真的会运行，记忆模型每天最多整理一次，合并重复的内容、撤下过期的条目、改正过时的说法。" },
  { title: "记住你的要求", text: "记忆模型会在空闲时从对话里记下你的决定、要求和纠正，附上原话和出处，换了总指挥也不丢，发给模型前会先抹掉密钥、账号等敏感内容；这一版还没有设置界面，默认依次用 GPT-6.2 Sol、Gemini 4 Neon、Opus 5.5。" },
  { title: "群聊更清爽", text: "角色之间的内部问答改到成员窗口里查看；翻看历史消息时汇报按正常宽度显示、不再出现大片空白，表格也不再把短词拆成两行。" },
  { title: "派活更省事", text: "派活时会自动放行和改动直接相关的测试文件，角色开工时的回执也会如实说明所用模型有没有确认生效。" },
];
