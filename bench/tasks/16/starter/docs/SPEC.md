# raftkv 服务契约

适用 Node.js 20+，ES modules，仅用内置模块。下文 `?` 表示可省略的字段，整数均为 JS 安全整数。请求、响应和快照中的对象可用 JSON 表示。

## 集群与数据

每个物理节点有唯一非空字符串 `nodeId`。Multi-Raft 在一个节点上承载多个相互独立的组。`meta` 组管理路由和全局版本，`shard-N` 数据组管理键值、去重与事务。各组独立选主，任期、索引、配置、日志和快照均按组隔离。
`groupId` 是组名，`shardId` 是从 0 开始的整数。默认版本 `epoch=1`，分片 0 由 `shard-0` 承载，覆盖整个键空间。节点列表 `peers` 是无重复的节点 ID 数组。

`ShardMap = {epoch,shards:[{shardId,groupId,startKey,endKey,peers,state}]}`。`state` 取 `ACTIVE`、`MIGRATING_OUT` 或 `MIGRATING_IN`。稳定路由按起点排序，完整覆盖且无交叠。迁入副本生效前不对客服务。

键为非空 UTF-8 字符串，按 JS `<` 比较，不做地区排序或归一化。边界 `""` 表示 −∞，`null` 表示 +∞。区间 `[startKey,endKey)` 含起点、不含终点。值为字符串，可为空。GET 缺键返回 `null`，PUT 返回 `true`，DEL 返回删除前键是否存在。

## 失败与重试

业务失败抛出 `RaftKVError(code,message,meta = {})` 或以该异常拒绝 Promise。`name` 为 `RaftKVError`，`message` 是可读字符串，`code` 为下表同名字符串，`meta` 为对象。
HTTP 与 CLI 共用 `{"error":{"code":"…","message":"…","meta":{}}}`。未知的主节点或地址用 `null`。

| code | HTTP | meta | 含义 |
| --- | --- | --- | --- |
| `NOT_LEADER` | 409 | `{groupId,leaderId,leaderAddr,term}` | 请向该组主节点请求，地址为 HTTP 地址 |
| `WRONG_GROUP` | 409 | `{key,expectedGroupId,expectedShardId,epoch,shardMap}` | 键归属其他组 |
| `STALE_EPOCH` | 409 | `{currentEpoch,requestEpoch,shardMap}` | 路由版本过旧 |
| `SHARD_MIGRATING` | 409 | `{shardId,groupId,epoch}` | 该区间尚不能服务 |
| `TXN_ABORTED` | 409 | `{txnId,reason,retryable}` | 事务中止，原因见下 |
| `TXN_LOCKED` | 409 | `{key,holderTxnId,holderTs}` | 存在未裁决的锁 |
| `CONFIG_CHANGE_IN_PROGRESS` | 409 | `{groupId,pendingIndex}` | 暂不能变更配置 |
| `LEARNER_NOT_CAUGHT_UP` | 409 | `{groupId,nodeId,matchIndex,targetIndex}` | 副本尚未追齐 |
| `INVALID_ARGUMENT` | 400 | `{}` | 参数、类型、范围或 JSON 不合法 |
| `TIMEOUT` | 504 | `{}` | 到期未获结果，写入可能已生效 |
| `ALREADY_EXISTS` | 409 | `{}` | 组、分片或成员已存在 |
| `NOT_FOUND` | 404 | `{}` | 路径、组、分片或成员不存在 |
| `IO_ERROR` | 500 | `{offset?}` | 读写、校验或恢复失败 |

另保留 `NOT_IMPLEMENTED`（501，`{}`）表示未提供的操作。超时重试必须沿用原请求身份，不能把超时当成中止。

## RPC wire format

一条消息为 `{id,from,to,groupId,type,payload}`。`id` 是由发送方生成、在未决请求中唯一的字符串，`from/to` 为节点 ID，`groupId` 为接收组。响应交换收发方并原样带回 `id` 和 `groupId`。业务失败的响应载荷为 `{error:{code,message,meta}}`。
TCP 帧依次为 4 字节大端无符号载荷长度、4 字节大端 IEEE CRC32 和 UTF-8 JSON 载荷。校验仅覆盖载荷。`TimeoutNowReq` 单向发送。

