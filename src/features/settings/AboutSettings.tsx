import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowLeft, ArrowUpRight, ArrowsClockwise, CaretRight, DownloadSimple, Info, ListBullets } from '@phosphor-icons/react';
import type { AppUpdateState, Distribution } from '../../shared/types';
import { BrandTile } from '../../shared/BrandMark';
import { currentLanguage, t } from '../../shared/i18n';
import { Select } from '../../shared/Select';
import { spread } from '../../shared/held-turns.ts';
import { ReleaseNotes } from '../guide/ReleaseNotes';
import { POSTPONE_HOURS } from '../updates/postpone.ts';
import { BetaAgreementDialog } from './BetaAgreementDialog';
import { BETA_AGREEMENT_VERSION } from './beta-agreement';

type Page = 'changelog' | 'info';
type ProjectPage = Parameters<Window['agentrix']['openProjectPage']>[0];

const distributionName = (distribution: Distribution) => ({
  development: t('开发版'), portable: t('便携版'), installed: t('已安装版本'), macos: t('macOS 版'), linux: t('Linux 版'),
})[distribution];

// A day and a clock time: a delay can end tomorrow, and the last look for a version can lie days back.
const moment = (at: number) => new Date(at).toLocaleString(currentLanguage() === 'en' ? 'en-US' : 'zh-CN',
  { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

// What a downloaded version waits for before it installs itself.
function waitLine(auto: NonNullable<AppUpdateState['auto']>, values: { version: string }): string {
  if ('installAt' in auto) return t('v{version} 马上自动安装，软件会重启。', values);
  switch (auto.waitingFor) {
    case 'idle': return t('v{version} 已下载，30 秒内会弹出倒计时，然后自动安装。', values);
    case 'work': return t('v{version} 已下载，等正在进行的工作结束后自动安装。', values);
    case 'question': return t('v{version} 已下载，等你回答完问题后自动安装。', values);
    case 'unsaved': return t('v{version} 已下载，等没保存或没说完的内容处理好后自动安装。', values);
    case 'picture': return t('v{version} 已下载，但一条未发送消息里的图片没能保存，更新会丢掉它。发出这条消息或移除图片后自动安装。', values);
    case 'dialog': return t('v{version} 已下载，等打开的系统窗口关闭后自动安装。', values);
    case 'cancelled': return t('v{version} 的自动安装已取消。下次启动软件或有更新的版本时，会再自动安装。', values);
    case 'postponed': return t('v{version} 已推迟到 {time}，之后自动安装。', { ...values, time: moment(auto.until) });
  }
}

function readyLine({ version, autoFailed, autoRetryAt, auto }: AppUpdateState, autoUpdate: boolean) {
  const values = { version: version || '' };
  if (autoFailed && autoUpdate && autoRetryAt) return t('v{version} 没能自动装上，{time} 后会再自动安装，也可以现在手动重启安装。', { ...values, time: moment(autoRetryAt) });
  if (autoFailed) return t('v{version} 没能自动装上，请手动重启安装。', values);
  if (!autoUpdate) return t('v{version} 已下载，可在方便时重启安装。', values);
  return auto ? waitLine(auto, values) : t('v{version} 已下载，软件空闲时会自动重启并安装。', values);
}

// What the update block says and offers: one state, one line, the one action that fits it. A build that cannot update itself says why and
// where to get an installed build; one that can shows the live status and only the action that status calls for.
function updateBlock(updates: AppUpdateState, autoUpdate: boolean): { line: string; progress?: boolean; download?: string; install?: string; check?: string } {
  if (!updates.supported) {
    if (updates.distribution === 'development') return { line: t('这是开发版，随源码更新，不会自动检查更新。') };
    if (updates.distribution === 'macos') return { line: t('macOS 版不会自动更新。再次运行安装命令，即可更新到最新版本。'), download: t('打开下载页面') };
    if (updates.distribution === 'linux') return { line: t('Linux 版不会自动更新。AppImage 可以用 AppImageUpdate 等工具更新；压缩包请在下载页面获取新版本。'), download: t('打开下载页面') };
    return { line: t('便携版不会自动更新。下载 Windows 安装版后，即可自动检查和下载更新。'), download: t('下载 Windows 安装版') };
  }
  switch (updates.status) {
    case 'checking': return { line: t('正在检查更新…') };
    case 'current': return { line: t('当前已是最新版本。'), check: t('检查更新') };
    case 'downloading': return { line: t('正在下载 v{version} · {percent}%', { version: updates.version || '', percent: updates.percent }), progress: true };
    case 'ready': return { line: readyLine(updates, autoUpdate), install: t('重启并安装更新') };
    case 'error': return { line: t(updates.error || ''), check: t('重试更新') };
    default: return { line: t('启动后自动检查更新，并在后台下载新版本。'), check: t('检查更新') };
  }
}

const open = (page: ProjectPage) => { void window.agentrix.openProjectPage(page); };

function EntryRow({ icon, title, hint, onClick }: { icon: React.ReactNode; title: string; hint: string; onClick: () => void }) {
  return <button type="button" className="about-row" onClick={onClick}>{icon}<span><b>{title}</b><small>{hint}</small></span><CaretRight size={16} /></button>;
}

function LinkRow({ title, page }: { title: string; page: ProjectPage }) {
  return <button type="button" className="about-link" onClick={() => open(page)}><span>{title}</span><ArrowUpRight size={16} /></button>;
}

// The update channel: a select for stable or beta. Beta waits behind the agreement dialog and is only asked for with the version that was read; stable switches at once.
// An unsupported build keeps the choice in settings but updates nothing, so it gets a line instead of the select.
export function UpdateChannel({ updates, onChanged }: { updates: AppUpdateState; onChanged: (state: AppUpdateState) => void }) {
  const [dialog, setDialog] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [toStable, setToStable] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const openDialog = () => { opener.current = document.activeElement as HTMLElement | null; setDialog(true); };
  // A closing modal leaves focus on the page body. Give it back to what opened the dialog, or to the select when that is gone (the agree button leaves once the agreement holds).
  useEffect(() => {
    if (dialog || !opener.current) return;
    const target = opener.current.isConnected && opener.current !== document.body ? opener.current : root.current?.querySelector<HTMLElement>('.select-trigger');
    opener.current = null;
    target?.focus();
  }, [dialog]);
  if (!updates.supported) return <p className="about-channel-note" data-drawn-later>{t('只有 Windows 安装版可以选择更新通道。')}</p>;
  const apply = async (channel: AppUpdateState['channel'], agreementVersion?: string) => {
    setBusy(true); setError('');
    try {
      const result = await window.agentrix.setUpdateChannel(channel, agreementVersion);
      if (!result.ok) { setError(result.error); return; }
      onChanged(result.value); setToStable(channel === 'stable'); setDialog(false);
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };
  return <div className="about-channel" ref={root} data-drawn-later>
    <div className="setting-row">
      <span><ArrowsClockwise size={19} /><span><b>{t('更新通道')}</b><small>{t('稳定版只收正式版；测试版更早更新，需先同意测试协议。')}</small></span></span>
      <Select label={t('更新通道')} value={updates.channel} disabled={busy} onChange={value => value === 'beta' ? openDialog() : void apply('stable')}
        options={[{ value: 'stable', label: t('稳定版') }, { value: 'beta', label: t('测试版') }]} />
    </div>
    {updates.channel === 'beta' && !updates.agreed && <>
      <p className="about-channel-note" role="status">{t('测试协议已更新，需要重新同意后才会接收测试版更新。')}</p>
      <button type="button" className="button secondary" onClick={openDialog}>{t('阅读并同意')}</button>
    </>}
    {toStable && updates.channel === 'stable' && <p className="about-channel-note">{t('之后只接收正式版更新；已安装的测试版会保留，直到有更新的正式版。')}</p>}
    {error && !dialog && <p className="form-error" role="alert">{t(error)}</p>}
    {dialog && <BetaAgreementDialog busy={busy} error={error} onAgree={() => void apply('beta', BETA_AGREEMENT_VERSION)} onCancel={() => { setDialog(false); setError(''); }} />}
  </div>;
}

// Puts the automatic install off, from now, or takes a delay or a cancel back.
export function PostponeUpdate({ auto }: { auto: NonNullable<AppUpdateState['auto']> }) {
  const [error, setError] = useState('');
  const first = useRef<HTMLButtonElement>(null);
  const held = 'waitingFor' in auto && (auto.waitingFor === 'postponed' || auto.waitingFor === 'cancelled') ? auto.waitingFor : null;
  const postpone = async (hours: 0 | 1 | 2 | 6 | 12) => {
    setError('');
    try {
      const result = await window.agentrix.postponeAutoUpdate(hours);
      if (!result.ok) setError(result.error);
      // The button that takes it back goes with the delay: the focus stays in the row.
      else if (!hours) first.current?.focus();
    } catch (reason) { setError(String(reason)); }
  };
  return <>
    <div className="update-postpone" role="group" aria-label={t('推迟')}><span aria-hidden="true">{t('推迟')}</span>
      {POSTPONE_HOURS.map((hours, index) => <button key={hours} ref={index ? undefined : first} type="button" className="button secondary"
        aria-label={t('推迟 {n} 小时', { n: hours })} onClick={() => void postpone(hours)}>{t('{n} 小时', { n: hours })}</button>)}
      {held && <button type="button" className="text-button" onClick={() => void postpone(0)}>{held === 'postponed' ? t('取消推迟') : t('恢复自动安装')}</button>}
    </div>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
  </>;
}

// Looks for a version as the page comes on screen, when the last look is older than this. The settings keep the page mounted while another one shows.
const CHECK_AFTER_MS = 5 * 60_000;
export function useCheckOnOpen(root: RefObject<HTMLElement | null>, updates: AppUpdateState | null, check: () => void) {
  const latest = useRef({ updates, check });
  latest.current = { updates, check };
  const known = !!updates;
  useEffect(() => {
    if (!root.current || !known) return;
    const observer = new IntersectionObserver(entries => {
      const { updates, check } = latest.current;
      if (entries.at(-1)?.isIntersecting && updates?.supported && Date.now() - (updates.checkedAt ?? 0) > CHECK_AFTER_MS) check();
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [root, known]);
}

// The release notes: as many as fill the page show at once and the others, below its edge, follow in the coming frames, so that no frame lays out all of them.
const NOTES_AT_ONCE = 8, NOTE_LOAD = 30;
export function Changelog() {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const notes = [...list.current?.querySelectorAll<HTMLElement>('li') ?? []].slice(NOTES_AT_ONCE);
    const show = (note: HTMLElement) => { note.style.removeProperty('display'); };
    notes.forEach(note => { note.style.display = 'none'; });
    const stop = spread(notes, show, { load: () => NOTE_LOAD });
    return () => { stop(); notes.forEach(show); };
  }, []);
  return <div ref={list}><ReleaseNotes /></div>;
}

// The parts marked data-drawn-later are drawn just after the page's frame at its first look (useRowsInTurn in SettingsDialog.tsx).
export function AboutSettings({ updates: broadcast, autoUpdate, onAutoUpdate, onCheck, onInstall, onDownloadPage }: {
  updates: AppUpdateState | null; autoUpdate: boolean; onAutoUpdate: (on: boolean) => void; onCheck: () => void; onInstall: () => void; onDownloadPage: () => void;
}) {
  const [page, setPage] = useState<Page | null>(null);
  // The state a channel change returned, shown until main broadcasts a newer one (the prop then no longer equals the one it was returned against).
  const [returned, setReturned] = useState<{ against: AppUpdateState | null; state: AppUpdateState } | null>(null);
  const updates = returned && returned.against === broadcast ? returned.state : broadcast;
  const version = updates?.currentVersion, root = useRef<HTMLDivElement>(null);
  useCheckOnOpen(root, updates, onCheck);
  const back = <button type="button" className="text-button" onClick={() => setPage(null)}><ArrowLeft size={16} />{t('返回更新与关于')}</button>;
  if (page === 'changelog') return <div ref={root} className="about-page">{back}
    <h3 className="about-heading">{t('更新日志')}{version && <span>v{version}</span>}</h3>
    <Changelog />
    <LinkRow title={t('在 GitHub 查看全部版本')} page="releases" />
  </div>;
  if (page === 'info') return <div ref={root} className="about-page">{back}
    <h3 className="about-heading">{t('关于 Kapelo')}</h3>
    <dl className="about-facts">
      <div><dt>{t('版本')}</dt><dd>{version ? `v${version}` : '—'}</dd></div>
      {updates && <div><dt>{t('分发形式')}</dt><dd>{distributionName(updates.distribution)}</dd></div>}
      <div><dt>{t('许可证')}</dt><dd>MIT</dd></div>
      <div><dt>{t('版权')}</dt><dd>© 2026 Agentrix contributors</dd></div>
    </dl>
    <div className="about-links">
      <LinkRow title={t('使用文档')} page="docs" /><LinkRow title={t('开源许可')} page="license" />
      <LinkRow title={t('第三方许可')} page="notices" /><LinkRow title={t('GitHub 项目')} page="repository" />
    </div>
  </div>;
  const block = updates && updateBlock(updates, autoUpdate);
  return <div ref={root} className="about-page">
    <section className="about-product" aria-label={t('产品与更新')}>
      <div className="about-product-head">
        <BrandTile className="about-tile" />
        <span className="about-product-name"><b>Kapelo</b><small>{version ? t('版本 v{version}', { version }) : ''}</small></span>
        {updates && <span className="about-chip">{distributionName(updates.distribution)}</span>}
      </div>
      {block && updates && <section className="update-module" data-drawn-later aria-label={t('应用更新')}>
        <div className="update-module-title"><DownloadSimple size={16} /><b>{t('应用更新')}</b></div>
        <div className="update-status"><p role="status">{block.line}</p>
          {updates.status === 'current' && updates.checkedAt && <small>{t('上次检查：{time}', { time: moment(updates.checkedAt) })}</small>}</div>
        {block.progress && <progress aria-label={t('更新下载进度')} max={100} value={updates.percent} />}
        {block.download && <button className="button primary" onClick={onDownloadPage}>{block.download}<ArrowUpRight size={16} /></button>}
        {block.install && <button className="button primary" onClick={onInstall}>{block.install}</button>}
        {block.install && autoUpdate && !updates.autoFailed && updates.auto && <PostponeUpdate auto={updates.auto} />}
        {block.check && <button className="button secondary" onClick={onCheck}>{block.check}</button>}
        {updates.supported && <label className="setting-row"><span><ArrowsClockwise size={19} /><span><b>{t('自动安装更新')}</b>
          <small>{t('下载好后，没有任务在跑、没有未保存的内容时，等 30 秒，再倒计时 10 秒，然后自动重启安装。倒计时里可以取消或推迟。')}</small></span></span>
          <input type="checkbox" checked={autoUpdate} onChange={event => onAutoUpdate(event.target.checked)} /></label>}
      </section>}
      {updates && <UpdateChannel updates={updates} onChanged={state => setReturned({ against: broadcast, state })} />}
    </section>
    <div className="about-rows" data-drawn-later>
      <EntryRow icon={<ListBullets size={19} />} title={t('更新日志')} hint={t('了解最近的版本改进与修复')} onClick={() => setPage('changelog')} />
      <EntryRow icon={<Info size={19} />} title={t('关于 Kapelo')} hint={t('产品信息、文档与开源许可')} onClick={() => setPage('info')} />
    </div>
  </div>;
}
