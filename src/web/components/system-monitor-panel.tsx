import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react';
import {
  Activity, Info, MonitorSmartphone, Cpu,
  Clock, Timer, ChevronDown, type LucideIcon,
} from 'lucide-react';
import { api } from '@/lib/api';
import { SparklineCard } from '@/components/system-metric-cards';
import { DiskCard } from '@/components/disk-card';
import { DashboardWidget } from '@/components/dashboard-widget';
import { useLayoutEdit } from '@/lib/layout-edit';
import { cn } from '@/lib/utils';
import { t, useT } from '@/lib/i18n';
import { getPerfMode, perfPollMs, subscribeDeviceTier } from '@/lib/device-tier';
import { isPageScrolling, subscribePageScrolling } from '@/lib/scroll-perf';

const LIVE_SAMPLE_MS = 1000;
const LIVE_WINDOW_MS = 60_000;
const FULL_POLL_MS = 2000;

type Metrics = Awaited<ReturnType<typeof api.systemMetrics>>;
type LiveMetrics = Awaited<ReturnType<typeof api.systemMetricsLive>>;

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 100 || i === 0 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toFixed(digits)} ${units[i]}`;
}

function formatUptime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const HOUR = 3600;
  const DAY = 86400;
  const MONTH = 31 * DAY;

  if (s >= MONTH) {
    const mo = Math.floor(s / MONTH);
    const d = Math.floor((s % MONTH) / DAY);
    const h = Math.floor((s % DAY) / HOUR);
    const m = Math.floor((s % HOUR) / 60);
    const r = s % 60;
    return t('dashboard.uptimeMonths', { mo, d, h, m, r });
  }

  if (s >= 72 * HOUR) {
    const d = Math.floor(s / DAY);
    const h = Math.floor((s % DAY) / HOUR);
    const m = Math.floor((s % HOUR) / 60);
    const r = s % 60;
    return t('dashboard.uptimeDays', { d, h, m, r });
  }

  const h = Math.floor(s / HOUR);
  const m = Math.floor((s % HOUR) / 60);
  const r = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${r}s`;
  return `${r}s`;
}

