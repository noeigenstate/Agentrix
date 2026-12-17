export const Role = Object.freeze({
  FOLLOWER: 'FOLLOWER',
  PRE_CANDIDATE: 'PRE_CANDIDATE',
  CANDIDATE: 'CANDIDATE',
  LEADER: 'LEADER',
});

export const DEFAULTS = Object.freeze({
  preVote: true,
  heartbeatInterval: 2,
  electionTimeoutMin: 10,
  electionTimeoutMax: 20,
  requestTimeoutTicks: 60,
  transferTimeoutTicks: 60,
  snapshotChunkBytes: 4096,
  learnerCatchupThreshold: 5,
  txnWaitTimeoutTicks: 30,
  txnTimeoutTicks: 100,
});
