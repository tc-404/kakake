import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import { CheckCircle2, CircleAlert, Loader2, RotateCw, XCircle } from 'lucide-react';
import { getPortalRoot } from '@/lib/portal-root';
import { api, type MaintenanceReport } from '@/lib/api';
import { beginRestarting, watchRestartThenReload } from '@/components/update-install-overlay';
import { isKakakeAndroid } from '@/lib/android-download';
import { getKakakeRuntimeBridge } from '@/lib/android-runtime';
import { useT } from '@/lib/i18n';
import { useBrandTitle } from '@/hooks/use-brand-title';
import { cn } from '@/lib/utils';

/** 清浏览器存储：localStorage / sessionStorage / Cache Storage / 自建 IndexedDB 全清。
 *  Cookie 不在清除范围（登录状态保留，重启后自动重连不掉线）；用户确认过才执行。 */
function purgeBrowserStorage(): void {
  try { localStorage.clear(); } catch { /* ignore */ }
  try { sessionStorage.clear(); } catch { /* ignore */ }
  try {
    if (typeof caches !== 'undefined') {
      void caches.keys().then((keys) => keys.forEach((k) => caches.delete(k)));
    }
  } catch { /* ignore */ }
  try {
    if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
      void indexedDB.databases().then((dbs) => {
        for (const db of dbs) {
          if (db?.name) indexedDB.deleteDatabase(db.name);
        }
      });
    }
  } catch { /* ignore */ }
}

/**
 * 顶栏「重启」按钮（设置页置顶栏专用）：点开确认弹窗（清理范围说明 + 浏览器存储勾选），
 * 确认后走维护流程——清理临时缓存 + 全方面自检 + 退出码 86 交启动器重启。
 * 重启等待复用更新遮罩的全局「重启中」层，服务恢复后整页硬刷新。
 */
