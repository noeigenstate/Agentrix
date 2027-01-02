// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "左栏直接回答", text: "成员问你的问题和要你批准的命令，都在左栏最上面。别的项目的也在这里，不用切换项目就能回答。", highlight: true },
  { title: "谁在忙一眼看到", text: "右栏显示谁在做什么、做了多久，最下面始终是已用额度。模型和成员点「设置」就能改。", highlight: true },
  { title: "标题栏切换项目", text: "点标题栏上的项目名，就能看到所有项目和它们的状态，点一下就切过去。", highlight: true },
  { title: "换总指挥接着聊", text: "刚打开项目就换总指挥，原来的对话会交给新的总指挥，消息按顺序送到。原来的程序 20 秒没回应也不用等，随时可以停止。", highlight: true },
  { title: "草稿不会误发", text: "消息写到一半去删除或重命名文件，键盘会留在文件列表，按 Enter 不会再把草稿发出去。" },
  { title: "连点不会误批准", text: "刚出现或刚移动过的按钮，0.7 秒内点了不算，不会批准你还没看到的命令。" },
  { title: "改动列得全", text: "用两个岗位时，点开做完的任务，也能看到工程经理自己改的文件；可能没列全时会写明。" },
  { title: "记录更可靠", text: "项目记录被占用时，成员的步骤和结果会先保留，稍后补上。" },
  { title: "长对话不再跳动", text: "往上翻、加载更早的消息时，正在看的那一行不会动。" },
  { title: "窄窗口更好用", text: "文件名不再消失，待批准的事一直看得到，按 Tab 不会选中被挡住的按钮。" },
];
