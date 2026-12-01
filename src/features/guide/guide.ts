// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "AI 团队群聊", text: "总指挥和所有角色在同一个群聊里发言，在输入框任意位置输入 @ 选中角色就能直接派活或提问，总指挥派活时也在群里 @ 角色交代任务。", highlight: true },
  { title: "成员目录", text: "展开项目后左栏像聊天软件一样置顶项目群聊、列出总指挥和全部成员，一眼看清谁在等你确认、谁在干活；顶栏只留「总览 / 工作台」。" },
  { title: "自由配团队", text: "「团队与模型」改为深色三层树状图，团队阵容和每个角色用的 Claude、Codex 或 Antigravity 模型都由你挑选，还能照模板新建自己的角色。" },
  { title: "秒开长对话", text: "打开项目先显示最近两屏对话，滚到顶部时更早的历史会无缝接上，再长的对话也能马上打开。" },
  { title: "排版与生图", text: "角色的交回、提问和彼此的问答按 Markdown 显示标题、列表和代码，角色生成的图片直接出现在对话里，点击可放大。" },
  { title: "终端发图", text: "给走 Claude 终端订阅模式的角色附截图会直接送达，角色运行中带图追问也可以。" },
  { title: "静默盯 CI", text: "等待 GitHub 上的 CI 跑完改在后台安静进行，结束后总指挥只汇报一次，不再隔几分钟刷屏。" },
  { title: "直给结果", text: "角色交回不再堆砌样板标题、思考过程和改动文件清单，完整说出结果与验证情况，承接任务那行只留一句话和运行时间。" },
  { title: "远程浏览", text: "SSH 项目点左栏的文件夹按钮会打开远程文件窗口，可以逐层浏览并下载到本机。" },
  { title: "无缝交接", text: "把总指挥换成另一款 CLI 的模型后，这一轮结束新总指挥就接手，在跑的角色、任务板和你最近的原话都会完整交过去。" },
];
