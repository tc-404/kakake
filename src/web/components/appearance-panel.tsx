import { useMemo, useState, useSyncExternalStore } from 'react';
import { Label } from '@/components/ui/label';
import { Slider } from '@/components/ui/slider';
import { WakeSlider } from '@/components/wake-slider';
import { BackgroundPicker, type BackgroundPreview, type BackgroundUploadProgress } from '@/components/background-picker';
import {
  APPEARANCE_RANGES,
  BACKGROUND_FIT_OPTIONS,
  BG_TUNE_FIELDS,
  BG_TUNE_RANGES,
  DEFAULT_BACKGROUND_TUNE,
  cardShadowPercent,
  effectiveBackgroundPreset,
  formatAppearanceValue,
  getAppearanceSnapshot,
  normalizeBackgroundTuneState,
  subscribeAppearance,
  type AppearanceSettings,
  type AppearanceState,
  type BackgroundFit,
  type BackgroundOrientation,
  type BackgroundTune,
} from '@/lib/appearance';
import { getDeviceTier, subscribeDeviceTier } from '@/lib/device-tier';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';

/**
 * 波浪预设下滑动条的尾迹外观。
 * 高度取 44（= CSS 的 min-height，保证触摸目标够大），静止 12 → 抬起后有明显落差。
 *
 * 竖条根数不写死：由轨道实测宽度按「每根 6px」反推（16–160 根），
 * 所以电脑和手机上每一格都是同样尺寸的竖向小长方形——写死 30 根的话，
 * 桌面端一根会被拉到 10px 宽、12px 高，成了小方块。静止高度不足时组件会
 * 自动按 cellRatio 抬起来补，形态一致性由组件兜住。
 */
const WAKE = {
  bars: 30,
  cellWidth: 6,
  minBars: 16,
  maxBars: 160,
  cellRatio: 2.2,
  height: 44,
  restHeight: 12,
  gap: 3,
  fillColor: 'rgb(var(--kk-comp-rgb))',
  trackColor: 'hsl(var(--foreground) / 0.16)',
  crestColor: 'rgb(var(--kk-comp-soft-rgb))',
  reach: 5.5,
  sensitivity: 1.25,
} as const;

const TUNE_I18N: Record<keyof BackgroundTune, string> = {
  rotate: 'settings.bgTuneRotate',
  scale: 'settings.bgTuneScale',
  y: 'settings.bgTuneY',
  x: 'settings.bgTuneX',
};

const TUNE_VALUE: Record<keyof BackgroundTune, (v: number) => string> = {
  rotate: (v) => `${v}°`,
  scale: (v) => `${v > 0 ? '+' : ''}${v}%`,
  y: (v) => `${v}%`,
  x: (v) => `${v}%`,
};

/** 只有这几项走滑动条，两组颜色交给色盘 */
type SliderKey =
  | 'uiSpeed' | 'cardOpacity' | 'cardBlur' | 'card2Opacity' | 'card2Blur' | 'cardShadow'
  | 'backgroundBlur' | 'pluginBgOpacity' | 'pluginBgShadeOpacity' | 'pluginBgBlur'
  | 'sidebarWidthPc' | 'sidebarWidthMobile';

/**
 * 滑动条按用途分组，组与组之间一条横线分隔，
 * 免得九根条连成一片、分不清哪根管什么。
 * 组名按用户要求不渲染（title 字段保留以便日后恢复）。
 */
