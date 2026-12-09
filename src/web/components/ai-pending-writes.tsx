import { useCallback, useEffect, useRef, useState } from 'react';
import { ClipboardList, FilePlus2, FilePenLine, RotateCcw, Undo2, X } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { aiApi, type AiAppliedWrite, type AiPendingWrite } from '@/lib/ai';
import { toast } from 'sonner';

/**
 * AI 写入确认台账：暂存改动的应用 / 放弃 / 回滚。
 *
 * 轮询状态抽成 useAiWritesLedger()，由 AIPage 顶层持有：
 * 顶栏呼唤按钮需要实时角标，面板本身只在打开时渲染，状态不能在面板内部。
 * 台账按项目保留（不按会话分文件），切换会话不清空。
 *
 * 自包含轮询（4s）+ 暴露 window 事件刷新：AI 会话里模型每次暂存都会产出
 * staged 的 FileChange，但台账不该和消息流耦合，轮询是最省心的同步方式
 * （与页面里 1s/3s 的既有轮询节奏一致，4s 对「点应用后消失」足够跟手，
 * 主动操作后本地立即 setState，无需等下一轮）。
 */

const POLL_MS = 4000;
/** 主动操作后广播，其他挂载实例（如果将来有多处）立即刷新 */
const REFRESH_EVENT = 'ai-pending-writes:refresh';

export function notifyPendingWritesChanged(): void {
  window.dispatchEvent(new CustomEvent(REFRESH_EVENT));
}

export interface AiWritesLedger {
  pending: AiPendingWrite[];
  applied: AiAppliedWrite[];
  revertable: AiAppliedWrite[];
  enabled: boolean;
  busy: boolean;
  refresh: () => Promise<void>;
  act: (fn: () => Promise<unknown>) => Promise<void>;
}

/** 台账状态：页面顶层调用一次，角标与悬浮窗共用同一份数据 */
export function useAiWritesLedger(): AiWritesLedger {
  const [pending, setPending] = useState<AiPendingWrite[]>([]);
  const [applied, setApplied] = useState<AiAppliedWrite[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const r = await aiApi.listPendingWrites();
      if (!mountedRef.current) return;
      setPending(r.pending || []);
      setApplied(r.applied || []);
      setEnabled(r.enabled !== false);
    } catch {
      /* 轮询失败静默：下一轮再试 */
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    const onRefresh = () => void refresh();
    window.addEventListener(REFRESH_EVENT, onRefresh);
    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      window.removeEventListener(REFRESH_EVENT, onRefresh);
    };
  }, [refresh]);

  const act = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
      await refresh();
      notifyPendingWritesChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [refresh]);

  return {
    pending,
    applied,
    revertable: applied.filter((a) => !a.reverted),
    enabled,
    busy,
    refresh,
    act,
  };
}

