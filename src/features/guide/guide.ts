// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "成员结果不再丢", text: "成员交回结果时，如果总指挥的程序刚好中断，结果会留着，恢复后再告诉它一次。同一角色的两份任务里有一份卡住时，“结束并让它接着做”现在会真的接着做，也不会挡住发给另一份的消息。", highlight: true },
  { title: "送达状态更准", text: "已经送到的消息，重启或 /compact 之后不再显示为可能没送达。给这样的消息添了图片或文件，也不会再丢。" },
  { title: "保存只改动过的行", text: "文件里混用两种换行符时，保存不再改动你没碰过的行。保存中断留下的内容可以在“恢复”里找回。" },
  { title: "新对话也能语音输入", text: "还没开始的对话也能用语音输入，不会再录到别的卡片里。" },
  { title: "教程可用键盘操作", text: "教程里可以用 Tab 和回车操作。" },
  { title: "提示不挡对话", text: "角色权限的提示移到输入框下方，不再盖住最后一条消息。" },
];
