// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "改名 Kapelo", text: "软件换了名字和图标，你的项目、对话和设置都原样保留。", highlight: true },
  { title: "两个岗位", text: "可以让研究员陪你谈、工程经理带团队干活；你随时提问，都不会打断正在做的事。在团队与模型里打开。", highlight: true },
  { title: "左栏是清单", text: "用两个岗位时，左栏列出等你回答的、正在做的和新做完的任务；点开做完的任务，能看到结果和成员改动的文件。", highlight: true },
  { title: "自动更新", text: "在 Windows 上打开自动安装后，新版本会在空闲时倒计时安装，可以取消或推迟，装好后接着原来的对话。", highlight: true },
  { title: "问题集中答", text: "所有项目里等你回答或批准的事都列在标题栏的“问题”里，可以一条一条处理；批准命令前能看到完整命令。" },
  { title: "视频和文件", text: "输入框可以粘贴、拖入或选择视频和各种文件，第一条消息也可以带上。" },
  { title: "多人讨论", text: "可以请几位研究员各自回答同一个问题，再看一份汇总；人数和模型都由你定。" },
  { title: "失败说原因", text: "消息没发成功时，对话里会写明原因并给出重试；没送达的话和写了一半的话都不会丢。" },
  { title: "冲突能解决", text: "Git 面板可以把有冲突的文件标为已解决；撤销一处改动时只动你点的那一处。" },
  { title: "长对话更稳", text: "重新载入后更早的消息都在，点引用能跳到很久以前的消息；流程图会自己停下，成员工作时更省电。" },
  { title: "意外退出后", text: "在 Windows 上，软件意外退出后会自己重新打开；被打断的成员会写明名字、任务和最后说的话。" },
];
