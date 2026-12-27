import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from 'react';
import { getDeviceTier } from '@/lib/device-tier';
import { useT } from '@/lib/i18n';
import { isPageScrolling } from '@/lib/scroll-perf';

/**
 * 系统监控可视化卡片：
 *  - ColumnHistogramCard：CPU 柱状历史条（向左滚动）
 *  - SparklineCard：内存趋势面积图
 *  - SegmentBarCard：磁盘方块点阵（10×5）
 *  - CoreGridCard：CPU 核心点阵（备选，暂未使用）
 * 均固定最小高度，避免数值抖动导致回流。
 */

const CARD = 'kk-glass flex min-h-[15.5rem] flex-col gap-2 rounded-[1.35rem] px-4 py-4';

/**
 * 占用色阶：低=组件色、中=警示、高=危险。
 * 走 CSS 变量：正常态跟「组件及按钮」配色走，阈值色走语义 token，
 * 暗色预设下也不会出现"低占用看不清"的死色。
 */
function loadColor(pct: number): string {
  if (pct >= 80) return 'hsl(var(--destructive))';
  if (pct >= 50) return 'hsl(var(--warning))';
  return 'rgb(var(--kk-comp-rgb))';
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

/** 小于 0.1% 显示 <0.1，避免四舍五入成 0 与进度条不一致 */
function fmtPct(v: number): string {
  const p = clampPct(v);
  if (p > 0 && p < 0.1) return '<0.1';
  return p >= 10 ? String(Math.round(p)) : String(Math.round(p * 10) / 10);
}

function CardHead({ label, value, unit = '%' }: { label: string; value: number; unit?: string }) {
  const pct = clampPct(value);
  const display = fmtPct(pct);
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-[13px] font-medium text-slate-500">{label}</span>
      <span className="flex items-baseline text-slate-800">
        <span className="text-[1.7rem] font-bold tabular-nums leading-none tracking-tight">{display}</span>
        <span className="ml-0.5 text-sm font-semibold text-slate-500">{unit}</span>
      </span>
    </div>
  );
}

function CardHint({ text }: { text: ReactNode }) {
  return (
    <p className="mt-auto flex h-8 items-center text-[11px] tabular-nums text-muted-foreground">{text}</p>
  );
}

/* ============ 方案 4：CPU 核心点阵 ============ */
export function CoreGridCard({
  label, systemPercent, perCore, cores, coresOnline, hint,
}: {
  label: string;
  systemPercent: number;
  perCore?: number[];
  cores: number;
  coresOnline?: number;
  hint: string;
}) {
  const t = useT();
  // 无每核数据时退化：用总占用铺满 cores 个格子
  const list = perCore && perCore.length > 0
    ? perCore
    : Array.from({ length: Math.max(1, cores) }, () => systemPercent);
  const online = coresOnline ?? list.length;

  return (
    <div className={CARD}>
      <CardHead label={label} value={systemPercent} />
      <div className="flex flex-1 items-center py-1">
        <div className="flex flex-wrap content-center gap-1.5">
          {list.map((v, i) => {
            const pct = clampPct(v);
            const offline = i >= online;
            return (
              <div
                key={i}
                title={offline ? t('dashboard.coreOffline', { i }) : t('dashboard.coreLoad', { i, pct: Math.round(pct) })}
                className="h-6 w-6 rounded-[6px] border border-white/50 transition-[background-color] duration-500"
                style={{
                  background: offline
                    ? 'hsl(var(--foreground) / 0.1)'
                    : loadColor(pct),
                  opacity: offline ? 0.5 : 0.32 + (pct / 100) * 0.68,
                }}
              />
            );
          })}
        </div>
      </div>
      <CardHint text={hint} />
    </div>
  );
}

/** 自适应平滑折线：相邻点落差小 → Catmull-Rom 曲线；落差 ≥ bigDeltaPx → 直线段（折线）。
 *  既让小幅波动圆润、又让尖峰保持棱角，还顺带规避了样条在陡变处的过冲。 */
