import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { ExternalLink, Github, Loader2, Compass, Eye, EyeOff, CheckCircle2, AlertTriangle, FileText, Globe } from 'lucide-react';
import { toast } from 'sonner';
import { api, setApiTimeoutMs } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { KakakeConfig, LogLevel } from '@/lib/types';
import { DEFAULT_KAKAKE_CONFIG } from '@/lib/types';
import {
  APPEARANCE_RANGES,
  BACKGROUND_ORIENTATIONS,
  CUSTOM_TITLE_MAX_LEN,
  DEFAULT_APPEARANCE_STATE,
  applyAppearance,
  backgroundKindFromFile,
  backgroundKindOf,
  backgroundUrl,
  cacheAppearance,
  hasCustomBackground,
  mergeAppearance,
  normalizeAppearance,
  normalizeCustomTitle,
  readCachedAppearance,
  type AppearanceResetSection,
  type AppearanceSettings,
  type AppearanceState,
  type BackgroundFit,
  type BackgroundOrientation,
  type BackgroundPreset,
} from '@/lib/appearance';
import { getDeviceTier, subscribeDeviceTier } from '@/lib/device-tier';
import {
  PLUGIN_STORE_GITHUB_URL,
  isCustomIndexUrl,
  storeOriginLabel,
} from '@/lib/plugin-store-origin';
import type { StoreOrigin } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { AppearancePanel } from '@/components/appearance-panel';
import { AppearanceResetControl } from '@/components/appearance-reset-popover';
import { BackgroundPresetPanel } from '@/components/background-preset-panel';
import type { BackgroundPreview, BackgroundUploadProgress } from '@/components/background-picker';
import { ColorPanel } from '@/components/color-panel';
import { CursorPanel } from '@/components/cursor-panel';
import { useTestFeatureEnabled } from '@/hooks/use-test-feature';
import { WatermarkPanel } from '@/components/watermark-panel';
import { MaintenanceReportCard, MaintenanceRestartButton } from '@/components/maintenance-card';
import { usePageHeader } from '@/components/header-actions';
import { PerformanceModePanel } from '@/components/performance-mode-panel';
import { startProductTour } from '@/components/product-tour';
import { QuietExternal } from '@/components/quiet-link';
import { LanguageSwitcher } from '@/components/language-switcher';
import { errText, resText, svcText } from '@/lib/server-error';
import { loadSettings, readSettingsCache, rememberSettings } from '@/lib/settings-prefetch';
import { useLayoutEdit } from '@/lib/layout-edit';
import { DashboardWidget } from '@/components/dashboard-widget';
import { CustomMirrorsCard } from '@/components/custom-mirrors-card';
import { getKakakeRuntimeBridge } from '@/lib/android-runtime';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select-menu';

/**
 * Android APK 内嵌 WebView 的标记（Kotlin 侧在 UA 里追加 KakakeAndroid/1.0）。
 * 仅用于 UI 分支：APK 是本机独占使用，不需要外放 API / 接口代理 / 入站保护 /
 * 登录保护这些面向多机共享场景的卡片，故在 Android 上隐藏。
 */
function isKakakeAndroid(): boolean {
  return typeof navigator !== 'undefined' && /KakakeAndroid/i.test(navigator.userAgent);
}

/**
 * 外观分区 → 设置页置顶栏的挂载点。
 * 外观的重置状态与逻辑都在 AppearanceSection 里，分区通过这个 setter 把
 * 「重置」控件挂到顶栏 actions 区（与「重启」并排），不再占用界面外观卡片标题栏。
 */
const SettingsHeaderExtraContext = createContext<((node: ReactNode) => void) | null>(null);

/** 当前页组件是否显示：编辑模式全部显示以便冻结 / 恢复，普通模式看保存的隐藏集合 */
function useSettingsWidgetVisible(): (id: string) => boolean {
  const { editing, hiddenWidgets } = useLayoutEdit();
  return (id: string) => editing || !hiddenWidgets.has(id);
}

function SettingsCard({
  widgetId,
  title,
  description,
  children,
  className,
  tourId,
  extra,
  compact = false,
  inlineExtra = false,
}: {
  widgetId: string;
  title: string;
  description?: string;
  children: ReactNode;
  className?: string;
  tourId?: string;
  /** 显示在标题右侧的附加信息（如状态徽标 / 操作按钮），与标题同一行 */
  extra?: ReactNode;
  /** 紧凑版：给字段少、希望与同排卡片等高的卡片用 */
  compact?: boolean;
  /** 窄屏下 extra 也强制与标题同行（标题可截断，extra 不换行）；默认窄屏下 extra 单独占一行 */
  inlineExtra?: boolean;
}) {
  return (
    <DashboardWidget id={widgetId} className={className}>
    <section
      data-tour={tourId}
      className={cn(
        'kk-glass flex h-full flex-col rounded-[1.25rem]',
        compact ? 'p-4 sm:p-5' : 'p-5 sm:p-6',
      )}
    >
      <header className={cn('shrink-0', compact ? 'mb-3' : 'mb-5')}>
        {/* 默认窄屏（手机竖屏）下标题与 extra 各占一行，避免配额徽章/说明文字把标题挤到截断；
            宽屏（sm 及以上）仍保持标题在左、extra 在右的同一行布局。
            inlineExtra 卡片（如界面外观的「恢复默认」）窄屏也不换行：标题 flex-1 截断、extra 固定在右侧 */}
        <div
          className={cn(
            'flex items-center justify-between gap-x-3',
            inlineExtra ? 'flex-nowrap' : 'flex-wrap gap-y-2',
          )}
        >
          <h2
            className={cn(
              'min-w-0 truncate text-lg font-semibold tracking-tight text-slate-800',
              inlineExtra ? 'flex-1' : 'basis-full sm:basis-auto',
            )}
          >
            {title}
          </h2>
          {extra ? (
            <div
              className={cn(
                'flex min-w-0 items-center gap-2',
                inlineExtra ? 'shrink-0' : 'basis-full sm:basis-auto',
              )}
            >
              {extra}
            </div>
          ) : null}
        </div>
        {description ? (
          <p className="mt-1 text-xs leading-relaxed text-slate-400">{description}</p>
        ) : null}
      </header>
      <div className={cn('min-w-0 flex-1', compact ? 'space-y-3' : 'space-y-4')}>{children}</div>
    </section>
    </DashboardWidget>
  );
}

function FormRow({
  label,
  htmlFor,
  hint,
  error,
  children,
  align = 'center',
  tourId,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  children: ReactNode;
  align?: 'center' | 'start';
  tourId?: string;
}) {
  return (
    <div
      data-tour={tourId}
      className={cn(
        'flex flex-col gap-2 sm:flex-row sm:gap-4',
        align === 'center' ? 'sm:items-center' : 'sm:items-start',
      )}
    >
      <Label
        htmlFor={htmlFor}
        className="w-full shrink-0 text-sm font-medium text-slate-600 sm:w-32 sm:pt-0"
      >
        {label}
      </Label>
      <div className="min-w-0 flex-1 space-y-1.5">
        {children}
        {error ? (
          <p className="text-xs font-medium text-rose-500">{error}</p>
        ) : hint ? (
          <p className="text-xs text-slate-400">{hint}</p>
        ) : null}
      </div>
    </div>
  );
}

/** 带说明的开关卡：标题 + 一句解释 + 开关 */
function SwitchSettingCard({
  widgetId,
  tourId,
  id,
  title,
  description,
  checked,
  onChange,
}: {
  widgetId: string;
  tourId?: string;
  id: string;
  title: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <DashboardWidget id={widgetId} className="kk-stagger-item kk-stagger-slow-4 h-full">
    <section data-tour={tourId} className="kk-glass flex h-full items-center justify-between gap-4 rounded-[1.25rem] p-5 sm:p-6">
      <div className="min-w-0">
        <h2 className="text-lg font-semibold tracking-tight text-slate-800">{title}</h2>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">{description}</p>
      </div>
      <Switch
        id={id}
        checked={checked}
        onCheckedChange={onChange}
        aria-label={title}
        className="shrink-0"
      />
    </section>
    </DashboardWidget>
  );
}

/** 设置页分区：锚点标题 + 卡片网格（锚点跳转目标，product-tour 的卡片锚点仍在卡上） */
function SettingsSection({
  id,
  labelKey,
  children,
}: {
  id: string;
  labelKey: string;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <section id={id} className="scroll-mt-2 space-y-4">
      <div className="flex items-center gap-3">
        <h2 className="text-xs font-semibold uppercase tracking-widest text-slate-400">
          {t(labelKey)}
        </h2>
        <div aria-hidden className="h-px flex-1 bg-[hsl(var(--foreground)/0.18)]" />
      </div>
      {/* content-visibility：离屏卡片跳过渲染与合成（见 globals.css），长页滚动不再被 blur 层拖垮 */}
      <div className="kk-settings-grid grid grid-cols-1 content-start gap-6 lg:grid-cols-2 lg:gap-8">
        {children}
      </div>
    </section>
  );
}

/**
 * 禁用端口（>1023 的部分）：常见服务默认端口 + 连号/重复数字这类弱端口。
 * 这些端口扫描器必扫、也最容易被人猜出来，控制台暴露在上面风险太大，一律不允许保存。
 * 1–1023 是系统特权端口，另在 portIssue() 里单独拦。
 * 后端落盘侧的同一条规则在 core/listen-address.ts（normalizeListenPort），两边保持一致。
 */
const BLOCKED_PORTS = new Set<number>([
  // 常见服务（暴露面大）
  1080, 1433, 1521, 1723, 2049, 2375, 3128, 3306, 3389, 5432, 5900, 5984, 6379, 6443,
  8080, 8081, 8443, 8880, 8888, 9000, 9090, 9200, 9300, 11211, 27017, 27018,
  // 弱端口（连号 / 重复数字，极易被猜）
  1111, 1234, 2222, 3333, 4444, 5555, 6666, 7777, 9999, 12345, 54321,
]);

/** 系统特权端口上界（不含）：1–1023 一律不允许 */
const PRIVILEGED_PORT_MAX = 1024;

