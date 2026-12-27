import { useEffect, useState } from 'react';
import { HardDrive } from 'lucide-react';
import { cn } from '@/lib/utils';
import { t, useT } from '@/lib/i18n';
import {
  DonutChart,
  type DonutSlice,
  DONUT_DISK_COLORS,
  DONUT_FREE_COLOR,
  DONUT_APP_COLOR,
} from '@/components/donut-chart';

/** 独立磁盘卡片：环形占用 + 容量拆分（总量 / 已用 / 可用）+ 挂载路径。 */

export interface DiskInfo {
  usedPercent: number;
  usedBytes: number;
  totalBytes: number;
  freeBytes: number;
  path: string;
  /** 咔咔珂在该卷上的占用（后台统计，首轮为 0） */
  appBytes?: number;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 100 || i === 0 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toFixed(digits)} ${units[i]}`;
}

/** 断点媒体查询（默认 sm=640px）：区分横屏（宽）/竖屏（窄）以切换展示数据 */
function useIsWide(query = '(min-width: 640px)'): boolean {
  const get = () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : true;
  const [match, setMatch] = useState(get);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mql = window.matchMedia(query);
    const on = () => setMatch(mql.matches);
    on();
    mql.addEventListener('change', on);
    return () => mql.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** 盘符标签：Windows 取盘符（C: / D:），其它平台回退挂载路径 */
function driveLabel(path: string): string {
  const m = /^([A-Za-z]):/.exec(path);
  if (m) return `${m[1].toUpperCase()}:`;
  return path || t('dashboard.disk');
}

/** 合并多个卷为一个汇总卷（用于统计的“全部磁盘”结果） */
function mergeDisks(list: DiskInfo[], path = t('dashboard.allDisks')): DiskInfo {
  const totalBytes = list.reduce((a, d) => a + (d.totalBytes || 0), 0);
  const usedBytes = list.reduce((a, d) => a + (d.usedBytes || 0), 0);
  const freeBytes = list.reduce((a, d) => a + (d.freeBytes || 0), 0);
  const usedPercent = totalBytes > 0 ? (usedBytes / totalBytes) * 100 : 0;
  return { usedPercent, usedBytes, totalBytes, freeBytes, path };
}

/** 最多 4 条进度条：≤4 每盘一条；>4 前 3 盘各一条，其余合并成第 4 条 */
function buildBars(list: DiskInfo[]): { label: string; disk: DiskInfo }[] {
  if (list.length <= 4) return list.map((d) => ({ label: driveLabel(d.path), disk: d }));
  const first = list.slice(0, 3).map((d) => ({ label: driveLabel(d.path), disk: d }));
  const rest = list.slice(3);
  return [...first, { label: t('dashboard.otherN', { n: rest.length }), disk: mergeDisks(rest, t('dashboard.otherNDisks', { n: rest.length })) }];
}

/**
 * 磁盘区域固定色板（不接任何主题 / 配色变量）：
 * 磁盘卡片从环形图、进度条到文字都必须使用固定默认颜色，不受「配色方案」里的
 * 全局字体色 / 组件及按钮色 / 品牌 Logo 色影响，也不吃字体渐变。
 */
const DISK_TEXT_STRONG = '#1e293b';
const DISK_TEXT = '#475569';
const DISK_TEXT_MUTED = '#64748b';

/** 固定状态色：低占用绿、中占用黄、高占用红（均为默认值，不读取 --kk-comp / --warning / --destructive） */
const DISK_STATUS_GREEN = { from: 'rgba(35, 188, 15, 0.8)', tip: 'rgb(51, 228, 98)' };
const DISK_STATUS_AMBER = { from: 'rgba(235, 152, 10, 0.8)', tip: 'rgba(235, 152, 10, 0.72)' };
const DISK_STATUS_RED = { from: 'rgba(223, 42, 42, 0.8)', tip: 'rgba(223, 42, 42, 0.72)' };

/**
 * 按磁盘占用率分级的固定状态色：
 *   <50% 绿、50–80% 黄、≥80% 红。
 * 颜色条传达的是「这块盘满到什么程度」，而不是它在环上被分到哪一色，
 * 所以条与色点都取该盘自身占用率对应的状态色。
 */
function diskStatusColor(percent: number): { from: string; tip: string } {
  const p = clampPct(percent);
  if (p >= 80) return DISK_STATUS_RED;
  if (p >= 50) return DISK_STATUS_AMBER;
  return DISK_STATUS_GREEN;
}

/**
 * 单条磁盘进度条：盘符在左、容量数值靠最右、渐变条在下。
 * - dotColor：盘名左边的小点，取该盘在环形图上的分块色，用来把「条」和「环」对上号；
 * - 条本身仍按占用率分级（状态色），两者语义不同，不可混用。
 */
function DiskBar({ label, disk, dotColor }: { label: string; disk: DiskInfo; dotColor: string }) {
  const pct = clampPct(disk.usedPercent);
  const status = diskStatusColor(pct);
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 truncate text-xs font-semibold" style={{ color: DISK_TEXT }} title={disk.path}>
          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: dotColor }} />
          {label}
        </span>
        <span className="flex items-baseline gap-1 whitespace-nowrap">
          <span className="text-sm font-bold tabular-nums" style={{ color: DISK_TEXT_STRONG }}>{formatBytes(disk.usedBytes)}</span>
          <span className="text-[11px] font-medium" style={{ color: DISK_TEXT_MUTED }}>/ {formatBytes(disk.totalBytes)}</span>
        </span>
      </div>
      <div className="mt-1 h-2.5 w-full overflow-hidden rounded-full bg-white/45 shadow-inner">
        <div
          className="h-full rounded-full transition-[width] duration-700 ease-out"
          style={{ width: `${pct}%`, background: `linear-gradient(90deg, ${status.from}, ${status.tip})` }}
        />
      </div>
    </div>
  );
}

function Stat({ label, value, dotColor }: { label: string; value: string; dotColor?: string }) {
  return (
    <div className="min-w-0 flex-1 text-center">
      <div className="flex items-center justify-center gap-1.5 text-[11px] font-medium uppercase tracking-wide" style={{ color: DISK_TEXT_MUTED }}>
        {dotColor ? <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: dotColor }} /> : null}
        {label}
      </div>
      <div className="mt-0.5 truncate text-[15px] font-semibold tabular-nums" style={{ color: DISK_TEXT_STRONG }} title={value}>{value}</div>
    </div>
  );
}

function DiskHeader({ path }: { path?: string }) {
  const t = useT();
  return (
    <div className="flex items-center gap-2.5">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-600">
        <HardDrive className="h-[1.15rem] w-[1.15rem]" />
      </span>
      <div className="min-w-0 flex-1">
        <h2 className="text-base font-semibold leading-tight" style={{ color: DISK_TEXT_STRONG }}>{t('dashboard.disk')}</h2>
        <p className="truncate text-[11px]" style={{ color: DISK_TEXT_MUTED }} title={path || undefined}>
          {path ? t('dashboard.mountedAt', { path }) : t('dashboard.projectVolume')}
        </p>
      </div>
    </div>
  );
}

export function DiskCard({
  disk,
  disks,
  appFootprint,
  className,
}: {
  disk: DiskInfo | null;
  disks?: DiskInfo[];
  appFootprint?: { bytes: number; ready: boolean };
  className?: string;
}) {
  const t = useT();
  const isWide = useIsWide();

  // 全部卷：优先用后端枚举的 disks，缺失时退回项目所在卷
  const allDisks = disks && disks.length > 0 ? disks : disk ? [disk] : [];
  const ready = allDisks.length > 0 && allDisks.some((d) => d.totalBytes > 0);

  // 项目所在卷（竖屏用）
  const root = disk && disk.totalBytes > 0 ? disk : allDisks[0] ?? null;

  // 咔咔珂占用：优先用汇总字段；缺失时按各卷 appBytes 求和（兼容旧版后端）
  const fromDisks = allDisks.reduce((a, d) => a + (d.appBytes || 0), 0);
  const appBytes = appFootprint?.bytes ?? fromDisks;
  const appReady = appFootprint ? appFootprint.ready : fromDisks > 0;

  // —— 环形图分块 ——
  // 竖屏：安装盘两块 = 已用 + 未使用；横屏：每盘各一色(已用) + 全部未用合并 + 咔咔珂占用
  let slices: DonutSlice[] = [];
  let centerPct = 0;
  if (ready) {
    if (!isWide) {
      const d = root!;
      centerPct = clampPct(d.usedPercent);
      slices = [
        { key: 'used', label: t('dashboard.used'), value: d.usedBytes, color: DONUT_DISK_COLORS[0] },
        { key: 'free', label: t('dashboard.freeSpace'), value: d.freeBytes, color: DONUT_FREE_COLOR },
      ];
    } else {
      const total = allDisks.reduce((a, d) => a + d.totalBytes, 0);
      const used = allDisks.reduce((a, d) => a + d.usedBytes, 0);
      const free = allDisks.reduce((a, d) => a + d.freeBytes, 0);
      centerPct = total > 0 ? clampPct((used / total) * 100) : 0;
      slices = allDisks.map((d, i) => ({
        key: `disk-${i}-${d.path}`,
        label: driveLabel(d.path),
        value: d.usedBytes,
        color: DONUT_DISK_COLORS[i % DONUT_DISK_COLORS.length],
      }));
      slices.push({ key: 'free', label: t('dashboard.freeSpace'), value: free, color: DONUT_FREE_COLOR });
      slices.push({
        key: 'app',
        label: appReady ? t('dashboard.kakakeFootprint') : t('dashboard.kakakeFootprintPending'),
        value: appBytes,
        color: DONUT_APP_COLOR,
        // 未就绪(value=0)时仍在环上占一块；块宽与间距由 DonutChart 统一处理。
        keepWhenZero: true,
      });
    }
  }

  // 横屏进度条与环上一一对应（同色同盘），不会因合并而错位
  const bars: { label: string; disk: DiskInfo }[] = isWide
    ? allDisks.map((d) => ({ label: driveLabel(d.path), disk: d }))
    : buildBars(allDisks);
  const mergedAll = mergeDisks(allDisks);
  const statDisk = isWide ? mergedAll : root!;

  // 竖屏容量数值：横屏时环上信息已足够，这里仅竖屏在卡片右上角补一行
  const display = centerPct >= 10 ? Math.round(centerPct) : Math.round(centerPct * 10) / 10;

  return (
    <section className={cn('kk-disk-fixed space-y-3', className)}>
      <DiskHeader path={root?.path} />
      <div className="kk-glass relative rounded-[1.35rem] p-5">
        {ready ? (
          <>
            {/* 窄屏：容量数值放在卡片右上角，独立占一行，避免绝对定位被下方环形图盖住 */}
            {!isWide ? (
              <div className="mb-1 flex w-full flex-wrap items-baseline justify-end gap-x-1 whitespace-nowrap" style={{ color: DISK_TEXT_STRONG }}>
                <span className="text-base font-bold tabular-nums leading-none tracking-tight">{formatBytes(root!.usedBytes)}</span>
                <span className="text-xs font-medium" style={{ color: DISK_TEXT_MUTED }}>/ {formatBytes(root!.totalBytes)}</span>
              </div>
            ) : null}

            <div className="flex flex-col items-center gap-5 sm:flex-row sm:gap-6">
              <DonutChart
                slices={slices}
                size={isWide ? 152 : 160}
                thickness={isWide ? 19 : 20}
                centerLabel={isWide ? t('dashboard.allDisks') : driveLabel(root!.path)}
                centerValue={`${display}%`}
                formatValue={formatBytes}
                ariaLabel={t('dashboard.disk')}
              />

              <div className="min-w-0 flex-1 space-y-4">
                {/* 横屏：每个磁盘一条进度条（最多 4 条，超出合并），色块与环一一对应 */}
                {isWide ? (
                  <div className="space-y-2.5">
                    {bars.map((b, i) => (
                      <DiskBar
                        key={`${b.label}-${i}`}
                        label={b.label}
                        disk={b.disk}
                        dotColor={DONUT_DISK_COLORS[i % DONUT_DISK_COLORS.length]}
                      />
                    ))}
                  </div>
                ) : null}

                {/* 统计：横屏=全部合并，竖屏=项目所在卷；三项等宽均分 */}
                <div className="flex items-stretch gap-3">
                  <Stat label={t('dashboard.used')} value={formatBytes(statDisk.usedBytes)} dotColor={DONUT_DISK_COLORS[0]} />
                  <div className="w-px shrink-0 self-stretch bg-white/40" />
                  <Stat label={t('dashboard.available')} value={formatBytes(statDisk.freeBytes)} dotColor={DONUT_FREE_COLOR} />
                  <div className="w-px shrink-0 self-stretch bg-white/40" />
                  <Stat label={t('dashboard.totalCapacity')} value={formatBytes(statDisk.totalBytes)} />
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex items-center gap-4">
            <span className="h-32 w-32 shrink-0 animate-pulse rounded-full bg-white/40" />
            <div className="flex-1 space-y-3">
              <span className="block h-6 w-40 animate-pulse rounded-md bg-white/40" />
              <span className="block h-2.5 w-full animate-pulse rounded-full bg-white/40" />
              <span className="block h-4 w-52 animate-pulse rounded-md bg-white/40" />
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