function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function MiniBar({
  percent,
  tone = 'teal',
}: {
  percent: number;
  
  tone?: 'teal' | 'brand' | 'amber';
}) {
  const pct = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const fill =
    tone === 'brand'
      ? 'bg-brand-400'
      : tone === 'amber'
        ? 'bg-amber-400'
        : 'bg-teal-400';
  return (
    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/45">
      <div
        className={cn('h-full rounded-full transition-[width] duration-500 ease-out', fill)}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

type InfoTone = 'slate' | 'teal' | 'brand' | 'amber';

const INFO_WIDGET_IDS = ['info.os', 'info.cpu', 'info.sysUptime', 'info.runtime'] as const;
/** 系统信息折叠状态的本地记忆：展开后下次进入总览仍保持展开 */
const SYS_INFO_OPEN_KEY = 'kk-dashboard-sys-info-open';

type InfoItem = {
  key: string;
  id: (typeof INFO_WIDGET_IDS)[number];
  label: string;
  value: string;
  sub?: string;
  icon: LucideIcon;
  tone: InfoTone;
  bar?: { percent: number; tone: 'teal' | 'brand' | 'amber' };
  
  wide?: boolean;
};

const TONE_ICON: Record<InfoTone, string> = {
  slate: 'bg-slate-500/15 text-slate-600',
  teal: 'bg-teal-500/15 text-teal-600',
  brand: 'bg-brand-500/15 text-brand-600',
  
  amber: 'bg-amber-500/15 text-amber-600',
};

function InfoCard({ item }: { item: InfoItem }) {
  const Icon = item.icon;
  return (
    <div
      className={cn(
        'kk-glass flex h-full flex-col gap-2 rounded-[1.1rem] p-3.5',
        item.wide && 'sm:col-span-2',
      )}
    >
      <div className="flex items-center gap-2.5">
        <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-xl', TONE_ICON[item.tone])}>
          <Icon className="h-[1.15rem] w-[1.15rem]" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{item.label}</div>
          <div className="truncate text-sm font-semibold text-foreground" title={item.value}>{item.value}</div>
        </div>
      </div>
      {item.sub ? <div className="text-[11px] tabular-nums text-muted-foreground">{item.sub}</div> : null}
      {item.bar ? <MiniBar percent={item.bar.percent} tone={item.bar.tone} /> : null}
    </div>
  );
}

function SystemInfoCards({ metrics }: { metrics: Metrics | null }) {
  const t = useT();
  const { editing, hiddenWidgets } = useLayoutEdit();
  const [sysInfoOpen, setSysInfoOpen] = useState(() => {
    try {
      return localStorage.getItem(SYS_INFO_OPEN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const anyActive = INFO_WIDGET_IDS.some((id) => !hiddenWidgets.has(id));
  if (!editing && !anyActive) return null;

  /** 受控 details：点击标题切换并记住选择；编辑模式下强制展开，便于管理隐藏组件 */
  const toggleSysInfo = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault();
    if (editing) return;
    setSysInfoOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SYS_INFO_OPEN_KEY, next ? '1' : '0');
      } catch { /* 隐私模式等写不进去，只影响本次会话 */ }
      return next;
    });
  };

  const placeholderLabels = [t('dashboard.infoOs'), 'CPU', t('dashboard.infoSysUptime'), t('dashboard.infoRuntime')];

  if (!metrics) {
    return (
      <details className="group space-y-3" open={editing ? true : sysInfoOpen}>
        <summary
          onClick={toggleSysInfo}
          className="cursor-pointer list-none rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/60 [&::-webkit-details-marker]:hidden"
        >
          <SystemInfoHeader />
        </summary>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {INFO_WIDGET_IDS.map((id, i) => (
            <DashboardWidget key={id} id={id}>
              <div className="kk-glass flex h-full items-center gap-2.5 rounded-[1.1rem] p-3.5">
                <span className="h-9 w-9 shrink-0 animate-pulse rounded-xl bg-white/40" />
                <div className="min-w-0 flex-1">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{placeholderLabels[i]}</div>
                  <div className="text-sm text-muted-foreground">{t('dashboard.collecting')}</div>
                </div>
              </div>
            </DashboardWidget>
          ))}
        </div>
      </details>
    );
  }

  const logical = metrics.cpu.cores;
  const physical = metrics.cpu.physicalCores || logical;
  const online = metrics.cpu.coresOnline ?? 0;
  const coreText =
    physical > 0 && logical > physical
      ? t('dashboard.coresWithThreads', { n: physical, m: logical })
      : online > 0 && online < physical
        ? t('dashboard.coresOnline', { n: physical, m: online })
        : t('dashboard.cores', { n: physical });

  const items: InfoItem[] = [
    {
      key: 'os', id: 'info.os', label: t('dashboard.infoOs'), icon: MonitorSmartphone, tone: 'slate',
      value: metrics.host.platformLabel,
      sub: `${metrics.host.arch} · ${metrics.host.hostname || '—'}`,
    },
    {
      key: 'cpu', id: 'info.cpu', label: 'CPU', icon: Cpu, tone: 'teal',
      value: metrics.cpu.model || '—',
      sub: [coreText, metrics.cpu.speedMHz > 0 ? `${metrics.cpu.speedMHz} MHz` : '']
        .filter(Boolean).join(' · '),
    },
    {
      key: 'sysUptime', id: 'info.sysUptime', label: t('dashboard.infoSysUptime'), icon: Timer, tone: 'brand',
      value: metrics.systemUptimeSec != null ? formatUptime(metrics.systemUptimeSec) : '—',
      sub: t('dashboard.infoSinceBoot'),
    },
    {
      key: 'runtime', id: 'info.runtime', label: t('dashboard.infoRuntime'), icon: Clock, tone: 'brand',
      value: formatUptime(metrics.uptimeSec),
      sub: `Node.js ${metrics.host.nodeVersion}`,
    },
  ];

  return (
    <details className="group space-y-3" open={editing ? true : sysInfoOpen}>
      <summary
        onClick={toggleSysInfo}
        className="cursor-pointer list-none rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/60 [&::-webkit-details-marker]:hidden"
      >
        <SystemInfoHeader />
      </summary>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {items.map((item) => (
          <DashboardWidget key={item.id} id={item.id}>
            <InfoCard item={item} />
          </DashboardWidget>
        ))}
      </div>
    </details>
  );
}

function SystemInfoHeader() {
  const t = useT();
  return (
    <div className="flex items-start justify-between gap-2">
      <div>
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <Info className="h-4 w-4 text-primary" />
          <span>{t('dashboard.sysInfoTitle')}</span>
        </h2>
        <p className="text-xs text-muted-foreground">{t('dashboard.sysInfoDesc')}</p>
      </div>
      <ChevronDown className="mt-1 h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-180" />
    </div>
  );
}

export function SystemMonitorPanel({ className }: { className?: string }) {
  const t = useT();
  const { editing, hiddenWidgets } = useLayoutEdit();
  const perfMode = useSyncExternalStore(subscribeDeviceTier, getPerfMode, () => 'auto' as const);
  const sampleMs = perfPollMs(LIVE_SAMPLE_MS);
  const delayMs = Math.round(sampleMs * 1.5);
  const keep = Math.round(LIVE_WINDOW_MS / sampleMs) + Math.ceil(delayMs / sampleMs) + 4;
  const rateLabel = sampleMs >= 1000 ? `${sampleMs / 1000}s` : `${sampleMs}ms`;

  const isActive = (id: string) => !hiddenWidgets.has(id);
  const cpuActive = isActive('monitor.cpu');
  const memActive = isActive('monitor.mem');
  const diskActive = isActive('monitor.disk');
  const infoActiveAny = INFO_WIDGET_IDS.some(isActive);
  /** 1 秒实时采样只服务 CPU / 内存曲线；两者都隐藏或冻结时停掉 */
  const liveNeeded = cpuActive || memActive;
  /** 2 秒完整采样服务磁盘、系统信息，以及 CPU 卡上的核心数提示 */
  const fullNeeded = diskActive || infoActiveAny || cpuActive;

  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  const [live, setLive] = useState<LiveMetrics | null>(null);
  const [cpuSys, setCpuSys] = useState<number[]>([]);
  const [cpuProc, setCpuProc] = useState<number[]>([]);
  const [memSys, setMemSys] = useState<number[]>([]);
  const [memProc, setMemProc] = useState<number[]>([]);
  const cpuSysRef = useRef<number[]>([]);
  const cpuProcRef = useRef<number[]>([]);
  const memSysRef = useRef<number[]>([]);
  const memProcRef = useRef<number[]>([]);

  const [ts, setTs] = useState<number[]>([]);
  const tsRef = useRef<number[]>([]);
  const liveRef = useRef<LiveMetrics | null>(null);
  const metricsHold = useRef<Metrics | null>(null);

  useEffect(() => {
    if (!liveNeeded) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    // 从隐藏/冻结恢复时丢掉暂停前的旧采样，避免 60 秒窗口里混入很久以前的数据
    tsRef.current = [];
    cpuSysRef.current = [];
    cpuProcRef.current = [];
    memSysRef.current = [];
    memProcRef.current = [];
    liveRef.current = null;
    setTs([]);
    setCpuSys([]);
    setCpuProc([]);
    setMemSys([]);
    setMemProc([]);
    setLive(null);
    setError('');

    const flushLive = () => {
      if (liveRef.current) setLive(liveRef.current);
      setTs(tsRef.current);
      setCpuSys(cpuSysRef.current);
      setCpuProc(cpuProcRef.current);
      setMemSys(memSysRef.current);
      setMemProc(memProcRef.current);
    };

    const tick = async () => {
      try {
        const m = await api.systemMetricsLive();
        if (cancelled) return;
        setError('');
        tsRef.current = [...tsRef.current, Date.now()].slice(-keep);
        cpuSysRef.current = [...cpuSysRef.current, clampPercent(m.cpu.systemPercent ?? 0)].slice(-keep);
        cpuProcRef.current = [...cpuProcRef.current, clampPercent(m.cpu.processPercent ?? 0)].slice(-keep);
        memSysRef.current = [...memSysRef.current, clampPercent(m.memory.systemPercent ?? 0)].slice(-keep);
        memProcRef.current = [...memProcRef.current, clampPercent(m.memory.nodePercent ?? 0)].slice(-keep);
        liveRef.current = m;
        // 滚动中只记账、不重渲染。采样仍按原间隔推进，松手后一次刷上。
        if (isPageScrolling()) return;
        flushLive();
      } catch (e) {
        if (!cancelled) setError(String(e).replace(/^Error:\s*/i, '') || t('dashboard.fetchFailed'));
      }
    };

    const start = () => { if (!timer) timer = setInterval(() => void tick(), sampleMs); };
    const stop = () => { if (timer) { clearInterval(timer); timer = undefined; } };

    const syncVisibility = () => {
      if (document.hidden) stop();
      else { void tick(); start(); }
    };

    void tick();
    start();
    document.addEventListener('visibilitychange', syncVisibility);
    const unsubScroll = subscribePageScrolling(() => {
      if (cancelled || isPageScrolling()) return;
      flushLive();
    });
    return () => {
      cancelled = true;
      stop();
      unsubScroll();
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [perfMode, sampleMs, keep, reloadKey, liveNeeded]);

  useEffect(() => {
    if (!fullNeeded) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const tick = async () => {
      try {
        const m = await api.systemMetrics();
        if (cancelled) return;
        if (isPageScrolling()) {
          metricsHold.current = m;
          return;
        }
        setMetrics(m);
      } catch { void 0; }
    };

    const start = () => { if (!timer) timer = setInterval(() => void tick(), perfPollMs(FULL_POLL_MS)); };
    const stop = () => { if (timer) { clearInterval(timer); timer = undefined; } };
    const syncVisibility = () => {
      if (document.hidden) stop();
      else { void tick(); start(); }
    };

    void tick();
    start();
    document.addEventListener('visibilitychange', syncVisibility);
    const unsubScroll = subscribePageScrolling(() => {
      if (cancelled || isPageScrolling() || !metricsHold.current) return;
      setMetrics(metricsHold.current);
      metricsHold.current = null;
    });
    return () => {
      cancelled = true;
      stop();
      unsubScroll();
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [perfMode, reloadKey, fullNeeded]);

  const cores = metrics?.cpu.cores ?? 0;
  const physicalCores = metrics?.cpu.physicalCores || cores;
  const coresOnline = metrics?.cpu.coresOnline ?? 0;
  const coreText = physicalCores > 0
    ? (physicalCores < cores
      ? t('dashboard.coresWithThreads', { n: physicalCores, m: cores })
      : coresOnline > 0 && coresOnline < physicalCores
        ? t('dashboard.coresOnline', { n: physicalCores, m: coresOnline })
        : t('dashboard.cores', { n: physicalCores }))
    : '';

  const showLiveSection = editing || liveNeeded;
  const showDisk = editing || diskActive;
  const showInfo = editing || infoActiveAny;
  if (!showLiveSection && !showDisk && !showInfo) return null;

  return (
    <div data-tour="dashboard-monitor" className={cn('space-y-6', className)}>
      {showLiveSection ? (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-2 text-base font-semibold">
                <Activity className="h-4 w-4 text-primary" />
                <span>{t('dashboard.sysMonitorTitle')}</span>
              </h2>
            </div>
            {error && liveNeeded ? (
              <span className="flex items-center gap-2 text-xs text-destructive">
                <span>{error}</span>
                <button
                  type="button"
                  className="font-medium underline underline-offset-2 hover:no-underline"
                  onClick={() => {
                    setError('');
                    setReloadKey((k) => k + 1);
                  }}
                >
                  {t('btn.retry')}
                </button>
              </span>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <DashboardWidget id="monitor.cpu" contentClassName="h-full">
              <SparklineCard
                label={t('dashboard.cpuUsage')}
                history={cpuSys}
                currentPercent={live?.cpu.systemPercent ?? 0}
                color="rgb(var(--kk-comp-rgb))"
                history2={cpuProc}
                current2={live?.cpu.processPercent ?? 0}
                color2="rgb(var(--kk-comp-alt-rgb))"
                legend={{ primary: t('dashboard.legendSystem'), secondary: t('dashboard.legendProcess') }}
                times={ts}
                windowMs={LIVE_WINDOW_MS}
                delayMs={delayMs}
                windowLabel={t('dashboard.window60s')}
                hint={live ? `${coreText || 'CPU'} · ${t('dashboard.refreshRate', { rate: rateLabel })}` : t('dashboard.collecting')}
              />
            </DashboardWidget>
            <DashboardWidget id="monitor.mem" contentClassName="h-full">
              <SparklineCard
                label={t('dashboard.memUsage')}
                history={memSys}
                currentPercent={live?.memory.systemPercent ?? 0}
                color="rgb(var(--kk-logo-rgb))"
                history2={memProc}
                current2={live?.memory.nodePercent ?? 0}
                color2="rgb(var(--kk-logo-alt-rgb))"
                legend={{ primary: t('dashboard.legendTotalMem'), secondary: t('dashboard.legendProc') }}
                times={ts}
                windowMs={LIVE_WINDOW_MS}
                delayMs={delayMs}
                windowLabel={t('dashboard.window60s')}
                hint={
                  live ? (
                    <>
                      <span>
                        {t('dashboard.memTotalPrefix')} {formatBytes(live.memory.systemUsedBytes)}/{formatBytes(live.memory.systemTotalBytes)}
                      </span>
                      <span className="mx-1">·</span>
                      <span>
                        {t('dashboard.memProcPrefix')} {formatBytes(live.memory.nodeRssBytes)}
                        {live.memory.nodeProcessCount ? ` · ${t('dashboard.memProcCount', { n: live.memory.nodeProcessCount })}` : ''}
                        {t('dashboard.memHeap', { n: formatBytes(live.memory.nodeHeapUsedBytes) })}
                      </span>
                    </>
                  ) : (
                    t('dashboard.collecting')
                  )
                }
              />
            </DashboardWidget>
          </div>
        </section>
      ) : null}

      {showDisk ? (
        <DashboardWidget id="monitor.disk">
          <DiskCard
            disk={metrics?.disk ?? null}
            disks={metrics?.disks}
            appFootprint={metrics?.appFootprint}
          />
        </DashboardWidget>
      ) : null}

      {showInfo ? <SystemInfoCards metrics={metrics} /> : null}
    </div>
  );
}
