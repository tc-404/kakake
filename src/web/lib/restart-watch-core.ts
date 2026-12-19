/**
 * 「重启后等待服务恢复」的核心判定逻辑。
 *
 * 纯函数 + 可注入探测/时钟，零 React 依赖，便于单元测试。
 *
 * 旧实现的缺陷：必须探测到一次「下线」再探测到「上线」才算重启完成。
 * 如果重启很快、探测没踩中下线窗口，或者经过反向代理时后端下线期间代理返回 502
 * （fetch 仍然成功 resolve），就永远看不到下线 → 遮罩一直挂到 12 分钟超时才刷新。
 *
 * 新实现以服务端进程实例标识 bootId 为准：
 * - 重启接口返回旧进程的 bootId；轮询 /api/version 拿到与旧值不同的 bootId → 新进程已接管；
 * - 502/503/504 视为「不在线」（反向代理在后端重启期间返回的网关错误）；
 * - 拿不到 bootId 时退回时间兜底：服务在线且距发起重启超过 RESTART_FALLBACK_SETTLE_MS。
 */

export type RestartProbe = {
  /** 服务当前是否在线（502/503/504 视为不在线） */
  up: boolean;
  /** 服务端 /api/version 返回的进程实例标识；拿不到时为空串 */
  bootId: string;
};

export const RESTART_POLL_MS = 500;
/** 最长等待时间：低配设备源码版重建可能耗时 2–5 分钟，留足余量 */
export const RESTART_MAX_WAIT_MS = 12 * 60 * 1000;
/**
 * 拿不到 bootId 时的兜底判定阈值：后端退出延迟 800ms + 清理硬上限 8s + 启动时间，
 * 12 秒足够覆盖一次完整重启。
 */
export const RESTART_FALLBACK_SETTLE_MS = 12_000;

/** 反向代理在后端重启期间返回的网关错误，不能当成服务已恢复 */
export function isGatewayDownStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * 轮询 /api/version 时，哪些 HTTP 状态算「服务在线」。
 * 与旧实现保持一致的语义：服务端只要给出了 HTTP 响应（含 401/404/405 等）就算在线；
 * 唯独 502/503/504 是反向代理在后端重启期间吐出的网关错误，必须当成不在线。
 */
export function isOnlineStatus(status: number): boolean {
  if (isGatewayDownStatus(status)) return false;
  return status >= 200 && status < 600;
}

export function isRestartComplete(input: {
  now: number;
  startedAt: number;
  previousBootId: string;
  probe: RestartProbe;
  fallbackSettleMs?: number;
}): boolean {
  const { now, startedAt, previousBootId, probe } = input;
  const fallbackSettleMs = input.fallbackSettleMs ?? RESTART_FALLBACK_SETTLE_MS;
  if (!probe.up) return false;
  // 1) 双方都有 bootId：只有换成了新进程才算完成；仍是旧 bootId 说明旧进程还没退 / 重启没发生
  if (previousBootId && probe.bootId) return probe.bootId !== previousBootId;
  // 2) 任一方缺 bootId（旧版后端 / 非 JSON 的代理响应等）：只能靠时间兜底
  return now - startedAt >= fallbackSettleMs;
}

export type WaitForRestartDeps = {
  /** 探测一次服务状态 */
  probe: () => Promise<RestartProbe>;
  /** 重启前旧进程的 bootId；拿不到时传空串 */
  previousBootId?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number;
  pollMs?: number;
  fallbackSettleMs?: number;
};

/**
 * 轮询直到判定重启完成（返回 true）或超过最长等待时间（返回 false）。
 * 调用方无论 true / false 都应在之后刷新页面，避免永久停在遮罩上。
 */
export async function waitForRestartComplete(deps: WaitForRestartDeps): Promise<boolean> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxWaitMs = deps.maxWaitMs ?? RESTART_MAX_WAIT_MS;
  const pollMs = deps.pollMs ?? RESTART_POLL_MS;
  const previousBootId = deps.previousBootId ?? '';
  const startedAt = now();
  while (now() - startedAt < maxWaitMs) {
    const probe = await deps.probe();
    if (isRestartComplete({ now: now(), startedAt, previousBootId, probe, fallbackSettleMs: deps.fallbackSettleMs })) {
      return true;
    }
    await sleep(pollMs);
  }
  return false;
}
