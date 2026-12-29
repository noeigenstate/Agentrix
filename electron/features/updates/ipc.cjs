const { BETA_AGREEMENT_VERSION, assertUpdateChannel } = require('../../updates.cjs');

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

function registerUpdatesIpc({ handle, updateManager, updateSettings, openExternal, getWindow, dialog, t, allowEditorClose, liveTerminalCount, runningWork = () => [],
  endingNotes = () => [], setQuitting, holdTurns = () => () => {} }) {
  let installingUpdate = false, markedQuitting = false, installEpoch = 0, releaseTurns = null;
  // From the last look on no turn begins, until the app has closed or the install is given up: a launched installer cannot be called back.
  function hold() { releaseTurns ??= holdTurns(); return true; }
  function clearInstall() {
    installingUpdate = false;
    if (markedQuitting) { markedQuitting = false; setQuitting?.(false); }
    const release = releaseTurns;
    releaseTurns = null; release?.();
  }
  function resetInstall() {
    updateManager.cancelInstall?.();
    if (!installingUpdate) return;
    installEpoch++;
    clearInstall();
  }
  handle('updates:state', () => updateManager.getState());
  handle('updates:check', () => updateManager.check());
  handle('updates:set-channel', async (channel, agreementVersion) => {
    assertUpdateChannel(channel);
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
    const count = work.length ? 0 : liveTerminalCount();
    if (!work.length && !count && !notes.length) return true;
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
  // The one way to install. `agree` says whether it may go ahead: the owner's button asks, the automatic install looks (auto-install.cjs) and holds the turns in the same step.
  async function install(agree) {
    if (installingUpdate) return false;
    updateManager.assertCanInstall();
    installingUpdate = true;
    const epoch = ++installEpoch;
    try {
      if (!await agree(() => epoch === installEpoch, hold) || epoch !== installEpoch) {
        if (epoch === installEpoch) clearInstall();
        return false;
      }
      hold();
      const outcome = await updateManager.install(() => { markedQuitting = true; setQuitting?.(true); });
      if (outcome?.error) throw outcome.error;
      if (outcome?.ok === false) { if (epoch === installEpoch) clearInstall(); return false; }
      return true;
    } catch (error) {
      if (epoch === installEpoch) clearInstall();
      throw error;
    }
  }
  const installUpdate = () => install(async current => await allowEditorClose() && current() && await confirmRestart());
  handle('updates:install', installUpdate);
  function onStateChange(state) {
    if (installingUpdate && state?.status !== 'ready') resetInstall();
  }
  return { installUpdate, installUnasked: install, onStateChange, cancelInstall: resetInstall };
}

module.exports = { registerUpdatesIpc };
