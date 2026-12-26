export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogCategory =
  | 'system'
  | 'event'
  | 'action'
  | 'plugin'
  | 'gf_event'
  | 'gf_action'
  | 'gf_plugin'
  | 'sssx_plugin'
  | 'tg_event'
  | 'tg_action'
  | 'tg_plugin'
  | 'kook_event'
  | 'kook_action'
  | 'kook_plugin'
  | 'wx_event'
  | 'wx_action'
  | 'wx_plugin'
  | 'extension'
  | 'sim_event'
  | 'sim_action';

export interface LogEntry {
  time: string;
  level: LogLevel;
  category: LogCategory;
  prefix: string;
  message: string;
  detail?: string;
}

/** 日志目录下的 .log 文件（供控制台临时选择查看） */
export interface LogFileInfo {
  name: string;
  size: number;
  mtime: number;
}

export type ConnectionType = 'onebot' | 'qq_official' | 'weixin_bot' | 'kook' | 'telegram';
export type ConnectionMode = 'reverse' | 'forward' | 'http' | 'http_sse' | 'http_client' | 'https' | 'polling' | 'webhook';

export interface ConnectionStatus {
  id: string;
  name: string;
  type: ConnectionType;
  typeLabel: string;
  mode: ConnectionMode;
  modeLabel: string;
  host: string;
  port: number;
  listenUrl: string;
  /** HTTP 相关：OneBot 协议端 API 根地址 */
  apiUrl?: string;
  /** 接口代理：OneBot 协议端实现（NapCat / SnowLuma），auto = 连接后自动探测 */
  onebotImpl?: 'auto' | 'napcat' | 'snowluma' | 'notrainmeow';
  /** 是否已配置 Access Token（不回传明文） */
  hasAccessToken?: boolean;
  accessTokenLength?: number;
  appSecretLength?: number;
  kookTokenLength?: number;
  telegramTokenLength?: number;
  telegramWebhookSecretLength?: number;
  /** QQ 官方 HTTPS：公网回调基址 */
  webhookBaseUrl?: string;
  enable: boolean;
  connected: boolean;
  botUin?: string;
  accountKey?: string;
  appId?: string;
  sandbox?: boolean;
  /** QQ 官方：显式配置的 Intents（0/undefined = 内置默认） */
  intents?: number;
  /** QQ 官方 HTTPS：回调地址是否已被平台验证通过（未验证前“已连接”没有意义） */
  webhookVerified?: boolean;
  qqSummary?: string;
  weixinSummary?: string;
  weixinLoggedIn?: boolean;
  weixinAccountId?: string;
  kookSummary?: string;
  kookReady?: boolean;
  kookBotUserId?: string;
  /** Telegram Bot：getMe/接入状态摘要 */
  telegramSummary?: string;
  /** 是否已配置 Token 且机器人身份就绪（未就绪时“已连接”没有意义） */
  telegramReady?: boolean;
  telegramBotUserId?: string;
  telegramBotUsername?: string;
  /** getMe 得到的机器人显示名（如「咔咔」），用于卡片副行，避免与 @用户名 重复 */
  telegramBotFirstName?: string;
  telegramMode?: 'polling' | 'webhook';
  /** API 基址：默认 https://api.telegram.org，可填本地 Bot API Server */
  telegramApiBase?: string;
  telegramWebhookUrl?: string;
  /** 测试环境：/bot<token>/test/METHOD */
  telegramTestEnv?: boolean;
  telegramAllowedUpdates?: string[];
  telegramWebhookInfo?: {
    url?: string;
    pending_update_count?: number;
    last_error_message?: string;
    has_custom_certificate?: boolean;
  };
  botProfile?: {
    id: string;
    username: string;
    avatar: string;
    unionOpenid?: string;
    desc?: string;
    shareUrl?: string;
    fetchedAt: number;
  };
  reconnectIntervalMs?: number;
  reconnectMaxAttempts?: number;
  reconnectAttempts?: number;
  reconnecting?: boolean;
  reconnectAbandoned?: boolean;
  hasAvatar?: boolean;
  avatarUpdatedAt?: string;
  /** 首次添加时间（毫秒） */
  createdAt?: number;
  logLayout?: 'legacy' | 'account';
}

