const { BETA_AGREEMENT_VERSION, assertUpdateChannel } = require('../../updates.cjs');
const { GIVEN_UP_MS } = require('./auto-install.cjs');

// The interruption in the owner's words: how many roles and answering assistants stop, and in which projects.
function interruptionText(work, notes, t) {
  const total = key => work.reduce((sum, item) => sum + item[key], 0);
  const projects = key => work.filter(item => item[key]).map(item => t('“{name}” {count} 个', { name: item.name, count: item[key] })).join(t('、'));
  const roles = total('roles'), answering = total('answering');
  return [
    roles && t('{count} 个角色正在做任务（{projects}），重启会终止它们，做了一半的改动会留在文件里。', { count: roles, projects: projects('roles') }),
    answering && t('{count} 个助手正在回答（{projects}），重启会打断回答。', { count: answering, projects: projects('answering') }),
    ...notes,
    t('选“稍后”不会安装，下载好的更新会保留，之后可以再点更新。'),
  ].filter(Boolean).join('\n');
}

const workCount = work => work.reduce((sum, { roles, answering }) => sum + roles + answering, 0);

function registerUpdatesIpc({ handle, updateManager, updateSettings, openExternal, getWindow, dialog, t, allowEditorClose, liveTerminalCount, runningWork = () => [],
  endingNotes = () => [], setQuitting, holdTurns = () => () => {}, waitingCount = () => 0, coverMs = 0, unsettled = () => false,
  allowTeamClose = async () => true }) {
  let installingUpdate = false, markedQuitting = false, installEpoch = 0, releaseTurns = null;
  // The lock. restarting: the window was told to cover itself, covered: it has. starting: the installer was asked to start. leaving: the app closes for good.
  // stayed: tells the automatic install that the app is still here after its installer was ready.
  let restarting = false, covered = false, starting = false, leaving = false, answerCover = null, givenUp = null, stayed = null, toldWork = 0;
  // From the last look on no turn begins, until the app has closed or stays after all. asked: the owner asked for this install, which is then a quit.
  function hold(options) { releaseTurns ??= holdTurns(options); return true; }
  // Covers the window for the last look; coverMs is how long it may take, 0 for no window to cover. True once all the owner did before is with main.
  async function cover() {
    if (!coverMs || covered) return true;
    const { promise, resolve } = Promise.withResolvers(), timer = setTimeout(resolve, coverMs, false);
    answerCover = resolve; restarting = true;
    updateManager.setRestarting(true);
    covered = await promise;
    clearTimeout(timer);
    return covered;
  }
  function uncover() {
    clearTimeout(givenUp);
    restarting = covered = false;
    answerCover(false);
    updateManager.setRestarting(false);
  }
  function clearInstall() {
    // The installer waits for the app to be gone: in a good quit nothing calls it off any more.
    if (leaving) return;
    installingUpdate = false;
    updateManager.endWatcher?.();
    if (markedQuitting) { markedQuitting = false; setQuitting?.(false); }
    const release = releaseTurns;
    releaseTurns = null; release?.();
    if (restarting) uncover();
    const tell = stayed;
    stayed = null; tell?.();
  }
  // The app is still here long after its installer was asked to start.
  function giveUp() {
    starting = false;
    installEpoch++;
    updateManager.cancelInstall?.();
    clearInstall();
  }
  function resetInstall() {
    // An installer asked to start may run at any moment, so its own answer decides.
    if (starting) return;
    updateManager.cancelInstall?.();
    if (!installingUpdate) return;
    installEpoch++;
    clearInstall();
  }
  handle('updates:state', () => updateManager.getState());
  handle('updates:check', () => updateManager.check());
  handle('updates:set-channel', async (channel, agreementVersion) => {
    assertUpdateChannel(channel);
    if (restarting) throw new Error('已经开始安装更新，现在不能切换更新通道。');
    if (channel === 'beta' && agreementVersion !== BETA_AGREEMENT_VERSION) throw new Error('请先阅读并同意测试协议。');
    const previousAgreement = updateManager.betaAgreement;
    updateSettings({ updateChannel: channel, ...(channel === 'beta' ? { betaAgreement: agreementVersion } : {}) });
    const installBefore = installEpoch;
    try {
      const state = await updateManager.setChannel(channel, channel === 'beta' ? agreementVersion : undefined);
      if (installEpoch === installBefore) resetInstall();
      return state;
    }
    catch (error) {
      // The check can fail after the channel changed, or after another switch. Keep the channel actually in use.
      const active = updateManager.getState();
      if (active.status !== 'ready' && installEpoch === installBefore) resetInstall();
      if (active.channel !== channel || channel === 'beta' && !active.agreed) {
        updateSettings({ updateChannel: active.channel, betaAgreement: active.agreed ? BETA_AGREEMENT_VERSION : previousAgreement });
      }
      throw error;
    }
  });
  handle('updates:restart-cover', () => { answerCover?.(true); });
  handle('updates:download-page', () => openExternal('https://github.com/noeigenstate/Agentrix/releases/latest'));
  // The About page's links: the renderer names a page, never a URL.
  const pages = { releases: 'releases', docs: '#readme', license: 'blob/main/LICENSE', notices: 'blob/main/assets/THIRD-PARTY-NOTICES.txt', repository: '' };
  handle('updates:open-page', page => {
    if (!Object.hasOwn(pages, page)) throw new Error('未知的页面。');
    return openExternal(`https://github.com/noeigenstate/Agentrix/${pages[page]}`);
  });
  // Restarting ends every project's roles at work and answering assistants: the owner hears what stops and chooses, later by
  // default. With none, open terminals get the terminal question as before. `endingNotes` adds what else ends with the app.
  async function confirmRestart() {
    const notes = await endingNotes(), work = runningWork();
    toldWork = workCount(work);
    const count = work.length ? 0 : liveTerminalCount();
    if (!work.length && !count && !notes.length) return true;
    const waiting = waitingCount();
    if (waiting) notes.unshift(t('{count} 条消息还没送达，会作为未发送留在对话里，下次打开可以取回或再发。', { count: waiting }));
    const result = await dialog.showMessageBox(getWindow(), !count ? {
      type: 'question', title: t('重启并安装更新'), message: t('现在更新会打断正在进行的工作'),
      detail: interruptionText(work, notes, t), buttons: [t('稍后'), t('现在更新')], defaultId: 0, cancelId: 0,
    } : {
      type: 'question', title: t('重启并安装更新'), message: t('重启会关闭 {count} 个终端', { count }),
      detail: [...notes, t('请先确认任务已经完成。取消后，下载好的更新会继续保留。')].join('\n'),
      buttons: [t('继续工作'), t('关闭终端并更新')], defaultId: 0, cancelId: 0,
    });
    return result.response === 1;
  }
  // The owner said yes to what they were told of: only what came after it, work included, stops the install.
  async function agreeAsked(current, holdNow, coverNow) {
    if (!await allowEditorClose() || !current() || !await allowTeamClose() || !current() || !await confirmRestart() || !current()) return false;
    const stands = await coverNow();
    if (!current()) return false;
    if (!stands) throw new Error('窗口没有及时响应，这次没有安装更新，请再试一次。');
    if (unsettled() || workCount(runningWork()) > toldWork)
      throw new Error('刚刚有新的任务、未保存的文件或打开的对话框，这次没有安装更新。处理好后请再点更新。');
    return holdNow({ asked: true });
  }
  function countToGiveUp() { clearTimeout(givenUp); givenUp = setTimeout(giveUp, GIVEN_UP_MS); givenUp.unref?.(); }
  function startInstaller() {
    if (covered) { starting = true; countToGiveUp(); }
    // Ready: the time it took does not shorten the time to close, or the watcher could be ended while the window goes.
    return updateManager.install(() => { starting = false; markedQuitting = true; setQuitting?.(true); if (covered) countToGiveUp(); });
  }
  // The one way to install. `agree` says whether it may go ahead: the owner's button asks, the automatic install looks (auto-install.cjs). Either covers the window,
  // looks a last time and holds the turns in the same step.
  async function install(agree) {
    if (installingUpdate) return false;
    updateManager.assertCanInstall();
    installingUpdate = true;
    const epoch = ++installEpoch;
    try {
      if (!await agree(() => epoch === installEpoch, hold, cover) || epoch !== installEpoch) {
        if (epoch === installEpoch) clearInstall();
        return false;
      }
      const outcome = await startInstaller();
      starting = false;
      if (outcome?.error) throw outcome.error;
      if (outcome?.ok === false) { if (epoch === installEpoch) clearInstall(); return false; }
      return true;
    } catch (error) {
      starting = false;
      if (epoch === installEpoch) clearInstall();
      throw error;
    }
  }
  const installUpdate = () => install(agreeAsked);
  // The automatic install gives up by itself, at its own time. False too when the close was refused at once; refused later, or given up, `stays` is told.
  async function installUnasked(agree, stays) {
    if (!await install(agree) || !installingUpdate) return false;
    clearTimeout(givenUp); stayed = stays;
    return true;
  }
  handle('updates:install', installUpdate);
  function onStateChange(state) {
    if (installingUpdate && state?.status !== 'ready') resetInstall();
  }
  return { installUpdate, installUnasked, onStateChange, cancelInstall: resetInstall, giveUp, leave() { leaving = true; } };
}

module.exports = { registerUpdatesIpc };