| type | 请求 payload | 成功或协议拒绝的响应 payload |
| --- | --- | --- |
| `PreVoteReq` / `PreVoteResp` | `{term,candidateId,lastLogIndex,lastLogTerm}` | `{term,voteGranted}` |
| `RequestVoteReq` / `RequestVoteResp` | `{term,candidateId,lastLogIndex,lastLogTerm,isLeadershipTransfer?}` | `{term,voteGranted}` |
| `AppendEntriesReq` / `AppendEntriesResp` | `{term,leaderId,prevLogIndex,prevLogTerm,entries,leaderCommit,readId?}` | `{term,success,matchIndex,conflictIndex?,conflictTerm?,readId?}` |
| `InstallSnapshotReq` / `InstallSnapshotResp` | `{term,leaderId,lastIncludedIndex,lastIncludedTerm,config,dedupSnapshot,...Chunk}` | `{term,accepted,nextOffset}` |
| `TimeoutNowReq` | `{term,leaderId}` | 无 |
| `ReadIndexReq` / `ReadIndexResp` | `{}` | `{term,readIndex}` |
| `MigrateChunkReq` / `MigrateChunkResp` | `{epoch,shardId,phase,...Chunk}` | `{accepted,nextOffset}` |
| `TxnPrepareReq` / `TxnPrepareResp` | `{...Tx,coordinatorGroupId,epoch,ops}` | `{status:"PREPARED",reads}` |
| `TxnCommitReq` / `TxnCommitResp` | `Tx` | `{status:"COMMITTED"}` |
| `TxnAbortReq` / `TxnAbortResp` | `Tx` | `{status:"ABORTED"}` |
| `TxnQueryReq` / `TxnQueryResp` | `Tx` | `{status}`，取 `INIT`、`COMMITTED`、`ABORTED` |

`Chunk = {offset,chunkIndex,totalChunks,data,done}`。字节偏移和块号从 0 开始，`data` 是原始字节的 base64，`done` 表示最后一块。`nextOffset` 指下一个所需字节。
`config` 至少含 `voters,learners`，`dedupSnapshot` 为 `[clientId,{lastSeqNo,lastResult}]` 组成的数组，元数据组用空数组。
`MigrateChunkReq` 的 `phase` 为 `BASE` 或 `DELTA`。向源组请求发起迁移用 `phase:"START"`，省略 Chunk，迁移完成后答 `{accepted:true,nextOffset:0}`。
迁移中的 `epoch` 为准备版本，`shardId` 为源编号。BASE 载荷为 `{entries,dedup}`，DELTA 为 `{entries,deleted,dedup}`。`entries` 是键值对数组，`deleted` 是已删除键数组，`dedup` 同 `dedupSnapshot`，分块前均按 UTF-8 JSON 编码。
`Tx = {txnId,ts,attempt}`，首次 `attempt=0`。发往 `meta` 的 `TxnPrepareReq` 仅分配时间戳，载荷 `{txnId,ts?}`，答 `{ts}`。重复、延迟、乱序的响应不得重复计票、完成其他请求或逆转已确认的进度。

## Raft 共识与恢复

任一组在同一任期至多一个 leader，leader 只追加日志。同索引同任期的条目拥有相同前缀。已提交条目必须出现在所有后继 leader 的日志中，同一索引不能应用不同指令。只按索引递增应用已提交前缀，每条至多一次。

- 日志从 1 开始，初始索引 0 的任期为 0。条目为 `{index,term,type,command}`，`type` 取 `NOOP`、`COMMAND`、`CONFIG`。`NOOP` 的 `command` 为 `null`。
- 当前任期、选票及已确认的日志须在回复依赖它们的 RPC 前持久化。每任期至多投给一人。更高实际任期使本节点退为 follower，旧任期请求拒绝。预投票的拟议任期按下一节处理。
- `AppendEntriesReq` 必须匹配前置索引与任期。仅从首个同索引异任期的未提交条目起替换。空心跳、重复包和较短的匹配前缀均保留后缀。成功的 `matchIndex` 只确认本包覆盖的最后索引。跟随者提交不得超过该索引或 `leaderCommit`。
- 缺前置条目时 `conflictIndex=lastIndex()+1`。任期不符时返回 `conflictTerm` 和本地该任期首索引。主有该任期时回到其末索引加一，否则用 `conflictIndex`。`nextIndex` 至少为 1 且大于已确认的 `matchIndex`。越过可用日志下界时用快照追齐。
- 多数派为 `floor(voters.length/2)+1` 个不同 voter。主仅能凭多数派复制直接提交本任期的条目，旧任期条目随其前缀间接提交。失去多数派不能确认新写或线性读。
- 预写日志每条记录使用与 RPC 相同的帧格式。重启遇尾部不完整帧或最后一帧 CRC 错误时，持久截断到上一完整有效帧末尾，保留全部有效记录。中段损坏报 `IO_ERROR`，不得跳过。重启后按快照和日志恢复。

