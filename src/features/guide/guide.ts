// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "长回复更顺", text: "长回复输出时不再闪回纯文本，切到源码和“已复制”的状态在继续输出时保留，带美元符号的命令不再被当成公式。", highlight: true },
  { title: "翻历史不跳", text: "往上翻更早的对话时不再丢页或突然跳走，晚到的图片不会把内容顶开，按翻页键也不会被拉回底部。" },
  { title: "草稿不再丢", text: "卡片在后台时被拒收的消息会回到未发送草稿，新建对话或断线重连后也还在；拒收原因只显示一次。" },
  { title: "排队消息更准", text: "相同文字的排队消息不会被误删，也不会提前提示完成；只发图片的排队消息不再一直卡在队列里。" },
  { title: "超大消息可读", text: "超过 1MB 的超长消息保留开头并注明其余已省略，不再整条消失，带大图的对话也不会让读取卡住。" },
  { title: "后台更省资源", text: "切到后台的对话停止计时和刷新，切回时立刻补齐；很长的对话在输出时也保持流畅。" },
  { title: "界面更整齐", text: "运行超过一分钟的计时显示成分秒，设置说明不再末行只剩两个字，团队卡片更紧凑，小流程图不用在框里滚动。" },
  { title: "成员状态清楚", text: "卡住的成员显示卡了几分钟，总指挥显示待命和所用模型，“再等等”改成按钮，@ 名单里能看到每位成员的状态。" },
  { title: "停止恢复更稳", text: "停止会一并取消正在启动的回合，Claude 回合中途断线会明确提示已断开，成员的交回和检查结果在中断后能正确恢复。" },
];
