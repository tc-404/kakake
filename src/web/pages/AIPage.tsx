import { Fragment, UIEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ArrowLeft, ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, ClipboardList, Copy, FileText, Loader2, Puzzle, Pencil, Plus,
  RotateCcw, Settings2, CheckCircle2, XCircle, Trash2, X, RefreshCw, Folder, FolderOpen,
  Square, Image as ImageIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { DEFAULT_AI_MAX_STEPS } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import { Combobox } from '@/components/ui/combobox';
import { MarkdownContent } from '@/components/markdown-content';
import { PromptBar } from '@/components/prompt-bar';
import { AiPendingWritesPanel, useAiWritesLedger } from '@/components/ai-pending-writes';
import { usePageHeader } from '@/components/header-actions';
import { effectiveBackgroundPreset, getAppearanceSnapshot, subscribeAppearance } from '@/lib/appearance';
import { getDeviceTier, subscribeDeviceTier } from '@/lib/device-tier';
import {
  aiApi, streamRun, streamRetry,
  type AiMessage, type AiProfile, type AiSessionFull, type AiSessionMeta, type AiStreamEvent, type FileChange, type TurnUsage,
  type SkillMetaLite, type AiMode, type AiPricing, type AiPricingCurrency,
  computeCost, formatCost, USD_TO_CNY,
} from '@/lib/ai';
import { resolveCurrentProfileId } from '@/lib/ai-profile';
import {
  readPendingFiles, readPendingImages, composeUserContent, splitUserAttachments, shortFileName,
  isImageFile, ATTACH_MAX_FILES, ATTACH_MAX_IMAGES, type PendingFile, type PendingImage,
} from '@/lib/ai-attach';
import { useT } from '@/lib/i18n';
import { errText, resText, svcText } from '@/lib/server-error';

/**
 * 智能助手头像：与「插件总览」里本地插件无图标时的兜底头像保持一致——圆形 Puzzle。
 * 不随 busy 转圈：运行中与否由旁边的状态文案体现，头像本身恒定，避免一闪一闪的转圈圈。
 */
function AiAvatar({ size = 'sm' }: { size?: 'xs' | 'sm' | 'lg' }) {
  const box = size === 'lg'
    ? 'h-12 w-12 max-sm:h-10 max-sm:w-10'
    : size === 'sm' ? 'h-9 w-9' : 'h-6 w-6';
  const icon = size === 'lg' ? 'h-6 w-6' : size === 'sm' ? 'h-4 w-4' : 'h-3.5 w-3.5';
  return (
    <div className={cn('flex shrink-0 items-center justify-center rounded-full bg-foreground text-background', box)}>
      <Puzzle className={icon} />
    </div>
  );
}

/** 会话内渲染块：来自持久化消息或实时流 */
interface StepBlock {
  tool: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  output?: string;
  change?: FileChange;
  running?: boolean;
}

/**
 * 过程时间线节点：把「访问 / 思考 / 重试」当作正式节点排进消息流，
 * 按发生顺序出现、到点就定格成过去式——不再是一条钉在底部一直闪的状态条。
 */
interface PhaseNode {
  kind: 'phase';
  key: 'access' | 'think' | 'retry' | 'note';
  tone: 'info' | 'warn';
  active: boolean;
  attempt?: number;
  max?: number;
  /** note 节点的自定义文案（如「未调用工具但疑似未完成，已自动续跑」） */
  text?: string;
  /** 本节点的模型思考正文（reasoning_content / Anthropic thinking），可点击展开查看 */
  thinking?: string;
  /** 思考开始时刻（Date.now），用于定稿时算出「思考了 X 秒」 */
  startedAt?: number;
  /** 思考耗时（毫秒）：节点定格时一次性算好，之后文案稳定不再变 */
  ms?: number;
}
interface TextNode { kind: 'text'; text: string; }
interface StepNode { kind: 'step'; step: StepBlock; }
type TimelineItem = (PhaseNode | TextNode | StepNode) & { id: string };

/** 定格所有进行中的过程节点（显示文案由 active 在渲染时派生，这里只翻状态） */
function freezePhases(items: TimelineItem[]): TimelineItem[] {
  let changed = false;
  const next = items.map((it) => {
    if (it.kind === 'phase' && it.active) {
      changed = true;
      // 思考节点定格时结算耗时，渲染成「思考了 X 秒」（对齐参考图的极简过程行）
      const ms = it.key === 'think' && it.startedAt ? Date.now() - it.startedAt : undefined;
      return { ...it, active: false, ...(ms && ms > 0 ? { ms } : {}) };
    }
    return it;
  });
  return changed ? next : items;
}

/**
 * 排队中的待发送指令。
 * `files` 是这条消息挂起的附件——**必须跟着一起排队**，否则指令进队列的那一刻附件就丢了，
 * 等轮到它派发时只剩一句「帮我看看」而没有任何内容。
 */
interface QueueItem {
  id: number;
  text: string;
  files: PendingFile[];
  images: PendingImage[];
  mode: AiMode;
  skills: string[];
}

/** base64 长度 → 解码后大致体积，只用于气泡提示 */
function fmtKb(b64: string): string {
  const bytes = Math.round((b64.length * 3) / 4);
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)}KB` : `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** 毫秒 → 「x分xx秒 / x秒」 */
function fmtDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}分${String(s % 60).padStart(2, '0')}秒` : `${s}秒`;
}

const ZERO_USAGE: TurnUsage = { input: 0, output: 0, cached: 0, cacheWrite: 0 };

/** 会话累计用量 = 各条消息的 usage 之和（每条保存的是「本轮增量」） */
function sumUsage(msgs: readonly AiMessage[]): TurnUsage {
  const acc = { ...ZERO_USAGE };
  for (const m of msgs) {
    const u = m.usage;
    if (!u) continue;
    acc.input += u.input || 0;
    acc.output += u.output || 0;
    acc.cached += u.cached || 0;
    acc.cacheWrite += u.cacheWrite || 0;
  }
  return acc;
}

/** 把增量并入累计（就地修改，供顺序遍历时边累加边渲染） */
function addUsage(acc: TurnUsage, u?: TurnUsage): void {
  if (!u) return;
  acc.input += u.input || 0;
  acc.output += u.output || 0;
  acc.cached += u.cached || 0;
  acc.cacheWrite += u.cacheWrite || 0;
}


/**
 * 文件变更的增删行数。
 * 优先用后端给的 `added` / `removed`——那是在 diff 收缩、截断之前统计的真实值。
 * 历史会话没有这两个字段，才回退到数展示数组（那种情况下数字可能被截断压低，但不会崩）。
 */
function diffStat(c: FileChange): { added: number; removed: number } {
  if (typeof c.added === 'number' && typeof c.removed === 'number') {
    return { added: c.added, removed: c.removed };
  }
  return {
    added: c.diff.filter((l) => l.t === '+').length,
    removed: c.diff.filter((l) => l.t === '-').length,
  };
}

/** 最终答复下方的文件变更网格：一行两个，文件名 + 增删行数 */
function FileGrid({ changes }: { changes: FileChange[] }) {
  const t = useT();
  if (!changes.length) return null;
  return (
    <div className="mt-2 grid grid-cols-2 gap-1.5">
      {changes.map((c) => {
        const { added, removed } = diffStat(c);
        const name = c.path.split('/').pop() || c.path;
        return (
          <div
            key={c.path}
            title={`${c.kind === 'create' ? t('ai.fileCreate') : t('ai.fileModify')}：${c.path}`}
            className="flex min-w-0 items-center gap-1.5 kk-inset-slot rounded-lg px-2 py-1.5"
          >
            <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-[11px] text-foreground">{name}</span>
            {c.kind === 'create' && (
              <span className="shrink-0 rounded bg-emerald-50 px-1 text-[10px] leading-4 text-emerald-600">{t('ai.newBadge')}</span>
            )}
            <span className="shrink-0 font-mono text-[10px] text-emerald-600">+{added}</span>
            <span className="shrink-0 font-mono text-[10px] text-rose-600">-{removed}</span>
          </div>
        );
      })}
    </div>
  );
}

// ---------- diff 展示 ----------

/**
 * diff 正文。
 * 折叠头不在这里——它并进了 StepCard 的按钮行：
 * 历史上这里是「工具步骤一行 + diff 又一行」，两行都在重复同一个文件名，点第二行才展开，
 * 既浪费高度也看不出两行的从属关系。现在点工具那一行即可展开。
 */
function DiffBody({ change }: { change: FileChange }) {
  const t = useT();
  return (
    <div className="border-t border-border bg-foreground/5">
      {change.truncated && (
        <div className="px-2.5 py-1 text-[10px] text-muted-foreground">
          {t('ai.diffTruncated')}
        </div>
      )}
      <div className="max-h-72 overflow-auto kk-scroll font-mono text-[11px] leading-5">
        {change.diff.map((l, i) => (
          <div
            key={i}
            className={cn(
              'whitespace-pre-wrap break-all px-2.5',
              l.t === '+' && 'bg-emerald-50 text-emerald-800',
              l.t === '-' && 'bg-rose-50 text-rose-800',
              l.t === '=' && 'text-muted-foreground',
            )}
          >
            <span className="mr-1.5 inline-block w-2 select-none opacity-60">{l.t === '=' ? ' ' : l.t}</span>
            {l.s}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- 工具步骤 ----------

const TOOL_LABEL: Record<string, string> = {
  list_dir: 'ai.toolListDir',
  read_file: 'ai.toolReadFile',
  write_file: 'ai.toolWriteFile',
  edit_file: 'ai.toolEditFile',
  search_text: 'ai.toolSearchText',
};

function StepCard({ step }: { step: StepBlock }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const path = typeof step.args?.path === 'string' ? step.args.path : '';
  // 有文件变更时，增删数字直接挂在这一行右侧——点击本行即可展开 diff，不再单起一行
  const st = step.change ? diffStat(step.change) : null;
  const expandable = !!step.output || !!step.change;
  // 极简过程行（对齐参考图）：齿轮 + 工具名 · 状态 + 右箭头，不再是一张带描边的卡片
  const status = step.running ? t('ai.executing') : step.ok ? t('ai.completed') : t('label.failed');
  return (
    <div className="mt-1 first:mt-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={!expandable}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-md px-0.5 py-1 text-left text-[11px] leading-5 text-muted-foreground transition-colors',
          expandable ? 'hover:text-foreground' : 'cursor-default',
        )}
        title={expandable ? t('ai.clickToExpand') : undefined}
        aria-expanded={expandable ? open : undefined}
      >
        <Settings2
          className={cn(
            'h-3 w-3 shrink-0',
            step.running ? 'text-teal-500' : step.ok ? '' : 'text-rose-500',
            step.running && 'animate-spin',
          )}
        />
        <span className="shrink-0 font-medium text-foreground/80">{t(TOOL_LABEL[step.tool] || step.tool)}</span>
        <span className={cn('shrink-0', !step.running && step.ok === false && 'text-rose-500')}>· {status}</span>
        {path && <code className="min-w-0 truncate font-mono text-[10px] text-muted-foreground/80">{path}</code>}
        {st && (
          <span className="ml-auto shrink-0 font-mono text-[10px]">
            <span className="text-emerald-600">+{st.added}</span>{' '}
            <span className="text-rose-600">-{st.removed}</span>
          </span>
        )}
        {expandable && (
          <ChevronRight
            className={cn(
              'h-3 w-3 shrink-0 transition-transform',
              !st && 'ml-auto',
              open && 'rotate-90',
            )}
          />
        )}
      </button>
      {open && (
        <>
          {step.output && (
            <pre className="mt-1 max-h-60 overflow-auto kk-scroll whitespace-pre-wrap break-all rounded-lg bg-foreground/[0.04] px-2.5 py-1.5 font-mono text-[11px] leading-5 text-foreground">
              {step.output}
            </pre>
          )}
          {step.change && <DiffBody change={step.change} />}
        </>
      )}
    </div>
  );
}

// ---------- 过程节点（思考 / 上游瞬断重试）----------

/**
 * 单个过程节点：进行中闪烁、过了就定格成过去式，位置不漂移。
 * 若该节点带有模型思考正文（thinking）：
 *  - 思考进行中默认展开，实时展示模型思考；
 *  - 思考完成且用户未手动碰过（点击/滚动），自动收起；
 *  - 若用户在思考中/完成后点击展开或滚动查看过，完成时保留展开，不打断阅读；
 *  - 行尾箭头始终可点击，用来切换展开/收起。
 */
function PhaseChip({ node }: { node: PhaseNode }) {
  const t = useT();
  const thinking = String(node.thinking || '');
  const hasThinking = thinking.length > 0;
  const canExpand = hasThinking;
  const active = node.active;
  // 思考节点挂载时正处于思考中 → 默认展开（实时看模型怎么想）；完成后由 touched 决定是否保留
  const [openState, setOpenState] = useState(active && canExpand);
  const [touched, setTouched] = useState(false);

  // 思考完成瞬间：若用户没手动交互过，自动收起；否则保留展开
  const prevActive = useRef(active);
  useEffect(() => {
    if (prevActive.current && !active && !touched) setOpenState(false);
    prevActive.current = active;
  }, [active, touched]);

  const toggle = () => {
    setTouched(true);
    setOpenState((v) => !v);
  };

  let text: string;
  if (node.text) {
    // 落库的过程节点自带完整文案（如「上游瞬断 · 已自动重试 2 次 · 已恢复」）
    text = node.text;
  } else if (node.key === 'note') {
    text = t('ai.autoContinued');
  } else if (node.key === 'retry') {
    text = active
      ? t('ai.retryActive', { attempt: node.attempt ?? '?', max: node.max ?? '?' })
      : t('ai.retryRecovered', { n: node.attempt ?? 0 });
  } else if (node.key === 'access') {
    text = active ? t('ai.accessing') : t('ai.connectedUpstream');
  } else {
    // 思考节点：定格后显示「思考了 X 秒」（对齐参考图的极简过程行）
    if (active) {
      text = t('ai.thinking');
    } else if (typeof node.ms === 'number' && node.ms > 0) {
      text = t('ai.thoughtFor', { s: (node.ms / 1000).toFixed(1) });
    } else {
      // 未抓到思考正文（档案未开启推理 / 模型不支持思考）：明确告知，而不是留一个「思考中」死按钮
      text = hasThinking ? t('ai.thinkingDone') : t('ai.noReasoning');
    }
  }
  // 字数不再塞进可见文案（会显得啰嗦），只在 title 里给出「有东西可展开」的提示
  const titleText = hasThinking ? `${text}${t('ai.thinkingChars', { n: thinking.length })}` : text;

  const chipClass = cn(
    'inline-flex max-w-full items-center gap-1 rounded-md px-0.5 py-1 text-left text-[11px] leading-5 transition-colors',
    active
      ? (node.tone === 'warn' ? 'text-amber-500' : 'text-teal-500')
      : 'text-muted-foreground',
    canExpand && 'cursor-pointer hover:text-foreground',
  );
  const inner = (
    <>
      {active ? (
        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
      ) : node.key === 'retry' ? (
        <RefreshCw className="h-3 w-3 shrink-0" />
      ) : node.key === 'note' ? (
        <RotateCcw className="h-3 w-3 shrink-0" />
      ) : (
        <span className="h-3 w-3 shrink-0" aria-hidden="true" />
      )}
      <span className={cn('truncate', active && 'kk-blink')} title={titleText}>{text}</span>
      {/* 思考中/完成后都常驻一个箭头，暗示可点击展开/收起，点击切换 */}
      {canExpand && (
        <ChevronRight
          className={cn('h-3 w-3 shrink-0 transition-transform', !active && 'ml-auto', openState && 'rotate-90')}
          aria-hidden="true"
        />
      )}
    </>
  );

  return (
    <div className="mt-1 first:mt-0">
      {canExpand ? (
        <button
          type="button"
          className={chipClass}
          onClick={toggle}
          aria-expanded={openState}
          aria-label={openState ? t('ai.collapseThinking') : t('ai.expandThinking')}
        >
          {inner}
        </button>
      ) : (
        <div className={chipClass} title={titleText}>{inner}</div>
      )}
      {canExpand && openState && (
        <div
          onScroll={() => setTouched(true)}
          className="mt-1 max-h-72 overflow-auto kk-scroll whitespace-pre-wrap break-words rounded-lg bg-foreground/[0.04] px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground"
        >
          {thinking}
        </div>
      )}
    </div>
  );
}

// ---------- 上游配置中心 ----------

const EMPTY_PROFILE: AiProfile = {
  id: '', name: '', protocol: 'openai', baseUrl: '', apiPath: '', apiKey: '',
  model: '', reasoning: '', maxTokens: 4096, timeoutMs: 120000, retryCount: 5,
};

/** 计费配置默认值：自定义费率，人民币，三项为 0（视为未配置）*/
const DEFAULT_PRICING: AiPricing = { mode: 'custom', currency: 'cny', inputPerM: 0, outputPerM: 0, cachePerM: 0 };

/** token 紧凑展示：1234 → 1.2k，1234567 → 1.23M */
const fmtTk = (n: number): string => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
};

/** 把一笔花费换算到目标展示货币（人民币 ↔ 美元；积分不做换算，原样展示） */
const convCost = (c: { currency: AiPricingCurrency; amount: number }, to: 'cny' | 'usd'): string => {
  if (c.currency === 'credit' || c.currency === to) return formatCost(c);
  const amt = to === 'cny' ? c.amount * USD_TO_CNY : c.amount / USD_TO_CNY;
  const sym = to === 'cny' ? '¥' : '$';
  return `${sym}${amt.toFixed(amt < 1 ? 4 : 2)}`;
};

/** 把花费换算成目标展示币种后的数值（credit 不换算；CNY/USD 互转用参考汇率） */
function convertAmount(c: { currency: AiPricingCurrency; amount: number }, to: 'cny' | 'usd') {
  if (c.currency === 'credit' || c.currency === to) return { amount: c.amount, currency: c.currency as AiPricingCurrency };
  const amount = to === 'cny' ? c.amount * USD_TO_CNY : c.amount / USD_TO_CNY;
  return { amount, currency: to };
}

/**
 * 金额数字滚动动画：数值变化（如流式 token 增长、切换币种）时从旧值缓动到新值，
 * 用 easeOutCubic 做「加金额」效果，避免数字硬跳。
 */
function AnimatedAmount({ value, currency }: { value: number; currency: AiPricingCurrency }) {
  const [display, setDisplay] = useState(value);
  const displayRef = useRef(value);
  const rafRef = useRef<number | null>(null);
  useEffect(() => {
    const from = displayRef.current;
    const to = value;
    if (from === to) return;
    const dur = 480;
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      const cur = from + (to - from) * e;
      displayRef.current = cur;
      setDisplay(cur);
      if (p < 1) rafRef.current = requestAnimationFrame(step);
      else displayRef.current = to;
    };
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(step);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [value]);
  const sym = currency === 'cny' ? '¥' : currency === 'usd' ? '$' : '◆';
  return <>{sym}{display < 1 ? display.toFixed(4) : display.toFixed(2)}</>;
}

/** 常用预设：一键填协议 + 地址 */
const PRESETS: { label: string; protocol: 'openai' | 'anthropic'; baseUrl: string }[] = [
  { label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com' },
  { label: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com' },
  { label: '智谱 GLM', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
  { label: 'Kimi (Moonshot)', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1' },
  { label: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com' },
  { label: '火山引擎方舟', protocol: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
  { label: 'MiniMax', protocol: 'openai', baseUrl: 'https://api.minimax.chat/v1' },
];

/**
 * 输入框左下角「思考强度」滑块的档位，与模型服务档案的 `reasoning` 一一对应。
 * 服务端只有四档（'' 关闭 / low / medium / high），所以这里就是四档，
 * 拉到最右（High）= 滑块最高档，输入框会转成火花色并飘火星（PromptBar 的 data-max 效果）。
 */
const AI_EFFORTS = ['关闭', '低', '中', '高'];
const EFFORT_REASONING: AiProfile['reasoning'][] = ['', 'low', 'medium', 'high'];

type TestStatus = { state: 'idle' | 'testing' | 'ok' | 'fail'; detail?: string };

function ProfileDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const t = useT();
  const [profiles, setProfiles] = useState<AiProfile[]>([]);
  const [activeId, setActiveId] = useState('');
  const [view, setView] = useState<'list' | 'edit'>('list');
  const [draft, setDraft] = useState<AiProfile>({ ...EMPTY_PROFILE });
  const [busy, setBusy] = useState('');
  /** 模型列表拉取的在途标记：用 ref 而非 busy，因为「失焦自动拉取」会先于按钮点击执行，此时 state 还没更新 */
  const loadingModels = useRef(false);
  /** 提交中标记：同理，「保存」与「保存并测试」的 disabled 依赖 busy，快速双击仍可能两次都读到旧值 */
  const savingRef = useRef(false);
  const [tip, setTip] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [modelsOpenSignal, setModelsOpenSignal] = useState(0);
  const [testStatus, setTestStatus] = useState<Record<string, TestStatus>>({});
  /** AI 单轮最大步数：全局配置，从设置页迁到这里，属于「智能助手」而不是「运行参数」 */
  const [stepsText, setStepsText] = useState(String(DEFAULT_AI_MAX_STEPS));
  const [stepsSaving, setStepsSaving] = useState(false);
  /** 全局 token 计量：常态内嵌在「模型服务」弹窗里（不再用按钮展开），打开弹窗即自动加载 */
  const [metering, setMetering] = useState<Awaited<ReturnType<typeof aiApi.globalUsage>> | null>(null);
  const [meterCur, setMeterCur] = useState<'cny' | 'usd'>('cny');
  const loadMetering = async () => {
    setMetering(null);
    try {
      const r = await aiApi.globalUsage();
      setMetering(r);
    } catch { /* ignore */ }
  };

  const reload = useCallback(async () => {
    try {
      const r = await aiApi.listProviders();
      setProfiles(r.profiles);
      setActiveId(r.activeId);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (open) {
      reload();
      void loadMetering();
      setView('list');
      setDraft({ ...EMPTY_PROFILE });
      setTip('');
      setModels([]);
      // 最大步数存在全局配置里，只在打开弹窗时读一次，不在模型档案之间共享草稿
      void api.settings.get()
        .then((r) => setStepsText(String(r.config.aiMaxSteps ?? DEFAULT_AI_MAX_STEPS)))
        .catch(() => { /* 读不到就保留缺省值，不打断编辑模型 */ });
    }
  }, [open, reload]);

  const patch = (p: Partial<AiProfile>) => setDraft((d) => ({ ...d, ...p }));

  /** 最大步数是全局配置，单独保存，不跟模型档案的「保存」绑在一起 */
  const saveMaxSteps = async () => {
    const raw = stepsText.trim();
    const n = Math.floor(Number(raw));
    if (!/^\d+$/.test(raw) || !Number.isFinite(n) || n < 10 || n > 200) {
      toast.error(t('settings.aiStepsRangeError'));
      return;
    }
    setStepsSaving(true);
    try {
      await api.settings.save({ aiMaxSteps: n });
      setStepsText(String(n));
      toast.success(t('ai.maxStepsSaved'));
    } catch (err) {
      toast.error(errText(err) || t('ai.maxStepsSaveFailed'));
    } finally {
      setStepsSaving(false);
    }
  };

  /** 计费配置（兜底默认值，避免 undefined 下表单控件失控） */
  const pr: AiPricing = draft.pricing ?? DEFAULT_PRICING;

  const openEdit = (p: AiProfile | null) => {
    setDraft(p ? { ...p, apiKey: '' } : { ...EMPTY_PROFILE });
    setModels([]);
    setTip('');
    setView('edit');
  };

  /**
   * 保存草稿。新建返回新档案 id，更新返回原 id；失败返回 null。
   *
   * `andTest` 为真时顺带跑一次连接测试，结果记在列表卡片的测试状态里。
   */
  const save = async (andTest: boolean): Promise<string | null> => {
    if (savingRef.current) return null;
    if (!draft.name.trim()) { setTip(t('ai.tipNameRequired')); return null; }
    savingRef.current = true;
    setBusy('save');
    try {
      const saved = draft.id
        ? (await aiApi.updateProvider(draft.id, draft)).profile
        : (await aiApi.saveProvider(draft)).profile;
      /*
       * 新建成功后必须把 id 回写进草稿。
       *
       * 不回写的话 draft.id 一直是空串：之后再点一次「保存」或「保存并测试」，
       * `draft.id ? update : create` 会再次走「新建」分支，于是同一个地址、同一把密钥、
       * 同一个模型被反复插成多份完全一样的档案。
       * 顺带清掉明文密钥——它已经存到服务端了，且后端约定「空密钥 = 未修改，保留已存密钥」。
       */
      setDraft((d) => ({ ...d, id: saved.id, hasKey: saved.hasKey ?? d.hasKey, apiKey: '' }));
      await reload();
      if (andTest) {
        setTestStatus((s) => ({ ...s, [saved.id]: { state: 'testing' } }));
        const t0 = Date.now();
        try {
          const r = await aiApi.testProvider({ ...draft, id: saved.id });
          const ms = Date.now() - t0;
          setTestStatus((s) => ({ ...s, [saved.id]: r.ok
            ? { state: 'ok', detail: `${ms}ms` }
            : { state: 'fail', detail: (resText(r) || t('label.failed')).slice(0, 80) } }));
        } catch (err) {
          setTestStatus((s) => ({ ...s, [saved.id]: { state: 'fail', detail: (errText(err) || t('label.failed')).slice(0, 80) } }));
        }
      }
      return saved.id;
    } catch (err) {
      setTip(errText(err) || t('ai.saveFailed'));
      return null;
    } finally {
      savingRef.current = false;
      setBusy('');
    }
  };

  const testProfile = async (p: AiProfile) => {
    setTestStatus((s) => ({ ...s, [p.id]: { state: 'testing' } }));
    const t0 = Date.now();
    try {
      const r = await aiApi.testProvider({ ...p, id: p.id });
      const ms = Date.now() - t0;
      setTestStatus((s) => ({ ...s, [p.id]: r.ok
        ? { state: 'ok', detail: `${ms}ms` }
        : { state: 'fail', detail: (resText(r) || t('label.failed')).slice(0, 80) } }));
    } catch (err) {
      setTestStatus((s) => ({ ...s, [p.id]: { state: 'fail', detail: (errText(err) || t('label.failed')).slice(0, 80) } }));
    }
  };

  /**
   * 拉取上游模型列表。override 用于把「刚输入、draft 还没跟上」的值喂进来（密钥失焦自动拉取时用）。
   * 地址与密钥先在前端拦一道并给出可操作提示，不然得把草稿发到后端才被告知缺什么。
   */
  const loadModels = async (override?: Partial<AiProfile>) => {
    if (loadingModels.current) return; // 失焦自动拉取与手动点击可能撞在一起，挡住第二次
    const d = { ...draft, ...override };
    if (!d.baseUrl.trim()) { setTip(t('ai.tipFillBaseUrl')); return; }
    if (!(d.apiKey?.trim() || d.hasKey)) { setTip(t('ai.tipFillApiKey')); return; }
    loadingModels.current = true;
    setBusy('models');
    setTip(t('ai.fetchingModels'));
    try {
      const r = await aiApi.fetchModels(d);
      if (r.ok && r.models?.length) {
        setModels(r.models);
        setTip(t('ai.fetchedModels', { n: r.models.length }));
        setModelsOpenSignal((n) => n + 1);
      } else {
        setTip(svcText(r.message)?.slice(0, 100) || t('ai.noModelsFetched'));
      }
    } catch (err) {
      setTip((errText(err) || t('ai.fetchFailed')).slice(0, 100));
    } finally {
      loadingModels.current = false;
      setBusy('');
    }
  };

  /**
   * 填完密钥离开输入框时自动拉一次模型列表，省掉「不知道模型该叫什么」这一步。
   * 仅当四件事同时成立才触发：地址已填、密钥刚填、模型还空着、此前没拉到过——避免反复打上游接口。
   */
  const autoLoadModels = (key: string) => {
    if (busy || !key.trim()) return;
    if (!draft.baseUrl.trim() || draft.model.trim() || models.length) return;
    void loadModels({ apiKey: key });
  };

  /**
   * 套用厂商预设：写显示名称 + 协议 + 地址，并清掉上一家残留的自定义路径与模型列表。
   * 名称只在用户还没填时补上，不覆盖用户自己起的名字。
   * 这些地址已经自带版本段（Kimi 的 /v1、智谱的 /api/paas/v4、方舟的 /api/v3……），
   * 请求路径留空即可——后端会按地址里的版本段推导，不会再重复补一层 /v1。
   */
  const applyPreset = (pre: (typeof PRESETS)[number]) => {
    patch({
      protocol: pre.protocol,
      baseUrl: pre.baseUrl,
      apiPath: '',
      ...(draft.name.trim() ? {} : { name: pre.label }),
      // DeepSeek 预设一键带上官方计费（deepseek 模式实际费率由 computeCost 按官方 UTC 工作日峰谷 + 币种动态计算，下面三项仅为占位、不参与计算）
      ...(pre.label === 'DeepSeek'
        ? { pricing: { mode: 'deepseek', currency: 'cny', inputPerM: 1, outputPerM: 2, cachePerM: 0.1 } as AiPricing }
        : {}),
    });
    setModels([]);
    setTip(t('ai.presetApplied', { vendor: pre.label }));
  };

  const copyProfile = async (p: AiProfile) => {
    try {
      await aiApi.copyProvider(p.id);
      await reload();
    } catch { /* ignore */ }
  };

  const removeProfile = async (p: AiProfile) => {
    if (!window.confirm(t('ai.confirmDeleteProfile', { name: p.name }))) return;
    try {
      await aiApi.deleteProvider(p.id);
      await reload();
    } catch { /* ignore */ }
  };

  const activate = async (id: string) => {
    if (!id || id === activeId) return;
    await aiApi.activateProvider(id);
    await reload();
  };

  const statusLine = (p: AiProfile) => {
    const st = testStatus[p.id] || { state: 'idle' as const };
    if (st.state === 'testing') return { icon: <Loader2 className="h-3 w-3 animate-spin text-teal-500" />, text: t('ai.testing'), cls: 'text-slate-500' };
    if (st.state === 'ok') return { icon: <CheckCircle2 className="h-3 w-3 text-emerald-500" />, text: st.detail || t('ai.normal'), cls: 'text-emerald-600' };
    if (st.state === 'fail') return { icon: <XCircle className="h-3 w-3 text-rose-500" />, text: st.detail || t('label.failed'), cls: 'text-rose-600' };
    return { icon: null, text: t('ai.untested'), cls: 'text-slate-400' };
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-tour="ai-profile" className="max-h-[88dvh] max-w-2xl overflow-y-auto kk-scroll">
        {/* Token 计量常态内联显示（见下方列表视图），打开弹窗即自动加载，不再需要按钮展开 */}
          <>
            <DialogHeader>
              <DialogTitle>{view === 'edit' ? (draft.id ? t('ai.editModel') : t('ai.addModel')) : t('ai.modelService')}</DialogTitle>
            </DialogHeader>

            {view === 'list' ? (
          <div className="space-y-3">
            <div className="rounded-xl border border-border bg-foreground/[0.03] p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-sm font-medium text-foreground">{t('ai.tokenMetering')}</span>
              </div>
                {metering ? (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>{t('ai.displayCurrency')}</span>
                      <div className="inline-flex overflow-hidden rounded-full border border-border/60">
                        <button type="button" onClick={() => setMeterCur('cny')} className={cn('px-3 py-1 transition-colors', meterCur === 'cny' ? 'bg-teal-500 text-white' : 'text-muted-foreground hover:bg-foreground/5')}>{t('ai.cny')}</button>
                        <button type="button" onClick={() => setMeterCur('usd')} className={cn('px-3 py-1 transition-colors', meterCur === 'usd' ? 'bg-teal-500 text-white' : 'text-muted-foreground hover:bg-foreground/5')}>{t('ai.usd')}</button>
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      {metering.perProfile.map((pp) => {
                        const ca = pp.cost ? convertAmount(pp.cost, meterCur) : null;
                        return (
                          <div key={pp.profileId} className="rounded-lg border border-border bg-foreground/5 px-2.5 py-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="min-w-0 flex-1 truncate font-medium text-foreground">{pp.name}</span>
                              {ca && <span className="shrink-0 font-medium text-teal-600"><AnimatedAmount value={ca.amount} currency={ca.currency} /></span>}
                            </div>
                            <div className="mt-0.5 text-[11px] text-muted-foreground">
                              {t('ai.usageLine', { input: fmtTk(pp.usage.input), output: fmtTk(pp.usage.output), cached: fmtTk(pp.usage.cached), sessions: pp.sessions })}
                              {pp.cost && pp.cost.currency !== 'credit' && pp.cost.currency !== meterCur && (
                                <span className="ml-1">{t('ai.originalCost', { x: formatCost(pp.cost) })}</span>
                              )}
                              {!pp.cost && <span className="ml-1 text-slate-400">{t('ai.noBilling')}</span>}
                            </div>
                          </div>
                        );
                      })}
                      {metering.perProfile.length === 0 && (
                        <div className="py-8 text-center text-sm text-slate-400">{t('ai.noUsageData')}</div>
                      )}
                    </div>
                    <div className="flex items-center justify-between border-t border-border pt-2 text-xs">
                      <span className="text-muted-foreground">{t('ai.globalTotal')}</span>
                      <span className="font-medium text-foreground">
                        {t('ai.usageLineNoSessions', { input: fmtTk(metering.totals.input), output: fmtTk(metering.totals.output), cached: fmtTk(metering.totals.cached) })}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="py-10 text-center text-sm text-slate-400">{t('label.loading')}</div>
                )}
              </div>
            <div className="flex justify-center">
              <Button size="sm" className="w-full" data-tour="ai-profile-add" onClick={() => openEdit(null)}><Plus className="h-3.5 w-3.5" /> {t('ai.addModel')}</Button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {profiles.map((p) => {
                const st = statusLine(p);
                return (
                  <div
                    key={p.id}
                    className={cn(
                      'rounded-xl border bg-white/70 p-3',
                      p.id === activeId ? 'border-teal-400 ring-1 ring-teal-200' : 'border-slate-200',
                    )}
                  >
                    <div className="flex items-center gap-1.5">
                      <button type="button" className="min-w-0 flex-1 truncate text-left text-sm font-medium text-slate-800" title={t('ai.clickToSetCurrent')} onClick={() => activate(p.id)}>
                        {p.name}
                      </button>
                      <span className="flex shrink-0 items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] text-slate-500">
                        <span className={cn('h-1.5 w-1.5 rounded-full', p.protocol === 'openai' ? 'bg-teal-500' : 'bg-amber-500')} />
                        {p.protocol === 'openai' ? 'OpenAI' : 'Anthropic'}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-xs text-slate-400">{p.model || t('ai.noModelSet')}</div>
                    <div className={cn('mt-2 flex items-center gap-1 rounded-md bg-slate-100/80 px-2 py-1 text-[11px]', st.cls)}>
                      {st.icon}
                      <span className="truncate">{p.id === activeId ? t('ai.currentlyUsing') : ''}{st.text}</span>
                    </div>
                    <div className="mt-2 flex flex-wrap justify-center gap-1">
                      <Button variant="ghost" size="sm" className="h-7 px-2.5 text-xs" disabled={testStatus[p.id]?.state === 'testing'} onClick={() => testProfile(p)}>{t('ai.test')}</Button>
                      <Button variant="ghost" size="sm" className="h-7 px-2.5 text-xs" onClick={() => openEdit(p)}>{t('btn.edit')}</Button>
                      <Button variant="ghost" size="sm" className="h-7 px-2.5 text-xs" onClick={() => copyProfile(p)}>{t('btn.copy')}</Button>
                      <Button variant="ghost" size="sm" className="h-7 px-2.5 text-xs text-rose-500 hover:text-rose-600" onClick={() => removeProfile(p)}>{t('btn.delete')}</Button>
                    </div>
                  </div>
                );
              })}
              {!profiles.length && (
                <div className="col-span-full py-8 text-center text-sm text-slate-400">{t('ai.noModelsHint')}</div>
              )}
            </div>
          </div>
        ) : (
          <div data-tour="ai-profile-edit" className="space-y-3">
            <div data-tour="ai-profile-preset" className="flex flex-wrap gap-1.5">
              {PRESETS.map((pre) => (
                <button
                  key={pre.label}
                  type="button"
                  title={t('ai.presetTitle', { proto: pre.protocol === 'openai' ? t('ai.openaiCompatible') : 'Anthropic', url: pre.baseUrl })}
                  onClick={() => applyPreset(pre)}
                  className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-600 hover:border-teal-300 hover:text-teal-700"
                >
                  {pre.label}
                </button>
              ))}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.displayName')}</span>
                <Input value={draft.name} onChange={(e) => patch({ name: e.target.value })} placeholder={t('ai.namePlaceholder')} />
              </label>
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.requestProtocol')}</span>
                <Select value={draft.protocol} onValueChange={(v) => patch({ protocol: v as AiProfile['protocol'] })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="openai">{t('ai.openaiCompatible')}</SelectItem>
                    <SelectItem value="anthropic">Anthropic</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              <label className="space-y-1 text-xs text-slate-500 sm:col-span-2">
                <span>{t('ai.serverAddress')}</span>
                <Input value={draft.baseUrl} onChange={(e) => patch({ baseUrl: e.target.value })} placeholder="https://api.openai.com" />
              </label>
              <label className="space-y-1 text-xs text-slate-500">
                <span>API Key</span>
                <Input
                  type="password"
                  value={draft.apiKey || ''}
                  onChange={(e) => patch({ apiKey: e.target.value })}
                  onBlur={(e) => autoLoadModels(e.target.value)}
                  placeholder={draft.hasKey ? t('tip.saved') : 'sk-…'}
                />
              </label>
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.requestPath')}</span>
                <Input value={draft.apiPath} onChange={(e) => patch({ apiPath: e.target.value })} placeholder="/v1/chat/completions" />
              </label>
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.modelName')}</span>
                <div className="flex gap-1.5">
                  <Combobox
                    className="min-w-0 flex-1"
                    value={draft.model}
                    onChange={(v) => patch({ model: v })}
                    options={models}
                    openSignal={modelsOpenSignal}
                    placeholder="gpt-4o"
                    emptyHint={t('ai.emptyHintModels')}
                  />
                  <Button type="button" variant="outline" size="sm" className="h-9 shrink-0" disabled={busy !== ''} onClick={() => { void loadModels(); }}>
                    {t('ai.fetchModels')}
                  </Button>
                </div>
              </label>
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.reasoningEffort')}</span>
                <Select value={draft.reasoning || 'off'} onValueChange={(v) => patch({ reasoning: v === 'off' ? '' : v as AiProfile['reasoning'] })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="off">{t('ai.notSet')}</SelectItem>
                    <SelectItem value="low">Low</SelectItem>
                    <SelectItem value="medium">Medium</SelectItem>
                    <SelectItem value="high">High</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.maxOutputTokens')}</span>
                <Input type="number" value={draft.maxTokens} onChange={(e) => patch({ maxTokens: Number(e.target.value) })} placeholder={t('ai.leaveBlankDefault')} />
                {draft.reasoning ? (
                  <span className="block pt-0.5 text-[10px] leading-relaxed text-amber-600">
                    {t('ai.reasoningCountsTo', { v: draft.reasoning })}
                  </span>
                ) : null}
              </label>
              <label className="space-y-1 text-xs text-slate-500 sm:col-span-2">
                <span>{t('ai.billingMode')}</span>
                <Select value={pr.mode} onValueChange={(v) => patch({ pricing: { ...pr, mode: v as AiPricing['mode'] } })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="custom">{t('ai.customRate')}</SelectItem>
                    <SelectItem value="deepseek">{t('ai.deepseekOfficialBilling')}</SelectItem>
                  </SelectContent>
                </Select>
              </label>
              {pr.mode === 'deepseek' ? (
                <div className="rounded-lg border border-teal-200 bg-foreground/5 px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground sm:col-span-2">
                  {t('ai.deepseekNote1')}<span className="font-medium text-foreground">{t('ai.deepseekPeakTime')}</span>{t('ai.deepseekNote2')}<span className="font-medium text-foreground">deepseek-v4-flash</span>{t('ai.deepseekNote3')}<span className="font-medium text-foreground">deepseek-v4-pro</span>{t('ai.deepseekNote4')}
                </div>
              ) : (
                <>
                  <label className="space-y-1 text-xs text-slate-500">
                    <span>{t('ai.currencyUnit')}</span>
                    <Select value={pr.currency} onValueChange={(v) => patch({ pricing: { ...pr, currency: v as AiPricingCurrency } })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="cny">{t('ai.currencyCny')}</SelectItem>
                        <SelectItem value="usd">{t('ai.currencyUsd')}</SelectItem>
                        <SelectItem value="credit">{t('ai.currencyCredit')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="space-y-1 text-xs text-slate-500">
                    <span>{t('ai.inputPerM')}</span>
                    <Input type="number" value={pr.inputPerM || ''} onChange={(e) => patch({ pricing: { ...pr, inputPerM: Number(e.target.value) } })} placeholder="0" />
                  </label>
                  <label className="space-y-1 text-xs text-slate-500">
                    <span>{t('ai.outputPerM')}</span>
                    <Input type="number" value={pr.outputPerM || ''} onChange={(e) => patch({ pricing: { ...pr, outputPerM: Number(e.target.value) } })} placeholder="0" />
                  </label>
                  <label className="space-y-1 text-xs text-slate-500">
                    <span>{t('ai.cachePerM')}</span>
                    <Input type="number" value={pr.cachePerM || ''} onChange={(e) => patch({ pricing: { ...pr, cachePerM: Number(e.target.value) } })} placeholder="0" />
                  </label>
                </>
              )}
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.timeoutMs')}</span>
                <Input type="number" value={draft.timeoutMs} onChange={(e) => patch({ timeoutMs: Number(e.target.value) })} />
              </label>
              <label className="space-y-1 text-xs text-slate-500">
                <span>{t('ai.retryCount')}</span>
                <Input type="number" value={draft.retryCount} onChange={(e) => patch({ retryCount: Number(e.target.value) })} />
              </label>
              {draft.protocol === 'anthropic' && (
                <label className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/60 px-2.5 py-2 text-xs text-slate-600 sm:col-span-2">
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5 accent-teal-500"
                    checked={draft.promptCache !== false}
                    onChange={(e) => patch({ promptCache: e.target.checked })}
                  />
                  <span>{t('ai.promptCacheHint')}</span>
                </label>
              )}
              <label data-tour="ai-profile-vision" className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50/60 px-2.5 py-2 text-xs text-slate-600 sm:col-span-2">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-teal-500"
                  checked={draft.vision === true}
                  onChange={(e) => patch({ vision: e.target.checked })}
                />
                <span>
                  {t('ai.visionDesc')}
                  <span className="block pt-0.5 text-[10px] leading-relaxed text-slate-400">
                    {t('ai.visionNote')}
                  </span>
                </span>
              </label>
              <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-slate-50/60 px-2.5 py-2 sm:col-span-2">
                <label className="min-w-0 flex-1 space-y-1 text-xs text-slate-500">
                  <span>
                    {t('settings.aiMaxSteps')}
                    <span className="ml-1 text-[10px] text-slate-400">({t('ai.globalSetting')})</span>
                  </span>
                  <Input
                    inputMode="numeric"
                    autoComplete="off"
                    value={stepsText}
                    aria-label={t('settings.aiMaxSteps')}
                    onChange={(e) => setStepsText(e.target.value)}
                    onBlur={() => {
                      const n = Math.floor(Number(stepsText.trim()));
                      if (/^\d+$/.test(stepsText.trim()) && Number.isFinite(n) && n >= 10 && n <= 200) {
                        setStepsText(String(n));
                      }
                    }}
                    placeholder={String(DEFAULT_AI_MAX_STEPS)}
                  />
                  <span className="block text-[10px] leading-relaxed text-slate-400">{t('settings.aiStepsHint')}</span>
                </label>
                <Button variant="outline" size="sm" disabled={stepsSaving} onClick={() => { void saveMaxSteps(); }}>
                  {t('ai.maxStepsApply')}
                </Button>
              </div>
            </div>
            {tip && <div className="rounded-md bg-slate-100 px-2.5 py-1.5 text-xs text-slate-600">{tip}</div>}
            <div className="flex justify-end gap-2">
              {/* 两个保存按钮成功后都回到列表：一是避免停在编辑页被反复点，二是测试结果本就展示在列表卡片上 */}
              <Button variant="outline" size="sm" onClick={() => setView('list')}>{t('btn.cancel')}</Button>
              <Button variant="outline" size="sm" disabled={busy !== ''} onClick={() => { void save(true).then((id) => { if (id) setView('list'); }); }}>{t('ai.saveAndTest')}</Button>
              <Button size="sm" disabled={busy !== ''} onClick={() => { void save(false).then((id) => { if (id) setView('list'); }); }}>{t('btn.save')}</Button>
            </div>
          </div>
        )}
          </>
      </DialogContent>
    </Dialog>
    </>
  );
}

// ---------- 主页面 ----------

export default function AIPage() {
  const t = useT();
  const [view, setView] = useState<'list' | 'chat'>('list');
  const [sessions, setSessions] = useState<AiSessionMeta[]>([]);
  const [activeId, setActiveId] = useState('');
  const [session, setSession] = useState<AiSessionFull | null>(null);
  const [running, setRunning] = useState(false);
  const [input, setInput] = useState('');
  const [configOpen, setConfigOpen] = useState(false);
  /** 会话列表的「重命名 / 删除」走自定义弹窗，不再用浏览器原生的 prompt / confirm */
  const [renameTarget, setRenameTarget] = useState<AiSessionMeta | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<AiSessionMeta | null>(null);
  /** 新会话首次访问：弹出「准备干什么」选择（内置人设 / 自由模式），选完即关闭，不再出现 */
  const [modePicker, setModePicker] = useState<{ id: string } | null>(null);
  /** 命令执行授权弹窗：SSE 收到 exec_auth_required 时入队，逐条让用户决定 */
  const [execAuthQueue, setExecAuthQueue] = useState<Array<{ id: string; sessionId: string; command: string }>>([]);
  const [execAuthBusy, setExecAuthBusy] = useState(false);
  // 过程时间线：文本 / 工具卡 / 思考 / 重试 按发生顺序排列，到点定格
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [errorText, setErrorText] = useState('');
  /** 过程定格：本轮结束后状态条留在原位（已完成含恢复次数与耗时 / 执行中断） */
  // 完成态仅作本地标记，不再单独渲染一个“结果框”（耗时已在气泡内、用量已在输入区数据栏）；刷新后自然不残留。
  const [, setTurnOutcome] = useState<{ kind: 'done' | 'error'; retries: number; durationMs?: number } | null>(null);
  /** 本会话累计 token 用量：base 来自落库消息（刷新后恢复），stream 来自本轮实时事件 */
  const [baseUsage, setBaseUsage] = useState<TurnUsage>({ ...ZERO_USAGE });
  const [streamUsage, setStreamUsage] = useState<TurnUsage | null>(null);
  const [profiles, setProfiles] = useState<AiProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState('');
  const [serverRunningIds, setServerRunningIds] = useState<string[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  // 底部输入区（悬浮玻璃层）：实测高度，用于给消息滚动区让出等价底部留白，
  // 让消息能滚到输入区「背后」透过玻璃显示，而不是被切在输入区上缘。
  const composerRef = useRef<HTMLDivElement | null>(null);
  // 计费条 / 排队条 / 写入台账等动态块单独包一层，便于整体控制间距与滚动
  const [composerH, setComposerH] = useState(104);
  // 用户是否贴在底部：输出过程中上滑查看历史时，不被自动滚底强行拽回
  const atBottomRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  // 量 composer 的实际总高度作为底部留白，动态块（写入台账 / 用量条 / 排队条）也算进去。
  // 此前把动态块高度从 composerH 里扣掉，让消息从玻璃背后透出；但面板一出现，
  // 消息就钻到面板后面，和输入区视觉上叠成一层，台账和用量条还会盖住最后一条消息。
  // 现在留白按真实高度算，块出现/消失由 ResizeObserver 与 useLayoutEffect 实时同步，
  // 不会再出现「刷新新数据后凭空多出 60px」——那次的根因是没有实时测量，不是扣块本身。
  const measureComposer = useCallback(() => {
    const el = composerRef.current;
    if (!el) return;
    const h = el.offsetHeight;
    setComposerH(h > 0 ? h : 104);
  }, []);
  // 实时测量输入区高度，给滚动区底部留白 = 输入区高度 + 间距，
  // 这样最后一条消息可以完整停在输入区上方，且滚动时消息会从输入区玻璃「背后」穿过。
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    measureComposer();
    const ro = new ResizeObserver(measureComposer);
    ro.observe(el);
    // 移动端软键盘收起 / 视口高度变化会让 composer 高度瞬时偏大，监听 visualViewport 与 window resize 再测一次校准，
    // 避免「预留位越积越大、必须刷新才恢复」的问题。
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const onViewport = () => measureComposer();
    vv?.addEventListener('resize', onViewport);
    vv?.addEventListener('scroll', onViewport);
    window.addEventListener('resize', onViewport);
    return () => {
      ro.disconnect();
      vv?.removeEventListener('resize', onViewport);
      vv?.removeEventListener('scroll', onViewport);
      window.removeEventListener('resize', onViewport);
    };
  }, [measureComposer]);
  // 对话结束（running 由 true 转 false，移动端常伴随软键盘收起）后，composer 高度可能仍在回落，
  // 错峰多测几次校准，彻底消除「完成对话后预留位一点点变大」的累积漂移。
  useEffect(() => {
    if (running) return;
    const t1 = setTimeout(measureComposer, 120);
    const t2 = setTimeout(measureComposer, 320);
    const t3 = setTimeout(measureComposer, 640);
    return () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); };
  }, [running, measureComposer]);
  // 时间线节点稳定 id（避免索引 key 在插入/重建时错位、重复渲染）
  const tlIdRef = useRef(0);
  const tlId = () => `tl${++tlIdRef.current}`;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // —— 指令排队：running 期间发送的指令先进队列，本轮干净结束后自动派发队首 ——
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const queueRef = useRef<QueueItem[]>([]);
  const activeIdRef = useRef('');
  const seqRef = useRef(0);
  // —— 本轮实时耗时（秒），随 running 起止 ——
  const [elapsed, setElapsed] = useState(0);
  // —— 输入框里挂起的文件：只存元信息与已读文本，发送时才随指令提交 ——
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  // —— 挂起的图片：另开一个池子，因为它的通道（base64 多模态块）和文本文件完全不同 ——
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  /** 是否有文件正被拖到本页上方（用于显示松手提示） */
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** 技能包导入用的隐藏文件选择器（与附件选择器分开，accept 限定 zip / md） */
  const skillInputRef = useRef<HTMLInputElement>(null);
  /** 本轮对话模式：勾选制，默认 = 默认模式（可写）；plan = 只读拟计划；ask = 只读答题。
   *  粘滞保留，用户可随时在指令面板里切换或关掉。 */
  const [mode, setMode] = useState<AiMode>('default');
  /** 已安装技能列表（来自后端 data/skills/） */
  const [skills, setSkills] = useState<SkillMetaLite[]>([]);
  /** 已「加载」（勾选）的技能名：只有这些会注入 prompt；不勾选就不注入，导入≠加载 */
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  /**
   * dragenter / dragleave 的嵌套计数。
   * 拖过子元素时这两个事件会成对冒泡上来，只看单次 leave 会把高亮闪没；
   * 用深度计数才能准确判断「真的离开了整个容器」。
   */
  const dragDepth = useRef(0);
  /** 写入台账：角标与悬浮窗共用一份状态，面板关闭时轮询仍继续 */
  const writesLedger = useAiWritesLedger();
  const [writesOpen, setWritesOpen] = useState(false);
  /** 角标只数「还能操作的」：待应用 + 未回滚的已应用记录 */
  const writesBadge = writesLedger.pending.length + writesLedger.revertable.length;

  /**
   * 服务端是否仍在跑本轮。
   *
   * 刷新 / 切走再回来时本地 `running` 必为 false（SSE 挂在原请求上早断了），但服务端可能
   * 还在执行——只能看服务端内存运行标记 `runningIds`（由 sessions 接口的 `running` 同步），
   * 否则出现「明明在跑，界面却当空闲」的假空闲。
   *
   * 不用落库的 `session.status === 'running'`：进程异常退出会残留 running，内存标记不会。
   */
  const serverRunning = !!activeId && serverRunningIds.includes(activeId);
  /** 「本轮正在进行」的唯一判定：本地有流 or 服务端在跑。UI 一律用它，不要再用裸 running */
  const busy = running || serverRunning;
  /** 当前要显示的会话累计用量：本轮有实时数据就用实时的，否则用落库累计 */
  const liveUsage = streamUsage ?? baseUsage;
  // 数据栏（liveUsage）出现/消失会让输入区整体变高或变矮；在布局提交后同步补测一次，
  // 避免 composerH 滞后一帧导致底部预留不足、最末的「耗时」又被输入框玻璃的阴影/模糊盖住。
  // 只用同步测量、不再加 rAF 复测：rAF 会捕获键盘收起等过渡态的瞬时大值，是移动端预留位累积漂移的元凶之一。
  // 必须放在 liveUsage 声明之后——依赖数组里的 liveUsage 在渲染期求值，提前引用会触发 TDZ 崩溃。
  useLayoutEffect(() => {
    measureComposer();
  }, [liveUsage, measureComposer]);

  // 两种视图都注入全局置顶栏：会话视图多一个返回键；写入台账与配置按钮始终在右上角
  usePageHeader(() => {
    const writesButton = (
      <Button
        variant="ghost"
        size="icon"
        className="relative h-8 w-8"
        title={t('ai.pwOpen')}
        aria-label={t('ai.pwOpen')}
        data-tour="ai-writes-ledger"
        onClick={() => setWritesOpen(true)}
      >
        <ClipboardList className="h-4 w-4" />
        {writesBadge > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-teal-500 px-0.5 text-[9px] font-semibold leading-none text-white">
            {writesBadge > 99 ? '99+' : writesBadge}
          </span>
        )}
      </Button>
    );
    return view === 'chat'
      ? {
          title: session?.title || t('ai.conversation'),
          leading: (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0 text-slate-600 hover:bg-white/35"
              title={t('ai.backToChatList')}
              aria-label={t('ai.backToChatList')}
              data-tour="ai-back"
              onClick={backToList}
            >
              <ArrowLeft className="h-4 w-4" />
            </Button>
          ),
          actions: (
            <>
              {busy && <Loader2 className="mr-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-teal-500" />}
              {writesButton}
              <Button variant="ghost" size="icon" className="h-8 w-8" title={t('ai.upstreamConfig')} aria-label={t('ai.upstreamConfig')} data-tour="ai-config" onClick={() => setConfigOpen(true)}>
                <Settings2 className="h-4 w-4" />
              </Button>
            </>
          ),
        }
      : {
          title: 'AI',
          actions: (
            <>
              {writesButton}
              <Button variant="ghost" size="icon" className="h-8 w-8" title={t('ai.upstreamConfig')} aria-label={t('ai.upstreamConfig')} data-tour="ai-config" onClick={() => setConfigOpen(true)}>
                <Settings2 className="h-4 w-4" />
              </Button>
            </>
          ),
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, session?.title, busy, writesBadge, t]);

  const refreshSessions = useCallback(async () => {
    try {
      const r = await aiApi.listSessions();
      setSessions(r.sessions);
      setServerRunningIds(r.runningIds || []);
      return r;
    } catch { return null; }
  }, []);

  const loadProfiles = useCallback(async () => {
    try {
      const r = await aiApi.listProviders();
      setProfiles(r.profiles);
      setActiveProfileId(r.activeId);
    } catch { /* ignore */ }
  }, []);

  const currentProfileId = resolveCurrentProfileId(session?.profileId, activeProfileId, profiles.map((p) => p.id));
  const currentProfile = profiles.find((p) => p.id === currentProfileId) || null;

  /**
   * 底部计费条：用「含本轮实时」的累计用量（liveUsage 已是 落库累计 + 本轮流 的合集），
   * 因此流式进行中也会随 token 增长实时刷新，并触发金额动画。仅本会话、非全局。
   */
  const sessionCost = useMemo(
    () => (currentProfile ? computeCost(liveUsage, currentProfile) : null),
    [liveUsage.input, liveUsage.output, liveUsage.cached, liveUsage.cacheWrite, currentProfile],
  );
  const cacheHitPct = liveUsage.input > 0 ? Math.round((liveUsage.cached / liveUsage.input) * 100) : 0;

  /**
   * 切换本会话使用的模型服务。
   *
   * 两处都要写：`activateProvider` 更新全局「当前使用」（新建会话时取它），
   * `updateSession` 把档案记到本会话上（会话级优先，一个会话可以有自己的模型）。
   * 本地先乐观更新，菜单与按钮立刻反映选择；写库失败则回滚并明确报出来——
   * 此前这里是 `catch {}` 静默吞错，写入一旦失败，界面看着像已切换、刷新后却回到旧值，
   * 表现出来就是「选了不记忆」。
   */
  const switchProfile = async (id: string) => {
    if (!id || id === currentProfileId) return;
    const prevSession = session;
    setSession((prev) => (prev ? { ...prev, profileId: id } : prev));
    try {
      await aiApi.activateProvider(id);
      if (prevSession) await aiApi.updateSession(prevSession.id, { profileId: id });
      await loadProfiles();
    } catch (err) {
      setSession(prevSession);
      setErrorText(t('ai.switchModelFailed', { msg: errText(err) }));
    }
  };

  const currentEffort = AI_EFFORTS[Math.max(0, EFFORT_REASONING.indexOf(currentProfile?.reasoning ?? ''))];

  /**
   * 改本会话所用模型服务的思考强度。
   * reasoning 是**档案级**字段（后端按它决定 reasoning_effort / thinking 预算），
   * 所以这里走 updateProvider 写回档案；先乐观更新让滑块立刻跟手，失败则拉回服务端真值。
   */
  const changeEffort = async (label: string) => {
    const idx = AI_EFFORTS.indexOf(label);
    if (idx < 0 || !currentProfile) return;
    const value = EFFORT_REASONING[idx];
    if (currentProfile.reasoning === value) return;
    const id = currentProfile.id;
    setProfiles((prev) => prev.map((p) => (p.id === id ? { ...p, reasoning: value } : p)));
    try {
      await aiApi.updateProvider(id, { reasoning: value });
    } catch (err) {
      void loadProfiles();
      setErrorText(t('ai.switchEffortFailed', { msg: errText(err) }));
    }
  };

  /**
   * 模型配置弹窗的开合处理。
   *
   * 关闭时必须刷新主界面的档案列表与当前选中：弹窗里可能刚新增 / 删除 / 换过档案，
   * 不同步的话左下角的模型菜单仍是旧数据——刚添加的模型要刷新整个页面才看得见，
   * 用户只能再打开配置界面去选，这正是「左下角选不了自己的模型」的来源。
   */
  const onConfigOpenChange = (open: boolean) => {
    setConfigOpen(open);
    if (!open) {
      void loadProfiles();
      void refreshSessions();
    }
  };

  // 2 秒进度轮询会反复拉同一份会话；内容没变时跳过 setState，
  // 否则整张消息列表（Markdown / StepCard / 文件网格）每 2 秒全量重算，长时间执行会越来越卡。
  const sessionJsonRef = useRef('');
  const loadSession = useCallback(async (id: string): Promise<AiSessionFull | null> => {
    try {
      const r = await aiApi.getSession(id);
      const json = JSON.stringify(r.session);
      if (json !== sessionJsonRef.current) {
        sessionJsonRef.current = json;
        setSession(r.session);
        // 会话累计用量以落库消息为准（刷新 / 切回都靠它恢复）
        setBaseUsage(sumUsage(r.session.messages));
      }
      // 顺带把服务端权威的运行标记同步进运行列表：刷新后靠它把界面恢复成「执行中」
      setServerRunningIds((prev) => {
        const has = prev.includes(id);
        if (r.running && !has) return [...prev, id];
        if (!r.running && has) return prev.filter((x) => x !== id);
        return prev;
      });
      return r.session;
    } catch { return null; }
  }, []);

  /** 拉取已安装技能列表 */
  const loadSkills = useCallback(async () => {
    try {
      const r = await aiApi.listSkills();
      setSkills(r.skills || []);
    } catch { /* ignore */ }
  }, []);

  /** 读文件为 base64（技能包可能较大，分块拼避免调用栈爆掉） */
  const readFileAsBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        const buf = fr.result as ArrayBuffer;
        const bytes = new Uint8Array(buf);
        let bin = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)) as unknown as number[]);
        }
        resolve(btoa(bin));
      };
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(file);
    });

  /** 选中技能文件后：base64 上传导入，成功后刷新列表 */
  const importSkillFiles = useCallback(async (files: File[]) => {
    for (const file of files) {
      try {
        const b64 = await readFileAsBase64(file);
        const r = await aiApi.importSkill(file.name, b64);
        toast.success(t('ai.importedSkills', { n: r.imported.length, names: r.imported.map((s) => s.displayName).join('、') }));
      } catch (err) {
        toast.error(t('ai.importSkillFailed', { name: file.name, msg: errText(err) }));
      }
    }
    await loadSkills();
  }, [loadSkills]);

  /** 删除一个技能 */
  const deleteSkillByName = useCallback(async (name: string) => {
    try {
      await aiApi.deleteSkill(name);
      setSkills((prev) => prev.filter((s) => s.name !== name));
      toast.success(t('ai.skillDeleted'));
    } catch (err) {
      toast.error(t('ai.deleteFailed', { msg: errText(err) }));
    }
  }, []);

  /** 指令面板里的模式勾选：plan / ask 互斥，再点一次当前项即回到默认 */
  const toggleMode = useCallback((which: 'plan' | 'ask') => {
    setMode((prev) => {
      if (which === 'plan') return prev === 'plan' ? 'default' : 'plan';
      return prev === 'ask' ? 'default' : 'ask';
    });
  }, []);

  /** 指令面板里点击技能 = 切换「加载 / 卸载」；只有加载的才注入 prompt */
  const toggleSkill = useCallback((name: string) => {
    setSelectedSkills((prev) => (prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]));
  }, []);

  /** 技能被删除时，若它正处于加载态要一并卸掉，避免向后端传一个不存在的技能名 */
  const deleteSkillSafe = useCallback(async (name: string) => {
    await deleteSkillByName(name);
    setSelectedSkills((prev) => prev.filter((n) => n !== name));
  }, [deleteSkillByName]);

  const clearLive = () => {
    setTimeline([]);
    setErrorText('');
    setTurnOutcome(null);
    // 挂起的命令授权属于当前这一轮流：换会话 / 停止 / 新一轮开始都必须清掉，
    // 否则旧会话的授权弹窗会跟着切换到新会话，用户点同意时请求早已超时。
    setExecAuthQueue([]);
    setExecAuthBusy(false);
    // 实时用量归零：此后统一显示落库的会话累计，避免两套数字打架
    setStreamUsage(null);
  };

  useEffect(() => {
    refreshSessions();
    loadProfiles();
    void loadSkills();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // activeIdRef：供 driveStream 收尾时判断「是否仍停留在本会话」
  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);

  // 本轮实时计时：running 开始时归零并逐秒递增
  useEffect(() => {
    if (!running) { setElapsed(0); return; }
    const t0 = Date.now();
    setElapsed(0);
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [running]);

  // —— 挂起附件的增删 ——
  /** 读取并挂上文件：图片走单独的图片通道，其余按文本读。
   *  读不了（过大 / 二进制 / 非 UTF-8 / 不支持的图片格式）的逐个说明原因，不静默吞掉。 */
  const addFiles = async (incoming: File[]) => {
    if (!incoming.length) return;
    const problems: string[] = [];
    const images = incoming.filter(isImageFile);
    const texts = incoming.filter((f) => !isImageFile(f));
    if (images.length) {
      const r = await readPendingImages(images, pendingImages);
      if (r.images.length) setPendingImages((prev) => [...prev, ...r.images]);
      problems.push(...r.problems);
    }
    if (texts.length) {
      const r = await readPendingFiles(texts, pendingFiles);
      if (r.files.length) setPendingFiles((prev) => [...prev, ...r.files]);
      problems.push(...r.problems);
    }
    if (problems.length) toast.error(problems.join('；'));
  };
  const removeFile = (name: string) => {
    setPendingFiles((prev) => prev.filter((f) => f.name !== name));
  };
  const removeImage = (name: string) => {
    setPendingImages((prev) => prev.filter((f) => f.name !== name));
  };

  // 拖放：只认「拖的是文件」，拖文字/链接进来不劫持
  const dragHasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types || []).includes('Files');
  const onDragEnter = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragOver(true);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault(); // 少了这句浏览器不会派发 drop
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  };
  const onDrop = (e: React.DragEvent) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    void addFiles(Array.from(e.dataTransfer.files || []));
  };

  /**
   * 全局兜底：拖到卡片外一点，浏览器默认行为是「打开这个文件」——
   * 整个应用会被导航走，正在跑的会话也就没了。这里一律拦掉。
   * 只在本页挂载期间生效，卸载即清理。
   */
  useEffect(() => {
    const block = (e: DragEvent) => { e.preventDefault(); };
    window.addEventListener('dragover', block);
    window.addEventListener('drop', block);
    return () => {
      window.removeEventListener('dragover', block);
      window.removeEventListener('drop', block);
    };
  }, []);

  // —— 排队指令管理 ——
  // 图片与文件一样必须随队列带走：入队那一刻不清空，派发时才能原样发出
  const enqueueCmd = (text: string, files: PendingFile[], images: PendingImage[], m: AiMode = 'default', sk: string[] = []) => {
    seqRef.current += 1;
    queueRef.current = [...queueRef.current, { id: seqRef.current, text, files, images, mode: m, skills: sk }];
    setQueue(queueRef.current);
  };
  /** 撤回：把这条排队消息从队列移除 */
  const withdrawQueued = (id: number) => {
    queueRef.current = queueRef.current.filter((q) => q.id !== id);
    setQueue(queueRef.current);
  };
  /** 修改：从队列移除并把内容与附件一并填回输入框 */
  const editQueued = (item: QueueItem) => {
    queueRef.current = queueRef.current.filter((q) => q.id !== item.id);
    setQueue(queueRef.current);
    setInput(item.text);
    setPendingFiles(item.files.length ? [...item.files] : []);
    setPendingImages(item.images.length ? [...item.images] : []);
    taRef.current?.focus();
  };

  // 兜底派发：空闲 + 队列非空 + 会话无错误时自动派出队首
  // （覆盖：返回列表再回来、轮次收尾未接上、服务端跑完而本地早已脱离等场景）
  useEffect(() => {
    if (view !== 'chat' || busy || !activeId) return;
    if (session?.status === 'error') return; // 出错态不自动派发，等用户决定重发
    const next = queueRef.current[0];
    if (!next) return;
    queueRef.current = queueRef.current.slice(1);
    setQueue(queueRef.current);
    setSession((prev) => (prev ? { ...prev, messages: [...prev.messages, { role: 'user', content: composeUserContent(next.text, next.files, next.images, currentProfile?.vision === true), time: Date.now() } as AiMessage] } : prev));
    void driveStream(activeId, 'run', next.text, next.files, next.images, next.mode, next.skills);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, activeId, busy, session?.status, queue]);

  // 对话内自动滚到底：仅当用户已贴在底部时才跟随，输出过程中用户上滑查看历史不会被强行拽回
  const onChatScroll = (e?: UIEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;
    // 程序触发的自动跟随（el.scrollTop = scrollHeight）产生的 scroll 事件 isTrusted=false，
    // 不能据此判定「用户离开底部」——否则输出太快时，自动跟随的滚动事件会把 atBottom 误判为 false，
    // 后续不再跟随，表现为「一直停在原地、不自动滚到最新」。只有真实用户手势(isTrusted)才更新跟随状态。
    if (e && e.isTrusted === false) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    // 阈值取很小（8px）：用户只要往上滑一点点就解除「跟随底部」，
    // 否则流式输出时每来一个 token 都会把还在底部附近(<64px)的视图拽回最新，
    // 表现为「轻滑一下就闪现回去」。
    atBottomRef.current = dist < 8;
    setShowJump(!atBottomRef.current && (running || timeline.length > 0));
  };
  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [session, timeline, view]);

  // 输入框自增高 + 跟随滚底
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
    el.scrollTop = el.scrollHeight;
  }, [input]);

  // 执行中定时刷新（服务器端进度回填；离开又回来的会话也靠这个收尾）
  // 注意：判断条件必须用「服务端在跑」而不是本地 running —— 刷新后本地 running=false，
  // 若只看本地就会完全不轮询，界面永远停在刷新那一刻的旧消息上。
  const needProgressPoll = view === 'chat' && !!activeId && !running && serverRunning;
  useEffect(() => {
    if (!needProgressPoll || !activeId) return;
    const t = setInterval(async () => {
      await loadSession(activeId);
      await refreshSessions();
    }, 2000);
    return () => clearInterval(t);
  }, [needProgressPoll, activeId, loadSession, refreshSessions]);

  // 列表视图：只要有会话在跑就轮询，任务结束/中断后状态点自动收掉（否则圈会一直转）
  const anySessionRunning = serverRunningIds.length > 0 || sessions.some((s) => s.status === 'running');
  useEffect(() => {
    if (view !== 'list' || !anySessionRunning) return;
    const t = setInterval(() => { void refreshSessions(); }, 3000);
    return () => clearInterval(t);
  }, [view, anySessionRunning, refreshSessions]);

  const openSession = async (id: string) => {
    setActiveId(id);
    // 挂起的文件属于「当前输入框」，换会话不该带过去
    setPendingFiles([]);
    setPendingImages([]);
    clearLive();
    await loadSession(id);
    await refreshSessions();
    setView('chat');
  };

  const backToList = () => {
    if (running) {
      // 本地流脱离：服务端继续执行，回列表后由状态点展示
      abortRef.current?.abort();
      abortRef.current = null;
      setRunning(false);
    }
    clearLive();
    setView('list');
    refreshSessions();
  };

  const newSession = async () => {
    try {
      const r = await aiApi.createSession();
      await refreshSessions();
      setActiveId(r.session.id);
      setSession({ ...r.session, messages: [] });
      setPendingFiles([]);
      setPendingImages([]);
      // 清空实时 + 累计用量：新会话没真实数据前一律显示 0，绝不沿用上一个会话的数字
      clearLive();
      setBaseUsage({ ...ZERO_USAGE });
      setView('chat');
      // 新会话首次访问：进入会话界面后立即询问「内置人设 / 自由模式」（在会话界面显示，选完才正式开始，首条消息即吃得到设定）
      setModePicker({ id: r.session.id });
    } catch { /* ignore */ }
  };

  /** 关闭「准备干什么」弹窗：free=true 即进入自由模式（不注入内置人设）；false 沿用当前设定 */
  const chooseMode = async (free: boolean) => {
    const target = modePicker;
    setModePicker(null);
    if (!target) return;
    if (free) {
      try {
        await aiApi.updateSession(target.id, { free: true });
        if (target.id === activeId) setSession((prev) => (prev ? { ...prev, free: true } : prev));
      } catch { /* 失败则保持内置人设，不影响使用 */ }
    }
  };

  const removeSession = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const s = sessions.find((x) => x.id === id);
    if (s) setDeleteTarget(s);
  };

  const confirmDeleteSession = async () => {
    const s = deleteTarget;
    setDeleteTarget(null);
    if (!s) return;
    try {
      await aiApi.deleteSession(s.id);
      await refreshSessions();
      if (s.id === activeId) { setSession(null); setActiveId(''); }
    } catch (err) {
      toast.error(errText(err) || t('ai.deleteFailedShort'));
    }
  };

  const renameSession = (s: AiSessionMeta, e: React.MouseEvent) => {
    e.stopPropagation();
    setRenameTarget(s);
    setRenameValue(s.title);
  };

  const confirmRenameSession = async () => {
    const s = renameTarget;
    const title = renameValue.trim();
    setRenameTarget(null);
    if (!s || !title) return;
    try {
      await aiApi.renameSession(s.id, title);
      await refreshSessions();
      if (s.id === activeId) setSession((prev) => (prev ? { ...prev, title } : prev));
    } catch { /* ignore */ }
  };

  // —— 过程时间线的写入原语：先定格旧节点，再把新节点按顺序追加/原地更新 ——
  /** 设置「当前进行中」的过程节点：队尾若已是进行中的节点则原地改写（省略中间态），否则定格旧的再追加 */
  const setPhase = (patch: { key: PhaseNode['key']; tone: PhaseNode['tone']; attempt?: number; max?: number }) => {
    setTimeline((t) => {
      const last = t[t.length - 1];
      // 思考节点记下起点，定格时结算成「思考了 X 秒」
      const stamp = patch.key === 'think' ? { startedAt: Date.now() } : {};
      if (last && last.kind === 'phase' && last.active) {
        return [...t.slice(0, -1), { id: tlId(), kind: 'phase', active: true, ...patch, ...stamp }];
      }
      return [...freezePhases(t), { id: tlId(), kind: 'phase', active: true, ...patch, ...stamp }];
    });
  };
  /** 写入思考增量：队尾进行中的节点就地转成「思考中」并累积正文；没有则新起一个思考节点 */
  const pushThinking = (delta: string) => {
    setTimeline((t) => {
      const arr = [...t];
      const last = arr[arr.length - 1];
      if (last && last.kind === 'phase' && last.active) {
        if (last.key === 'access' || last.key === 'retry') {
          // 「访问中 / 重试中」直接接替为「思考中」（重试重来的那次思考从零累计）
          arr[arr.length - 1] = { id: tlId(), kind: 'phase', key: 'think', tone: 'info', active: true, thinking: delta, startedAt: Date.now() };
        } else {
          arr[arr.length - 1] = { ...last, tone: 'info', thinking: (last.thinking || '') + delta };
        }
        return arr;
      }
      arr.push({ id: tlId(), kind: 'phase', key: 'think', tone: 'info', active: true, thinking: delta, startedAt: Date.now() });
      return arr;
    });
  };
  /** 写入正文：正文一开始就说明这一轮思考结束，把进行中的过程节点就地定格（不再闪烁） */
  const pushText = (delta: string) => {
    setTimeline((t) => {
      const arr = [...t];
      const last = arr[arr.length - 1];
      if (last && last.kind === 'phase' && last.active) {
        const ms = last.key === 'think' && last.startedAt ? Date.now() - last.startedAt : undefined;
        arr[arr.length - 1] = {
          ...last,
          key: last.key === 'access' ? 'think' : last.key,
          tone: last.key === 'retry' ? 'warn' : 'info',
          active: false,
          ...(ms && ms > 0 ? { ms } : {}),
        };
      }
      const tail = arr[arr.length - 1];
      if (tail && tail.kind === 'text') {
        arr[arr.length - 1] = { ...tail, kind: 'text', text: tail.text + delta };
        return arr;
      }
      arr.push({ id: tlId(), kind: 'text', text: delta });
      return arr;
    });
  };

  const driveStream = async (sessionId: string, action: 'run' | 'retry', text?: string, files?: PendingFile[], images?: PendingImage[], runMode: AiMode = 'default', activeSkills: string[] = []) => {
    setRunning(true);
    clearLive();
    // 新一轮开始：从底部跟随，确保用户能自动看到最新进度（上滑查看历史后也会重新贴底）
    atBottomRef.current = true;
    setShowJump(false);
    // 起点节点：正在访问上游（收到首个字节后原地转为「正在思考」）
    setTimeline([{ id: tlId(), kind: 'phase', key: 'access', tone: 'info', active: true }]);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    // 过程记录：本流内累计的重试次数 / 是否出错 / 最终耗时
    let retries = 0;
    let hadError = false;
    let doneMs: number | undefined;
    try {
      const handler = (ev: AiStreamEvent) => {
        const toolName = typeof ev.tool === 'string' ? ev.tool : ev.tool?.name || '';
        switch (ev.type) {
          case 'exec_auth_required':
            // 命令执行授权：入队弹窗，后端会等待用户回传决定后才继续工具调用
            if (ev.authId && ev.command) {
              setExecAuthQueue((q) => [...q, { id: ev.authId!, sessionId: ev.sessionId || '', command: ev.command! }]);
            }
            break;
          case 'delta':
            if (ev.text) pushText(ev.text);
            break;
          case 'thinking':
            // 模型思考正文增量：折叠在思考节点里，用户可点击展开
            if (ev.text) pushThinking(ev.text);
            break;
          case 'step_start':
            // 工具卡前先定格当前过程节点（思考完成），再把工具卡按顺序排进去
            setTimeline((prev) => [...freezePhases(prev), {
              id: tlId(),
              kind: 'step',
              step: { tool: toolName, args: typeof ev.tool === 'object' ? ev.tool?.args : undefined, running: true },
            }]);
            break;
          case 'step_end':
            setTimeline((t) => {
              const arr = [...t];
              for (let i = arr.length - 1; i >= 0; i--) {
                const it = arr[i];
                if (it.kind === 'step' && it.step.running && it.step.tool === toolName) {
                  arr[i] = { ...it, kind: 'step', step: { ...it.step, running: false, ok: ev.ok, output: ev.output } };
                  break;
                }
              }
              return arr;
            });
            // 工具执行完，模型进入下一轮思考：把「正在思考」节点排在工具卡之后
            setPhase({ key: 'think', tone: 'info' });
            break;
          case 'file_change':
            setTimeline((t) => {
              const arr = [...t];
              for (let i = arr.length - 1; i >= 0; i--) {
                const it = arr[i];
                if (it.kind === 'step') { arr[i] = { ...it, kind: 'step', step: { ...it.step, change: ev.change } }; break; }
              }
              return arr;
            });
            break;
          case 'error':
            hadError = true;
            setErrorText(svcText(typeof ev.message === 'string' ? ev.message : (ev.message as { message?: string } | undefined)?.message) || t('ai.execError'));
            break;
          case 'step_retry':
            retries += 1;
            // 重试节点：就地接替当前进行中的过程节点，避免「已连接/思考」与「瞬断」同时出现
            setPhase({ key: 'retry', tone: 'warn', attempt: ev.attempt ?? retries, max: ev.max ?? 0 });
            break;
          case 'step_note':
            // 过程提示（如「未调用工具但疑似未完成，已自动续跑」）：定格记录，按发生顺序排进时间线
            setTimeline((prev) => [...freezePhases(prev), {
              id: tlId(),
              kind: 'phase', key: 'note', tone: 'info', active: false,
              text: String(ev.text || t('ai.autoContinued')),
            }]);
            break;
          case 'usage':
            // 本步用量到达：服务端已算好「会话累计」，直接显示即可（无需前端累加，也就不会算重）
            setStreamUsage(ev.session ?? null);
            break;
          case 'done':
            doneMs = (ev.message as AiMessage | undefined)?.durationMs;
            setTimeline((t) => freezePhases(t));
            break;
          default:
            break;
        }
      };
      if (action === 'run') await streamRun(sessionId, text || '', handler, ctrl.signal, files, images, runMode, activeSkills);
      else await streamRetry(sessionId, handler, ctrl.signal);
    } catch (err) {
      if (!ctrl.signal.aborted) { hadError = true; setErrorText(errText(err) || t('ai.requestFailed')); }
    } finally {
      abortRef.current = null;
      setRunning(false);
      await loadSession(sessionId);
      await refreshSessions();
      // 流内容已由持久化消息接管，清掉避免重复；过程状态条定格在原位置
      clearLive();
      if (!ctrl.signal.aborted) {
        setTurnOutcome(hadError
          ? { kind: 'error', retries }
          : { kind: 'done', retries, durationMs: doneMs });
      }
    }
  };

  /**
   * 发送：空闲直接执行；执行中 / 已有排队 → 进入排队队列。
   * 传入 overrideText 时用它以当前这一次为准（波浪输入框的回车由 PromptBar 触发，
   * 那一刻 `input` 可能还没落到 state 上）。
   */
  const send = async (overrideText?: string) => {
    const text = (overrideText ?? input).trim();
    const files = pendingFiles;
    const images = pendingImages;
    const m = mode;
    // 发送瞬间快照当前已加载技能：仅这些注入 prompt（不随之后勾选变化而回溯）
    const sk = selectedSkills;
    // 只挂了文件/图片没写说明也算一条消息：附件本身就是内容
    if ((!text && !files.length && !images.length) || !activeId) return;
    const clearPending = () => { setInput(''); setPendingFiles([]); setPendingImages([]); };
    if (busy || queueRef.current.length > 0) {
      enqueueCmd(text, files, images, m, sk);
      clearPending();
      return;
    }
    clearPending();
    setSession((prev) => (prev ? { ...prev, messages: [...prev.messages, { role: 'user', content: composeUserContent(text, files, images, currentProfile?.vision === true), time: Date.now() } as AiMessage] } : prev));
    await driveStream(activeId, 'run', text, files, images, m, sk);
  };

  const resendLast = async () => {
    if (busy || !session) return;
    // 本地乐观弹出尾部错误卡片，补回该用户消息
    setSession((prev) => {
      if (!prev) return prev;
      const msgs = [...prev.messages];
      while (msgs.length && msgs[msgs.length - 1].role === 'assistant' && msgs[msgs.length - 1].isError) msgs.pop();
      return { ...prev, messages: msgs };
    });
    await driveStream(session.id, 'retry');
  };

  const stop = async () => {
    abortRef.current?.abort();
    if (activeId) { try { await aiApi.stopSession(activeId); } catch { /* ignore */ } }
  };

  /** 最后一条用户消息是否可长按重发（会话处于出错态即可，具体路径由后端 retry 决定） */
  const lastUserErrorIndex = (msgs: AiMessage[]): number => {
    if (busy || session?.status !== 'error') return -1;
    const last = msgs[msgs.length - 1];
    if (!last) return -1;
    if (last.role === 'user') return msgs.length - 1;
    if (last.role === 'assistant' && last.isError) {
      const prev = msgs[msgs.length - 2];
      return prev?.role === 'user' ? msgs.length - 2 : -1;
    }
    return -1; // 断点在工具步骤后：用错误卡片上的「重试」按钮触发
  };

  const renderMessages = (msgs: AiMessage[]) => {
    const retryableIdx = lastUserErrorIndex(msgs);

    // 把连续的助手 / 工具 / 过程消息聚合成一张「输出卡」——
    // 对齐参考图：整轮输出落在一个圆角面板里，思考行与工具行都是极简的「› 文案」，不再各自套卡片。
    type Group = { kind: 'user' | 'error'; at: number } | { kind: 'ai'; at: number[] };
    const groups: Group[] = [];
    msgs.forEach((m, i) => {
      if (m.role === 'user') { groups.push({ kind: 'user', at: i }); return; }
      if (m.isError) { groups.push({ kind: 'error', at: i }); return; }
      const tail = groups[groups.length - 1];
      if (tail && tail.kind === 'ai') tail.at.push(i);
      else groups.push({ kind: 'ai', at: [i] });
    });

    const renderUser = (i: number) => {
      const m = msgs[i];
      const retryable = i === retryableIdx;
      // 附件块在落库时是拼进正文的，这里剥出来单独渲染成文件名气泡——
      // 否则刷新后用户气泡里会平铺一整坨文件内容
      const { body, names } = splitUserAttachments(m.content);
      return (
        <div className="mb-3 flex justify-end">
          <div
            role={retryable ? 'button' : undefined}
            tabIndex={retryable ? 0 : undefined}
            title={retryable ? t('ai.longPressResend') : undefined}
            className={cn(
              'kk-bubble-user max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md px-3 py-2 text-sm text-foreground md:max-w-[70%]',
              retryable && 'select-none opacity-80 ring-2 ring-rose-300',
            )}
            onContextMenu={(e) => { if (retryable) e.preventDefault(); }}
            onPointerDown={(e) => {
              if (!retryable || e.button !== 0) return;
              pressTimer.current = setTimeout(() => {
                pressTimer.current = null;
                if (window.confirm(t('ai.confirmResend'))) resendLast();
              }, 550);
            }}
            onPointerUp={(() => { if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; } })}
            onPointerLeave={() => { if (pressTimer.current) { clearTimeout(pressTimer.current); pressTimer.current = null; } }}
          >
            {body ? <span className="whitespace-pre-wrap break-words">{body}</span> : null}
            {names.length > 0 && (
              <div className="mt-1 flex flex-wrap justify-end gap-1">
                {names.map((n, k) => (
                  <span
                    key={k}
                    title={n}
                    className="inline-flex h-5 min-w-0 max-w-full items-center gap-1 rounded-full bg-teal-500/15 px-2 text-[11px] leading-5 text-foreground"
                  >
                    <FileText className="h-3 w-3 shrink-0" />
                    <span className="truncate">{shortFileName(n)}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    };

    const renderError = (i: number) => {
      const m = msgs[i];
      return (
        <div className="mb-3 flex gap-2">
          <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-rose-600 text-white">
            <XCircle className="h-3.5 w-3.5" />
          </div>
          <div className="min-w-0 flex-1 break-all rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
            {m.content.replace(/^⚠️\s*执行出错：?/, '')}
            {!busy && (
              <button
                type="button"
                onClick={resendLast}
                className="ml-2 inline-flex items-center gap-0.5 rounded-md border border-rose-300 bg-white px-1.5 py-0.5 text-[11px] font-medium text-rose-600 hover:bg-rose-100"
              >
                <RotateCcw className="h-3 w-3" /> {t('btn.retry')}
              </button>
            )}
          </div>
        </div>
      );
    };

    /** 卡片内的单个条目：工具行 / 过程行 / 正文+文件变更+耗时 */
    const renderAiItem = (i: number) => {
      const m = msgs[i];
      if (m.role === 'tool') {
        return <StepCard key={i} step={{ tool: m.toolName || 'tool', ok: m.toolOk, output: m.content, change: m.change }} />;
      }
      // 落库的过程节点（思考完成 / 上游瞬断重试 / 自动续跑）：刷新后依然按顺序定格在原位
      if (m.note) {
        return (
          <PhaseChip
            key={i}
            node={{
              kind: 'phase',
              key: m.noteKind || 'note',
              tone: m.noteKind === 'retry' ? 'warn' : 'info',
              active: false,
              text: m.note,
              thinking: m.thinking,
            }}
          />
        );
      }
      // 工具步骤前的空叙述：不渲染空气泡，紧跟的工具行自会呈现
      if (!m.content && m.toolCalls?.length) return null;
      return (
        <div key={i}>
          {m.content ? <MarkdownContent markdown={m.content} className="text-sm" /> : null}
          {m.changes && m.changes.length > 0 && <FileGrid changes={m.changes} />}
        </div>
      );
    };

    return (
      <>
        {groups.map((g) => {
          if (g.kind === 'user' || g.kind === 'error') {
            return (
              <Fragment key={`${g.kind}-${g.at}`}>
                {g.kind === 'user' ? renderUser(g.at) : renderError(g.at)}
              </Fragment>
            );
          }
          // 到这里只可能是 ai 分组（显式再收窄一次，避免联合类型推断不到）
          if (g.kind !== 'ai') return null;
          // 过滤掉纯空叙述的条目，避免整张卡片只剩一个空面板
          const idxs = g.at.filter((i) => {
            const m = msgs[i];
            if (m.role === 'tool' || m.note) return true;
            return !!m.content || !!(m.changes && m.changes.length);
          });
          if (!idxs.length) return null;
          return (
            <div key={`ai-${idxs[0]}`} className="mb-3">
              <div className="mb-1 flex items-center gap-1.5 px-0.5">
                <AiAvatar size="xs" />
                <span className="text-xs font-medium text-muted-foreground">{t('ai.assistant')}</span>
              </div>
              <div className="kk-bubble rounded-2xl px-3 py-2.5">
                {idxs.map(renderAiItem)}
              </div>
              {(() => {
                const groupDur = idxs.map((i) => msgs[i].durationMs).find((d) => d);
                return groupDur ? (
                  <div className="mt-1 flex justify-end px-0.5">
                    <span className="font-mono text-[10px] text-muted-foreground/70">{t('ai.elapsed', { s: fmtDuration(groupDur) })}</span>
                  </div>
                ) : null;
              })()}
            </div>
          );
        })}
      </>
    );
  };

  /** 输入框是否可发送：写了字，或挂了文件——只挂文件也算一条完整消息 */
  const canSubmit = !!input.trim() || pendingFiles.length > 0 || pendingImages.length > 0;

  /**
   * 波浪背景预设生效时，输入框换成 PromptBar 那套形态（圆角面板 + 工具栏 + 发送键形变）。
   * 判定与背景层共用 effectiveBackgroundPreset：有自定义背景或处于性能模式档就自动退回原样式。
   */
  const appearance = useSyncExternalStore(subscribeAppearance, getAppearanceSnapshot, getAppearanceSnapshot);
  const deviceTier = useSyncExternalStore(subscribeDeviceTier, getDeviceTier, getDeviceTier);
  const wavesComposer = effectiveBackgroundPreset(appearance, deviceTier) === 'waves';
  /** 模型服务 → PromptBar 的模型列表；挂在输入框上的文件 / 图片合成一份附件名 */
  const composerModels = profiles.map((p) => ({ key: p.id, name: p.name, tag: p.model || t('ai.noModelSet') }));
  const composerAttachments = [
    ...pendingFiles.map((f) => f.name),
    ...pendingImages.map((i) => i.name),
  ];
  const removeComposerAttachment = (index: number) => {
    if (index < pendingFiles.length) removeFile(pendingFiles[index].name);
    else removeImage(pendingImages[index - pendingFiles.length].name);
  };

  // 会话列表的「重命名 / 删除」自定义弹窗：替代浏览器原生 prompt / confirm，独立一套样式
  const sessionDialogs = (
    <>
      <Dialog open={!!renameTarget} onOpenChange={(o) => { if (!o) setRenameTarget(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('ai.renameSession')}</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void confirmRenameSession(); }}
            placeholder={t('ai.sessionNamePlaceholder')}
          />
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={() => setRenameTarget(null)}>{t('btn.cancel')}</Button>
            <Button size="sm" onClick={() => void confirmRenameSession()}>{t('btn.save')}</Button>
          </div>
        </DialogContent>
      </Dialog>
      <Dialog open={!!deleteTarget} onOpenChange={(o) => { if (!o) setDeleteTarget(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('ai.deleteSession')}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-slate-600">
            {t('ai.confirmDeleteSession', { title: deleteTarget?.title })}
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="sm" onClick={() => setDeleteTarget(null)}>{t('btn.cancel')}</Button>
            <Button
              size="sm"
              className="bg-rose-500 text-white hover:bg-rose-600"
              onClick={() => void confirmDeleteSession()}
            >
              {t('btn.delete')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 写入台账：由顶栏按钮呼唤，悬浮在全局界面之上；关闭后不占任何布局高度 */}
      <AiPendingWritesPanel
        currentSessionId={activeId}
        open={writesOpen}
        onClose={() => setWritesOpen(false)}
        ledger={writesLedger}
      />
    </>
  );

  // ---------- 会话列表视图 ----------
  if (view === 'list') {
    return (
      <div className="kk-card flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-3 py-2.5">
          <div className="text-sm font-medium text-slate-700">{t('ai.conversation')}</div>
          <Button size="sm" data-tour="ai-new" onClick={newSession}><Plus className="h-3.5 w-3.5" /> {t('ai.newSession')}</Button>
        </div>
        <div data-tour="ai-list" className="no-scrollbar min-h-0 flex-1 space-y-1 overflow-y-auto px-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {sessions.map((s) => {
            const isRunning = serverRunningIds.includes(s.id) || s.status === 'running';
            // 常态就要有描边：这些行是可点击跳转的，只有 hover 才出现轮廓的话，
            // 列表里根本看不出能点。颜色取统一配色里的「组件及按钮色」——
            // 用项目给玻璃描边准备的中间调通道 --kk-comp-rgb（--accent 明度约 95%，
            // 拿来描边几乎是白边，看不出），常态 0.38、hover 提到 0.7。
            return (
              <div
                key={s.id}
                role="button"
                tabIndex={0}
                data-tour="ai-session"
                onClick={() => openSession(s.id)}
                onKeyDown={(e) => { if (e.key === 'Enter') openSession(s.id); }}
                className="group flex cursor-pointer items-center gap-2.5 rounded-xl border border-[rgb(var(--kk-comp-rgb)/0.38)] px-2.5 py-2.5 hover:border-[rgb(var(--kk-comp-rgb)/0.7)] hover:bg-white/60"
              >
                <AiAvatar size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm text-slate-800">{s.title}</span>
                    {isRunning && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-teal-500" />}
                    {s.status === 'error' && !isRunning && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500" title={t('ai.lastRunFailed')} />}
                  </div>
                  <div className="truncate text-xs text-slate-400">
                    {new Date(s.updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </div>
                </div>
                <button type="button" aria-label={t('ai.rename')} className="shrink-0 p-1 text-slate-300 hover:text-slate-600 md:opacity-0 md:group-hover:opacity-100" onClick={(e) => renameSession(s, e)}>
                  <Pencil className="h-3.5 w-3.5" />
                </button>
                <button type="button" aria-label={t('ai.deleteSession')} className="shrink-0 p-1 text-slate-300 hover:text-rose-500 md:opacity-0 md:group-hover:opacity-100" onClick={(e) => removeSession(s.id, e)}>
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
          {!sessions.length && (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-center">
            <AiAvatar size="lg" />
            <div className="text-xs text-slate-400">{t('ai.noConversations')}</div>
            </div>
          )}
        </div>
        <ProfileDialog open={configOpen} onOpenChange={onConfigOpenChange} />
        {sessionDialogs}
      </div>
    );
  }

  // ---------- 对话视图 ----------
  // 顶栏（返回 / 标题 / 配置）已并入全局置顶栏，这里不再自带顶栏
  return (
    <div
      className={cn('kk-card relative flex min-h-0 flex-1 flex-col', dragOver && 'ring-2 ring-teal-400')}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* 拖入提示：必须 pointer-events-none，否则它会吃掉 drop 事件，松手没反应 */}
      {dragOver && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-2xl bg-teal-50/75">
          <span className="flex items-center gap-1.5 rounded-full border border-teal-300 bg-white px-3 py-1.5 text-xs text-teal-600 shadow-sm">
            <FolderOpen className="h-4 w-4" /> {t('ai.dropToAttach')}
          </span>
        </div>
      )}
      <div ref={scrollRef} onScroll={onChatScroll} style={{ paddingBottom: composerH + 52 }} className="no-scrollbar min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-3 md:px-4">
        {!session || !session.messages.length ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <AiAvatar size="lg" />
            <div className="max-w-xs text-xs leading-5 text-slate-400">
              {t('ai.howCanIHelp')}
            </div>
          </div>
        ) : (
          renderMessages(session.messages)
        )}

        {/* 过程时间线：文本、工具卡、思考/重试节点按发生顺序排列；到点就定格在原位置。
            仅在本轮「正在输出」(running) 时渲染实时时间线，避免与落库后的持久化消息在同一帧重复出现 */}
        {((running && timeline.length > 0) || errorText || (serverRunning && !running)) && (
          <div className="mb-3">
            {/* 头像+助手名只在真有本轮实时输出/错误时出现。
                刷新后本地 timeline 为空、只剩服务端在跑的信号，此时若也画头像，
                就会和上方 renderMessages 里同一轮的落库卡片各出一个头像，看着像消息被拆成两段。
                「服务端执行中」是状态提示，不是一条新的助手回复，因此不带头像。 */}
            {((running && timeline.length > 0) || errorText) && (
              <>
                <div className="mb-1 flex items-center gap-1.5 px-0.5">
                  <AiAvatar size="xs" />
                  <span className="text-xs font-medium text-muted-foreground">{t('ai.assistant')}</span>
                  {running && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-teal-500" />}
                </div>
                <div className="kk-bubble rounded-2xl px-3 py-2.5">
                  {running && timeline.map((it) => {
                    if (it.kind === 'text') return <MarkdownContent key={it.id} markdown={it.text} className="text-sm" />;
                    if (it.kind === 'step') return <StepCard key={it.id} step={it.step} />;
                    return <PhaseChip key={it.id} node={it} />;
                  })}
                  {errorText && (
                    <div className="mt-1.5 break-all rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
                      {errorText}
                    </div>
                  )}
                </div>
              </>
            )}
            {/* 实时耗时 + 会话累计 token：跟着最近内容走，不再有钉在底部的状态条。
                上游每步回传 usage（OpenAI stream_options.include_usage / Anthropic message_delta），
                因此这里会随流逐步刷新。 */}
            {running && (
              <div className="mt-1 flex flex-wrap items-baseline gap-x-3 px-0.5">
                <span className="ml-auto shrink-0 font-mono text-[10px] text-muted-foreground/70" title={t('ai.elapsedExecTitle')}>
                  {t('ai.elapsedExec', { s: fmtDuration(elapsed * 1000) })}
                </span>
              </div>
            )}
            {/* 刷新/切走再回来：本地已没有流，但服务端还在跑——明确告知，别让用户以为空闲了 */}
            {serverRunning && !running && (
              <div className="mt-1 inline-flex items-center gap-1.5 rounded-full border border-teal-200 bg-teal-50 px-2.5 py-1 text-[11px] text-teal-600">
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                <span className="kk-blink">{t('ai.serverStillRunning')}</span>
              </div>
            )}
          </div>
        )}
      </div>

        {showJump && (
          <button
            type="button"
            onClick={() => {
              const el = scrollRef.current;
              if (el) { el.scrollTop = el.scrollHeight; atBottomRef.current = true; setShowJump(false); }
            }}
            style={{ bottom: composerH + 24 }}
            className="absolute right-4 z-10 inline-flex items-center gap-1 rounded-full border border-teal-300 bg-white/90 px-3 py-1.5 text-xs font-medium text-teal-600 shadow-md backdrop-blur hover:bg-white"
          >
            <ArrowDown className="h-3.5 w-3.5" /> {t('ai.backToLatest')}
          </button>
        )}

      {/* 输入区：整体一个容器，内部底部固定一行放模型按钮与发送键；执行中输入框保持可用（发送即排队）。
          整个容器即统一「悬浮窗」玻璃层（kk-composer-glass），数据栏/输入框透明穿透，不再各自铺背景。
          这里改为绝对定位浮在消息滚动区之上：消息可滚动到输入区「背后」透过玻璃显示，
          玻璃的模糊/透明度/阴影由 kk-composer-glass 统一管理，内容文字的清晰度由其参数决定。 */}
      <div ref={composerRef} data-tour="ai-composer" className="kk-composer-glass absolute inset-x-0 bottom-0 z-10 p-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] md:p-3">
        {/* 底部计费条 / 排队条：放进输入区容器内，与输入框同宽同内缩。
            这些是「动态块」，出现或消失会改变 composer 高度，由 ResizeObserver 实时量进底部留白，
            不再让消息钻到它们背后形成重叠。写入台账已移到顶栏呼唤的悬浮窗，不再占用输入区高度。 */}
        <div className="flex flex-col gap-1.5 pb-1.5">
        {(liveUsage.input + liveUsage.output > 0) && (
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 rounded-2xl px-3 py-1.5 text-[11px] text-muted-foreground">
            <span>{t('ai.in')} {fmtTk(liveUsage.input)}</span>
            <span>{t('ai.out')} {fmtTk(liveUsage.output)}</span>
            {liveUsage.cached > 0 && <span>{t('ai.cache')} {fmtTk(liveUsage.cached)}</span>}
            <span>{t('ai.hit')} {cacheHitPct}%</span>
            {sessionCost && (
              <span className="ml-auto shrink-0 rounded-full bg-teal-500/10 px-2 py-0.5 font-medium text-teal-600">
                {t('ai.about')}<AnimatedAmount value={sessionCost.amount} currency={sessionCost.currency} />
              </span>
            )}
          </div>
        )}
        {queue.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {queue.map((q) => (
              <div
                key={q.id}
                className="flex max-w-full items-center gap-1 rounded-full border border-teal-200 bg-teal-50/90 px-2.5 py-1 text-xs text-slate-600"
              >
                <span className="max-w-[14rem] truncate md:max-w-[24rem]" title={q.text}>{q.text || t('ai.attachmentsOnly')}</span>
                {q.files.length > 0 && (
                  <span className="shrink-0 text-[10px] text-slate-400" title={q.files.map((f) => f.name).join('、')}>
                    +{q.files.length} {t('ai.files')}
                  </span>
                )}
                <span className="shrink-0 text-[10px] text-teal-500">{t('ai.queued')}</span>
                <button
                  type="button"
                  aria-label={t('ai.editQueuedMsg')}
                  title={t('ai.retrieveToEdit')}
                  className="shrink-0 text-slate-400 hover:text-teal-600"
                  onClick={() => editQueued(q)}
                >
                  <Pencil className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  aria-label={t('ai.withdrawQueuedMsg')}
                  title={t('ai.withdraw')}
                  className="shrink-0 text-slate-400 hover:text-rose-500"
                  onClick={() => withdrawQueued(q.id)}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
        </div>
        {wavesComposer ? (
          /* 波浪预设下的输入框：文本 / 附件 / 模型全部受控，发送与停止仍是页面这一套 */
          <div className="flex-1">
            <PromptBar
              value={input}
              onValueChange={setInput}
              attachments={composerAttachments}
              onRemoveAttachment={removeComposerAttachment}
              models={composerModels}
              modelKey={currentProfileId}
              onModelChange={(key) => void switchProfile(key)}
              efforts={AI_EFFORTS}
              effort={currentEffort}
              onEffortChange={(label) => void changeEffort(label)}
              leadingTools={
                <button
                  type="button"
                  className="prompt-bar__tool"
                  aria-label={t('ai.addManageModels')}
                  title={t('ai.addManageModels')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setConfigOpen(true)}
                >
                  <Settings2 className="prompt-bar__tool-icon" />
                </button>
              }
              busy={busy}
              onSend={(text) => void send(text)}
              onStop={() => void stop()}
              onAddFile={() => { fileInputRef.current?.click(); }}
              modePlan={mode === 'plan'}
              modeAsk={mode === 'ask'}
              onModeToggle={toggleMode}
              skills={skills}
              selectedSkills={selectedSkills}
              onImportSkill={() => { skillInputRef.current?.click(); }}
              onToggleSkill={toggleSkill}
              onDeleteSkill={(name) => void deleteSkillSafe(name)}
              placeholder={t('ai.sendPlaceholder')}
              /* 面板 / 悬浮窗 / 文字色不传：走 PromptBar 的默认值，
                 读界面外观的卡片透明度、模糊度与全局配色 —— 设置页调了就跟着变，
                 波浪暗色下也自动是深玻璃浅字（此前写死白 55% / 94% 才显得不受控） */
              width={1400}
              radius={18}
              maxRows={6}
            />
          </div>
        ) : (
        <div className="kk-input-slot flex-1 rounded-2xl">
          {/* 挂起文件：气泡高度与正文字号行高一致（h-5 = 20px），只显示短名 + 后缀 + 移除叉号 */}
          {pendingFiles.length > 0 && (
            <div className="flex flex-wrap gap-1 px-2 pt-2">
              {pendingFiles.map((f) => (
                <span
                  key={f.name}
                  className="inline-flex h-5 min-w-0 max-w-full items-center gap-1 rounded-full border border-[rgb(var(--kk-comp-rgb)/0.35)] bg-white/70 pl-2 pr-1 text-[11px] leading-5 text-slate-600"
                >
                  <FileText className="h-3 w-3 shrink-0 text-slate-400" />
                  <span className="truncate" title={f.name}>{shortFileName(f.name)}</span>
                  <button
                    type="button"
                    aria-label={`${t('btn.remove')} ${f.name}`}
                    title={t('btn.remove')}
                    className="shrink-0 rounded-full p-0.5 text-slate-400 hover:bg-slate-500/10 hover:text-rose-500"
                    onClick={() => removeFile(f.name)}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
          {/* 挂起图片：与文件同一套气泡规格，图标换成图片以便一眼区分。
              未开启图片识别时气泡带琥珀色描边，提示「图不会被发出去」 */}
          {pendingImages.length > 0 && (
            <div className="flex flex-wrap gap-1 px-2 pt-2">
              {pendingImages.map((im) => (
                <span
                  key={im.name}
                  className={cn(
                    'inline-flex h-5 min-w-0 max-w-full items-center gap-1 rounded-full border pl-2 pr-1 text-[11px] leading-5',
                    currentProfile?.vision === true
                      ? 'border-[rgb(var(--kk-comp-rgb)/0.35)] bg-white/70 text-slate-600'
                      : 'border-amber-400/70 bg-amber-50/70 text-amber-700',
                  )}
                  title={currentProfile?.vision === true
                    ? t('ai.imageWillSend', { name: im.name, size: fmtKb(im.b64) })
                    : t('ai.imageNoVision', { name: im.name })}
                >
                  <ImageIcon className="h-3 w-3 shrink-0 opacity-70" />
                  <span className="truncate">{shortFileName(im.name)}</span>
                  <button
                    type="button"
                    aria-label={`${t('btn.remove')} ${im.name}`}
                    title={t('btn.remove')}
                    className="shrink-0 rounded-full p-0.5 opacity-60 hover:bg-slate-500/10 hover:text-rose-500"
                    onClick={() => removeImage(im.name)}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
          <Textarea
            ref={taRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="block max-h-32 min-h-[3rem] w-full resize-none overflow-y-auto no-scrollbar border-0 bg-transparent px-3 pt-2 text-sm leading-5 shadow-none focus-visible:ring-0"
            rows={2}
            placeholder={t('ai.sendPlaceholder')}
          />
          <div className="flex h-9 items-center justify-between px-1.5 pb-1">
            {/* 模型与文件成一组：文件按钮紧跟在「选择模型」右边 */}
            <div className="flex min-w-0 items-center gap-0.5">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 max-w-[10rem] gap-1.5 px-2 text-xs text-slate-600"
                    title={currentProfile
                      ? `${t('ai.currentPrefix')}${currentProfile.name}${currentProfile.model ? ` · ${currentProfile.model}` : ''}`
                      : t('ai.selectModelService')}
                    aria-label={t('ai.selectModelService')}
                    data-tour="ai-model"
                  >
                    {currentProfile ? (
                      <>
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-teal-500" />
                        <span className="min-w-0 truncate">{currentProfile.name}</span>
                      </>
                    ) : (
                      <>
                        <Plus className="h-4 w-4" />
                        <span className="hidden md:inline">{t('ai.chooseModel')}</span>
                      </>
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-h-72 min-w-[15rem] overflow-y-auto no-scrollbar">
                  {profiles.length ? (
                    profiles.map((p) => (
                      <DropdownMenuItem key={p.id} className="gap-2 text-xs" onClick={() => void switchProfile(p.id)}>
                        <Check className={cn('h-3.5 w-3.5 shrink-0', p.id === currentProfileId ? 'text-emerald-500' : 'opacity-0')} />
                        <span className="min-w-0 flex-1 truncate">{p.name}</span>
                        <span className="shrink-0 text-[10px] text-slate-400">{p.model || t('ai.noModelSet')}</span>
                      </DropdownMenuItem>
                    ))
                  ) : (
                    <div className="px-2 py-3 text-center text-xs text-slate-400">{t('ai.noModelsAddHint')}</div>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="gap-2 text-xs" onClick={() => setConfigOpen(true)}>
                    <Settings2 className="h-3.5 w-3.5" /> {t('ai.addManageModels')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              {/* 添加文件：文件夹图标放在「选择模型」右侧；拖文件进本页是同一条路径 */}
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0 text-slate-600"
                title={pendingFiles.length >= ATTACH_MAX_FILES && pendingImages.length >= ATTACH_MAX_IMAGES
                  ? t('ai.maxAttach', { files: ATTACH_MAX_FILES, images: ATTACH_MAX_IMAGES })
                  : t('ai.addFileHint')}
                aria-label={t('ai.addFile')}
                data-tour="ai-file"
                disabled={pendingFiles.length >= ATTACH_MAX_FILES && pendingImages.length >= ATTACH_MAX_IMAGES}
                onClick={() => fileInputRef.current?.click()}
              >
                <Folder className="h-4 w-4" />
              </Button>
            </div>
            <button
              type="button"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-black/10 bg-white text-slate-900 shadow-[0_1px_3px_rgba(0,0,0,0.16)] transition-transform hover:scale-[1.04] active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:scale-100"
              title={busy ? (canSubmit ? t('ai.joinQueue') : t('ai.stopExec')) : t('ai.send')}
              aria-label={busy ? (canSubmit ? t('ai.joinQueue') : t('ai.stopExec')) : t('ai.send')}
              data-tour="ai-send"
              disabled={busy ? false : (!canSubmit || !activeId)}
              onClick={() => {
                if (!busy) { void send(); return; }
                if (canSubmit) { void send(); } else { void stop(); }
              }}
            >
              {busy && !canSubmit
                ? <Square className="h-3.5 w-3.5 fill-current" />
                : <ArrowUp className="h-4 w-4" strokeWidth={2.6} />}
            </button>
          </div>
        </div>
        )}
      </div>

      {/* 真正的文件选择器：藏在文件夹按钮后面。value 用完即清，否则同一个文件选第二次不触发 change */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void addFiles(Array.from(e.target.files || []));
          e.target.value = '';
        }}
      />

      {/* 技能包导入选择器：只收 zip 与单 md，选中即 base64 上传导入 */}
      <input
        ref={skillInputRef}
        type="file"
        accept=".zip,.md,.markdown,.txt"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length) void importSkillFiles(files);
          e.target.value = '';
        }}
      />

      {/* 命令执行授权：一次一条，用户选本次 / 本轮自动 / 拒绝，后端等待回传后才继续 */}
      <Dialog open={execAuthQueue.length > 0} onOpenChange={() => { /* 必须显式选择，不允许点遮罩关闭 */ }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('ai.execAuthTitle')}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t('ai.execAuthHint')}</p>
          {execAuthQueue[0] && (
            <pre className="kk-scroll max-h-48 overflow-auto rounded-lg bg-foreground/5 p-3 text-xs whitespace-pre-wrap break-all">
              {execAuthQueue[0].command}
            </pre>
          )}
          <p className="text-xs text-rose-500">{t('ai.execAuthWarn')}</p>
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <Button variant="outline" disabled={execAuthBusy} onClick={() => {
              const cur = execAuthQueue[0];
              if (!cur) return;
              setExecAuthBusy(true);
              void aiApi.decideExecAuth(cur.id, 'deny', cur.sessionId)
                .catch(() => undefined)
                .finally(() => { setExecAuthBusy(false); setExecAuthQueue((q) => q.slice(1)); });
            }}>
              {t('ai.execAuthDeny')}
            </Button>
            <Button variant="outline" disabled={execAuthBusy} onClick={() => {
              const cur = execAuthQueue[0];
              if (!cur) return;
              setExecAuthBusy(true);
              void aiApi.decideExecAuth(cur.id, 'once', cur.sessionId)
                .catch(() => undefined)
                .finally(() => { setExecAuthBusy(false); setExecAuthQueue((q) => q.slice(1)); });
            }}>
              {t('ai.execAuthOnce')}
            </Button>
            <Button disabled={execAuthBusy} onClick={() => {
              const cur = execAuthQueue[0];
              if (!cur) return;
              setExecAuthBusy(true);
              void aiApi.decideExecAuth(cur.id, 'session', cur.sessionId)
                .catch(() => undefined)
                .finally(() => { setExecAuthBusy(false); setExecAuthQueue((q) => q.slice(1)); });
            }}>
              {t('ai.execAuthSession')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <ProfileDialog open={configOpen} onOpenChange={onConfigOpenChange} />
      {sessionDialogs}
      {/* 「准备干什么」：新会话首条消息发出后，在会话界面弹出，选内置人设 / 自由模式（关=内置人设，避免卡死） */}
      <Dialog open={!!modePicker} onOpenChange={(o) => { if (!o) void chooseMode(false); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('ai.whatToDo')}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            {t('ai.howToStart')}
          </p>
          <div className="flex flex-col gap-2 pt-1">
            <Button onClick={() => void chooseMode(false)} className="w-full justify-center">
              kakake {t('ai.builtinPersona')}
            </Button>
            <Button variant="outline" onClick={() => void chooseMode(true)} className="w-full justify-center">
              {t('ai.freeMode')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 写入台账：由顶栏按钮呼唤，悬浮在全局界面之上；关闭后不占任何布局高度 */}
      <AiPendingWritesPanel
        currentSessionId={activeId}
        open={writesOpen}
        onClose={() => setWritesOpen(false)}
        ledger={writesLedger}
      />
    </div>
  );
}
