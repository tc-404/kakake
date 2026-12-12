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
    const clean = slices.filter((s) => Number.isFinite(s.value) && s.value > 0);
    const sum = clean.reduce((acc, s) => acc + s.value, 0);
    const grow = thickness + 6;
    const r = size / 2 - grow / 2 - 1;
    const halfGap = 2;
    let acc = 0;
    const out = clean.map((s, i) => {
      const f = s.value / sum;
      const a0 = acc * Math.PI * 2;
      acc += f;
      const a1 = acc * Math.PI * 2;
      const mid = (a0 + a1) / 2;
      // 本段分到的实际弧长（px）。圆头半径必须受它约束——
      // 之前固定用 thickness/2，小段坍缩成点后被画成直径 thickness 的圆点，
      // 比小段自身还宽，于是压住邻段（重叠）；稍大一点的小段又留下过大的空档。
      const arcLen = (a1 - a0) * r;
      // 段间留缝：小段按比例收窄，避免固定 2px 把本身就没多宽的段吃光
      const gap = Math.min(halfGap, arcLen / 4);
      // 圆头半径 = min(原半径, 本段可用半弧长)：大段保持原粗细，小段自动变细
      const capR = Math.min(thickness / 2, arcLen / 2 - gap);
      // strokeWidth 决定 round 端头的半径，段越小圆头越小，不会溢出本段跨度
      const segWidth = capR * 2;
      // 圆头占掉两端各 capR，剩下的才是弧线本体；归零时画成一个小圆点
      const halfArc = (arcLen / 2 - gap - capR) / r;
      return {
        ...s,
        i,
        f,
        segWidth,
        d: arcPath(size / 2, size / 2, r, mid - halfArc, mid + halfArc),
      };
    });
    return { segs: out, total: sum, trackStroke: r };
  }, [slices, size, thickness]);

  const active = activeKey ? segs.find((s) => s.key === activeKey) ?? null : null;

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
        <div className="max-w-[86%] truncate text-[11px] font-medium uppercase tracking-wide text-slate-500">
          {active ? active.label : centerLabel}
        </div>
        <div className="mt-0.5 flex items-baseline leading-none text-slate-800">
          <span className="kk-disk-value text-[1.9rem] font-bold tabular-nums tracking-tight">
            {active ? fmt(active.value) : centerValue}
          </span>
        </div>
        <div className="mt-1 text-[10px] font-medium uppercase tracking-wider text-slate-400">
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
