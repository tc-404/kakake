import { useSyncExternalStore } from 'react';
import { getAppearanceSnapshot, subscribeAppearance } from '@/lib/appearance';
import { t, useT } from '@/lib/i18n';

/**
 * 应用显示名：自定义标题优先，没设过就按语言回落到「咔咔珂 / Kakake」。
 * 顶栏、侧栏、登录页、引导文案、原生通知统一用这一处，避免各处写死品牌名。
 */
export function useBrandTitle(): string {
  const t = useT();
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearanceSnapshot, getAppearanceSnapshot);
  return appearance.customTitle?.trim() || t('brand.kakake');
}

/** 类组件 / 非组件上下文用的即时读取版本 */
export function getBrandTitle(): string {
  return getAppearanceSnapshot().customTitle?.trim() || t('brand.kakake');
}