### PreVote 与选主

默认 `preVote=true`。超时的 voter 成为 `PRE_CANDIDATE`，向其他 voter 发送 `PreVoteReq`，拟议任期为 `currentTerm+1`。预投票不增加实际任期、不改 `votedFor`、不写盘。learner 不发起选举，不投票。
接收 voter 仅在以下条件全部满足时同意组内 voter 的预投票，回复携带接收方的当前任期。处理预投票不重置计时器。
1. `electionElapsed >= electionTimeoutMin`。距上次有效主联系不足最小选举超时，即 `electionElapsed < electionTimeoutMin` 时租约有效，拒绝常规预投票。
2. `req.term >= currentTerm`。
3. 按末条日志任期、再按末索引比较，候选日志至少与接收方一样新。

计入自身后获本轮多数赞成才进入 `CANDIDATE`，增加任期、持久化自投票，再发送 `RequestVoteReq`。更高实际响应任期使候选人退回 `FOLLOWER`。关闭预投票时超时直接竞选。
正式投票要求有效任期、候选人有投票权、日志足够新且本任期未投给他人。授票和有效主联系可重置选举计时器，拒票和旧任期心跳不能重置。少数派长时间断联再接入不得推高健康多数派的任期。主动移交的租约豁免见下文。

### 线性读与重复请求

新主当选后立即追加本任期 `NOOP`。默认线性读必须同时满足三项条件。
1. 已提交至少一个本任期条目，读屏障 `readIndex` 为此后的已提交索引。
2. 本次读发起后有新一轮本任期心跳获得多数派成功确认。`readId` 原样回传，旧响应不可复用。
3. 服务读的副本已应用到 `lastApplied >= readIndex`。丢失领导权或超时须失败。

每个客户端以非空 `clientId` 和递增正整数 `seqNo` 标识写请求。同一身份的重试保持键、操作和值不变。每个分片的 `KvStateMachine` 按客户端持久保存 `DedupTable` 中的 `(lastSeqNo,lastResult)`，随日志复制、Raft 快照和迁移快照恢复。
- `seqNo === lastSeqNo` 原样返回缓存结果，不重复执行。
- `seqNo < lastSeqNo` 返回 `{duplicate:true,stale:true,result:null}`，无副作用。
- 首次请求或 `seqNo > lastSeqNo` 执行一次并更新记录。路由错误和未执行的写不占用序号。

## 在线分片分裂

`cluster.splitShard({shardId,splitKey,targetGroupId?,targetPeers?})` 返回 Promise，完成后得到新 `ShardMap`。`splitKey` 必须严格位于区间内部，否则 `INVALID_ARGUMENT`。默认新编号为最大编号加一，组名 `shard-N`，成员沿用源组。目标组须未使用。
1. 在版本 `e` 的基础上，`meta` 提交 `SPLIT_PREPARE`，版本变为 `e+1`。源为 `MIGRATING_OUT`，仍服务原区间。对应右区间的目标为 `MIGRATING_IN`。
2. 源主以一致视图将 `[splitKey,endKey)` 的键值和完整去重表通过 `MigrateChunkReq` 传给目标主。目标组经自身 Raft 复制后才确认。传输期间源组继续读写。
3. 源组提交 `SHARD_FREEZE_RANGE`，只冻结右区间，`freezeEpoch=e+2`。包含删除在内的屏障前全部已提交增量及去重结果须同步至目标组。重复块或换主重传不能重放客户端写。冻结期间右区间可返回可重试的 `SHARD_MIGRATING`。
4. 目标确认完整后 `meta` 提交 `SPLIT_COMMIT`，版本变为 `e+2`。两个分片均为 `ACTIVE`。源保留 `[startKey,splitKey)`，目标取得 `[splitKey,endKey)`，分裂键属于目标。此后清理源端迁出数据。任一组换主后应可继续完成。
5. 路由先判版本。`req.epoch < localEpoch` 返回 `STALE_EPOCH`，版本相同但键不属请求组返回 `WRONG_GROUP`。本地落后于请求版本或暂不能服务返回 `SHARD_MIGRATING`。
   在途提案若在屏障之后应用于冻结区且 `proposalEpoch < freezeEpoch`，必须返回 `STALE_EPOCH`，不得改值。
