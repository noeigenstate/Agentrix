// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "自动更新", text: "在「更新与关于」里打开后，新版本会在软件空闲时自动装好并重新打开，最后在工作的对话会接着做。默认关闭。", highlight: true },
  { title: "新名字", text: "软件改名为 Kapelo，原名 Agentrix。项目、对话和设置都会保留，终端里的 agentrix 命令照常使用。" },
  { title: "不再丢字", text: "对话还在启动时打的字会留在输入框里；项目列表一时读不出来时，草稿和团队设置也不会再被清掉。" },
  { title: "重开更清爽", text: "重新打开后，成员不再显示以前的出错；关软件时被打断的任务显示为“已中断”，长命令保持收起。" },
  { title: "团队更好上手", text: "加入第一个成员就会打开指挥家模式；保存按钮统一叫「保存」，关闭时可以直接保存。" },
  { title: "界面更舒展", text: "右侧面板两边留白更宽；项目卡片可以从菜单里前移、后移；清除 API 密钥前会先确认。" },
  { title: "删得干净", text: "移除项目时，它的 Antigravity 对话会一起永久删除；有这样的对话时会先问你。" },
  { title: "移除实验室", text: "虚拟实验室已移除。以前的实验结果留在数据文件夹的 lab 子文件夹里，不需要时可以自己删除。" },
];
