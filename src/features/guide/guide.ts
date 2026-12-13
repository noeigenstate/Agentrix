// What the usage guide and the About page list for this release; the guide opens on it after an update.
// Each note is a short title and one detail line, both with their English at the end of electron/locales/en.json.
// A beta may mark its additions with group: "new"; the list then shows them under their own heading and the rest under "earlier betas".
// The first beta of a version has nothing earlier to set apart, so it carries no group and shows one list; a stable release carries none either.
export const WHATS_NEW: { title: string; text: string; group?: "new"; highlight?: true }[] = [
  { title: "语音显卡加速", text: "新增本机显卡语音识别（支持 AMD / NVIDIA / Intel 和 Apple 芯片）与旗舰高精度模型，纯离线按需下载，无可用显卡时自动回退处理器。", group: "new", highlight: true },
  { title: "本地实时纠错", text: "设置里可开启本地小语言模型，结合当前项目文件名和自定义热词离线修正同音错字与编程术语，支持一键恢复原稿。", group: "new", highlight: true },
  { title: "听写更快更准", text: "说话停顿期间提前分段识别、裁掉首尾静音与按键声、修复开麦吞字并解除 30 秒截断，长句出字明显更快。", group: "new", highlight: true },
  { title: "停止即清队列", text: "按 Esc 或停止按钮时，排队等待的后续消息会退回为可重发或丢弃的未送达卡片，不再自动接着跑；点「立刻发」才只打断当前回复。" },
  { title: "卡住自动兜底", text: "取消回复 15 秒无响应或整轮长时间没有新动静时，会自动断开并回收卡住的后台进程；超过两分钟无动静也会温和提醒。" },
  { title: "队列与预览", text: "排队消息不再插到最新回复上方，发消息后自动滚到底部；点击不存在的图片路径时准确提示找不到图片，不再误报格式不对。" },
];
