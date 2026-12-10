import { useLayoutEffect, useMemo } from 'react';
import { Toaster, useSonner } from 'sonner';
import { DYNAMIC_TOASTER_ID } from '@/lib/toast-slots';
import {
  DYNAMIC_TOAST_SLOTS,
  MAX_VISIBLE_TOASTS,
  normalVisibleCount,
  TOAST_STACK_GAP,
} from '@/lib/toast-slot-order';

/**
 * 全局 toast：整条可穿透（pointer-events:none），避免顶部气泡盖住手机顶栏按钮。
 * 因此只能放纯展示内容；需要点击时改用 Dialog，或给元素加 data-toast-interactive。
 * expand：全局不可 hover，必须平铺，不能叠成两层。
 *
 * 槽位分配：可见总数恒为 6。动态专属槽按实际占用 0~3 条，普通区拿剩余名额（6/5/4/3）。
 * 因此只有 1 条常驻进度时普通区能显示 5 条；新动态气泡出现会挤掉普通区最老的一条，
 * 动态气泡结束释放名额后普通区回升。超过 3 条的动态气泡进入默认区，按原队列机制滚动。
 */
const TOAST_OPTIONS = {
  className: 'font-sans kk-toast',
} as const;

/** 普通通知栈顶让开动态栈；--kk-toast-dynamic-stack 由下方 hook 按真实高度写入 */
const NORMAL_OFFSET = { top: 'calc(24px + var(--kk-toast-dynamic-stack, 0px))' } as const;
const NORMAL_MOBILE_OFFSET = { top: 'calc(16px + var(--kk-toast-dynamic-stack, 0px))' } as const;

function useDynamicStackOffset(dynamicKey: string) {
  useLayoutEffect(() => {
    let cancelled = false;
    let observer: ResizeObserver | undefined;
    const writeHeight = (height: number) => {
      if (cancelled) return;
      document.documentElement.style.setProperty('--kk-toast-dynamic-stack', `${Math.round(height)}px`);
    };

    const raf = requestAnimationFrame(() => {
      if (cancelled) return;
      const nodes = Array.from(
        document.querySelectorAll<HTMLElement>(
          '.kk-toaster-progress [data-sonner-toast][data-visible="true"]',
        ),
      ).slice(0, DYNAMIC_TOAST_SLOTS);
      const measure = () => {
        const visible = Array.from(
          document.querySelectorAll<HTMLElement>(
            '.kk-toaster-progress [data-sonner-toast][data-visible="true"]',
          ),
        ).slice(0, DYNAMIC_TOAST_SLOTS);
        const total = visible.reduce((sum, node) => sum + node.getBoundingClientRect().height, 0)
          + (visible.length > 0 ? (visible.length - 1) * TOAST_STACK_GAP : 0);
        writeHeight(total);
      };
      measure();
      if (nodes.length > 0 && typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver(measure);
        nodes.forEach((node) => observer?.observe(node));
      }
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      observer?.disconnect();
      document.documentElement.style.setProperty('--kk-toast-dynamic-stack', '0px');
    };
  }, [dynamicKey]);
}

export function AppToaster() {
  const { toasts } = useSonner();
  // 只数进入专属 toaster 的动态气泡；第 4 条起已降级到普通区，不占专属名额
  const dynamicIds = useMemo(
    () =>
      toasts
        .filter((entry) => entry.toasterId === DYNAMIC_TOASTER_ID && !entry.delete)
        .map((entry) => String(entry.id)),
    [toasts],
  );
  // 进度气泡每 60ms 重绘一次，但 id 序列不变时不重挂 ResizeObserver
  const dynamicKey = dynamicIds.join('|');
  useDynamicStackOffset(dynamicKey);

  // 动态没占满的名额不空转，普通区按 6 - 实际占用动态调整可见数
  const normalVisible = normalVisibleCount(dynamicIds.length);

  return (
    <>
      {/*
       * 只挂一个语义类：底色 / 描边 / 阴影 / 模糊全部由 globals.css 的 [data-sonner-toast].kk-toast
       * 从外观令牌派生。之前是 !bg-white/70 这类写死值——「卡片2 透明度 / 模糊度」
       * 与自定义配色都管不到它，暗色预设下还是一块白板。
       */}
      <Toaster
        id={DYNAMIC_TOASTER_ID}
        className="kk-toaster-progress"
        position="top-center"
        richColors
        expand
        visibleToasts={DYNAMIC_TOAST_SLOTS}
        toastOptions={TOAST_OPTIONS}
      />
      <Toaster
        className="kk-toaster-normal"
        position="top-center"
        richColors
        expand
        visibleToasts={normalVisible}
        toastOptions={TOAST_OPTIONS}
        containerAriaLabel={`通知（最多 ${MAX_VISIBLE_TOASTS} 条）`}
        offset={NORMAL_OFFSET}
        mobileOffset={NORMAL_MOBILE_OFFSET}
      />
    </>
  );
}
