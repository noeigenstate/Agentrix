// 运行方式: how Claude and Codex run — Claude through the Agent SDK in the app's own view, billed as Claude 计费方式 says: the saved Anthropic
// API key (Claude Code's own sign-in while there is none or it cannot be used) or always the sign-in; Codex always on app-server, with nothing
// to choose. The key is write-only here: it is sent to the main process, the field is emptied, and only "saved or not" ever comes back.
import { useEffect, useRef, useState } from 'react';
import { ArrowCounterClockwise, CheckCircle, CircleNotch, CreditCard, Key, PlugsConnected, Info, ShieldCheck, TreeStructure, WarningCircle, XCircle } from '@phosphor-icons/react';
import { t } from '../../shared/i18n';
import { Select } from '../../shared/Select';
import type { Settings } from '../../shared/types';
import { isCodexPermissions } from '../../shared/codex-permissions.ts';
import { AGY_PERMISSIONS, isAgyPermissions, type AgyPermissions } from '../../shared/agy-permissions.ts';
import { DEFAULT_CLAUDE_PERMISSIONS, isClaudePermissions, type ClaudePermissions } from '../../shared/claude-permissions.ts';
import { isClaudeBilling, type ClaudeBilling } from '../../shared/claude-billing.ts';
import { type ConnectionTest, type NativeSettings, type NativeUsage, nativeBridge } from '../native-session/native-bridge.ts';
import { usageChanged, useUsageRevision } from '../native-session/native-store.ts';
import { clockWords, connectionLines } from '../native-session/native-words';
import './agent-runtime-settings.css';

// What a new native Codex session may do. 'full' is the default, and what anything else (a missing key, an old file) means.
export type CodexPermissions = Settings['codexPermissions'];
const CODEX_PERMISSIONS = (): { value: CodexPermissions; label: string; hint: string }[] => [
  { value: 'full', label: t('全部放开（默认）'), hint: t('不询问，不使用沙箱：Codex 可以直接运行任何命令、修改任何文件。请用在你信任的项目上。') },
  { value: 'config', label: t('按 Codex 配置'), hint: t('沿用 Codex 自己 config.toml 里的设置。') },
  { value: 'ask', label: t('先询问'), hint: t('只能在工作目录里写文件；执行需要权限的操作前先问你。') },
];
export const codexPermissionOf = (value: unknown): CodexPermissions => isCodexPermissions(value) ? value : 'full';
const agyPermissionOf = (value: unknown): AgyPermissions => isAgyPermissions(value) ? value : 'full';
// What the owner's own Claude Code sessions may do. 'risky' is the default, and what anything else (a missing key, an old file) means.
const CLAUDE_PERMISSION_OPTIONS = (): { value: ClaudePermissions; label: string; hint: string }[] => [
  { value: 'full', label: t('全部放开'), hint: t('不询问：Claude 可以直接运行任何命令、修改任何文件，Claude Code 自己的安全检查拦下的也放行。你在 Claude 设置里写的询问规则仍会询问，Claude 的提问仍会给你。请用在你信任的项目上。') },
  { value: 'risky', label: t('风险操作时询问（默认）'), hint: t('平时不询问；Claude Code 的安全检查、你的询问规则和 Claude 的提问会先问你。') },
  { value: 'ask', label: t('先询问'), hint: t('Claude Code 的默认方式：运行命令、修改文件前先问你，读文件不问。') },
];
const claudePermissionOf = (value: unknown): ClaudePermissions => isClaudePermissions(value) ? value : DEFAULT_CLAUDE_PERMISSIONS;
// How Claude is billed. Never chosen, it is what sessions already do: the API with a saved key, else the subscription.
const CLAUDE_BILLING_OPTIONS = (): { value: ClaudeBilling; label: string; description: string }[] => [
  { value: 'api', label: 'API', description: t('用保存的 API 密钥按量计费；密钥无效或余额用完时自动改用订阅。') },
  { value: 'subscription', label: t('订阅'), description: t('用 Claude Code 自己的登录（Pro/Max 套餐）；保存的 API 密钥保留但不使用。') },
];
const claudeBillingOf = (value: unknown, saved: boolean | null): ClaudeBilling => isClaudeBilling(value) ? value : saved ? 'api' : 'subscription';
// A mark per tone, so a line reads without its colour.
const TONE_MARKS = { ok: <CheckCircle size={16} weight="fill" />, warn: <WarningCircle size={16} weight="fill" />, bad: <XCircle size={16} weight="fill" /> };
const failure = (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) });

