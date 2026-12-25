// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "闲着就省资源", text: "对话闲置 15 分钟会自动释放占用的进程和内存，点开或发消息时接着原来的内容继续。", highlight: true },
  { title: "多成员更省电脑", text: "几个成员一起干活时，后台占用的处理器少了一半以上，成员启动也更快。" },
  { title: "选什么就跑什么", text: "成员和总指挥都按你选的模型、思考深度和速度运行，跑不了会停下说明原因，不再悄悄换成别的模型。" },
  { title: "Ultracode 生效", text: "关掉总指挥模式后，选好的 Ultracode 会真正用上；总指挥模式里会说明为什么没有启用。" },
  { title: "草稿刷新也在", text: "页面刷新后，没发出去的文字、图片和引用都会回来，正在发送的消息也不会丢。" },
  { title: "等你回答会显示", text: "总指挥有问题或权限要你确认时，项目卡片会写明需要你决定。" },
  { title: "团队保存不受阻", text: "某个角色暂时跑不了，也不影响保存其他角色的改动，提示会写明是哪个角色。" },
  { title: "提示不挡按钮", text: "模型不一致的提示单独占一行，不再盖住按钮；对话重新启动失败时会写明原因。" },
];
