// Which graphics backend local inference can use here, checked without loading anything: Metal on Apple silicon,
// Vulkan where its loader is installed, else the processor. The downloaded llama-server then confirms a real device.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const LINUX_VULKAN = ['/usr/lib/x86_64-linux-gnu/libvulkan.so.1', '/usr/lib64/libvulkan.so.1', '/usr/lib/libvulkan.so.1', '/lib/x86_64-linux-gnu/libvulkan.so.1'];
const DEVICE_PREFIX = { vulkan: /^Vulkan\d+$/, metal: /^(?:MTL|Metal)\d+$/ };
const GPU_FAILED = '显卡推理启动失败，已自动切换为处理器运行。';

// gpuName: the graphics adapter's name when the caller knows it (Electron's GPU info), shown with the backend.
function detectHardware({ platform = process.platform, arch = process.arch, exists = fs.existsSync, systemRoot = process.env.SystemRoot, gpuName = null } = {}) {
  const name = typeof gpuName === 'string' && gpuName.trim() ? gpuName.trim().slice(0, 120) : null;
  if (platform === 'darwin' && arch === 'arm64') return { backend: 'metal', gpuName: name };
  if (platform === 'win32' && arch === 'x64') {
    const loader = path.win32.join(systemRoot || 'C:\\Windows', 'System32', 'vulkan-1.dll');
    return exists(loader) ? { backend: 'vulkan', gpuName: name } : { backend: 'cpu', gpuName: null };
  }
  if (platform === 'linux' && arch === 'x64' && LINUX_VULKAN.some(file => exists(file))) return { backend: 'vulkan', gpuName: name };
  return { backend: 'cpu', gpuName: null };
}

// The devices of `llama-server --list-devices`, e.g. "  Vulkan0: AMD Radeon RX 9070 XT (16304 MiB, 15439 MiB free)".
function parseDevices(output) {
  return String(output).split(/\r?\n/).map(line => /^\s*([A-Za-z]+\d+):\s*(.+?)(?:\s+\(\d+ MiB[^)]*\))?\s*$/.exec(line))
    .filter(Boolean).map(([, id, name]) => ({ id, name }));
}

// Resolves the devices the server can really use for backend; none when it fails, aborts or times out.
function listDevices(binary, backend, { run = execFile, timeout = 15000, env, signal } = {}) {
  if (signal?.aborted) return Promise.resolve([]);
  return new Promise(resolve => {
    let settled = false, child;
    const finish = devices => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(devices);
    };
    const onAbort = () => { child?.kill?.(); finish([]); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const options = { timeout, windowsHide: true, cwd: path.dirname(binary), env, ...(signal && { signal }) };
    child = run(binary, ['--list-devices'], options, (error, stdout = '', stderr = '') => {
      if (error || signal?.aborted) { finish([]); return; }
      finish(parseDevices(`${stdout}\n${stderr}`).filter(device => DEVICE_PREFIX[backend]?.test(device.id)));
    });
  });
}

// Once graphics inference fails in this run of the app, everything stays on the processor until restart, so a
// broken driver never makes the server crash again and again.
function createGpuBreaker() {
  let reason = null;
  return {
    get tripped() { return reason !== null; },
    get reason() { return reason; },
    trip(why = GPU_FAILED) { reason ??= why; },
  };
}

module.exports = { detectHardware, parseDevices, listDevices, createGpuBreaker, GPU_FAILED };
