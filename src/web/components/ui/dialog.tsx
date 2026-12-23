import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { isTourActive } from '@/lib/tour-state';

const Dialog = DialogPrimitive.Root;
const DialogTrigger = DialogPrimitive.Trigger;
const DialogPortal = DialogPrimitive.Portal;

type DivProps = React.HTMLAttributes<HTMLDivElement> & {
  ref?: React.Ref<HTMLDivElement>;
  children?: React.ReactNode;
};
type HeadingProps = React.HTMLAttributes<HTMLHeadingElement> & {
  ref?: React.Ref<HTMLHeadingElement>;
  children?: React.ReactNode;
};
type ParagraphProps = React.HTMLAttributes<HTMLParagraphElement> & {
  ref?: React.Ref<HTMLParagraphElement>;
  children?: React.ReactNode;
};
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  ref?: React.Ref<HTMLButtonElement>;
  children?: React.ReactNode;
};
/**
 * DialogContent 拖的是 Radix 的 Content，它比普通 div 多出
 * onPointerDownOutside / onEscapeKeyDown 等 DismissableLayer 回调。
 * 这里必须用 Radix 自己的 props 类型，否则传这些回调会被判为「属性不存在」
 * （运行时一直是生效的，只是类型对不上）。
 */
type ContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>;

const Overlay = DialogPrimitive.Overlay as unknown as React.FC<DivProps>;
const Content = DialogPrimitive.Content as unknown as React.FC<ContentProps>;
const Title = DialogPrimitive.Title as unknown as React.FC<HeadingProps>;
const Description = DialogPrimitive.Description as unknown as React.FC<ParagraphProps>;
const Close = DialogPrimitive.Close as unknown as React.FC<ButtonProps>;

const DialogClose = Close;

function DialogOverlay({ className, ...props }: DivProps) {
  return (
    <Overlay
      className={cn(
        'kk-pop fixed inset-0 z-50 bg-black/10 backdrop-blur-md',
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  hideClose = false,
  onOpenAutoFocus,
  ...props
}: ContentProps & { hideClose?: boolean }) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <Content
        className={cn(
          'fixed left-1/2 top-1/2 z-50 grid max-h-[min(85dvh,100dvh-2rem)] w-[calc(100vw-1.5rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto no-scrollbar rounded-2xl p-5 sm:p-6',
          'kk-glass-2',
          'kk-pop',
          className,
        )}
        /*
         * Radix 打开弹窗时会把焦点交给里面第一个可聚焦元素，而弹窗里第一个往往是
         * 输入框（连接表单的名称、模型表单的备注……）。产品导览为了演示会主动开这些
         * 弹窗，于是手机端一进到相关步骤就被顶起软键盘、说明卡片被挤到屏幕外。
         * 导览期间直接取消这次自动聚焦——导览是看的，不需要用户往里填东西。
         */
        onOpenAutoFocus={(e) => {
          if (isTourActive()) e.preventDefault();
          onOpenAutoFocus?.(e);
        }}
        {...props}
      >
        {children}
        {hideClose ? null : (
          <Close
            className={cn(
              'absolute right-3 top-3 z-20 flex h-8 w-8 items-center justify-center rounded-full text-slate-500',
              'transition-colors hover:bg-white/30 hover:text-slate-800',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40',
            )}
          >
            <X className="h-4 w-4" />
            <span className="sr-only">Close</span>
          </Close>
        )}
      </Content>
    </DialogPortal>
  );
}

function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('flex flex-col space-y-1.5 text-center sm:text-left', className)} {...props} />;
}

function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2', className)} {...props} />
  );
}

function DialogTitle({ className, ...props }: HeadingProps) {
  return (
    <Title className={cn('min-w-0 max-w-full break-all text-lg font-bold leading-none tracking-tight text-slate-800 [overflow-wrap:anywhere]', className)} {...props} />
  );
}

function DialogDescription({ className, ...props }: ParagraphProps) {
  return <Description className={cn('mt-0.5 min-w-0 max-w-full break-all whitespace-normal text-xs text-slate-500 [overflow-wrap:anywhere]', className)} {...props} />;
}

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
