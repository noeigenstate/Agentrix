// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "套餐直接用", text: "没有保存 API key 时，Claude 在 Agentrix 应用界面里直接用 Claude Code 自己的登录（Pro/Max 套餐）运行。", highlight: true },
  { title: "不再转终端", text: "Claude 只在 Agentrix 应用界面里运行，额度用完或出错时不再转到终端，而是直接说明原因。", highlight: true },
  { title: "终端原样", text: "在你自己的终端里输入 claude、codex 或 agy，会原样运行对应的命令行，不再被转进 Agentrix 应用界面。", highlight: true },
  { title: "终端打开项目", text: "在终端输入 agentrix，会把当前目录作为项目在 Agentrix 中打开；也可以写 agentrix 加文件夹路径。", highlight: true },
  { title: "角色统一运行", text: "Claude 角色和整理记忆都通过 Agentrix 运行，不再另外启动命令行；远程（SSH）项目暂时不能派 Claude 角色。", highlight: true },
  { title: "柔和的界面", text: "界面换成柔和有层次的样式：面板轻轻浮起，字号和粗细分出主次，标签和按钮用浅底色代替边框。", highlight: true },
  { title: "交回不挡字", text: "角色交回的内容送进总指挥的终端后会自己提交，不再留在输入框里挡住你要发的话。", highlight: true },
  { title: "Codex 余额可用", text: "Codex 套餐额度用完但账户还有余额时，角色照常在线干活，不再被标成额度用完或离线。", highlight: true },
  { title: "只读角色能联网", text: "只看不改的 GPT 角色现在可以联网查资料。", highlight: true },
  { title: "总指挥不乱换", text: "路由里设好的总指挥模型启动不了时会直接告诉你，不再悄悄换成别的模型。", highlight: true },
  { title: "额度自己读", text: "Claude 的额度只用 Agentrix 自己读到的数，不再读其他软件留下的文件，装没装那些软件都一样。", highlight: true },
  { title: "角色随叫随到", text: "离线的角色被 @ 时会留言等它上线并可撤回；直接叫起来的角色按自己的权限干活，别人正在改文件时自动排队；角色可以叫醒空闲的同事问问题；不开指挥模式也能 @ 角色。", highlight: true },
  { title: "结果不丢", text: "应用重启后仍能读到角色的结果，还在干活的角色会继续交回，被打断的会写明“应用重启时中断”；角色交回的原文直接送到总指挥的对话里。", highlight: true },
  { title: "汇报更干脆", text: "角色的汇报改成一句结论加几条要点，群聊里不再有层层缩进的圆点；通过和失败的数量数字在前，长汇报默认收起，截图显示成缩略图。", highlight: true },
  { title: "给角色发图", text: "在群聊里附上图片并 @ 任意角色，图片会随消息送到它那里，不再只能发给总指挥；发不出去时文字、图片和收件人都留在输入框里，历史消息也会写明每个角色收没收到。", highlight: true },
  { title: "界面修正", text: "@ 成员名单恢复成图标在左、名字紧跟其后；卡死的成员会把原因完整写出来；报错提示挪到输入框上方，不再挡住输入框和发送按钮。", highlight: true },
  { title: "按键记忆", text: "总指挥和角色把要记住的事按一个读得懂的键存进项目记忆，每次新对话开头带一张“键加一句话”的目录，需要时按键取回全文和你的原话；群聊里只显示一行“已记住”，不再弹出文件卡片。", highlight: true },
  { title: "卡死看得见", text: "成员头像右下角只留一个状态点：在线绿、干活蓝、等你确认黄、卡死或出错红，离线显示时钟；点红色的成员可以结束这次任务、结束后让它接着做，或再等等。", highlight: true },
  { title: "直接叫角色", text: "在群聊里 @ 一个已经做完的角色，会接着它上次的对话把它叫起来，不再退回“未送达”；模型拒答或出错的任务也会正常结束，不再一直显示在干活。", highlight: true },
  { title: "Codex 极速档", text: "模型路由里，支持极速的 GPT 型号现在有“关 / 快速 / 极速”三档可选，总指挥和派出去的角色都会按所选的档运行；被拒绝时会自动退到快速或普通并提示你。" },
  { title: "断线自动接回", text: "Antigravity 原生对话断开后会回到原来那段对话继续，不再提示需要开新会话；如果接上后模型变了，会提醒你。", highlight: true },
  { title: "建角色更简单", text: "新建角色只要写一段话说明它做什么，再从“只看不改”“可改指定范围”“可改全部”三档权限里选一档。", highlight: true },
  { title: "结果马上送到", text: "角色做完或线上检查跑完，即使总指挥正忙也会马上告诉它；角色的结果随时都能重新打开，不会再显示成一直“正在启动”的旧任务。" },
  { title: "状态如实显示", text: "角色没交回结果就停下时会标成“没交回结果”并附上它最后说的话，被停止或改派的任务会写明是谁停的、改成了什么，任务全部结束后总览卡片也不再停在“正在处理”。" },
  { title: "记忆自动整理", text: "后台的记忆整理现在真的会运行，记忆模型每天最多整理一次，合并重复的内容、撤下过期的条目、改正过时的说法。" },
  { title: "记住你的要求", text: "记忆模型会在空闲时从对话里记下你的决定、要求和纠正，附上原话和出处，换了总指挥也不丢，发给模型前会先抹掉密钥、账号等敏感内容；这一版还没有设置界面，默认依次用 GPT-6.2 Sol、Gemini 4 Neon、Opus 5.5。" },
  { title: "群聊更清爽", text: "角色之间的内部问答改到成员窗口里查看；翻看历史消息时汇报按正常宽度显示、不再出现大片空白，表格也不再把短词拆成两行。" },
  { title: "派活更省事", text: "派活时会自动放行和改动直接相关的测试文件，角色开工时的回执也会如实说明所用模型有没有确认生效。" },
];
