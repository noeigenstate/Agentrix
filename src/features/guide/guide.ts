// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "并行再提速", text: "总指挥可以一次派出多个角色，它们共用缓存并提前带上要改的文件，复杂的并行任务耗时更短、词元用量更少。", highlight: true },
  { title: "交回自动跑测", text: "一批写代码的角色都正常交回后，会自动跑一次项目测试并附上结果，测试通过时总指挥直接向你汇报。", highlight: true },
  { title: "卡片更清爽", text: "角色交回卡片去掉了“完成状态”“改动摘要”“详细说明”三个折叠区，只留关键结论、数据和待你决定的事。", highlight: true },
  { title: "回放不再串号", text: "重连或重启后，角色交回时发给总指挥的内部提醒不会再被误显示成你发出的消息。", highlight: true },
];
