import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { GlassSurface, useFullEffects } from '@/components/glisse-surface';

export type StatTone = 'sky' | 'emerald' | 'violet' | 'amber' | 'red' | 'slate';

/*
 * 统计卡的色调映射：把「装饰性强调色」统一收敛到三个外观角色 + 语义色，
 * 于是设置页换配色时这一排卡片会整体跟着走，而不是固定一屏蓝紫。
 * - sky/violet 原来是写死的天蓝 / 紫罗兰，现改为 组件色 / 品牌色；
 * - emerald/amber/red 是状态语义（成功 / 过渡 / 异常），保留语义色 token；
 * - slate 是中性档，走字体色阶。
 */
const TONE: Record<
  StatTone,
  { icon: string; value: string }
> = {
  sky: {
    icon: 'bg-teal-500/15 text-teal-600',
    value: 'text-teal-700',
  },
  emerald: {
    /* 成功 / 警示是语义色：文字仍用 Tailwind 里为「文字对比度」调过的那两档，
       不套 --success / --warning（那两支是给底色 / 图形用的，当文字色太浅） */
    icon: 'bg-emerald-500/15 text-emerald-600',
    value: 'text-emerald-700',
  },
  violet: {
    icon: 'bg-brand-500/15 text-brand-600',
    value: 'text-brand-700',
  },
  amber: {
    icon: 'bg-amber-500/15 text-amber-600',
    value: 'text-amber-700',
  },
  red: {
    icon: 'bg-red-500/15 text-red-600',
    value: 'text-red-700',
  },
  slate: {
    icon: 'bg-slate-500/15 text-slate-500',
    value: 'text-slate-600',
  },
};

export function StatCard({
  label,
  value,
  icon: Icon,
  tone = 'sky',
  hint,
  hintDanger,
  onClick,
  className,
  tourId,
}: {
  label: string;
  value: number | string;
  icon: LucideIcon;
  tone?: StatTone;
  hint?: string;
  hintDanger?: boolean;
  onClick?: () => void;
  className?: string;
  tourId?: string;
}) {
  const t = TONE[tone];
  const fullEffects = useFullEffects();
  const baseClass = cn(
    'kk-card flex flex-col items-center gap-1.5 p-2.5 text-center sm:items-start sm:gap-3 sm:p-5 sm:text-left',
    onClick && 'kk-card-interactive w-full cursor-pointer transition-transform duration-200 hover:-translate-y-0.5 active:scale-[0.99] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary/60',
    fullEffects && 'kk-glisse-host',
    className,
  );
  const inner = (
    <>
      <GlassSurface />
      <div className={cn('flex h-8 w-8 items-center justify-center rounded-xl sm:h-11 sm:w-11 sm:rounded-2xl', t.icon)}>
        <Icon className="h-3.5 w-3.5 sm:h-5 sm:w-5" />
      </div>
      <div className="min-w-0">
        <p className="truncate text-[11px] font-medium text-muted-foreground sm:text-[13px]">{label}</p>
        <p className={cn('mt-0.5 text-xl font-bold leading-none tracking-tight tabular-nums sm:mt-1 sm:text-[2rem]', t.value)}>
          {value}
        </p>
        {hint ? (
          <p className={cn('mt-1 truncate text-[10px] leading-tight sm:text-[11px]', hintDanger ? 'font-medium text-red-600' : 'text-muted-foreground')}>
            {hint}
          </p>
        ) : null}
      </div>
    </>
  );

  if (onClick) {
    return (
      <button type="button" data-tour={tourId} onClick={onClick} className={baseClass}>
        {inner}
      </button>
    );
  }
  return (
    <div data-tour={tourId} className={baseClass}>
      {inner}
    </div>
  );
}

export function StatCardSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn('kk-card flex flex-col items-center gap-1.5 p-2.5 sm:items-start sm:gap-3 sm:p-5', className)}>
      <div className="h-8 w-8 animate-pulse rounded-xl bg-white/40 sm:h-11 sm:w-11 sm:rounded-2xl" />
      <div className="w-full space-y-1.5 sm:space-y-2">
        <div className="mx-auto h-2.5 w-12 animate-pulse rounded bg-white/40 sm:mx-0 sm:h-3 sm:w-14" />
        <div className="mx-auto h-6 w-10 animate-pulse rounded-md bg-white/50 sm:mx-0 sm:h-8 sm:w-12" />
      </div>
    </div>
  );
}