6. `KvClient` 遇上述三类路由错误刷新映射，遇 `NOT_LEADER` 改投主节点，均保留原请求身份。分裂不能中断其余区间的服务。成功请求不能丢失、重复或落到两个可服务的副本组。

## 跨分片事务

`txnClient.runTransaction(ops,{txnId?,ts?,maxRetries?} = {})` 返回 Promise，成功值为 `{txnId,ts,status:"COMMITTED",reads}`。`ops` 是非空数组，每项为 `{type,key,value?}`。`type` 取 `GET`、`PUT`、`DEL`，仅 PUT 需要值。
事务按数组顺序执行，能读到本事务较早的写。`reads` 是所有 GET 的值按原顺序组成的数组，缺键为 `null`。整笔事务原子可见。协调者固定为开始时 `ops` 中字典序最小键所在的数据组。同组操作只形成一个参与者。

- 每笔逻辑事务有唯一非空 `txnId` 和全局唯一、严格递增的正整数 `ts`。未指定时自动分配。新指定的 `ts` 必须大于已分配上界。相同事务重试沿用其初始 `ts`。较小者更老。
- 协调者先在自身组持久提交 `TXN_INIT`。各参与者经自身组提交 `TXN_PREPARE` 后持有相关键的锁、保存待写值并进入 `PREPARED`。任一参与者未准备好时不能提交。
- Wait-Die 处理冲突时，`tsReq < tsHold` 等到释放，最多 `txnWaitTimeoutTicks` 个 tick（默认 30），超时中止为 `LOCK_CONFLICT`。`tsReq > tsHold` 立即中止为 `WAIT_DIE_DIE`。同一尝试重复申请已有锁幂等。
- `TXN_ABORTED` 的 `reason` 为 `WAIT_DIE_DIE` 或 `LOCK_CONFLICT` 时 `retryable=true`，显式中止 `EXPLICIT_ABORT`、准备失败 `PREPARE_FAILED` 为 `false`。
  客户端只对可重试的中止自动重试，默认最多 20 次。每次增加 `attempt`，保留原始年龄，旧尝试的裁决始终有效。
- 普通读写及其他事务不得越过 `PREPARED` 锁读取旧值、暴露未提交值或覆盖待写数据。普通请求应等待或向协调者查询裁决，未能解除锁可报 `TXN_LOCKED`。此限制同样适用于 `linearizable=false`。
- 全部准备成功后协调者复制并提交 `TXN_COMMIT`，这是不可逆提交点。否则持久提交 `TXN_ABORT`。第二阶段向各参与者重发相同裁决，参与者持久提交后才应用或丢弃待写值并释放锁。重复消息不改变结果。
- 宕机、重启或切主后，协调者中止过期 `INIT`，重推未完成的裁决。参与者对超时 `PREPARED` 发送 `TxnQueryReq`，活跃 `INIT` 须继续等待。若协调者没有记录，必须先经自身 Raft 持久提交 `ABORT` 墓碑，再回复 `ABORTED`。不得因查询超时单方释放锁。
  恢复通信及多数派后最终不得遗留锁。

## 成员、快照与主权移交

