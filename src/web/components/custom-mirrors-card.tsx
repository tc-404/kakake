import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ChevronDown, Globe, Loader2, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, type CustomMirrorItem, type UpdateMirrorView } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { DashboardWidget } from '@/components/dashboard-widget';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  getSelectedMirror,
  setSelectedMirror,
  resolveCardSelectedMirror,
  notifyMirrorsChanged,
  subscribeSelectedMirror,
  subscribeMirrorsChanged,
} from '@/lib/update-mirror';

/**
 * 自定义镜像源卡片：独占一行挂在「环境与帮助」分区。
 * 只管理用户新增的镜像源，内置源只读展示不可编辑；
 * 列表含内置 + 自定义，选择与更新中心悬浮窗共用同一份状态（localStorage + 订阅）。
 * 默认折叠且折叠状态持久化；展开后全量平铺，不出现内部滚动条。
 */
const COLLAPSED_KEY = 'kakake_custom_mirrors_collapsed';

function readExpanded(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeExpanded(expanded: boolean): void {
  try {
    localStorage.setItem(COLLAPSED_KEY, expanded ? '1' : '0');
  } catch {
    /* 隐私模式忽略 */
  }
}

export function CustomMirrorsCard() {
  const t = useT();
  const [expanded, setExpanded] = useState(readExpanded);
  const [mirrors, setMirrors] = useState<UpdateMirrorView[]>([]);
  const [customs, setCustoms] = useState<CustomMirrorItem[]>([]);
  const [activeMirrorId, setActiveMirrorId] = useState('');
  // 订阅共享选择态，悬浮窗点选后本卡片立刻跟着重渲染
  const [selected, setSelected] = useState(getSelectedMirror);
  const [prefix, setPrefix] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [state, custom] = await Promise.all([
        api.updateState(true),
        api.customMirrors.list(),
      ]);
      if (state.ok) {
        setMirrors(state.mirrors || []);
        setActiveMirrorId(state.activeMirrorId || '');
      }
      if (custom.ok) setCustoms(custom.mirrors || []);
    } catch {
      /* 加载失败保留空列表，不阻塞设置页 */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => subscribeSelectedMirror(setSelected), []);
  useEffect(() => subscribeMirrorsChanged(() => { void load(); }), [load]);

  // 用户显式选择优先，不依赖异步 mirrors 列表是否刷新到位，避免频繁点选时被回退到自动镜像
  const effectiveSelected = useMemo(
    () => resolveCardSelectedMirror(selected, mirrors, activeMirrorId),
    [mirrors, activeMirrorId, selected],
  );

  const customIds = useMemo(() => new Set(customs.map((c) => c.id)), [customs]);
  const builtinMirrors = useMemo(() => mirrors.filter((m) => !customIds.has(m.id)), [mirrors, customIds]);

  const toggleExpanded = () => {
    setExpanded((v) => {
      writeExpanded(!v);
      return !v;
    });
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !prefix.trim()) return;
    setBusy(true);
    try {
      const r = await api.customMirrors.add(prefix);
      if (!r.ok) {
        toast.error(r.message || t('settings.customMirrorsInvalid'));
        return;
      }
      setPrefix('');
      setCustoms(r.mirrors || []);
      setExpanded(true);
      writeExpanded(true);
      notifyMirrorsChanged();
      await load();
      toast.success(t('settings.customMirrorsAdded'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.customMirrorsInvalid'));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await api.customMirrors.remove(id);
      if (!r.ok) {
        toast.error(r.message || t('settings.customMirrorsRemoveFailed'));
        return;
      }
      setCustoms(r.mirrors || []);
      // 删掉正在使用的自定义镜像时回退到「自动」，与悬浮窗保持同步
      if (getSelectedMirror() === id) setSelectedMirror('');
      notifyMirrorsChanged();
      await load();
      toast.success(t('settings.customMirrorsRemoved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('settings.customMirrorsRemoveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DashboardWidget id="settings.customMirrors" className="kk-stagger-item kk-stagger-slow-6 lg:col-span-2">
      <section data-tour="settings-custom-mirrors" className="kk-glass flex flex-col rounded-[1.25rem] p-5 sm:p-6">
        <header className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Globe className="h-5 w-5 shrink-0 text-teal-600" />
            <h2 className="min-w-0 truncate text-lg font-semibold tracking-tight text-slate-800">
              {t('settings.customMirrors')}
            </h2>
          </div>
          <span
            title={t('settings.customMirrorsLimit')}
            className="shrink-0 rounded-full bg-white/40 px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-slate-500"
          >
            {customs.length}/20
          </span>
        </header>
        <p className="mt-1 text-xs leading-relaxed text-slate-400">
          {t('settings.customMirrorsDesc')}
        </p>

        <div className="mt-4 border-t border-white/40 pt-3">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={toggleExpanded}
            className="flex w-full items-center gap-2 rounded-xl px-1 py-1.5 text-sm font-medium text-slate-600 transition-colors hover:text-slate-800"
          >
            <span className="flex-1 text-left">{t('settings.customMirrorsList')}</span>
            <span className="rounded-md bg-white/40 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-slate-500">
              {mirrors.length || '—'}
            </span>
            <ChevronDown
              className={cn('h-4 w-4 shrink-0 text-slate-400 transition-transform duration-200', expanded && 'rotate-180')}
            />
          </button>

          {expanded ? (
            <div className="mt-2 flex flex-col gap-1" role="listbox" aria-label={t('settings.customMirrorsList')}>
              {builtinMirrors.map((m) => {
                const active = m.id === effectiveSelected;
                return (
                  <div
                    key={m.id}
                    role="option"
                    tabIndex={0}
                    aria-selected={active}
                    onClick={() => setSelectedMirror(m.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedMirror(m.id);
                      }
                    }}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 transition-colors',
                      active ? 'bg-teal-500/15' : 'hover:bg-white/40',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                      <span
                        aria-hidden
                        className={cn(
                          'h-3.5 w-3.5 shrink-0 rounded-full border-2',
                          active ? 'border-teal-500 bg-teal-500' : 'border-slate-300',
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-700">
                        {m.label}
                        {active ? (
                          <span className="ml-1.5 text-[10px] font-normal text-teal-600">
                            {t('settings.customMirrorsCurrent')}
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 rounded-md bg-white/40 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
                        {t('settings.customMirrorsBuiltin')}
                      </span>
                    </div>
                  </div>
                );
              })}

              {customs.map((c) => {
                const active = c.id === effectiveSelected;
                return (
                  <div
                    key={c.id}
                    role="option"
                    tabIndex={0}
                    aria-selected={active}
                    onClick={() => setSelectedMirror(c.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedMirror(c.id);
                      }
                    }}
                    className={cn(
                      'flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 transition-colors',
                      active ? 'bg-teal-500/15' : 'hover:bg-white/40',
                    )}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                      <span
                        aria-hidden
                        className={cn(
                          'h-3.5 w-3.5 shrink-0 rounded-full border-2',
                          active ? 'border-teal-500 bg-teal-500' : 'border-slate-300',
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-700">
                        {c.label}
                        {active ? (
                          <span className="ml-1.5 text-[10px] font-normal text-teal-600">
                            {t('settings.customMirrorsCurrent')}
                          </span>
                        ) : null}
                      </span>
                      <span className="shrink-0 rounded-md bg-teal-500/10 px-1.5 py-0.5 text-[10px] font-medium text-teal-600">
                        {t('settings.customMirrorsCustom')}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`${t('settings.customMirrorsDelete')} ${c.label}`}
                      title={c.prefix}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRemove(c.id);
                      }}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}

              {customs.length === 0 ? (
                <p className="px-2.5 py-1.5 text-xs text-slate-400">
                  {t('settings.customMirrorsEmpty')}
                </p>
              ) : null}
            </div>
          ) : null}

          <form
            onSubmit={(e) => void handleAdd(e)}
            className={cn(
              'flex flex-col gap-2 sm:flex-row',
              expanded ? 'mt-4 border-t border-white/40 pt-4' : 'mt-3',
            )}
          >
            <Input
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
              placeholder={t('settings.customMirrorsPlaceholderPrefix')}
              aria-label={t('settings.customMirrorsPrefix')}
            />
            <Button
              type="submit"
              disabled={busy || !prefix.trim()}
              className="shrink-0 gap-1.5"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {t('settings.customMirrorsAdd')}
            </Button>
          </form>
        </div>
      </section>
    </DashboardWidget>
  );
}
