import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle, BookOpen, ChevronDown, ExternalLink, History, Loader2, Minus, PencilLine, Plus, RefreshCw,
} from 'lucide-react';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type {
  QqDocsAddedSection, QqDocsChangedPage, QqDocsChangedSection, QqDocsPageRef, QqDocsReport,
  QqDocsWatchState,
} from '@/lib/types';
import { errText, resText } from '@/lib/server-error';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

type Tag = 'tools.qqDocsAddedSections' | 'tools.qqDocsRemovedSections' | 'tools.qqDocsChangedSections';

function SectionTag({ kind }: { kind: 'added' | 'removed' | 'changed' }) {
  const t = useT();
  const key: Tag = kind === 'added'
    ? 'tools.qqDocsAddedSections'
    : kind === 'removed'
      ? 'tools.qqDocsRemovedSections'
      : 'tools.qqDocsChangedSections';
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium',
        kind === 'added' ? 'bg-teal-500/15 text-teal-800'
          : kind === 'removed' ? 'bg-rose-500/15 text-rose-700'
            : 'bg-amber-500/15 text-amber-800',
      )}
    >
      {kind === 'added' ? <Plus className="h-3 w-3" /> : kind === 'removed' ? <Minus className="h-3 w-3" /> : <PencilLine className="h-3 w-3" />}
      {t(key)}
    </span>
  );
}

function SectionHeading({ kind, heading, level, path }: { kind: 'added' | 'removed' | 'changed'; heading: string; level: number; path?: string }) {
  const t = useT();
  return (
    <p className="mb-1.5 flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-slate-700">
      <SectionTag kind={kind} />
      {level > 0 ? <span className="shrink-0 text-[10px] text-slate-400">H{level}</span> : null}
      <span className="min-w-0 break-all">{heading || t('tools.qqDocsNoTitle')}</span>
      {path ? <span className="min-w-0 break-all text-[10px] font-normal text-slate-400">· {path}</span> : null}
    </p>
  );
}

function addedSectionBlock(s: QqDocsAddedSection, i: number) {
  return (
    <div key={`add-${i}`} className="rounded-lg border border-white/25 bg-white/10 p-2">
      <SectionHeading kind="added" heading={s.heading} level={s.level} path={s.path} />
      {s.lines.length ? (
        <div className="kk-scroll max-h-64 overflow-auto rounded-md bg-teal-500/5 p-1.5 font-mono text-[11px] leading-relaxed text-teal-900">
          {s.lines.map((line, li) => (
            <div key={li} className="whitespace-pre-wrap break-all">{line ? `+ ${line}` : '+'}</div>
          ))}
        </div>
      ) : null}
      {s.truncatedLines ? <p className="mt-1 text-[10px] text-amber-700">…</p> : null}
    </div>
  );
}

function removedSectionBlock(s: QqDocsAddedSection, i: number) {
  return (
    <div key={`rm-${i}`} className="rounded-lg border border-white/25 bg-white/10 p-2">
      <SectionHeading kind="removed" heading={s.heading} level={s.level} path={s.path} />
      {s.lines.length ? (
        <div className="kk-scroll max-h-64 overflow-auto rounded-md bg-rose-500/5 p-1.5 font-mono text-[11px] leading-relaxed text-rose-800">
          {s.lines.map((line, li) => (
            <div key={li} className="whitespace-pre-wrap break-all">{line ? `- ${line}` : '-'}</div>
          ))}
        </div>
      ) : null}
      {s.truncatedLines ? <p className="mt-1 text-[10px] text-amber-700">…</p> : null}
    </div>
  );
}

function changedSectionBlock(s: QqDocsChangedSection, i: number) {
  return (
    <div key={`ch-${i}`} className="rounded-lg border border-white/25 bg-white/10 p-2">
      <SectionHeading kind="changed" heading={s.heading} level={s.level} path={s.path} />
      <div className="kk-scroll max-h-72 overflow-auto rounded-md bg-white/20 p-1.5 font-mono text-[11px] leading-relaxed">
        {s.removed.map((line, li) => (
          <div key={`r${li}`} className="whitespace-pre-wrap break-all bg-rose-500/10 px-1 text-rose-800">{line ? `- ${line}` : '-'}</div>
        ))}
        {s.added.map((line, li) => (
          <div key={`a${li}`} className="whitespace-pre-wrap break-all bg-teal-500/10 px-1 text-teal-900">{line ? `+ ${line}` : '+'}</div>
        ))}
      </div>
      {s.truncatedLines ? <p className="mt-1 text-[10px] text-amber-700">…</p> : null}
    </div>
  );
}

