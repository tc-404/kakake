import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle, ArrowRight, Box, Copy, EyeOff, Loader2, Plug, RefreshCw, Cable, Package, Plus,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import type { ConnectionStatus } from '@/lib/types';
import { resolveConnVisual, sortConnectionsForList, connLabelKey } from '@/lib/conn-status';
import { useEventSource } from '@/lib/sse';
import { copyToClipboard } from '@/lib/clipboard';
import { cn } from '@/lib/utils';
import { t, useT } from '@/lib/i18n';
import { DASHBOARD_WIDGET_IDS } from '@/lib/nav-layout';
import { useLayoutEdit } from '@/lib/layout-edit';
import { Button } from '@/components/ui/button';
import { ForwardReconnectDialog } from '@/components/forward-reconnect-dialog';
import { StatCard, StatCardSkeleton, type StatTone } from '@/components/stat-card';
import { StatusPill } from '@/components/status-pill';
import { SystemMonitorPanel } from '@/components/system-monitor-panel';
import { DashboardWidget } from '@/components/dashboard-widget';
import { errText } from '@/lib/server-error';

function copyText(text: string) {
  void copyToClipboard(text).then((ok) => {
    if (ok) toast.success(t('tip.copied'));
    else toast.error(t('dashboard.copyFailed'));
  });
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function connAddress(conn: ConnectionStatus): string {
  if (conn.type === 'telegram') {
    // Telegram 没有 ws 监听地址：优先显示机器人用户名，其次 webhook 回调地址
    if (conn.telegramBotUsername) return `@${conn.telegramBotUsername}`;
    if (conn.telegramWebhookUrl) return conn.telegramWebhookUrl;
    return conn.telegramSummary || t('connections.tg.dash');
  }
  if (conn.type === 'weixin_bot') {
    return conn.weixinSummary || conn.weixinAccountId || t('dashboard.notLoggedIn');
  }
  if (conn.type === 'qq_official') {
    if (conn.mode === 'https') {
      const base = (conn.webhookBaseUrl || '').trim().replace(/\/+$/, '');
      // 没填公网域名时不要拿本机地址冒充回调地址：开放平台只接受公网 HTTPS
      if (base) return `${base}/gfbot/${conn.id}`;
      return conn.qqSummary || (conn.appId ? `AppID ${conn.appId}` : '—');
    }
    return conn.appId ? `AppID ${conn.appId}` : '—';
  }
  return conn.listenUrl || '—';
}

const STAT_WIDGET_IDS = ['stat.listen', 'stat.connected', 'stat.plugins', 'stat.loaded'] as const;

export default function DashboardPage() {
  const navigate = useNavigate();
  const t = useT();
  const { editing, layoutReady, hiddenWidgets } = useLayoutEdit();
  const [connections, setConnections] = useState<ConnectionStatus[]>([]);
  const [stats, setStats] = useState({ plugins: 0, loaded: 0 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [updatedAt, setUpdatedAt] = useState(0);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [forwardConn, setForwardConn] = useState<ConnectionStatus | null>(null);
  /** 「更新于」要跟标题同行；放不下时整段隐藏而不是截断换行 */
  const connTitleRowRef = useRef<HTMLDivElement>(null);
  const connTitleRef = useRef<HTMLHeadingElement>(null);
  const connUpdatedProbeRef = useRef<HTMLSpanElement>(null);
  const [showUpdatedAt, setShowUpdatedAt] = useState(true);
  const updatedText = updatedAt > 0 ? t('dashboard.updatedAt', { time: formatClock(updatedAt) }) : '';

  const isActive = (id: string) => !hiddenWidgets.has(id);
  const connectionsActive = isActive('connections');
  const anyStatActive = STAT_WIDGET_IDS.some(isActive);
  /** 状态接口只服务统计卡与连接状态；这些组件全隐藏/冻结时不请求、不处理 SSE */
  const needsStatus = connectionsActive || anyStatActive;
  const showStats = editing || anyStatActive;
  const showConnections = editing || connectionsActive;
  const allWidgetsHidden = !editing && DASHBOARD_WIDGET_IDS.every((id) => hiddenWidgets.has(id));

  /** status 拉取的唯一落点：首挂载与手动刷新/重连共用，避免两份 setState 写散 */
  const fetchStatus = useCallback(async () => {
    const s = await api.status();
    setConnections(sortConnectionsForList(s.connections));
    setStats({
      plugins: s.plugins.length,
      loaded: s.plugins.filter((p) => p.loaded).length,
    });
    setUpdatedAt(Date.now());
    setLoadError('');
  }, []);

  const load = async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    setLoadError('');
    try {
      await fetchStatus();
    } catch (e) {
      const msg = errText(e);
      setLoadError(msg);
      if (!opts?.silent) toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!layoutReady || !needsStatus) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetchStatus()
      .catch((e) => {
        if (!cancelled) {
          const msg = errText(e);
          setLoadError(msg);
          toast.error(msg);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchStatus, layoutReady, needsStatus]);

  useLayoutEffect(() => {
    if (!updatedText || !layoutReady) return;
    const row = connTitleRowRef.current;
    const title = connTitleRef.current;
    const probe = connUpdatedProbeRef.current;
    if (!row || !title || !probe) return;
    const measure = () => {
      // 标题 + gap-2(8px) + 更新时间完整宽度必须放进标题行可用宽度；放不下就整段不显示
      const fits = title.offsetWidth + 8 + probe.offsetWidth <= row.clientWidth;
      setShowUpdatedAt((prev) => (prev === fits ? prev : fits));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    ro.observe(title);
    if (document.fonts?.ready) void document.fonts.ready.then(measure).catch(() => {});
    return () => ro.disconnect();
  }, [updatedText, layoutReady, editing]);

  useEventSource((msg) => {
    if (msg.type !== 'status') return;
    if (!layoutReady || !needsStatus) return;
    const data = msg.data as {
      connections?: ConnectionStatus[];
      plugins?: Array<{ id: string; loaded: boolean; enable: boolean }>;
    };
    if (data.connections) {
      setConnections(sortConnectionsForList(data.connections));
      setLoadError('');
      setUpdatedAt(Date.now());
    }
    // 后台插件加载完成后会推来 plugins 数组，首页统计要跟着刷新
    if (Array.isArray(data.plugins)) {
      setStats({
        plugins: data.plugins.length,
        loaded: data.plugins.filter((p) => p.loaded).length,
      });
      setUpdatedAt(Date.now());
    }
  });

  const connected = connections.filter((c) => c.connected).length;
  const failed = connections.filter((c) => resolveConnVisual(c).failed).length;
  const pluginsUnloaded = Math.max(0, stats.plugins - stats.loaded);
  const initialLoading = loading && connections.length === 0 && stats.plugins === 0 && !loadError;
  const showError = Boolean(loadError) && connections.length === 0;
  const showListSkeleton = loading && connections.length === 0 && !showError;

  const connectionTone: StatTone = connections.length === 0
    ? 'slate'
    : connected === connections.length
      ? 'emerald'
      : failed > 0
        ? 'red'
        : connected > 0
          ? 'amber'
          : 'slate';
  const loadedTone: StatTone = stats.plugins === 0
    ? 'slate'
    : stats.loaded === stats.plugins
      ? 'emerald'
      : stats.loaded > 0
        ? 'amber'
        : 'slate';

  const retry = async (conn: ConnectionStatus) => {
    setRetryingId(conn.id);
    try {
      if (!conn.enable) {
        await api.connections.toggle(conn.id);
      } else {
        await api.connections.reconnect(conn.id);
      }
      toast.success(t(conn.enable ? 'dashboard.reconnectTriggered' : 'dashboard.enabledAndConnected'));
      await load({ silent: true });
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setRetryingId(null);
    }
  };

  // 布局未从后端拉回前不挂载任何组件，避免“已隐藏”的组件先发一轮请求再消失
  if (!layoutReady) {
    return (
      <div className="space-y-6 md:space-y-7">
        <div data-tour="dashboard-stats" className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
          <StatCardSkeleton className="kk-stagger-item kk-stagger-2" />
          <StatCardSkeleton className="kk-stagger-item kk-stagger-3" />
          <StatCardSkeleton className="kk-stagger-item kk-stagger-4" />
          <StatCardSkeleton className="kk-stagger-item kk-stagger-5" />
        </div>
        <div className="grid gap-2.5 md:grid-cols-2">
          <div className="kk-card kk-stagger-item kk-stagger-7 h-[4.25rem] animate-pulse rounded-[1.15rem]" />
          <div className="kk-card kk-stagger-item kk-stagger-8 h-[4.25rem] animate-pulse rounded-[1.15rem]" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 md:space-y-7">
      {/* 「概览」标题已由顶栏显示，这里直接从内容开始 */}
      {showStats ? (
        initialLoading ? (
          <div data-tour="dashboard-stats" className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
            <StatCardSkeleton className="kk-stagger-item kk-stagger-2" />
            <StatCardSkeleton className="kk-stagger-item kk-stagger-3" />
            <StatCardSkeleton className="kk-stagger-item kk-stagger-4" />
            <StatCardSkeleton className="kk-stagger-item kk-stagger-5" />
          </div>
        ) : (
          <div data-tour="dashboard-stats" className="grid grid-cols-2 gap-2 sm:gap-3 lg:grid-cols-4">
            <DashboardWidget id="stat.listen" className="kk-stagger-item kk-stagger-2">
              <StatCard
                className="h-full"
                tourId="dash-stat-listen"
                label={t('dashboard.listenConfig')}
                value={showError ? '—' : connections.length}
                icon={Plug}
                tone="sky"
                hint={showError ? undefined : t('dashboard.manageConnections')}
                onClick={() => navigate('/connections')}
              />
            </DashboardWidget>
            <DashboardWidget id="stat.connected" className="kk-stagger-item kk-stagger-3">
              <StatCard
                className="h-full"
                tourId="dash-stat-connected"
                label={t('dashboard.connectedIn')}
                value={showError ? '—' : connected}
                icon={Cable}
                tone={showError ? 'slate' : connectionTone}
                hint={showError || connections.length === 0
                  ? undefined
                  : failed > 0
                    ? t('dashboard.connectionsFailed', { n: failed })
                    : t('dashboard.connectionsTotal', { n: connections.length })}
                hintDanger={failed > 0}
                onClick={() => navigate('/connections')}
              />
            </DashboardWidget>
            <DashboardWidget id="stat.plugins" className="kk-stagger-item kk-stagger-4">
              <StatCard
                className="h-full"
                tourId="dash-stat-plugins"
                label={t('dashboard.pluginTotal')}
                value={showError ? '—' : stats.plugins}
                icon={Package}
                tone="violet"
                hint={showError ? undefined : t('dashboard.managePlugins')}
                onClick={() => navigate('/plugins')}
              />
            </DashboardWidget>
            <DashboardWidget id="stat.loaded" className="kk-stagger-item kk-stagger-5">
              <StatCard
                className="h-full"
                tourId="dash-stat-loaded"
                label={t('dashboard.loaded')}
                value={showError ? '—' : stats.loaded}
                icon={Box}
                tone={showError ? 'slate' : loadedTone}
                hint={showError || stats.plugins === 0
                  ? undefined
                  : pluginsUnloaded > 0
                    ? t('dashboard.pluginsUnloaded', { n: pluginsUnloaded })
                    : t('dashboard.pluginsAllLoaded')}
                hintDanger={false}
                onClick={() => navigate('/plugins')}
              />
            </DashboardWidget>
          </div>
        )
      ) : null}

      {showConnections ? (
        <DashboardWidget id="connections" tourId="dashboard-connections" className="kk-stagger-item kk-stagger-6 space-y-3">
          <div className={cn('flex items-center justify-between gap-3', editing && 'pr-9')}>
            <div ref={connTitleRowRef} className="relative flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
              <h2 ref={connTitleRef} className="flex shrink-0 items-center gap-2 text-base font-semibold">
                <Cable className="h-4 w-4 text-primary" />
                <span>{t('dashboard.connectionStatus')}</span>
              </h2>
              {updatedText ? (
                <span
                  ref={connUpdatedProbeRef}
                  aria-hidden
                  className="pointer-events-none invisible absolute left-0 top-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
                >
                  {updatedText}
                </span>
              ) : null}
              {updatedText && showUpdatedAt ? (
                <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                  {updatedText}
                </span>
              ) : null}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={() => navigate('/connections')}
            >
              {t('dashboard.manageConnections')} <ArrowRight className="h-3.5 w-3.5" />
            </Button>
          </div>

          {showError ? (
            <div className="kk-card flex flex-col items-center gap-3 rounded-[1.15rem] px-5 py-8 text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-red-500/15 text-red-600">
                <AlertTriangle className="h-5 w-5" />
              </span>
              <div>
                <p className="text-sm font-semibold text-foreground">{t('dashboard.loadFailed')}</p>
                <p className="mx-auto mt-1 max-w-md text-xs text-muted-foreground">{t('dashboard.loadFailedDesc')}</p>
                {loadError ? <p className="mx-auto mt-1 max-w-md break-all text-[11px] text-muted-foreground/80">{loadError}</p> : null}
              </div>
              <Button size="sm" onClick={() => void load()}>
                <RefreshCw className="h-3.5 w-3.5" />
                {t('dashboard.reload')}
              </Button>
            </div>
          ) : showListSkeleton ? (
            <div className="grid gap-2.5 md:grid-cols-2">
              <div className="kk-card h-[4.25rem] animate-pulse rounded-[1.15rem]" />
              <div className="kk-card h-[4.25rem] animate-pulse rounded-[1.15rem]" />
            </div>
          ) : connections.length === 0 ? (
            <div className="kk-card flex flex-col items-center gap-3 rounded-[1.15rem] px-5 py-10 text-center">
              <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-teal-500/15 text-teal-600">
                <Plug className="h-5 w-5" />
              </span>
              <div>
                <p className="text-sm font-semibold text-foreground">{t('dashboard.emptyTitle')}</p>
                <p className="mt-1 text-xs text-muted-foreground">{t('dashboard.emptyDesc')}</p>
              </div>
              <Button size="sm" onClick={() => navigate('/connections')}>
                <Plus className="h-3.5 w-3.5" />
                {t('dashboard.addFirstConnection')}
              </Button>
            </div>
          ) : (
            <div className="grid gap-2.5 md:grid-cols-2">
              {connections.map((conn, index) => {
                const vis = resolveConnVisual(conn);
                // 后端给的 modeLabel / typeLabel 是中文常量，英文模式下要换成字典文案
                const kindKey = connLabelKey(conn.modeLabel) ?? connLabelKey(conn.typeLabel);
                const kindText = kindKey ? t(kindKey) : (conn.modeLabel || conn.typeLabel);
                const addr = connAddress(conn);
                const canCopy = !(
                  (conn.type === 'qq_official' && conn.mode !== 'https')
                  || (conn.type === 'qq_official' && !String(conn.webhookBaseUrl || '').trim())
                  || conn.type === 'weixin_bot'
                );
                const openCard = () => {
                  if (conn.type !== 'qq_official' && conn.type !== 'weixin_bot'
                    && (conn.mode === 'forward' || conn.mode === 'http_client')) {
                    setForwardConn(conn);
                  } else {
                    navigate('/connections');
                  }
                };
                const failDetail = conn.type === 'telegram'
                  ? (conn.telegramWebhookInfo?.last_error_message || '').trim()
                  : '';

                return (
                  <article
                    key={conn.id}
                    className={cn(
                      'kk-card kk-card-interactive relative rounded-[1.15rem] px-4 py-3',
                      /*
                       * 状态描边走 outline，不能用 ring-1：
                       * Tailwind 的 ring-* 是靠 box-shadow 实现的，落在 utilities 层，
                       * 会把 .kk-glass / .kk-card 的 box-shadow: var(--glass-shadow)
                       * 整条盖掉（连 hover 的 --glass-shadow-hover 一起失效）——
                       * 表现为「只有不带 ring 的未启用卡片有阴影，已连接 / 失败都没阴影」。
                       * outline 不参与 box-shadow，阴影照常，描边也照常跟随圆角。
                       */
                      vis.key === 'connected' && 'outline outline-2 outline-emerald-400/40',
                      vis.key === 'failed' && 'outline outline-2 outline-red-400/50',
                    )}
                    style={{ animationDelay: `${0.55 + Math.min(index, 6) * 0.08}s` }}
                  >
                    {/* 整卡可点用独立的覆盖按钮，避免按钮套按钮；内容层穿透点击，内部控件恢复可点 */}
                    <button
                      type="button"
                      aria-label={t('dashboard.openConnection', { name: conn.name })}
                      onClick={openCard}
                      className="absolute inset-0 z-0 cursor-pointer rounded-[1.15rem] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/70"
                    />
                    <div className="pointer-events-none relative z-10 flex flex-col gap-2">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-center gap-2">
                            <h3 className="truncate text-sm font-semibold text-foreground">{conn.name}</h3>
                            <span className="shrink-0 rounded-md bg-white/35 px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                              {kindText}
                            </span>
                          </div>
                          <div className="mt-1 flex min-w-0 items-center gap-1">
                            {/* 用 span 而不是 code：全局字体渐变只染元素、code 标签被刻意排除
                                （代码块不吃墨色），这里只是等宽地址文本，应该跟着字体角色走 */}
                            <span
                              title={addr}
                              className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground"
                            >
                              {addr}
                            </span>
                            {canCopy ? (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                aria-label={t('dashboard.copyAddress')}
                                title={t('dashboard.copyAddress')}
                                className="pointer-events-auto h-7 w-7 shrink-0"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  copyText(addr);
                                }}
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </Button>
                            ) : null}
                          </div>
                        </div>
                        <StatusPill status={vis.key} label={t(vis.msgKey)} className="shrink-0" />
                      </div>

                      {vis.failed ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-red-500/10 px-3 py-1.5 text-xs text-red-700">
                          <span className="min-w-0 flex-1 truncate" title={failDetail || undefined}>
                            {failDetail || (
                              ((conn.mode === 'forward' || conn.mode === 'http_client')
                                && (conn.reconnectAttempts ?? 0) > 0)
                                ? t('dashboard.retriedTimes', { n: conn.reconnectAttempts })
                                : t('dashboard.connErrorRetry')
                            )}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            /* kk-ink-plain：重试是失败态的语义红，不参与全局字体渐变 */
                            className="pointer-events-auto h-7 text-red-700 hover:bg-red-50/60 kk-ink-plain"
                            disabled={retryingId === conn.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              void retry(conn);
                            }}
                          >
                            {retryingId === conn.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3.5 w-3.5" />
                            )}
                            {t('btn.retry')}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </DashboardWidget>
      ) : null}

      <SystemMonitorPanel className="kk-stagger-item kk-stagger-8" />

      {allWidgetsHidden ? (
        <div className="kk-card flex flex-col items-center gap-2 rounded-[1.15rem] px-5 py-8 text-center text-muted-foreground">
          <EyeOff className="h-5 w-5" />
          <p className="text-xs">{t('dashboard.allHidden')}</p>
        </div>
      ) : null}

      <ForwardReconnectDialog
        open={!!forwardConn}
        conn={forwardConn}
        onClose={() => setForwardConn(null)}
        onSaved={() => void load({ silent: true })}
      />
    </div>
  );
}
