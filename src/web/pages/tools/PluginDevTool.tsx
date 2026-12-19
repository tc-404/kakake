import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MarkdownContent } from '@/components/markdown-content';
import { ChevronRight, CopyPlus, ListTree, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n';
import { api } from '@/lib/api';
import { CodeFileBlock } from '@/pages/tools/plugin-dev/CodeFileBlock';
import { PluginDevIcon } from '@/pages/tools/plugin-dev/PluginDevIcon';
import { errText } from '@/lib/server-error';
import { useToolHeaderActions } from '@/pages/tools/tool-header-actions';

type Track = {
  id: string;
  label: string;
  cardTitle: string;
  cardSubtitle: string;
  cardDescription: string;
  dir: string;
  guide: string;
  guideMarkdown: string;
  canReplicate?: boolean;
  files: Array<{
    path: string;
    title: string;
    downloadName: string;
    language: string;
    content: string;
    heading?: string;
  }>;
};

type Payload = {
  introMarkdown: string;
  introCard: { title: string; subtitle: string; description: string };
  tracks: Track[];
};

type DocEntry = {
  id: string;
  title: string;
  subtitle: string;
  description: string;
};

/** 首屏卡片与详情页共用同一份 id：intro / <track.id>；写进 URL hash 以便直达与后退 */
const HASH_PREFIX = '#doc=';
const INTRO_ID = 'intro';

type TocItem = { id: string; text: string; level: number };

function readHashDocId(): string {
  if (typeof window === 'undefined') return '';
  const m = /^#doc=([A-Za-z0-9_-]+)$/.exec(window.location.hash);
  return m ? m[1] : '';
}

export default function PluginDevTool() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [data, setData] = useState<Payload | null>(null);
  const [openId, setOpenId] = useState<string>(() => readHashDocId());
  const [toc, setToc] = useState<TocItem[]>([]);
  const [replicating, setReplicating] = useState(false);
  const articleRef = useRef<HTMLElement>(null);
  const t = useT();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError('');
      try {
        const res = await api.tutorials.pluginDev();
        if (cancelled) return;
        setData(res.data);
      } catch (e: unknown) {
        if (cancelled) return;
        setError(errText(e) || t('tools.tutorialLoadFailed'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 浏览器前进 / 后退时跟随 hash 切换文档
  useEffect(() => {
    const sync = () => setOpenId(readHashDocId());
    window.addEventListener('hashchange', sync);
    window.addEventListener('popstate', sync);
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener('popstate', sync);
    };
  }, []);

  const openDoc = useCallback((id: string) => {
    if (readHashDocId() === id) {
      setOpenId(id);
      return;
    }
    // 赋值 hash 会推入一条历史记录：浏览器「后退」能回到文档目录
    window.location.hash = `${HASH_PREFIX.slice(1)}${id}`;
    setOpenId(id);
  }, []);

  // 打开 / 切换 / 返回文档时把内容区拉回顶部；否则会沿用上一个视图的滚动位置，
  // 打开新文档直接停在中间甚至末尾。
  useLayoutEffect(() => {
    const scroller = document.querySelector<HTMLElement>('[data-kk-page-scroll]');
    if (scroller) {
      scroller.scrollTop = 0;
    } else {
      window.scrollTo(0, 0);
    }
  }, [openId, loading]);

  const entries = useMemo<DocEntry[]>(() => {
    if (!data) return [];
    const intro: DocEntry = {
      id: INTRO_ID,
      title: data.introCard?.title || t('tools.docOverview'),
      subtitle: data.introCard?.subtitle || t('tools.docPreface'),
      description: data.introCard?.description || '',
    };
    return [
      intro,
      ...data.tracks.map((track) => ({
        id: track.id,
        title: track.cardTitle || track.label || track.id,
        subtitle: track.cardSubtitle || track.label || '',
        description: track.cardDescription || '',
      })),
    ];
  }, [data]);

  const current = useMemo(() => entries.find((e) => e.id === openId) || null, [entries, openId]);
  const currentTrack = useMemo(
    () => (current && current.id !== INTRO_ID ? data?.tracks.find((t) => t.id === current.id) || null : null),
    [current, data],
  );

  // 从渲染后的正文标题生成页内目录；打开另一篇文档时随之重建
  useEffect(() => {
    const root = articleRef.current;
    if (!root) {
      setToc([]);
      return;
    }
    const items = Array.from(root.querySelectorAll<HTMLElement>('h2, h3'))
      .filter((el) => !!el.id)
      .map((el) => ({
        id: el.id,
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        level: Number(el.tagName.slice(1)),
      }))
      .filter((item) => item.text);
    setToc(items);
  }, [current, data]);

  const jumpToHeading = useCallback((id: string) => {
    const el = articleRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const handleReplicate = useCallback(async () => {
    if (!currentTrack?.canReplicate || replicating) return;
    setReplicating(true);
    try {
      const res = await api.tutorials.replicatePluginDev(currentTrack.id);
      if (res.code !== 0) {
        throw new Error(res.message || t('tools.replicateFailed'));
      }
      toast.success(t('tools.replicateSuccess', { id: res.data.pluginId }));
    } catch (e: unknown) {
      toast.error(errText(e) || t('tools.replicateFailed'));
    } finally {
      setReplicating(false);
    }
  }, [currentTrack, replicating, t]);

  const replicateAction = currentTrack?.canReplicate ? (
    <button
      type="button"
      onClick={() => void handleReplicate()}
      disabled={replicating}
      title={t('tools.replicateBtn')}
      aria-label={t('tools.replicateBtn')}
      data-tour="tool-replicate"
      className={cn(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-teal-700 transition',
        'bg-white/45 hover:bg-white/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40',
        replicating && 'cursor-wait opacity-70',
      )}
    >
      {replicating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CopyPlus className="h-3.5 w-3.5" />}
      {t('tools.replicateBtn')}
    </button>
  ) : null;
  useToolHeaderActions(replicateAction, [currentTrack, replicating, handleReplicate, t]);

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center py-16 text-slate-500">
        <Loader2 className="h-6 w-6 animate-spin" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="kk-glass rounded-2xl px-4 py-6 text-sm text-rose-700">
        {error || t('tools.tutorialNotFound')}
      </div>
    );
  }

  // ==================== 首屏：选一份文档 ====================
  if (!current) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-4 pb-4">
        <div className="kk-glass rounded-2xl px-4 py-3.5 sm:px-5">
          <h2 className="text-base font-semibold text-slate-800">{t('tools.pluginDevTitle')}</h2>
          <p className="mt-1 text-sm leading-relaxed text-slate-500">
            {t('tools.pluginDevIntro', { count: entries.length })}
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {entries.map((entry) => (
            <button
              key={entry.id}
              type="button"
              onClick={() => openDoc(entry.id)}
              title={entry.title}
              className={cn(
                'kk-glass kk-glass-interactive group flex w-full items-start gap-3 rounded-2xl border border-white/40 p-3.5 text-left',
                'hover:border-teal-400/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40',
              )}
            >
              <PluginDevIcon trackId={entry.id} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold leading-snug text-slate-800">
                  {entry.title}
                </span>
                {entry.subtitle ? (
                  <span className="mt-0.5 block truncate text-xs text-slate-500">{entry.subtitle}</span>
                ) : null}
                {entry.description ? (
                  <span className="mt-1.5 line-clamp-2 block text-[13px] leading-relaxed text-slate-500">
                    {entry.description}
                  </span>
                ) : null}
              </span>
              <ChevronRight className="mt-3 h-4 w-4 shrink-0 text-slate-400 transition group-hover:translate-x-0.5 group-hover:text-teal-600" />
            </button>
          ))}
        </div>
      </div>
    );
  }

  // ==================== 详情：总览 / 某一条轨 ====================
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 pb-4">
      <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_220px]">
        <div className="flex min-w-0 flex-col gap-4">
          <article ref={articleRef} className="kk-glass rounded-2xl px-4 py-4 text-slate-800 sm:px-5 sm:py-5">
            <MarkdownContent markdown={currentTrack ? currentTrack.guideMarkdown : data.introMarkdown} />
          </article>

          {currentTrack?.files.length ? (
            <div className="flex flex-col gap-4">
              {currentTrack.files.map((f) => (
                <div key={f.path} className="flex flex-col gap-2">
                  {f.heading ? (
                    <h3 className="px-1 text-sm font-semibold text-slate-800 sm:text-base">{f.heading}</h3>
                  ) : null}
                  <CodeFileBlock
                    title={f.title}
                    downloadName={f.downloadName}
                    language={f.language}
                    content={f.content}
                  />
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {toc.length > 1 ? (
          <aside className="hidden xl:block">
            <nav className="kk-glass sticky top-12 max-h-[calc(100dvh-9rem)] overflow-y-auto rounded-2xl p-2.5 no-scrollbar">
              <div className="mb-1.5 flex items-center gap-1.5 px-2 py-1 text-xs font-semibold text-slate-600">
                <ListTree className="h-3.5 w-3.5" />
                {t('tools.docToc')}
              </div>
              <div className="flex flex-col gap-0.5">
                {toc.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => jumpToHeading(item.id)}
                    title={item.text}
                    className={cn(
                      'truncate rounded-lg px-2 py-1 text-left text-xs leading-relaxed text-slate-600 transition hover:bg-white/60 hover:text-teal-700',
                      item.level === 3 && 'pl-4 text-[11px] text-slate-500',
                    )}
                  >
                    {item.text}
                  </button>
                ))}
              </div>
            </nav>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