/**
 * 端口校验：返回 '' 表示可用，否则返回一条错误文案的 i18n key。
 * 行内报错与「自动保存前的拦截」共用它，保证「显示不允许」和「实际不允许保存」永远一致。
 */
function portIssue(raw: string): string {
  const s = raw.trim();
  if (!/^\d+$/.test(s)) return 'settings.enterValidNumber';
  const n = Number(s);
  if (n < 1 || n > 65535) return 'settings.portRangeError';
  if (n < PRIVILEGED_PORT_MAX) return 'settings.portPrivilegedBlocked';
  if (BLOCKED_PORTS.has(n)) return 'settings.portWeakBlocked';
  return '';
}

/** 主机名（RFC 1123 简化版）：字母数字连字符的点分标签，与后端 normalizeListenHost 同一条规则 */
const HOSTNAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function isDottedIPv4(s: string): boolean {
  if (!/^(\d{1,3})(\.\d{1,3}){3}$/.test(s)) return false;
  return s.split('.').every((p) => Number(p) <= 255);
}

/**
 * 监听地址校验：收 IPv4 / IPv6 / 主机名，空串按「未填，用 0.0.0.0」处理。
 * 纯数字标签（"123"、"999.999.999.999"）按打错的 IP 拒收——与后端同一条规则。
 */
function hostIssue(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (isDottedIPv4(s)) return '';
  if (s.includes(':')) {
    // IPv6 粗校验：只允许 hex 与冒号，冒号组数不超限。权威判定在后端 isIP。
    const ok = /^[0-9a-f:]{2,45}$/i.test(s) && (s.match(/:/g) ?? []).length <= 7;
    return ok ? '' : 'settings.hostInvalid';
  }
  if (/^\d+(\.\d+)*$/.test(s)) return 'settings.hostInvalid';
  return s.length <= 253 && HOSTNAME_RE.test(s) ? '' : 'settings.hostInvalid';
}

/** 背景图暂存：选好即上传应用，上传中的本地预览记在草稿里 */
type BackgroundDraft = {
  file: File | null;
  remove: boolean;
  /** 本地预览用的 objectURL，需在替换与卸载时回收 */
  url: string | null;
};

const EMPTY_BACKGROUND_DRAFT: BackgroundDraft = { file: null, remove: false, url: null };

function emptyBackgroundDrafts(): Record<BackgroundOrientation, BackgroundDraft> {
  return {
    portrait: { ...EMPTY_BACKGROUND_DRAFT },
    landscape: { ...EMPTY_BACKGROUND_DRAFT },
  };
}

function pickSettings(state: AppearanceState): AppearanceState {
  const out = {} as AppearanceState;
  // 按区间表取键，新增外观字段不用改这里
  for (const key of Object.keys(APPEARANCE_RANGES) as (keyof AppearanceSettings)[]) {
    out[key] = state[key];
  }
  // 渐变色不属于数值区间表，单独带上（空串 = 未启用）
  out.inkGradient = state.inkGradient ?? '';
  out.compGradient = state.compGradient ?? '';
  out.logoGradient = state.logoGradient ?? '';
  // 页面水印同理：不在 RANGES 里，但必须进草稿，否则设置页读不到当前文字、
  // 保存时又会把它当「没提」而保持服务端旧值（表现为输入框永远是空的）
  out.watermarkText = state.watermarkText ?? '';
  // 准星光标自定义颜色同样不在 RANGES 里：不进草稿的话改动会被当「没提」丢掉
  out.cursorColor = state.cursorColor ?? '';
  out.cursorTargetColor = state.cursorTargetColor ?? '';
  out.bgTune = state.bgTune ?? DEFAULT_APPEARANCE_STATE.bgTune;
  return out;
}

/* ══════════════════════ 分区一：运行与安全 ══════════════════════ */

/**
 * 运行与安全分区：监听地址 / 运行参数 / 四个功能开关 / 登录防护。
 * 自成一个组件——别分区（外观滑条等）的重渲染不会打到这里，反之亦然。
 */
function runtimeBoot() {
  const cached = readSettingsCache()?.config;
  const config = cached ?? DEFAULT_KAKAKE_CONFIG;
  const port = config.port ?? 8787;
  const timeoutSec = Math.round((config.apiTimeoutMs ?? 120000) / 1000);
  return { config, port, timeoutSec, ready: !!cached };
}

