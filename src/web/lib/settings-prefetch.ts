/**
 * 系统设置在控制台挂载后就开始拉，打开设置页时顶部卡片不用再空等一轮往返。
 * 公网延迟高时，这一轮往往就是「顶部模块要几秒才出来」的那几秒。
 */

import { api } from '@/lib/api';
import type { KakakeConfig } from '@/lib/types';

export type SettingsPayload = Awaited<ReturnType<typeof api.settings.get>>;

let payload: SettingsPayload | null = null;
let pending: Promise<SettingsPayload> | null = null;

function fetchSettings(): Promise<SettingsPayload> {
  const task = api.settings
    .get()
    .then((r) => {
      payload = r;
      return r;
    })
    .finally(() => {
      if (pending === task) pending = null;
    });
  pending = task;
  return task;
}

export function prefetchSettings(): void {
  if (payload || pending) return;
  void fetchSettings().catch(() => {
    /* 设置页打开时会再请求一次 */
  });
}

export function readSettingsCache(): SettingsPayload | null {
  return payload;
}

export function loadSettings(): Promise<SettingsPayload> {
  if (payload) return Promise.resolve(payload);
  if (pending) return pending;
  return fetchSettings();
}

export function rememberSettings(config: KakakeConfig): void {
  if (payload) payload = { ...payload, config };
  else payload = { config, defaults: config, paths: {} };
}