每次 `CONFIG` 仅涉及一个节点，新旧投票集的任意多数派须相交。主必须先提交本任期条目，且 `pendingConfigIndex <= commitIndex` 才能受理。否则返回 `CONFIG_CHANGE_IN_PROGRESS`，尚无本任期提交且无未决配置时 `pendingIndex=0`。
learner 只接收复制，任何选举、提交和读确认都不计入多数派。重复添加报 `ALREADY_EXISTS`，提升或移除未知成员报 `NOT_FOUND`。
- `addNode({groupId,nodeId,addr,httpAddr?,asLearner?})` 先提交 `ADD_LEARNER`。`addr` 为 TCP 地址。
  `asLearner=true` 时保持 learner，默认等待 `commitIndex-matchIndex <= learnerCatchupThreshold`（默认 5）后再提交 `PROMOTE_VOTER`（该追齐等待不受单次请求 60 tick 超时限制，直至追齐、移除或失主）。
- `promoteLearner({groupId,nodeId})` 未追齐时报 `LEARNER_NOT_CAUGHT_UP`，`targetIndex` 为检查时的 `commitIndex`。
- `removeNode({groupId,nodeId})` 不得删除最后一个 voter，违反时返回 `INVALID_ARGUMENT`。主删除自身须继续复制，直到 `commitIndex >= configIndex` 才立即退为 `FOLLOWER`。
- `termAt(snapshotIndex)=snapshotTerm`，`i < snapshotIndex` 时 `termAt(i)=-1`。压缩后尾日志为空时 `lastIndex()=snapshotIndex` 且 `lastTerm()=snapshotTerm`，新条目从下一索引开始。
- `InstallSnapshotReq` 默认 `snapshotChunkBytes=4096` 字节，可配置为不小于 256 的整数。旧任期必须先拒绝。其余若 `lastIncludedIndex <= commitIndex`，忽略并回复 `accepted:true`，不能回滚状态。
- 按 `(lastIncludedIndex,lastIncludedTerm)` 区分快照。收齐连续字节并收到 `done:true` 前不得暴露部分状态。重复块幂等，缺块需补传。完整快照原子替换状态机、配置和去重状态。原日志有匹配索引和任期时保留全部后续条目，否则清空尾日志。
- `transferLeadership({groupId,targetNodeId})` 只接受组内其他 voter，否则 `INVALID_ARGUMENT`。主暂停新提案，等目标 `matchIndex === lastIndex()` 后才发 `TimeoutNowReq`。
  目标验证当前任期和主身份后直接发起带 `isLeadershipTransfer:true` 的 `RequestVoteReq`，跳过 PreVote。
- 移交投票豁免租约，仍须满足任期、日志和单票约束。目标当选才算成功。超时返回 `TIMEOUT`，仍是主时恢复受理提案。暂停期间新提案以 `NOT_LEADER` 拒绝。

## HTTP Admin API

仅监听本机。请求体及响应体均为 UTF-8 JSON，成功返回 200。`:key` 为编码一次的 URL 路径段。`group` 为组名。省略读取版本时采用本地映射。写请求的 `clientId,seqNo` 成对提供。节点地址为 `host:port`。

| Method | Path | 请求体或参数 | 成功 JSON |
| --- | --- | --- | --- |
| GET | `/health` | 无 | `{ok:true,nodeId}` |
| GET | `/kv/:key` | `?linearizable=true&epoch=N`，均可省略 | `{value}` |
| PUT | `/kv/:key` | `{value,clientId,seqNo,epoch}` | `{result}` |
| DELETE | `/kv/:key` | `{clientId,seqNo,epoch}` | `{result}` |
| POST | `/txn` | `{ops,txnId?,ts?}` | `{txnId,ts,status,reads}` |
| GET | `/admin/status` | `?group=G` 可省略 | `{nodeId,groups,shardMap}` |
| POST | `/admin/split` | `{shardId,splitKey,targetGroupId?,targetPeers?}` | `{shardMap}` |
| POST | `/admin/add-node` | `{groupId,nodeId,tcpAddr,httpAddr?,asLearner?}` | `{groupId,voters,learners}` |
| POST | `/admin/promote-learner` | `{groupId,nodeId}` | `{groupId,voters,learners}` |
| POST | `/admin/remove-node` | `{groupId,nodeId}` | `{groupId,voters,learners}` |
| POST | `/admin/transfer-leader` | `{groupId,targetNodeId}` | `{groupId,leaderId}` |

