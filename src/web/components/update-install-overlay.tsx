import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { getPortalRoot } from '@/lib/portal-root';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, Download, FlaskConical, Loader2, RotateCw, ShieldAlert } from 'lucide-react';
import { api, type UpdateChannel, type UpdateInstallState } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { errText, resText } from '@/lib/server-error';
import { androidTaskDone, androidTaskProgress, getKakakeDownloadBridge, isKakakeAndroid } from '@/lib/android-download';
import {
  isOnlineStatus,
  waitForRestartComplete,
  type RestartProbe,
} from '@/lib/restart-watch-core';

/** 取文案的函数签名（= i18n 的 t），用于把模块级函数也接进双语 */
type TFn = (key: string, params?: Record<string, string | number | undefined>) => string;

/**
 * 在线更新的「全局层」：与「更新中心」悬浮窗共享同一份安装状态，负责两个不受页面切换影响、
 * 且不能靠点空白关闭的模态：
 *  1) 风险确认弹窗：点「安装此版本」后先弹，需等待 5 秒（精美环形倒计时）才能点确定；
 *  2) 就绪弹窗：下载完成（已暂存）后，无论当前在哪个控制台页面都会弹出，作为最终提示，
 *     只能通过明确的按钮（重启应用 / 撤销 / 我知道了）操作。
 *
 * 轮询只在「有进行中的下载任务」时以 1s 频率运行，任务结束即停；组件挂载时另做一次性探测，
 * 用于页面刷新后恢复「下载中 / 已就绪」状态。避免常驻定时器空转（不占用无谓 CPU）。
 */

/* ----------------------------- 共享状态（模块单例） ----------------------------- */

let installState: UpdateInstallState | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let lastPublishedApkTag = '';
let lastUpdateNotifyAt = 0;
let lastUpdateTaskTag = '';

type RiskState = {
  open: boolean;
  tag: string;
  version: string;
  mirrorId: string | null;
  /** 后端识别出的通道；未知预发布也算预发布，不能只看版本字符串正则 */
  channel: UpdateChannel;
};
let risk: RiskState = { open: false, tag: '', version: '', mirrorId: null, channel: 'stable' };

/** 源码包无签名：后端要求用户显式确认「自担风险」后才继续 */
let unsignedRisk: RiskState | null = null;
/** 最近一次「安装此版本」选的镜像（页面刷新后以后端持久化的清单为准） */
let lastInstallMirrorId: string | null = null;

/** 就绪弹窗「本次会话隐藏」标记；出现新的待应用版本时自动复位 */
let stagedHidden = false;
let lastPendingTag = '';

/** 是否处于「已请求重启、正在等待服务恢复」阶段（全局，覆盖所有页面） */
let restarting = false;
let restartWatchStarted = false;

const listeners = new Set<() => void>();
function emit() {
  for (const l of listeners) l();
}

function isActive(s: UpdateInstallState | null): boolean {
  if (!s) return false;
  return (
    s.inflight ||
    s.job?.phase === 'downloading' ||
    s.job?.phase === 'verifying' ||
    s.job?.phase === 'resolving'
  );
}

function managePolling() {
  if (isActive(installState)) {
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        void refreshInstall();
      }, 1000);
    }
  } else if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