function RuntimeSection() {
  const t = useT();
  const LOG_LEVEL_LABEL: Record<LogLevel, string> = {
    debug: t('settings.logLevelDebug'),
    info: t('settings.logLevelInfo'),
    warn: t('settings.logLevelWarn'),
    error: t('settings.logLevelError'),
  };

  const [boot] = useState(runtimeBoot);
  const [config, setConfig] = useState<KakakeConfig>(boot.config);
  /** 监听地址走「失焦才提交」：打字中间态（19 / 192.168.1.）不再被自动保存落盘 */
  const [hostText, setHostText] = useState(boot.config.host || '0.0.0.0');
  const [portText, setPortText] = useState(String(boot.port));
  const [timeoutText, setTimeoutText] = useState(String(boot.timeoutSec));
  const [hostTouched, setHostTouched] = useState(false);
  const [portTouched, setPortTouched] = useState(false);
  const [timeoutTouched, setTimeoutTouched] = useState(false);
  /** 拉到服务端配置后才允许自动保存，避免把加载值又原样写回 */
  const [configReady, setConfigReady] = useState(boot.ready);
  /** 仅挡住「请求还在飞」的这一小段，卡片本身马上画出来 */
  const [pending, setPending] = useState(!boot.ready);

  /** 最近一次成功保存的端口：输入非法时用它顶上，其余参数照常保存 */
  const lastGoodPort = useRef<number>(boot.port);
  /** 超时的同一条兜底（此前超时非法会拦下整份配置的自动保存） */
  const lastGoodTimeout = useRef<number>(boot.timeoutSec);

  useEffect(() => {
    if (boot.ready) {
      setApiTimeoutMs(boot.timeoutSec * 1000);
      return;
    }
    let cancelled = false;
    loadSettings()
      .then((r) => {
        if (cancelled) return;
        setConfig(r.config);
        const port = r.config.port ?? 8787;
        lastGoodPort.current = port;
        setPortText(String(port));
        const timeoutSec = Math.round((r.config.apiTimeoutMs ?? 120000) / 1000);
        setApiTimeoutMs(timeoutSec * 1000);
        lastGoodTimeout.current = timeoutSec;
        setTimeoutText(String(timeoutSec));
        setHostText(r.config.host || '0.0.0.0');
        setConfigReady(true);
      })
      .catch((e) => {
        if (!cancelled) toast.error(errText(e));
      })
      .finally(() => {
        if (!cancelled) setPending(false);
      });
    return () => {
      cancelled = true;
    };
  }, [boot.ready, boot.timeoutSec]);

  /** 运行参数 / 监听地址：改动即自动保存（防抖），不弹「已保存」气泡；端口/地址重启后生效 */
  const configSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipConfigSave = useRef(true);
  useEffect(() => {
    if (!configReady) return;
    // 跳过加载完成后的首次运行（那只是把服务端值填进表单）
    if (skipConfigSave.current) {
      skipConfigSave.current = false;
      return;
    }
    // 端口/超时非法时用上一次合法值顶上，其余参数照常保存
    const portValid = portIssue(portText) === '';
    const portToSave = portValid ? Number(portText) : lastGoodPort.current;
    const timeoutOk =
      /^\d+$/.test(timeoutText.trim()) && Number(timeoutText) >= 5 && Number(timeoutText) <= 600;
    const timeoutToSave = timeoutOk ? Number(timeoutText) : lastGoodTimeout.current;
    if (configSaveTimer.current) clearTimeout(configSaveTimer.current);
    configSaveTimer.current = setTimeout(() => {
      api.settings
        .save({
          ...config,
          host: config.host?.trim() || '0.0.0.0',
          token: '',
          port: portToSave,
          apiTimeoutMs: timeoutToSave * 1000,
        })
        .then(() => {
          if (portValid) lastGoodPort.current = portToSave;
          if (timeoutOk) lastGoodTimeout.current = timeoutToSave;
          setApiTimeoutMs(timeoutToSave * 1000);
          rememberSettings({
            ...config,
            host: config.host?.trim() || '0.0.0.0',
            token: '',
            port: portToSave,
            apiTimeoutMs: timeoutToSave * 1000,
          });
        })
        .catch(() => toast.error(t('settings.autoSaveFailed')));
    }, 500);
  }, [config, portText, timeoutText, configReady, t]);

  // 卸载时清掉未触发的自动保存计时器
  useEffect(
    () => () => {
      if (configSaveTimer.current) clearTimeout(configSaveTimer.current);
    },
    [],
  );

  /** 失焦时才把监听地址提交进 config（触发自动保存）；非法值只留行内报错 */
  const commitHost = () => {
    setHostTouched(true);
    if (hostIssue(hostText) !== '') return;
    const normalized = hostText.trim() || '0.0.0.0';
    setConfig((c) => (c.host === normalized ? c : { ...c, host: normalized }));
  };

  const hostError = useMemo(() => {
    if (!hostTouched) return '';
    const issue = hostIssue(hostText);
    return issue ? t(issue) : '';
  }, [hostText, hostTouched, t]);

  const portError = useMemo(() => {
    if (!portTouched) return '';
    const issue = portIssue(portText);
    return issue ? t(issue) : '';
  }, [portText, portTouched, t]);

  const timeoutError = useMemo(() => {
    if (!timeoutTouched) return '';
    if (!/^\d+$/.test(timeoutText.trim())) return t('settings.enterValidNumber');
    const n = Number(timeoutText);
    if (n < 5 || n > 600) return t('settings.timeoutRangeError');
    return '';
  }, [timeoutText, timeoutTouched, t]);

  const restartHint = t('settings.restartHint');
  /** 输入与当前运行值一致时没必要吓唬用户「重启生效」——这行提示只在真要改时才出现 */
  const hostChanged = (hostText.trim() || '0.0.0.0') !== (config.host?.trim() || '0.0.0.0');
  const portChanged = portText.trim() !== String(config.port ?? 8787);

  const showWidget = useSettingsWidgetVisible();
  const android = isKakakeAndroid();
  // Android 版：服务端固定监听 127.0.0.1:8787（App 壳写死连这个地址），这里不给改，
  // 否则改完端口 App 永远连不上自己的服务，且配置在公共目录，重装/升级也清不掉。
  const runtimeVisible = (!android && showWidget('settings.listenAddress'))
    || showWidget('settings.runtimeParams')
    || showWidget('settings.logToFile')
    || (!android && (
      showWidget('settings.publicApi')
      || showWidget('settings.proxyApi')
      || showWidget('settings.inboundGuard')
      || showWidget('settings.loginGuard')
    ));
  if (!runtimeVisible) return null;

  return (
    <div className={pending ? 'pointer-events-none' : undefined} aria-busy={pending}>
    <SettingsSection id="kk-sec-runtime" labelKey="settings.sectionRuntime">
      {android ? null : (
      <SettingsCard
        widgetId="settings.listenAddress"
        className="kk-stagger-item kk-stagger-slow-2"
        title={t('settings.listenAddress')}
        tourId="settings-listen"
        compact
      >
        <div className="space-y-3">
          <FormRow
            label={t('settings.listenAddress')}
            htmlFor="host"
            tourId="row-host"
            hint={hostChanged ? restartHint : undefined}
            error={hostError || undefined}
          >
            <Input
              id="host"
              value={hostText}
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={hostError ? true : undefined}
              onChange={(e) => {
                setHostText(e.target.value);
                setHostTouched(true);
              }}
              onBlur={commitHost}
              placeholder="0.0.0.0"
            />
          </FormRow>
          <FormRow
            label={t('settings.backendPort')}
            htmlFor="port"
            tourId="row-port"
            hint={portChanged ? restartHint : undefined}
            error={portError || undefined}
          >
            <Input
              id="port"
              inputMode="numeric"
              autoComplete="off"
              value={portText}
              aria-invalid={portError ? true : undefined}
              onChange={(e) => {
                setPortText(e.target.value);
                setPortTouched(true);
              }}
              onBlur={() => setPortTouched(true)}
              placeholder="8787"
            />
          </FormRow>
        </div>
      </SettingsCard>
      )}

      <SettingsCard
        widgetId="settings.runtimeParams"
        className="kk-stagger-item kk-stagger-slow-3"
        title={t('settings.runtimeParams')}
        tourId="settings-runtime"
        compact
      >
        <div className="space-y-3">
          <FormRow label={t('settings.logLevel')} htmlFor="logLevel" tourId="row-loglevel">
            <Select
              value={config.logLevel}
              onValueChange={(v) => setConfig((c) => ({ ...c, logLevel: v as LogLevel }))}
            >
              <SelectTrigger id="logLevel" aria-label={t('settings.logLevel')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(['debug', 'info', 'warn', 'error'] as const).map((v) => (
                  <SelectItem key={v} value={v}>
                    {LOG_LEVEL_LABEL[v]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </FormRow>
          <FormRow
            label={t('settings.apiTimeout')}
            htmlFor="timeout"
            tourId="row-timeout"
            error={timeoutError || undefined}
          >
            <Input
              id="timeout"
              inputMode="numeric"
              autoComplete="off"
              value={timeoutText}
              aria-invalid={timeoutError ? true : undefined}
              onChange={(e) => {
                setTimeoutText(e.target.value);
                setTimeoutTouched(true);
              }}
              onBlur={() => setTimeoutTouched(true)}
              placeholder="120"
            />
          </FormRow>
        </div>
      </SettingsCard>

      {/* Android 版：外放 API / 接口代理外放 API / 入站保护面向多机共享场景，
          手机本机独占用不到，隐藏以免误开暴露本机服务 */}
      {isKakakeAndroid() ? null : (
        <>
          <SwitchSettingCard
            widgetId="settings.publicApi"
            tourId="settings-public-api"
            id="publicApi"
            title={t('settings.publicApi')}
            description={t('settings.publicApiDesc')}
            checked={config.publicApiEnabled}
            onChange={(v) => setConfig((c) => ({ ...c, publicApiEnabled: v }))}
          />

          <SwitchSettingCard
            widgetId="settings.proxyApi"
            tourId="settings-proxy-api"
            id="proxyApi"
            title={t('settings.proxyApi')}
            description={t('settings.proxyApiDesc')}
            checked={config.proxyApiEnabled}
            onChange={(v) => setConfig((c) => ({ ...c, proxyApiEnabled: v }))}
          />

          <SwitchSettingCard
            widgetId="settings.inboundGuard"
            tourId="settings-inbound-guard"
            id="inboundGuard"
            title={t('settings.inboundGuard')}
            description={t('settings.inboundGuardDesc')}
            checked={config.inboundGuard !== false}
            onChange={(v) => setConfig((c) => ({ ...c, inboundGuard: v }))}
          />
        </>
      )}

      <SwitchSettingCard
        widgetId="settings.logToFile"
        tourId="settings-log-file"
        id="logToFile"
        title={t('settings.logToFile')}
        description={t('settings.logToFileDesc')}
        checked={config.logToFile !== false}
        onChange={(v) => setConfig((c) => ({ ...c, logToFile: v }))}
      />

      {isKakakeAndroid() ? null : <LoginGuardCard />}
    </SettingsSection>
    </div>
  );
}

/** 登录防护卡：状态 + 指标 + 一键解封。自成组件，状态变化不打扰其他卡片 */
function LoginGuardCard() {
  const t = useT();
  const [loginGuard, setLoginGuard] = useState<{
    pressure: boolean;
    globalLockedMs: number;
    failsInWindow: number;
    distinctSources: number;
    trustedSources: number;
  } | null>(null);

  const loadLoginGuard = useCallback(() => {
    api.loginGuard
      .state()
      .then((r) => setLoginGuard(r))
      .catch(() => { /* 读不到就不显示这一块，不打扰主流程 */ });
  }, []);
  useEffect(() => {
    loadLoginGuard();
  }, [loadLoginGuard]);

  return (
    <SettingsCard
        widgetId="settings.loginGuard"
      className="kk-stagger-item kk-stagger-slow-7"
      title={t('settings.loginGuard')}
      tourId="settings-login-guard"
      compact
      inlineExtra
      extra={
        loginGuard ? (
          <span
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium',
              loginGuard.globalLockedMs > 0 || loginGuard.pressure
                ? 'bg-amber-500/10 text-amber-700'
                : 'bg-teal-500/10 text-teal-700',
            )}
          >
            {loginGuard.globalLockedMs > 0 || loginGuard.pressure ? (
              <AlertTriangle className="h-3.5 w-3.5" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" />
            )}
            {loginGuard.globalLockedMs > 0
              ? t('settings.loginGuardLocked')
              : loginGuard.pressure
                ? t('settings.loginGuardPressure')
                : t('settings.loginGuardNormal')}
          </span>
        ) : null
      }
    >
      <div className="space-y-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t('settings.loginGuardDesc')}
        </p>
        {/* 解除限制按钮与统计项同一行：不再独占一行留下大片空白，窄屏才换行 */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {loginGuard ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-muted-foreground">
              <span>
                {t('settings.loginGuardFails')}{' '}
                <span className="font-semibold">{loginGuard.failsInWindow}</span>
              </span>
              <span>
                {t('settings.loginGuardSources')}{' '}
                <span className="font-semibold">{loginGuard.distinctSources}</span>
              </span>
              <span>
                {t('settings.loginGuardTrusted')}{' '}
                <span className="font-semibold">{loginGuard.trustedSources}</span>
              </span>
            </div>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={() => {
              api.loginGuard
                .clear()
                .then(() => {
                  toast.success(t('settings.loginGuardCleared'));
                  loadLoginGuard();
                })
                .catch(() => toast.error(t('settings.loginGuardClearFailed')));
            }}
          >
            {t('settings.loginGuardClear')}
          </Button>
        </div>
      </div>
    </SettingsCard>
  );
}

/* ══════════════════════ 分区二：外观与主题 ══════════════════════ */

/**
 * 外观与主题分区：自定义标题 / 界面外观 / 配色 / 水印 / 性能模式 / 背景预设。
 * 这些全部共用一份外观草稿——拖动滑条只会重渲染本分区，其他分区完全不受打扰。
 */
function AppearanceSection() {
  const t = useT();
  const setHeaderExtra = useContext(SettingsHeaderExtraContext);
  /** 测试功能开关：「前端鼠标调整」卡与准星光标只在开启时出现 */
  const testFeatureOn = useTestFeatureEnabled();
  /** 服务端已保存的外观（含背景图元信息） */
  const [appearance, setAppearance] = useState<AppearanceState>(DEFAULT_APPEARANCE_STATE);
  /** 设备档位：背景预设的性能说明与波浪可用性 */
  const deviceTier = useSyncExternalStore(subscribeDeviceTier, getDeviceTier, getDeviceTier);
  /** 自定义标题名（手机置顶栏 / 电脑侧边栏顶部品牌字）；输入即存，刷新后生效 */
  const [titleText, setTitleText] = useState('');
  /** 按节点重置外观进行中（悬浮窗确认按钮的忙碌态） */
  const [resettingAppearance, setResettingAppearance] = useState(false);
  const titleSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const titleTextRef = useRef('');
  titleTextRef.current = titleText;
  /** 表单里正在调的外观数值与渐变色 */
  const [appearanceDraft, setAppearanceDraft] = useState<AppearanceState>(DEFAULT_APPEARANCE_STATE);
  const [bgDrafts, setBgDrafts] = useState(emptyBackgroundDrafts);
  const bgDraftsRef = useRef(bgDrafts);
  bgDraftsRef.current = bgDrafts;
  /** 已保存的外观，离开页面时用它回滚未保存的预览 */
  const savedAppearanceRef = useRef(appearance);
  savedAppearanceRef.current = appearance;
  /** 最新草稿的 ref：防抖保存、卸载补存等脱离渲染闭包的场合读取用 */
  const appearanceDraftRef = useRef(appearanceDraft);
  appearanceDraftRef.current = appearanceDraft;
  /** 外观数值自动保存 / 本地缓存写入的防抖计时器 */
  const appearanceSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appearanceCacheTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 还在上传中的背景方向：其本地预览不能被其他外观提交回收 */
  const pendingUploads = useRef(new Set<BackgroundOrientation>());
  /** 各方向的真实上传进度（XHR upload.onprogress），null = 没在传 */
  const [bgUploads, setBgUploads] = useState<Record<BackgroundOrientation, BackgroundUploadProgress | null>>(() => ({
    portrait: null,
    landscape: null,
  }));
  /** 上一样本的时间与字节，用来把累计字节换成瞬时速度 */
  const uploadSampleRef = useRef<Record<BackgroundOrientation, { loaded: number; at: number } | null>>({
    portrait: null,
    landscape: null,
  });

  useEffect(() => {
    api.appearance
      .get()
      .then((r) => {
        // 渐变字段在旧版后端的返回里不存在（undefined），用本地缓存兜底，避免选好的渐变被冲掉
        const state = mergeAppearance(readCachedAppearance(), r.appearance);
        setAppearance(state);
        setAppearanceDraft(pickSettings(state));
        setTitleText(state.customTitle);
      })
      .catch(() => { /* 外观拉不到就沿用默认值，不打断设置页 */ });
  }, []);

  // 卸载时回收所有本地预览 URL
  useEffect(() => () => {
    for (const draft of Object.values(bgDraftsRef.current)) {
      if (draft.url) URL.revokeObjectURL(draft.url);
    }
  }, []);

  /** 外观数值与渐变色：即时生效，缓存与落库共用防抖；接口失败只提示不回滚草稿 */
  const pushAppearance = (patch: Partial<AppearanceState>) => {
    // 草稿走 ref 同步累加，副作用放 updater 外（StrictMode 会双调用 updater）
    const next = { ...appearanceDraftRef.current, ...patch };
    appearanceDraftRef.current = next;
    setAppearanceDraft(next);
    const nextState = normalizeAppearance({ ...savedAppearanceRef.current, ...next });
    applyAppearance(nextState);
    setAppearance(nextState);
    if (appearanceCacheTimer.current) clearTimeout(appearanceCacheTimer.current);
    appearanceCacheTimer.current = setTimeout(() => cacheAppearance(nextState), 400);
    if (appearanceSaveTimer.current) clearTimeout(appearanceSaveTimer.current);
    appearanceSaveTimer.current = setTimeout(() => {
      api.appearance.save(next).catch(() => toast.error(t('settings.appearanceAutoSaveFailed')));
    }, 400);
  };

  /**
   * 立即把未落库的外观草稿存掉（有防抖在排程才发请求）。
   * 背景图 / 背景适配等操作会返回服务端完整快照并覆盖本地草稿，
   * 先把挂起的配色改动冲进后端，快照才不会带着旧值把新配色冲掉。
   */
  const flushAppearanceSave = () => {
    if (!appearanceSaveTimer.current) return;
    clearTimeout(appearanceSaveTimer.current);
    appearanceSaveTimer.current = null;
    const draft = appearanceDraftRef.current;
    api.appearance.save(draft).catch(() => toast.error(t('settings.appearanceAutoSaveFailed')));
  };

  // 卸载时把未落库的最后一次外观改动补存、缓存立刻写盘（防抖计时器随卸载作废）
  useEffect(() => () => {
    if (appearanceSaveTimer.current) {
      clearTimeout(appearanceSaveTimer.current);
      appearanceSaveTimer.current = null;
      void api.appearance.save(appearanceDraftRef.current).catch(() => { /* 页面已卸载，尽力而为 */ });
    }
    if (appearanceCacheTimer.current) {
      clearTimeout(appearanceCacheTimer.current);
      appearanceCacheTimer.current = null;
      cacheAppearance(savedAppearanceRef.current);
    }
  }, []);

  // 卸载时补存未落库的标题改动（只清定时器的话会静默丢）
  useEffect(() => () => {
    if (titleSaveTimer.current) {
      clearTimeout(titleSaveTimer.current);
      titleSaveTimer.current = null;
      void api.appearance
        .saveTitle(normalizeCustomTitle(titleTextRef.current))
        .catch(() => { /* 页面已卸载，尽力而为 */ });
    }
  }, []);

  const commitAppearance = (state: AppearanceState) => {
    // 合并式提交：服务端快照没带渐变字段（旧版后端）时沿用当前值，显式空串才真正清掉
    const normalized = mergeAppearance(appearance, state);
    setAppearance(normalized);
    setAppearanceDraft(pickSettings(normalized));
    setBgDrafts((prev) => {
      const next = { ...prev };
      for (const orientation of BACKGROUND_ORIENTATIONS) {
        // 仍在上传中的方向保留其本地预览，等它自己的请求收尾再清
        if (pendingUploads.current.has(orientation)) continue;
        if (next[orientation].url) URL.revokeObjectURL(next[orientation].url);
        next[orientation] = { ...EMPTY_BACKGROUND_DRAFT };
      }
      return next;
    });
    applyAppearance(normalized);
    cacheAppearance(normalized);
  };

  const previews = useMemo(() => {
    const out: Record<BackgroundOrientation, BackgroundPreview | null> = {
      portrait: null, landscape: null,
    };
    for (const orientation of BACKGROUND_ORIENTATIONS) {
      const draft = bgDrafts[orientation];
      if (draft.url) {
        // 本地草稿的预览类型按文件判；连 URL 一起给出，图片视频各自成景
        if (draft.file) {
          out[orientation] = {
            url: draft.url,
            kind: backgroundKindFromFile(draft.file),
          };
        }
        continue;
      }
      if (draft.remove) continue;
      const meta = appearance.backgrounds[orientation];
      if (meta) out[orientation] = { url: backgroundUrl(orientation, meta), kind: backgroundKindOf(meta) };
    }
    return out;
  }, [bgDrafts, appearance]);

  /** 选背景图：立即上传并全局应用（背景也属外观，不走保存按钮） */
  const pickBackground = (orientation: BackgroundOrientation, file: File) => {
    flushAppearanceSave();
    // 先给一个本地预览，接口返回后再切成正式地址
    setBgDrafts((prev) => {
      if (prev[orientation].url) URL.revokeObjectURL(prev[orientation].url!);
      return { ...prev, [orientation]: { file, remove: false, url: URL.createObjectURL(file) } };
    });
    pendingUploads.current.add(orientation);
    uploadSampleRef.current[orientation] = { loaded: 0, at: performance.now() };
    setBgUploads((prev) => ({
      ...prev,
      [orientation]: { loaded: 0, total: file.size, percent: 0, speed: 0 },
    }));
    void (async () => {
      try {
        const r = await api.appearance.uploadBackground(orientation, file, (loaded, total) => {
          const now = performance.now();
          const sample = uploadSampleRef.current[orientation];
          // 速度 = 相邻两次 progress 的字节增量 / 时间差；首帧没有样本，先显示 0
          const speed = sample && now > sample.at
            ? Math.max(0, ((loaded - sample.loaded) * 1000) / (now - sample.at))
            : 0;
          uploadSampleRef.current[orientation] = { loaded, at: now };
          setBgUploads((prev) => ({
            ...prev,
            [orientation]: {
              loaded,
              total,
              percent: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0,
              speed,
            },
          }));
        });
        if (!r.ok) throw new Error(r.message || '背景图上传失败');
        pendingUploads.current.delete(orientation);
        uploadSampleRef.current[orientation] = null;
        setBgUploads((prev) => ({ ...prev, [orientation]: null }));
        if (r.appearance) commitAppearance(r.appearance);
      } catch (e) {
        pendingUploads.current.delete(orientation);
        uploadSampleRef.current[orientation] = null;
        setBgUploads((prev) => ({ ...prev, [orientation]: null }));
        toast.error(errText(e) || t('settings.bgUploadFailed'));
        // 只清失败这一个方向（另一个方向可能还在上传），并回收它的预览 URL
        setBgDrafts((prev) => {
          const draft = prev[orientation];
          if (draft.url) URL.revokeObjectURL(draft.url);
          return { ...prev, [orientation]: { ...EMPTY_BACKGROUND_DRAFT } };
        });
      }
    })();
  };

  /** 背景适配方式：点了即存即生效（与背景图一样，不走保存按钮） */
  const changeBackgroundFit = (fit: BackgroundFit) => {
    if (appearance.bgFit === fit) return;
    flushAppearanceSave();
    // 先本地生效（立即重铺背景），失败再回滚
    const prev = appearance;
    commitAppearance({ ...appearance, bgFit: fit });
    void (async () => {
      try {
        const r = await api.appearance.saveBackgroundFit(fit);
        if (!r.ok) throw new Error('保存失败');
        if (r.appearance) commitAppearance(r.appearance);
      } catch {
        toast.error(t('settings.bgFitSaveFailed'));
        commitAppearance(prev);
      }
    })();
  };

  /**
   * 背景预设（默认 / 波浪）：点了即存即生效。
   * 与背景适配方式同一套路：先本地生效，接口失败再回滚。
   */
  const changeBackgroundPreset = (preset: BackgroundPreset) => {
    if (appearance.bgPreset === preset) return;
    flushAppearanceSave();
    const prev = appearance;
    commitAppearance({ ...appearance, bgPreset: preset });
    void (async () => {
      try {
        const r = await api.appearance.saveBackgroundPreset(preset);
        if (!r.ok) throw new Error('保存失败');
        if (r.appearance) commitAppearance(r.appearance);
      } catch {
        toast.error(t('settings.bgPresetSaveFailed'));
        commitAppearance(prev);
      }
    })();
  };

  /**
   * 自定义标题名：输入即存（防抖），无保存按钮。
   * 同步进本地缓存与已保存外观（保持 savedAppearanceRef 一致，避免其它外观保存把标题冲掉），
   * 但不调用 applyAppearance——按需求「刷新网页后」才在置顶栏/侧边栏生效。
   */
  const changeTitle = (raw: string) => {
    setTitleText(raw);
    const title = normalizeCustomTitle(raw);
    document.title = title || t('brand.kakake');
    setAppearance((prev) => {
      const nextState = { ...prev, customTitle: title };
      cacheAppearance(nextState);
      return nextState;
    });
    if (titleSaveTimer.current) clearTimeout(titleSaveTimer.current);
    titleSaveTimer.current = setTimeout(() => {
      api.appearance.saveTitle(title).catch(() => toast.error(t('settings.titleAutoSaveFailed')));
    }, 500);
  };

  /**
   * 按节点恢复默认外观：只重置悬浮窗里勾选的项，未勾选的保持当前设置。
   * 重置前先作废挂起的防抖写入，否则旧草稿会在重置请求之后落库把结果冲回去。
   */
  const resetAppearance = (sections: AppearanceResetSection[]) => {
    if (sections.length === 0 || resettingAppearance) return;
    if (appearanceSaveTimer.current) {
      clearTimeout(appearanceSaveTimer.current);
      appearanceSaveTimer.current = null;
    }
    if (appearanceCacheTimer.current) {
      clearTimeout(appearanceCacheTimer.current);
      appearanceCacheTimer.current = null;
    }
    if (titleSaveTimer.current) {
      clearTimeout(titleSaveTimer.current);
      titleSaveTimer.current = null;
    }
    setResettingAppearance(true);
    void api.appearance
      .reset(sections)
      .then((r) => {
        if (!r.ok) {
          toast.error(resText(r) || t('settings.resetAppearanceFailed'));
          return;
        }
        if (r.appearance) {
          pendingUploads.current.clear();
          commitAppearance(r.appearance);
          setTitleText(r.appearance.customTitle);
          document.title = r.appearance.customTitle || t('brand.kakake');
        }
        toast.success(t('settings.resetAppearanceDone'));
      })
      .catch((e) => toast.error(errText(e) || t('settings.resetAppearanceFailed')))
      .finally(() => setResettingAppearance(false));
  };

  // 把「重置」按钮挂到设置页置顶栏（与维护重启按钮并排），卸下分区或依赖变化时同步更新。
  // onConfirm 走 ref 转发：拖动外观滑条会频繁重渲染本分区，但顶栏控件不必跟着重建。
  const resetAppearanceRef = useRef(resetAppearance);
  resetAppearanceRef.current = resetAppearance;
  const onHeaderReset = useCallback((sections: AppearanceResetSection[]) => {
    resetAppearanceRef.current(sections);
  }, []);
  useEffect(() => {
    if (!setHeaderExtra) return;
    setHeaderExtra(
      <AppearanceResetControl
        testFeatureOn={testFeatureOn}
        resetting={resettingAppearance}
        onConfirm={onHeaderReset}
      />,
    );
    return () => setHeaderExtra(null);
  }, [setHeaderExtra, testFeatureOn, resettingAppearance, onHeaderReset]);

  const showWidget = useSettingsWidgetVisible();
  const appearanceVisible = showWidget('settings.title')
    || showWidget('settings.appearance')
    || showWidget('settings.colorScheme')
    || showWidget('settings.watermark')
    || showWidget('settings.performanceMode')
    || showWidget('settings.backgroundPreset')
    || (testFeatureOn && showWidget('settings.cursor'));
  if (!appearanceVisible) return null;

  return (
    <SettingsSection id="kk-sec-appearance" labelKey="settings.sectionAppearance">
      {/* 自定义标题：标题 + 输入框同一行，不折行、不加说明文字 */}
      <DashboardWidget id="settings.title" className="kk-stagger-item kk-stagger-slow-4 lg:col-span-2">
      <section
        data-tour="settings-title"
        className="kk-glass rounded-[1.25rem] p-5 sm:p-6"
      >
        <div data-tour="row-title" className="flex items-center gap-3 sm:gap-4">
          <Label
            htmlFor="customTitle"
            className="w-20 shrink-0 whitespace-nowrap text-base font-semibold tracking-tight text-slate-800 sm:w-24 sm:text-lg"
          >
            {t('settings.customTitle')}
          </Label>
          <Input
            id="customTitle"
            className="min-w-0 flex-1"
            value={titleText}
            onChange={(e) => changeTitle(e.target.value)}
            maxLength={CUSTOM_TITLE_MAX_LEN}
            placeholder={t('brand.kakake')}
            autoComplete="off"
          />
        </div>
      </section>
      </DashboardWidget>

      <SettingsCard
        widgetId="settings.appearance"
        className="kk-stagger-item kk-stagger-slow-4 lg:col-span-2"
        title={t('settings.appearance')}
        tourId="settings-appearance"
      >
        <AppearancePanel
          settings={appearanceDraft}
          previews={previews}
          disabled={false}
          bgTune={appearance.bgTune}
          onChange={pushAppearance}
          onPickBackground={pickBackground}
          onClearBackground={clearBackground}
          uploadProgress={bgUploads}
          bgFit={appearance.bgFit}
          onChangeBgFit={changeBackgroundFit}
        />
      </SettingsCard>

      <SettingsCard
        widgetId="settings.colorScheme"
        className="kk-stagger-item kk-stagger-slow-5 lg:col-span-2"
        title={t('settings.colorScheme')}
        tourId="settings-color"
      >
        <ColorPanel
          settings={appearanceDraft}
          disabled={false}
          onChange={pushAppearance}
        />
      </SettingsCard>

      {/*
        前端鼠标调整（准星光标）：属于「更高级的鼠标效果」装饰件，
        只在「测试功能」开关打开时出现——关掉开关整卡隐藏，准星也一并停用。
        第一行调准星颜色（仅单色，清空跟随品牌 Logo），下面六根滑动条调动态参数。
      */}
      {testFeatureOn && (
        <SettingsCard
        widgetId="settings.cursor"
          className="kk-stagger-item kk-stagger-slow-5 lg:col-span-2"
          title={t('settings.cursorPanel')}
          tourId="settings-cursor"
        >
          <CursorPanel
            settings={appearanceDraft}
            disabled={false}
            onChange={pushAppearance}
          />
        </SettingsCard>
      )}

      {/*
        页面水印：文字颜色在「配色方案 → 页面水印字体颜色」单独设置，
        非空即开启、清空即关闭，铺满 8787 下的所有界面且高于全部悬浮窗。
        卡片内部只有「标题 + 输入框 + 开关」一行，外加三根滑动条。
      */}
      <DashboardWidget id="settings.watermark" className="kk-stagger-item kk-stagger-slow-5 lg:col-span-2">
      <section
        data-tour="settings-watermark"
        className="kk-glass rounded-[1.25rem] p-5 sm:p-6"
      >
        <WatermarkPanel
          settings={appearanceDraft}
          disabled={false}
          onChange={pushAppearance}
        />
      </section>
      </DashboardWidget>

      <SettingsCard
        widgetId="settings.performanceMode"
        className="kk-stagger-item kk-stagger-slow-5 lg:col-span-2"
        title={t('settings.performanceMode')}
        description={t('settings.performanceModeDesc')}
        tourId="settings-performance"
      >
        <PerformanceModePanel />
      </SettingsCard>

      {/* 低配档照常显示（禁用 + 说明），整卡隐藏会显得「开过的东西自己不见了」 */}
      <SettingsCard
        widgetId="settings.backgroundPreset"
        className="kk-stagger-item kk-stagger-slow-5 lg:col-span-2"
        title={t('settings.backgroundPreset')}
        description={t('settings.backgroundPresetDesc')}
        tourId="settings-bg-preset"
      >
        <BackgroundPresetPanel
          value={appearance.bgPreset}
          onChange={changeBackgroundPreset}
          suppressed={hasCustomBackground(appearance)}
          disabled={deviceTier === 'low'}
        />
      </SettingsCard>
    </SettingsSection>
  );

  /** 移除背景图：立即删除并全局应用 */
  function clearBackground(orientation: BackgroundOrientation) {
    flushAppearanceSave();
    const hadSaved = !!appearance.backgrounds[orientation];
    setBgDrafts((prev) => {
      const draft = prev[orientation];
      if (draft.url) URL.revokeObjectURL(draft.url);
      return { ...prev, [orientation]: { file: null, remove: false, url: null } };
    });
    if (!hadSaved) return;
    void (async () => {
      try {
        const r = await api.appearance.deleteBackground(orientation);
        if (!r.ok) throw new Error(r.message || '背景图移除失败');
        if (r.appearance) commitAppearance(r.appearance);
      } catch (e) {
        toast.error(errText(e) || t('settings.bgRemoveFailed'));
      }
    })();
  }
}

/* ══════════════════════ 分区三：资源与商店 ══════════════════════ */

/** 资源商店来源切换卡：滑动高亮的两段选择条，点了即存；自定义源额外给地址输入框 */
function StoreOriginCard() {
  const t = useT();
  const ORIGINS: StoreOrigin[] = ['github', 'custom'];
  const [storeOrigin, setStoreOrigin] = useState<StoreOrigin>('github');
  const [storeOriginSaving, setStoreOriginSaving] = useState(false);
  const [customUrl, setCustomUrl] = useState('');
  const [auditStatus, setAuditStatus] = useState<'idle' | 'checking' | 'valid' | 'invalid'>('idle');
  const auditTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const auditSeqRef = useRef(0);
  const lastAuditedRef = useRef('');

  useEffect(() => {
    api.pluginStore
      .origin()
      .then((r) => {
        if (!r.ok) return;
        // 旧配置里的 kakake 源已被后端强制迁移为 github，这里兼容旧响应
        if (r.origin === 'kakake') {
          setStoreOrigin('github');
        } else if (r.origin === 'github' || r.origin === 'custom') {
          setStoreOrigin(r.origin);
        }
        if (r.customIndexUrl) {
          const url = r.customIndexUrl.trim();
          setCustomUrl(url);
          lastAuditedRef.current = url;
        }
      })
      .catch(() => { /* 保持默认 */ });
  }, []);

  useEffect(() => () => {
    if (auditTimerRef.current) clearTimeout(auditTimerRef.current);
  }, []);

  const persistOrigin = (next: StoreOrigin, url?: string) => {
    const prev = storeOrigin;
    setStoreOrigin(next);
    setStoreOriginSaving(true);
    api.pluginStore
      .setOrigin(next, url)
      .then((r) => {
        if (!r.ok) {
          setStoreOrigin(prev);
          toast.error(resText(r) || t('settings.switchSourceFailed'));
        } else {
          if (url) setCustomUrl(url);
          toast.success(t('settings.switchedTo', { name: storeOriginLabel(next, t) }));
        }
      })
      .catch((e) => {
        setStoreOrigin(prev);
        toast.error(errText(e));
      })
      .finally(() => setStoreOriginSaving(false));
  };

  const saveCustomUrl = (url: string): boolean => {
    if (!isCustomIndexUrl(url)) {
      toast.error(t('settings.customUrlInvalid'));
      return false;
    }
    const value = url.trim();
    setCustomUrl(value);
    persistOrigin('custom', value);
    return true;
  };

  const cancelAudit = () => {
    if (auditTimerRef.current) {
      clearTimeout(auditTimerRef.current);
      auditTimerRef.current = null;
    }
    auditSeqRef.current += 1;
  };

  const runAudit = (value: string, seq: number) => {
    setAuditStatus('checking');
    api.pluginStore
      .validateCustom(value)
      .then((r) => {
        if (seq !== auditSeqRef.current) return;
        lastAuditedRef.current = value;
        setAuditStatus(r.ok && r.valid ? 'valid' : 'invalid');
      })
      .catch(() => {
        if (seq !== auditSeqRef.current) return;
        lastAuditedRef.current = value;
        setAuditStatus('invalid');
      });
  };

  const handleUrlChange = (value: string) => {
    setCustomUrl(value);
    cancelAudit();
    setAuditStatus('idle');
  };

  const handleUrlFocus = () => {
    cancelAudit();
    setAuditStatus('idle');
  };

  const handleUrlBlur = (value: string) => {
    if (storeOrigin !== 'custom') return;
    saveCustomUrl(value);
    const trimmed = value.trim();
    if (trimmed === lastAuditedRef.current) return;
    cancelAudit();
    const seq = auditSeqRef.current;
    setAuditStatus('checking');
    auditTimerRef.current = setTimeout(() => {
      auditTimerRef.current = null;
      if (seq !== auditSeqRef.current) return;
      runAudit(trimmed, seq);
    }, 3000);
  };

  const changeStoreOrigin = (next: StoreOrigin) => {
    if (next === storeOrigin || storeOriginSaving) return;
    cancelAudit();
    setAuditStatus('idle');
    if (next === 'custom' && !isCustomIndexUrl(customUrl)) {
      setStoreOrigin('custom');
      toast.message(t('settings.customUrlRequired'));
      return;
    }
    persistOrigin(next, next === 'custom' ? customUrl.trim() : undefined);
  };

  const originIndex = Math.max(0, ORIGINS.indexOf(storeOrigin));

  return (
    <SettingsCard
        widgetId="settings.storeOrigin"
      className="kk-stagger-item kk-stagger-slow-6"
      title={t('settings.storeOrigin')}
      tourId="settings-store-origin"
      extra={
        <span className="text-xs font-normal leading-tight text-slate-400">
          {t('settings.customUrlHint')}
        </span>
      }
    >
      <div className="space-y-3">
        <div
          role="tablist"
          aria-label={t('settings.storeOrigin')}
          className="relative flex w-full items-center rounded-2xl border border-white/40 bg-white/20 p-1 backdrop-blur-sm"
        >
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-1 left-1 w-[calc(50%-0.167rem)] rounded-xl bg-teal-500/90 shadow-md kk-glow transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none"
            style={{ transform: `translateX(${originIndex * 100}%)` }}
          />
          {ORIGINS.map((key) => {
            const active = storeOrigin === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                disabled={storeOriginSaving}
                onClick={() => changeStoreOrigin(key)}
                className={cn(
                  'relative z-10 flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl text-sm font-medium transition-colors duration-200 disabled:opacity-60',
                  active ? 'text-white' : 'text-slate-600 hover:text-slate-800',
                )}
              >
                {storeOriginSaving && active ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : null}
                {storeOriginLabel(key, t)}
              </button>
            );
          })}
        </div>
        <div className="space-y-1.5">
          <Input
            id="custom-index-url"
            type="url"
            value={customUrl}
            onChange={(e) => handleUrlChange(e.target.value)}
            onFocus={handleUrlFocus}
            onBlur={(e) => handleUrlBlur(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); saveCustomUrl(customUrl); }
            }}
            placeholder={t('settings.customUrlPlaceholder')}
            disabled={storeOrigin !== 'custom' || storeOriginSaving}
            spellCheck={false}
            className={cn(
              'kk-field h-9 w-full font-mono text-xs',
              storeOrigin !== 'custom' && 'opacity-60',
              auditStatus === 'checking' && 'kk-audit-checking',
              auditStatus === 'valid' && 'kk-audit-valid',
              auditStatus === 'invalid' && 'kk-audit-invalid',
            )}
          />
        </div>
      </div>
    </SettingsCard>
  );
}

type GithubQuotaPair = {
  core?: { remaining: number; limit: number };
  search?: { remaining: number; limit: number };
};

function githubQuotasFromVerify(
  v: { valid: boolean; remaining?: number; limit?: number; quotas?: GithubQuotaPair } | null | undefined,
): GithubQuotaPair | null {
  if (!v?.valid) return null;
  if (v.quotas?.core || v.quotas?.search) return v.quotas;
  // 后端兼容字段只有 core：旧响应也能显示，不至于空着
  if (typeof v.remaining === 'number' && typeof v.limit === 'number') {
    return { core: { remaining: v.remaining, limit: v.limit } };
  }
  return null;
}

function formatGithubQuota(q: { remaining: number; limit: number } | undefined): string {
  return q ? `${q.remaining.toLocaleString()}/${q.limit.toLocaleString()}` : '-/-';
}

/** GitHub API Token 卡：填了提升商店限流额度，保存即校验并展示余量 */
function GithubTokenCard() {
  const t = useT();
  const [ghToken, setGhToken] = useState('');
  const [ghTokenSaved, setGhTokenSaved] = useState('');
  const [ghTokenShow, setGhTokenShow] = useState(false);
  const [ghTokenSaving, setGhTokenSaving] = useState(false);
  const [ghQuota, setGhQuota] = useState<GithubQuotaPair | null>(null);

  useEffect(() => {
    api.settings
      .githubToken()
      .then((r) => {
        if (r.ok) {
          setGhToken(r.token);
          setGhTokenSaved(r.token);
          setGhQuota(r.configured ? githubQuotasFromVerify(r.verify) : null);
        }
      })
      .catch(() => { /* 保持空值 */ });
  }, []);

  const saveGithubToken = () => {
    if (ghTokenSaving) return;
    setGhTokenSaving(true);
    api.settings
      .saveGithubToken(ghToken.trim())
      .then((r) => {
        if (!r.ok) {
          toast.error(resText(r) || t('settings.saveFailed'));
          return;
        }
        setGhToken(r.token);
        setGhTokenSaved(r.token);
        if (!r.token) {
          setGhQuota(null);
          toast.success(t('settings.ghTokenCleared'));
          return;
        }
        const v = r.verify;
        setGhQuota(githubQuotasFromVerify(v));
        if (v?.valid) {
          toast.success(t('settings.tokenSavedVerified'));
        } else {
          toast.error(resText(v) || t('settings.tokenVerifyFailed'));
        }
      })
      .catch((e) => toast.error(errText(e)))
      .finally(() => setGhTokenSaving(false));
  };

  return (
    <SettingsCard
        widgetId="settings.githubToken"
      className="kk-stagger-item kk-stagger-slow-6"
      title="GitHub API Token"
      tourId="settings-github"
      extra={
        <span
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-slate-500/10 px-2.5 py-1 text-xs font-medium tabular-nums text-slate-600"
          title={t('settings.ghQuotaTitle')}
        >
          {ghQuota ? (
            <>
              <span>{t('settings.ghQuotaCore')}</span>
              <span>{formatGithubQuota(ghQuota.core)}</span>
              <span className="text-slate-300">·</span>
              <span>{t('settings.ghQuotaSearch')}</span>
              <span>{formatGithubQuota(ghQuota.search)}</span>
            </>
          ) : (
            '-/-'
          )}
        </span>
      }
    >
      <div className="flex items-center gap-2">
        <Input
          id="github-token"
          type={ghTokenShow ? 'text' : 'password'}
          value={ghToken}
          onChange={(e) => setGhToken(e.target.value)}
          placeholder={t('settings.githubTokenPlaceholder')}
          // 用 new-password 而不是 off：Chromium 会忽略密码框上的 off，
          // 按登录密码框处理并强铺一层不透明的自动填充底色，盖掉透明与毛玻璃。
          autoComplete="new-password"
          spellCheck={false}
          // kk-field：Input 基类里的 bg-white/20 + border-white/30 + backdrop-blur-sm
          // 都是写死值，外观设置管不到它；换成受控槽后透明度 / 模糊 / 阴影一起走
          className="kk-field h-9 flex-1 font-mono text-xs"
        />
        <Button
          type="button"
          variant="outline"
          className="h-9 shrink-0 px-2.5"
          aria-label={ghTokenShow ? t('settings.hideToken') : t('settings.showToken')}
          onClick={() => setGhTokenShow((v) => !v)}
        >
          {ghTokenShow ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </Button>
        <Button
          type="button"
          className="h-9 shrink-0"
          disabled={ghTokenSaving || ghToken.trim() === ghTokenSaved}
          onClick={saveGithubToken}
        >
          {ghTokenSaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          {t('btn.save')}
        </Button>
      </div>
      <p className="text-xs leading-relaxed text-slate-400">
        {t('settings.ghTokenNewPrefix')}
        {' '}
        <QuietExternal
          href="https://github.com/settings/tokens"
          className="text-teal-600 underline decoration-dotted underline-offset-2 hover:text-teal-700"
        >
          github.com/settings/tokens
        </QuietExternal>
        {' '}
        {t('settings.ghTokenNewSuffix')}
      </p>
    </SettingsCard>
  );
}

/**
 * 多线程下载卡：只有名字 + 开关，无任何说明文字；开启后才出现生效范围，
 * 以及同行两列的阈值与并发线程数输入框（阈值仅在「大文件」模式下出现）——
 * 整卡高度随内容收缩，不预留占位。
 * 独占一整行挂在「环境与帮助」分区末尾，避免和对半网格互相拉伸。
 * 仅对 GitHub/URL 直链源生效，咔咔珂源后端固定单流。
 */
function MultiThreadCard() {
  const t = useT();
  const [cfg, setCfg] = useState<{
    multiThread: boolean;
    mode: 'always' | 'minSize';
    minSizeMB: number;
    threads: number;
  } | null>(null);
  const [minSizeText, setMinSizeText] = useState('4');
  const [threadsText, setThreadsText] = useState('4');

  useEffect(() => {
    api.pluginStore
      .downloadConfig()
      .then((r) => {
        if (r.ok) {
          setCfg({
            multiThread: !!r.multiThread,
            mode: r.mode === 'always' ? 'always' : 'minSize',
            minSizeMB: r.minSizeMB,
            threads: r.threads,
          });
          setMinSizeText(String(r.minSizeMB));
          setThreadsText(String(r.threads));
        }
      })
      .catch(() => { /* 加载失败保持关闭态 */ });
  }, []);

  const save = (patch: {
    multiThread?: boolean;
    mode?: 'always' | 'minSize';
    minSizeMB?: number;
    threads?: number;
  }) => {
    if (!cfg) return;
    const prev = cfg;
    setCfg({ ...cfg, ...patch });
    api.pluginStore
      .setDownloadConfig(patch)
      .then((r) => {
        if (r.ok) {
          setCfg({
            multiThread: r.multiThread,
            mode: r.mode === 'always' ? 'always' : 'minSize',
            minSizeMB: r.minSizeMB,
            threads: r.threads,
          });
          setThreadsText(String(r.threads));
        } else {
          setCfg(prev);
          toast.error(resText(r) || t('settings.multiThreadSaveFailed'));
        }
      })
      .catch((e) => {
        setCfg(prev);
        toast.error(errText(e) || t('settings.multiThreadSaveFailed'));
      });
  };

  return (
    <DashboardWidget id="settings.multiThread" className="kk-stagger-item kk-stagger-slow-6 lg:col-span-2">
    <section data-tour="settings-multi-thread" className="kk-glass flex flex-col rounded-[1.25rem] p-5 sm:p-6">
      <div className="flex items-center justify-between gap-4">
        <h2 className="min-w-0 truncate text-lg font-semibold tracking-tight text-slate-800">
          {t('settings.multiThread')}
        </h2>
        <Switch
          checked={cfg?.multiThread ?? false}
          disabled={!cfg}
          onCheckedChange={(v) => save({ multiThread: v })}
          aria-label={t('settings.multiThread')}
          className="shrink-0"
        />
      </div>
      {cfg?.multiThread ? (
        <div className="mt-5 space-y-4 border-t border-white/40 pt-5">
          <FormRow label={t('settings.multiThreadScope')} htmlFor="mt-scope">
            <div
              role="tablist"
              aria-label={t('settings.multiThreadScope')}
              className="relative flex w-full items-center rounded-2xl border border-white/40 bg-white/20 p-1 backdrop-blur-sm"
            >
              <span
                aria-hidden
                className="pointer-events-none absolute inset-y-1 left-1 w-[calc(50%-0.25rem)] rounded-xl bg-teal-500/90 shadow-md kk-glow transition-transform duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none"
                style={{ transform: cfg.mode === 'minSize' ? 'translateX(100%)' : 'translateX(0)' }}
              />
              {(['always', 'minSize'] as const).map((key) => {
                const active = cfg.mode === key;
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => save({ mode: key })}
                    className={cn(
                      'relative z-10 flex h-9 flex-1 items-center justify-center rounded-xl text-sm font-medium transition-colors duration-200',
                      active ? 'text-white' : 'text-slate-600 hover:text-slate-800',
                    )}
                  >
                    {key === 'always' ? t('settings.multiThreadAll') : t('settings.multiThreadMinSize')}
                  </button>
                );
              })}
            </div>
          </FormRow>
          {/* 阈值与并发线程数固定同行两列：grid 两列 + min-w-0，窄屏也只压缩不换行 */}
          <div className="grid grid-cols-2 gap-3">
            {cfg.mode === 'minSize' ? (
              <div className="min-w-0">
                <Label htmlFor="mt-min-size" className="mb-1.5 block text-sm font-medium text-slate-600">
                  {t('settings.multiThreadThreshold')}
                </Label>
                <div className="flex min-w-0 items-center gap-2">
                  <Input
                    id="mt-min-size"
                    type="number"
                    min={1}
                    max={1024}
                    value={minSizeText}
                    onChange={(e) => setMinSizeText(e.target.value)}
                    onBlur={() => {
                      const n = Math.round(Number(minSizeText.trim()));
                      if (!Number.isFinite(n)) {
                        setMinSizeText(String(cfg.minSizeMB));
                        return;
                      }
                      const clamped = Math.min(1024, Math.max(1, n));
                      setMinSizeText(String(clamped));
                      if (clamped !== cfg.minSizeMB) save({ minSizeMB: clamped });
                    }}
                    className="kk-field h-9 min-w-0 flex-1 text-sm"
                  />
                  <span className="shrink-0 text-sm text-slate-500">MB</span>
                </div>
              </div>
            ) : null}
            <div className={cn('min-w-0', cfg.mode !== 'minSize' && 'col-span-2')}>
              <Label htmlFor="mt-threads" className="mb-1.5 block text-sm font-medium text-slate-600">
                {t('settings.multiThreadThreads')}
              </Label>
              <Input
                id="mt-threads"
                type="number"
                min={2}
                max={16}
                value={threadsText}
                onChange={(e) => setThreadsText(e.target.value)}
                onBlur={() => {
                  const n = Math.round(Number(threadsText.trim()));
                  if (!Number.isFinite(n)) {
                    setThreadsText(String(cfg.threads));
                    return;
                  }
                  const clamped = Math.min(16, Math.max(2, n));
                  setThreadsText(String(clamped));
                  if (clamped !== cfg.threads) save({ threads: clamped });
                }}
                className="kk-field h-9 w-full text-sm"
              />
            </div>
          </div>
        </div>
      ) : null}
    </section>
    </DashboardWidget>
  );
}

function TestFeatureCard() {
  const t = useT();
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    api.testFeature
      .get()
      .then((r) => {
        if (r.ok) setEnabled(r.enabled);
      })
      .catch(() => { setEnabled(false); });
  }, []);

  const save = (next: boolean) => {
    if (enabled === null) return;
    const prev = enabled;
    setEnabled(next);
    api.testFeature
      .save(next)
      .then((r) => {
        if (r.ok) {
          setEnabled(r.enabled);
          // 广播给全局装饰件（如准星光标）：开关切换后实时启停，无需整页刷新
          window.dispatchEvent(new CustomEvent('kk-test-feature-changed', { detail: r.enabled }));
        } else {
          setEnabled(prev);
          toast.error(resText(r) || t('settings.testFeatureSaveFailed'));
        }
      })
      .catch((e) => {
        setEnabled(prev);
        toast.error(errText(e) || t('settings.testFeatureSaveFailed'));
      });
  };

  return (
    <DashboardWidget id="settings.testFeature" className="kk-stagger-item kk-stagger-slow-6 lg:col-span-2">
    <section data-tour="settings-test-feature" className="kk-glass flex flex-col rounded-[1.25rem] p-5 sm:p-6">
      <div className="flex items-center justify-between gap-4">
        <h2 className="min-w-0 truncate text-lg font-semibold tracking-tight text-slate-800">
          {t('settings.testFeature')}
        </h2>
        <Switch
          checked={enabled ?? false}
          disabled={enabled === null}
          onCheckedChange={save}
          aria-label={t('settings.testFeature')}
          className="shrink-0"
        />
      </div>
    </section>
    </DashboardWidget>
  );
}

