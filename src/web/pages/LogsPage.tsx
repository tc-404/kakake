import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Check, ChevronDown, ChevronRight, Copy, Download, Pause, RefreshCw, Search, Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import type { LogCategory, LogEntry, LogFileInfo, LogLevel } from '@/lib/types';
import { CATEGORY_LABEL_KEY, CATEGORY_ORDER } from '@/lib/types';
import { useEventSource } from '@/lib/sse';
import { copyToClipboard } from '@/lib/clipboard';
import { useT } from '@/lib/i18n';
import { useLayoutEdit } from '@/lib/layout-edit';
import { DashboardWidget } from '@/components/dashboard-widget';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { errText } from '@/lib/server-error';
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SELECT_TRIGGER_CLASS,
} from '@/components/ui/select-menu';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AppCombobox } from '@/components/glisse-combobox';
import { useFullEffects } from '@/components/glisse-surface';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

type UiLog = LogEntry & { uid: string; fresh?: boolean };

const LEVEL_PILL: Record<LogLevel, string> = {
  info: 'bg-teal-500/15 text-teal-700',
  warn: 'bg-amber-500/15 text-amber-700',
  error: 'bg-rose-500/15 text-rose-700',
  debug: 'bg-purple-500/15 text-purple-700',
};

/**
 * 每个日志分类一个独立文字色，作用在行首的「类型」段。
 * 与级别色并存：类型段用分类色，其余内容沿用级别色。
 */
const CATEGORY_TEXT: Record<LogCategory, string> = {
  system: 'text-slate-600',
  event: 'text-teal-700',
  action: 'text-sky-700',
  plugin: 'text-violet-700',
  gf_event: 'text-emerald-700',
  gf_action: 'text-amber-700',
  gf_plugin: 'text-fuchsia-700',
  sssx_plugin: 'text-cyan-800',
  tg_event: 'text-cyan-700',
  tg_action: 'text-indigo-700',
  tg_plugin: 'text-blue-700',
  kook_event: 'text-lime-700',
  kook_action: 'text-orange-700',
  kook_plugin: 'text-rose-700',
  wx_event: 'text-green-700',
  wx_action: 'text-yellow-700',
  wx_plugin: 'text-pink-700',
  extension: 'text-stone-700',
  sim_event: 'text-blue-700',
  sim_action: 'text-purple-700',
};

/** 级别色：非报错级时只作用在摘要上，与分类色混用 */
const LEVEL_TEXT: Record<LogLevel, string> = {
  info: 'text-teal-700',
  warn: 'text-amber-700',
  error: 'text-rose-700',
  debug: 'text-purple-700',
};

/** 报错级专用：整行统一玫红并加粗，压过分类色 */
const ERROR_ROW = 'text-rose-700 font-semibold';

/** 非报错级的级别强弱微调（配合分类色打底）：debug 淡、info 常规、warn 中粗 */
const LEVEL_EMPHASIS: Record<LogLevel, string> = {
  debug: 'opacity-70',
  info: '',
  warn: 'font-medium',
  error: 'font-semibold',
};

const LEVEL_LABEL: Record<LogLevel, string> = {
  info: 'INFO',
  warn: 'WARN',
  error: 'ERROR',
  debug: 'DEBUG',
};

/** 级别筛选下拉里的人读标签：与日志正文里的 INFO/WARN 数据令牌区分，这里走 i18n，
 *  而 LEVEL_LABEL 仍用于日志行正文 / 详情面板里展示「数据值」，保持原样不动。 */
const LEVEL_SELECT_KEY: Record<LogLevel, string> = {
  info: 'logs.levelInfo',
  warn: 'logs.levelWarn',
  error: 'logs.levelError',
  debug: 'logs.levelDebug',
};

/** 下拉里「实时日志」的哨兵值：Radix Select 的 Item value 不允许是空字符串 */
const LIVE_LOG = '__live__';

/**
 * 手机端下拉触发器：和搜索框挤在同一排所需的紧凑尺寸。
 * 76px 宽 − 内边距 12 − 箭头 14 − 间距 4 ≈ 46px 正文，11px 字号可放 4 个汉字
 * （选中「官方上报」这类四类目时也不至于截断）。
 * 桌面端还原成原来的 40px 高 / 14px 字号。
 */
const COMPACT_TRIGGER = [
  'h-9 w-[4.75rem] shrink min-w-0 gap-1 px-1.5 text-[11px]',
  // kk-field：底色 / 模糊 / 阴影全部跟「卡片透明度 / 组件模糊度 / 阴影透明度」走，
  // 原来是写死的 bg-white/20 + border-white/40，既不受控也没有阴影
  'kk-field',
  '[&>svg]:h-3.5 [&>svg]:w-3.5',
  'sm:h-10 sm:w-[8.5rem] sm:gap-2 sm:px-3.5 sm:text-sm',
  'sm:[&>svg]:h-4 sm:[&>svg]:w-4',
].join(' ');

/**
 * glisse 下拉列表默认与触发器等宽。竖屏三个筛选按钮均分一行时每个只有 70~80px，
 * 列表再扣掉内边距和勾选图标，选项文字会被挤成一行一个字。给列表一个宽度下限，
 * 由 AppCombobox 在 glisse 定位后贴着视口收口。
 */
const LOG_POPUP_MIN_WIDTH = 192;

/** 取文案的函数签名（= i18n 的 t），用于把模块级纯函数也接进双语 */
type TFn = (key: string, params?: Record<string, string | number | undefined>) => string;

/** 分类名取文案（跟随当前语言）；未知分类原样返回其 key */
function categoryLabel(cat: string, t: TFn): string {
  const key = CATEGORY_LABEL_KEY[cat as LogCategory];
  return key ? t(key) : cat;
}

/**
 * 触发器上的分端文案：手机端只放两个字，桌面端放完整说法。
 * 只影响「收起状态下显示什么」，下拉列表里的选项文本不受影响——
 * 那里的「全部分类 / 全部级别 / 实时日志」仍要写全，否则分不清是「全部」还是某个具体值。
 */
function TriggerLabel({ short, full }: { short: string; full: string }) {
  // 外面再套一层是刻意的：SelectTrigger 上有 `[&>span]:line-clamp-1`，
  // 而 line-clamp 会强制 display:-webkit-box，可能盖掉直接子 span 上的 hidden。
  // 套一层后两个分端 span 至少是孙级，不受该选择器影响，hidden / inline 才切得动。
  return (
    <span className="min-w-0">
      <span className="sm:hidden">{short}</span>
      <span className="hidden sm:inline">{full}</span>
    </span>
  );
}

function uid() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function toUi(entry: LogEntry, fresh = false): UiLog {
  return { ...entry, uid: uid(), fresh };
}

