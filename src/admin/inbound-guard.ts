import { configService } from '../core/config.service.js';
import { IS_ANDROID } from '../core/runtime-env.js';

export function inboundGuardEnabled(): boolean {
  // Android APK 是本机独占使用，入站保护面向多机共享场景；
  // 设置页也已隐藏该卡片，这里强制关闭，避免用户无法从 UI 关闭却一直被拦。
  if (IS_ANDROID) return false;
  return configService.getConfig().inboundGuard !== false;
}
