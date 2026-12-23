import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Plus, Trash2, RefreshCw, Save, Loader2, ListTree, LayoutPanelTop, ChevronRight, Sparkles,
  Images, Upload, Eye, Download, ZoomIn, ZoomOut, Maximize2, X,
} from 'lucide-react';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type {
  MenuItem, MenuItemType, MenuSubItem, PanelItem, PanelRecord, PanelScope,
  OpenPlatformMediaImage,
} from '@/lib/types';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { errText, resText } from '@/lib/server-error';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';

/**
 * 自定义菜单与指令面板配置。
 * 接口与字段完全按 https://bot.q.qq.com/wiki/develop/api-v2/server-inter/menu-panel/
 */

const MENU_TYPES: Array<{ value: MenuItemType; i18nKey: string }> = [
  { value: 'send_message', i18nKey: 'open-platform.interactive.menuSendMessage' },
  { value: 'link', i18nKey: 'open-platform.interactive.menuLink' },
  { value: 'switch', i18nKey: 'open-platform.interactive.menuSwitch' },
  { value: 'menu', i18nKey: 'open-platform.interactive.menuSubmenu' },
];

const SCOPES: Array<{ value: PanelScope; i18nKey: string }> = [
  { value: 'c2c', i18nKey: 'open-platform.interactive.scopeC2c' },
  { value: 'group', i18nKey: 'open-platform.interactive.scopeGroup' },
  { value: 'channel', i18nKey: 'open-platform.interactive.scopeChannel' },
  { value: 'dm', i18nKey: 'open-platform.interactive.scopeDm' },
];

const MENU_MAX = 10;
const SUB_MENU_MAX = 5;
const PANEL_ITEM_MAX = 20;
/** 自动建议：单条消息最多 3 条、每条最多 20 个汉字（官方 2026-12-18 规则） */
const SUGGEST_MAX = 3;
const SUGGEST_MAX_CHARS = 20;

/** 按 Unicode 码点计长（一个汉字 / emoji 记 1），与服务端校验一致 */
function charLen(s: string): number {
  return Array.from(s).length;
}

function blankMenuItem(type: MenuItemType = 'send_message'): MenuItem {
  const base: MenuItem = { name: '', type };
  if (type === 'send_message') base.send_message = '';
  if (type === 'link') base.link = '';
  if (type === 'switch') base.switch = { switch_id: '', default: false };
  if (type === 'menu') base.sub_menu_items = [];
  return base;
}

function blankPanelItem(type: 'command' | 'link' = 'command'): PanelItem {
  return type === 'link' ? { name: '', type, desc: '', link: '' } : { name: '', type, desc: '' };
}

function fieldRow(label: string, hint: string, children: React.ReactNode) {
  return (
    <label className="block">
      <span className="mb-1 flex items-center gap-1.5 text-[11px] text-slate-500">
        {label}
        <span className="text-slate-400">{hint}</span>
      </span>
      {children}
    </label>
  );
}

/* ------------------------------ 自定义菜单 ------------------------------ */