const GROUPS: { title: string; rows: { key: SliderKey; i18nKey: string }[] }[] = [
  {
    title: '动效',
    rows: [
      { key: 'uiSpeed', i18nKey: 'settings.fxSpeed' },
    ],
  },
  {
    /*
     * 卡片透明度与卡片模糊度是同一张卡片（.kk-glass / .kk-card）的两个参数，
     * 必须相邻、且用同一个前缀。此前模糊那条叫「组件模糊度」、又被分组线隔到别的组里，
     * 读起来就像「只有卡片透明度、缺了卡片模糊度」——这里的命名是对齐过的，别再拆开。
     */
    title: '卡片',
    rows: [
      { key: 'cardOpacity', i18nKey: 'settings.cardOpacityLabel' },
      { key: 'cardBlur', i18nKey: 'settings.cardBlurLabel' },
    ],
  },
  {
    // 悬浮窗 / 资源与插件界面等次级表面（.kk-glass-2）
    title: '悬浮层',
    rows: [
      { key: 'card2Opacity', i18nKey: 'settings.card2OpacityLabel' },
      { key: 'card2Blur', i18nKey: 'settings.card2BlurLabel' },
    ],
  },
  {
    title: '阴影与背景',
    rows: [
      { key: 'cardShadow', i18nKey: 'settings.cardShadowLabel' },
      { key: 'backgroundBlur', i18nKey: 'settings.bgBlurLabel' },
    ],
  },
  {
    // 插件列表卡片背景图：图片透明度、白层遮罩透明度与模糊度
    title: '插件背景',
    rows: [
      { key: 'pluginBgOpacity', i18nKey: 'settings.pluginBgOpacityLabel' },
      { key: 'pluginBgShadeOpacity', i18nKey: 'settings.pluginBgShadeOpacityLabel' },
      { key: 'pluginBgBlur', i18nKey: 'settings.pluginBgBlurLabel' },
    ],
  },
  {
    title: '侧边栏',
    rows: [
      { key: 'sidebarWidthPc', i18nKey: 'settings.sidebarWidthPc' },
      { key: 'sidebarWidthMobile', i18nKey: 'settings.sidebarWidthMobile' },
    ],
  },
];

/**
 * 界面外观面板：两张背景图卡 + 一排滑动条（数值项走这里，两组颜色交给色盘）。
 * 纯受控组件，改动只写回上层 state，点保存后才真正应用到全站。
 */
