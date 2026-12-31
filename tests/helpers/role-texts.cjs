'use strict';

// What 1.7.5-beta.21 changed in the shipped role texts, newest first: today's words and the ones before them.
const CHANGED = [
  ['命令只用来读取或搜索项目；不运行构建、测试、安装、启动或会改动任何东西的命令。', '不要运行命令。'],
  ['Use commands only to read or search the project; run none that build, test, install, start or change anything.', 'Do not run commands.'],
  ['- 不编写代码、不直接修改仓库文件\n', '- 不编写代码、不直接修改仓库文件、不执行终端命令\n'],
  ['- Do not edit files or write code\n', '- Do not edit files, write code, or execute terminal commands\n'],
  ['- 不修改前端代码、样式表或游戏引擎场景\n', '- 不修改前端代码、样式表或游戏引擎场景，不执行终端命令\n'],
  ['- Do not edit UI code, stylesheets, or scenes\n', '- Do not edit UI code, stylesheets, or scenes, or run commands\n'],
];

// The definition as 1.7.5-beta.20 shipped it, to rebuild the still older texts from.
function beforeReadingCommands(definition) {
  return { ...definition, description: CHANGED.reduce((text, [now, before]) => text.replace(now, before), definition.description) };
}

module.exports = { beforeReadingCommands };
