import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

/**
 * 固定配色的环形图（donut）。
 *
 * 参考 easyui 的 DonutChart 视觉：手写 SVG 弧线 + 圆头端点 + 段间留缝 +
 * 中心读数 + hover 高亮 + 展开扫入动画。与本项目的 SystemGauge 不同，这里：
 *  - 只做整环（donut），不做半环（semi）；
 *  - 不渲染图例介绍文字（由使用方自行决定是否列出）；
 *  - 色块颜色是固定 HEX，刻意**不接主题变量**——用户要求分块颜色不受
 *    「颜色搭配」配置影响，换主题/配色时各分块颜色保持不变。
 */

export interface DonutSlice {
  /** 稳定 key，用于 hover 态比对 */
  key: string;
  /** 名称（hover 时显示在中心） */
  label: string;
  /** 数值（字节等，仅用于比例与格式化，必须 >= 0） */
  value: number;
  /** 固定色 HEX */
  color: string;
  /**
   * value=0 时仍在环上保留一块（如「咔咔珂占用」尚未统计完成）。
   * 块宽与间距由 DonutChart 统一处理，所有分块一视同仁。
   */
  keepWhenZero?: boolean;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** 极坐标：a=0 在正上方，顺时针为正 */
function point(cx: number, cy: number, r: number, a: number) {
  return { x: cx + r * Math.sin(a), y: cy - r * Math.cos(a) };
}

/** 一段描边弧线的 SVG path（fill=none，靠 stroke 画环） */
function arcPath(cx: number, cy: number, r: number, a0: number, a1: number): string {
  const p0 = point(cx, cy, r, a0);
  const p1 = point(cx, cy, r, a1);
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p0.x.toFixed(2)} ${p0.y.toFixed(2)}A${r} ${r} 0 ${large} 1 ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function DonutChart({
  slices,
  size = 168,
  thickness = 20,
  centerLabel,
  centerValue,
  formatValue,
  className,
  ariaLabel,
}: {
  slices: DonutSlice[];
  size?: number;
  thickness?: number;
  /** 中心上方的小标题（未 hover 时） */
  centerLabel?: string;
  /** 中心大号读数（未 hover 时），如 "68%" */
  centerValue?: string;
  formatValue?: (n: number) => string;
  className?: string;
  ariaLabel?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);

  // 展开扫入动画：挂载后一帧置位；减少动效时直接到位
  useEffect(() => {
    if (prefersReducedMotion()) {
      setRevealed(true);
      return;
    }
    const id = window.requestAnimationFrame(() => window.requestAnimationFrame(() => setRevealed(true)));
    return () => window.cancelAnimationFrame(id);
  }, []);

  // 点击环形外部取消 hover 高亮（触屏点选后也能退出）
  useEffect(() => {
    if (!activeKey) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setActiveKey(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [activeKey]);

  const fmt = formatValue ?? ((n: number) => String(Math.round(n)));

  const { segs, total, trackStroke } = useMemo(() => {
    // keepWhenZero 的段（如「咔咔珂占用」未就绪）value=0 也保留在环上占位。
    const clean = slices.filter(
      (s) => Number.isFinite(s.value) && (s.value > 0 || s.keepWhenZero === true),
    );
    const sum = clean.reduce((acc, s) => acc + s.value, 0);
    const grow = thickness + 6;
    const r = size / 2 - grow / 2 - 1;
    const circumference = 2 * Math.PI * r;

    /*
     * 统一间距：整圈按 value 比例切成首尾相接的槽位（slot），槽与槽之间不再额外
     * 插入 gap。每段在槽内居中画一条**满宽**弧（strokeWidth 恒为 segW），弧两端
     * 因 round 圆头各外扩 segW/2，所以「可见块」总弧长 = path 弧长 + segW。
     * 只要令 path 弧长 = slot − GAP − segW，可见块两端就各留 GAP/2，相邻两块的
     * 可见间隙恒为 GAP —— 与这段占多大、是不是保底段无关，间距因此完全统一。
     *
     * 槽长 ≥ GAP + segW 时 path 弧长 ≥ 0；极小段（咔咔珂占用）path 缩到极短，
     * round 圆头把它画成一个满宽圆点，仍严格落在槽内，不会绕回压住第一段。
     * 各槽首尾相接，最后一段正好停在 12 点方向。
     */
    const GAP = 6; // 相邻色块之间的可见间隙(px)，恒定
    const n = clean.length;
    // 极多分块时压缩描边，保证每槽仍放得下 GAP + segW（正常 3~7 块不触发）。
    const segW = n > 0 ? Math.min(thickness, circumference / n - GAP) : thickness;
    const minSlot = GAP + segW;
    const base = n > 0 ? Math.max(0, circumference - minSlot * n) : 0;
    let accPx = 0;
    const out = clean.map((s, i) => {
      const f = sum > 0 ? s.value / sum : 0;
      // 槽长 = 放得下满宽色块的最小值 + 按占比分配的部分；全部槽相加恰为周长。
      const slot = minSlot + f * base;
      const a0 = accPx / r;
      accPx += slot;
      const a1 = accPx / r;
      const mid = (a0 + a1) / 2;
      // path 弧长 = 槽长 − GAP − segW；极小段留一丝弧长，避免零长弧被 SVG 整段省略。
      const pathArc = Math.max(slot - GAP - segW, 0.5);
      const halfArc = pathArc / (2 * r);
      return {
        ...s,
        i,
        f,
        segWidth: segW,
        d: arcPath(size / 2, size / 2, r, mid - halfArc, mid + halfArc),
      };
    });
    return { segs: out, total: sum, trackStroke: r };
  }, [slices, size, thickness]);

  const active = activeKey ? segs.find((s) => s.key === activeKey) ?? null : null;

  // 中心读数：未 hover 是短百分比，hover 是带单位的容量串（如 "931.5 GB"）。
  // 同一个 1.9rem 固定字号会让后者撑出内圈、压到环形色块上，故按字符数自适应，
  // 并用内圈直径兜底限宽，保证任何文案都不越界。
  const centerText = active ? fmt(active.value) : centerValue ?? '';
  const valueSizeClass =
    centerText.length <= 5
      ? 'text-[1.9rem]'
      : centerText.length <= 8
        ? 'text-[1.3rem]'
        : centerText.length <= 11
          ? 'text-[1.05rem]'
          : 'text-[0.85rem]';
  const holeWidth = size - thickness * 2 - 8;

  return (
    <div
      ref={wrapRef}
      className={cn('relative shrink-0', className)}
      style={{ width: size, height: size }}
      role="img"
      aria-label={ariaLabel ?? centerLabel}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="block h-full w-full overflow-visible">
        {/* 空底轨道：固定中性色，不随主题配色变化 */}
        <circle
          cx={size / 2}
          cy={size / 2}
          r={trackStroke}
          fill="none"
          stroke="#b9c4d6"
          strokeWidth={thickness}
          opacity={0.35}
          strokeLinecap="round"
        />
        {total > 0
          ? segs.map((s) => {
              const dim = activeKey !== null && activeKey !== s.key;
              return (
                <path
                  key={s.key}
                  d={s.d}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={s.segWidth}
                  strokeLinecap="round"
                  pathLength={100}
                  strokeDasharray={100}
                  strokeDashoffset={revealed ? 0 : 100}
                  className="cursor-pointer"
                  style={{
                    opacity: dim ? 0.28 : 1,
                    transition: 'stroke-dashoffset 0.85s cubic-bezier(0.23,1,0.32,1), opacity 0.2s ease',
                    transitionDelay: `${s.i * 55}ms`,
                  }}
                  onPointerEnter={() => setActiveKey(s.key)}
                  onPointerLeave={() => setActiveKey((k) => (k === s.key ? null : k))}
                  onPointerDown={() => setActiveKey((k) => (k === s.key ? null : s.key))}
                >
                  <title>{`${s.label} · ${fmt(s.value)}`}</title>
                </path>
              );
            })
          : null}
      </svg>

      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
        <div className="max-w-[86%] truncate text-[11px] font-medium uppercase tracking-wide" style={{ color: '#64748b' }}>
          {active ? active.label : centerLabel}
        </div>
        <div className="mt-0.5 flex items-baseline justify-center leading-none" style={{ color: '#1e293b' }}>
          <span
            className={cn('kk-disk-value whitespace-nowrap font-bold tabular-nums tracking-tight', valueSizeClass)}
            style={{ maxWidth: holeWidth }}
            title={centerText}
          >
            {centerText}
          </span>
        </div>
        <div className="mt-1 text-[10px] font-medium uppercase tracking-wider" style={{ color: '#94a3b8' }}>
          {active ? `${Math.round(active.f * 100)}%` : ''}
        </div>
      </div>
    </div>
  );
}

/** 各分块固定色板（不接主题变量）：磁盘各一色 + 未用 + 咔咔珂占用 */
export const DONUT_DISK_COLORS = ['#6d7cff', '#34d1bf', '#a78bfa', '#5ac8fa', '#ff6b8b', '#8de06d'];
export const DONUT_FREE_COLOR = '#b8c2d4';
export const DONUT_APP_COLOR = '#ffb44c';