function StoreSection() {
  const t = useT();
  const showWidget = useSettingsWidgetVisible();
  if (
    !showWidget('settings.resourceWebsite')
    && !showWidget('settings.storeOrigin')
    && !showWidget('settings.githubToken')
    && !showWidget('settings.language')
  ) return null;
  return (
    <SettingsSection id="kk-sec-store" labelKey="settings.sectionStore">
      <SettingsCard
        widgetId="settings.resourceWebsite"
        className="kk-stagger-item kk-stagger-slow-6"
        title={t('settings.resourceWebsite')}
        tourId="settings-resource"
      >
        <div className="flex flex-col gap-2">
          <QuietExternal
            href={PLUGIN_STORE_GITHUB_URL}
            title={t('settings.resourceWebsiteGithub')}
            className="inline-flex w-full items-center gap-2 rounded-xl border border-white/40 bg-white/20 px-3.5 py-2.5 text-sm text-teal-700 backdrop-blur-sm transition-colors hover:bg-white/30 hover:text-teal-800"
          >
            <Github className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate text-left">{PLUGIN_STORE_GITHUB_URL}</span>
          </QuietExternal>
        </div>
      </SettingsCard>

      <StoreOriginCard />
      <GithubTokenCard />

      <SettingsCard
        widgetId="settings.language"
        className="kk-stagger-item kk-stagger-slow-6"
        title={t('settings.language')}
        tourId="settings-language"
      >
        <LanguageSwitcher />
      </SettingsCard>
    </SettingsSection>
  );
}

