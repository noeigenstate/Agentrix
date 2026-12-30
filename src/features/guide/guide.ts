// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "没回答的问题不再丢", text: "总指挥或成员问你的问题，重启后仍会标出来，直到你回答为止。", highlight: true },
  { title: "小卡片看得到问题", text: "总览里有四个或更多项目时，问题会一直显示在回答按钮上方。" },
  { title: "额度恢复时间更准", text: "五小时和每周额度都用完时，用量面板显示真正能继续使用的时间。" },
  { title: "系统提示不挡操作", text: "系统占用过高的提示移到了标题栏，不再盖住输入框和按钮。" },
  { title: "自动更新不再卡住", text: "未发送消息里的图片已经不存在时，不会再一直拦住自动更新。" },
  { title: "键盘操作更顺手", text: "在设置里用键盘切换选项或恢复默认后，焦点不再丢失。" },
  { title: "大屏幕看得更多", text: "窗口较大时，设置窗口更高，文件和 Git 侧栏更宽，长路径更容易看清。" },
];
