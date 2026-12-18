const { gitEnvironment } = require('../../project-git.cjs');

function createGitRuntime({ getProjects, execFile, broadcast }) {
  const branches = new Map(), probes = new Map();
  // Same label as project:git-status ("HEAD 1a2b3c4d" when detached), so the two sources never flip
  // the header back and forth; broadcast only when the label actually changes.
  function setBranch(id, branch) {
    probes.delete(id);
    if (!getProjects().some(item => item.id === id) || branches.get(id) === branch) return;
    branches.set(id, branch); broadcast();
  }
  function captureBranch(project) {
    if (project.kind === 'ssh') return;
    const options = { env: gitEnvironment(), windowsHide: true, timeout: 3000 };
    // A newer probe or panel status supersedes both steps of this lookup.
    const git = (args, done) => execFile('git', ['-C', project.path, ...args], options, (error, stdout) => {
      if (probes.get(project.id) === git) done(error ? '' : stdout.trim());
    });
    probes.set(project.id, git);
    git(['symbolic-ref', '--short', '-q', 'HEAD'], branch => {
      if (branch) setBranch(project.id, branch);
      else git(['rev-parse', 'HEAD'], head => setBranch(project.id, head ? `HEAD ${head.slice(0, 8)}` : ''));
    });
  }
  function forgetBranch(id) { probes.delete(id); return branches.delete(id); }
  function remoteBranch(id, branch) { branches.set(id, String(branch || '').slice(0, 120)); broadcast(); }
  return { setBranch, captureBranch, getBranch: id => branches.get(id), forgetBranch, remoteBranch };
}

module.exports = { createGitRuntime };
