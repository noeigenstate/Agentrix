// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "团队并行提速", text: "总指挥一次派出多个角色并共用缓存，小任务直接自己完成，复杂并行任务耗时显著缩短、词元消耗更省。", highlight: true },
  { title: "角色只听指挥", text: "移除了角色间的自由讨论，子角色只专注执行派发的任务，交回后自动跑一次项目测试并汇总结果。", highlight: true },
  { title: "直呼与传图", text: "在本机和远程 SSH 项目里都可以直接 @ 任意角色并附带图片，简单分工由角色直接向你作答。", highlight: true },
  { title: "界面更清爽", text: "角色交回卡片去掉多余折叠区、只留关键结论与待决定事项，团队卡片排列整齐，重连回放不再串号。", highlight: true },
  { title: "跨端与重连", text: "远程 SSH 支持完整的三家模型与团队模式，断线会自动重连，总指挥切换、权限设置和角色增删即时生效。" },
  { title: "项目彼此隔离", text: "每个项目独立保管登录与环境配置、互不串号，终端命令按原样运行，不再包转接层。" },
  { title: "额度与计费", text: "套餐额度与三家用量读取更准确，支持按项目选择 Claude 计费方式，以及 Codex 超快档位。" },
];
