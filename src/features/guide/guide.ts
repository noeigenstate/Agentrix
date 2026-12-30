// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "斜杠命令更精简", text: "输入“/”时只列出常用的几条命令和项目自己的技能，说明用界面语言。其他命令完整输入后照样能用。", highlight: true },
  { title: "刷新后新模型还在", text: "Claude Code 或 Codex 更新后，刷新模型列表会询问已安装的版本，新模型不再变成“不在最新列表”。" },
  { title: "退出前会先问", text: "团队与模型里有未保存的修改时，退出软件或安装更新会先问一次。" },
  { title: "给成员的消息自动核对", text: "可能已送达成员的消息，重启后会自动核对：已收到的从未发送里消失，被拒绝的会写明原因。" },
  { title: "给总指挥的通知不丢", text: "总指挥的程序中断时，还没读到的测试结果和提醒会在恢复后再告诉它一次。" },
  { title: "语音进对的输入框", text: "小卡片里有多个终端时，菜单里的语音输入会写进卡片正在显示的输入框。" },
  { title: "视频声音说明更准", text: "只有音乐、没有人说话的视频不再显示“没有声音”。" },
];