function MenuItemEditor({
  item,
  index,
  onChange,
  onRemove,
}: {
  item: MenuItem;
  index: number;
  onChange: (next: MenuItem) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const type = item.type ?? 'send_message';
  const subs = item.sub_menu_items ?? [];

  return (
    <div className="rounded-xl border border-white/30 bg-white/15 p-3">
      <div className="flex items-center gap-2">
        <span className="w-5 shrink-0 text-center text-[11px] tabular-nums text-slate-400">{index + 1}</span>
        <Input
          value={item.name ?? ''}
          onChange={(e) => onChange({ ...item, name: e.target.value })}
          placeholder={t('open-platform.interactive.phButtonName')}
          className="h-9 flex-1"
        />
        <Select
          value={type}
          onValueChange={(v) => onChange({ ...blankMenuItem(v as MenuItemType), name: item.name })}
        >
          <SelectTrigger className="h-9 w-32 shrink-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MENU_TYPES.map((m) => (
              <SelectItem key={m.value} value={m.value}>{t(m.i18nKey)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-9 w-9 shrink-0 text-slate-400 hover:text-rose-600"
          onClick={onRemove}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>

      <div className="mt-2.5 grid grid-cols-1 gap-2 pl-7 sm:grid-cols-2">
        {type === 'send_message' ? (
          <div className="sm:col-span-2">
            {fieldRow(
              t('open-platform.interactive.fSendContent'),
              t('open-platform.interactive.hFillInput'),
              (
                <Input
                  value={item.send_message ?? ''}
                  onChange={(e) => onChange({ ...item, send_message: e.target.value })}
                  placeholder="/help"
                  className="h-9"
                />
              ),
            )}
          </div>
        ) : null}

        {type === 'link' ? (
          <div className="sm:col-span-2">
            {fieldRow(
              t('open-platform.interactive.fLink'),
              t('open-platform.interactive.hHttpsRequired'),
              (
                <Input
                  value={item.link ?? ''}
                  onChange={(e) => onChange({ ...item, link: e.target.value })}
                  placeholder="https://example.com"
                  className="h-9"
                />
              ),
            )}
          </div>
        ) : null}

        {type === 'switch' ? (
          <>
            {fieldRow(
              t('open-platform.interactive.fSwitchId'),
              t('open-platform.interactive.hExtCallback'),
              (
                <Input
                  value={item.switch?.switch_id ?? ''}
                  onChange={(e) => onChange({ ...item, switch: { ...item.switch, switch_id: e.target.value } })}
                  placeholder="search"
                  className="h-9"
                />
              ),
            )}
            <div className="flex items-end gap-2 pb-1">
              <Switch
                id={`menu-switch-${index}`}
                checked={item.switch?.default === true}
                onCheckedChange={(v) => onChange({ ...item, switch: { ...item.switch, default: v } })}
              />
              <Label htmlFor={`menu-switch-${index}`} className="text-[11px] text-slate-500">{t('open-platform.interactive.defaultOn')}</Label>
            </div>
          </>
        ) : null}

        {type === 'menu' ? (
          <div className="sm:col-span-2">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[11px] text-slate-500">
                {t('open-platform.interactive.submenuLabel')}{' '}
                <span className="text-slate-400">{t('open-platform.interactive.submenuMax', { n: SUB_MENU_MAX })}</span>
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7"
                disabled={subs.length >= SUB_MENU_MAX}
                onClick={() => onChange({
                  ...item,
                  sub_menu_items: [...subs, { name: '', type: 'send_message', send_message: '' }],
                })}
              >
                <Plus className="h-3.5 w-3.5" /> {t('open-platform.interactive.subItem')}
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              {subs.map((sub, si) => (
                <SubMenuRow
                  key={si}
                  sub={sub}
                  onChange={(next) => onChange({
                    ...item,
                    sub_menu_items: subs.map((s, i) => (i === si ? next : s)),
                  })}
                  onRemove={() => onChange({
                    ...item,
                    sub_menu_items: subs.filter((_, i) => i !== si),
                  })}
                />
              ))}
              {subs.length === 0 ? (
                <p className="text-[11px] text-slate-400">{t('open-platform.interactive.noSubItems')}</p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function SubMenuRow({
  sub,
  onChange,
  onRemove,
}: {
  sub: MenuSubItem;
  onChange: (next: MenuSubItem) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const type = sub.type ?? 'send_message';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        value={sub.name ?? ''}
        onChange={(e) => onChange({ ...sub, name: e.target.value })}
        placeholder={t('open-platform.interactive.phSubItemName')}
        className="h-8 w-32"
      />
      <Select
        value={type}
        onValueChange={(v) => onChange({
          name: sub.name,
          type: v as 'send_message' | 'link',
          ...(v === 'link' ? { link: '' } : { send_message: '' }),
        })}
      >
        <SelectTrigger className="h-8 w-28">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="send_message">{t('open-platform.interactive.menuSendMessage')}</SelectItem>
          <SelectItem value="link">{t('open-platform.interactive.menuLink')}</SelectItem>
        </SelectContent>
      </Select>
      <Input
        value={type === 'link' ? (sub.link ?? '') : (sub.send_message ?? '')}
        onChange={(e) => onChange(
          type === 'link' ? { ...sub, link: e.target.value } : { ...sub, send_message: e.target.value },
        )}
        placeholder={type === 'link' ? 'https://…' : t('open-platform.interactive.phSendContent')}
        className="h-8 min-w-40 flex-1"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-8 w-8 text-slate-400 hover:text-rose-600"
        onClick={onRemove}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

function MenuSection({
  accountId,
  onDirtyChange,
}: {
  accountId: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useT();
  const [items, setItems] = useState<MenuItem[]>([]);
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.openPlatform.getMenu(accountId);
      if (!res.ok) {
        toast.error(resText(res) || t('open-platform.interactive.errGetMenu'));
        return;
      }
      setItems(res.items ?? []);
      setVersion(res.version ?? 0);
      setDirty(false);
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setLoading(false);
    }
  }, [accountId]);

  useEffect(() => { void load(); }, [load]);

  async function save() {
    if (items.some((i) => !String(i.name ?? '').trim())) {
      toast.error(t('open-platform.interactive.errMenuName'));
      return;
    }
    setSaving(true);
    try {
      const res = await api.openPlatform.putMenu(accountId, items);
      if (!res.ok) {
        toast.error(resText(res) || t('open-platform.interactive.errSave'));
        return;
      }
      setVersion(res.version ?? version);
      setDirty(false);
      toast.success(t('open-platform.interactive.menuSaved'));
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] leading-relaxed text-slate-500">
          {t('open-platform.interactive.menuMax', { n: MENU_MAX })}
          {version ? <span className="ml-1 text-slate-400">{t('open-platform.interactive.currentVersion', { version })}</span> : null}
          {dirty ? <span className="ml-1 text-amber-700">{t('open-platform.interactive.unsaved')}</span> : null}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={loading || saving} onClick={() => void load()}>
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} /> {t('open-platform.refetch')}
          </Button>
          <Button size="sm" disabled={loading || saving || !dirty} onClick={() => void save()}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} {t('open-platform.interactive.save')}
          </Button>
        </div>
      </div>

      {loading ? (
        <p className="py-4 text-center text-[11px] text-slate-400">{t('open-platform.loading')}</p>
      ) : (
        <>
          <div className="flex flex-col gap-2">
            {items.map((item, i) => (
              <MenuItemEditor
                key={i}
                item={item}
                index={i}
                onChange={(next) => {
                  setItems(items.map((x, xi) => (xi === i ? next : x)));
                  setDirty(true);
                }}
                onRemove={() => {
                  setItems(items.filter((_, xi) => xi !== i));
                  setDirty(true);
                }}
              />
            ))}
            {items.length === 0 ? (
              <p className="rounded-xl border border-white/30 bg-white/10 px-3 py-3 text-center text-[11px] text-slate-400">
                {t('open-platform.interactive.noMenu')}
              </p>
            ) : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={items.length >= MENU_MAX}
            onClick={() => { setItems([...items, blankMenuItem()]); setDirty(true); }}
          >
            <Plus className="h-4 w-4" /> {t('open-platform.interactive.addMenuItem')}
          </Button>
        </>
      )}
    </div>
  );
}

/* ------------------------------ 指令面板 ------------------------------ */

function PanelItemRow({
  item,
  onChange,
  onRemove,
}: {
  item: PanelItem;
  onChange: (next: PanelItem) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const type = item.type ?? 'command';
  return (
    <div className="rounded-xl border border-white/30 bg-white/15 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={item.name ?? ''}
          onChange={(e) => onChange({ ...item, name: e.target.value })}
          placeholder={t('open-platform.interactive.phElementName')}
          className="h-8 w-32"
        />
        <Select
          value={type}
          onValueChange={(v) => onChange({
            ...item,
            type: v as 'command' | 'link',
            ...(v === 'link' ? { link: '' } : {}),
          })}
        >
          <SelectTrigger className="h-8 w-28">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="command">{t('open-platform.interactive.itemCommand')}</SelectItem>
            <SelectItem value="link">{t('open-platform.interactive.menuLink')}</SelectItem>
          </SelectContent>
        </Select>
        <Input
          value={item.desc ?? ''}
          onChange={(e) => onChange({ ...item, desc: e.target.value })}
          placeholder={t('open-platform.interactive.phDescOptional')}
          className="h-8 min-w-32 flex-1"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 text-slate-400 hover:text-rose-600"
          onClick={onRemove}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-4 pl-1">
        {type === 'link' ? (
          <div className="flex-1">
            {fieldRow(
              t('open-platform.interactive.fLink'),
              t('open-platform.interactive.hOpenBrowser'),
              (
                <Input
                  value={item.link ?? ''}
                  onChange={(e) => onChange({ ...item, link: e.target.value })}
                  placeholder="https://example.com"
                  className="h-8"
                />
              ),
            )}
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <Switch
            id={`panel-admin-${String(item.name ?? '')}-${String(item.desc ?? '')}`}
            checked={item.only_admin === true}
            onCheckedChange={(v) => onChange({ ...item, only_admin: v })}
          />
          <Label
            htmlFor={`panel-admin-${String(item.name ?? '')}-${String(item.desc ?? '')}`}
            className="text-[11px] text-slate-500"
          >
            {t('open-platform.interactive.adminOnly')}
          </Label>
        </div>
      </div>
    </div>
  );
}

function PanelCard({
  accountId,
  record,
  onChanged,
  onDirtyChange,
}: {
  accountId: string;
  record: PanelRecord;
  onChanged: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<PanelItem[]>(record.panel?.items ?? []);
  const [remark, setRemark] = useState(record.panel?.remark ?? '');
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const panelId = String(record.panel_id ?? '');

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  async function save() {
    if (items.some((i) => !String(i.name ?? '').trim())) {
      toast.error(t('open-platform.interactive.errPanelName'));
      return;
    }
    setSaving(true);
    try {
      const res = await api.openPlatform.updatePanel(panelId, accountId, items, remark.trim() || undefined);
      if (!res.ok) { toast.error(resText(res) || t('open-platform.interactive.errSave')); return; }
      setDirty(false);
      toast.success(t('open-platform.interactive.panelUpdated'));
      onChanged();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    setRemoving(true);
    try {
      const res = await api.openPlatform.deletePanel(panelId, accountId);
      if (!res.ok) { toast.error(resText(res) || t('open-platform.interactive.errDelete')); return; }
      setDirty(false);
      toast.success(t('open-platform.interactive.panelDeleted'));
      onChanged();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div className="rounded-xl border border-white/30 bg-white/15 p-3">
      <button
        type="button"
        className="flex w-full items-center gap-2 text-left"
        onClick={() => setOpen(!open)}
      >
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-slate-700">{panelId}</span>
        <span className="shrink-0 rounded-full bg-slate-500/10 px-2 py-0.5 text-[10px] text-slate-600">
          {record.target_type === 'specific' ? t('open-platform.interactive.specific') : t('open-platform.interactive.global')}
        </span>
        <span className="shrink-0 text-[10px] text-slate-400">{t('open-platform.interactive.itemsCount', { count: items.length })}</span>
      </button>

      {open ? (
        <div className="mt-2.5 flex flex-col gap-2">
          {fieldRow(
            t('open-platform.interactive.fRemark'),
            t('open-platform.interactive.hDevOnly'),
            (
              <Input
                value={remark}
                onChange={(e) => { setRemark(e.target.value); setDirty(true); }}
                placeholder={t('open-platform.interactive.phPanelUsage')}
                className="h-8"
              />
            ),
          )}
          <div className="flex flex-col gap-2">
            {items.map((item, i) => (
              <PanelItemRow
                key={i}
                item={item}
                onChange={(next) => { setItems(items.map((x, xi) => (xi === i ? next : x))); setDirty(true); }}
                onRemove={() => { setItems(items.filter((_, xi) => xi !== i)); setDirty(true); }}
              />
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="h-8"
                disabled={items.length >= PANEL_ITEM_MAX}
                onClick={() => { setItems([...items, blankPanelItem()]); setDirty(true); }}
              >
                <Plus className="h-3.5 w-3.5" /> {t('open-platform.interactive.element')}
              </Button>
            <div className="ml-auto flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-rose-600 hover:bg-rose-500/10"
                disabled={removing}
                onClick={() => void remove()}
              >
                {removing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />} {t('open-platform.deleteBtn')}
              </Button>
              <Button size="sm" className="h-8" disabled={saving} onClick={() => void save()}>
                {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} {t('open-platform.interactive.save')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function PanelSection({
  accountId,
  onDirtyChange,
}: {
  accountId: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useT();
  const [scope, setScope] = useState<PanelScope>('c2c');
  const [records, setRecords] = useState<PanelRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const [targetType, setTargetType] = useState<'all' | 'specific'>('all');
  const [openids, setOpenids] = useState('');
  const [items, setItems] = useState<PanelItem[]>([]);
  const [remark, setRemark] = useState('');
  const [creating, setCreating] = useState(false);
  /** 「新建面板」草稿是否有未保存修改 */
  const [draftDirty, setDraftDirty] = useState(false);
  /** 已展开面板卡片各自的未保存状态：panelId -> dirty */
  const [dirtyCards, setDirtyCards] = useState<Record<string, boolean>>({});
  // 只统计当前列表里仍存在的面板：已删除 / 已随场景切换移除的卡片不参与未保存判定
  const livePanelIds = new Set(records.map((r) => String(r.panel_id ?? '')));
  const anyDirty = draftDirty
    || Object.entries(dirtyCards).some(([pid, d]) => d && livePanelIds.has(pid));

  useEffect(() => { onDirtyChange?.(anyDirty); }, [anyDirty, onDirtyChange]);

  const specificAllowed = scope === 'c2c' || scope === 'group';

  /** 切换生效场景：停掉旧场景的新建草稿与卡片脏状态，避免把单聊草稿带进群聊 */
  function changeScope(next: PanelScope) {
    if (next === scope) return;
    setScope(next);
    setTargetType('all');
    setOpenids('');
    setItems([]);
    setRemark('');
    setDraftDirty(false);
    setDirtyCards({});
  }

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.openPlatform.getPanels(accountId, scope);
      if (!res.ok) {
        toast.error(resText(res) || t('open-platform.interactive.errGetPanel'));
        return;
      }
      setRecords(res.records ?? []);
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setLoading(false);
    }
  }, [accountId, scope]);

  useEffect(() => { void load(); }, [load]);

  const effectiveTarget = specificAllowed ? targetType : 'all';

  async function create() {
    if (items.length === 0) { toast.error(t('open-platform.interactive.errAtLeastOne')); return; }
    if (items.some((i) => !String(i.name ?? '').trim())) { toast.error(t('open-platform.interactive.errPanelName')); return; }
    const list = openids.split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean);
    if (effectiveTarget === 'specific' && list.length > 20) {
      toast.error(t('open-platform.interactive.errOpenidMax'));
      return;
    }
    setCreating(true);
    try {
      const res = await api.openPlatform.createPanel({
        id: accountId,
        scope,
        targetType: effectiveTarget,
        ...(effectiveTarget === 'specific' && scope === 'c2c' ? { userOpenids: list } : {}),
        ...(effectiveTarget === 'specific' && scope === 'group' ? { groupOpenids: list } : {}),
        items,
        ...(remark.trim() ? { remark: remark.trim() } : {}),
      });
      if (!res.ok) { toast.error(resText(res) || t('open-platform.interactive.errCreate')); return; }
      toast.success(t('open-platform.interactive.panelCreated'));
      setItems([]);
      setOpenids('');
      setRemark('');
      setTargetType('all');
      setDraftDirty(false);
      await load();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-slate-500">{t('open-platform.interactive.effectiveScope')}</span>
          <Select value={scope} onValueChange={(v) => changeScope(v as PanelScope)}>
            <SelectTrigger className="h-8 w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SCOPES.map((s) => (
                <SelectItem key={s.value} value={s.value}>{t(s.i18nKey)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button variant="outline" size="sm" disabled={loading} onClick={() => void load()}>
          <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} /> {t('open-platform.refetch')}
        </Button>
      </div>

      {loading ? (
        <p className="py-4 text-center text-[11px] text-slate-400">{t('open-platform.loading')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {records.map((r) => {
            const panelKey = String(r.panel_id ?? '');
            return (
              <PanelCard
                key={panelKey}
                accountId={accountId}
                record={r}
                onChanged={() => void load()}
                onDirtyChange={(d) => setDirtyCards((prev) => (prev[panelKey] === d ? prev : { ...prev, [panelKey]: d }))}
              />
            );
          })}
          {records.length === 0 ? (
            <p className="rounded-xl border border-white/30 bg-white/10 px-3 py-3 text-center text-[11px] text-slate-400">
              {t('open-platform.interactive.noPanelInScope')}
            </p>
          ) : null}
        </div>
      )}

      <div className="rounded-xl border border-white/30 bg-white/10 p-3">
        <p className="mb-2 text-[11px] font-medium text-slate-600">{t('open-platform.interactive.newPanel')}</p>
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-slate-500">{t('open-platform.interactive.scope')}</span>
            <Select
              value={effectiveTarget}
              onValueChange={(v) => { setTargetType(v as 'all' | 'specific'); setDraftDirty(true); }}
              disabled={!specificAllowed}
            >
              <SelectTrigger className="h-8 w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('open-platform.interactive.global')}</SelectItem>
                <SelectItem value="specific">{t('open-platform.interactive.specific')}</SelectItem>
              </SelectContent>
            </Select>
            {!specificAllowed ? (
              <span className="text-[10px] text-slate-400">{t('open-platform.interactive.onlyGlobalNote')}</span>
            ) : null}
          </div>

          {specificAllowed && targetType === 'specific' ? (
            <div>
              {fieldRow(
                scope === 'group' ? t('open-platform.interactive.fGroupOpenid') : t('open-platform.interactive.fUserOpenid'),
                t('open-platform.interactive.hCommaSeparated'),
                (
                  <Input
                    value={openids}
                    onChange={(e) => { setOpenids(e.target.value); setDraftDirty(true); }}
                    placeholder="openid1, openid2"
                    className="h-8"
                  />
                ),
              )}
            </div>
          ) : null}

          {fieldRow(
            t('open-platform.interactive.fRemark'),
            t('open-platform.interactive.hDevOnlyOpt'),
            (
              <Input
                value={remark}
                onChange={(e) => { setRemark(e.target.value); setDraftDirty(true); }}
                placeholder={t('open-platform.interactive.phPanelUsage')}
                className="h-8"
              />
            ),
          )}

          <div className="flex flex-col gap-2">
            {items.map((item, i) => (
              <PanelItemRow
                key={i}
                item={item}
                onChange={(next) => { setItems(items.map((x, xi) => (xi === i ? next : x))); setDraftDirty(true); }}
                onRemove={() => { setItems(items.filter((_, xi) => xi !== i)); setDraftDirty(true); }}
              />
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={items.length >= PANEL_ITEM_MAX}
              onClick={() => { setItems([...items, blankPanelItem()]); setDraftDirty(true); }}
            >
              <Plus className="h-3.5 w-3.5" /> {t('open-platform.interactive.element')}
            </Button>
            <Button size="sm" className="ml-auto h-8" disabled={creating} onClick={() => void create()}>
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />} {t('open-platform.interactive.create')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------ 自动建议 ------------------------------ */

function SuggestSection({
  accountId,
  onDirtyChange,
}: {
  accountId: string;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const t = useT();
  const [prompts, setPrompts] = useState<string[]>(['']);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.openPlatform.getSuggest(accountId);
      if (!res.ok) {
        toast.error(resText(res) || t('open-platform.interactive.errGetSuggest'));
        return;
      }
      const list = (res.prompts ?? []).slice(0, SUGGEST_MAX);
      setPrompts(list.length ? list : ['']);
      setDirty(false);
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setLoading(false);
    }
  }, [accountId]);

  useEffect(() => { void load(); }, [load]);

  function update(i: number, value: string) {
    const clipped = Array.from(value).slice(0, SUGGEST_MAX_CHARS).join('');
    setPrompts((prev) => prev.map((p, idx) => (idx === i ? clipped : p)));
    setDirty(true);
  }

  function remove(i: number) {
    setPrompts((prev) => {
      const next = prev.filter((_, idx) => idx !== i);
      return next.length ? next : [''];
    });
    setDirty(true);
  }

  async function save() {
    const cleaned = prompts.map((s) => s.trim()).filter(Boolean);
    if (cleaned.some((s) => charLen(s) > SUGGEST_MAX_CHARS)) {
      toast.error(t('open-platform.interactive.errSuggestLen'));
      return;
    }
    if (new Set(cleaned).size !== cleaned.length) {
      toast.error(t('open-platform.interactive.errSuggestDup'));
      return;
    }
    setSaving(true);
    try {
      const res = await api.openPlatform.putSuggest(accountId, cleaned);
      if (!res.ok) {
        toast.error(resText(res) || t('open-platform.interactive.errSave'));
        return;
      }
      const saved = res.prompts ?? cleaned;
      setPrompts(saved.length ? saved : ['']);
      setDirty(false);
      toast.success(t('open-platform.interactive.suggestSaved'));
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] leading-relaxed text-slate-500">
          {t('open-platform.interactive.suggestHint')}
          {dirty ? <span className="ml-1 text-amber-700">{t('open-platform.interactive.unsaved')}</span> : null}
        </p>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" disabled={loading || saving} onClick={() => void load()}>
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} /> {t('open-platform.refetch')}
          </Button>
          <Button size="sm" disabled={loading || saving || !dirty} onClick={() => void save()}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} {t('open-platform.interactive.save')}
          </Button>
        </div>
      </div>

      {loading ? (
        <p className="py-4 text-center text-[11px] text-slate-400">{t('open-platform.loading')}</p>
      ) : (
        <div className="flex flex-col gap-2">
          {prompts.map((value, i) => (
            <div key={i} className="flex items-center gap-2 rounded-xl border border-white/30 bg-white/15 px-3 py-2">
              <span className="w-4 shrink-0 text-center text-[11px] tabular-nums text-slate-400">{i + 1}</span>
              <Input
                value={value}
                onChange={(e) => update(i, e.target.value)}
                placeholder={t('open-platform.interactive.suggestPlaceholder')}
                className="h-8 flex-1"
              />
              <span className={cn(
                'w-9 shrink-0 text-right text-[10px] tabular-nums',
                charLen(value) >= SUGGEST_MAX_CHARS ? 'text-amber-700' : 'text-slate-400',
              )}>
                {charLen(value)}/{SUGGEST_MAX_CHARS}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0 text-slate-400 hover:text-rose-600"
                onClick={() => remove(i)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
          <Button
            variant="outline"
            size="sm"
            className="self-start"
            disabled={prompts.length >= SUGGEST_MAX}
            onClick={() => { setPrompts([...prompts, '']); setDirty(true); }}
          >
            <Plus className="h-4 w-4" /> {t('open-platform.interactive.suggestAdd')}
          </Button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------ 素材库额度 ------------------------------ */

const MEDIA_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp';
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
const MEDIA_QUOTA_FALLBACK = 100;
const MEDIA_FILE_RE = /\.(png|jpe?g|gif|webp)$/i;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** Unix 秒 → 本地可读时间（无值时显示破折号） */
function formatUnixTime(sec: number): string {
  if (!sec || !Number.isFinite(sec)) return '—';
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 距离过期还剩几天（至少 0） */
function daysUntil(sec: number): number {
  if (!sec || !Number.isFinite(sec)) return 0;
  return Math.max(0, Math.ceil((sec * 1000 - Date.now()) / 86400000));
}

/* ------------------------------ 素材预览（自适应最大化 + 缩放/平移） ------------------------------ */

const PREVIEW_PAD = 12;
const PREVIEW_GAP = 8;
const PREVIEW_HEADER_H = 32;
const PREVIEW_MIN_ZOOM = 0.5;
const PREVIEW_MAX_ZOOM = 8;
const PREVIEW_ZOOM_STEP = 1.25;

function clampPreviewZoom(z: number): number {
  return Math.min(PREVIEW_MAX_ZOOM, Math.max(PREVIEW_MIN_ZOOM, z));
}

/**
 * 查看素材的放大浮窗：
 * - 按图片真实宽高比 + 当前视口计算「适应窗口」尺寸（横图撑满可用宽度、竖图撑满可用高度，小图也等比放大到可用区域），
 *   浮窗宽度跟着图片适应尺寸走，不再固定塞进同一个框；窗口尺寸变化会自动重算。
 * - 缩放：电脑鼠标滚轮（以鼠标位置为锚点）、手机双指捏合（以两指中点为锚点）、工具栏 +/- 按钮，范围 50%–800%。
 * - 平移：放大后按住拖动（鼠标 / 单指）；双击在 100% 与 200% 间切换；缩放百分比按钮可一键还原适应窗口。
 */
function MediaPreviewDialog({ target, onClose }: { target: OpenPlatformMediaImage; onClose: () => void }) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const [vp, setVp] = useState<{ w: number; h: number }>(() => ({
    w: typeof window !== 'undefined' ? window.innerWidth : 1280,
    h: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const stageRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const fitRef = useRef({ w: 0, h: 0 });
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const gestureRef = useRef({
    mode: 'none' as 'none' | 'drag' | 'pinch',
    startX: 0,
    startY: 0,
    startOffset: { x: 0, y: 0 },
    startDist: 1,
    startZoom: 1,
    startMidRel: { x: 0, y: 0 },
  });
  const changeZoomRef = useRef<(factor: number, anchorX?: number, anchorY?: number) => void>(() => undefined);

  // 视口尺寸跟踪（桌面拖动窗口 / 手机旋转）
  useEffect(() => {
    const onResize = () => setVp({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  // 可用区域：视口 96% 宽 × 94% 高，扣掉浮窗内边距、标题工具栏与间距
  const maxW = Math.max(200, Math.round(vp.w * 0.96));
  const maxH = Math.max(200, Math.round(vp.h * 0.94));
  const availW = Math.max(80, maxW - PREVIEW_PAD * 2);
  const availH = Math.max(80, maxH - PREVIEW_PAD * 2 - PREVIEW_HEADER_H - PREVIEW_GAP);
  const fitScale = nat ? Math.min(availW / nat.w, availH / nat.h) : 0;
  const fitW = nat ? Math.max(1, Math.round(nat.w * fitScale)) : 0;
  const fitH = nat ? Math.max(1, Math.round(nat.h * fitScale)) : 0;
  const dialogW = nat
    ? Math.min(maxW, Math.max(280, fitW + PREVIEW_PAD * 2))
    : Math.min(maxW, 320);
  fitRef.current = { w: fitW, h: fitH };

  // 视口变化后回到适应窗口状态，避免旧偏移量失配
  useEffect(() => {
    zoomRef.current = 1;
    offsetRef.current = { x: 0, y: 0 };
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  }, [vp.w, vp.h]);

  /** 落定缩放与偏移：同时把偏移限制在图片边缘内，避免拖丢 */
  function applyTransform(nextZoom: number, nextOffset: { x: number; y: number }) {
    const z = clampPreviewZoom(nextZoom);
    const { w, h } = fitRef.current;
    const maxX = Math.max(0, (w * z - w) / 2);
    const maxY = Math.max(0, (h * z - h) / 2);
    const o = {
      x: Math.max(-maxX, Math.min(maxX, nextOffset.x)),
      y: Math.max(-maxY, Math.min(maxY, nextOffset.y)),
    };
    zoomRef.current = z;
    offsetRef.current = o;
    setZoom(z);
    setOffset(o);
  }

  /** 以锚点（相对图片区域中心的像素偏移）为基准缩放：锚点下的图像内容保持不动 */
  function changeZoom(factor: number, anchorX = 0, anchorY = 0) {
    const z0 = zoomRef.current;
    const z1 = clampPreviewZoom(z0 * factor);
    if (!nat || Math.abs(z1 - z0) < 1e-4) return;
    const o0 = offsetRef.current;
    if (z1 <= 1.0001) {
      // 回到 100% 及以下时居中
      applyTransform(z1, { x: 0, y: 0 });
      return;
    }
    const k = z1 / z0;
    applyTransform(z1, {
      x: anchorX - (anchorX - o0.x) * k,
      y: anchorY - (anchorY - o0.y) * k,
    });
  }
  changeZoomRef.current = changeZoom;

  // 原生 wheel 监听：必须 passive:false 才能 preventDefault，阻止页面跟着滚
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!nat || failed) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const ax = e.clientX - rect.left - rect.width / 2;
      const ay = e.clientY - rect.top - rect.height / 2;
      const factor = Math.exp(-e.deltaY * 0.0015);
      changeZoomRef.current(factor, ax, ay);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [nat, failed]);

  function relPoint(e: React.PointerEvent): { x: number; y: number } {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 };
  }

  function beginDrag(p: { x: number; y: number }) {
    gestureRef.current = {
      ...gestureRef.current,
      mode: 'drag',
      startX: p.x,
      startY: p.y,
      startOffset: offsetRef.current,
      startZoom: zoomRef.current,
    };
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!nat || failed) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = [...pointersRef.current.values()];
    if (pts.length === 1) {
      beginDrag(relPoint(e));
    } else if (pts.length === 2) {
      const rect = e.currentTarget.getBoundingClientRect();
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      gestureRef.current = {
        ...gestureRef.current,
        mode: 'pinch',
        startDist: dist,
        startZoom: zoomRef.current,
        startOffset: offsetRef.current,
        startMidRel: {
          x: midX - rect.left - rect.width / 2,
          y: midY - rect.top - rect.height / 2,
        },
        startX: midX,
        startY: midY,
      };
    }
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gestureRef.current;
    const count = pointersRef.current.size;
    if (count === 2 && g.mode === 'pinch') {
      const pts = [...pointersRef.current.values()];
      const rect = e.currentTarget.getBoundingClientRect();
      const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const midRel = { x: midX - rect.left - rect.width / 2, y: midY - rect.top - rect.height / 2 };
      const z1 = clampPreviewZoom(g.startZoom * (dist / g.startDist));
      if (z1 <= 1.0001) {
        applyTransform(z1, { x: 0, y: 0 });
      } else {
        const k = z1 / g.startZoom;
        applyTransform(z1, {
          x: midRel.x - (g.startMidRel.x - g.startOffset.x) * k,
          y: midRel.y - (g.startMidRel.y - g.startOffset.y) * k,
        });
      }
    } else if (count === 1 && g.mode === 'drag') {
      const p = relPoint(e);
      applyTransform(zoomRef.current, {
        x: g.startOffset.x + (p.x - g.startX),
        y: g.startOffset.y + (p.y - g.startY),
      });
    }
  }

  function onPointerEnd(e: React.PointerEvent<HTMLDivElement>) {
    pointersRef.current.delete(e.pointerId);
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* 忽略 */ }
    const left = [...pointersRef.current.values()];
    if (left.length === 1) {
      // 双指松开一根，剩下那根继续当拖动
      const rect = stageRef.current?.getBoundingClientRect();
      const p = rect
        ? { x: left[0].x - rect.left - rect.width / 2, y: left[0].y - rect.top - rect.height / 2 }
        : { x: 0, y: 0 };
      beginDrag(p);
    } else if (left.length === 0) {
      gestureRef.current.mode = 'none';
    }
  }

  const zoomPct = Math.round(zoom * 100);

  return (
    <Dialog open onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent
        hideClose
        style={{
          width: `${dialogW}px`,
          maxWidth: '96vw',
          maxHeight: '94vh',
          padding: `${PREVIEW_PAD}px`,
          gap: `${PREVIEW_GAP}px`,
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <DialogTitle className="sr-only">{target.fileName || target.imageId}</DialogTitle>
        <DialogDescription className="sr-only">{t('open-platform.interactive.mediaPreviewDesc')}</DialogDescription>
        {/* 顶部工具条：文件名 + 缩放控制 + 关闭（固定 32px 高） */}
        <div className="flex h-8 w-full shrink-0 items-center gap-1">
          <p className="min-w-0 flex-1 truncate text-xs font-medium text-slate-600" title={target.fileName}>
            {target.fileName || target.imageId}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0 text-slate-500 hover:bg-white/30"
            title={t('open-platform.interactive.mediaZoomOut')}
            disabled={!nat || failed}
            onClick={() => changeZoom(1 / PREVIEW_ZOOM_STEP)}
          >
            <ZoomOut />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 min-w-[44px] shrink-0 px-1 text-[10px] tabular-nums text-slate-500 hover:bg-white/30"
            title={t('open-platform.interactive.mediaZoomHint')}
            disabled={!nat || failed}
            onClick={() => applyTransform(1, { x: 0, y: 0 })}
          >
            {zoomPct}%
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0 text-slate-500 hover:bg-white/30"
            title={t('open-platform.interactive.mediaZoomIn')}
            disabled={!nat || failed}
            onClick={() => changeZoom(PREVIEW_ZOOM_STEP)}
          >
            <ZoomIn />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0 text-slate-500 hover:bg-white/30"
            title={t('open-platform.interactive.mediaZoomReset')}
            disabled={!nat || failed}
            onClick={() => applyTransform(1, { x: 0, y: 0 })}
          >
            <Maximize2 />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0 text-slate-500 hover:bg-white/30"
            title={t('open-platform.interactive.mediaClose')}
            onClick={onClose}
          >
            <X />
          </Button>
        </div>

        {/* 图片舞台：尺寸 = 适应窗口后的图片尺寸；缩放后的图超出部分在此区域内平移裁剪 */}
        <div
          ref={stageRef}
          className={cn(
            'relative flex shrink-0 select-none items-center justify-center overflow-hidden rounded-xl bg-black/10',
            nat && !failed ? (zoom > 1.001 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in') : '',
          )}
          style={{
            width: nat ? `${fitW}px` : `${Math.max(120, Math.min(280, maxW - PREVIEW_PAD * 2))}px`,
            height: nat ? `${fitH}px` : '180px',
            touchAction: 'none',
          }}
          title={nat && !failed ? t('open-platform.interactive.mediaZoomHint') : undefined}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onDoubleClick={() => {
            if (!nat || failed) return;
            if (zoomRef.current > 1.001) applyTransform(1, { x: 0, y: 0 });
            else applyTransform(2, { x: 0, y: 0 });
          }}
        >
          {failed || !target.previewUrl ? (
            <p className="px-4 py-12 text-center text-xs text-slate-500">
              {t('open-platform.interactive.mediaPreviewExpired')}
            </p>
          ) : (
            <>
              {!nat ? (
                <Loader2 className="absolute h-5 w-5 animate-spin text-slate-400" />
              ) : null}
              <img
                src={target.previewUrl}
                alt={target.fileName || target.imageId}
                draggable={false}
                className="pointer-events-none absolute left-1/2 top-1/2 max-w-none select-none"
                style={{
                  width: nat ? `${fitW * zoom}px` : undefined,
                  height: nat ? `${fitH * zoom}px` : undefined,
                  transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px)`,
                  visibility: nat ? 'visible' : 'hidden',
                }}
                onLoad={(e) => {
                  const el = e.currentTarget;
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    zoomRef.current = 1;
                    offsetRef.current = { x: 0, y: 0 };
                    setZoom(1);
                    setOffset({ x: 0, y: 0 });
                    setNat({ w: el.naturalWidth, h: el.naturalHeight });
                  } else {
                    setFailed(true);
                  }
                }}
                onError={() => setFailed(true)}
              />
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 素材库额度管理：查看已用 / 上限、分页浏览素材图片、上传（占额度）、删除（释放额度）。
 * 接口按官方素材管理 /v2/media-images：单机器人上限 100 张，单张 ≤10MB。
 */
function MediaSection({ accountId }: { accountId: string }) {
  const t = useT();
  const [images, setImages] = useState<OpenPlatformMediaImage[]>([]);
  const [total, setTotal] = useState(0);
  const [limit, setLimit] = useState(MEDIA_QUOTA_FALLBACK);
  const [nextCursor, setNextCursor] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [downloadingId, setDownloadingId] = useState('');
  const [previewTarget, setPreviewTarget] = useState<OpenPlatformMediaImage | null>(null);
  const [deletingId, setDeletingId] = useState('');
  const [removeTarget, setRemoveTarget] = useState<OpenPlatformMediaImage | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const loadPage = useCallback(async (cursor: string, append: boolean) => {
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError('');
    try {
      const res = await api.openPlatform.getMedia(accountId, cursor || undefined);
      if (!res.ok) {
        setError(resText(res) || t('open-platform.interactive.mediaErrLoad'));
        return;
      }
      const list = res.images ?? [];
      setImages((prev) => (append ? [...prev, ...list] : list));
      setTotal(Number(res.total ?? list.length));
      setNextCursor(String(res.nextCursor ?? ''));
      if (Number(res.limit) > 0) setLimit(Number(res.limit));
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [accountId]);

  useEffect(() => { void loadPage('', false); }, [loadPage]);

  async function onPickFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!MEDIA_FILE_RE.test(file.name)) {
      toast.error(t('open-platform.interactive.mediaErrType'));
      return;
    }
    if (file.size <= 0) {
      toast.error(t('open-platform.interactive.mediaErrEmpty'));
      return;
    }
    if (file.size > MEDIA_MAX_BYTES) {
      toast.error(t('open-platform.interactive.mediaErrSize'));
      return;
    }
    setUploading(true);
    try {
      const res = await api.openPlatform.uploadMedia(accountId, file);
      if (!res.ok) {
        toast.error(resText(res) || t('open-platform.interactive.mediaErrUpload'));
        return;
      }
      toast.success(t('open-platform.interactive.mediaUploaded'));
      await loadPage('', false);
    } catch (err) {
      toast.error(errText(err));
    } finally {
      setUploading(false);
    }
  }

  async function confirmDelete() {
    if (!removeTarget) return;
    const imageId = removeTarget.imageId;
    setDeletingId(imageId);
    try {
      const res = await api.openPlatform.deleteMedia(accountId, imageId);
      if (!res.ok) {
        toast.error(resText(res) || t('open-platform.interactive.mediaErrDelete'));
        return;
      }
      toast.success(t('open-platform.interactive.mediaDeleted'));
      setRemoveTarget(null);
      await loadPage('', false);
    } catch (err) {
      toast.error(errText(err));
    } finally {
      setDeletingId('');
    }
  }

  /** 一键清空：先关确认框，让额度卡上的「清空」按钮转圈；完成后重新拉取第一页 */
  async function confirmClearAll() {
    if (clearing || total <= 0) return;
    setClearOpen(false);
    setClearing(true);
    try {
      const res = await api.openPlatform.clearMedia(accountId);
      const deleted = Number(res.deleted ?? 0);
      if (res.ok) {
        toast.success(t('open-platform.interactive.mediaCleared', { n: deleted }));
      } else {
        toast.error(resText(res) || t('open-platform.interactive.mediaErrClear'));
      }
      await loadPage('', false);
    } catch (err) {
      toast.error(errText(err));
      await loadPage('', false);
    } finally {
      setClearing(false);
    }
  }

  /** 下载单张素材：服务端代取字节后走统一 downloadBlob（Android 自动存到 kakake/downloads/） */
  async function downloadOne(img: OpenPlatformMediaImage) {
    if (downloadingId || clearing) return;
    setDownloadingId(img.imageId);
    try {
      await api.openPlatform.downloadMedia(
        accountId,
        img.imageId,
        img.fileName || `media-${img.imageId}`,
      );
      toast.success(t('open-platform.interactive.mediaDownloaded'));
    } catch (err) {
      toast.error(errText(err));
    } finally {
      setDownloadingId('');
    }
  }

  const pct = limit > 0 ? Math.min(100, Math.round((total / limit) * 100)) : 0;
  const remaining = Math.max(0, limit - total);
  const full = total >= limit;

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
        {/* 额度概览 + 上传 */}
        <div className="shrink-0 rounded-xl border border-white/30 bg-white/15 p-3">
          <div className="flex items-end justify-between gap-2">
            <div>
              <p className="text-[11px] text-slate-500">{t('open-platform.interactive.mediaQuotaLabel')}</p>
              <p className="mt-0.5 text-lg font-semibold tabular-nums leading-none text-slate-800">
                {total}
                <span className="ml-1 text-xs font-normal text-slate-400">/ {limit}</span>
              </p>
            </div>
            <span className="shrink-0 rounded-full bg-white/20 px-2 py-0.5 text-[10px] tabular-nums text-slate-500">
              {t('open-platform.interactive.mediaRemaining', { n: remaining })}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/25">
            <div
              className={cn(
                'h-full rounded-full transition-[width] duration-300',
                pct >= 90 ? 'bg-rose-500/80' : pct >= 70 ? 'bg-amber-500/80' : 'bg-teal-500/80',
              )}
              style={{ width: `${Math.max(pct, total > 0 ? 3 : 0)}%` }}
            />
          </div>
          <p className="mt-2 text-[10px] leading-relaxed text-slate-400">
            {t('open-platform.interactive.mediaHint')}
          </p>
          <input
            ref={fileRef}
            type="file"
            accept={MEDIA_ACCEPT}
            className="hidden"
            onChange={(e) => { void onPickFile(e); }}
          />
          {/* 三个按钮同排等宽；窄容器时由 .kk-media-actions 容器查询把四字标签切成两字，不换行 */}
          <div className="kk-media-actions mt-2.5">
            <Button
              size="sm"
              className="h-8"
              disabled={uploading || loading || full || clearing}
              title={full ? t('open-platform.interactive.mediaFull') : undefined}
              onClick={() => fileRef.current?.click()}
            >
              {uploading ? <Loader2 className="animate-spin" /> : <Upload />}
              <span className="kk-media-label-full">
                {uploading ? t('open-platform.interactive.mediaUploading') : t('open-platform.interactive.mediaUploadBtn')}
              </span>
              <span className="kk-media-label-short">
                {uploading ? t('open-platform.interactive.mediaUploadingShort') : t('open-platform.interactive.mediaUploadShort')}
              </span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={loading || loadingMore || uploading || clearing}
              onClick={() => void loadPage('', false)}
            >
              <RefreshCw className={cn(loading && 'animate-spin')} />
              <span className="kk-media-label-full">{t('open-platform.refetch')}</span>
              <span className="kk-media-label-short">{t('open-platform.interactive.mediaRefetchShort')}</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 text-rose-600 hover:bg-rose-500/10 hover:text-rose-700"
              disabled={loading || loadingMore || uploading || clearing || total <= 0}
              title={full ? t('open-platform.interactive.mediaFull') : undefined}
              onClick={() => setClearOpen(true)}
            >
              {clearing ? <Loader2 className="animate-spin" /> : <Trash2 />}
              <span className="kk-media-label-full">
                {clearing ? t('open-platform.interactive.mediaClearing') : t('open-platform.interactive.mediaClearBtn')}
              </span>
              <span className="kk-media-label-short">
                {clearing ? t('open-platform.interactive.mediaClearingShort') : t('open-platform.interactive.mediaClearShort')}
              </span>
            </Button>
          </div>
          {full ? (
            <p className="mt-2 text-[10px] text-rose-600">{t('open-platform.interactive.mediaFull')}</p>
          ) : null}
        </div>

        {/* 素材列表 */}
        {loading ? (
          <p className="py-4 text-center text-[11px] text-slate-400">{t('open-platform.loading')}</p>
        ) : error ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-white/30 bg-white/15 py-5 text-center">
            <p className="max-w-full text-[11px] text-rose-600 [overflow-wrap:anywhere]">{error}</p>
            <Button variant="outline" size="sm" className="h-8" onClick={() => void loadPage('', false)}>
              <RefreshCw className="h-3.5 w-3.5" /> {t('open-platform.refetch')}
            </Button>
          </div>
        ) : images.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-white/40 bg-white/10 py-6 text-center">
            <Images className="h-7 w-7 text-slate-300" />
            <p className="text-[11px] text-slate-400">{t('open-platform.interactive.mediaEmpty')}</p>
          </div>
        ) : (
          <div className="kk-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1">
            {images.map((img) => (
              <div key={img.imageId} className="flex items-center gap-3 rounded-xl border border-white/30 bg-white/15 p-2">
                <div className="relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/20">
                  <Images className="h-5 w-5 text-slate-400" />
                  {img.previewUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={img.previewUrl}
                      alt={img.fileName || img.imageId}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="absolute inset-0 h-full w-full object-cover"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  ) : null}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-slate-800" title={img.fileName}>
                    {img.fileName || img.imageId}
                  </p>
                  <p className="mt-0.5 truncate font-mono text-[10px] text-slate-400" title={img.imageId}>
                    {img.imageId}
                  </p>
                  <p className="mt-0.5 truncate text-[10px] text-slate-400">
                    {t('open-platform.interactive.mediaUploadedAt', { time: formatUnixTime(img.createdAt) })}
                    {img.expiresAt
                      ? ` · ${t('open-platform.interactive.mediaExpiresAt', { time: formatUnixTime(img.expiresAt) })}（${t('open-platform.interactive.mediaDaysLeft', { n: daysUntil(img.expiresAt) })}）`
                      : ''}
                  </p>
                </div>
                {/* 末尾操作区：查看 / 下载 / 删除；均为紧凑高度（≤28px < 缩略图 48px），不改变行高 */}
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[11px] text-slate-500 hover:bg-white/30 hover:text-teal-700"
                    disabled={clearing}
                    title={t('open-platform.interactive.mediaViewBtn')}
                    onClick={() => setPreviewTarget(img)}
                  >
                    {t('open-platform.interactive.mediaViewBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5 text-[11px] text-slate-500 hover:bg-white/30 hover:text-teal-700"
                    disabled={!!downloadingId || clearing}
                    onClick={() => void downloadOne(img)}
                  >
                    {downloadingId === img.imageId
                      ? <Loader2 className="h-3 w-3 animate-spin" />
                      : null}
                    {t('open-platform.interactive.mediaDownloadBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0 text-slate-400 hover:text-rose-600"
                    disabled={deletingId === img.imageId || clearing}
                    title={t('open-platform.deleteBtn')}
                    onClick={() => setRemoveTarget(img)}
                  >
                    {deletingId === img.imageId
                      ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      : <Trash2 className="h-3.5 w-3.5" />}
                  </Button>
                </div>
              </div>
            ))}
            {nextCursor ? (
              <Button
                variant="outline"
                size="sm"
                className="h-8 self-center"
                disabled={loadingMore}
                onClick={() => void loadPage(nextCursor, true)}
              >
                {loadingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {t('open-platform.interactive.mediaLoadMore')}
              </Button>
            ) : null}
          </div>
        )}
      </div>

      <AlertDialog open={!!removeTarget} onOpenChange={(v) => { if (!v) setRemoveTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('open-platform.interactive.mediaConfirmDeleteTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('open-platform.interactive.mediaConfirmDeleteDesc', {
                name: removeTarget?.fileName || removeTarget?.imageId || '',
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('open-platform.cancelBtn')}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => { e.preventDefault(); void confirmDelete(); }}
            >
              {t('open-platform.deleteBtn')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={clearOpen} onOpenChange={(v) => { if (!v) setClearOpen(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('open-platform.interactive.mediaConfirmClearTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('open-platform.interactive.mediaConfirmClearDesc', { n: total })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('open-platform.cancelBtn')}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => { e.preventDefault(); void confirmClearAll(); }}
            >
              {t('open-platform.interactive.mediaClearBtn')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 查看：按真实宽高比最大化显示 + 滚轮 / 双指缩放 + 拖动平移 */}
      {previewTarget ? (
        <MediaPreviewDialog
          key={previewTarget.imageId}
          target={previewTarget}
          onClose={() => setPreviewTarget(null)}
        />
      ) : null}
    </>
  );
}

/* ------------------------------ 入口 ------------------------------ */

/** 详情弹窗里的四个入口，各自打开一个独立子窗口 */
export function BotInteractiveConfig({ accountId }: { accountId: string }) {
  const t = useT();
  const [open, setOpen] = useState<'menu' | 'panel' | 'suggest' | 'media' | null>(null);
  /** 当前子窗口内是否有未保存修改（由各编辑器上报） */
  const [dirty, setDirty] = useState(false);
  /** 有未保存修改时点了关闭：弹出确认，避免直接丢编辑 */
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const handleDirty = useCallback((d: boolean) => setDirty(d), []);

  function openEditor(kind: 'menu' | 'panel' | 'suggest' | 'media') {
    setDirty(false);
    setOpen(kind);
  }

  function requestClose() {
    if (dirty) {
      setConfirmDiscard(true);
      return;
    }
    setOpen(null);
  }

  function discardAndClose() {
    setConfirmDiscard(false);
    setDirty(false);
    setOpen(null);
  }

  return (
    <>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <EntryButton
          icon={ListTree}
          title={t('open-platform.interactive.menuTitle')}
          desc={t('open-platform.interactive.menuDesc')}
          onClick={() => openEditor('menu')}
        />
        <EntryButton
          icon={LayoutPanelTop}
          title={t('open-platform.interactive.panelTitle')}
          desc={t('open-platform.interactive.panelDesc')}
          onClick={() => openEditor('panel')}
        />
        <EntryButton
          icon={Sparkles}
          title={t('open-platform.interactive.suggestTitle')}
          desc={t('open-platform.interactive.suggestDesc')}
          onClick={() => openEditor('suggest')}
        />
        <EntryButton
          icon={Images}
          title={t('open-platform.interactive.mediaTitle')}
          desc={t('open-platform.interactive.mediaDesc')}
          onClick={() => openEditor('media')}
        />
      </div>

      <Dialog open={open === 'menu'} onOpenChange={(v) => { if (!v) requestClose(); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader className="pr-6 text-left">
            <DialogTitle className="flex items-center gap-2">
              <ListTree className="h-4 w-4 text-teal-700" /> {t('open-platform.interactive.menuTitle')}
            </DialogTitle>
            <DialogDescription>
              {t('open-platform.interactive.menuDialogDesc')}
            </DialogDescription>
          </DialogHeader>
          {open === 'menu' ? <MenuSection accountId={accountId} onDirtyChange={handleDirty} /> : null}
        </DialogContent>
      </Dialog>

      <Dialog open={open === 'panel'} onOpenChange={(v) => { if (!v) requestClose(); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader className="pr-6 text-left">
            <DialogTitle className="flex items-center gap-2">
              <LayoutPanelTop className="h-4 w-4 text-teal-700" /> {t('open-platform.interactive.panelTitle')}
            </DialogTitle>
            <DialogDescription>
              {t('open-platform.interactive.panelDialogDesc')}
            </DialogDescription>
          </DialogHeader>
          {open === 'panel' ? <PanelSection accountId={accountId} onDirtyChange={handleDirty} /> : null}
        </DialogContent>
      </Dialog>

      <Dialog open={open === 'suggest'} onOpenChange={(v) => { if (!v) requestClose(); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader className="pr-6 text-left">
            <DialogTitle className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-teal-700" /> {t('open-platform.interactive.suggestTitle')}
            </DialogTitle>
            <DialogDescription>
              {t('open-platform.interactive.suggestDialogDesc')}
            </DialogDescription>
          </DialogHeader>
          {open === 'suggest' ? <SuggestSection accountId={accountId} onDirtyChange={handleDirty} /> : null}
        </DialogContent>
      </Dialog>

      <Dialog open={open === 'media'} onOpenChange={(v) => { if (!v) requestClose(); }}>
        {/*
          悬浮窗高度固定封顶在视口内（85vh，兼容不支持 dvh 的旧内核），用 flex 列布局把
          标题与额度卡钉住、素材列表放在剩余空间里自己滚动，避免嵌套滚动导致内容溢出边界。
          这里用内联样式覆盖 DialogContent 默认的 grid / overflow-y-auto，保证任何内核都生效。
        */}
        <DialogContent
          className="max-w-xl gap-4"
          style={{ maxHeight: '85vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        >
          <DialogHeader className="shrink-0 pr-6 text-left">
            <DialogTitle className="flex items-center gap-2">
              <Images className="h-4 w-4 text-teal-700" /> {t('open-platform.interactive.mediaTitle')}
            </DialogTitle>
            <DialogDescription>
              {t('open-platform.interactive.mediaDialogDesc')}
            </DialogDescription>
          </DialogHeader>
          {open === 'media' ? <MediaSection accountId={accountId} /> : null}
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('open-platform.interactive.confirmDiscardTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('open-platform.interactive.confirmDiscardDesc')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('open-platform.interactive.keepEditingBtn')}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => { e.preventDefault(); discardAndClose(); }}
            >
              {t('open-platform.interactive.discardBtn')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function EntryButton({
  icon: Icon,
  title,
  desc,
  onClick,
}: {
  icon: typeof ListTree;
  title: string;
  desc: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex items-center gap-2.5 rounded-xl border border-white/30 bg-white/10 px-3 py-2.5 text-left transition-colors hover:border-teal-400/50 hover:bg-white/25"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-teal-500/15 text-teal-700">
        <Icon className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium text-slate-800">{title}</span>
        <span className="block truncate text-[10px] text-slate-500">{desc}</span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-slate-400 transition-transform group-hover:translate-x-0.5" />
    </button>
  );
}
