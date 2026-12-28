// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "草稿不会丢", text: "写了一半的消息，关闭或更新软件后还在；按 ↑ 找回的历史里也只有你自己写的话。", highlight: true },
  { title: "长对话更流畅", text: "对话再长，回复边写边显示时也更顺，占用的处理器明显更少。", highlight: true },
  { title: "收进托盘更省电", text: "在 Windows 上把窗口收进托盘后，软件几乎不再占用处理器，任务照常进行。" },
  { title: "更改跟着文件走", text: "打开的更改页会随文件自动更新；重命名的文件夹保持展开，文件列表不再重复。" },
  { title: "团队更快更省", text: "每处有风险的改动只查一次，修好后用测试证明，不再反复检查；会丢数据的问题再少见也会修。", highlight: true },
  { title: "对话里建角色", text: "直接告诉总指挥想要什么角色，它就能新建、修改或停用；没有你的话不会改，给出完全权限前一定先问你，改动可以撤销。", highlight: true },
  { title: "团队设置新样子", text: "团队和模型的设置重新排过：左边是角色，右边是所选角色的全部设置，更好找也更好看。", highlight: true },
  { title: "新对话先问你", text: "还有成员在工作时开始新对话，会先问你要不要停止他们，不会再有成员在看不见的地方继续做。", highlight: true },
  { title: "成员的提醒不丢", text: "成员交活时写下的提醒会一并交给总指挥，漏掉要求的情况更少。" },
  { title: "打开更快", text: "用久的项目打开时不再重读很多旧记录，明显更快。" },
  { title: "磁盘更省", text: "Antigravity 不断变大的日志会在它退出后自动清空，对话不受影响。" },
  { title: "保存更安全", text: "特殊编码的文件不会再被存坏；只改大小写的文件夹可以重命名，更多文件链接能点开。" },
];
