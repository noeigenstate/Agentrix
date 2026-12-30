// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "退出不再丢消息", text: "退出时还没被读到的消息会保存下来，下次打开时显示为未发送，由你取回或再发；在你处理之前，对话不会自己接着做。", highlight: true },
  { title: "每五分钟检查更新", text: "打开自动更新后，后台每 5 分钟检查一次新版本，之前是一小时。" },
  { title: "模型列表更清楚", text: "每个 Claude 系列多了一行“最新版”，并写明现在是哪一版；选固定版本就一直用它。改总指挥的模型会打断回答时，保存前会先提醒。" },
  { title: "新模型不打断回答", text: "默认模型有新版本时，等这次回答结束才切换；命令行工具更新后，新模型会自动出现在列表里。" },
  { title: "更严的权限会保留", text: "在 Codex 对话里选了更严的权限，重启后仍然有效；更宽的不会自己带回来。" },
  { title: "Git 显示更及时", text: "在终端里切换分支后，项目卡片会跟着变；历史里的分支和标签会自动更新，没做完的合并或变基也会写明。" },
];
