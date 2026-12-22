// Chinese words for the dispatcher reason codes (C-1), one phrase per code. The window picks the phrase by code and fills its {param}
// placeholders from the reason; English comes from electron/locales/en.json by the same phrase. Plain strings, so the
// main process never builds a sentence. Keep this table equal to electron/shared/reasons/dispatch.cjs.
export const dispatchWords: Record<string, string> = {
  'dispatch.duplicate_run': '派发任务已注册，已拒绝重复注册',
  'dispatch.bootstrap_missing': '负责启动角色的程序找不到启动文件',
  'dispatch.bootstrap_invalid': '负责启动角色的程序用不了它的启动文件',
  'dispatch.pipe_unreachable': '负责启动角色的程序连不上 Agentrix',
  'dispatch.pipe_timeout': '负责启动角色的程序连接 Agentrix 超时',
  'dispatch.session_mismatch': '派发事件来自另一个会话，已拒绝',
  'dispatch.project_mismatch': '派发事件不属于这个项目，已拒绝',
  'dispatch.invalid_event': '收到格式不对的派发事件，已拒绝',
  'dispatch.oversize_event': '收到过大的派发事件，已拒绝',
  'dispatch.unknown_run': '收到未登记的派发运行的事件，已拒绝',
  'dispatch.late_after_end': '收到运行结束之后的派发事件，已拒绝',
  'dispatch.gap_recovered': '漏掉的派发事件已从记录里补齐',
  'dispatch.outbox_unreadable': '无法读取派发记录',
  'dispatch.control_timeout': '和角色的连接超时了',
  'dispatch.control_unbound': '这个连接找不到对应的团队或任务',
  'dispatch.control_disconnected': '和角色的连接已断开',
  'dispatch.helper_gone': '负责启动角色的程序已经退出',
  'dispatch.intercept_unsupported': '没有按成员任务运行：不支持选项 {option}，可以改用：{equivalent}',
  'dispatch.intercept_nested': '成员任务里不能再直接启动模型，请向总指挥申请',
  'dispatch.delegation_refused': '成员任务请求被拒绝（规则：{rule}）',
  'dispatch.delegation_waiting_lead': '成员任务请求在等总指挥批准',
  'dispatch.parent_ended': '上级任务已结束，成员任务随之停止',
};