export function AiPendingWritesPanel({
  currentSessionId,
  open,
  onClose,
  ledger,
}: {
  currentSessionId?: string;
  open: boolean;
  onClose: () => void;
  ledger: AiWritesLedger;
}) {
  const t = useT();
  const { pending, applied, revertable, enabled, busy, act } = ledger;

  // 台账里带 sessionId，界面要把归属标出来：当前会话标「本会话」，其余显示会话 ID 前 8 位。
  const ownerLabel = (sid: string) =>
    sid && sid === currentSessionId
      ? t('ai.pwCurrentSession')
      : `${t('ai.pwOtherSession')} ${String(sid || '').slice(0, 8)}`;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const hasPending = pending.length > 0;
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-3" role="presentation">
      <div className="absolute inset-0 bg-slate-900/20" onClick={onClose} />
      <section
        role="dialog"
        aria-modal="true"
        aria-label={t('ai.pwPanelTitle')}
        className="kk-glass-2 kk-pop relative flex max-h-[min(85dvh,42rem)] w-full max-w-md flex-col gap-2 overflow-y-auto rounded-2xl p-3 text-xs text-slate-600 shadow-xl"
        data-testid="ai-pending-writes"
      >
        <div className="flex shrink-0 items-center gap-2">
          <ClipboardList className="h-4 w-4 shrink-0 text-teal-600" />
          <span className="font-medium text-teal-700">{t('ai.pwPanelTitle')}</span>
          {!enabled && <span className="text-[11px] text-slate-400">{t('ai.pwGateOff')}</span>}
          <button
            type="button"
            aria-label={t('ai.pwClose')}
            title={t('ai.pwClose')}
            className="ml-auto rounded-lg p-1 text-slate-400 hover:bg-slate-500/10 hover:text-slate-700"
            onClick={onClose}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {hasPending ? (
          <div className="flex flex-col gap-1">
            <div className="shrink-0 text-[11px] text-slate-500">{t('ai.pwHint')}</div>
            {pending.map((p) => (
              <div key={p.id} className="flex items-center gap-2 rounded-xl bg-white/60 px-2 py-1.5">
                {p.kind === 'create'
                  ? <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-teal-500" />
                  : <FilePenLine className="h-3.5 w-3.5 shrink-0 text-teal-500" />}
                <span className="max-w-[18rem] truncate font-mono md:max-w-[28rem]" title={p.relPath}>{p.relPath}</span>
                <span className="shrink-0 rounded-full bg-teal-500/10 px-1.5 py-0.5 text-[10px] text-teal-600">
                  {p.kind === 'create' ? t('ai.pwCreate') : t('ai.pwModify')}
                </span>
                <span
                  className={`hidden shrink-0 rounded-full px-1.5 py-0.5 text-[10px] sm:inline ${
                    p.sessionId === currentSessionId ? 'bg-sky-500/10 text-sky-600' : 'bg-slate-500/10 text-slate-500'
                  }`}
                >
                  {ownerLabel(p.sessionId)}
                </span>
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    className="rounded-lg px-2 py-0.5 text-[11px] font-medium text-teal-700 hover:bg-teal-500/10 disabled:opacity-50"
                    onClick={() => void act(() => aiApi.applyPendingWrites([p.id]))}
                  >
                    {t('ai.pwApply')}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={t('ai.pwDiscard')}
                    className="rounded-lg p-1 text-slate-400 hover:bg-rose-500/10 hover:text-rose-500 disabled:opacity-50"
                    onClick={() => void act(() => aiApi.discardPendingWrites([p.id]))}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              </div>
            ))}
            <div className="flex shrink-0 items-center gap-2 pt-0.5">
              <button
                type="button"
                disabled={busy}
                className="rounded-lg bg-teal-500/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-teal-600 disabled:opacity-50"
                onClick={() => void act(() => aiApi.applyPendingWrites(undefined, true))}
              >
                {t('ai.pwApplyAll')}
              </button>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg px-2.5 py-1 text-[11px] text-slate-500 hover:bg-rose-500/10 hover:text-rose-500 disabled:opacity-50"
                onClick={() => void act(() => aiApi.discardPendingWrites(undefined, true))}
              >
                {t('ai.pwDiscardAll')}
              </button>
            </div>
          </div>
        ) : (
          <div className="shrink-0 text-[11px] text-slate-400">{t('ai.pwEmpty')}</div>
        )}

        {applied.length > 0 && (
          <div className="flex shrink-0 items-center gap-2 border-t border-teal-200/60 pt-1.5 text-[11px] font-medium text-slate-500">
            {t('ai.pwHistory')}（{revertable.length}）
          </div>
        )}

        {applied.length > 0 && (
          <div className="flex min-h-0 flex-col gap-1 overflow-y-auto">
            <div className="text-[10px] leading-4 text-slate-400">{t('ai.pwHistoryScope')}</div>
            {applied.slice(0, 20).map((a) => (
              <div key={a.id} className="flex items-center gap-2 rounded-xl bg-white/40 px-2 py-1">
                <RotateCcw className="h-3 w-3 shrink-0 text-slate-400" />
                <span className="max-w-[18rem] truncate font-mono md:max-w-[28rem]" title={a.relPath}>{a.relPath}</span>
                <span
                  className={`hidden shrink-0 rounded-full px-1.5 py-0.5 text-[10px] sm:inline ${
                    a.sessionId === currentSessionId ? 'bg-sky-500/10 text-sky-600' : 'bg-slate-500/10 text-slate-500'
                  }`}
                >
                  {ownerLabel(a.sessionId)}
                </span>
                {a.reverted ? (
                  <span className="shrink-0 rounded-full bg-slate-500/10 px-1.5 py-0.5 text-[10px] text-slate-500">{t('ai.pwReverted')}</span>
                ) : (
                  <span className="shrink-0 rounded-full bg-teal-500/10 px-1.5 py-0.5 text-[10px] text-teal-600">{t('ai.pwApplied')}</span>
                )}
                {!a.reverted && (
                  <button
                    type="button"
                    disabled={busy}
                    className="ml-auto flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] text-slate-500 hover:bg-slate-500/10 hover:text-slate-700 disabled:opacity-50"
                    onClick={() => void act(() => aiApi.revertAppliedWrite(a.id))}
                  >
                    <Undo2 className="h-3 w-3" />
                    {t('ai.pwRevert')}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
