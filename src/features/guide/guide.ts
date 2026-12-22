// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "汇报一眼看懂", text: "汇报卡片的大字只显示一句简短结论，细节用正常字号放在下面。", group: "new", highlight: true },
  { title: "角色卡更紧凑", text: "团队里的角色卡去掉了中间的空隙，权限和强度不再单独占行，一屏能看到更多成员。", group: "new" },
  { title: "切换停止更稳", text: "会话切走再切回能继续用，切换途中点停止后不会再自己重新启动。", group: "new" },
  { title: "历史接得上", text: "Codex 往前翻的位置失效时会自动接上，新消息不会插进旧对话，加载失败也不再反复重试。", group: "new" },
  { title: "长输出更稳", text: "很长的回复结束时不再丢掉开头，命令大量输出时画面更流畅。", group: "new" },
  { title: "密钥会遮住", text: "已保存的 Anthropic 密钥出现在 Claude 会话的回复或命令输出里时会被遮住。", group: "new" },
  { title: "语音更可靠", text: "第一次点语音后马上切到后台不会再开始录音，中途取消也不影响下一段。", group: "new" },
  { title: "备份与更新", text: "旧版本的记忆备份也能恢复，后台备份失败会提示，更新安装没启动成功时可以再试。", group: "new" },
  { title: "文字更好懂", text: "设置、成员和会话里的英文与术语改成了日常说法。", group: "new" },
  { title: "发消息不跳动", text: "跟在对话底部发消息和收到首条回复时画面不再突然上跳，超长消息的省略提示在英文界面也会显示为英文。" },
  { title: "查找与切换更顺", text: "代码编辑器的页内查找、超大改动对比、切换设置分类和多个项目并排工作时明显减少卡顿，后台多角色并发时主界面响应更轻快。" },
  { title: "团队状态更准", text: "成员持续工作超过 30 分钟不会被误切断，主动停止不再亮红点盖过仍在运行的副本，失败原因改用易懂的文字说明。" },
  { title: "界面对比更清", text: "代码对比的行号在深浅主题下都更清晰，长项目名不再把分支标签挤成省略号，窄窗口下的语音设置、模型弹窗与成员右键菜单不再截断或重复。" },
  { title: "焦点与提示更稳", text: "切进文件编辑器会正确释放终端焦点，关过一次权限提示不会屏蔽后续新提示，额度与启动状态不再被晚到的旧数据覆盖，拖拽异常也不会卡住布局。" },
  { title: "长回复更顺", text: "长回复输出时不再闪回纯文本，切到源码和“已复制”的状态在继续输出时保留，带美元符号的命令不再被当成公式。" },
  { title: "翻历史不跳", text: "往上翻更早的对话时不再丢页或突然跳走，晚到的图片不会把内容顶开，按翻页键也不会被拉回底部。" },
  { title: "草稿不再丢", text: "卡片在后台时被拒收的消息会回到未发送草稿，新建对话或断线重连后也还在；拒收原因只显示一次。" },
  { title: "排队消息更准", text: "相同文字的排队消息不会被误删，也不会提前提示完成；只发图片的排队消息不再一直卡在队列里。" },
  { title: "超大消息可读", text: "超过 1MB 的超长消息保留开头并注明其余已省略，不再整条消失，带大图的对话也不会让读取卡住。" },
  { title: "后台更省资源", text: "切到后台的对话停止计时和刷新，切回时立刻补齐；很长的对话在输出时也保持流畅。" },
  { title: "界面更整齐", text: "运行超过一分钟的计时显示成分秒，设置说明不再末行只剩两个字，团队卡片更紧凑，小流程图不用在框里滚动。" },
  { title: "成员状态清楚", text: "卡住的成员显示卡了几分钟，总指挥显示待命和所用模型，“再等等”改成按钮，@ 名单里能看到每位成员的状态。" },
  { title: "停止恢复更稳", text: "停止会一并取消正在启动的回合，Claude 回合中途断线会明确提示已断开，成员的交回和检查结果在中断后能正确恢复。" },
];