export interface PluginItem {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  iconUrl?: string;
  /** 插件卡片背景图（plugin.json 的 background 字段，经 /api/Plugin/Asset 提供） */
  backgroundUrl?: string;
  status: 'active' | 'stopped' | 'disabled' | 'error';
  /** 连接子开关（仅连接面板列表返回） */
  connectionEnabled?: boolean;
  /** 插件总开关（plugins.json / gf-plugins.json / wx-plugins.json） */
  masterEnabled?: boolean;
  /** 插件类型；'sssx' = 双生插件（OneBot + QQ 官方双协议）；'kz' = 扩展插件（不绑连接）；'tg' = Telegram 插件 */
  kind?: 'kakake' | 'gf' | 'wx' | 'ss' | 'sssx' | 'kz' | 'tg';
  /** 连接作用域：账号是否已锁定（QQ / AppID / 微信账号） */
  accountReady?: boolean;
  accountKey?: string;
  /** 是否已复制到 plugins_two/<account>/ */
  runtimeInstalled?: boolean;
  /** 是否允许在本连接开启（总开关开 + 账号就绪） */
  canEnableOnConnection?: boolean;
  /** 连接面板：带账号的后台入口（控制台宿主路由） */
  webUrl?: string;
  /** 经典独立窗口 HTML 后台 */
  legacyWebUrl?: string;
  /** 全局列表：已加载该插件的账号列表 */
  loadedAccounts?: string[];
  errorMessage?: string;
  hasConfig: boolean;
  hasPages: boolean;
  /** plugins/<id>/插件文档.md 是否存在 */
  hasDocs?: boolean;
  homepage?: string;
}

export interface ExtensionPage {
  pluginId: string;
  pluginName?: string;
  path: string;
  title?: string;
  icon?: string;
  description?: string;
  /** html = iframe；module = 动态 import ESM */
  kind?: 'html' | 'module';
  /** 相对插件根的 ESM 路径 */
  module?: string;
  htmlFile?: string;
  /** 控制台宿主路径 */
  hostPath?: string;
  /** 经典独立 HTML 后台 */
  legacyUrl?: string;
  /** ESM 绝对 URL */
  moduleUrl?: string;
}

export interface ConfigSchemaItem {
  key: string;
  type: string;
  label: string;
  description?: string;
  default?: unknown;
  options?: { label: string; value: string | number }[];
  hidden?: boolean;
  placeholder?: string;
}

export const DEFAULT_API_TIMEOUT_MS = 120_000;

/** AI 单次任务最大步数：后端 clamp [10, 200]，缺省 60（data/config.json） */
export const DEFAULT_AI_MAX_STEPS = 60;

export interface KakakeConfig {
  host: string;
  port: number;
  token: string;
  logLevel: LogLevel;
  apiTimeoutMs: number;
  /** AI 最大步数（10–200）；旧后端可能不返回 */
  aiMaxSteps?: number;
  /** 外放 API 开关：开启后 GET /api/public 免登录返回只读概览 */
  publicApiEnabled: boolean;
  proxyApiEnabled: boolean;
  /** 日志写进文件：关闭后日志不落盘、不驻留内存，控制台仅实时显示 */
  logToFile: boolean;
  inboundGuard: boolean;
}

export const DEFAULT_KAKAKE_CONFIG: KakakeConfig = {
  host: '0.0.0.0',
  port: 8787,
  token: '',
  logLevel: 'info',
  apiTimeoutMs: DEFAULT_API_TIMEOUT_MS,
  aiMaxSteps: DEFAULT_AI_MAX_STEPS,
  publicApiEnabled: false,
  proxyApiEnabled: false,
  logToFile: true,
  inboundGuard: true,
};

