// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "关闭即清理", text: "在 Windows 上，成员做完、被停或出错后，它启动的命令和后台服务会一起结束，不再留在后台占内存。", highlight: true },
  { title: "关对话停成员", text: "关闭对话或移除项目时，它派出的成员会一起停下，确认框会先写明有几个。", highlight: true },
  { title: "批量管成员", text: "团队设置里可以一次添加或删除多个成员，保存前能整批撤回。", highlight: true },
  { title: "批量设模型", text: "选中多个成员，一次改好模型、强度和速度，应用前能看到每个成员会怎么变。", highlight: true },
  { title: "团队更严谨", text: "多人一起做的任务会多一名成员只照你的原话写测试，权限、删除、发送一类的改动一定有人复查。" },
  { title: "命令不干等", text: "成员运行命令时不再卡在等键盘输入上，单条命令最多跑五分钟。" },
];
