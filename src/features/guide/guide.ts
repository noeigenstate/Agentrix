// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "断线自动接回", text: "Antigravity 原生对话断开后会回到原来那段对话继续，不再提示需要开新会话；如果接上后模型变了，会提醒你。", highlight: true },
  { title: "翻看更顺畅", text: "翻看历史消息时，角色的汇报按正常宽度显示，不再挤成一条窄列，向上滚动也不再出现大片空白。" },
  { title: "群聊更清爽", text: "角色之间的内部问答不再刷在群聊里，改到成员窗口里查看；左侧成员列表也去掉了“项目群聊”一行。" },
  { title: "状态如实显示", text: "被中途停止或改派的任务会在群聊里写明是谁停的、改成了哪项新任务，不再显示成一条空的交回；项目里的任务全部结束后，总览卡片也不再一直停在“正在处理”。" },
  { title: "记忆自动整理", text: "空闲时会合并项目记忆里重复的问题、标出已经过期的任务，接手说明和派活背景因此更干净。" },
  { title: "记住你的要求", text: "新的记忆模型会在空闲时从对话里记下你的决定、要求和纠正，附上原话和出处，换了总指挥也不丢，发给模型前会先抹掉密钥、账号等敏感内容；这一版还没有设置界面，默认依次用 GPT-6.2 Sol、Gemini 4 Neon、Opus 5.5，每个项目每天最多 10 次。", highlight: true },
  { title: "派活更省事", text: "派活时会自动放行和改动直接相关的测试文件，角色开工时的回执也会如实说明所用模型有没有确认生效。" },
];
