// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "记录更准", text: "你发的话在收到时就记下，不用等这一轮结束。重启后从会话里补记、无法确认是谁发的输入会标成“发送者未证实”，不再记成系统通知。", group: "new" },
  { title: "不再重复", text: "同一轮对话不会既按实时又按旧档各记一份，已有的重复在升级时合并。", group: "new" },
  { title: "任务状态", text: "同一个任务不能同时开两次，上游任务没交回时依赖它的任务不会开工，角色进程意外中断后任务不再一直显示进行中。", group: "new" },
  { title: "结果复用", text: "只有确实在当前代码上跑过的检查结果才算可以免重跑，推断出来的结果只供参考。", group: "new" },
  { title: "记录步骤", text: "阅读视图里，查任务、搜记录、登记缺陷这些步骤也改成直白的说法，终端模式和原生模式一样。", group: "new" },
  { title: "改动历史", text: "旧开发记录里的改动文件清单已补进项目记录，文件的改动历史可以翻页。", group: "new" },
  { title: "协作记忆", text: "每个项目有一份共用的开发记录，任务、改动、检查结果和缺陷都记在里面，角色开工时自动拿到和自己任务有关的部分。", highlight: true },
  { title: "不重复测", text: "角色跑过的检查会连同当时的代码状态一起记下，代码没变时，后面的角色直接看结果，不用再跑一遍。" },
  { title: "保护修复", text: "修好的缺陷带一条保护检查，后来的改动让它失败时，那个任务会自动退回返工。" },
  { title: "角色进展", text: "阅读视图里，总指挥调用角色的步骤改成直白的说法，例如「后端 已开始：修复登录」「等待 前端 完成」。" },
  { title: "交接更短", text: "新会话开工前读到的近期工作摘要更短，更早的细节可以按需查询。" },
  { title: "新项目", text: "在还没有历史的项目里发第一条消息，不再出现一次读取失败。" },
];