/* ══════════════════════ 分区四：环境与帮助 ══════════════════════ */

/**
 * 用户协议：本地内置 / 远程 GitHub。
 * 点击后走现有 /announcement 页面查看（?view=1），不另做一套展示模板。
 *
 * 镜像不在这里单独选：直接用「检查更新」当前生效的那个（同一份 localStorage，
 * 没选过就交给后端取 activeMirrorId），避免两处下拉各选各的。
 */
function AgreementCard() {
  const t = useT();
  const navigate = useNavigate();

  const open = (source: 'local' | 'remote') => {
    const params = new URLSearchParams({ view: '1', source });
    if (source === 'remote') {
      let mirror = '';
      try {
        mirror = localStorage.getItem('kakake_update_mirror') || '';
      } catch { /* 隐私模式下不可读，交给后端按 activeMirrorId 兜底 */ }
      params.set('mirror', mirror || 'auto');
    }
    navigate(`/announcement?${params.toString()}`);
  };

  return (
    <SettingsCard
        widgetId="settings.agreement"
      className="kk-stagger-item kk-stagger-slow-6"
      title={t('settings.agreement')}
      description={t('settings.agreementDesc')}
      tourId="settings-agreement"
    >
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          type="button"
          variant="outline"
          className="flex-1 justify-start gap-2"
          onClick={() => open('local')}
        >
          <FileText className="h-4 w-4 shrink-0 text-teal-600" />
          {t('settings.agreementLocal')}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="flex-1 justify-start gap-2"
          onClick={() => open('remote')}
        >
          <Globe className="h-4 w-4 shrink-0 text-teal-600" />
          {t('settings.agreementRemote')}
        </Button>
      </div>
    </SettingsCard>
  );
}

