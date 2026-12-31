const { ChildProcess } = require('node:child_process');

// The pid by which this app may stop a child's whole tree or group: only a process Node started here has one of ours. A pid on any
// other object (a remote process, a stand-in) is a number that may be a stranger's, so that object is only asked to go itself.
const ownPid = child => !child.remote && child instanceof ChildProcess ? child.pid : undefined;

module.exports = { ownPid };