export type SponsorTier = 'rainbow' | 'gold' | 'silver' | 'bronze';

export interface SponsorItem {
  name: string;
  qq: string;
  amount: string;
  thanks: string;
  priority: number;
  tier: SponsorTier;
}

/**
 * 日志分类 → i18n key。
 *
 * 这里只存 key、不存文案：分类名同时出现在下拉选项、行首类型段和详情弹窗里，
 * 写死中文的话切英文后这些位置全都是中文。取文案走 logsPage 里的 categoryLabel(cat, t)。
 */
export const CATEGORY_LABEL_KEY: Record<LogCategory, string> = {
  system: 'logs.cat.system',
  event: 'logs.cat.event',
  action: 'logs.cat.action',
  plugin: 'logs.cat.plugin',
  gf_event: 'logs.cat.gf_event',
  gf_action: 'logs.cat.gf_action',
  gf_plugin: 'logs.cat.gf_plugin',
  sssx_plugin: 'logs.cat.sssx_plugin',
  tg_event: 'logs.cat.tg_event',
  tg_action: 'logs.cat.tg_action',
  tg_plugin: 'logs.cat.tg_plugin',
  kook_event: 'logs.cat.kook_event',
  kook_action: 'logs.cat.kook_action',
  kook_plugin: 'logs.cat.kook_plugin',
  wx_event: 'logs.cat.wx_event',
  wx_action: 'logs.cat.wx_action',
  wx_plugin: 'logs.cat.wx_plugin',
  extension: 'logs.cat.extension',
  sim_event: 'logs.cat.sim_event',
  sim_action: 'logs.cat.sim_action',
};

/** 与后端 LOG_CATEGORY_ORDER 一致：同协议三项挨在一起 */
export const CATEGORY_ORDER: LogCategory[] = [
  'system',
  'event',
  'action',
  'plugin',
  'gf_event',
  'gf_action',
  'gf_plugin',
  'sssx_plugin',
  'tg_event',
  'tg_action',
  'tg_plugin',
  'kook_event',
  'kook_action',
  'kook_plugin',
  'wx_event',
  'wx_action',
  'wx_plugin',
  'extension',
  'sim_event',
  'sim_action',
];

export const STATUS_MAP: Record<string, { textKey: string; variant: 'success' | 'warning' | 'secondary' | 'destructive' }> = {
  active: { textKey: 'plugins.statusRunning', variant: 'success' },
  stopped: { textKey: 'plugins.statusStopped', variant: 'warning' },
  disabled: { textKey: 'plugins.statusDisabled', variant: 'secondary' },
  error: { textKey: 'plugins.statusError', variant: 'destructive' },
};

/** 资源商店来源（咔咔珂自有源已下线） */
export type StoreOrigin = 'github' | 'custom';

/** 插件商城资源（咔咔插件分区） */
export interface StoreResource {
  id: number;
  title: string;
  version: string;
  author: string;
  category_id: number;
  cat_name: string;
  /** 上游类型：官鸡 / 野鸡 / wxbot 等 */
  resource_type?: string;
  summary: string;
  description: string;
  update_notes: string;
  sort_order: number;
  preview_count: number;
  /**
   * 下载次数。**缺省 = 拿不到**
   * （未配置 GitHub Token，或接口限流失败），此时界面不显示该项。
   */
  download_count?: number;
  tags: string[];
  allow_list: 0 | 1;
  allow_detail: 0 | 1;
  allow_cover_preview: 0 | 1;
  allow_download: 0 | 1;
  download_block_reason: string;
  uploader_name: string;
  created_at: string;
  updated_at: string;
  links: { cover: string; download: string };