function smoothLinePath(pts: { x: number; y: number }[], bigDeltaPx: number): string {
  const n = pts.length;
  if (n === 0) return '';
  if (n === 1) return `M${pts[0].x.toFixed(2)},${pts[0].y.toFixed(2)}`;
  const big = Math.max(1, bigDeltaPx);
  let d = `M${pts[0].x.toFixed(2)},${pts[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    // 平滑系数：段内落差越大越接近 0（走直线），越小越接近 1（走曲线）
    const k = Math.max(0, Math.min(1, 1 - Math.abs(p2.y - p1.y) / big));
    if (k < 0.02) {
      d += ` L${p2.x.toFixed(2)},${p2.y.toFixed(2)}`;
      continue;
    }
    const c1x = p1.x + ((p2.x - p0.x) / 6) * k;
    const c1y = p1.y + ((p2.y - p0.y) / 6) * k;
    const c2x = p2.x - ((p3.x - p1.x) / 6) * k;
    const c2y = p2.y - ((p3.y - p1.y) / 6) * k;
    d += ` C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p2.x.toFixed(2)},${p2.y.toFixed(2)}`;
  }
  return d;
}

/** 把折线/曲线路径向下闭合成面积（落到底边 bottomY） */
function areaFromLine(lineD: string, pts: { x: number; y: number }[], bottomY: number): string {
  if (!lineD || pts.length < 2) return '';
  const last = pts[pts.length - 1];
  const first = pts[0];
  return `${lineD} L${last.x.toFixed(2)},${bottomY} L${first.x.toFixed(2)},${bottomY} Z`;
}

/** 按时间线性插值取值（times 升序）：目标时刻落在两采样之间时平滑过渡，
 *  用于让「右边缘末端点」随时间连续移动，而不是每来一个采样才跳一下。 */
function valueAtTime(times: number[], vals: number[], target: number): number | null {
  const n = Math.min(times.length, vals.length);
  if (n === 0) return null;
  if (target < times[0]) return 0;
  if (target > times[n - 1]) return vals[n - 1];
  for (let i = n - 1; i >= 0; i--) {
    if (times[i] <= target) {
      const t0 = times[i];
      const t1 = times[i + 1] ?? t0;
      const v0 = vals[i];
      const v1 = vals[i + 1] ?? v0;
      return t1 === t0 ? v0 : v0 + (v1 - v0) * ((target - t0) / (t1 - t0));
    }
  }
  return vals[0];
}

/**
 * 动画时钟：驱动趋势图按真实时间平滑左滚。
 *
 * 曲线是 60 秒窗口铺满约 234px —— 每秒才滚约 4px。即便 60fps，单帧位移
 * 也只有 0.06px，肉眼完全分辨不出；但每帧都要 setNow 触发整卡重渲染 +
 * 两条 Catmull-Rom 路径重算（近 120 段字符串拼接），两张图叠起来就是
 * 每秒约 120 次重渲染，这是总览页卡顿的主要来源。
 *
 * 因此桌面也节流到 24fps（单帧位移约 0.16px，仍平滑），移动端 15fps。
 * 位置按 Date.now() 真实时间插值，降帧只减重渲染次数、不改变滚动速度。
 * 页面隐藏时直接跳过 tick，避免后台空转。
 */
const CLOCK_FPS_MS = 1000 / 15;

/*
 * 全应用共享一条动画时钟：CPU / 内存两张趋势图原本各自跑一条 rAF + 各自 setNow，
 * 两条独立重渲染链（哪怕各 24fps 也是每秒 ~48 次整卡重绘）。改为模块级单条 rAF，
 * 用 useSyncExternalStore 让两张图在同一帧一起刷新 —— React 会把同一 tick 的多个
 * 订阅者合并成一次提交，重绘次数直接减半，rAF 回调也只剩一条。
 *
 * 曲线是 60s 窗口铺满约 234px（每秒约 4px），15fps 下每帧位移约 0.27px，
 * 肉眼分辨不出跳动；位置按 Date.now() 真实时间插值，降帧不改变滚动速度。
 */
let clockNow = Date.now();
const clockListeners = new Set<() => void>();
let clockRaf = 0;
let clockLast = 0;

function clockLoop(ts: number) {
  // 后台标签页不推进：回来时按真实时间插值直接对齐，不「追帧」。
  // 页面正在滚动时也不提交：这条 15fps 的 React 重绘和滚动手势抢主线程，
  // 帧计数仍接近 60，但每隔约 66ms 会卡一下，手感就是滚动发黏。
  // 停稳后的下一拍用 Date.now() 对齐，曲线不会少走一段。
  if (!document.hidden && !isPageScrolling() && ts - clockLast >= CLOCK_FPS_MS) {
    clockLast = ts;
    clockNow = Date.now();
    for (const listener of clockListeners) listener();
  }
  clockRaf = requestAnimationFrame(clockLoop);
}

function subscribeClock(listener: () => void): () => void {
  if (clockListeners.size === 0) {
    clockLast = 0;
    clockRaf = requestAnimationFrame(clockLoop);
  }
  clockListeners.add(listener);
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) cancelAnimationFrame(clockRaf);
  };
}

function getClock(): number {
  return clockNow;
}

const NOOP_SUBSCRIBE = (_listener: () => void) => () => {};

function useAnimationClock(active: boolean): number {
  // 低配档不订阅：拿一个固定快照，只在数据到达（其它 state 变化）时重绘。
  return useSyncExternalStore(active ? subscribeClock : NOOP_SUBSCRIBE, getClock, getClock);
}

/* ====== 面积趋势图（双序列叠加 + 按真实时间平滑滚动 + 自适应曲线/折线 + 悬浮读数） ====== */
export function SparklineCard({
  label, history, currentPercent, color = 'rgb(var(--kk-logo-rgb))', hint,
  history2, current2, color2 = 'rgb(var(--kk-logo-alt-rgb))', legend,
  times, windowMs = 60_000, curveMaxDeltaPct = 10, delayMs = 1200, windowLabel,
}: {
  label: string;
  history: number[];
  currentPercent: number;
  color?: string;
  hint: ReactNode;
  /** 可选第二条序列（如 kakake 进程占用），与主序列共用坐标叠加显示 */
  history2?: number[];
  current2?: number;
  color2?: string;
  /** 图例文字：primary=主色序列名，secondary=副色序列名 */
  legend?: { primary: string; secondary: string };
  /** 各采样点时间戳（与 history 对齐）；提供后按真实时间平滑左滚 */
  times?: number[];
  /** 时间窗口（毫秒），默认 60s */
  windowMs?: number;
  /** 落差阈值（百分点）：段内变化 ≥ 它画折线，否则画平滑曲线 */
  curveMaxDeltaPct?: number;
  /** 渲染延迟（毫秒）：画面只呈现 delayMs 之前的数据，让右边缘始终有「已到货」的采样可画，
   *  从而右边缘也能逐帧平滑滚入，而不是等新采样到了才一秒一跳。取略大于采样间隔即可。 */
  delayMs?: number;
  /** 图例行右侧窗口说明，如「最近 60 秒」 */
  windowLabel?: string;
}) {
  const t = useT();
  const w = 240;
  const h = 96;
  const pad = 3;
  const span = w - pad * 2;
  const yOf = (v: number) => h - pad - (clampPct(v) / 100) * (h - pad * 2);
  const bigDeltaPx = (curveMaxDeltaPct / 100) * (h - pad * 2);

  // 低端设备（.kk-lowtier）不跑逐帧动画：仅在收到新数据时重绘，省电省 CPU
  const [animate] = useState(() => getDeviceTier() !== 'low');
  const clock = useAnimationClock(animate);
  // animate 时用共享的 15fps 时钟（两张图同帧刷新）；否则用每次渲染的实时时间（随数据到达刷新）
  const now = animate ? clock : Date.now();

  const hasTimes = Array.isArray(times) && times.length > 0;
  // 右边缘代表的时刻比真实 now 落后 delayMs：此刻的采样此时还在屏幕右侧「排队」，
  // 随 renderNow 推进再平滑滚入可视区——右边缘因此永远有已到货的数据可画，不再一秒一跳。
  const renderNow = now - delayMs;

  /** 一条序列 → 坐标点：有时间戳按真实时间定 x（可平滑左滚），否则按索引均布 */
  const toPts = (vals: number[]): { x: number; y: number }[] => {
    if (!hasTimes) {
      const arr = vals.length > 0 ? vals : [currentPercent];
      const m = arr.length;
      const ddx = m > 1 ? span / (m - 1) : 0;
      return arr.map((v, i) => ({ x: pad + i * ddx, y: yOf(v) }));
    }
    const tArr = times as number[];
    const m = Math.min(vals.length, tArr.length);
    const out: { x: number; y: number }[] = [];
    for (let i = 0; i < m; i++) {
      out.push({ x: (w - pad) - ((renderNow - tArr[i]) / windowMs) * span, y: yOf(vals[i]) });
    }
    return out;
  };

  /*
   * 曲线几何（两条序列的坐标点 / 样条路径 / 面积闭合）只在数据或时钟推进时重算。
   * 悬浮读数每移动一次鼠标就 setHoverRatio，若把这些一起重算，等于拖鼠标时
   * 每秒近百次重建 120 段样条字符串 + 120 个 toFixed，正好卡在悬停跟踪上；
   * 它们与 hoverRatio 无关，用 useMemo 缓存后，鼠标移动只更新十字线与气泡。
   */
  const geom = useMemo(() => {
    const a1 = history.length > 0 ? history : [currentPercent];
    const a2 = history2 && history2.length > 0 ? history2 : null;
    const p1 = toPts(a1);
    const p2 = history2 ? toPts(a2 ?? [current2 ?? 0]) : null;
    const l1 = smoothLinePath(p1, bigDeltaPx);
    const ar1 = areaFromLine(l1, p1, h);
    const l2 = p2 ? smoothLinePath(p2, bigDeltaPx) : '';
    const ar2 = p2 ? areaFromLine(l2, p2, h) : '';
    return { arr1: a1, arr2: a2, pts2: p2, line1: l1, area1: ar1, line2: l2, area2: ar2 };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toPts 只读这些原始值
  }, [history, currentPercent, history2, current2, hasTimes, times, renderNow, windowMs, bigDeltaPx, span, pad, h]);
  const { arr1, arr2, pts2, line1, area1, line2, area2 } = geom;

  const uid = useId().replace(/:/g, '');
  const gid = `spark-${uid}`;
  const gid2 = `spark2-${uid}`;
  const clipId = `sparkclip-${uid}`;
  const fmt = (v: number) => fmtPct(v);

  // —— 悬浮读数：十字线钉在鼠标所在的屏幕位置（不随数据流左移漂走）；
  //    位置固定 → 「多久以前」固定（最右=此刻，最左=整窗），每帧按此位置取当前落在这里的数据。 ——
  const [hoverRatio, setHoverRatio] = useState<number | null>(null);
  const canHover = arr1.length > 1;
  const hx = hoverRatio != null ? pad + hoverRatio * span : 0;
  // 双序列时两侧各要留一个气泡的宽度，故把竖线活动范围收窄，避免气泡被卡片边缘裁切
  const leftPct = hoverRatio != null
    ? arr2 != null
      ? Math.max(20, Math.min(80, hoverRatio * 100))
      : Math.max(6, Math.min(94, hoverRatio * 100))
    : 50;
  const agoMs = hoverRatio != null ? (1 - hoverRatio) * windowMs : 0;
  const agoText = agoMs < 500
    ? t('dashboard.metricNow')
    : agoMs < 1000
      ? t('dashboard.metricAgoMs', { n: Math.round(agoMs) })
      : t('dashboard.metricAgoSec', { n: (agoMs / 1000).toFixed(1) });
  // 读数按时间线性插值（valueAtTime），而不是就近取采样点——这样数据随时间流过悬停位置时是
  // 连续平滑地变化，不会每秒「跳一下」像闪烁加载。
  const hoverTime = hoverRatio == null ? 0 : renderNow - (1 - hoverRatio) * windowMs;
  const hv1 = hoverRatio == null
    ? null
    : hasTimes
      ? valueAtTime(times as number[], arr1, hoverTime)
      : arr1[Math.max(0, Math.min(arr1.length - 1, Math.round(hoverRatio * (arr1.length - 1))))] ?? null;
  const hv2 = hoverRatio == null || !arr2
    ? null
    : hasTimes
      ? valueAtTime(times as number[], arr2, hoverTime)
      : arr2[Math.max(0, Math.min(arr2.length - 1, Math.round(hoverRatio * (arr2.length - 1))))] ?? null;
  const dual = hv2 != null;

  /*
   * 悬浮读数按帧合并：鼠标每秒能来上百个 mousemove，每个都 setState + 量一次
   * getBoundingClientRect 会把合成线程拖住，表现为十字线 / 气泡跟踪发涩。
   * 这里只记最新 clientX，下一帧统一量一次位置并提交。
   */
  const plotRef = useRef<HTMLDivElement>(null);
  const hoverRafRef = useRef(0);
  const pendingXRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (hoverRafRef.current) cancelAnimationFrame(hoverRafRef.current);
  }, []);
  const onMove = (e: MouseEvent<HTMLDivElement>) => {
    if (!canHover) return;
    pendingXRef.current = e.clientX;
    if (hoverRafRef.current) return;
    hoverRafRef.current = requestAnimationFrame(() => {
      hoverRafRef.current = 0;
      const clientX = pendingXRef.current;
      pendingXRef.current = null;
      const el = plotRef.current;
      if (clientX == null || !el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const next = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      setHoverRatio((prev) => (prev != null && Math.abs(prev - next) < 0.0005 ? prev : next));
    });
  };
  const endHover = () => {
    pendingXRef.current = null;
    if (hoverRafRef.current) {
      cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = 0;
    }
    setHoverRatio(null);
  };

  const hoverY = hoverRatio == null || hv1 == null ? 0 : yOf(hv1);

  return (
    <div className={CARD}>
      <CardHead label={label} value={currentPercent} />
      {legend ? (
        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-slate-500">
          <span className="flex items-center gap-3.5">
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: color }} />
              {legend.primary} {fmt(clampPct(currentPercent))}%
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ background: color2 }} />
              {legend.secondary} {fmt(clampPct(current2 ?? 0))}%
            </span>
          </span>
          {windowLabel ? <span className="shrink-0 text-slate-400">{windowLabel}</span> : null}
        </div>
      ) : null}
      <div
        ref={plotRef}
        className="relative flex flex-1 items-center"
        onMouseMove={onMove}
        onMouseLeave={endHover}
      >
        <div className="relative w-full" style={{ height: h }}>
          <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="overflow-visible">
            <defs>
              <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" style={{ stopColor: color, stopOpacity: 0.35 }} />
                <stop offset="100%" style={{ stopColor: color, stopOpacity: 0.02 }} />
              </linearGradient>
              <linearGradient id={gid2} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" style={{ stopColor: color2, stopOpacity: 0.32 }} />
                <stop offset="100%" style={{ stopColor: color2, stopOpacity: 0.02 }} />
              </linearGradient>
              <clipPath id={clipId}>
                <rect x={pad} y={-40} width={span} height={h + 80} />
              </clipPath>
            </defs>
            <g clipPath={`url(#${clipId})`}>
              {area1 ? <path d={area1} fill={`url(#${gid})`} /> : null}
              {line1 ? <path d={line1} fill="none" vectorEffect="non-scaling-stroke" style={{ stroke: color }} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" /> : null}
              {pts2 ? (
                <>
                  {area2 ? <path d={area2} fill={`url(#${gid2})`} /> : null}
                  {line2 ? <path d={line2} fill="none" vectorEffect="non-scaling-stroke" style={{ stroke: color2 }} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" /> : null}
                </>
              ) : null}
            </g>
            {hoverRatio != null && canHover ? (
              <line
                x1={hx}
                y1={0}
                x2={hx}
                y2={h}
                vectorEffect="non-scaling-stroke"
                style={{ stroke: 'hsl(var(--foreground) / 0.35)' }}
                strokeWidth={1}
                strokeDasharray="3 3"
              />
            ) : null}
          </svg>
          {hoverRatio != null && canHover && hv1 != null ? (
            dual ? (
              <>
                <div
                  className="pointer-events-none absolute z-10 whitespace-nowrap rounded-lg bg-slate-900/90 px-2 py-1 text-[10px] font-medium leading-tight tabular-nums text-white shadow-lg"
                  style={{ left: `${leftPct}%`, top: `${Math.max(10, Math.min(h - 10, yOf(hv1)))}px`, transform: 'translate(calc(-100% - 8px), -50%)' }}
                >
                  <span style={{ color }}>●</span> {legend?.primary ?? label} {fmt(clampPct(hv1))}%
                  <span className="ml-1.5 text-slate-400">{agoText}</span>
                </div>
                <div
                  className="pointer-events-none absolute z-10 whitespace-nowrap rounded-lg bg-slate-900/90 px-2 py-1 text-[10px] font-medium leading-tight tabular-nums text-white shadow-lg"
                  style={{ left: `${leftPct}%`, top: `${Math.max(10, Math.min(h - 10, yOf(hv2!)))}px`, transform: 'translate(8px, -50%)' }}
                >
                  <span style={{ color: color2 }}>●</span> {legend?.secondary} {fmt(clampPct(hv2!))}%
                </div>
              </>
            ) : (
              <div
                className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-lg bg-slate-900/90 px-2 py-1 text-[10px] font-medium leading-tight tabular-nums text-white shadow-lg"
                style={{ left: `${leftPct}%`, top: `${Math.max(10, Math.min(h - 10, hoverY))}px` }}
              >
                <span>
                  <span style={{ color }}>●</span> {legend?.primary ?? label} {fmt(clampPct(hv1))}%
                </span>
                <span className="ml-2 text-slate-400">{agoText}</span>
              </div>
            )
          ) : null}
        </div>
      </div>
      <CardHint text={hint} />
    </div>
  );
}

/* ============ CPU：柱状历史条（向左滚动） ============ */
export function ColumnHistogramCard({
  label, history, currentPercent, hint, bars = 30,
}: {
  label: string;
  history: number[];
  currentPercent: number;
  hint: string;
  bars?: number;
}) {
  const t = useT();
  // 右对齐：不足 bars 根时左侧留空，历史从右往左推进（仅保留最近 1 分钟）
  const vals = history.slice(-bars);
  const pad = bars - vals.length;
  const cells: (number | null)[] = [...Array.from({ length: pad }, () => null), ...vals];
  // 悬浮提示：跟随鼠标显示某根柱子的具体占用
  const [hover, setHover] = useState<{ x: number; y: number; pct: number; ago: number } | null>(null);

  return (
    <div className={CARD}>
      <CardHead label={label} value={currentPercent} />
      <div className="relative flex flex-1 items-end">
        <div className="flex h-24 w-full items-end gap-[2px]">
          {cells.map((v, i) => {
            if (v === null) {
              return <div key={i} className="flex-1 rounded-[2px]" style={{ height: '2px', background: 'hsl(var(--foreground) / 0.08)' }} />;
            }
            const pct = clampPct(v);
            // 距当前的秒数：最右是 0 秒（此刻），每根 2 秒
            const ago = (cells.length - 1 - i) * 2;
            return (
              <div
                key={i}
                className="flex-1 cursor-crosshair rounded-[2px] transition-[height,opacity] duration-300 hover:opacity-100"
                style={{
                  height: `${Math.max(3, pct)}%`,
                  background: loadColor(pct),
                  opacity: hover && hover.pct === pct && hover.ago === ago ? 1 : 0.4 + (pct / 100) * 0.6,
                }}
                onMouseEnter={(e) => {
                  const box = (e.currentTarget.parentElement?.parentElement as HTMLElement)?.getBoundingClientRect();
                  const r = e.currentTarget.getBoundingClientRect();
                  if (box) setHover({ x: r.left - box.left + r.width / 2, y: r.top - box.top, pct, ago });
                }}
                onMouseLeave={() => setHover(null)}
              />
            );
          })}
        </div>
        {hover ? (
          <div
            className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-lg bg-slate-900/90 px-2 py-1 text-[11px] font-medium text-white shadow-lg"
            style={{ left: hover.x, top: hover.y - 4 }}
          >
            {hover.pct >= 10 ? Math.round(hover.pct) : Math.round(hover.pct * 10) / 10}%
            <span className="ml-1 text-slate-400">{hover.ago === 0 ? t('dashboard.metricNow') : t('dashboard.metricAgoSecInt', { n: hover.ago })}</span>
          </div>
        ) : null}
      </div>
      <CardHint text={hint} />
    </div>
  );
}

/* ============ 磁盘：方块点阵（10 列 × 5 行） ============ */
export function SegmentBarCard({
  label, percent, hint, cols = 10, rows = 5,
}: {
  label: string;
  percent: number;
  hint: string;
  cols?: number;
  rows?: number;
}) {
  const total = cols * rows;
  const pct = clampPct(percent);
  const lit = Math.round((pct / 100) * total);
  const color = loadColor(pct);

  return (
    <div className={CARD}>
      <CardHead label={label} value={percent} />
      <div className="flex flex-1 items-center">
        <div
          className="grid w-full gap-1.5"
          style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: total }, (_, i) => {
            const on = i < lit;
            return (
              <div
                key={i}
                className="aspect-square rounded-[5px] border border-white/40 transition-[background-color,opacity] duration-300"
                style={{
                  background: on ? color : 'rgba(148,163,184,0.16)',
                  opacity: on ? 0.5 + (i / total) * 0.5 : 1,
                }}
              />
            );
          })}
        </div>
      </div>
      <CardHint text={hint} />
    </div>
  );
}