function ChangedPageCard({ page, defaultOpen }: { page: QqDocsChangedPage; defaultOpen: boolean }) {
  const t = useT();
  const addedLines = page.changedSections.reduce((n, s) => n + s.added.length, 0);
  const removedLines = page.changedSections.reduce((n, s) => n + s.removed.length, 0);
  const sectionCount = page.addedSections.length + page.removedSections.length + page.changedSections.length;
  const hadTruncation = [...page.addedSections, ...page.removedSections, ...page.changedSections].some((s) => s.truncatedLines);
  return (
    <details open={defaultOpen} className="group rounded-xl border border-white/30 bg-white/15">
      <summary className="flex cursor-pointer list-none items-center gap-2 p-3 transition-colors hover:bg-white/15 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium text-slate-800" title={page.title}>
            {page.title || t('tools.qqDocsNoTitle')}
          </span>
          <span className="mt-0.5 block truncate font-mono text-[10px] text-slate-400" title={page.key}>{page.key}</span>
        </span>
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1 text-[10px] tabular-nums">
          {page.addedSections.length ? <span className="rounded-full bg-teal-500/15 px-1.5 py-0.5 text-teal-800">+{page.addedSections.length} 节</span> : null}
          {page.removedSections.length ? <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 text-rose-700">-{page.removedSections.length} 节</span> : null}
          {page.changedSections.length ? <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-amber-800">~{page.changedSections.length} 节</span> : null}
          {addedLines || removedLines ? (
            <span className="hidden sm:inline text-slate-400">
              {addedLines ? t('tools.qqDocsLinesAdded', { n: addedLines }) : ''}
              {addedLines && removedLines ? ' / ' : ''}
              {removedLines ? t('tools.qqDocsLinesRemoved', { n: removedLines }) : ''}
            </span>
          ) : null}
        </span>
        <span className="shrink-0 text-[10px] text-slate-400">{t('tools.qqDocsSectionsCount', { n: sectionCount })}</span>
        <span aria-hidden className="shrink-0 text-slate-400 transition-transform group-open:rotate-180">▾</span>
      </summary>
      <div className="flex flex-col gap-2.5 border-t border-white/25 p-3">
        <a
          href={page.url}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex w-fit items-center gap-1 text-[11px] text-teal-700 hover:underline"
        >
          {t('tools.qqDocsOpenDocs')} <ExternalLink className="h-3 w-3" />
        </a>
        {page.addedSections.map(addedSectionBlock)}
        {page.removedSections.map(removedSectionBlock)}
        {page.changedSections.map(changedSectionBlock)}
        {hadTruncation ? <p className="text-[10px] text-amber-700">{t('tools.qqDocsTruncated')}</p> : null}
      </div>
    </details>
  );
}

function PageList({ kind, title, pages }: { kind: 'added' | 'removed'; title: string; pages: QqDocsPageRef[] }) {
  const t = useT();
  return (
    <section className="kk-glass flex flex-col gap-2 rounded-2xl border border-white/40 p-3.5">
      <h3 className={cn('text-xs font-semibold', kind === 'added' ? 'text-teal-800' : 'text-rose-700')}>
        {title}
      </h3>
      <div className="flex flex-col gap-1">
        {pages.map((p) => (
          <div key={p.key} className="flex items-center gap-2 rounded-lg bg-white/20 px-2.5 py-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[11px] font-medium text-slate-800" title={p.title}>
                {p.title || t('tools.qqDocsNoTitle')}
              </span>
              <span className="block truncate font-mono text-[10px] text-slate-400" title={p.url}>{p.url}</span>
            </span>
            {typeof p.sectionCount === 'number' ? (
              <span className="shrink-0 text-[10px] text-slate-400">{t('tools.qqDocsSectionsCount', { n: p.sectionCount })}</span>
            ) : null}
            <a
              href={p.url}
              target="_blank"
              rel="noreferrer noopener"
              className="shrink-0 rounded-md p-1 text-teal-700 hover:bg-white/30"
              title={t('tools.qqDocsOpenDocs')}
              aria-label={t('tools.qqDocsOpenDocs')}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        ))}
      </div>
    </section>
  );
}

function SummaryStat({ label, value, tone }: { label: string; value: number; tone: 'teal' | 'rose' | 'amber' | 'slate' | 'muted' }) {
  return (
    <div className="flex flex-col items-center justify-center gap-0.5 rounded-xl border border-white/30 bg-white/20 px-2 py-2.5">
      <span className={cn(
        'text-lg font-semibold tabular-nums leading-none',
        tone === 'teal' ? 'text-teal-700'
          : tone === 'rose' ? 'text-rose-600'
            : tone === 'amber' ? 'text-amber-700'
              : tone === 'slate' ? 'text-slate-700'
                : 'text-slate-400',
      )}>
        {value}
      </span>
      <span className="text-[10px] text-slate-500">{label}</span>
    </div>
  );
}

function DocsReportView({ report, historyCount = 0 }: { report: QqDocsReport; historyCount?: number }) {
  const t = useT();
  const { summary } = report;

  if (report.baseline) {
    return (
      <div className="flex flex-col gap-3">
        <div className="kk-glass flex items-center gap-3 rounded-2xl border border-teal-300/50 bg-teal-500/10 p-4">
          <BookOpen className="h-5 w-5 shrink-0 text-teal-700" />
          <div className="min-w-0">
            <p className="text-sm font-medium text-teal-900">{t('tools.qqDocsBaselineCreated', { n: summary.totalPages })}</p>
            <p className="mt-0.5 text-[11px] text-slate-500">{t('tools.qqDocsFirstBaselineHint')}</p>
          </div>
        </div>
        {report.failedPages.length > 0 ? (
          <section className="kk-glass flex flex-col gap-1.5 rounded-2xl border border-amber-300/60 bg-amber-500/10 p-3.5">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-amber-800">
              <AlertTriangle className="h-3.5 w-3.5" /> {t('tools.qqDocsFailedPages', { n: report.failedPages.length })}
            </h3>
            {report.failedPages.map((f) => (
              <div key={f.url} className="text-[10px] leading-relaxed text-amber-800">
                <span className="break-all font-mono">{f.url}</span> — <span className="break-all">{f.error}</span>
              </div>
            ))}
          </section>
        ) : null}
      </div>
    );
  }

  const changedCount = summary.added + summary.removed + summary.changed;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-5 gap-2">
        <SummaryStat label={t('tools.qqDocsSummaryAdded')} value={summary.added} tone={summary.added ? 'teal' : 'muted'} />
        <SummaryStat label={t('tools.qqDocsSummaryRemoved')} value={summary.removed} tone={summary.removed ? 'rose' : 'muted'} />
        <SummaryStat label={t('tools.qqDocsSummaryChanged')} value={summary.changed} tone={summary.changed ? 'amber' : 'muted'} />
        <SummaryStat label={t('tools.qqDocsSummaryUnchanged')} value={summary.unchanged} tone="slate" />
        <SummaryStat label={t('tools.qqDocsSummaryFailed')} value={summary.failed} tone={summary.failed ? 'rose' : 'muted'} />
      </div>

      {changedCount === 0 ? (
        <div className="kk-glass flex flex-col gap-1 rounded-2xl border border-teal-300/50 bg-teal-500/10 p-4 text-sm text-teal-900">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 shrink-0 text-teal-700" />
            {t('tools.qqDocsNoChanges')}
          </div>
          {historyCount > 0 ? (
            <p className="pl-6 text-[11px] leading-relaxed text-teal-800/80">{t('tools.qqDocsHistoryKeptHint')}</p>
          ) : null}
        </div>
      ) : null}

      {report.addedPages.length > 0 ? (
        <PageList kind="added" title={t('tools.qqDocsAddedPages', { n: report.addedPages.length })} pages={report.addedPages} />
      ) : null}
      {report.removedPages.length > 0 ? (
        <PageList kind="removed" title={t('tools.qqDocsRemovedPages', { n: report.removedPages.length })} pages={report.removedPages} />
      ) : null}

      {report.changedPages.length > 0 ? (
        <section className="flex flex-col gap-2">
          <h3 className="text-xs font-semibold text-slate-600">{t('tools.qqDocsChangedPages', { n: report.changedPages.length })}</h3>
          {report.changedPages.map((p, i) => (
            <ChangedPageCard key={p.key} page={p} defaultOpen={i === 0} />
          ))}
          {report.omittedChangedDetails ? (
            <p className="text-[10px] text-amber-700">
              {t('tools.qqDocsOmittedChanged', { n: report.omittedChangedDetails })}
            </p>
          ) : null}
          {report.truncated ? <p className="text-[10px] text-amber-700">{t('tools.qqDocsTruncated')}</p> : null}
        </section>
      ) : null}

      {report.failedPages.length > 0 ? (
        <section className="kk-glass flex flex-col gap-1.5 rounded-2xl border border-amber-300/60 bg-amber-500/10 p-3.5">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-amber-800">
            <AlertTriangle className="h-3.5 w-3.5" /> {t('tools.qqDocsFailedPages', { n: report.failedPages.length })}
          </h3>
          {report.failedPages.map((f) => (
            <div key={f.url} className="text-[10px] leading-relaxed text-amber-800">
              <span className="break-all font-mono">{f.url}</span> — <span className="break-all">{f.error}</span>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}

function HistorySection({ history }: { history: QqDocsReport[] }) {
  const t = useT();
  const [openAt, setOpenAt] = useState<number | null>(null);
  if (history.length === 0) return null;
  return (
    <section className="kk-glass flex flex-col gap-2 rounded-2xl border border-white/40 p-3.5">
      <div className="flex items-start gap-2">
        <History className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
        <div className="min-w-0">
          <h3 className="text-xs font-semibold text-slate-700">{t('tools.qqDocsHistoryTitle', { n: history.length })}</h3>
          <p className="mt-0.5 text-[10px] leading-relaxed text-slate-400">{t('tools.qqDocsHistoryHint')}</p>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        {history.map((entry, i) => {
          const open = openAt === i;
          const s = entry.summary;
          return (
            <div key={entry.scannedAt} className="rounded-xl border border-white/30 bg-white/15">
              <button
                type="button"
                onClick={() => setOpenAt(open ? null : i)}
                aria-expanded={open}
                className="flex w-full cursor-pointer items-center gap-2 p-2.5 text-left transition-colors hover:bg-white/20"
              >
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-600">{formatTime(entry.scannedAt)}</span>
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-[10px] tabular-nums">
                  {s.added ? <span className="rounded-full bg-teal-500/15 px-1.5 py-0.5 text-teal-800">+{s.added} 页</span> : null}
                  {s.removed ? <span className="rounded-full bg-rose-500/15 px-1.5 py-0.5 text-rose-700">-{s.removed} 页</span> : null}
                  {s.changed ? <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-amber-800">~{s.changed} 页</span> : null}
                  {s.failed ? <span className="rounded-full bg-rose-500/10 px-1.5 py-0.5 text-rose-700">{t('tools.qqDocsSummaryFailed')} {s.failed}</span> : null}
                </span>
                <span className="shrink-0 text-[10px] text-slate-400">
                  {open ? t('tools.qqDocsHistoryCollapse') : t('tools.qqDocsHistoryExpand')}
                </span>
                <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform', open && 'rotate-180')} />
              </button>
              {open ? (
                <div className="border-t border-white/25 p-3">
                  <DocsReportView report={entry} />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export default function QqDocsWatchTool() {
  const t = useT();
  const [state, setState] = useState<QqDocsWatchState | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [loadError, setLoadError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.tools.qqDocsState();
      setState(res);
      setLoadError('');
      return res;
    } catch (e) {
      setLoadError(errText(e) || t('tools.qqDocsLoadFailed'));
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const running = state?.job.running === true;
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => { void load(); }, 1500);
    return () => clearInterval(id);
  }, [running, load]);

  async function start() {
    if (starting || running) return;
    setStarting(true);
    try {
      const res = await api.tools.qqDocsScan();
      if (!res.ok) {
        toast.error(resText(res) || t('tools.qqDocsScanFailed'));
        return;
      }
      if (res.started === false && res.message) toast.message(res.message);
      await load();
    } catch (e) {
      toast.error(errText(e) || t('tools.qqDocsScanFailed'));
    } finally {
      setStarting(false);
    }
  }

  const job = state?.job;
  const report = state?.report;
  const baseline = state?.baseline;
  const phaseKey = job?.phase === 'discovering' ? 'tools.qqDocsPhaseDiscovering'
    : job?.phase === 'fetching' ? 'tools.qqDocsPhaseFetching'
      : job?.phase === 'diffing' ? 'tools.qqDocsPhaseDiffing'
        : job?.phase === 'error' ? 'tools.qqDocsPhaseError'
          : 'tools.qqDocsPhaseDone';
  const pct = job && job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 pb-4">
      <div className="kk-glass flex flex-col gap-3 rounded-2xl border border-white/40 p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-teal-500/15 text-teal-700 ring-1 ring-teal-500/20">
            <BookOpen className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-slate-800">{t('tools.hubQqDocsTitle')}</p>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">{t('tools.qqDocsIntro')}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-500">
          {baseline ? (
            <span>
              {t('tools.qqDocsBaseline')}：{formatTime(baseline.scannedAt)} · {t('tools.qqDocsPagesCount', { n: baseline.pageCount })}
            </span>
          ) : null}
          {report ? (
            <span>
              {t('tools.qqDocsLastScan')}：{formatTime(report.scannedAt)} · {t('tools.qqDocsDuration', { s: (report.durationMs / 1000).toFixed(1) })}
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-9 gap-2 px-4"
            disabled={running || starting || loading}
            onClick={() => void start()}
          >
            {running || starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {running ? t('tools.qqDocsScanningBtn') : t('tools.qqDocsScanBtn')}
          </Button>
          {running ? <span className="text-[11px] text-slate-500">{t('tools.qqDocsAutoRefresh')}</span> : null}
        </div>

        {running && job ? (
          <div className="rounded-xl border border-white/30 bg-white/15 p-3">
            <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-teal-700" />
                <span className="truncate">{t(phaseKey)} · {job.message}</span>
              </span>
              {job.total > 0 ? (
                <span className="shrink-0 tabular-nums">{t('tools.qqDocsProgress', { done: job.done, total: job.total })}</span>
              ) : null}
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/25">
              <div
                className="h-full rounded-full bg-teal-500/80 transition-[width] duration-300"
                style={{ width: `${job.phase === 'discovering' ? 4 : job.phase === 'diffing' ? 100 : Math.max(2, pct)}%` }}
              />
            </div>
            {job.current ? (
              <p className="mt-1.5 truncate font-mono text-[10px] text-slate-400" title={job.current}>{job.current}</p>
            ) : null}
          </div>
        ) : null}

        {!running && job && job.phase === 'error' && job.message ? (
          <p className="break-all rounded-xl border border-rose-300/60 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700">
            {t('tools.qqDocsPhaseError')}：{job.message}
          </p>
        ) : null}
      </div>

      {loading && !state ? (
        <div className="kk-glass flex items-center justify-center gap-2 rounded-2xl border border-white/40 py-12 text-xs text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" /> {t('open-platform.loading')}
        </div>
      ) : loadError && !state ? (
        <div className="kk-glass flex flex-col items-center gap-2 rounded-2xl border border-white/40 py-8 text-xs text-rose-600">
          <AlertTriangle className="h-5 w-5" />
          <span className="break-all">{loadError}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>{t('open-platform.refetch')}</Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {report ? (
            <DocsReportView report={report} historyCount={state?.history.length ?? 0} />
          ) : (
            <div className="kk-glass flex flex-col items-center gap-2 rounded-2xl border border-dashed border-white/45 px-4 py-10 text-center">
              <BookOpen className="h-7 w-7 text-slate-300" />
              <p className="max-w-lg text-xs leading-relaxed text-slate-500">{t('tools.qqDocsNoReport')}</p>
              <p className="max-w-lg text-[11px] leading-relaxed text-slate-400">{t('tools.qqDocsFirstBaselineHint')}</p>
            </div>
          )}
          <HistorySection history={state?.history ?? []} />
        </div>
      )}
    </div>
  );
}