function asLevel(level: string): LogLevel {
  return level in LEVEL_PILL ? (level as LogLevel) : 'info';
}

function formatTime(time: string) {
  // 新格式：本地 `YYYY-MM-DD HH:mm:ss.SSS`；旧格式：UTC ISO `...Z`
  const s = String(time || '').trim();
  if (!s) return '';
  if (s.includes('T') && s.endsWith('Z')) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      const pad = (n: number, w = 2) => String(n).padStart(w, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }
  }
  return s.replace('T', ' ').slice(0, 19);
}

function sourceTitle(entry: LogEntry, t: TFn) {
  const raw = (
    entry.prefix
    || categoryLabel(entry.category, t)
    || entry.category
    || 'System'
  ).trim();
  if (!raw) return 'System';

  // 完整解析多段 [a] [b]，避免 /^\[|\]$/ 只砍掉首尾括号导致「咔咔珂] [连接] [测试」
  const parts: string[] = [];
  const re = /\[([^\]]*)\]/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const between = raw.slice(last, m.index).trim();
    if (between) parts.push(between.replace(/^\[+/, '').replace(/\]+$/, ''));
    const inner = m[1].trim();
    if (inner) parts.push(inner);
    last = m.index + m[0].length;
  }
  const rest = raw.slice(last).trim().replace(/^\[+/, '').replace(/\]+$/, '');
  if (rest) parts.push(rest);

  // 来源同样摊平为单行，避免带换行的 prefix 把预览行撑开
  const title = parts.length > 0 ? parts.join(' · ') : raw;
  return title.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function entryBody(entry: LogEntry) {
  const parts = [entry.message];
  if (entry.detail) parts.push(entry.detail);
  return parts.join('\n');
}

function entryPlainText(entry: LogEntry, t: TFn) {
  return `${formatTime(entry.time)} [${LEVEL_LABEL[asLevel(entry.level)]}] ${sourceTitle(entry, t)}\n${entryBody(entry)}`;
}

function tryParseJson(text: string): unknown | null {
  const t = text.trim();
  if (!t || (t[0] !== '{' && t[0] !== '[')) return null;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return null;
  }
}

function highlightJson(value: unknown, indent = 0): ReactNode {
  const pad = '  '.repeat(indent);
  if (value === null) {
    return <span className="text-violet-600">null</span>;
  }
  if (typeof value === 'boolean') {
    return <span className="text-violet-600">{String(value)}</span>;
  }
  if (typeof value === 'number') {
    return <span className="text-emerald-600">{value}</span>;
  }
  if (typeof value === 'string') {
    return <span className="text-sky-600">{JSON.stringify(value)}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return (
      <>
        {'[\n'}
        {value.map((item, i) => (
          <span key={i}>
            {pad}  {highlightJson(item, indent + 1)}
            {i < value.length - 1 ? ',\n' : '\n'}
          </span>
        ))}
        {pad}]
      </>
    );
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return (
      <>
        {'{\n'}
        {entries.map(([k, v], i) => (
          <span key={k}>
            {pad}  <span className="text-rose-600">{JSON.stringify(k)}</span>
            {': '}
            {highlightJson(v, indent + 1)}
            {i < entries.length - 1 ? ',\n' : '\n'}
          </span>
        ))}
        {pad}{'}'}
      </>
    );
  }
  return String(value);
}

function useIsMobile(breakpoint = 768) {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${breakpoint - 1}px)`);
    const apply = () => setMobile(mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [breakpoint]);
  return mobile;
}


/**
 * 预览用媒体占位：图片 / 语音 / 视频等非文本内容在预览里只留 [图片] [语音] [视频]。
 * 覆盖全部协议与实现（OneBot11 CQ 码、NapCat/LLOneBot/go-cqhttp 等同源实现、
 * 官方机器人的媒体 URL、base64 负载），详情浮窗仍展示完整原文。
 */
/** 未知 CQ 段的兜底中文名：宁可显示 [xxx]，也不要把原始 CQ 串漏进预览 */
const CQ_MISC: Record<string, string> = {
  image: '[图片]',
  record: '[语音]',
  video: '[视频]',
  face: '[表情]',
  file: '[文件]',
  reply: '[回复]',
  forward: '[转发]',
  json: '[卡片]',
  xml: '[卡片]',
  node: '[转发]',
  at: '@',
  dice: '[骰子]',
  rps: '[猜拳]',
  shake: '[窗口抖动]',
  poke: '[戳一戳]',
  share: '[分享]',
  music: '[音乐]',
  redbag: '[红包]',
  contact: '[推荐]',
  location: '[位置]',
  markdown: '[卡片]',
  cardimage: '[卡片]',
  tts: '[文字转语音]',
  mface: '[表情]',
  miniapp: '[小程序]',
  gift: '[礼物]',
};

/**
 * OneBot11 消息段数组 → 可读文本。
 * 「输出」侧 send_* 的 message 是 `[{"type":"text","data":{"text":"…"}}, …]`，
 * 老日志文件里落盘的就是这串 JSON，后端修好了也救不了历史数据，只能前端兜。
 */
function segmentsToText(list: unknown[]): string {
  const out: string[] = [];
  for (const seg of list) {
    if (!seg || typeof seg !== 'object') continue;
    const o = seg as Record<string, unknown>;
    const type = String(o.type ?? '').toLowerCase();
    const data = (o.data && typeof o.data === 'object') ? o.data as Record<string, unknown> : {};
    const text = typeof data.text === 'string' ? data.text : '';
    if (type === 'text') {
      if (text) out.push(text);
      continue;
    }
    if (type === 'at') {
      const qq = String(data.qq ?? '');
      out.push(qq === 'all' ? '@全体成员' : (qq ? `@${qq}` : '@成员'));
      continue;
    }
    const tag = CQ_MISC[type];
    if (tag && tag !== '@') {
      out.push(tag);
      continue;
    }
    if (text) out.push(text);
    else if (type) out.push(`[${type}]`);
  }
  return out.join('');
}

/**
 * 摘要本身就带 JSON 时（历史日志里的 `send_msg: [{"type":"text",…}]`），把 JSON 尾巴
 * 换成可读正文，别把整串代码摆在预览里。解析不了（被 120 字符截断）就退而求其次抓文本段。
 */
function humanizeJsonInMessage(s: string): string {
  const at = s.search(/[[{]/);
  if (at < 0) return '';
  const head = s.slice(0, at).trimEnd();
  const tail = s.slice(at);

  let body = '';
  const parsed = tryParseJson(tail);
  if (Array.isArray(parsed)) {
    body = segmentsToText(parsed);
  } else if (parsed && typeof parsed === 'object') {
    const o = parsed as Record<string, unknown>;
    if (Array.isArray(o.message)) body = segmentsToText(o.message);
    else {
      for (const k of ['content', 'text', 'prompt'] as const) {
        const v = o[k];
        if (typeof v === 'string' && v.trim()) {
          body = stripMarkup(v);
          break;
        }
      }
    }
  }

  // JSON 被 120 字符截断、解析不了时：直接抠 "text":"…"（闭合引号可能也被截掉，故设为可选），
  // 抠不到再退一级抠 "type":"…" 换成媒体标签
  if (!body && /"text"\s*:/.test(tail)) {
    const texts: string[] = [];
    const re = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(tail))) texts.push(m[1].replace(/\\"/g, '"'));
    body = texts.join(' ');
  }
  if (!body && /"type"\s*:/.test(tail)) {
    const tags: string[] = [];
    const re = /"type"\s*:\s*"([a-z_]+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(tail))) tags.push(CQ_MISC[m[1].toLowerCase()] ?? `[${m[1]}]`);
    body = tags.join('');
  }

  if (!body) return '';
  return head ? `${head} ${body}` : body;
}

/** openid 这类长 ID 的短写形式：4106…6F8443E */
function shortOpenid(id: string): string {
  const s = String(id ?? '').trim();
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}…${s.slice(-5)}`;
}

