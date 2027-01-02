# tidewell

海岸监测井的外业笔记本，和它们要同步的办公室中枢。纯 Node（20 以上），没有依赖。

外业人员带着平板在井边记读数：水位、盐度、水温、采样前抽掉的水。大多数井没有信号，所以笔记本先记在本机，有网时再与中枢交换。中枢把所有改动记进一份日志，由日志得出读数表和每口井每天的日报，并把改动转给其他笔记本。

- `src/` 程序，入口是 `src/index.js`；`bin/tidewell.js` 是命令行
- `docs/` 各部分的约定：先看 `overview.md`
- `sim/` 一个周末的模拟：`npm run sim -- --seeds 50`
- `incidents/` 现场送回来的三份日志
- `test/` 测试

```sh
npm test
node sim/run.js --seed 7 --trace
node bin/tidewell.js help
```
