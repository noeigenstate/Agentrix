// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "失败都说原因", text: "消息没发成功时，对话里总会写明原因，并给出重试。程序被卸载、没有权限或已损坏，也会直说该怎么办。", highlight: true },
  { title: "更新后有交代", text: "更新或重启打断了成员时，总指挥只收到一条通知，写明每个成员的名字、任务和最后说的话。" },
  { title: "引用跳得准", text: "点成员回答上方的引用，再远的消息也能跳到，到了才亮起。重新载入或重启以后同样有效。" },
  { title: "闲时更省电", text: "流程图动几秒就停下，鼠标移上去再动。成员工作时，界面占用也降到原来的三分之一以下。" },
  { title: "点名就参加", text: "你在消息里点名或指定人数，就按你说的来，不再被已保存的讨论设置拒绝。" },
  { title: "快捷键更稳妥", text: "终端要用的按键（比如 Ctrl+C）不能再设成快捷键。保存团队设置后，键盘焦点会回到原处。" },
];