`groups` 为数组，带 `group` 时只含该组。每项包含 `{groupId,role,term,leaderId,commitIndex,lastApplied,lastIndex,voters,learners}`。`role` 为 `FOLLOWER`、`PRE_CANDIDATE`、`CANDIDATE` 或 `LEADER`。
状态与健康查询在本机返回。线性读写请求发往数据组主，事务发往协调者主，分裂发往 `meta` 主，成员与移交请求发往相应组主。误投返回 `NOT_LEADER`。非线性读允许读取本地已应用值。

## CLI

运行 `node bin/raftkv.js <command> ...`。除启动命令外均需 `--http <addr>` 指定目标 HTTP 地址。参数后跟单个值，JSON 参数须作为一个参数传入。成功退出码 0，stdout 仅一行对应 HTTP 响应 JSON。失败退出码非零，stderr 仅一行上述错误 JSON。

| command | 参数 |
| --- | --- |
| `node-start` | `--id ID --data-dir DIR --tcp ADDR --http ADDR --peers JSON [--http-peers JSON] [--groups JSON]` |
| `status` | `[--group G]` |
| `get` | `--key K [--epoch N] [--linearizable true\|false]` |
| `put` | `--key K --value V [--client-id ID --seq-no N] [--epoch N]` |
| `del` | `--key K [--client-id ID --seq-no N] [--epoch N]` |
| `txn` | `--ops JSON [--txn-id ID] [--ts N]` |
| `split` | `--shard-id N --split-key K [--target-group-id G] [--target-peers JSON]` |
| `add-node` | `--group G --node-id ID --tcp-addr ADDR [--http-addr ADDR] [--as-learner]` |
| `remove-node` | `--group G --node-id ID` |
| `transfer-leader` | `--group G --target-node-id ID` |

`--peers` 和 `--http-peers` 为节点 ID 到各自 TCP 和 HTTP 地址的 JSON 对象。`--groups` 为 `{meta:[节点ID,…],shardMap:ShardMap}`，默认所有 TCP 节点组成 `meta` 和初始数据组。`--target-peers` 为 ID 数组。`--as-learner` 是无值开关。
`node-start` 打开数据目录，恢复本地状态，在 TCP 和 HTTP 端口均就绪后在 stdout 输出一行 `READY {"nodeId":"…","tcpAddr":"…","httpAddr":"…"}`，持续运行，每 20 ms 一个 tick。就绪仅表示可以联网。
写命令缺身份时生成一次性 ID、序号 1，缺版本时读取状态中的当前版本。

## JavaScript 与确定性模拟

公共入口 `src/index.js` 采用具名导出。`createSimCluster(options)` 等价于 `new SimCluster(options)`。默认 `seed=1`，`nodeIds=["n1","n2","n3"]`。
`cluster.client({clientId?,maxRetries?})` 和 `cluster.txnClient({maxRetries?})` 分别返回 `KvClient`、`TxnClient`。两者均可省略选项，默认最多重试 20 次。
`get(key,options?)`、`put(key,value,options?)`、`del(key,options?)` 返回 Promise，结果是上文的原始值。读选项为 `{linearizable?,epoch?}`，写选项为 `{seqNo?,epoch?}`。客户端缺省自动分配写序号。
集群提供上述分裂、成员变更与移交方法，结果对应 HTTP 的成功内容，分裂直接返回新路由表。模拟节点无需真实地址，添加时可省略 `addr`。
`groups` 初始配置与 CLI 同形。默认心跳间隔 2 tick，选举超时在 `[10,20]` tick 内随机选取，请求和移交各限 60 tick，事务恢复超时 100 tick。
`cluster.node(nodeId,groupId)` 返回本地 Raft 副本，`cluster.leader(groupId)` 返回在线主副本或 `null`。`groupId` 默认 `shard-0`。`cluster.crash(nodeId)` 模拟宕机，`cluster.restart(nodeId)` 从原盘恢复。
`cluster.tick()` 同步推进一个虚拟 tick。`await cluster.runUntil(pred,maxTicks=1000)` 初次及每 tick 后检查同步谓词，逐 tick 排空微任务，满足返回 `true`，耗尽上限返回 `false`。异步请求本身不推进时钟。
相同种子、输入和故障计划必须逐比特得到相同的模拟轨迹。

## 既有模块、磁盘布局与测试兼容面

为保证确定性不变量检查与崩溃注入能稳定对接，请在修复与演进过程中保留起始项目已有的下列导出、路径与可观测结构（勿重命名或删改）：