function SystemSection() {
  const t = useT();
  const showWidget = useSettingsWidgetVisible();
  if (
    !showWidget('settings.tour')
    && !showWidget('settings.agreement')
    && !showWidget('settings.multiThread')
    && !showWidget('settings.customMirrors')
    && !showWidget('settings.testFeature')
  ) return null;
  return (
    <SettingsSection id="kk-sec-system" labelKey="settings.sectionSystem">
      <SettingsCard
        widgetId="settings.tour"
        className="kk-stagger-item kk-stagger-slow-6"
        title={t('settings.tour')}
        description={t('settings.tourDesc')}
        tourId="settings-tour"
      >
        <Button
          type="button"
          variant="outline"
          className="w-full justify-start gap-2"
          onClick={startProductTour}
        >
          <Compass className="h-4 w-4 shrink-0 text-teal-600" />
          {t('settings.viewTour')}
        </Button>
      </SettingsCard>

      <AgreementCard />

      <MultiThreadCard />

      <CustomMirrorsCard />

      <TestFeatureCard />
    </SettingsSection>
  );
}

/* ══════════════════════ 分区：Android 版专区 ══════════════════════ */

type OverlayTarget = 'ball' | 'stealth';

/**
 * Android 版专区：只在内置 WebView（UA 带 KakakeAndroid）里出现，浏览器与桌面端完全不可见。
 * 两种形态的悬浮窗保活（二选一、互斥，共用同一个「显示在其他应用上层」授权）：
 *  - 悬浮球：屏幕上可见、可拖动的圆形悬浮窗，点一下回到控制台；
 *  - 隐形悬浮窗：1×1 透明、不可点不可拖的悬浮窗，肉眼完全看不见，同样被系统当作可见覆盖层。
 * 开启其中一个会自动关闭并移除另一个，屏幕上不会同时出现两个窗口。
 * 开关状态与权限都在原生侧（SharedPreferences + SYSTEM_ALERT_WINDOW），这里只经 KakakeRuntime 桥读写。
 */