export async function refreshInstall(): Promise<UpdateInstallState | null> {
  try {
    const s = await api.updateInstallState();
    installState = s;
    const job = s.job;
    if (job && ['resolving', 'downloading', 'verifying'].includes(job.phase)) {
      lastUpdateTaskTag = job.tag;
      const now = Date.now();
      if (now - lastUpdateNotifyAt >= 500) {
        lastUpdateNotifyAt = now;
        androidTaskProgress(
          'android-update', `更新 ${job.version || job.tag}`, job.percent || 0,
          job.message || job.phase,
        );
      }
    } else if (lastUpdateTaskTag && job && ['staged', 'error'].includes(job.phase)) {
      androidTaskDone(
        'android-update', `更新 ${job.version || lastUpdateTaskTag}`,
        job.phase === 'staged', job.message || job.error || '',
      );
      lastUpdateTaskTag = '';
    }
    // Android APK：后端验签并复制到公共下载目录后，发一条「点击安装」通知，并直接尝试拉起系统安装器
    // （此刻应用在前台，允许启动安装界面；已授权安装未知应用才会拉起，未授权时由就绪弹窗的「立即安装」引导）。
    // 只发一次，安装权限在用户点通知 / 弹窗按钮时才由系统流程索取。
    if (s.job?.phase === 'staged' && s.apkPath && s.pending?.format === 'apk'
      && lastPublishedApkTag !== s.job.tag) {
      lastPublishedApkTag = s.job.tag;
      const bridge = getKakakeDownloadBridge();
      try { bridge?.apkReady?.(s.apkPath, s.job.version); } catch { /* 桌面端无桥接 */ }
      try { bridge?.installApk?.(s.apkPath, s.job.version, false); } catch { /* 未授权/非 Android 时静默，交给弹窗 */ }
    }
    // 源码包缺签名 → 拦下并弹「自担风险」确认（同一 tag 只弹一次，用户关掉就停在错误态）
    if (
      s.job?.phase === 'error'
      && s.job.errorCode === 'unsigned_source_update'
      && !(unsignedRisk && unsignedRisk.tag === s.job.tag)
    ) {
      const up = s.unsignedPending;
      unsignedRisk = {
        open: true,
        tag: s.job.tag,
        version: s.job.version,
        // 沿用发起下载时选的镜像：后端已持久化到清单，页面刷新后也不会丢
        mirrorId: up && up.tag === s.job.tag ? up.mirrorId : lastInstallMirrorId,
        channel: 'stable',
      };
    }
    const pendingTag = s.pending?.tag || '';
    if (pendingTag && pendingTag !== lastPendingTag) {
      // 出现新的待应用版本：复位「本次隐藏」，确保就绪弹窗会再弹
      stagedHidden = false;
    }
    lastPendingTag = pendingTag;
    managePolling();
    emit();
    return s;
  } catch {
    return null;
  }
}

/** 用户确认自担风险：带 acknowledgeRisk 重发安装请求 */
async function confirmUnsignedInstall() {
  if (!unsignedRisk) return;
  const { tag, mirrorId } = unsignedRisk;
  unsignedRisk = null;
  emit();
  try {
    installState = await api.updateInstall(tag, mirrorId, true);
    managePolling();
    emit();
  } catch (e) {
    toast.error(errText(e));
  }
}

function dismissUnsignedInstall() {
  unsignedRisk = null;
  emit();
}

/** 由「更新中心」按钮调用：打开风险确认弹窗（不立即下载） */
export function openInstallRisk(
  tag: string,
  version: string,
  mirrorId: string | null,
  channel: UpdateChannel = 'stable',
): void {
  risk = { open: true, tag, version, mirrorId, channel };
  emit();
}

function closeRisk() {
  risk = { ...risk, open: false };
  emit();
}

/** 风险确认通过：真正开始下载并暂存 */
async function confirmRiskAndInstall(t: TFn) {
  const { tag, version, mirrorId } = risk;
  lastInstallMirrorId = mirrorId;
  closeRisk();
  try {
    installState = await api.updateInstall(tag, mirrorId);
    managePolling();
    emit();
    toast.success(t('uc.startDownload', { v: version }));
  } catch (e) {
    toast.error(errText(e) || t('uc.cannotStartInstall'));
  }
}

export async function cancelInstall(): Promise<void> {
  try {
    installState = await api.updateInstallCancel();
    managePolling();
    emit();
  } catch {
    /* ignore */
  }
}

function hideStaged() {
  stagedHidden = true;
  emit();
}

/**
 * 重新打开「已就绪」提示窗。
 *
 * 就绪窗可能被「我知道了」关掉（不支持自动重启那支），而更新中心悬浮窗里的
 * 绿色提示还让用户「在提示窗中确认重启」——那个窗已经不会再自己出现。
 * 这里给悬浮窗一个兜底入口，避免用户被卡在「提示了但没有入口」的状态。
 */
