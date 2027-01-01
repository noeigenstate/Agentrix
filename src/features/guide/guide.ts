// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "换总指挥接着聊", text: "刚打开项目就换总指挥，原来的对话会交给新的总指挥，期间发出的消息按顺序送到它那里。", highlight: true },
  { title: "旧程序没反应也不用等", text: "原来的程序 20 秒没有回应，新的总指挥会先开始，并告诉你怎么打开之前的对话。" },
  { title: "键盘操作更稳", text: "窗口较窄时，按 Tab 不会再选中被右栏挡住的按钮；按 Esc 可以关闭右栏。" },
  { title: "界面更省资源", text: "新界面的动画不再多占资源，看不到的问题卡片也不再绘制。" },
];