function AndroidSection() {
  const t = useT();
  const showWidget = useSettingsWidgetVisible();
  const [granted, setGranted] = useState(false);
  const [ball, setBall] = useState(false);
  const [stealth, setStealth] = useState(false);
  const [busy, setBusy] = useState(false);
  // 点了开关但还没授权：从系统设置返回并已授权时自动把对应那个开关打开
  const pendingRef = useRef<OverlayTarget | null>(null);

  const sync = useCallback(() => {
    const bridge = getKakakeRuntimeBridge();
    const raw = bridge?.floatingBallState?.();
    if (!raw) return;
    try {
      const state = JSON.parse(raw) as { enabled?: boolean; stealth?: boolean; granted?: boolean };
      const ok = Boolean(state.granted);
      setGranted(ok);
      const pending = pendingRef.current;
      if (pending && ok) {
        pendingRef.current = null;
        if (pending === 'ball') {
          bridge?.setFloatingBall?.(true);
          setBall(true);
          toast.success(t('settings.androidFloatingBallOn'));
        } else {
          bridge?.setStealthOverlay?.(true);
          setStealth(true);
          toast.success(t('settings.androidStealthOn'));
        }
        return;
      }
      setBall(Boolean(state.enabled) && ok);
      setStealth(Boolean(state.stealth) && ok);
    } catch { /* 桥接返回异常时维持现状 */ }
  }, [t]);

  useEffect(() => {
    if (!isKakakeAndroid()) return;
    sync();
    const onVisible = () => { if (document.visibilityState === 'visible') sync(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', sync);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', sync);
    };
  }, [sync]);

  const toggleOverlay = (target: OverlayTarget, next: boolean) => {
    const bridge = getKakakeRuntimeBridge();
    if (!bridge) {
      toast.error(t('settings.androidNoBridge'));
      return;
    }
    setBusy(true);
    try {
      // 直接以 bridge.xxx() 调用：WebView 注入的 Java 对象方法依赖正确的 this，
      // 先把方法取到变量再调会抛 Illegal invocation，表现为只弹「设置失败」且不跳授权页。
      const res = target === 'ball'
        ? bridge.setFloatingBall?.(next)
        : bridge.setStealthOverlay?.(next);
      if (res === undefined) {
        toast.error(t('settings.androidNoBridge'));
        return;
      }
      if (res === 'NEED_PERMISSION') {
        pendingRef.current = target;
        toast.message(t('settings.androidOverlayHint'));
        bridge.openOverlaySettings?.();
        return;
      }
      if (res === 'OK') {
        pendingRef.current = null;
        if (target === 'ball') {
          setBall(next);
          if (next) setStealth(false);
          if (next) toast.success(t('settings.androidFloatingBallOn'));
          else toast.message(t('settings.androidFloatingBallOff'));
        } else {
          setStealth(next);
          if (next) setBall(false);
          if (next) toast.success(t('settings.androidStealthOn'));
          else toast.message(t('settings.androidStealthOff'));
        }
        // 以原生侧状态为准（两种形态互斥，另一个开关会自动复位）
        sync();
      } else {
        toast.error(res || t('settings.androidFloatingBallFailed'));
      }
    } catch {
      toast.error(t('settings.androidFloatingBallFailed'));
    } finally {
      setBusy(false);
    }
  };

  const showBall = showWidget('settings.androidZone');
  const showStealth = showWidget('settings.androidStealth');
  if (!isKakakeAndroid() || (!showBall && !showStealth)) return null;

  return (
    <SettingsSection id="kk-sec-android" labelKey="settings.sectionAndroid">
      {showBall ? (
      <SettingsCard
        widgetId="settings.androidZone"
        className="kk-stagger-item kk-stagger-slow-6"
        title={t('settings.androidFloatingBall')}
        description={t('settings.androidFloatingBallDesc')}
        tourId="settings-android-floating-ball"
        inlineExtra
        extra={
          <Switch
            checked={ball}
            disabled={busy}
            onCheckedChange={(v) => toggleOverlay('ball', v)}
            aria-label={t('settings.androidFloatingBall')}
            className="shrink-0"
          />
        }
      >
        <p className="text-xs leading-relaxed text-slate-500">
          {granted
            ? t('settings.androidFloatingBallGranted')
            : t('settings.androidFloatingBallUngranted')}
        </p>
      </SettingsCard>
      ) : null}

      {showStealth ? (
        <SettingsCard
          widgetId="settings.androidStealth"
          className="kk-stagger-item kk-stagger-slow-6"
          title={t('settings.androidStealth')}
          description={t('settings.androidStealthDesc')}
          tourId="settings-android-stealth"
          inlineExtra
          extra={
            <Switch
              checked={stealth}
              disabled={busy}
              onCheckedChange={(v) => toggleOverlay('stealth', v)}
              aria-label={t('settings.androidStealth')}
              className="shrink-0"
            />
          }
        >
          <p className="text-xs leading-relaxed text-slate-500">
            {granted
              ? t('settings.androidStealthGranted')
              : t('settings.androidFloatingBallUngranted')}
          </p>
        </SettingsCard>
      ) : null}
    </SettingsSection>
  );
}