export function AppearancePanel({
  settings,
  previews,
  disabled,
  bgTune,
  onChange,
  onPickBackground,
  onClearBackground,
  uploadProgress,
  bgFit,
  onChangeBgFit,
}: {
  settings: AppearanceSettings;
  previews: Record<BackgroundOrientation, BackgroundPreview | null>;
  disabled?: boolean;
  bgTune: Record<BackgroundOrientation, BackgroundTune>;
  onChange: (patch: Partial<AppearanceState>) => void;
  onPickBackground: (orientation: BackgroundOrientation, file: File) => void;
  onClearBackground: (orientation: BackgroundOrientation) => void;
  /** 各方向的真实上传进度，展示在背景卡上 */
  uploadProgress: Record<BackgroundOrientation, BackgroundUploadProgress | null>;
  /** 背景适配方式（非数值字段，单独保存，不走滑动条草稿） */
  bgFit: BackgroundFit;
  onChangeBgFit: (fit: BackgroundFit) => void;
}) {
  // 波浪预设下换用 WakeSlider。判定与背景渲染层、设置页的背景预设卡片共用同一个函数：
  // 自定义背景 / 低配档都会退回出厂，滑动条也跟着退回原生那根。
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearanceSnapshot, getAppearanceSnapshot);
  const tier = useSyncExternalStore(subscribeDeviceTier, getDeviceTier, getDeviceTier);
  const waves = effectiveBackgroundPreset(appearance, tier) === 'waves';
  const t = useT();

  const [activeTune, setActiveTune] = useState<BackgroundOrientation | null>(null);
  const tunes = normalizeBackgroundTuneState(bgTune);
  const activeTuneValue = activeTune ? tunes[activeTune] : DEFAULT_BACKGROUND_TUNE;
  const tuneLocked = !activeTune || !!disabled;

  const sliderFor = (field: keyof BackgroundTune, onValue: (v: number) => void) => {
    const range = BG_TUNE_RANGES[field];
    const id = `appearance-bg-${field}`;
    const value = activeTuneValue[field];
    const shared = {
      id,
      className: 'order-3 w-full min-w-0 sm:order-2 sm:w-auto sm:flex-1',
      min: range.min,
      max: range.max,
      step: range.step,
      value,
      disabled: tuneLocked,
      showValueBubble: true,
    };
    return waves ? (
      <WakeSlider
        {...shared}
        ariaLabel={t(TUNE_I18N[field])}
        formatValue={TUNE_VALUE[field]}
        bars={WAKE.bars}
        cellWidth={WAKE.cellWidth}
        minBars={WAKE.minBars}
        maxBars={WAKE.maxBars}
        cellRatio={WAKE.cellRatio}
        height={WAKE.height}
        restHeight={WAKE.restHeight}
        gap={WAKE.gap}
        fillColor={WAKE.fillColor}
        trackColor={WAKE.trackColor}
        crestColor={WAKE.crestColor}
        reach={WAKE.reach}
        sensitivity={WAKE.sensitivity}
        onChange={onValue}
      />
    ) : (
      <Slider
        {...shared}
        valueText={TUNE_VALUE[field](value)}
        onValueChange={onValue}
      />
    );
  };

  // 背景适配方式：用本地 key 表按 opt.value 取 i18n，原中文留在 lib/appearance.ts 作兜底。
  const FIT_I18N: Record<string, string> = {
    cover: 'settings.bgFitCover',
    stretch: 'settings.bgFitStretch',
    contain: 'settings.bgFitContain',
  };
  const FIT_HINT_I18N: Record<string, string> = {
    cover: 'settings.bgFitCoverHint',
    stretch: 'settings.bgFitStretchHint',
    contain: 'settings.bgFitContainHint',
  };

  // 数值单位（倍 / 百分比 / 像素）随语言切换；cardShadow 已是纯百分号，无需翻译。
  const valueText = useMemo(() => ({
    uiSpeed: (v: number) => t('settings.valTimes', { n: v.toFixed(1) }),
    cardOpacity: (v: number) => t('settings.valPercent', { n: Math.round(v * 100) }),
    cardBlur: (v: number) => t('settings.valPixel', { n: Math.round(v) }),
    card2Opacity: (v: number) => t('settings.valPercent', { n: Math.round(v * 100) }),
    card2Blur: (v: number) => t('settings.valPixel', { n: Math.round(v) }),
    cardShadow: (v: number) => `${cardShadowPercent(v)}%`,
    backgroundBlur: (v: number) => t('settings.valPixel', { n: Math.round(v) }),
    pluginBgOpacity: (v: number) => t('settings.valPercent', { n: Math.round(v) }),
    pluginBgShadeOpacity: (v: number) => t('settings.valPercent', { n: Math.round(v) }),
    pluginBgBlur: (v: number) => t('settings.valPixel', { n: Math.round(v) }),
    sidebarWidthPc: (v: number) => t('settings.valPixel', { n: Math.round(v) }),
    sidebarWidthMobile: (v: number) => t('settings.valPercent', { n: Math.round(v) }),
  }), [t]);

  return (
    <div className="space-y-6">
      <div data-tour="ap-bg">
        <BackgroundPicker
          previews={previews}
          disabled={disabled}
          selected={activeTune}
          progress={uploadProgress}
          onLongPress={(orientation) => setActiveTune((prev) => (prev === orientation ? null : orientation))}
          onPick={onPickBackground}
          onClear={onClearBackground}
        />
      </div>

      {/*
       * 背景适配方式：背景图比例和屏幕对不上时怎么铺。
       * 单独做成三选一（不跟滑动条草稿走，点了即存即生效），默认「铺满裁切」——
       * 也就是不管访问者什么分辨率，背景都把整屏铺满。
       */}
      <div data-tour="ap-bg-fit" className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Label className="text-sm font-medium text-slate-600 sm:w-36 sm:shrink-0">{t('settings.bgFit')}</Label>
        <div className="kk-field inline-flex items-center gap-1 rounded-xl p-1">
          {BACKGROUND_FIT_OPTIONS.map((opt) => {
            const active = bgFit === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={disabled}
                title={t(FIT_HINT_I18N[opt.value])}
                aria-pressed={active}
                onClick={() => onChangeBgFit(opt.value)}
                className={[
                  'rounded-lg px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50',
                  active
                    ? 'bg-teal-500/85 text-white shadow-sm'
                    : 'text-slate-600 hover:bg-white/40',
                ].join(' ')}
              >
                {t(FIT_I18N[opt.value])}
              </button>
            );
          })}
        </div>
      </div>

      <div data-tour="ap-bg-tune" className="space-y-3.5">
        <div className={cn('space-y-3.5', tuneLocked && 'opacity-50')}>
          {BG_TUNE_FIELDS.map((field) => (
            <div
              key={field}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:flex-nowrap sm:gap-4"
            >
              <Label
                htmlFor={`appearance-bg-${field}`}
                className="order-1 text-sm font-medium text-slate-600 sm:w-36 sm:shrink-0"
              >
                {t(TUNE_I18N[field])}
              </Label>
              <span className="order-2 ml-auto font-mono text-xs tabular-nums text-slate-500 sm:order-3 sm:ml-0 sm:w-20 sm:shrink-0 sm:text-right">
                {TUNE_VALUE[field](activeTuneValue[field])}
              </span>
              {sliderFor(field, (v) => {
                if (!activeTune) return;
                onChange({ bgTune: { ...tunes, [activeTune]: { ...activeTuneValue, [field]: v } } });
              })}
            </div>
          ))}
        </div>
        {GROUPS.map((group) => (
          <div key={group.title} className="space-y-3.5">
            {/* 分界线：组与组之间的视觉分隔。线色取全局字体色（--foreground），
             * 粗细 2px——1px 太细，在毛玻璃底上基本看不出来。组名按用户要求不渲染。 */}
            <div
              aria-hidden
              className="h-0.5 w-full rounded-full bg-[hsl(var(--foreground)/0.4)]"
            />
            {group.rows.map(({ key, i18nKey }) => {
              const range = APPEARANCE_RANGES[key];
              const id = `appearance-${key}`;
              return (
                /*
                 * 手机：标签在左、数值贴行尾（同一行右侧），滑动条整行落在下面。
                 * 电脑：标签 | 滑动条 | 数值（数值排到整行最右，和手机观感一致）。
                 * 靠 order 切换两者顺序，避免把数值渲染两遍；滑动条在手机上给 w-full
                 * 是为了在 wrap 容器里强制换行到第二行。
                 *
                 * data-tour：产品导览有整整八步讲的是这几根滑动条，锚点按 key 拼出来。
                 * 之前这一行没有锚点，那八步全都找不到目标——导览退化成居中浮层，
                 * 既不滚动也没有高亮框，用户眼里就是「讲界面外观时高亮不见了」。
                 */
                <div
                  key={key}
                  data-tour={`ap-row-${key}`}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:flex-nowrap sm:gap-4"
                >
                  {/* 电脑端固定列宽，保证几根滑动条左端对齐 */}
                  <Label htmlFor={id} className="order-1 text-sm font-medium text-slate-600 sm:w-36 sm:shrink-0">
                    {t(i18nKey)}
                  </Label>
                  {/*
                   * 电脑端给数值固定宽度并右对齐：否则「22 像素」和「204 像素」长短不一，
                   * 会把左边滑动条的宽度带得来回跳。
                   */}
                  <span className="order-2 ml-auto font-mono text-xs tabular-nums text-slate-500 sm:order-3 sm:ml-0 sm:w-20 sm:shrink-0 sm:text-right">
                    {formatAppearanceValue(key, settings[key])}
                  </span>
                  {waves ? (
                    <WakeSlider
                      id={id}
                      className="order-3 w-full min-w-0 sm:order-2 sm:w-auto sm:flex-1"
                      min={range.min}
                      max={range.max}
                      step={range.step}
                      value={settings[key]}
                      disabled={disabled}
                      ariaLabel={t(i18nKey)}
                      formatValue={valueText[key]}
                      bars={WAKE.bars}
                      cellWidth={WAKE.cellWidth}
                      minBars={WAKE.minBars}
                      maxBars={WAKE.maxBars}
                      cellRatio={WAKE.cellRatio}
                      height={WAKE.height}
                      restHeight={WAKE.restHeight}
                      gap={WAKE.gap}
                      fillColor={WAKE.fillColor}
                      trackColor={WAKE.trackColor}
                      crestColor={WAKE.crestColor}
                      reach={WAKE.reach}
                      sensitivity={WAKE.sensitivity}
                      showValueBubble
                      onChange={(v) => onChange({ [key]: v } as Partial<AppearanceSettings>)}
                    />
                  ) : (
                    <Slider
                      id={id}
                      className="order-3 w-full min-w-0 sm:order-2 sm:w-auto sm:flex-1"
                      min={range.min}
                      max={range.max}
                      step={range.step}
                      value={settings[key]}
                      disabled={disabled}
                      valueText={valueText[key](settings[key])}
                      showValueBubble
                      onValueChange={(v) => onChange({ [key]: v } as Partial<AppearanceSettings>)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}