  origin?: StoreOrigin;
  /** 插件包标识（= 插件 plugin.json 的 name），用于已安装/可更新判断 */
  plugin_id?: string;
  /** 作者 GitHub 用户名 */
  github?: string;
  /** 归一化类型：野生 / 官方 / 微信 / 其他 */
  type?: string;
  /** 要求的咔咔珂最低版本 */
  min_kakake?: string;
  /** 源码仓库地址 */
  homepage?: string;
  /** 头像直链（GitHub 源卡片图标） */
  avatar_url?: string;
  /** 仓库星数（best-effort，可能缺省） */
  stars?: number;
  /** 安装包 sha256（可选） */
  sha256?: string;
}

export interface StoreComment {
  id: number;
  nickname: string;
  body: string;
  created_at: string;
  created_at_label: string;
}

export type MediaPlatform = 'blbl' | 'dy' | 'toutiao' | 'xhs' | 'ks' | 'tt' | 'x' | 'tg';
export type MediaType = 'video' | 'image' | 'live' | 'animated' | 'unknown';

export interface MediaStats {
  views?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  favorites?: number;
  coins?: number;
  danmaku?: number;
}

export interface MediaParseResult {
  ok: boolean;
  platform: MediaPlatform | null;
  type: MediaType;
  title: string;
  author?: string;
  duration?: number | null;
  /** 发布时间（已格式化文案） */
  publishTime?: string;
  /** 视频体积（人类可读，如 12.34MB） */
  sizeText?: string;
  description: string;
  tags: string[];
  stats: MediaStats;
  cover: string;
  videoUrl: string | null;
  images: string[];
  liveItems: { image: string; video: string }[];
  /** 背景音乐（服务端 src/tools/media/parse-media.ts 的 MediaMusic） */
  music?: { name: string; artist: string; url: string };
  cookie?: string;
  message?: string;
}


/** 开放平台：QQ 官方机器人日活统计 */
export interface OpenPlatformDau {
  today: number;
  yesterday: number;
  last7d: number;
  total: number;
  daily: Array<{ date: string; count: number }>;
}

export interface OpenPlatformAccount {
  id: string;
  appId: string;
  name: string;
  username: string;
  avatar: string;
  unionOpenid?: string;
  sandbox: boolean;
  intents?: number;
  /** 单聊「自动建议」（connections.json 的 suggestPrompts，最多 3 条、每条最多 20 字） */
  suggestPrompts?: string[];
  enable: boolean;
  connected: boolean;
  shareUrl?: string;
  listenUrl: string;
  mode: string;
  webhookVerified?: boolean;
  createdAt?: number;
  /** 只登记了 AppID、还没接入 kakake 的账号 */
  pending?: boolean;
  hasSecret?: boolean;
  desc?: string;
  addedAt?: number;
  dau: OpenPlatformDau | null;
}

export interface OpenPlatformGuild {
  id: string;
  name: string;
  icon: string;
  memberCount: number;
  maxMembers: number;
  description: string;
}

export interface OpenPlatformChannel {
  id: string;
  name: string;
  type: number;
}

export interface OpenPlatformProfile {
  id: string;
  username: string;
  avatar: string;
  unionOpenid?: string;
  desc?: string;
  shareUrl?: string;
  fetchedAt: number;
}

export interface OpenPlatformInsight {
  ok: boolean;
  message?: string;
  profile?: OpenPlatformProfile;
  guilds?: OpenPlatformGuild[];
  gatewayUrl?: string;
  tokenExpiresIn?: number;
  fetchedAt?: number;
}

/* 素材库（QQ 官方素材管理 /v2/media-images，2026-10-21 新增） */

export interface OpenPlatformMediaImage {
  imageId: string;
  /** Markdown 引用链接 qqbot-media://... */
  url: string;
  fileName: string;
  /** 临时预览链接（短时效，不持久化） */
  previewUrl: string;
  /** 上传时间（Unix 秒） */
  createdAt: number;
  /** 过期时间（Unix 秒），每次被消息引用后顺延 */
  expiresAt: number;
}

