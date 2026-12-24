import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Loader2, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { AppearanceResetSection } from '@/lib/appearance';

const MOBILE_BP = 768;
const PANEL_WIDTH = 296;
/** 与更新中心悬浮窗同一套材质与进场动画 */
const PANEL_BASE =
  'fixed overflow-y-auto overscroll-contain no-scrollbar rounded-2xl kk-glass-2 kk-glass-2-strong ' +
  'text-slate-800 origin-top animate-in fade-in-0 zoom-in-95';

interface ResetNode {
  key: AppearanceResetSection;
  labelKey: string;
}

/** 悬浮窗里的可重置节点，顺序与设置页从上到下的卡片一致 */
const RESET_NODES: readonly ResetNode[] = [
  { key: 'title', labelKey: 'settings.resetNodeTitle' },
  { key: 'panel', labelKey: 'settings.resetNodePanel' },
  { key: 'background', labelKey: 'settings.resetNodeBackground' },
  { key: 'palette', labelKey: 'settings.resetNodePalette' },
  { key: 'cursor', labelKey: 'settings.resetNodeCursor' },
  { key: 'watermark', labelKey: 'settings.resetNodeWatermark' },
  { key: 'preset', labelKey: 'settings.resetNodePreset' },
];

type Pos = { top: number; left: number; width: number };

/**
 * 设置页置顶栏的「重置」（两字名）：
 * 点击打开悬浮窗，逐个列出可重置的配置节点；点选一项或多项后点「重置所选」才真正重置，
 * 不再是一次点击就把整份外观全部回出厂。
 */
export function AppearanceResetControl({
  testFeatureOn,
  resetting,
  onConfirm,
}: {
  /** 测试功能关闭时准星光标卡不显示，节点列表也跟着不列 */
  testFeatureOn: boolean;
  resetting: boolean;
  onConfirm: (sections: AppearanceResetSection[]) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<Set<AppearanceResetSection>>(() => new Set());
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<Pos>({ top: -9999, left: -9999, width: PANEL_WIDTH });

  const nodes = useMemo(
    () => RESET_NODES.filter((node) => node.key !== 'cursor' || testFeatureOn),
    [testFeatureOn],
  );
  const allSelected = selected.size > 0 && selected.size === nodes.length;

  const place = useCallback(() => {
    const anchor = btnRef.current;
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const isMobile = window.innerWidth < MOBILE_BP;
    const width = Math.min(PANEL_WIDTH, window.innerWidth - 16);
    let left = isMobile ? Math.round((window.innerWidth - width) / 2) : Math.round(r.right - width);
    left = Math.max(8, Math.min(left, window.innerWidth - 8 - width));
    setPos({ top: Math.round(r.bottom + 8), left, width });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    panelRef.current?.focus({ preventScroll: true });
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const toggle = (key: AppearanceResetSection) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected(allSelected ? new Set() : new Set(nodes.map((n) => n.key)));
  };

  const openPopover = () => {
    if (open) {
      setOpen(false);
      return;
    }
    setSelected(new Set());
    setOpen(true);
  };

  const confirm = () => {
    if (selected.size === 0 || resetting) return;
    // 保持节点顺序稳定，避免 Set 顺序受点击先后影响
    const order = nodes.map((n) => n.key).filter((key) => selected.has(key));
    onConfirm(order);
    setOpen(false);
  };

  return (
    <>
      <Button
        ref={btnRef}
        type="button"
        variant="ghost"
        size="sm"
        className="h-8 shrink-0 gap-1.5 rounded-lg px-2 text-xs font-medium text-slate-600 hover:bg-white/35"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={openPopover}
      >
        <RotateCcw className="h-4 w-4" />
        {t('settings.resetAppearance')}
      </Button>

      {open
        ? createPortal(
            <>
              <button
                type="button"
                aria-label={t('btn.close')}
                tabIndex={-1}
                onClick={() => setOpen(false)}
                className="fixed inset-0 z-[78] cursor-default bg-transparent"
              />
              <div
                ref={panelRef}
                role="dialog"
                aria-label={t('settings.resetAppearanceTitle')}
                tabIndex={-1}
                style={{ top: pos.top, left: pos.left, width: pos.width }}
                className={cn(PANEL_BASE, 'z-[79] p-3 outline-none')}
              >
                <div className="flex items-center gap-2 px-0.5 pb-2">
                  <div className="min-w-0 flex-1 truncate text-sm font-bold text-slate-800">
                    {t('settings.resetAppearanceTitle')}
                  </div>
                  <button
                    type="button"
                    onClick={toggleAll}
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-xs font-medium text-teal-700 transition-colors hover:bg-white/50"
                  >
                    {allSelected ? t('settings.resetAppearanceClear') : t('settings.resetAppearanceSelectAll')}
                  </button>
                </div>

                {/* 隐藏滚动条但保留滚动；节点按钮复用插件市场的按压 / 抬升 / 光晕动效 */}
                <div className="no-scrollbar max-h-[min(52dvh,19rem)] space-y-1.5 overflow-y-auto overscroll-contain px-0.5 py-0.5">
                  {nodes.map((node, index) => {
                    const checked = selected.has(node.key);
                    return (
                      <button
                        key={node.key}
                        type="button"
                        role="checkbox"
                        aria-checked={checked}
                        style={{ animationDelay: `${Math.min(index, 8) * 0.03}s` }}
                        onClick={() => toggle(node.key)}
                        className={cn(
                          'kk-stagger-item kk-store-btn flex w-full items-center justify-between gap-2 rounded-xl border px-3 text-left text-sm font-medium',
                          'transition-all duration-300 active:scale-95',
                          checked
                            ? 'kk-store-btn-primary kk-glow border-white/30 text-white shadow-md'
                            : 'border-white/40 bg-white/25 text-slate-700 shadow-sm hover:-translate-y-0.5 hover:bg-white/45 hover:shadow-[var(--glass-shadow-hover)]',
                        )}
                      >
                        <span className="min-w-0 truncate py-2">{t(node.labelKey)}</span>
                        <Check
                          className={cn(
                            'h-4 w-4 shrink-0 transition-opacity duration-200',
                            checked ? 'opacity-100' : 'opacity-0',
                          )}
                        />
                      </button>
                    );
                  })}
                </div>

                <div className="mt-2.5 flex items-center justify-end gap-2 border-t border-white/45 pt-2.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 rounded-lg px-3 text-xs"
                    onClick={() => setOpen(false)}
                  >
                    {t('btn.cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 gap-1.5 rounded-lg px-3 text-xs"
                    disabled={selected.size === 0 || resetting}
                    onClick={confirm}
                  >
                    {resetting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                    {t('settings.resetAppearanceConfirm')}
                  </Button>
                </div>
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}
