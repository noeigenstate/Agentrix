// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "问题列表不再挡住对话", text: "打开问题列表时，项目卡片会让到旁边，不再被盖住；问题按项目分组。", highlight: true },
  { title: "回车就发你写的话", text: "像 react@18 或邮箱地址这样的文字会原样发出；完整输入的 /new 等命令会直接执行。" },
  { title: "卡住的成员会被发现", text: "成员长时间没有动静时，总指挥会收到通知；接替的成员会知道之前做到哪一步。" },
  { title: "让卡住的成员接着做", text: "结束后接着做的成员会回到原来的任务，能改的文件和之前完全一样。" },
  { title: "团队一人一行", text: "团队窗口改成表格，角色、模型和职责一眼就能比较。" },
  { title: "成员窗口更宽敞", text: "窗口够宽时，左边看步骤，右边看最近说的话或汇报；停止按钮写明了文字。" },
  { title: "附件不见了会提醒", text: "附加的文件已经不在时，消息不会发出，并告诉你是哪个文件。" },
];