/** 后端没能解析出名字时（历史日志）的 @ 兜底：至少留个能认出来的短 ID */
function atFallback(id: string | undefined): string {
  const t = String(id ?? '').trim();
  if (!t || t === 'everyone' || t === 'all') return '@全体成员';
  return `@${shortOpenid(t)}`;
}

function previewMedia(text: string): string {
  let s = text;
  // 上游若在 CQ 码中间截断（160 字符上限），闭合的 ] 会丢失，后面所有正则都匹配不到。
  // 先把结尾这半截 CQ 补上 ]，避免原始参数串漏进预览。
  s = s.replace(/(\[CQ:[a-z_]+[^\]]*)$/gi, '$1]');
  // CQ 码：图片 / 语音 / 视频
  s = s.replace(/\[CQ:image[^\]]*\]/gi, '[图片]');
  s = s.replace(/\[CQ:record[^\]]*\]/gi, '[语音]');
  s = s.replace(/\[CQ:video[^\]]*\]/gi, '[视频]');
  // CQ 码：其余非文本段，避免预览被参数串淹没
  s = s.replace(/\[CQ:face[^\]]*\]/gi, '[表情]');
  s = s.replace(/\[CQ:file[^\]]*\]/gi, '[文件]');
  s = s.replace(/\[CQ:(?:json|xml)[^\]]*\]/gi, '[卡片]');
  s = s.replace(/\[CQ:forward[^\]]*\]/gi, '[转发]');
  s = s.replace(/\[CQ:reply[^\]]*\]/gi, '[回复]');
  // @：全体单独标出，其余带出 QQ 号，比一串 CQ 参数有用
  s = s.replace(/\[CQ:at[^\]]*\]/gi, (m) => {
    const q = /qq=([^,\]]+)/i.exec(m);
    if (!q) return '@成员';
    return q[1] === 'all' ? '@全体成员' : `@${q[1]}`;
  });
  // 兜底：任何还没被认领的 CQ 段都换成中文标签，不留原始参数串
  s = s.replace(/\[CQ:([a-z_]+)[^\]]*\]/gi, (_m, type: string) => CQ_MISC[type.toLowerCase()] ?? `[${type}]`);
  // QQ 官方表情：<faceType=6,faceId="0",ext="...">
  s = s.replace(/<faceType=[^>]*>/gi, '[表情]');
  // 官方 @ 标记：<@openid> / <qqbot-at-user id=""/> / <qqbot-at-everyone />。
  // 后端已经把能认出来的换成「@名字」了，这里只是历史日志的兜底。
  // 关键：不能替换成光秃秃的 '@'——那会把被 @ 的人整个抹掉，预览上就只剩一个「@ 」。
  s = s.replace(/<qqbot-at-everyone[^>]*>/gi, '@全体成员');
  s = s.replace(/<qqbot-at-user[^>]*>/gi, (m) => atFallback(/id\s*=\s*["']?([^"'\s/>]+)/i.exec(m)?.[1]));
  s = s.replace(/<@([^>]*)>/g, (_m, id: string) => atFallback(id));
  // 裸媒体地址（官方机器人 / 微信 / KOOK 等直接带 URL 的情况）
  s = s.replace(/https?:\/\/[^\s"'）)]+\.(?:png|jpe?g|gif|webp|bmp)/gi, '[图片]');
  s = s.replace(/https?:\/\/[^\s"'）)]+\.(?:mp4|mov|mkv|webm)/gi, '[视频]');
  s = s.replace(/https?:\/\/[^\s"'）)]+\.(?:amr|silk|mp3|wav|ogg|m4a)/gi, '[语音]');
  // base64 媒体负载，整段替换避免刷屏
  s = s.replace(/base64:\/\/[A-Za-z0-9+/=]{16,}/g, '[媒体]');
  return s;
}

/** 去掉 markdown / 标签语法，压成一段可读纯文本 */
function stripMarkup(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[#*`_~>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * message 是纯 API 路径时（官方机器人输出就是这样），从 detail 里摘一段正文，
 * 否则预览只剩 `/v2/groups/.../messages` 这种没有信息量的串。
 */
function briefFromDetail(detail: string | undefined): string {
  if (!detail) return '';
  const parsed = tryParseJson(detail);
  if (!parsed || typeof parsed !== 'object') return '';
  const o = parsed as Record<string, unknown>;
  const md = o.markdown;
  if (md && typeof md === 'object') {
    const c = (md as Record<string, unknown>).content;
    if (typeof c === 'string' && c.trim()) return stripMarkup(c);
  }
  for (const k of ['content', 'text', 'message', 'prompt'] as const) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return stripMarkup(v);
  }
  return '';
}

const API_PATH_RE = /^(?:\/v\d+\/|v\d+\/|https?:\/\/)/;

/**
 * 官方机器人的图片 / 视频 / 语音挂在 attachments 上，正文 content 是空的，
 * 此时后端给的 message 只会是「(非文本)」——要从 attachments 里认出媒体类型。
 */
function mediaFromDetail(detail: string | undefined): string {
  // 先做廉价子串判断，避免每条日志都去 JSON.parse
  if (!detail || !detail.includes('attachments')) return '';
  const parsed = tryParseJson(detail);
  if (!parsed || typeof parsed !== 'object') return '';
  const list = (parsed as Record<string, unknown>).attachments;
  if (!Array.isArray(list)) return '';
  const tags: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const ct = String((item as Record<string, unknown>).content_type || '').toLowerCase();
    if (ct.startsWith('image/')) tags.push('[图片]');
    else if (ct.startsWith('video/')) tags.push('[视频]');
    else if (ct.startsWith('audio/') || ct.includes('voice') || ct.includes('silk')) tags.push('[语音]');
    else if (ct) tags.push('[附件]');
  }
  return tags.join('');
}

/**
 * 部分 OneBot11 实现会把消息正文里的 & < > [ ] , 转成 HTML 实体
 * （例如 NapCat 的 `&#91;动画表情&#93;`），预览里还原回可读字符。
 * 必须在 previewMedia 之后执行，否则还原出的 [ ] 会干扰 CQ 码匹配。
 */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#44;/g, ',')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']');
}

/**
 * 预览文本：以 message（后端写好的可读摘要）为主体。
 * detail 是完整上报 JSON（最多 2048 字符），拼进来会让预览变成一大串代码——
 * 它只在详情浮窗里出现。message 缺失时才拿 detail 兜底并截短。
 */
function previewText(entry: LogEntry): string {
  const main = (entry.message || '').trim();
  let text = main;
  if (main && API_PATH_RE.test(main)) {
    const brief = briefFromDetail(entry.detail);
    if (brief) text = `${main} · ${brief}`;
  }
  // 摘要自带 JSON（历史日志里 send_* 的消息段数组）时摘出正文，别把代码摆进预览
  const humanized = humanizeJsonInMessage(text);
  if (humanized) text = humanized;
  // 官方图片/语音/视频：正文为空时 message 只是「(非文本)」，用 attachments 换成媒体标签
  const media = mediaFromDetail(entry.detail);
  if (media) {
    text = text.includes('(非文本)')
      ? text.replace('(非文本)', media)
      : `${text}${text ? ' ' : ''}${media}`;
  } else if (!text) {
    text = (entry.detail || '').trim().slice(0, 300);
  }
  return decodeEntities(previewMedia(text))
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export default function LogsPage() {
  const t = useT();
  const fullEffects = useFullEffects();
  const { layoutReady, editing, hiddenWidgets } = useLayoutEdit();
  /** 普通模式隐藏的组件不渲染；编辑模式全部显示以便冻结/恢复 */
  const showWidget = (id: string) => editing || !hiddenWidgets.has(id);
  const showSearch = showWidget('logs.search');
  const showCategory = showWidget('logs.category');
  const showLevel = showWidget('logs.level');
  const showFile = showWidget('logs.file');
  const showRefresh = showWidget('logs.refresh');
  const showCopy = showWidget('logs.copy');
  const showDownload = showWidget('logs.download');
  const showClear = showWidget('logs.clear');
  const showAutoscroll = showWidget('logs.autoscroll');
  const showAnyTop = showSearch || showCategory || showLevel || showFile;
  const showAnyFilter = showCategory || showLevel || showFile;
  const showAnyAction = showRefresh || showCopy || showDownload || showClear;
  const showAnyToolbar = showAnyAction || showAutoscroll;
  const [logs, setLogs] = useState<UiLog[]>([]);
  const [level, setLevel] = useState<string>('all');
  const [category, setCategory] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [selected, setSelected] = useState<UiLog | null>(null);
  /** 仅初始加载 / 手动刷新时递增，用于列表批量入场；SSE 新日志不改此值 */
  const [listKey, setListKey] = useState(0);
  /** 日志目录下的 .log 文件（点开「选择」时才拉取） */
  const [logFiles, setLogFiles] = useState<LogFileInfo[]>([]);
  /**
   * 临时查看的日志文件名。
   * undefined = 实时机制（默认）；LIVE_LOG = 用户主动切回实时；其它 = 查看该文件。
   * 这个状态不做持久化，刷新页面一定回到实时机制。
   */
  const [viewingFile, setViewingFile] = useState<string | undefined>(undefined);
  const [expandedGroup, setExpandedGroup] = useState<string | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  /** true = 本次滚动直接定位（首次/刷新/换筛选），false = 平滑跟随新日志 */
  const instantScrollRef = useRef(true);
  const autoScrollRef = useRef(autoScroll);
  const levelRef = useRef(level);
  // 插件日志暴增时每条 setState 会把 WebView 主线程拖到 0 帧，按帧合批
  const pendingLogRef = useRef<LogEntry[]>([]);
  const logRafRef = useRef(0);
  const categoryRef = useRef(category);
  const viewingFileRef = useRef(viewingFile);

  /** 是否正在临时查看某个 .log 文件 */
  const isFileView = !!viewingFile && viewingFile !== LIVE_LOG;

  /** 终端语义：最新一条在列表最底部，跟随即滚到底。
   * 先强制 layout 一次，避免 content-visibility 的估算高度让 scrollHeight 失真。 */
  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = boxRef.current;
    if (!el) return;
    // 强制浏览器计算一次真实高度，修正 content-visibility 初始估算带来的偏差
    el.getBoundingClientRect();
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  autoScrollRef.current = autoScroll;
  levelRef.current = level;
  categoryRef.current = category;
  viewingFileRef.current = viewingFile;

  const load = useCallback(async () => {
    setLoading(true);
    // 重新拉取（首次进入 / 刷新 / 切换筛选）后直接定位到底部，不做长距离滚动动画
    instantScrollRef.current = true;
    try {
      const res = await api.logs.list({
        limit: 200,
        level: level === 'all' ? undefined : level,
        category: category === 'all' ? undefined : category,
      });
      // 后端 slice(-limit) 已是「旧 → 新」，直接采用：最新一条落在列表最底部
      setLogs(res.logs.map((e) => toUi(e, false)));
      setListKey((k) => k + 1);
      requestAnimationFrame(() => {
        scrollToBottom('auto');
      });
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setLoading(false);
    }
  }, [level, category, scrollToBottom]);

  /** 点开「选择」时才拉取，避免进页面就多一次请求 */
  // 仅前端加载清理：文件选择器只展示最近 N 个日志文件，磁盘上的源文件全部保留、不删除
  const RECENT_LOG_FILES = 120;
  const groupedLogFiles = useMemo(() => {
    const groups = new Map<string, LogFileInfo[]>();
    for (const f of logFiles) {
      const idx = f.name.indexOf('/');
      const group = idx >= 0 ? f.name.slice(0, idx) : '';
      const list = groups.get(group);
      if (list) list.push(f);
      else groups.set(group, [f]);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : 0));
  }, [logFiles]);

  const loadFileList = useCallback(async () => {
    try {
      const res = await api.logs.files();
      // 后端已按 mtime 倒序返回，这里只保留最近若干，避免长期运行后历史日志塞满选择器
      setLogFiles(res.files.slice(0, RECENT_LOG_FILES));
    } catch (e) {
      toast.error(errText(e));
    }
  }, []);

  /**
   * 选择查看某个 .log 文件（一次性临时查看）。
   * 后端只做读取，不写入内存环形缓冲、不参与计数，刷新页面即回到实时机制。
   */
  const pickLogFile = useCallback(async (value: string) => {
    setViewingFile(value);
    if (value === LIVE_LOG) {
      void load();
      return;
    }
    setLoading(true);
    instantScrollRef.current = true;
    try {
      const res = await api.logs.file(value);
      // 文件里也是按时间「旧 → 新」写入，与实时列表方向一致
      setLogs(res.logs.map((e) => toUi(e, false)));
      setListKey((k) => k + 1);
      requestAnimationFrame(() => {
        scrollToBottom('auto');
      });
      toast.success(t('logs.loaded', { file: value }));
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setLoading(false);
    }
  }, [load, scrollToBottom]);

  useEffect(() => {
    void load();
  }, [load]);

  // 完整特效档的文件菜单用 glisse Menu，它没有 onOpenChange：
  // 挂载时预取一次文件列表，保证首次点开菜单就能看到文件（低配档仍在打开时刷新）。
  useEffect(() => {
    if (fullEffects) void loadFileList();
  }, [fullEffects, loadFileList]);

  useEffect(() => {
    if (!autoScroll) return;
    scrollToBottom(instantScrollRef.current ? 'auto' : 'smooth');
    instantScrollRef.current = false;
  }, [logs, autoScroll, scrollToBottom]);

  useEffect(() => () => {
    if (logRafRef.current) cancelAnimationFrame(logRafRef.current);
  }, []);

  useEventSource((msg) => {
    if (msg.type !== 'log') return;
    if (!autoScrollRef.current) return;
    // 正在临时查看文件时，不把实时日志混进文件列表
    if (viewingFileRef.current && viewingFileRef.current !== LIVE_LOG) return;
    const entry = msg.data as LogEntry;
    const lv = levelRef.current;
    const cat = categoryRef.current;
    if (lv !== 'all' && entry.level !== lv) return;
    if (cat !== 'all' && entry.category !== cat) return;
    pendingLogRef.current.push(entry);
    if (logRafRef.current) return;
    logRafRef.current = requestAnimationFrame(() => {
      logRafRef.current = 0;
      const batch = pendingLogRef.current.splice(0);
      if (!batch.length) return;
      // 终端语义：新日志追加到末尾（最底部）
      setLogs((prev) => [...prev, ...batch.map((e) => toUi(e, true))].slice(-800));
    });
  });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter((e) => {
      const hay = `${e.time} ${e.level} ${e.category} ${e.prefix} ${e.message} ${e.detail || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [logs, query]);

  const onDownload = async () => {
    setDownloading(true);
    try {
      await api.logs.download({
        level: level === 'all' ? undefined : level,
        category: category === 'all' ? undefined : category,
      });
      toast.success(t('logs.downloaded'));
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setDownloading(false);
    }
  };

  const copyAllVisible = () => {
    const text = filtered.map((e) => entryPlainText(e, t)).join('\n\n');
    void copyToClipboard(text || '(empty)').then((ok) => {
      if (ok) toast.success(t('logs.copiedN', { n: filtered.length }));
      else toast.error(t('logs.copyFailed'));
    });
  };

  const confirmClear = async () => {
    setClearing(true);
    try {
      await api.logs.clear();
      setLogs([]);
      setClearOpen(false);
      toast.success(t('logs.cleared'));
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setClearing(false);
    }
  };

  return (
    /* 页面骨架跟随界面外观配色；只有日志流自己保留 kk-fixed-theme（等级语义色不随主题） */
    <div className="flex h-full min-h-0 flex-col gap-3">
      {/* 「运行日志」标题已由顶栏显示，这里直接从筛选区开始 */}
      {/* 竖屏分两行：搜索框独占一行，三个过滤按钮在第二行均分整行宽度——
          原先挤在一行时每按钮只有 76px，英文 Category / Live logs 必然截断。
          桌面（≥640px）恢复单行：搜索框弹性吃剩余、三个下拉固定紧凑宽度。
          触发器文案仍分两套（见 TriggerLabel）：竖屏两字，桌面完整说法。 */}
      {!layoutReady ? (
        <div className="h-10 w-full shrink-0 animate-pulse rounded-xl bg-white/25" />
      ) : showAnyTop ? (
      <div data-tour="logs-filters" className="kk-stagger-item kk-stagger-2 flex shrink-0 flex-wrap items-center gap-1.5 sm:flex-nowrap sm:gap-2">
        {showSearch ? (
        <DashboardWidget id="logs.search" className="w-full min-w-[5.5rem] flex-1 sm:w-auto">
        <div data-tour="logs-search" className="relative w-full">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 z-[1] h-4 w-4 -translate-y-1/2 text-slate-400 sm:left-3" />
          <Input
            className="kk-field h-9 pl-8 pr-2 text-xs placeholder:text-slate-400 focus-visible:ring-1 focus-visible:ring-teal-500/50 sm:h-10 sm:pl-9 sm:pr-3.5 sm:text-sm"
            placeholder={t('logs.searchKeyword')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        </DashboardWidget>
        ) : null}
        {showAnyFilter ? (
        <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto sm:gap-2">
          {fullEffects ? (
            <>
              {/* 完整特效档：三个选择器统一用 glisse Menu（玻璃材质 + iOS 生长动画 + 弹簧） */}
              {showCategory ? (
              <DashboardWidget id="logs.category" className="flex min-w-0 flex-1 sm:flex-none">
              <AppCombobox
                aria-label={t('logs.catShort')}
                data-tour="logs-cat"
                popupMinWidth={LOG_POPUP_MIN_WIDTH}
                value={category}
                onValueChange={setCategory}
                items={[
                  { value: 'all', label: t('logs.catAll') },
                  ...CATEGORY_ORDER.map((k) => ({ value: k, label: categoryLabel(k, t) })),
                ]}
              />
              </DashboardWidget>
              ) : null}
              {showLevel ? (
              <DashboardWidget id="logs.level" className="flex min-w-0 flex-1 sm:flex-none">
              <AppCombobox
                aria-label={t('logs.levelShort')}
                data-tour="logs-level"
                popupMinWidth={LOG_POPUP_MIN_WIDTH}
                value={level}
                onValueChange={setLevel}
                items={[
                  { value: 'all', label: t('logs.levelAll') },
                  ...(['debug', 'info', 'warn', 'error'] as const).map((v) => ({ value: v, label: t(LEVEL_SELECT_KEY[v]) })),
                ]}
              />
              </DashboardWidget>
              ) : null}
              {showFile ? (
              <DashboardWidget id="logs.file" className="flex min-w-0 flex-1 sm:flex-none">
              {/* 文件选择器：列表平铺（分组写进 label），Combobox 自带搜索 / 滚动 */}
              <AppCombobox
                aria-label={t('logs.live')}
                data-tour="logs-file"
                className="kk-log-combobox-file"
                popupMinWidth={LOG_POPUP_MIN_WIDTH}
                value={viewingFile && viewingFile !== LIVE_LOG ? viewingFile : LIVE_LOG}
                onValueChange={(v) => void pickLogFile(v)}
                items={[
                  { value: LIVE_LOG, label: t('logs.live') },
                  ...(groupedLogFiles.length === 0
                    ? [{ value: '__no_log_files__', label: t('logs.noLogFiles'), disabled: true }]
                    : groupedLogFiles.flatMap(([group, files]) => files.map((f) => ({
                        value: f.name,
                        label: group ? group + ' / ' + f.name.slice(group.length + 1) : f.name,
                      })))),
                ]}
              />
              </DashboardWidget>
              ) : null}
            </>
          ) : (
            <>
              {showCategory ? (
              <DashboardWidget id="logs.category" className="flex min-w-0 flex-1 sm:flex-none">
              <Select value={category} onValueChange={setCategory}>
                <SelectTrigger data-tour="logs-cat" className={COMPACT_TRIGGER}>
                  <SelectValue placeholder={t('logs.catShort')}>
                    {category === 'all'
                      ? <TriggerLabel short={t('logs.catShort')} full={t('logs.catAll')} />
                      : categoryLabel(category, t)}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="min-w-[12rem]">
                  <SelectItem value="all">{t('logs.catAll')}</SelectItem>
                  {CATEGORY_ORDER.map((k) => (
                    <SelectItem key={k} value={k}>
                      {categoryLabel(k, t)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              </DashboardWidget>
              ) : null}
              {showLevel ? (
              <DashboardWidget id="logs.level" className="flex min-w-0 flex-1 sm:flex-none">
              <Select value={level} onValueChange={setLevel}>
                <SelectTrigger data-tour="logs-level" className={cn(COMPACT_TRIGGER, 'sm:w-[7.5rem]')}>
                  <SelectValue placeholder={t('logs.levelShort')}>
                    {level === 'all'
                      ? <TriggerLabel short={t('logs.levelShort')} full={t('logs.levelAll')} />
                      : t(LEVEL_SELECT_KEY[level as LogLevel] ?? 'logs.levelError')}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="min-w-[12rem]">
                  <SelectItem value="all">{t('logs.levelAll')}</SelectItem>
                  {(['debug', 'info', 'warn', 'error'] as const).map((v) => (
                    <SelectItem key={v} value={v}>
                      {t(LEVEL_SELECT_KEY[v])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              </DashboardWidget>
              ) : null}
              {showFile ? (
              <DashboardWidget id="logs.file" className="flex min-w-0 flex-1 sm:flex-none">
              <DropdownMenu
                onOpenChange={(open) => {
                  if (!open) return;
                  setExpandedGroup(null);
                  void loadFileList();
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    data-tour="logs-file"
                    className={cn(SELECT_TRIGGER_CLASS, COMPACT_TRIGGER, 'sm:w-[9.5rem]')}
                  >
                    <span className="min-w-0 truncate">
                      {viewingFile === LIVE_LOG || !viewingFile
                        ? <TriggerLabel short={t('logs.liveShort')} full={t('logs.live')} />
                        : viewingFile}
                    </span>
                    <ChevronDown className="shrink-0 opacity-50" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="kk-scroll max-h-96 min-w-[12rem] overflow-y-auto">
                  <DropdownMenuItem onSelect={() => void pickLogFile(LIVE_LOG)}>
                    {t('logs.live')}
                  </DropdownMenuItem>
                  {groupedLogFiles.length === 0 ? (
                    <DropdownMenuItem disabled>{t('logs.noLogFiles')}</DropdownMenuItem>
                  ) : (
                    groupedLogFiles.flatMap(([group, files]) => {
                      if (!group) {
                        return files.map((f) => (
                          <DropdownMenuItem key={f.name} onSelect={() => void pickLogFile(f.name)}>
                            {f.name}
                          </DropdownMenuItem>
                        ));
                      }
                      const expanded = expandedGroup === group;
                      return [
                        <DropdownMenuItem
                          key={'__group__' + group}
                          onSelect={(event) => {
                            event.preventDefault();
                            setExpandedGroup(expanded ? null : group);
                          }}
                          className="cursor-pointer justify-between font-medium"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {expanded ? <ChevronDown /> : <ChevronRight />}
                            <span className="truncate">{group}</span>
                          </span>
                          <span className="shrink-0 text-xs opacity-60">{files.length}</span>
                        </DropdownMenuItem>,
                        ...(expanded
                          ? files.map((f) => (
                            <DropdownMenuItem
                              key={f.name}
                              onSelect={() => void pickLogFile(f.name)}
                              className="pl-7 text-xs"
                            >
                              {f.name.slice(group.length + 1)}
                            </DropdownMenuItem>
                          ))
                          : []),
                      ];
                    })
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              </DashboardWidget>
              ) : null}
            </>
          )}
        </div>
        ) : null}
      </div>
      ) : null}

      {/* 绝对铺满 + 隐藏滚动条，保证可滑 */}
      {/* 手机端抵消外壳 main 的 px-4，把左右留白还给日志行；桌面端保持原边距 */}
      <div
        data-tour="logs-stream"
        /* kk-log-stream：日志流豁免区——全局字体渐变不参与（见 globals.css 未分层区），
           行内的分类色 / 级别色是功能色，必须始终按等级稳定显示。
           kk-fixed-theme：主日志流保持出厂配色（等级语义色不随界面外观走） */
        className="kk-log-stream kk-fixed-theme kk-stagger-item kk-stagger-3 relative -mx-4 min-h-0 flex-1 md:mx-0"
      >
        {/* 终端流：只允许上下滚动，横条与滚动条 UI 均不出现，超出部分按行截断 */}
        <div
          ref={boxRef}
          className="absolute inset-0 flex flex-col overflow-y-auto overflow-x-hidden overscroll-y-contain touch-pan-y no-scrollbar [-webkit-overflow-scrolling:touch]"
        >
          {loading && logs.length === 0 ? (
            <>
              <SkeletonRow />
              <SkeletonRow />
              <SkeletonRow />
              <SkeletonRow />
              <SkeletonRow />
            </>
          ) : filtered.length === 0 ? (
            <div className="kk-glass flex min-h-[12rem] flex-1 items-center justify-center rounded-xl border-dashed text-sm text-muted-foreground">
              {query ? t('logs.noMatch') : t('logs.empty')}
            </div>
          ) : (
            <div key={listKey} className="flex flex-col">
              {filtered.map((entry, index) => (
                <LogRow
                  key={entry.uid}
                  entry={entry}
                  // 入场动画自顶部第一条向下推进（阅读顺序），最多铺 16 行
                  batchIndex={entry.fresh ? undefined : Math.min(index, 16)}
                  onOpen={() => setSelected(entry)}
                />
              ))}
            </div>
          )}

          {/* 暂停提示吸底：终端视口默认停在最新一条，提示需跟着在底部可见 */}
          {!autoScroll && (
            <div className="kk-glass sticky bottom-0 z-10 mt-auto flex shrink-0 items-center gap-2 rounded-xl px-3 py-2 text-xs text-slate-600">
              <Pause className="h-3.5 w-3.5 shrink-0" />
              <span className="flex-1">{t('logs.paused')}</span>
              <button
                type="button"
                className="font-medium text-primary underline-offset-2 hover:underline"
                onClick={() => (isFileView ? void pickLogFile(viewingFile as string) : void load())}
              >
                {t('btn.refresh')}
              </button>
            </div>
          )}
        </div>
      </div>

      {/*
       * 底部工具条：bg-white/10 + border-white/40 + backdrop-blur-sm 全是写死值，
       * 会整条盖掉 kk-glass 的底色与模糊——外观设置管不到它，
       * 而且 10% 的白底几乎等于没有，阴影看着也像不存在。
       * 去掉这三项，交给 .kk-glass 自己的玻璃变量（透明度 / 模糊 / 阴影）。
       */}
      {!layoutReady ? (
        <div className="h-12 w-full shrink-0 animate-pulse rounded-xl bg-white/25" />
      ) : showAnyToolbar ? (
      <div data-tour="logs-toolbar" className="kk-glass kk-stagger-item kk-stagger-4 flex items-center gap-1 rounded-xl px-2 py-1.5">
        {showAnyAction ? (
        <div className="flex items-center gap-0.5">
          {showRefresh ? (
          <DashboardWidget id="logs.refresh" className="shrink-0">
          <Button
            size="icon"
            variant="ghost"
            data-tour="logs-refresh"
            className="h-9 w-9 rounded-lg text-slate-600 hover:bg-white/20 hover:text-slate-800"
            disabled={loading}
            title={isFileView ? t('logs.reread', { file: viewingFile }) : t('btn.refresh')}
            onClick={() => (isFileView ? void pickLogFile(viewingFile as string) : void load())}
          >
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
          </Button>
          </DashboardWidget>
          ) : null}
          {showCopy ? (
          <DashboardWidget id="logs.copy" className="shrink-0">
          <Button
            size="icon"
            variant="ghost"
            data-tour="logs-copy"
            className="h-9 w-9 rounded-lg text-slate-600 hover:bg-white/20 hover:text-slate-800"
            title={t('logs.copyVisible')}
            onClick={copyAllVisible}
          >
            <Copy className="h-4 w-4" />
          </Button>
          </DashboardWidget>
          ) : null}
          {showDownload ? (
          <DashboardWidget id="logs.download" className="shrink-0">
          <Button
            size="icon"
            variant="ghost"
            data-tour="logs-download"
            className="h-9 w-9 rounded-lg text-slate-600 hover:bg-white/20 hover:text-slate-800"
            disabled={downloading}
            title={t('btn.download')}
            onClick={() => void onDownload()}
          >
            <Download className="h-4 w-4" />
          </Button>
          </DashboardWidget>
          ) : null}
          {showClear ? (
          <DashboardWidget id="logs.clear" className="shrink-0">
          <Button
            size="icon"
            variant="ghost"
            data-tour="logs-clear"
            className="h-9 w-9 rounded-lg text-rose-500/80 hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
            // 清空只作用于内存实时日志，查看文件时禁用，避免误解成删文件
            disabled={isFileView}
            title={isFileView ? t('logs.clearDisabledTitle') : t('btn.clear')}
            onClick={() => setClearOpen(true)}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
          </DashboardWidget>
          ) : null}
        </div>
        ) : null}

        {showAutoscroll ? (
        <DashboardWidget id="logs.autoscroll" className={cn(showAnyAction ? 'ml-auto' : 'mr-auto', 'shrink-0')}>
        <div data-tour="logs-autoscroll" className="flex items-center gap-2 pr-1.5">
          <Label htmlFor="autoscroll" className="text-sm font-normal text-slate-600">
            {t('logs.autoScroll')}
          </Label>
          <Switch
            id="autoscroll"
            checked={autoScroll}
            onCheckedChange={(v) => {
              setAutoScroll(v);
              if (v) {
                boxRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
              }
            }}
          />
        </div>
        </DashboardWidget>
        ) : null}
      </div>
      ) : null}

      <LogDetailPanel
        entry={selected}
        open={!!selected}
        onOpenChange={(v) => !v && setSelected(null)}
      />

      <AlertDialog open={clearOpen} onOpenChange={setClearOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('logs.clearConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('logs.clearConfirmDesc')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={clearing}>{t('btn.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={clearing}
              onClick={(e) => {
                e.preventDefault();
                void confirmClear();
              }}
            >
              {clearing ? t('logs.clearing') : t('btn.clear')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SkeletonRow() {
  return (
    <div className="flex min-h-[22px] shrink-0 animate-pulse items-center gap-1 px-3 py-[3px] sm:min-h-[26px] sm:gap-1.5 sm:py-[4px]">
      <div className="h-2 w-10 shrink-0 rounded bg-slate-200/70" />
      <div className="h-2 w-16 shrink-0 rounded bg-slate-100/80" />
      <div className="h-2 w-24 shrink-0 rounded bg-slate-100/80" />
      <div className="h-2 min-w-0 flex-1 rounded bg-slate-100/80" />
    </div>
  );
}

function LogRow({
  entry,
  batchIndex,
  onOpen,
}: {
  entry: UiLog;
  /** 批量入场序号；实时 fresh 日志不传，只用轻量单条动画 */
  batchIndex?: number;
  onOpen: () => void;
}) {
  const level = asLevel(entry.level);
  const t = useT();
  const source = sourceTitle(entry, t);
  // 手机端时间只留「时:分:秒」，年月日部分到 sm 以上才显示
  const timeText = formatTime(entry.time);
  const spaceAt = timeText.indexOf(' ');
  const datePart = spaceAt > 0 ? timeText.slice(0, spaceAt) : '';
  const clockPart = spaceAt > 0 ? timeText.slice(spaceAt + 1) : timeText;
  // 预览文本只算一次：entry 不变时避免重复解析 detail
  const text = useMemo(() => previewText(entry), [entry]);

  return (
    <div
      role="button"
      tabIndex={0}
      // 任何端、任何长度都能点开看完整内容（内容本身就这点时，弹窗里也就是这点）
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      style={{
        // 不用 content-visibility：它会让离屏行跳过内容渲染（只留 contain-intrinsic-size 的空盒子），
        // 这正是折行后「行是空白、内容消失」的来源。行结构简单，800 条以内全量渲染更稳。
        ...(batchIndex != null ? { animationDelay: `${batchIndex * 0.025}s` } : undefined),
      }}
      className={cn(
        // 行容器只负责内边距、配色与交互；两行截断交给内层 clamp 容器（见下）
        'w-full shrink-0 cursor-pointer text-left',
        // 内容只占 1 行就是 1 行高，占满 2 行才撑高——不会凭空空出一行
        'min-h-[22px] py-[3px] sm:min-h-[26px] sm:py-[4px]',
        // 兜底硬裁：可视区只给到「上内边距 + 两行行高」，第三行连字头都露不出来。
        // 关键是只算上内边距——旧写法把下内边距也加进预算（36.8 / 44px），
        // 于是两行之后还多留了 3px（移动端）/ 4px（桌面端）的缝隙，
        // 正好够画出第三行顶部的那一小截字头（报错级文案长、必然折到第三行，所以只有它露）。
        // 移动端 3px + 11px×1.4×2 = 33.8px；桌面端 4px + 12px×1.5×2 = 40px。
        'max-h-[33.8px] sm:max-h-[40px] overflow-hidden',
        // 左右留白提到 1rem 并用 safe-area 兜底，圆角屏 / 刘海机不会吃掉首尾字符
        'pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]',
        'text-[11px] leading-[1.4] sm:text-xs sm:leading-[1.5]',
        'touch-pan-y transition-colors duration-100 hover:bg-white/35 active:bg-white/45',
        // 报错级优先：整行统一玫红加粗，压过分类色
        level === 'error'
          ? ERROR_ROW
          : CATEGORY_TEXT[entry.category as LogCategory] ?? 'text-slate-600',
        // 其余级别：整行分类色打底，摘要再叠级别色——允许一行多色混用
        level !== 'error' && LEVEL_EMPHASIS[level],
        entry.fresh && 'kk-log-append',
        !entry.fresh && batchIndex != null && 'kk-log-batch',
      )}
      title={text}
    >
      {/* 内层是唯一的截断容器，自身不带上下内边距——-webkit-line-clamp 按行盒计数，
          带 padding 时截断边界会被内边距带偏，放行第三行的一小截。内边距留给外层行容器。
          以下全部是同一段文本流里的 inline 片段，没有任何独立宽高/块级容器，
          因此整段一起折行、从行首续排，不会只让摘要单独换行。
          兜底：万一还有超长不可断的串（未识别的协议原始数据），允许它在行内折断，
          而不是把整行撑宽/溢出。正常文本不受影响——只在单词本身放不下时才断。 */}
      <span className="line-clamp-2 break-words">
        {/* 类型段：色相随整行的分类色，仅用字重做区隔 */}
        <span className="font-medium">
          {categoryLabel(entry.category, t)}
        </span>
        <span className="opacity-60"> · </span>
        <span className="opacity-80">{source}</span>
        <span className="opacity-60"> · </span>
        <time className="whitespace-nowrap tabular-nums opacity-80" dateTime={entry.time}>
          {datePart ? <span className="hidden sm:inline">{`${datePart} `}</span> : null}
          {clockPart}
        </time>
        <span className="opacity-60"> · </span>
        {/* 摘要：报错级跟随整行玫红，其余级别叠用级别色 */}
        <span className={cn('font-mono', level !== 'error' && LEVEL_TEXT[level])}>{text}</span>
      </span>
    </div>
  );
}

function LogDetailPanel({
  entry,
  open,
  onOpenChange,
}: {
  entry: UiLog | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const isMobile = useIsMobile();
  const level = entry ? asLevel(entry.level) : 'info';
  const body = entry ? entryBody(entry) : '';
  const parsed = entry
    ? tryParseJson(body) ?? tryParseJson(entry.message) ?? tryParseJson(entry.detail || '')
    : null;

  const copyThis = () => {
    if (!entry) return;
    void copyToClipboard(entryPlainText(entry, t)).then((ok) => {
      if (ok) toast.success(t('logs.copiedContent'));
      else toast.error(t('logs.copyFailed'));
    });
  };

  // 只复制日志原文：有 detail 时只复制 detail 原文（如上报事件的原始 JSON），
  // 不带 message 里后端拼出来的摘要（时间、级别、来源、事件中文描述等）
  const copyBody = () => {
    if (!entry) return;
    const raw = entry.detail?.trim() || entry.message || '';
    void copyToClipboard(raw || '(empty)').then((ok) => {
      if (ok) toast.success(t('logs.copiedRaw'));
      else toast.error(t('logs.copyFailed'));
    });
  };

  return (
    <Dialog open={open && !!entry} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          /* kk-log-stream：详情里的 JSON 高亮 / 玫红报错是语义色，同样豁免字体渐变 */
          'kk-log-stream kk-fixed-theme flex flex-col gap-3 overflow-hidden',
          isMobile ? 'max-h-[min(80dvh,100dvh-2rem)]' : 'max-h-[80vh] max-w-xl',
        )}
      >
        <DialogHeader className="pr-6 text-left">
          <DialogTitle>{t('logs.detailTitle')}</DialogTitle>
          <DialogDescription className="sr-only">{t('logs.detailView')}</DialogDescription>
        </DialogHeader>

        {entry && (
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <time className="text-muted-foreground">{formatTime(entry.time)}</time>
              <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-semibold', LEVEL_PILL[level])}>
                {LEVEL_LABEL[level]}
              </span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                {categoryLabel(entry.category, t)}
              </span>
              <span className="font-semibold text-slate-700">{sourceTitle(entry, t)}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto no-scrollbar rounded-xl border border-white/30 bg-white/15 p-3 backdrop-blur-sm">
              {parsed !== null ? (
                <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-slate-800">
                  {highlightJson(parsed)}
                </pre>
              ) : (
                <pre className="whitespace-pre-wrap break-all font-mono text-xs leading-relaxed text-slate-800">
                  {body}
                </pre>
              )}
            </div>

            <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-stretch sm:justify-center">
              <Button
                className="h-10 w-full min-w-0 justify-center sm:flex-1 sm:basis-0"
                onClick={copyThis}
              >
                <Copy className="h-4 w-4 shrink-0" />
                <span className="truncate">{t('logs.copyFull')}</span>
              </Button>
              <Button
                variant="outline"
                className="h-10 w-full min-w-0 justify-center sm:flex-1 sm:basis-0"
                onClick={copyBody}
              >
                <Copy className="h-4 w-4 shrink-0" />
                <span className="truncate">{t('logs.copyRaw')}</span>
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
