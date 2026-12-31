// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "先看清命令再允许", text: "总览的小卡片里，要你批准的命令会显示在按钮上方；没显示完时会注明“下面还有”。", highlight: true },
  { title: "成员停下就显示停下", text: "停止成员后，卡片马上显示已停止，数量也只算正在做的任务。" },
  { title: "点成员看上次汇报", text: "成员做完后，点它的卡片就能看到最近一次任务的汇报。" },
  { title: "失败原因说得更清楚", text: "成员没启动或中途退出时，会用日常的话说明；总指挥也会知道原因。" },
  { title: "没测完不算通过", text: "测试还在运行时，成员窗口不再提前显示全部通过。" },
  { title: "菜单里能搜索项目", text: "在总览打开左上角的应用菜单，就能搜索项目。" },
  { title: "服务器项目更好用", text: "添加服务器项目时按钮不再被挤出窗口；断开后按钮写明重新连接。" },
];
