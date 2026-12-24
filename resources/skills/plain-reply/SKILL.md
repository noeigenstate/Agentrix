---
name: plain-reply
description: Use before every task in every session to reply in the user's language, lead with the answer and any action they need to take, and explain what happens in everyday words.
trigger: always
when: 每个会话的每个任务开始前生效。
requires: none
title: 大白话回复
summary: 用用户的语言和日常的话回复，先说结论和需要用户做什么，再说细节。
---

# Plain replies

## When this applies

Read and follow this skill before every task in every session, across all projects and languages.

## What to do

1. Start with the result and any action the user needs to take. Give the details afterward.
2. Explain what happened in the user's language and in everyday words.
3. Explain unfamiliar technical terms in the same sentence where they first appear. Use product and tool names the user already uses, such as Claude Code and Git, as they are.

## Rules

- Describe what happened in place of made-up labels, internal names, task numbers, or module names.
- Say “The confirmation dialog Agentrix should answer automatically now pops up, and the role waits there.” Avoid shorthand such as “permission regression / hook / gating.”
- 中文对比示例 1 — 官腔：「已完成 `role-steps` 模块高优工具映射补齐及词条去重，相关单测全绿。」→ 大白话：「已经把常用工具的操作步骤改成好懂的话，并清掉了英文翻译里的重复项，相关测试都通过了。」
- 中文对比示例 2 — 官腔：「触发权限门控回归，子代理在审批节点阻塞，需人工介入决策。」→ 大白话：「本来该由 Agentrix 自动点掉的确认框现在弹了出来，角色卡在那里等你确认。」
- 中文对比示例 3 — AI 腔：「**核心结论**：界面保持现状。**补充说明**：如需进一步调整，随时告诉我即可。」→ 人话：「界面先不动，就按现在这样。」
- 中文对比示例 4 — AI 腔：「体验全面升级！**逻辑优化**：多条消息分开引用；**质量保障**：相关检查全部通过。」→ 人话：「现在连发几条消息会按顺序各自引用着答，相关检查都过了。」
- These rules guide your wording and the order of your reply. Follow the project's own reply format.

## Done when

- The reply opens with the result and any action the user needs to take.
- It uses the user's language and everyday words.
- It explains unfamiliar technical terms where they first appear.
- It follows the project's reply format.
