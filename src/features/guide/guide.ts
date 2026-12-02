// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "重开不再滚屏", text: "继续一个项目时画面不会再自己一直往下滚，Antigravity 的历史消息也重新显示当初的发送时间。", highlight: true },
  { title: "回答各自成条", text: "同一个助手先后几次回答会分成几条消息，各带头像和时间，你的提问显示在对应回答的上面；重开项目时上方的历史也是这样。" },
  { title: "多人只发一条", text: "同时 @ 总指挥和别的角色时，对话里只有一条你的消息，上面带着全部对象；每个对象各收到一次、各自回答。" },
  { title: "需你拍板", text: "角色或总指挥需要你做决定时，会单独写一段以 @主人 开头的话并在对话里高亮，项目卡片和标题上显示「需要你决定」，你回复后就消失。" },
  { title: "窗格直接对话", text: "没有助手在运行的窗格不再显示「点一下这里，用 … 开始 / 只打开终端」，直接就是对话和输入框；发出第一条消息时按「团队与模型」的设置自动启动。" },
  { title: "重启整个项目", text: "项目菜单里的「重启当前终端」改为「重启当前项目」，一次重启这个项目的全部窗格：Claude Code、Codex 和 Antigravity 的对话重启后接着原来的继续，普通终端重开命令行；有角色在运行时会先问你。" },
  { title: "@ 人数不限", text: "一条消息可以同时 @ 任意多位团队成员，不再最多只能选 3 位、多出的变灰。" },
  { title: "图片一点就删", text: "输入框里的图片点 × 就能移除，不再弹「请到终端里操作」；图片在点发送时才交给 Claude Code，与它的版本无关。" },
  { title: "图片不再串条", text: "图片没能交给 Claude Code 时，它的路径不会再跟着你的下一条消息一起发出去。" },
  { title: "空闲更省资源", text: "没有事情在做时，界面不再定时整窗重画，后台也不再每秒空转检查；关掉的窗格和移除的项目不再占着内存，虚拟实验室用到时才加载。" },
  { title: "非 Git 项目可用", text: "不是 Git 仓库的普通文件夹项目，现在也能正常把任务派给角色，不会再全部启动失败。" },
  { title: "用量面板精简", text: "「运行方式与额度」里不再显示「本轮」「本次对话」两行，所有 CLI 都一样。" },
  { title: "概念画师角色", text: "角色库多了一位「概念画师」，借助 Codex 自带的画图能力边聊边出概念图，大图直接显示在群聊里。" },
  { title: "老项目免复认", text: "从历史里重新打开没改过的老项目，会直接沿用你上次确认过的模型分工，不再反复让你确认；左侧 Agent 页签在任何模式下都能找到「团队与模型」。" },
  { title: "交回直说结论", text: "测试、审查、安全和游戏测试交回时不再在群聊里贴一段代码，直接用直白文字写明结论、检查通过数和问题。" },
  { title: "说明跟上产品", text: "操作教程、空状态提示和「返回对话」页签（原「返回终端」）都按现在的样子重写，三种 CLI 都会列出；早已不起作用的玻璃材质设置也去掉了。" },
  { title: "安静化解冲突", text: "同一条项目记录被重复保存时，会留下原来那条，不再多出一堆备份文件，也不再弹出冲突提醒。" },
];
