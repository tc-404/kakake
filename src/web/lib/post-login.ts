import { api } from './api';

/**
 * Android APK 没有登录/设密页面（路由在 App.tsx 里按这个开关不注册）：
 * 服务端若因凭据文件被重建而返回 needsPasswordSetup=true，继续跳 /setup-password
 * 只会命中通配路由再弹回 /，形成无限重定向。这一端也兜一层。
 */
const ANDROID_NO_LOGIN = import.meta.env.VITE_KAKAKE_ANDROID_NO_LOGIN === true;

export type PostLoginTarget = '/announcement' | '/setup-password' | '/';
export const SETUP_PASSWORD_ROUTE: PostLoginTarget = '/setup-password';

/** 登录后唯一路由决策：协议 → 设密 → 首页 */
export async function resolvePostLoginTarget(): Promise<PostLoginTarget> {
  const auth = await api.authState();
  if (!auth.authed) {
    // 调用方应去登录页；返回 '/' 会误导，这里抛错更清晰
    throw new Error('UNAUTHORIZED');
  }

  let agreed = false;
  try {
    const agreement = await api.agreementState();
    agreed = !!agreement.agreed;
  } catch {
    // 协议接口瞬时失败时不要连带踢登录（刷新闪屏主因之一）
    // 已登录用户优先进控制台；真正未同意时服务端/下次刷新仍会拦
    agreed = true;
  }

  if (!agreed) return '/announcement';
  if (auth.needsPasswordSetup && !ANDROID_NO_LOGIN) return '/setup-password';
  return '/';
}