- **公开导出与依赖**：`src/index.js` 保留起始项目的全部 44 个具名导出（含 `ErrorCode` 的 14 个键、`RaftKVError`、各工厂函数与核心类）。`src/` 与 `bin/` 仅使用 Node 20+ 内置模块，严禁引入外部依赖或 `node:sqlite`。
- **磁盘布局**：每个 Raft 组通过 `disk.namespace(groupId)` 隔离存储，其 WAL 位于 `<groupId>/wal.log`（如 `shard-0/wal.log`），单帧格式为 `[4B uint32BE payloadLen][4B uint32BE crc32(payload)][UTF-8 JSON payload]`。
- **模拟与宿主接口**：保留 `SimCluster` 的 `hosts`、`disks`、`clock`、`net`、`options`、`host(id)`、`node(id, groupId)`、`leader(groupId)`、`request(groupId, req)`、`runTransaction(ops, opts)`、`getShardMap()`、`nextId(kind)`、`crash(id, { dropUnsynced?, corruptTail? })`、`restart(id)`、`tick()`、`runUntil(pred, maxTicks)`、`stop()`；保留 `SimNet` 的 `setHook`、`block`、`partition`、`isolate`、`heal`、`configure`、`send`、`tick`、`pending`；保留 `SimDisk`/`FsDisk` 的 `readFile`、`writeFile`、`appendFile`、`truncate`、`exists`、`unlink`、`list`、`sync`、`namespace`、`stats` 及 `SimDisk.crash`；保留 `KvEngine` 的 `get`、`put`、`del`、`scan`、`exportEntries`、`deleteRange`、`loadEntries`、`size`；保留 `NodeHost` 的 `groups`、`handleKv`、`participant.{prepare,commit,abort}(groupId, payload)`、`coordinator.query(groupId, tx)`、`status`、`now`、`rpc`、`transferLeadership`。
- **Raft 节点与日志**：保留 `RaftNode` 的 `nodeId`、`groupId`、`role`、`currentTerm`、`votedFor`、`leaderId`、`commitIndex`、`lastApplied`、`pendingConfigIndex`、`electionElapsed`、`electionTimeout`、`options`、`log`、`config`、`sm`、`matchIndex`、`nextIndex`（两者为 `Map`），以及 `step`、`tick`、`propose`、`proposeConfig`、`readIndex({ timeoutTicks? })`、`takeSnapshot`、`transferLeadership`、`isLeader`、`status`、`stop`；保留 `RaftLog` 的 `entries`、`snapshotIndex`、`snapshotTerm`、`lastIndex`、`lastTerm`、`termAt`、`entryAt`、`slice`、`lastIndexOfTerm`；保留 `ClusterConfig` 的 `voters`、`learners`、`addresses`、`autoPromote`、`isVoter`、`isLearner`、`members`、`quorum`、`hasQuorum`。
- **状态机可观测结构**：保留 `KvStateMachine` 的 `get(key)`、`engine`（`KvEngine`）、`dedup.get(clientId)`（无记录返 `null`，否则返回至少含 `{ lastSeqNo, lastResult }` 的对象）、`locks`（`get`、`snapshot`）、`participants` 与 `coordinators`（均以 `JSON.stringify([txnId, attempt])` 为键的 `Map`，记录含 `status`）、以及 `frozenRanges`（元素含 `{ startKey, endKey, freezeEpoch }`，源端 GC 清理迁出键值后仍保留以拦截跨越冻结屏障的旧提案）。
- **日志命令形态**：`node.propose` 与 `node.proposeConfig` 继续受理起始项目的既有命令结构：键值 `{ type: 'PUT'|'DEL', key, value?, clientId?, seqNo?, proposalEpoch }`；事务协调 `{ type: 'TXN_INIT', txnId, attempt, ts, ops, epoch, participants, deadline }`（应用后返回 `{ status: 'INIT' }`）与 `{ type: 'TXN_COMMIT'|'TXN_ABORT', txnId, attempt, ts?, reads?, reason? }`；成员配置 `{ type: 'ADD_LEARNER'|'PROMOTE_VOTER'|'REMOVE_NODE', nodeId, addr?, httpAddr?, autoPromote? }`。
