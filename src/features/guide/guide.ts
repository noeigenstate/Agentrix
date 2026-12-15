// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "对话区随窗口变宽", text: "窗口最大化或拉宽后，对话文字栏和输入框会跟着变宽，不再在两侧留下大片空白。", group: "new", highlight: true },
  { title: "空闲更省资源", text: "没人操作时文件面板会逐步放慢刷新，窗口隐藏时暂停读取额度，后台不再反复读写同一批文件。", group: "new", highlight: true },
  { title: "长对话更省内存", text: "关掉的终端会释放它的整段会话内容，长回答输出时不再累积中间版本，长时间使用内存不再持续上涨。", group: "new" },
  { title: "关闭不留残余", text: "退出应用、关闭窗格或切换模式时，助手进程、远程连接和正在跑的自动检查会一并结束，不再残留在后台。", group: "new" },
  { title: "退出与更新不卡", text: "窗口异常重载后，退出应用或安装更新不再白等 60 秒；退出时会先等会话收尾，再保存终端恢复数据。", group: "new" },
  { title: "等你决定会闪", text: "有事项等你决定时，任务栏图标会闪烁提醒，之前这个提醒一直没有生效。", group: "new" },
  { title: "留言不再误报", text: "关掉窗格或移除项目后，发给离线角色的待送留言会随之清掉，不再每隔几秒弹出一次报错。", group: "new" },
  { title: "切模型即时生效", text: "Claude 会话刚启动时切换模型或思考强度，会等准备好后真正生效，不再出现界面已切换而实际没变。", group: "new" },
  { title: "语音不占显存", text: "本地语音模型不会再被重复启动，识别卡住后会自动释放，不再长期占着显存。", group: "new" },
  { title: "实验室首次可跑", text: "新环境第一次运行开源题库或终端基准实验不再直接失败，超过 30 秒的大文件下载也不再被中断。", group: "new" },
  { title: "单角色单任务与即时补派", text: "每个角色同一时间只执行一个任务，避免同席位排队卡顿；任意角色完工后约 1.5 秒即唤醒总指挥，及时把后续任务派给空闲角色。" },
  { title: "一键派遣同角色", text: "团队与角色库卡片去掉「复制后自定义」和「复制并替换」，改为一键「派遣同角色」，直接生成带序号的同类副本用于多路并行。" },
  { title: "大项目防卡死", text: "子角色启动不再全量扫描超大文件或项目记忆库，大项目并发启动不再卡死 60 秒，并附带分阶段启动日志方便排错。" },
  { title: "子角色防卡死", text: "修复子角色启动卡在未确认不结束、并发注册超时及 Windows 路径大小写问题，并将助手报错日志脱敏带回便于排错。" },
  { title: "交互更灵动", text: "发送气泡、新回复、审批卡片、弹窗菜单和按钮按压补齐克制流畅的动态效果，翻看历史保持静止，关闭动画时全部停止。" },
  { title: "汇报更精简", text: "总指挥收尾汇报只说一次用户可见的变化，省去重复概述和已报过的测试过程，直接给结论和入口。" },
  { title: "阅读更易扫读", text: "长回复列宽收窄并拉开标题、段落和列表层级，行内代码视觉更柔和，长链接自动换行不撑破排版。" },
  { title: "汇报先看重点", text: "总指挥的进度和收尾汇报优先交代状态、问题与操作入口，减少大段加粗和裸长网址，细节放在最后。" },
  { title: "新会话即清屏", text: "点击开始新会话或运行 /new、/clear 后立即清空屏幕上的旧对话与角色卡片，同会话内切换总指挥仍保持连续。" },
  { title: "移除桌面通知", text: "不再弹出系统桌面通知和提示音，设置里的「提醒」分类随之去掉；做完后卡片照常亮起白色呼吸光。" },
  { title: "语音显卡加速", text: "新增本机显卡语音识别（支持 AMD / NVIDIA / Intel 和 Apple 芯片）与旗舰高精度模型，纯离线按需下载，无可用显卡时自动回退处理器。" },
  { title: "本地实时纠错", text: "设置里可开启本地小语言模型，结合当前项目文件名和自定义热词离线修正同音错字与编程术语，支持一键恢复原稿。" },
  { title: "听写更快更准", text: "说话停顿期间提前分段识别、裁掉首尾静音与按键声、修复开麦吞字并解除 30 秒截断，长句出字明显更快。" },
  { title: "停止即清队列", text: "按 Esc 或停止按钮时，排队等待的后续消息会退回为可重发或丢弃的未送达卡片，不再自动接着跑；点「立刻发」才只打断当前回复。" },
  { title: "卡住自动兜底", text: "取消回复 15 秒无响应或整轮长时间没有新动静时，会自动断开并回收卡住的后台进程；超过两分钟无动静也会温和提醒。" },
  { title: "队列与预览", text: "排队消息不再插到最新回复上方，发消息后自动滚到底部；点击不存在的图片路径时准确提示找不到图片，不再误报格式不对。" },
];