// Sessions main counts as not yet on the new path; absent from an older main, then nothing is claimed.
const waitingOf = (usage: NativeUsage) => (typeof usage.switches?.waiting === 'number' ? usage.switches.waiting : null);

// Whether a key is saved as main said last (never the key), so a page opened again does not begin at 正在读取….
let lastSaved: boolean | null = null;

function useRuntimeSettings(projectId?: string) {
  const bridge = nativeBridge(), revision = useUsageRevision();
  const [settings, setSettings] = useState<NativeSettings | null>(null);
  const [keyStatus, setKeyStatus] = useState<{ saved: boolean | null; reading: boolean; error?: string }>({ saved: lastSaved, reading: true });
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<ConnectionTest | null>(null), [testing, setTesting] = useState(false), [testError, setTestError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<number | null>(null);
  // A save or clear can overtake a read. Only the latest status may enable billing or a connection test.
  const keyRequest = useRef(0);
  // What is known stays while it is read again. accepted: what main just took, a key saved or cleared.
  const refreshKey = async (accepted?: boolean) => {
    if (!bridge) return;
    const request = ++keyRequest.current;
    setKeyStatus(current => ({ saved: accepted ?? current.saved, reading: true }));
    const status = await Promise.resolve().then(() => bridge.keyStatus()).catch(failure);
    if (request !== keyRequest.current) return;
    lastSaved = status.ok ? status.value.saved : null;
    setKeyStatus({ saved: lastSaved, reading: false, ...(!status.ok && { error: status.error }) });
  };
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void refreshKey();
    void Promise.resolve().then(() => bridge.getSettings()).catch(failure).then(found => {
      if (!active) return;
      if (found.ok) setSettings(found.value); else setError(found.error);
    });
    return () => { active = false; keyRequest.current++; };
  }, []);
  // How many sessions are on their way to a changed run mode is main's number, read again when a switch moves; a read that fails shows nothing.
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void Promise.resolve().then(() => bridge.usage(projectId)).then(found => { if (active) setWaiting(found.ok ? waitingOf(found.value) : null); }).catch(() => { if (active) setWaiting(null); });
    return () => { active = false; };
  }, [projectId, revision]);
  if (!bridge) return null;

  // One change at a time, shown at once; a refused one puts back what was there and says why. A setting's control is never disabled for it, which
  // would drop the focus: it takes no other change until then.
  const send = async (action: () => Promise<{ ok: true } | { ok: false; error: string }>) => {
    setBusy(true); setError(null);
    const result = await Promise.resolve().then(action).catch(failure);
    setBusy(false);
    if (!result.ok) setError(result.error);
    return result.ok;
  };
  // Any accepted change of the path makes an earlier test result stale.
  const pathChanged = () => { setTest(null); usageChanged(); };
  const change = async (patch: Partial<NativeSettings>) => {
    if (busy) return false;
    const before = settings;
    setSettings(current => current && { ...current, ...patch });
    const saved = await send(() => bridge.setSettings(patch));
    if (!saved) setSettings(before);
    return saved;
  };
  const changeKey = async (action: Parameters<typeof send>[0], saved: boolean) => { if (await send(action)) { pathChanged(); void refreshKey(saved); } };
  // Only the owner's click runs it, and the key never comes back in the answer.
  const runTest = async () => {
    setTesting(true); setTest(null); setTestError(null);
    const result = await Promise.resolve().then(() => bridge.testConnection(projectId)).catch(failure);
    setTesting(false);
    if (result.ok) setTest(result.value); else setTestError(result.error);
  };
  // Whether a reset is used when the limit is reached is only read when it happens: saving it is not a change of path, so no test result goes stale and nothing is reconciled.
  const setAutoReset = (codexAutoReset: boolean) => change({ codexAutoReset });
  // A new billing choice changes the path as a key does: an earlier test is stale and the usage card reads again.
  const setBilling = async (claudeBilling: ClaudeBilling) => { if (await change({ claudeBilling })) pathChanged(); };
  const save = (secret: string) => void changeKey(() => bridge.keySave(secret), true);
  const clear = () => void changeKey(() => bridge.keyClear(), false);
  return { settings, keyStatus, refreshKey, save, clear, busy, error, waiting, test, testing, testError, runTest, setAutoReset, setBilling };
}

