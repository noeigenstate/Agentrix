// The running screen: an overall ring, then a card per approach with the model working now and a tile per run that fills in as it finishes. With several
// sources the cards and tiles are grouped by source, each with its own state and spend.
import { memo, useState, useSyncExternalStore } from 'react';
import { Check, Minus, SpinnerGap, Stop, Warning, X } from '@phosphor-icons/react';
import type { LabExperiment, LabRun } from '../../shared/lab-types';
import { currentLanguage, t } from '../../shared/i18n';
import { useNow } from '../../shared/useNow';
import { duration, friendlyError, money, outOf, stateLabel } from './format';
import { ArmName, Panel, Ring, ScrollRegion, Tag } from './Marks';
import { Lanes } from './LaneSection';
import { isDone, progress, ranArms, runsFor } from './results-math';
import { metricOf } from './source-math';
import { METRIC_WORDS } from './source-text';

// A finished run carries a mark as well as a colour: passed, failed, errored and stopped never differ by colour alone.
const TILE_ICONS = { passed: Check, failed: X, error: Warning, stopped: Minus } as const;
const TILE_NAMES: Record<LabRun['state'], () => string> = {
  queued: () => t('排队'), running: () => t('运行中'), passed: () => t('通过'), failed: () => t('未通过'), error: () => t('出错'), stopped: () => t('已停止'),
};
const KEY_RUN: LabRun = { id: '', taskId: '', source: 'history', score: null, arm: 'opus', repeat: 1, state: 'queued', startedAt: null, endedAt: null, activeModel: null, testsPassed: null, testsTotal: null, reviewIssues: null, costUsd: null, outputTokens: null, rework: null };

// Drawn from the run alone, so a run that moves on draws its own tile. language: what t() reads.
export const Tile = memo(function Tile({ run }: { run: LabRun; language?: string }) {
  const Icon = run.state in TILE_ICONS ? TILE_ICONS[run.state as keyof typeof TILE_ICONS] : null, label = TILE_NAMES[run.state]();
  return <span className={`tile ${run.state}`} role="img" aria-label={label} title={run.error ? `${label}: ${friendlyError(run.error)}` : label}>{Icon && <Icon size={12} weight="bold" />}</span>;
});

function ArmCard({ experiment, arm }: { experiment: LabExperiment; arm: LabExperiment['arms'][number] }) {
  const runs = runsFor(experiment, arm), done = runs.filter(isDone).length;
  const working = runs.filter(run => run.state === 'running'), finished = runs.length > 0 && done === runs.length;
  // A run being worked on may not have said its model yet: the card is live all the same.
  const models = [...new Set(working.map(run => run.activeModel).filter((model): model is string => model !== null))];
  return <section className={`arm-card running-card arm-${arm}`} data-active={working.length > 0}>
    <div className="card-head"><ArmName arm={arm} long />{working.length > 0 && <span className="live"><i />{t('运行中')}</span>}</div>
    <Ring share={runs.length ? done / runs.length : 0} size={96} stroke={8}><b className="small-figure">{outOf(done, runs.length)}</b></Ring>
    <div className="models">{models.map(model => <Tag key={model}>{model}</Tag>)}{working.length === 0 && <span className="muted">{finished ? t('已完成') : t('等待中')}</span>}</div>
  </section>;
}

// The cards and the grid of one experiment, or of one source's slice of it.
function Board({ experiment }: { experiment: LabExperiment }) {
  const arms = ranArms(experiment);
  return <>
    <div className="arm-cards">{arms.map(arm => <ArmCard key={arm} experiment={experiment} arm={arm} />)}</div>
    <Panel title={t('运行网格')} hint={t('每个方块是一次运行，完成后填色')}>
      <ScrollRegion label={t('每个任务在每种方案下的运行状态')}>
        <table className="tiles">
          <thead><tr><th>{t('任务')}</th>{arms.map(arm => <th key={arm}><ArmName arm={arm} /></th>)}</tr></thead>
          <tbody>{experiment.tasks.map(task => <tr key={task.id}>
            <th scope="row" className="task-title">{task.title}</th>
            {arms.map(arm => <td key={arm}><span className="tile-row">{[...runsFor(experiment, arm, task.id)].sort((a, b) => a.repeat - b.repeat)
              .map(run => <Tile key={run.id} run={run} language={currentLanguage()} />)}</span></td>)}
          </tr>)}</tbody>
        </table>
      </ScrollRegion>
      <p className="note tile-key">{(['queued', 'running', 'passed', 'failed', 'error'] as const).map(state => <span key={state}><Tile run={{ ...KEY_RUN, state }} />{TILE_NAMES[state]()}</span>)}<span>{METRIC_WORDS[metricOf(experiment)].rule()}</span></p>
    </Panel>
  </>;
}

// data-unseen: the window is hidden or minimized (electron/features/lab/preload.cjs).
const isSeen = () => document.visibilityState !== 'hidden' && !document.documentElement.hasAttribute('data-unseen');
const onVisibility = (change: () => void) => { document.addEventListener('visibilitychange', change); return () => document.removeEventListener('visibilitychange', change); };

// The line whose times count up: the only part drawn each second, and only while the window is seen.
function Pace({ experiment }: { experiment: LabExperiment }) {
  const seen = useSyncExternalStore(onVisibility, isSeen, () => true);
  const { elapsedMs, remainingMs } = progress(experiment, useNow(() => Date.now(), seen));
  return <p>{t('已用 {elapsed} · 预计还需 {left} · 已花 {spent}', { elapsed: duration(elapsedMs), left: duration(remainingMs), spent: money(experiment.spentUsd) })}</p>;
}

export function Running({ experiment, onStop }: { experiment: LabExperiment; onStop: () => Promise<string | null> }) {
  const [stopping, setStopping] = useState(false), [error, setError] = useState<string | null>(null);
  const pace = progress(experiment, 0);
  const stop = async () => { setStopping(true); setError(await onStop()); setStopping(false); };
  return <div className="content">
    <section className="panel overall">
      <Ring share={pace.share} size={144} stroke={12}><b className="figure">{Math.round(pace.share * 100)}%</b><span className="muted">{outOf(pace.done, pace.count)}</span></Ring>
      <div className="overall-text">
        <h2>{stateLabel(experiment.state)}</h2>
        <Pace experiment={experiment} />
        <p className="muted">{t('预算 {budget}：花到这个数就停止，不再开始新的运行，正在进行的运行也会在超出时停下。', { budget: money(experiment.budgetUsd) })}</p>
        {error && <p className="banner" role="alert">{t('停止失败：{message}', { message: friendlyError(error) })}</p>}
      </div>
      <button type="button" className="button" disabled={stopping || experiment.state !== 'running'} aria-busy={stopping} onClick={() => void stop()}>
        {stopping ? <SpinnerGap size={16} className="loading-spinner" /> : <Stop size={16} weight="fill" />}{t('停止')}</button>
    </section>
    {experiment.lanes.length > 1 ? <Lanes experiment={experiment}>{slice => <Board experiment={slice} />}</Lanes>
      : <Board experiment={experiment} />}
  </div>;
}