export function showStagedPrompt(): void {
  stagedHidden = false;
  emit();
}

/* --------------------- 重启 → 等待服务恢复 → 强制刷新 --------------------- */

/**
 * 探测后端是否在线，并顺带取回服务端进程实例标识 bootId。
 * - 网络错误 / 超时 / 反向代理 502/503/504 都算离线（旧实现把 502 也当成在线，
 *   导致经过代理的用户永远看不到下线、遮罩卡满 12 分钟）；
 * - 响应非 JSON（例如代理错误页）时按在线但无 bootId 处理，交给时间兜底判定。
 */
async function probeServer(): Promise<RestartProbe> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 4000);
  try {
    const resp = await fetch(`/api/version?_kkhb=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!isOnlineStatus(resp.status)) return { up: false, bootId: '' };
    let bootId = '';
    try {
      const data = (await resp.json()) as { bootId?: unknown };
      if (typeof data?.bootId === 'string') bootId = data.bootId;
    } catch {
      /* 非 JSON（代理错误页等）：按在线但拿不到 bootId 处理 */
    }
    return { up: true, bootId };
  } catch {
    return { up: false, bootId: '' };
  } finally {
    clearTimeout(t);
  }
}

/** 清理浏览器侧缓存（若有 Service Worker / Cache Storage），配合硬刷新彻底释放旧资源 */
export async function clearClientCaches(): Promise<void> {
  try {
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {
    /* ignore */
  }
}

/**
 * 监听重启过程，确认重启真正完成后，硬刷新整页。
 *
 * 判定以服务端进程实例标识 bootId 为准：重启接口返回旧进程的 bootId，
 * 轮询 /api/version 拿到不同的 bootId 即说明新进程已接管并开始服务。
 * 不再依赖「必须探测到一次下线」——重启很快没踩中下线窗口、或反向代理返回 502 时
 * 也能及时判定完成（旧实现会卡到 12 分钟超时才刷新，遮罩一直不消失）。
 *
 * - 后端约 800ms 后才退出，旧 bootId 会持续到进程退出，轮询不会误判；
 * - 低配设备源码版需重建，可能耗时 2–5 分钟，故最长等待放宽到 12 分钟；
 * - location.reload() 会丢弃当前 SPA 的整个 JS 堆与状态，等于释放/清理内存；
 * - 结束后复位标志，支持任意次复用。
 */
export async function watchRestartThenReload(previousBootId = ''): Promise<void> {
  if (restartWatchStarted) return;
  restartWatchStarted = true;
  try {
    await waitForRestartComplete({ probe: probeServer, previousBootId });
    // reload 前先以 cache:'reload' 拉一次新入口，把 HTTP 缓存里的 index.html 条目
    // 换成新版（配合服务端 no-cache 双保险），避免个别浏览器拿旧入口拼接新界面
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 4000);
      try {
        await fetch(`/?_kkhb=${Date.now()}`, { cache: 'reload', signal: ctrl.signal });
      } finally {
        clearTimeout(t);
      }
    } catch {
      /* 拉不到就算了，下面仍会 reload */
    }
  } catch {
    /* 探测异常不阻断刷新兜底 */
  } finally {
    restartWatchStarted = false;
  }
  await clearClientCaches();
  window.location.reload();
  // 正常情况下 reload 会立刻卸载页面；若被浏览器/环境拦截，3 秒后兜底解除遮罩，避免永久卡死
  window.setTimeout(() => {
    if (!restarting) return;
    restarting = false;
    emit();
  }, 3000);
}

export function useRestarting(): boolean {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return restarting;
}

/** 全局「重启中」遮罩开启（供维护重启等其它入口复用同一套等待体验） */
export function beginRestarting(): void {
  restarting = true;
  emit();
}

/* ------------------------------- React 绑定 ------------------------------- */

export function useInstallState(): UpdateInstallState | null {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return installState;
}

function useRisk(): RiskState {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return risk;
}

function useUnsignedRisk(): RiskState | null {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n) => n + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return unsignedRisk;
}

/* ------------------------------ 环形倒计时（5s） ------------------------------ */

const COUNTDOWN_MS = 5000;

function CountdownRing({ onReady }: { onReady: () => void }) {
  const t = useT();
  const [remaining, setRemaining] = useState(COUNTDOWN_MS);

  useEffect(() => {
    let raf = 0;
    const start = performance.now();
    let done = false;
    const tick = (now: number) => {
      const left = Math.max(0, COUNTDOWN_MS - (now - start));
      setRemaining(left);
      if (left <= 0) {
        if (!done) {
          done = true;
          onReady();
        }
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // 只在挂载时启动一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const R = 52;
  const C = 2 * Math.PI * R;
  const frac = remaining / COUNTDOWN_MS; // 1 → 0
  const offset = C * (1 - frac); // 环随时间收缩
  const seconds = Math.ceil(remaining / 1000);
  const ready = remaining <= 0;

  return (
    <div className="relative mx-auto grid h-36 w-36 place-items-center">
      {/* 柔和光晕 */}
      <div
        className={cn(
          'absolute inset-2 rounded-full blur-2xl transition-opacity duration-700',
          ready ? 'bg-success/40 opacity-90' : 'bg-teal-400/25 opacity-70',
        )}
      />
      <svg viewBox="0 0 120 120" className="absolute inset-0 h-full w-full -rotate-90">
        <defs>
          <linearGradient id="kk-count-grad" x1="0%" y1="0%" x2="100%" y2="100%">
            {/* 跟随组件色：出厂 #2ceb13，用户调过色后随之变化。
                stopColor 走 style：SVG 表现属性不保证解析 var()，CSS 声明一定认 */}
            <stop offset="0%" style={{ stopColor: 'hsl(var(--kk-comp-h) calc(var(--kk-comp-s) * 0.9) min(96%, calc(46% * var(--kk-comp-lmul))))' }} />
            <stop offset="55%" style={{ stopColor: 'hsl(var(--primary))' }} />
            <stop offset="100%" style={{ stopColor: 'hsl(calc(var(--kk-comp-h) + 24) calc(var(--kk-comp-s) * 0.9) min(96%, calc(42% * var(--kk-comp-lmul))))' }} />
          </linearGradient>
        </defs>
        {/* 轨道 */}
        <circle cx="60" cy="60" r={R} fill="none" style={{ stroke: 'hsl(var(--foreground) / 0.18)' }} strokeWidth="7" />
        {/* 进度 */}
        <circle
          cx="60"
          cy="60"
          r={R}
          fill="none"
          stroke="url(#kk-count-grad)"
          strokeWidth="7"
          strokeLinecap="round"
          strokeDasharray={C}
          strokeDashoffset={offset}
          style={{
            transition: 'stroke-dashoffset 80ms linear',
            filter: 'drop-shadow(0 0 6px rgb(var(--kk-comp-rgb) / 0.5))',
          }}
        />
      </svg>
      <div className="relative flex flex-col items-center">
        {ready ? (
          <CheckCircle2 className="h-12 w-12 text-success kk-count-num" />
        ) : (
          <>
            <span
              key={seconds}
              className="kk-count-num bg-gradient-to-br from-teal-500 to-emerald-500 bg-clip-text text-5xl font-black tabular-nums text-transparent"
            >
              {seconds}
            </span>
            <span className="mt-0.5 text-[10px] font-medium tracking-[0.3em] text-slate-400">
              {t('uc.readCarefully')}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

/* -------------------------------- 风险确认弹窗 -------------------------------- */

function RiskDialog() {
  const r = useRisk();
  const t = useT();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (r.open) setReady(false);
  }, [r.open]);

  if (!r.open) return null;

  return createPortal(
    <div className="fixed inset-0 z-[80] grid place-items-center p-4">
      {/* 遮罩：点空白不关闭（无 onClick） */}
      <div className="absolute inset-0 bg-black/25 backdrop-blur-md kk-overlay-in" />
      <div
        role="alertdialog"
        aria-modal="true"
        className="kk-glass-2 kk-modal-in relative z-[81] w-full max-w-md rounded-2xl p-6 shadow-[var(--glass2-shadow-modal)]"
      >
        <div className="mb-2 flex items-center justify-center gap-2 text-amber-600">
          <ShieldAlert className="h-5 w-5" />
          <h2 className="text-base font-bold text-slate-800">{t('uc.riskTitle')}</h2>
        </div>

        <CountdownRing onReady={() => setReady(true)} />

        <div className="mt-4 rounded-xl border border-amber-300/40 bg-amber-500/10 p-3 text-[12px] leading-relaxed text-slate-700">
          <div className="mb-1 flex items-center gap-1.5 font-semibold text-amber-700">
            <AlertTriangle className="h-3.5 w-3.5" />
            {t('uc.riskIntroPrefix')} <span className="tabular-nums">v{r.version}</span>{t('uc.riskIntroSuffix')}
          </div>
          {r.channel !== 'stable' ? (
            <div className="mb-1.5 flex items-start gap-1.5 rounded-lg bg-amber-500/10 px-2 py-1.5 text-[11px] font-medium leading-relaxed text-amber-800">
              <FlaskConical className="mt-px h-3.5 w-3.5 shrink-0 text-amber-600" />
              <span>{t('uc.riskPrerelease')}</span>
            </div>
          ) : null}
          <ul className="ml-4 list-disc space-y-1 text-slate-600">
            <li>{t('uc.riskItem1')}</li>
            <li>
              {t('uc.riskItem2Prefix')}
              <span className="font-semibold text-amber-700">2–5 {t('uc.minutes')}</span>
              {t('uc.riskItem2Suffix')}
            </li>
            <li>{t('uc.riskItem3')}</li>
            <li>{t('uc.riskItem4')}</li>
          </ul>
        </div>

        <div className="mt-5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => closeRisk()}
            className="inline-flex h-10 flex-1 items-center justify-center rounded-xl border border-white/40 bg-white/25 text-sm font-medium text-slate-600 transition-colors hover:bg-white/40 active:scale-[0.98]"
          >
            {t('btn.cancel')}
          </button>
          <button
            type="button"
            disabled={!ready}
            onClick={() => void confirmRiskAndInstall(t)}
            className={cn(
              'inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl text-sm font-semibold text-white transition-all',
              ready
                ? 'bg-gradient-to-r from-teal-500 to-emerald-500 shadow-lg kk-glow-emerald hover:-translate-y-0.5 hover:shadow-xl active:scale-[0.97]'
                : 'cursor-not-allowed bg-slate-300/70',
            )}
          >
            {ready ? t('uc.iKnowStart') : t('uc.pleaseRead')}
          </button>
        </div>
      </div>
    </div>,
    getPortalRoot(),
  );
}

/* --------------------------------- 就绪弹窗 --------------------------------- */

function StagedDialog() {
  const state = useInstallState();
  const r = useRisk();
  const t = useT();
  const busy = useRestarting();

  const pending = state?.pending || null;
  const active = isActive(state);
  // 风险弹窗打开、正在下载、本次已隐藏、没有待应用项、或已在重启中时都不弹
  const show = !!pending && !active && !stagedHidden && !r.open && !restarting;

  if (!show || !pending) return null;

  const canRestart = !!state?.canRestart;
  // Android 版：APK 是「安装即生效」，没有重启这一步。就绪弹窗改为「立即安装 / 忽略此版本」，
  // 不再沿用桌面端的重启/手动重启文案。
  const isAndroid = isKakakeAndroid();
  const isAndroidApk = isAndroid && pending.format === 'apk';
  const androidApkPath = isAndroidApk ? (state?.apkPath || '') : '';

  const doAndroidInstall = () => {
    const bridge = getKakakeDownloadBridge();
    if (!bridge?.installApk) {
      toast.error(t('uc.androidNoBridge'));
      return;
    }
    if (!androidApkPath) {
      toast.error(t('uc.androidApkMissing'));
      return;
    }
    try {
      // requestPermission=true：未授权「安装未知应用」时由原生侧跳系统授权页，返回后再点一次即可
      const res = bridge.installApk(androidApkPath, pending.version, true);
      if (res === 'OK') {
        hideStaged();
      } else {
        toast.error(res === 'NEED_PERMISSION' ? t('uc.androidInstallPermissionHint') : (res || t('uc.androidInstallFailed')));
      }
    } catch {
      toast.error(t('uc.androidInstallFailed'));
    }
  };

  const doRestart = async () => {
    try {
      const res = await api.updateRestart();
      if (res.ok) {
        toast.success(res.willApplyUpdate ? t('uc.applyingUpdate') : t('uc.restarting'));
        // 进入全局「重启中」：显示等待遮罩，并监听服务恢复后强制刷新
        restarting = true;
        emit();
        void watchRestartThenReload(res.bootId || '');
      } else {
        toast.error(resText(res) || t('uc.restartUnsupportedShort'));
      }
    } catch (e) {
      toast.error(errText(e) || t('uc.restartRequestFailed'));
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[75] grid place-items-center p-4">
      {/* 遮罩：点空白不关闭 */}
      <div className="absolute inset-0 bg-black/25 backdrop-blur-md kk-overlay-in" />
      <div
        role="alertdialog"
        aria-modal="true"
        className="kk-glass-2 kk-modal-in relative z-[76] w-full max-w-md rounded-2xl p-6 shadow-[var(--glass2-shadow-modal)]"
      >
        <div className="mb-3 flex flex-col items-center text-center">
          <div className="mb-2 grid h-14 w-14 place-items-center rounded-full bg-emerald-500/15">
            <CheckCircle2 className="h-8 w-8 text-emerald-500" />
          </div>
          <h2 className="text-base font-bold text-slate-800">
            {t(isAndroidApk ? 'uc.androidStagedTitle' : 'uc.stagedTitle', { v: pending.version })}
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-slate-500">
            {isAndroidApk
              ? t('uc.androidStagedBody')
              : (canRestart
                ? t('uc.stagedBody')
                : state?.launchNote || t('uc.restartManual'))}
          </p>
        </div>

        {isAndroidApk ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void cancelInstall()}
              disabled={busy}
              className="inline-flex h-10 flex-1 items-center justify-center rounded-xl border border-white/40 bg-white/25 text-sm font-medium text-slate-600 transition-colors hover:bg-white/40 active:scale-[0.98] disabled:opacity-60"
            >
              {t('uc.androidIgnore')}
            </button>
            <button
              type="button"
              onClick={doAndroidInstall}
              disabled={busy}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-teal-500 to-emerald-500 text-sm font-semibold text-white shadow-lg kk-glow-emerald transition-all hover:-translate-y-0.5 hover:shadow-xl active:scale-[0.97] disabled:opacity-60"
            >
              <Download className="h-4 w-4" />
              {t('uc.androidInstallNow')}
            </button>
          </div>
        ) : canRestart ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void cancelInstall()}
              disabled={busy}
              className="inline-flex h-10 flex-1 items-center justify-center rounded-xl border border-white/40 bg-white/25 text-sm font-medium text-slate-600 transition-colors hover:bg-white/40 active:scale-[0.98] disabled:opacity-60"
            >
              {t('btn.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void doRestart()}
              disabled={busy}
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-teal-500 to-emerald-500 text-sm font-semibold text-white shadow-lg kk-glow-emerald transition-all hover:-translate-y-0.5 hover:shadow-xl active:scale-[0.97] disabled:opacity-60"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
              {t('btn.restart')}
            </button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void cancelInstall()}
              className="inline-flex h-10 flex-1 items-center justify-center rounded-xl border border-white/40 bg-white/25 text-sm font-medium text-slate-600 transition-colors hover:bg-white/40 active:scale-[0.98]"
            >
              {t('uc.undoInstall')}
            </button>
            <button
              type="button"
              onClick={() => hideStaged()}
              className="inline-flex h-10 flex-1 items-center justify-center rounded-xl bg-gradient-to-r from-teal-500 to-emerald-500 text-sm font-semibold text-white shadow-lg kk-glow-emerald transition-all hover:-translate-y-0.5 active:scale-[0.97]"
            >
              {t('uc.iSee')}
            </button>
          </div>
        )}
      </div>
    </div>,
    getPortalRoot(),
  );
}

/* ------------------------------- 重启等待遮罩 ------------------------------- */

function RestartingOverlay() {
  const busy = useRestarting();
  const t = useT();
  if (!busy) return null;

  return createPortal(
    <div className="fixed inset-0 z-[90] grid place-items-center p-4">
      <div className="absolute inset-0 bg-black/35 backdrop-blur-md kk-overlay-in" />
      <div
        role="alertdialog"
        aria-modal="true"
        className="kk-glass-2 kk-modal-in relative z-[91] w-full max-w-sm rounded-2xl p-7 text-center shadow-[var(--glass2-shadow-modal)]"
      >
        <div className="mx-auto mb-4 grid h-16 w-16 place-items-center rounded-full bg-teal-500/15">
          <Loader2 className="h-9 w-9 animate-spin text-teal-500" />
        </div>
        <h2 className="text-base font-bold text-slate-800">{t('uc.restartingTitle')}</h2>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          {t('uc.restartingBodyPrefix')}
          <span className="font-semibold text-teal-700">2–5 {t('uc.minutes')}</span>
          {t('uc.restartingBodySuffix')}
        </p>
      </div>
    </div>,
    getPortalRoot(),
  );
}

/* ------------------------- 源码包无签名 · 自担风险确认 ------------------------- */

function UnsignedRiskDialog() {
  const r = useUnsignedRisk();
  const t = useT();
  if (!r) return null;

  return createPortal(
    <div className="fixed inset-0 z-[85] grid place-items-center p-4">
      <div className="absolute inset-0 bg-black/30 backdrop-blur-md kk-overlay-in" />
      <div
        role="alertdialog"
        aria-modal="true"
        className="kk-glass-2 kk-modal-in relative z-[86] w-full max-w-md rounded-2xl p-6 shadow-[var(--glass2-shadow-modal)]"
      >
        <div className="mb-3 flex items-center justify-center gap-2 text-rose-600">
          <AlertTriangle className="h-5 w-5" />
          <h2 className="text-base font-bold text-slate-800">{t('uc.unsignedTitle')}</h2>
        </div>
        <div className="rounded-xl border border-rose-300/40 bg-rose-500/10 p-3 text-[12px] leading-relaxed text-slate-700">
          <p className="font-semibold text-rose-700">
            {t('uc.unsignedBodyPrefix')} <span className="tabular-nums">v{r.version}</span>
            {t('uc.unsignedBodySuffix')}
          </p>
          <p className="mt-1.5">{t('uc.unsignedDetail')}</p>
        </div>
        <div className="mt-5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => dismissUnsignedInstall()}
            className="inline-flex h-10 flex-1 items-center justify-center rounded-xl border border-white/40 bg-white/25 text-sm font-medium text-slate-600 transition-colors hover:bg-white/40 active:scale-[0.98]"
          >
            {t('btn.cancel')}
          </button>
          <button
            type="button"
            onClick={() => void confirmUnsignedInstall()}
            className="inline-flex h-10 flex-1 items-center justify-center rounded-xl bg-gradient-to-r from-rose-500 to-orange-500 text-sm font-semibold text-white shadow-lg transition-all hover:-translate-y-0.5 hover:shadow-xl active:scale-[0.97]"
          >
            {t('uc.unsignedForce')}
          </button>
        </div>
      </div>
    </div>,
    getPortalRoot(),
  );
}

/* -------------------------------- 对外主组件 -------------------------------- */

export function UpdateInstallOverlay() {
  useEffect(() => {
    // 挂载时一次性探测：恢复刷新页面前的「下载中 / 已就绪」状态
    void refreshInstall();
  }, []);

  return (
    <>
      <RiskDialog />
      <UnsignedRiskDialog />
      <StagedDialog />
      <RestartingOverlay />
    </>
  );
}
