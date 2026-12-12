import * as React from 'react';
import * as SwitchPrimitives from '@radix-ui/react-switch';
import { Switch as GlisseSwitch } from 'glisse';
import { cn } from '@/lib/utils';
import { useFullEffects } from '@/components/glisse-surface';

/**
 * 控制台统一的开关切换按钮。
 *
 * - 完整特效档：渲染 glisse <Switch>，按下时拇指抬升为清水玻璃透镜（真实折射）；
 *   开启色走 --lg-on，已在 styles/glisse.css 桥接到设置页的组件色。
 * - 低配档 / 老 WebView：保留原 Radix 开关，零改动、零新增样式负担。
 *
 * 两档共用同一套受控 API（checked / defaultChecked / onCheckedChange / disabled /
 * id / aria-label / className / ref / data-* 等），调用方无需感知档位差异。
 */
type SwitchProps = React.ComponentPropsWithoutRef<typeof SwitchPrimitives.Root>;

const RadixSwitch = React.forwardRef<
  React.ElementRef<typeof SwitchPrimitives.Root>,
  SwitchProps
>(({ className, ...props }, ref) => (
  <SwitchPrimitives.Root
    className={cn(
      /*
       * bg-origin-border 是必需的：轨道是 rounded-full + 2px 透明描边，
       * 默认 background-origin 为 padding-box 时渐变会按内框定位、在描边环里再重复一遍，
       * 于是圆角开关里露出一块带方角的渐变色（启用组件渐变色时尤其明显）。
       * 让渐变铺满边框盒，圆角裁切才完整。
       */
      'peer inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent bg-origin-border shadow-inner transition-colors duration-200 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-[linear-gradient(135deg,hsl(var(--primary-from)),hsl(var(--primary-to)))] data-[state=unchecked]:bg-slate-300/80',
      className,
    )}
    {...props}
    ref={ref}
  >
    <SwitchPrimitives.Thumb
      className={cn(
        'pointer-events-none block h-5 w-5 rounded-full bg-white shadow-md ring-0 transition-transform duration-200 ease-out data-[state=checked]:translate-x-5 data-[state=unchecked]:translate-x-0',
      )}
    />
  </SwitchPrimitives.Root>
));
RadixSwitch.displayName = `Radix${SwitchPrimitives.Root.displayName}`;

const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(
  ({ className, ...props }, ref) => {
    const fullEffects = useFullEffects();
    if (fullEffects) {
      // glisse 自带尺寸与材质，这里只透传 className（调用方传的是 shrink-0 之类，
      // 不覆盖 .lg-switch 的尺寸；未分层样式本身也压过 Tailwind utilities）。
      return <GlisseSwitch ref={ref} className={className} {...props} />;
    }
    return <RadixSwitch ref={ref} className={className} {...props} />;
  },
);
Switch.displayName = 'Switch';

export { Switch };
