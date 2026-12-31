// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "记忆不用你确认了", text: "成员学到的事由总指挥整理：真有用的留下，其余丢弃。只有互相矛盾时才会问你。", highlight: true },
  { title: "记忆能搜能找回", text: "团队记忆可以搜索；丢弃的都留着，点「恢复」就回来。你恢复过的，总指挥不会再丢。" },
  { title: "图片都一个样", text: "一条消息附加多张图片时，全部排成同样大小的一行，都能点开放大。" },
  { title: "总指挥自己调整团队", text: "总指挥可以按任务增减成员、换模型，不必等你确认；每次改动都能撤销。" },
  { title: "去掉已下线标签", text: "不再随软件提供的角色和其他成员一样显示，不会再像是掉线了。" },
];
