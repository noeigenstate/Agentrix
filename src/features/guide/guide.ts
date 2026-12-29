// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "退出不留尾巴", text: "在 Windows 上退出软件、关闭对话或成员做完后，它们启动的命令和后台服务会一起结束，不再占内存。", highlight: true },
  { title: "对话里建角色", text: "直接告诉总指挥想要什么角色，它就能新建、修改或停用；没有你的话不会改，给出完全权限前一定先问你，改动可以撤销。", highlight: true },
  { title: "团队设置新样子", text: "团队和模型的设置重新排过，更好找；可以一次添加、删除或修改多个成员。", highlight: true },
  { title: "草稿不会丢", text: "写了一半的消息，关闭或更新软件后还在；按 ↑ 找回的历史里也只有你自己写的话。", highlight: true },
  { title: "长对话更流畅", text: "对话再长，回复边写边显示时也更顺，占用的处理器明显更少。", highlight: true },
  { title: "停下前先问你", text: "还有成员在工作时，退出软件或开始新对话会先问你要不要停止他们。" },
  { title: "分工更清楚", text: "同一个角色有几个成员时，输入 @ 可以选发给哪一个；两个成员也不会同时改同一个文件。" },
  { title: "检查更可靠", text: "有风险的改动会让另一个成员检查，修好后用测试证明；会丢数据的问题再少见也会修。" },
  { title: "小卡片看结果", text: "成员的回答直接显示在小卡片上，没做成的成员会标出来，等你确认的一步也会写明。" },
  { title: "后台更省", text: "在 Windows 上收进托盘后几乎不占处理器；Antigravity 不断变大的日志会自动清空，对话不受影响。" },
  { title: "保存更安全", text: "特殊编码的文件不会再被存坏；只改大小写的文件夹可以重命名，更多文件链接能点开。" },
];
