/**
 * AI 命令执行授权闸门。
 *
 * run_command 属于高危操作，不默认放行。调用流程：
 *   1. 工具执行前 request() 建一个待授权请求，并通过 SSE 广播给前端；
 *   2. 前端弹窗让用户选「同意（仅本次）/ 自动同意（本轮任务）/ 拒绝」；
 *   3. 用户通过 POST /api/ai/exec-auth/:id 回传决定，resolve() 唤醒等待中的工具；
 *   4. 「自动同意」按 sessionId 记忆，直到下一轮 runTurn 调用 resetTurn() 清空——
 *      这样"本轮任务"结束后必须重新授权，不会跨提问长期放行。
 *
 * 等待有上限（默认 5 分钟）：用户不点就超时按拒绝处理，避免 SSE 流永久挂起。
 */
import { randomUUID } from 'node:crypto';

export type ExecDecision = 'once' | 'session' | 'deny';

export interface ExecAuthRequest {
  id: string;
  sessionId: string;
  command: string;
  createdAt: number;
  resolve: (decision: ExecDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

const pending = new Map<string, ExecAuthRequest>();
/** sessionId → 是否已在本轮任务内自动同意 */
const autoApproved = new Set<string>();
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;

/** 新一轮任务开始：清掉上一轮的自动同意，重新询问 */
export function resetExecAuthTurn(sessionId: string): void {
  autoApproved.delete(sessionId);
}

/** 会话删除/停止时清掉该会话的全部待授权与自动同意 */
export function clearExecAuthSession(sessionId: string): void {
  autoApproved.delete(sessionId);
  for (const [id, req] of pending) {
    if (req.sessionId !== sessionId) continue;
    clearTimeout(req.timer);
    req.resolve('deny');
    pending.delete(id);
  }
}

export function isAutoApproved(sessionId: string): boolean {
  return autoApproved.has(sessionId);
}

/**
 * 申请一次命令执行授权。
 * @returns 'session' 表示本轮已自动同意（调用方应记住并跳过后续请求）
 */
export function requestExecAuth(
  sessionId: string,
  command: string,
  broadcast: (ev: Record<string, unknown>) => void,
): Promise<ExecDecision> {
  if (autoApproved.has(sessionId)) return Promise.resolve('session');

  const id = randomUUID();
  return new Promise<ExecDecision>((resolve) => {
    const finish = (decision: ExecDecision) => {
      clearTimeout(req.timer);
      pending.delete(id);
      if (decision === 'session') autoApproved.add(sessionId);
      resolve(decision);
    };
    const req: ExecAuthRequest = {
      id,
      sessionId,
      command,
      createdAt: Date.now(),
      resolve: finish,
      timer: setTimeout(() => finish('deny'), AUTH_TIMEOUT_MS),
    };
    pending.set(id, req);
    broadcast({
      type: 'exec_auth_required',
      authId: id,
      sessionId,
      command,
    });
  });
}

/** 用户回传决定。返回 false 表示请求不存在或已超时。 */
export function decideExecAuth(id: string, decision: ExecDecision, sessionId?: string): boolean {
  const req = pending.get(id);
  if (!req) return false;
  if (sessionId && req.sessionId !== sessionId) return false;
  req.resolve(decision === 'once' || decision === 'session' || decision === 'deny' ? decision : 'deny');
  return true;
}

/** 待授权列表（调试/UI 恢复用） */
export function listPendingExecAuth(): Array<{ id: string; sessionId: string; command: string; createdAt: number }> {
  return [...pending.values()].map(({ id, sessionId, command, createdAt }) => ({ id, sessionId, command, createdAt }));
}
