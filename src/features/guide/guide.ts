// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "研究员和工程经理", text: "一个项目可以有两个岗位：你和研究员谈，工程经理带团队干活。聊天不打断它；点停止，它和它的成员都停。在「团队与模型」里打开「两个岗位」，或者直接让总指挥分成两个。", highlight: true },
  { title: "三栏工作台", text: "两个岗位的项目：左边是任务和进度，中间是你和研究员的对话，右边直接改成员和模型。" },
  { title: "只问真正的问题", text: "「等你回答」只列需要你决定的事，每个选项一个按钮，推荐的排第一。成员之间的说明不再混进来。" },
  { title: "只结束自己的程序", text: "停止任务时，软件只会结束自己启动的程序，不会碰到别的程序。" },
];