export function MaintenanceRestartButton() {
  const t = useT();
  const brandTitle = useBrandTitle();
  const [confirming, setConfirming] = useState(false);
  const [clearBrowserStorage, setClearBrowserStorage] = useState(false);
  const [busy, setBusy] = useState(false);

  const doRestart = async () => {
    setBusy(true);
    const android = isKakakeAndroid();

    if (android) {
      // Android 没有桌面启动器接收退出码 86：先确认原生桥接可用，再让后端做清理与自检，
      // 最后交给桥接重启应用。自检报告由新进程启动时的「启动自检」重新生成。
      const bridge = getKakakeRuntimeBridge();
      if (!bridge?.restart) {
        toast.error(t('settings.maintenanceAndroidNoBridge'));
        setBusy(false);
        return;
      }
      try {
        await api.maintenance.restart({ cleanTemp: true, clearBrowserStorage: false }).catch(() => null);
      } catch { /* 后端清理失败也不能挡住重启，原生侧仍会给出反馈 */ }
      toast.message(t('settings.maintenanceAndroidStarted', { brand: brandTitle }));
      // Android 上不再亮全局「重启中」遮罩：应用马上被拉起重启，旧页面的遮罩
      // 没有关闭时机，万一进程没被杀掉就会把界面卡死。Toast + 原生通知足够反馈。
      bridge.restart(clearBrowserStorage);
      return;
    }

    if (clearBrowserStorage) purgeBrowserStorage();
    try {
      const res = await api.maintenance.restart({ cleanTemp: true, clearBrowserStorage });
      if (!res.ok) {
        setBusy(false);
        return;
      }
      // 后端已开始收尾退出（800ms 延迟）；全局遮罩已亮，等服务恢复后整页硬刷新
      beginRestarting();
      void watchRestartThenReload(res.bootId || '');
    } catch {
      setBusy(false);
    }
  };
  const android = isKakakeAndroid();

  return (
    <>
      <button
        type="button"
        title={t('settings.maintenanceRun')}
        aria-label={t('settings.maintenanceRun')}
        data-tour="settings-maintenance"
        onClick={() => setConfirming(true)}
        disabled={busy}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-slate-600 transition-colors hover:bg-white/35 disabled:opacity-50"
      >
        <RotateCw className="h-4 w-4" />
        <span className="hidden sm:inline">{t('settings.maintenanceShort')}</span>
      </button>

      {confirming
        ? createPortal(
            <div className="fixed inset-0 z-[75] grid place-items-center p-4">
              <div className="absolute inset-0 bg-black/25 backdrop-blur-md kk-overlay-in" />
              <div
                role="alertdialog"
                aria-modal="true"
                className="kk-glass-2 kk-modal-in relative z-[76] w-full max-w-md rounded-2xl p-6 shadow-[var(--glass2-shadow-modal)]"
              >
                <div className="mb-3 flex items-center gap-2">
                  <RotateCw className="h-5 w-5 shrink-0 text-teal-600" />
                  <h2 className="text-base font-bold text-slate-800">
                    {t(android ? 'settings.maintenanceAndroidTitle' : 'settings.maintenanceConfirmTitle')}
                  </h2>
                </div>
                <p className="flex items-start gap-1.5 text-xs leading-relaxed text-slate-600">
                  <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0 text-amber-600" />
                  <span>
                    {t(android
                      ? (clearBrowserStorage ? 'settings.maintenanceAndroidClearScope' : 'settings.maintenanceAndroidScope')
                      : 'settings.maintenanceScope')}
                  </span>
                </p>
                <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={clearBrowserStorage}
                    onChange={(e) => setClearBrowserStorage(e.target.checked)}
                    className="h-3.5 w-3.5 accent-teal-600"
                  />
                  {t(android ? 'settings.maintenanceAndroidClear' : 'settings.maintenanceClearBrowser')}
                </label>
                <div className="mt-4 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={busy}
                    className="inline-flex h-10 flex-1 items-center justify-center rounded-xl border border-white/40 bg-white/25 text-sm font-medium text-slate-600 transition-colors hover:bg-white/40 disabled:opacity-60"
                  >
                    {t('btn.cancel')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void doRestart()}
                    className={cn(
                      'inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold text-white transition-all active:scale-[0.98] disabled:cursor-not-allowed',
                      busy
                        ? 'cursor-not-allowed bg-slate-300/70'
                        : 'bg-gradient-to-r from-teal-500 to-emerald-500 shadow-lg kk-glow-emerald hover:-translate-y-0.5',
                    )}
                  >
                    {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
                    {t(android ? 'settings.maintenanceAndroidTitle' : 'settings.maintenanceConfirm')}
                  </button>
                </div>
              </div>
            </div>,
            getPortalRoot(),
          )
        : null}
    </>
  );
}

/** 后端检查项的稳定 key → 前端文案 key；新检查项没接线时保留后端原文 */
const CHECK_LABEL_KEYS: Record<string, string> = {
  temp: 'settings.maintenanceCheck.temp',
  packcache: 'settings.maintenanceCheck.packcache',
  disk: 'settings.maintenanceCheck.disk',
  config: 'settings.maintenanceCheck.config',
  web: 'settings.maintenanceCheck.web',
  plugins: 'settings.maintenanceCheck.plugins',
  node: 'settings.maintenanceCheck.node',
  version: 'settings.maintenanceCheck.version',
};

function checkLabel(t: ReturnType<typeof useT>, key: string, fallback: string): string {
  const i18nKey = CHECK_LABEL_KEYS[key];
  return i18nKey ? t(i18nKey) : fallback;
}

/** 设置页卡片内容：最近一次维护自检报告（重启动作在页面顶栏） */
export function MaintenanceReportCard() {
  const t = useT();
  const [report, setReport] = useState<MaintenanceReport | null>(null);

  useEffect(() => {
    api.maintenance
      .lastReport()
      .then((r) => {
        if (r && r.ok && r.report) setReport(r.report);
      })
      .catch(() => { /* 拉不到就不展示历史 */ });
  }, []);

  return (
    <div className="space-y-3 sm:space-y-3.5">
      {/* 时间 + 总体状态（卡片标题「最近一次自检」由外层提供） */}
      <div className="text-xs text-slate-500">
        {report && Number.isFinite(report.at) ? (
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span>{new Date(report.at).toLocaleString()}</span>
            {report.version ? <span className="text-slate-400">v{report.version}</span> : null}
            <span className={cn('font-semibold', report.ok ? 'text-emerald-600' : 'text-rose-600')}>
              {report.ok ? t('settings.maintenanceAllOk') : t('settings.maintenanceHasIssue')}
            </span>
          </span>
        ) : (
          <span>{t('settings.maintenanceNone')}</span>
        )}
      </div>

      {report ? (
        <ul className="space-y-2 rounded-xl border border-white/30 bg-white/20 p-3 text-xs text-slate-600">
          {report.checks.map((c) => (
            <li key={c.key} className="flex flex-col gap-0.5 leading-relaxed sm:flex-row sm:items-center sm:gap-2">
              <span className="flex min-w-0 items-center gap-2 sm:shrink-0">
                {c.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                )}
                <span className="font-medium text-slate-700">{checkLabel(t, c.key, c.label)}</span>
              </span>
              {/* 详情常是绝对路径 / 版本号，窄屏必须整段折行；truncate 会吞掉真实内容 */}
              <span className="min-w-0 break-all pl-[1.375rem] text-slate-400 sm:pl-0">{c.detail}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
