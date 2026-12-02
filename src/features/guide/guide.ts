// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "重开不再滚屏", text: "继续一个项目时画面不会再自己一直往下滚，Antigravity 的历史消息也重新显示当初的发送时间。", highlight: true },
  { title: "概念画师角色", text: "角色库多了一位「概念画师」，借助 Codex 自带的画图能力边聊边出概念图，大图直接显示在群聊里。" },
  { title: "老项目免复认", text: "从历史里重新打开没改过的老项目，会直接沿用你上次确认过的模型分工，不再反复让你确认；左侧 Agent 页签在任何模式下都能找到「团队与模型」。" },
  { title: "安静化解冲突", text: "同一条项目记录被重复保存时，会留下原来那条，不再多出一堆备份文件，也不再弹出冲突提醒。" },
  { title: "@ 人数不限", text: "一条消息可以同时 @ 任意多位团队成员，不再最多只能选 3 位、多出的变灰。" },
  { title: "非 Git 项目可用", text: "不是 Git 仓库的普通文件夹项目，现在也能正常把任务派给角色，不会再全部启动失败。" },
  { title: "图片一点就删", text: "输入框里的图片点 × 就能移除，不再弹「请到终端里操作」；图片在点发送时才交给 Claude Code，与它的版本无关。" },
  { title: "交回直说结论", text: "测试、审查、安全和游戏测试交回时不再在群聊里贴一段代码，直接用直白文字写明结论、检查通过数和问题。" },
];
