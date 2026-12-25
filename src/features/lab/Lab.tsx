// The Virtual Lab window's page. It reads only through window.agentrixLab (electron/features/lab/preload.cjs) and draws whatever the main process
// sends; every number there may be null, and the page shows that as "—".
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Minus, Square, X } from '@phosphor-icons/react';
import type { LabBridge, LabExperiment } from '../../shared/lab-types';
import { applyLanguage, currentLanguage, t } from '../../shared/i18n';
import { IconButton } from '../../shared/IconButton';
import { applyTheme } from '../../shared/themes';
import { useSlow } from '../../shared/useSlow';
import { friendlyError } from './format';
import { Home } from './Home';
import { createLabStore, type LabState, type LabStore } from './lab-store';
import { BackButton } from './Marks';
import { Results } from './Results';
import { Running } from './Running';
import { scopeLabel } from './source-math';
import { Wizard } from './Wizard';

export type View = { kind: 'home' } | { kind: 'new' } | { kind: 'experiment'; id: string };
type Actions = Pick<LabBridge, 'minimize' | 'maximize' | 'close'>;
export type LabViewProps = {
  state: LabState; store: Pick<LabStore, 'begin' | 'refresh' | 'remove' | 'saveAaKey' | 'stopExperiment'>; bridge: Pick<LabBridge, 'sample' | 'estimate'>;
  named: boolean; actions: Actions; initial?: View;
};

function TitleBar({ title, note, named, actions }: { title: string; note: string; named: boolean; actions: Actions }) {
  return <div className="titlebar">
    <span className="lab-title">{named && title}</span>
    <span className="lab-note" role="status">{note}</span>
    <div className="titlebar-space" />
    <div className="window-actions">
      <IconButton label={t('最小化')} onClick={actions.minimize}><Minus size={16} /></IconButton>
      <IconButton label={t('最大化或还原')} onClick={actions.maximize}><Square size={12} /></IconButton>
      <IconButton label={t('关闭窗口')} className="window-close" onClick={actions.close}><X size={17} /></IconButton>
    </div>
  </div>;
}

function Experiment({ experiment, onStop, onBack }: { experiment: LabExperiment | undefined; onStop: (id: string) => Promise<string | null>; onBack: () => void }) {
  if (!experiment) return <p className="empty">{t('找不到这个实验。')}</p>;
  return <>
    <div className="toolbar">
      <BackButton onClick={onBack} />
      <h2>{experiment.name}</h2>
    </div>
    {experiment.state === 'running' ? <Running experiment={experiment} onStop={() => onStop(experiment.id)} /> : <Results experiment={experiment} />}
  </>;
}

export function LabView({ state, store, bridge, named, actions, initial = { kind: 'home' } }: LabViewProps) {
  const [view, setView] = useState<View>(initial);
  const experiment = view.kind === 'experiment' ? state.experiments?.find(item => item.id === view.id) : undefined;
  const home = useCallback(() => setView({ kind: 'home' }), []), open = useCallback((id: string) => setView({ kind: 'experiment', id }), []);
  const note = view.kind === 'new' ? t('新建实验') : view.kind === 'experiment' ? experiment ? scopeLabel(experiment) : '' : t('比较不同模型和编排方式在有标准答案的任务上的表现');
  // Each screen is drawn again only for what it shows: a run that moves on in one experiment does not redraw another, nor the form.
  const { experiments, projects, sources } = state, { kind } = view;
  const screen = useMemo(() => kind === 'home' ? <Home experiments={experiments} onNew={() => setView({ kind: 'new' })} onOpen={open} onRemove={store.remove} />
    : kind === 'new' ? <Wizard projects={projects} sources={sources} api={bridge} begin={store.begin} onAaKey={store.saveAaKey} onClose={home} onStarted={open} />
      : <Experiment experiment={experiment} onStop={store.stopExperiment} onBack={home} />,
  [kind, kind === 'home' && experiments, experiment, kind === 'new' && projects, kind === 'new' && sources, store, bridge, currentLanguage()]);
  return <div className="lab">
    <TitleBar title={t('虚拟实验室')} note={note} named={named} actions={actions} />
    <main className="lab-main">
      {state.error && <p className="banner" role="alert">{t('读取数据失败：{message}', { message: friendlyError(state.error) })} <button type="button" className="button small" onClick={() => void store.refresh()}>{t('重试')}</button></p>}
      {screen}
    </main>
  </div>;
}

export function Lab({ bridge }: { bridge: LabBridge }) {
  const store = useMemo(() => createLabStore(bridge), [bridge]);
  const state = useSyncExternalStore(store.subscribe, store.getState);
  useEffect(() => { store.start(); return () => store.stop(); }, [store]);
  const { appearance } = state, theme = appearance?.theme, reading = !state.experiments && !state.error, slow = useSlow(reading && appearance !== null);
  useLayoutEffect(() => { if (theme) applyTheme(theme); }, [theme]);
  // The spinner of lab.html stays until the owner's theme and language are known and, for a moment, until the experiments are in.
  if (!appearance || reading && !slow) return null;
  // The language is set while rendering, before the children read it, as the main window does.
  applyLanguage(appearance.language);
  return <LabView state={state} store={store} bridge={bridge} named actions={{ minimize: () => bridge.minimize(), maximize: () => bridge.maximize(), close: () => bridge.close() }} />;
}
