// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "被挡住就歇着", text: "在 Windows 上，窗口被别的程序盖住时不再空画，处理器占用少了约八成；六个成员一起干活时内存少用约 250 MB。", highlight: true },
  { title: "忙不过来就排队", text: "电脑资源不够时，新成员会先等待并说明原因，资源够了自动开始，不再挤占你手头的工作。", highlight: true },
  { title: "看回答也更省", text: "长对话里看回答逐字出现，窗口的处理器占用少了约两成；离开的项目里，终端两分钟后就归还显存。" },
  { title: "闲着就省资源", text: "对话闲置 15 分钟会自动释放占用的进程和内存，点开或发消息时接着原来的内容继续。" },
  { title: "选什么就跑什么", text: "成员和总指挥都按你选的模型、思考深度和速度运行，跑不了会停下说明原因，不再悄悄换成别的模型。" },
  { title: "确认卡片统一", text: "Claude、Codex 和 Antigravity 要你确认时，用同样的说法写明要做什么，要运行的命令始终看得到。" },
  { title: "卡住也能恢复", text: "某个对话的进程卡住时，不再拖住对话和退出，接着发消息就能继续。" },
  { title: "草稿刷新也在", text: "页面刷新后，没发出去的文字、图片和引用都会回来，正在发送的消息也不会丢。" },
];