// projectId: the project the owner is working in, whose scope the connection test and the usage numbers are read for.
// focusOnOpen: the page was opened to deal with the connection (the launcher's incomplete Claude Code): the test button takes the focus, or the key field when no key is saved.
// claudeBackgroundTasks / onClaudeBackgroundTasks: likewise, the switch that lets Claude Code sessions started afterwards use background tasks.
// codexPermissions / onCodexPermissions: the window's own setting (not the native session store's), written through the usual settings update.
// claudePermissions / onClaudePermissions: likewise, for the owner's own Claude Code sessions.
export function AgentRuntimeSettings({ projectId, focusOnOpen = false, codexPermissions, onCodexPermissions, agyPermissions, onAgyPermissions,
  claudePermissions, onClaudePermissions, claudeBackgroundTasks, onClaudeBackgroundTasks }: {
  projectId?: string; focusOnOpen?: boolean; codexPermissions?: unknown; onCodexPermissions?: (value: CodexPermissions) => void;
  agyPermissions?: unknown; onAgyPermissions?: (value: AgyPermissions) => void;
  claudePermissions?: unknown; onClaudePermissions?: (value: ClaudePermissions) => void;
  claudeBackgroundTasks?: boolean; onClaudeBackgroundTasks?: (value: boolean) => void;
}) {
  const runtime = useRuntimeSettings(projectId), saved = runtime?.keyStatus.saved ?? null;
  // What acts on the key waits for main's latest word; what only shows it does not.
  const confirmed = runtime?.keyStatus.reading ? null : saved;
  const [key, setKey] = useState(''), [asking, setAsking] = useState(false);
  const keyField = useRef<HTMLInputElement>(null), testButton = useRef<HTMLButtonElement>(null), focused = useRef(false);
  // Once, when the page opened for it first knows whether a key is saved: saving or clearing a key later never moves the owner's focus.
  useEffect(() => {
    if (!focusOnOpen || confirmed === null || focused.current) return;
    focused.current = true;
    (confirmed ? testButton : keyField).current?.focus();
  }, [focusOnOpen, confirmed]);
  // 清除 asks in its own place. The question opens on 取消; Escape and 取消 put the focus back on 清除, and wherever else the focus goes, it stays.
  const clearButton = useRef<HTMLButtonElement>(null), cancelButton = useRef<HTMLButtonElement>(null), goBack = useRef(false);
  useEffect(() => {
    if (asking) cancelButton.current?.focus(); else if (goBack.current) clearButton.current?.focus();
    goBack.current = false;
  }, [asking]);
  const cancelClear = () => { goBack.current = true; setAsking(false); };
  if (!runtime) return <p className="settings-note"><Info size={15} /><span>{t('这个版本没有原生会话。')}</span></p>;
  const { settings, keyStatus, busy, error, waiting, test, testing, testError, runTest, setAutoReset, setBilling } = runtime;
  const statusText = keyStatus.error !== undefined ? t('读取失败') : saved === null ? t('正在读取…') : saved ? t('已保存') : t('未保存');
  const saveKey = () => {
    const secret = key;
    if (busy || !secret.trim()) return;
    setKey('');
    runtime.save(secret);
  };

  const permissionOptions = CODEX_PERMISSIONS(), permission = codexPermissionOf(codexPermissions);
  const billing = claudeBillingOf(settings?.claudeBilling, saved);
  return <>
    <p className="agents-intro">{t('Claude 在应用自己的界面里运行，按「Claude 计费方式」计费：选 API 用保存的 API 密钥按量计费，密钥无效或余额用完时自动改用 Claude Code 自己的登录（Pro/Max 套餐）；选订阅始终用 Claude Code 自己的登录。')}</p>
    <label className="setting-row"><span><CreditCard size={19} /><span><b>{t('Claude 计费方式')}</b><small>{t('你自己的会话和派发的 Claude 角色都按这里计费。SSH 项目始终用服务器上 Claude Code 的登录，不受这里影响。')}</small></span></span>
      <Select label={t('Claude 计费方式')} className={`runtime-select${busy ? ' is-saving' : ''}`} value={billing}
        disabled={!settings || confirmed === null || testing} options={CLAUDE_BILLING_OPTIONS()} onChange={value => { if (isClaudeBilling(value)) void setBilling(value); }} /></label>
    {/* API chosen with no key saved: sessions run on the sign-in until one is, and the owner is sent to the key field. */}
    {billing === 'api' && saved === false && <p className="settings-note" role="status"><WarningCircle size={15} />
      <span>{t('选了 API，但还没有保存 API 密钥，现在用 Claude Code 自己的登录。')}</span>
      <button type="button" className="text-button" onClick={() => keyField.current?.focus()}>{t('去填写 API 密钥')}</button></p>}
    <p className="settings-note"><Info size={15} /><span>{t('改计费方式、保存或清除 API 密钥会同时应用到正在运行的会话，不再询问：空闲的立刻切换，工作中的等本轮结束；有后台任务的，不停止任务，等任务都结束后再切换。')}</span></p>
    {waiting !== null && waiting > 0 && <p className="settings-note" role="status"><Info size={15} /><span>{t('有 {count} 个会话在等待切换', { count: waiting })}</span></p>}
    <p className="settings-note"><Info size={15} /><span>{t('成员看不到你的 API 密钥。')}</span></p>
    <p className="settings-note"><Info size={15} /><span>{t('你自己的 API 会话里运行的命令能读到密钥；这些命令产生的花费不计入 API 花费估算。')}</span></p>
    <div className="setting-row runtime-key-row"><span><Key size={19} /><span><b>{t('Anthropic API 密钥')}</b><small role="status">{statusText}</small></span></span>
      <span className="runtime-key">
        <input ref={keyField} type="password" autoComplete="off" spellCheck={false} aria-label={t('Anthropic API 密钥')}
          placeholder={saved ? t('输入新的密钥以替换') : 'sk-ant-…'} value={key} disabled={testing} readOnly={busy}
          onChange={event => setKey(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent?.isComposing) saveKey(); }} />
        <button type="button" className="button secondary small" disabled={busy || testing || !key.trim()} onClick={saveKey}>{t('保存')}</button>
        {saved && !asking && <button ref={clearButton} type="button" className="text-button" disabled={!confirmed || busy || testing} onClick={() => setAsking(true)}>{t('清除')}</button>}
        {saved && asking && <span className="runtime-key-ask" role="group" aria-label={t('Anthropic API 密钥')}
          onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setAsking(false); }}
          onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelClear(); } }}>
          <button type="button" className="text-button danger-text" disabled={!confirmed || busy || testing} onClick={() => { setAsking(false); runtime.clear(); }}>{t('确认清除')}</button>
          <button ref={cancelButton} type="button" className="text-button" onClick={cancelClear}>{t('取消')}</button></span>}
      </span></div>
    {keyStatus.error !== undefined && <p className="form-error runtime-error"><span role="alert">{keyStatus.error}</span>{' '}
      <button type="button" className="text-button" disabled={busy || testing} onClick={() => void runtime.refreshKey()}>{t('重试')}</button></p>}
    <div className="setting-row runtime-test-row"><span><PlugsConnected size={19} /><span><b>{t('检查连接')}</b><small>{t('只在你点击时运行，不会自动检查')}</small></span></span>
      <button type="button" ref={testButton} className="button secondary small" disabled={!confirmed || busy || testing}
        title={saved === false ? t('先保存 API 密钥') : undefined} onClick={() => void runTest()}>{t('测试连接')}</button></div>
    {testing && <p className="runtime-testing" role="status"><CircleNotch size={16} className="loading-spinner" aria-hidden="true" />{t('正在测试连接…')}</p>}
    {testError && <p className="form-error runtime-error" role="alert">{t('测试没有完成：{message}', { message: testError })}</p>}
    {test && <div className="runtime-test">
      <ul aria-label={t('连接测试结果')}>{connectionLines({ ...test, billing: test.billing ?? { status: 'unknown', source: null } }).map(line => <li key={line.id} className={`is-${line.tone}`} title={line.title ?? undefined}>
        <span className="runtime-test-mark" aria-hidden="true">{TONE_MARKS[line.tone]}</span><b>{line.label}</b><span>{line.text}{line.hint && <small>{line.hint}</small>}
          {line.blocks && <span className="runtime-test-split">{line.blocks.map(block => <span className="runtime-test-block" key={block.label}><b>{block.label}</b><span>{block.text}{block.file && <span className="runtime-test-file">{block.file}</span>}</span></span>)}</span>}</span>
      </li>)}</ul>
      <small className="runtime-test-time">{t('检测于 {time}', { time: clockWords(test.checkedAt) })}</small>
    </div>}
    <label className="setting-row starts-group"><span><ShieldCheck size={19} /><span><b>{t('Claude Code 权限')}</b>
      <small>{t('立即作用于你自己的 Claude Code 会话，本地和 SSH 都一样；正在运行的会话改为「先询问」时，从下一条消息起生效；成员不受影响。')}</small></span></span>
      <Select label={t('Claude Code 权限')} className="runtime-select" value={claudePermissionOf(claudePermissions)} disabled={!onClaudePermissions}
        options={CLAUDE_PERMISSION_OPTIONS().map(({ value, label, hint }) => ({ value, label, description: hint }))} onChange={value => onClaudePermissions?.(claudePermissionOf(value))} /></label>
    <label className="setting-row"><span><ShieldCheck size={19} /><span><b>{t('Codex 权限')}</b><small>{t('只影响之后新建的原生 Codex 会话；正在运行的用 /permissions 切换；成员不受影响。')}</small></span></span>
      <Select label={t('Codex 权限')} className="runtime-select" value={permission} disabled={!onCodexPermissions} options={permissionOptions.map(({ value, label, hint }) => ({ value, label, description: hint }))} onChange={value => onCodexPermissions?.(codexPermissionOf(value))} /></label>
    <label className="setting-row"><span><ShieldCheck size={19} /><span><b>{t('Antigravity 权限')}</b><small>{t('下次新建或续接 Antigravity 会话时生效。')}</small></span></span>
      <Select label={t('Antigravity 权限')} className="runtime-select" value={agyPermissionOf(agyPermissions)} disabled={!onAgyPermissions}
        options={AGY_PERMISSIONS.map(value => ({ value, label: t(value === 'full' ? '自动允许（默认）' : '先询问') }))}
        onChange={value => onAgyPermissions?.(agyPermissionOf(value))} /></label>
    <label className="setting-row starts-group"><span><ArrowCounterClockwise size={19} /><span><b>{t('额度用完时自动使用重置次数')}</b><small>{t('到达上限时自动用掉 1 次重置，用掉不能撤销')}</small></span></span>
      <input type="checkbox" aria-label={t('额度用完时自动使用重置次数')} checked={settings?.codexAutoReset ?? false} disabled={!settings}
        aria-disabled={busy || undefined} onChange={event => void setAutoReset(event.target.checked)} /></label>
    <label className="setting-row"><span><TreeStructure size={19} /><span><b>{t('允许 Claude Code 后台任务')}</b><small>{t('关闭时，Claude Code 不能把命令或助手放到后台；并行工作通过助手进行。下一次启动的会话生效。')}</small></span></span>
      <input type="checkbox" aria-label={t('允许 Claude Code 后台任务')} checked={claudeBackgroundTasks === true} disabled={!onClaudeBackgroundTasks} onChange={event => onClaudeBackgroundTasks?.(event.target.checked)} /></label>
    {error && <p className="form-error runtime-error" role="alert">{error}</p>}
  </>;
}