export interface OpenPlatformMediaList {
  ok: boolean;
  message?: string;
  images?: OpenPlatformMediaImage[];
  nextCursor?: string;
  /** 当前有效图片总数（与数量上限同一口径） */
  total?: number;
  /** 单机器人数量上限 */
  limit?: number;
}

export interface OpenPlatformMediaUploadResult {
  ok: boolean;
  message?: string;
  image?: { imageId: string; url: string; previewUrl: string; ttl: number };
}

/* 自定义菜单与指令面板（bot.q.qq.com/wiki/develop/api-v2/server-inter/menu-panel） */

export type MenuItemType = 'switch' | 'send_message' | 'link' | 'menu';
export type SubMenuItemType = 'send_message' | 'link';
export type PanelItemType = 'command' | 'link';
export type PanelScope = 'c2c' | 'group' | 'channel' | 'dm';

export interface MenuSwitch {
  switch_id?: string;
  default?: boolean;
}

export interface MenuSubItem {
  name?: string;
  type?: SubMenuItemType;
  send_message?: string;
  link?: string;
}

export interface MenuItem {
  name?: string;
  type?: MenuItemType;
  sub_menu_items?: MenuSubItem[];
  send_message?: string;
  link?: string;
  switch?: MenuSwitch;
}

export interface PanelItem {
  name?: string;
  desc?: string;
  type?: PanelItemType;
  only_admin?: boolean;
  link?: string;
}

export interface PanelRecord {
  panel_id?: string;
  scope?: string;
  target_type?: string;
  panel?: { items?: PanelItem[]; remark?: string; version?: number };
  created_at?: string;
  updated_at?: string;
  version?: number;
}

export interface OpenPlatformLogin {
  bound: boolean;
  openid: string;
  appId: string;
  boundAt: number;
  bindIp: string;
}

export interface OpenPlatformState {
  ok: boolean;
  login: OpenPlatformLogin;
  accounts: OpenPlatformAccount[];
}

/* QQ 开放平台文档更新（工具） */

export interface QqDocsWatchJob {
  running: boolean;
  phase: 'idle' | 'discovering' | 'fetching' | 'diffing' | 'done' | 'error';
  startedAt: number;
  finishedAt: number;
  total: number;
  done: number;
  failed: number;
  current: string;
  message: string;
}

export interface QqDocsAddedSection {
  level: number;
  heading: string;
  /** 父级标题路径（如「申请图片上传」），用于区分同名章节 */
  path?: string;
  lines: string[];
  truncatedLines?: boolean;
}

export interface QqDocsChangedSection {
  level: number;
  heading: string;
  /** 父级标题路径（如「申请图片上传」），用于区分同名章节 */
  path?: string;
  added: string[];
  removed: string[];
  truncatedLines?: boolean;
}

export interface QqDocsChangedPage {
  key: string;
  url: string;
  title: string;
  addedSections: QqDocsAddedSection[];
  removedSections: QqDocsAddedSection[];
  changedSections: QqDocsChangedSection[];
}

export interface QqDocsPageRef {
  key: string;
  url: string;
  title: string;
  sectionCount?: number;
}

export interface QqDocsReport {
  scannedAt: number;
  durationMs: number;
  baseline: boolean;
  summary: {
    totalPages: number;
    added: number;
    removed: number;
    changed: number;
    unchanged: number;
    failed: number;
  };
  addedPages: QqDocsPageRef[];
  removedPages: QqDocsPageRef[];
  changedPages: QqDocsChangedPage[];
  /** 修改页面过多时明细只展示前 N 个，这里是被省略明细的页数（总数仍在 summary.changed） */
  omittedChangedDetails?: number;
  failedPages: Array<{ url: string; error: string }>;
  truncated?: boolean;
}

export interface QqDocsWatchState {
  ok: boolean;
  job: QqDocsWatchJob;
  report: QqDocsReport | null;
  /** 历史变更记录（只归档有变更的检测，最新在前） */
  history: QqDocsReport[];
  baseline: { scannedAt: number; pageCount: number } | null;
}