/* ══════════════════════ 页面入口 ══════════════════════ */

export default function SettingsPage() {
  const t = useT();
  const { layoutReady } = useLayoutEdit();
  const showWidget = useSettingsWidgetVisible();
  // 顶栏放「重置」（外观分区挂载）与「重启」入口：重置按节点选择；重启 = 清理缓存 + 自检 + 重启进程
  const [headerExtra, setHeaderExtra] = useState<ReactNode>(null);
  usePageHeader(
    () => ({
      actions: (
        <>
          {headerExtra}
          <MaintenanceRestartButton />
        </>
      ),
    }),
    [t, headerExtra],
  );
  if (!layoutReady) {
    return (
      <div className="flex w-full flex-col gap-6 lg:gap-8">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="h-40 w-full animate-pulse rounded-[1.25rem] bg-white/25" />
        ))}
      </div>
    );
  }
  return (
    /* 设置页是长内容流式页：根层不能 h-full/min-h-0 自锁到视口高度，
       否则竖屏下后半段卡片会溢出滚动容器被裁掉（表现为只剩三分之一内容）。
       高度交给 .kk-page-flow 随内容长高，滚动由外层 [data-kk-page-scroll] 负责。 */
    <SettingsHeaderExtraContext.Provider value={setHeaderExtra}>
    <div className="flex w-full flex-col gap-6 lg:gap-8">
      {/* 「系统设置」标题已由顶栏显示，这里直接从分区开始，不再占用顶栏下方空间 */}
      <div className="relative flex flex-col gap-6 md:pb-0 lg:gap-8">
        <RuntimeSection />
        <AndroidSection />
        <AppearanceSection />
        <StoreSection />
        <SystemSection />

        {/* 维护自检报告：放在页面最底端——重启入口在顶栏，这里是它的「结果回执」 */}
        {showWidget('settings.maintenanceReport') ? (
        <SettingsSection id="kk-sec-maintenance" labelKey="settings.maintenance">
          <SettingsCard
        widgetId="settings.maintenanceReport"
            className="kk-stagger-item kk-stagger-slow-6 lg:col-span-2"
            title={t('settings.maintenanceLast')}
            description={t('settings.maintenanceHeaderHint')}
            tourId="settings-maintenance-report"
          >
            <MaintenanceReportCard />
          </SettingsCard>
        </SettingsSection>
        ) : null}
      </div>
    </div>
    </SettingsHeaderExtraContext.Provider>
  );
}
