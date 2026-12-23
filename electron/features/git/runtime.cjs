const { gitEnvironment } = require('../../project-git.cjs');

function killChild(child) {
  if (child && typeof child.kill === 'function' && child.exitCode == null && child.signalCode == null) {
    try { child.kill(); } catch {}
  }
}

function createGitRuntime({ getProjects, execFile, broadcast }) {
  const branches = new Map(), probes = new Map();
  function cancelProbe(id) {
    const active = probes.get(id);
    if (!active) return;
    probes.delete(id);
    const { child } = active;
    active.child = null;
    killChild(child);
  }
  // Same label as project:git-status ("HEAD 1a2b3c4d" when detached), so the two sources never flip
  // the header back and forth; broadcast only when the label actually changes.
  function setBranch(id, branch) {
    cancelProbe(id);
    if (!getProjects().some(item => item.id === id) || branches.get(id) === branch) return;
    branches.set(id, branch); broadcast();
  }
  function captureBranch(project) {
    if (project.kind === 'ssh') return;
    cancelProbe(project.id);
    const options = { env: gitEnvironment(), windowsHide: true, timeout: 3000 };
    const probe = { child: null };
    probes.set(project.id, probe);
    // A newer probe or panel status supersedes both steps of this lookup and stops its running child.
    const git = (args, done) => {
      let settled = false, spawned;
      const child = execFile('git', ['-C', project.path, ...args], options, (error, stdout) => {
        settled = true;
        if (probe.child === spawned) probe.child = null;
        if (probes.get(project.id) === probe) done(error ? '' : String(stdout || '').trim());
      });
      spawned = child;
      if (settled) return;
      if (probes.get(project.id) === probe) probe.child = child;
      else killChild(child);
    };
    git(['symbolic-ref', '--short', '-q', 'HEAD'], branch => {
      if (branch) setBranch(project.id, branch);
      else git(['rev-parse', 'HEAD'], head => setBranch(project.id, head ? `HEAD ${head.slice(0, 8)}` : ''));
    });
  }
  function forgetBranch(id) { cancelProbe(id); return branches.delete(id); }
  function remoteBranch(id, branch) { setBranch(id, String(branch || '').slice(0, 120)); }
  return { setBranch, captureBranch, getBranch: id => branches.get(id), forgetBranch, remoteBranch };
}

module.exports = { createGitRuntime };
