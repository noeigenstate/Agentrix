const raftTypes = [
  'PreVoteReq', 'PreVoteResp', 'RequestVoteReq', 'RequestVoteResp', 'AppendEntriesReq', 'AppendEntriesResp',
  'InstallSnapshotReq', 'InstallSnapshotResp', 'TimeoutNowReq'
];
const appTypes = [
  'ReadIndexReq', 'ReadIndexResp', 'MigrateChunkReq', 'MigrateChunkResp', 'TxnPrepareReq', 'TxnPrepareResp',
  'TxnCommitReq', 'TxnCommitResp', 'TxnAbortReq', 'TxnAbortResp', 'TxnQueryReq', 'TxnQueryResp'
];

export const RpcType = Object.freeze(Object.fromEntries([...raftTypes, ...appTypes].map(type => [type, type])));

const raftSet = new Set(raftTypes);

export function isRaftMessage(type) {
  return raftSet.has(type);
}

export function isRpcType(type) {
  return typeof type === 'string' && Object.hasOwn(RpcType, type);
}

export function responseTypeOf(type) {
  if (!isRpcType(type) || !type.endsWith('Req')) return null;
  const resp = type.slice(0, -3) + 'Resp';
  return isRpcType(resp) ? resp : null;
}
