import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { MarkdownContent } from '@/components/markdown-content';
import { ArrowDown, ChevronsDown, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, setStoredToken } from '@/lib/api';
import { loadAnnouncementMarkdown } from '@/lib/load-announcement';
import { ANNOUNCEMENT_FALLBACK } from '@/lib/announcement-fallback';
import type { AnnouncementSource } from '@/lib/announcement';
import { resolvePostLoginTarget, SETUP_PASSWORD_ROUTE } from '@/lib/post-login';
import { clearAuthGateCache } from '@/components/auth-guard';
import { AmbientVideo } from '@/components/ambient-video';
import { BackgroundPresetLayer } from '@/components/background-preset-layer';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { errText } from '@/lib/server-error';

const ANDROID_NO_LOGIN = import.meta.env.VITE_KAKAKE_ANDROID_NO_LOGIN === true;

type Phase = 'boot' | 'ready' | 'leaving';

/** 底部药丸 + 安全区预留，供正文滚动留白 */
const FOOTER_H = 96;

export default function AnnouncementPage() {
  const t = useT();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  /**
   * 查看模式：设置 → 环境与帮助 → 用户协议点进来时带 ?view=1。
   * 只展示，不走同意门禁、不重定向；底部按钮换成「返回设置」。
   * source=local 用打包内置的协议正文，source=remote 走 GitHub（可带 mirror，兼容旧参数名）。
   */
  const viewMode = searchParams.get('view') === '1';
  const viewSource: 'local' | 'remote' = searchParams.get('source') === 'remote' ? 'remote' : 'local';
  const viewMirror = searchParams.get('mirror') || '';
  const scrollRef = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>('boot');
  const [markdown, setMarkdown] = useState('');
  const [source, setSource] = useState<AnnouncementSource>('github');
  const [progress, setProgress] = useState(0);
  const [canAgree, setCanAgree] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const run = async () => {
      // ── 查看模式：不碰登录/协议门禁，直接按参数取正文 ──
      if (viewMode) {
        if (viewSource === 'local') {
          setMarkdown(ANNOUNCEMENT_FALLBACK);
          setSource('fallback');
          setPhase('ready');
          return;
        }
        try {
          // 远程查看固定走 GitHub 源；mirror 只决定是否套加速前缀
          const remote = await api.announcement(undefined, viewMirror || 'github');
          if (cancelled) return;
          setMarkdown(remote.markdown);
          setSource(remote.source);
        } catch {
          if (cancelled) return;
          // 远程失败不空屏：落回本地内置协议，并明确告诉用户
          setMarkdown(ANNOUNCEMENT_FALLBACK);
          setSource('fallback');
          toast.error(t('announcement.remoteFailed'));
        }
        if (!cancelled) setPhase('ready');
        return;
      }

      try {
        if (!ANDROID_NO_LOGIN) {
          const s = await api.authState();
          if (cancelled) return;
          if (!s.authed) {
            navigate('/login', { replace: true });
            return;
          }
        }

        const agreement = await api.agreementState();
        if (cancelled) return;
        if (agreement.agreed) {
          if (ANDROID_NO_LOGIN) {
            navigate('/', { replace: true });
            return;
          }
          const target = await resolvePostLoginTarget();
          if (cancelled) return;
          navigate(target === '/announcement' ? '/' : target, { replace: true });
          return;
        }

        const payload = await loadAnnouncementMarkdown();
        if (cancelled) return;
        setMarkdown(payload.markdown);
        setSource(payload.source);
        setPhase('ready');
      } catch {
        if (!cancelled) navigate(ANDROID_NO_LOGIN ? '/' : '/login', { replace: true });
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [navigate, viewMode, viewSource, viewMirror, t]);

  const recomputeScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const { scrollTop, clientHeight, scrollHeight } = el;
    const max = scrollHeight - clientHeight;
    if (max <= 8) {
      setProgress(100);
      setCanAgree(true);
      return;
    }
    const atBottom = scrollTop + clientHeight >= scrollHeight - 4;
    const ratio = Math.min(1, Math.max(0, scrollTop / max));
    const pct = atBottom ? 100 : Math.min(99, Math.round(ratio * 100));
    // 阅读进度只增不减：回滑不回退百分比
    setProgress((prev) => Math.max(prev, pct));
    if (atBottom || pct >= 100) setCanAgree(true);
  }, []);

  useEffect(() => {
    if (phase !== 'ready') return;
    const id = window.requestAnimationFrame(() => recomputeScroll());
    const onResize = () => recomputeScroll();
    window.addEventListener('resize', onResize);
    return () => {
      window.cancelAnimationFrame(id);
      window.removeEventListener('resize', onResize);
    };
  }, [phase, markdown, recomputeScroll]);

  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  const onAgree = async () => {
    if (!canAgree || busy) return;
    setBusy(true);
    try {
      await api.agreementAgree();
      clearAuthGateCache();
      setPhase('leaving');
      if (ANDROID_NO_LOGIN) {
        navigate('/', { replace: true });
        return;
      }
      const target = await resolvePostLoginTarget();
      const next = target === '/announcement' ? '/' : target;
      if (next === SETUP_PASSWORD_ROUTE) {
        toast.success(t('announcement.agreed'), { description: t('announcement.setPassword'), duration: 1800 });
      } else {
        toast.success(t('announcement.agreed'), { description: t('announcement.entering'), duration: 1800 });
      }
      navigate(next, { replace: true });
    } catch (e) {
      toast.error(errText(e));
      setBusy(false);
    }
  };

  const onRefuse = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.logout();
    } catch {
      /* ignore */
    }
    setStoredToken('');
    if (ANDROID_NO_LOGIN) {
      navigate('/', { replace: true });
      return;
    }
    toast.message(t('announcement.refused'), { description: t('announcement.backToLogin') });
    navigate('/login', { replace: true });
  };

  if (phase === 'boot' || phase === 'leaving') {
    return (
      <div className="kk-ambient flex h-[100dvh] flex-col items-center justify-center gap-3">
        <AmbientVideo />
        <BackgroundPresetLayer />
        <Loader2 className="h-8 w-8 animate-spin text-teal-600" />
        <p className="text-sm text-slate-400">
          {phase === 'leaving' ? t('announcement.entering') : t('announcement.loading')}
        </p>
      </div>
    );
  }

  const progressLabel =
    progress >= 100
      ? t('announcement.readDone')
      : t('announcement.reading', { progress });

  return (
    <div className="kk-ambient relative flex h-[100dvh] flex-col">
      <AmbientVideo />
      <BackgroundPresetLayer />
      {/* 顶部固定栏：紧凑标题 + 进度 */}
      <header className="kk-glass-nav sticky top-0 z-30 mx-3 mt-[max(0.5rem,var(--safe-top))] shrink-0 rounded-2xl sm:mx-4">
        <div className="mx-auto w-full max-w-3xl px-3.5 py-2.5 sm:px-4 sm:py-3">
          <div className="flex items-baseline justify-between gap-3">
            <h1 className="text-base font-bold tracking-tight text-slate-800 sm:text-lg">
              {viewMode ? t('announcement.viewTitle') : t('announcement.title')}
            </h1>
            <p
              className={cn(
                'shrink-0 text-[11px] tabular-nums',
                progress >= 100 ? 'font-medium text-teal-700' : 'text-slate-400',
              )}
            >
              {progressLabel}
            </p>
          </div>
            <p className="mt-0.5 text-[11px] leading-snug text-slate-500">
              {viewMode
                ? (viewSource === 'local'
                    ? t('announcement.viewLocal')
                    : t('announcement.viewRemote'))
                : t('announcement.readToBottom')}
              {!viewMode && source === 'fallback' ? ` · ${t('announcement.fallbackNote')}` : ''}
            </p>
          <div className="mt-2 flex items-center gap-2.5">
            <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-white/20">
              <div
                className="h-full rounded-full bg-gradient-to-r from-teal-400 to-teal-500 transition-[width] duration-150 ease-out"
                style={{ width: `${progress}%` }}
              />
            </div>
            <span className="w-8 shrink-0 tabular-nums text-right text-[11px] font-medium text-teal-700">
              {progress}%
            </span>
          </div>
        </div>
      </header>

      {/* 仅正文卡片可滚动（隐藏滚动条，保留滑动） */}
      <div
        ref={scrollRef}
        onScroll={recomputeScroll}
        className="no-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-3 sm:px-6 sm:pt-4"
        style={{ paddingBottom: FOOTER_H + 28 }}
      >
        <div className="mx-auto w-full max-w-3xl">
          <article
            className={cn(
              'relative overflow-hidden rounded-3xl p-6 text-slate-800 sm:p-8 md:p-10',
              'border border-white/50 bg-white/20 shadow-[var(--glass-shadow)]',
              'backdrop-blur-xl',
            )}
          >
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 h-16 rounded-t-3xl bg-gradient-to-b from-white/40 to-transparent"
            />
            <div className="relative">
              <MarkdownContent markdown={markdown} />
            </div>
          </article>
        </div>
      </div>

      {!canAgree && !viewMode ? (
        <button
          type="button"
          onClick={jumpToBottom}
          className={cn(
            'absolute z-20 flex items-center gap-2 rounded-full px-4 py-2 text-xs font-medium text-slate-700',
            'border border-white/40 bg-white/20 shadow-md backdrop-blur-sm',
            'transition-all hover:-translate-y-1 hover:bg-white/40 active:scale-95',
          )}
          style={{ right: 16, bottom: FOOTER_H + 12 }}
        >
          {progress < 40 ? (
            <>
              <ArrowDown className="h-3.5 w-3.5 animate-bounce" />
              {t('announcement.scrollDown')}
            </>
          ) : (
            <>
              <ChevronsDown className="h-3.5 w-3.5" />
              {t('announcement.jumpBottom')}
            </>
          )}
        </button>
      ) : null}

      {/* 底部居中玻璃药丸：安全区用 bottom 抬起，勿垫进容器以免撑高 */}
      <div
        className={cn(
          'fixed left-1/2 z-50 flex w-max max-w-[calc(100vw-1.5rem)] shrink-0 -translate-x-1/2 items-center justify-center gap-3 p-3 sm:gap-4',
          'rounded-2xl kk-glass-2 shadow-2xl ',
          'transition-opacity duration-300',
          !canAgree && 'opacity-90',
        )}
        style={{ bottom: 'max(1.5rem, env(safe-area-inset-bottom, 0px))' }}
      >
        {viewMode ? (
          // 查看模式没有同意/拒绝语义，只给一个回设置页的出口
          <button
            type="button"
            onClick={() => navigate('/settings')}
            className={cn(
              'inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl px-6 text-sm font-semibold sm:px-8',
              'border border-white/30 bg-gradient-to-r from-teal-500 to-teal-600 text-white',
              'shadow-lg transition-all hover:-translate-y-0.5 hover:shadow-xl active:scale-[0.96]',
            )}
          >
            {t('announcement.viewBack')}
          </button>
        ) : (
          <>
        <button
          type="button"
          disabled={busy}
          onClick={() => void onRefuse()}
          className={cn(
            'h-10 shrink-0 rounded-xl border border-white/30 bg-transparent px-5 text-sm font-medium text-slate-700 sm:px-6',
            'transition-all hover:bg-white/30 active:scale-[0.98] disabled:opacity-50',
          )}
        >
          {t('announcement.refuse')}
        </button>
        <button
          type="button"
          disabled={!canAgree || busy}
          onClick={() => void onAgree()}
          title={canAgree ? t('announcement.agreeTitle') : t('announcement.scrollFirst')}
          className={cn(
            'inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-xl px-6 text-sm font-semibold transition-all duration-300 sm:px-8',
            canAgree
              ? cn(
                  'kk-agree-unlock border border-white/30 text-white',
                  'bg-gradient-to-r from-teal-500 to-teal-600',
                  'shadow-lg kk-glow hover:-translate-y-0.5 hover:shadow-xl active:scale-[0.96]',
                )
              : 'pointer-events-none cursor-not-allowed border border-white/20 bg-white/15 text-slate-500 opacity-50',
          )}
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          {t('announcement.agree')}
        </button>
          </>
        )}
      </div>
    </div>
  );
}
