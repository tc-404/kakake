import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../core/logger.js';
import type { ActionCaller } from '../connection/onebot.types.js';
import type { ConnectionManager } from '../connection/connection.manager.js';
import { PATHS } from '../paths.js';
import { configService } from '../core/config.service.js';
import { eventBus } from '../event/event-bus.js';
import { NapCatConfig } from './napcat-config.js';
import { PluginLoader } from './plugin.loader.js';
import { createPluginLogger } from '../core/plugin-logger.js';
import { connectionPluginService } from './connection-plugin.service.js';
import { pluginAccountService } from './plugin-account.service.js';
import { pluginRuntimeKey } from './plugin-account-http.js';
import {
  awaitPluginCleanup,
  awaitPluginHandler,
  createTailSerializer,
  PLUGIN_EVENT_HANDLER_TIMEOUT_MS,
  PLUGIN_EVENT_QUEUE_LIMIT,
  prepareRuntimeCopy,
  PrepareRuntimeResult,
  removeInstallDir,
  type AccountRuntime,
} from './plugin-manager-shared.js';
import { ensurePluginDataLink } from '../core/init-data.js';
import { PluginRouterRegistryImpl } from './router-registry.js';
import { getFrameworkVersion } from '../admin/agreement.service.js';
import { getProxyRuntime, rebindKakakeApi } from '../proxy/runtime/facade.js';
import type {
  PluginEntry,
  PluginModule,
  NapCatPluginContext,
  KakakeCoreCompat,
  KakakeOneBotCompat,
  KakakeProtocol,
} from './plugin.types.js';

/**
 * 账号隔离插件管理器基类（微信 / KOOK 等平台共用）。
 * 平台差异通过 AccountPluginManagerOptions 注入，核心逻辑完全一致。
 * - 安装源：plugins/（按各平台目录前缀区分）
 * - 运行副本：plugins_two/<账号>/
 * - 每个账号独立 plugin_init / 路由 / dataPath
 */
export interface AccountPluginManagerOptions {
  /** 适配器名（config.name 与 adapterName 前缀） */
  adapterName: string;
  /** 日志标签，如 'WxPluginManager' */
  logLabel: string;
  /** 管理器中文名，如 '${this.opts.pluginNoun}管理器' */
  managerNoun: string;
  /** 插件中文名，如 '${this.opts.pluginNoun}' */
  pluginNoun: string;
  /** 启停状态文件路径 */
  statusPath: string;
  /** 连接类型标识，如 'weixin_bot' / 'kook' / 'onebot' */
  connType: string;
  /**
   * 双生插件（sssx）用：除 connType 之外还要接受的连接类型。
   * 例：connType='onebot' + extraConnTypes=['qq_official'] → 两条协议的连接都能装载本插件。
   */
  extraConnTypes?: string[];
  /** 双生插件用：额外监听的事件 / 动作回执总线通道（与 extraConnTypes 对应） */
  extraChannels?: Array<{ eventName: string; actionResultName: string }>;
  /** 连接插件开关分类 */
  pluginKind: 'wx' | 'ss' | 'gf' | 'sssx' | 'tg';
  /** 事件总线：事件名 */
  eventName: string;
  /** 事件总线：动作回执名 */
  actionResultName: string;
  /** 注入事件对象的平台标记键，如 'weixin_bot' / 'kook' / 'onebot' */
  enrichFlagKey: string;
  /**
   * 双生插件用：按连接类型返回注入事件的平台标记键；
   * 不传则一律用 enrichFlagKey。
   */
  enrichFlagKeyByConnType?: (connType: string) => string;
  /** frameworkEnv.ob11Mode 值 */
  ob11Mode: string;
  /** frameworkEnv.protocol 值（双生插件靠它分路；单协议插件恒为其所属协议） */
  protocol?: KakakeProtocol;
  /** 双生插件用：按连接动态解析 frameworkEnv.protocol；缺省用 opts.protocol */
  resolveProtocol?: (connectionId: string) => KakakeProtocol | undefined;
  /**
   * 双生插件用：OneBot 的 self_id 是「连上之后才从事件里带出来」的迟到账号信息。
   * 返回 true 表示账号发生了变化，基类会自动重新同步运行时。
   */
  captureAccountFromEvent?: (event: Record<string, unknown>, connectionId: string) => boolean;
  /**
   * 是否把该事件也派发给 plugin_onmessage（缺省：全部派发）。
   * 双生插件要挡掉非消息事件（如动作回执），否则插件会被回执刷到。
   */
  messageEventFilter?: (event: Record<string, unknown>) => boolean;
  /** 账号未就绪时的报错文案 */
  accountNotReadyError: string;
  /** 目录名过滤（区分本平台插件） */
  dirFilter: (dirName: string) => boolean;
  /** 插件 ID 规范化 */
  resolveId: (pluginId: string) => string;
  /** 连接就绪后确保账号目录，返回是否需要重新同步 */
  ensureAccount: (connectionId: string) => boolean;
  /** 构造出站动作调用器 */
  createActionCaller: (adapterName: string, connId?: string) => ActionCaller;
  /** 插件日志分类（可选，如 gf 的 'gf_plugin'、tg 的 'tg_plugin'）；缺省不传 category */
  loggerCategory?: 'system' | 'plugin' | 'gf_plugin' | 'sssx_plugin' | 'tg_plugin' | 'kook_plugin' | 'wx_plugin' | 'extension';
  /**
   * 会话键提取（可选）：返回同会话事件的串行化键（如 `group:xxx`），
   * 同键事件按到达顺序串行派发、不同键并发；不传则全部并发。
   */
  conversationKey?: (event: Record<string, unknown>) => string | null;
  /** 按连接解析 frameworkEnv.ob11Mode（可选，官方机器人按连接 mode 动态取值）；缺省用静态 opts.ob11Mode */
  resolveOb11Mode?: (connectionId: string) => string;
  /** 按账号解析连接信息（可选，返回动态 ob11Mode）；缺省用 findConnectionIdForAccount + opts.ob11Mode */
  resolveConnectionForAccount?: (accountKey: string) => { id?: string; ob11Mode: string };
  /** 插件事件 handler 单次派发超时（毫秒）；缺省用共享常量，测试可注入更短值 */
  eventHandlerTimeoutMs?: number;
}

export class AccountPluginManagerBase {
  config: Record<string, unknown> = {
    name: '',
    enable: true,
    debug: true,
  };

  readonly NapCatConfig = NapCatConfig;

  protected readonly loader: PluginLoader;
  /** 安装目录扫描目录（未按账号加载的元数据） */
  protected plugins = new Map<string, PluginEntry>();
  /** account::pluginId → 运行时 */
  protected runtimes = new Map<string, AccountRuntime>();
  private enabled = false;
  /** 串行化 sync / 总开关重载，避免并发 sync 用旧 targets 卸掉新实例 */
  private syncTailSerializer = createTailSerializer();
  /** 会话键 → 该会话的派发链（仅在 opts.conversationKey 提供时使用） */
  private readonly conversationChains = new Map<string, Promise<void>>();
  /** 会话键 → 在途（排队 + 处理中）事件数：串行链的背压计数 */
  private readonly conversationChainDepth = new Map<string, number>();
  /** 插件事件 handler 单次派发超时 */
  private readonly eventHandlerTimeoutMs: number;

  constructor(
    protected readonly logger: Logger,
    protected readonly connectionManager: ConnectionManager,
    protected readonly adminHost: string,
    protected readonly adminPort: number,
    protected readonly adminAuthRequired: boolean,
    protected readonly opts: AccountPluginManagerOptions,
  ) {
    this.loader = new PluginLoader(PATHS.plugins, opts.statusPath, logger, opts.dirFilter);
    this.config.name = opts.adapterName;
    this.eventHandlerTimeoutMs = opts.eventHandlerTimeoutMs ?? PLUGIN_EVENT_HANDLER_TIMEOUT_MS;
  }

  /** 本管理器接受的连接类型（含双生插件的第二条协议） */
  private get connTypes(): string[] {
    return [this.opts.connType, ...(this.opts.extraConnTypes ?? [])];
  }

  /** 本管理器监听的事件 / 回执总线通道（含双生插件的第二条协议） */
  private get channels(): Array<{ eventName: string; actionResultName: string }> {
    return [
      { eventName: this.opts.eventName, actionResultName: this.opts.actionResultName },
      ...(this.opts.extraChannels ?? []),
    ];
  }

  private connTypeOf(connectionId?: string): string | null {
    if (!connectionId) return null;
    return configService.getConnection(connectionId)?.type ?? 'onebot';
  }

  get isActive(): boolean {
    return this.enabled && this.runtimes.size > 0;
  }

  async open(): Promise<void> {
    if (this.enabled) return;
    this.enabled = true;
    this.logger.debug(`[${this.opts.logLabel}] 打开 ${this.opts.managerNoun}（按账号多实例）...`);
    await this.scanAndLoadPlugins();
    // 启动时只留一行；一个插件都没有时完全不打扰控制台
    const summary = `[${this.opts.logLabel}] ${this.opts.pluginNoun} ${this.plugins.size} 个 · 运行实例 ${this.runtimes.size} 个`;
    if (this.plugins.size + this.runtimes.size > 0) this.logger.info(summary);
    else this.logger.debug(summary);
  }

  async close(): Promise<void> {
    if (!this.enabled) return;
    this.enabled = false;
    for (const key of [...this.runtimes.keys()]) {
      await this.unloadRuntime(key);
    }
    this.logger.info(`[${this.opts.logLabel}] 已关闭`);
  }

  bindEvents(): void {
    // 双生插件会同时监听多条协议的事件通道（onebot/event + qq_official/event）
    for (const ch of this.channels) {
      eventBus.on(ch.eventName, (payload) => {
        const p = payload as { connectionId?: string; eventType?: string; event?: Record<string, unknown> };
        if (!p.connectionId || !p.event) return;
        void this.onEvent(p.event, p.connectionId, p.eventType);
      });
      eventBus.on(ch.actionResultName, (payload) => {
        const p = payload as { connectionId?: string };
        if (!p.connectionId) return;
        // 回执事件没有原始 event，标记键只能按连接类型反推（双生插件靠它认协议）
        const flagKey = this.opts.enrichFlagKeyByConnType?.(this.connTypeOf(p.connectionId) ?? '')
          ?? this.opts.enrichFlagKey;
        const event = {
          post_type: 'action_result',
          action_result: payload,
          [flagKey]: true,
        } as Record<string, unknown>;
        void this.onEvent(event, p.connectionId, 'action_result');
      });
    }
    eventBus.on('connection/ready', (payload) => {
      const p = payload as { connectionId?: string };
      if (!p.connectionId) return;
      if (this.opts.ensureAccount(p.connectionId)) {
        void this.syncAllPluginRuntimes();
      }
    });
  }

  async onEvent(
    event: Record<string, unknown>,
    connectionId: string,
    eventType?: string,
  ): Promise<void> {
    if (!this.enabled) return;

    // OneBot 的 self_id 是连上后才从事件里带出来的，先补登记账号再判连接类型
    if (this.opts.captureAccountFromEvent?.(event, connectionId)) {
      void this.syncAllPluginRuntimes();
    }

    const conn = configService.getConnection(connectionId);
    if (!conn?.enable) return;
    const connType = conn.type ?? 'onebot';
    if (!this.connTypes.includes(connType)) return;

    const accountKey = pluginAccountService.resolveAccountKey(conn);
    if (!accountKey) return;

    const flagKey = this.opts.enrichFlagKeyByConnType?.(connType) ?? this.opts.enrichFlagKey;
    const enriched = { ...event, t: eventType ?? event.t, [flagKey]: true };
    const targets: AccountRuntime[] = [];
    for (const rt of this.runtimes.values()) {
      if (rt.accountKey !== accountKey) continue;
      if (!this.loader.isMasterEnabled(rt.pluginId)) continue;
      if (!connectionPluginService.isEnabled(connectionId, rt.pluginId, this.opts.pluginKind)) continue;
      targets.push(rt);
    }
    if (targets.length === 0) return;

    const dispatch = async (): Promise<void> => {
      await Promise.allSettled(
        targets.map((rt) => this.callPluginEventHandler(rt, enriched, connectionId)),
      );
    };

    // 有会话键 hook 时：同会话串行、跨会话并发（官方机器人被动回复依赖消息时序）
    const key = this.opts.conversationKey?.(enriched) ?? null;
    if (!key) {
      await dispatch();
      return;
    }
    // 背压：同会话在途事件超过上限时丢弃新事件，防止慢插件把链排到内存无界
    const depth = this.conversationChainDepth.get(key) ?? 0;
    if (depth >= PLUGIN_EVENT_QUEUE_LIMIT) {
      this.logger.warn(
        `[${this.opts.logLabel}] 会话 ${key} 在途事件已达上限 ${PLUGIN_EVENT_QUEUE_LIMIT}，丢弃新事件 (${connectionId})`,
      );
      return;
    }
    this.conversationChainDepth.set(key, depth + 1);
    const prev = this.conversationChains.get(key) ?? Promise.resolve();
    const next = prev.then(dispatch, dispatch);
    this.conversationChains.set(key, next);
    try {
      await next;
    } catch (error) {
      // 保证链本身不残留 rejected 状态，后续同会话事件仍能继续派发
      this.logger.error(`[${this.opts.logLabel}] 事件派发失败 (${connectionId}):`, error);
    } finally {
      // 只有自己仍是最新一环时才摘掉，避免清掉后来者的链
      if (this.conversationChains.get(key) === next) this.conversationChains.delete(key);
      const remaining = (this.conversationChainDepth.get(key) ?? 1) - 1;
      if (remaining <= 0) this.conversationChainDepth.delete(key);
      else this.conversationChainDepth.set(key, remaining);
    }
  }

  private async callPluginEventHandler(
    rt: AccountRuntime,
    event: Record<string, unknown>,
    connectionId: string,
  ): Promise<void> {
    const { entry } = rt;
    if (entry.runtime.status !== 'loaded' || !entry.runtime.module || !entry.runtime.context) return;

    const { module, context: baseContext } = entry.runtime;
    const context = this.createEventContext(baseContext, connectionId, entry.id, rt.accountKey);

    try {
      if (typeof module.plugin_onevent === 'function') {
        const wait = await awaitPluginHandler(
          module.plugin_onevent(context, event), this.eventHandlerTimeoutMs,
        );
        if (wait.timedOut) {
          this.logger.warn(
            `[${this.opts.logLabel}] 插件 ${entry.id}@${rt.accountKey} plugin_onevent 超过 ${wait.elapsedMs}ms 未返回，放弃等待继续派发 (${connectionId})`,
          );
        }
      }
      // 双生插件要挡掉动作回执等非消息事件，否则 plugin_onmessage 会被回执刷到
      const wantMessage = this.opts.messageEventFilter ? this.opts.messageEventFilter(event) : true;
      if (wantMessage && typeof module.plugin_onmessage === 'function') {
        const wait = await awaitPluginHandler(
          module.plugin_onmessage(context, event), this.eventHandlerTimeoutMs,
        );
        if (wait.timedOut) {
          this.logger.warn(
            `[${this.opts.logLabel}] 插件 ${entry.id}@${rt.accountKey} plugin_onmessage 超过 ${wait.elapsedMs}ms 未返回，放弃等待继续派发 (${connectionId})`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `[${this.opts.logLabel}] 插件 ${entry.id}@${rt.accountKey} 事件错误 (${connectionId}):`,
        error,
      );
    }
  }

  protected createEventContext(
    base: NapCatPluginContext,
    connectionId: string,
    pluginId: string,
    accountKey: string,
  ): NapCatPluginContext {
    const adapterName = `${this.opts.adapterName}:${connectionId}:${pluginId}`;
    const dataPath = pluginAccountService.pluginDataDir(pluginId, accountKey);
    const configPath = path.join(dataPath, 'config.json');
    const protocol = this.opts.resolveProtocol?.(connectionId) ?? this.opts.protocol;
    return {
      ...base,
      connectionId,
      adapterName,
      dataPath,
      configPath,
      actions: {
        call: this.opts.createActionCaller(adapterName, connectionId),
      },
      kakake_api: rebindKakakeApi(
        base.kakake_api, `${pluginId}@${accountKey}`, connectionId,
        getProxyRuntime({ manager: this.connectionManager }),
      ),
      frameworkEnv: base.frameworkEnv
        ? {
            ...base.frameworkEnv,
            connectionId,
            ob11Mode: this.opts.resolveOb11Mode
              ? this.opts.resolveOb11Mode(connectionId)
              : this.opts.ob11Mode,
            ...(protocol ? { protocol } : {}),
          }
        : undefined,
    };
  }

  private async scanAndLoadPlugins(): Promise<void> {
    const entries = await this.loader.scanPlugins();
    this.plugins.clear();
    for (const entry of entries) {
      this.plugins.set(entry.id, entry);
    }

    this.logger.debug(`[${this.opts.logLabel}] 扫描到 ${this.plugins.size} 个 ${this.opts.pluginNoun}`);

    for (const entry of this.plugins.values()) {
      await this.syncPluginRuntime(entry.id);
    }
  }

  /** 应加载该插件的全部账号（缺 plugins_two 副本时由 prepareRuntimePaths 自动补齐） */
  listTargetAccountKeys(pluginId: string): string[] {
    if (!this.loader.isMasterEnabled(pluginId)) return [];
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const conn of configService.getConnections().connections) {
      if (!conn.enable || !this.connTypes.includes(conn.type ?? 'onebot')) continue;
      if (!connectionPluginService.isEnabled(conn.id, pluginId, this.opts.pluginKind)) continue;
      const key = pluginAccountService.resolveAccountKey(conn);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    return keys;
  }

  private runSerialized(fn: () => Promise<void>): Promise<void> {
    return this.syncTailSerializer.run(fn);
  }

  getLoadedAccountKeys(pluginId: string): string[] {
    const id = this.opts.resolveId(pluginId);
    const keys: string[] = [];
    for (const rt of this.runtimes.values()) {
      if (rt.pluginId === id) keys.push(rt.accountKey);
    }
    return keys;
  }

  isLoadedForAccount(pluginId: string, accountKey: string): boolean {
    return this.runtimes.has(pluginRuntimeKey(accountKey, this.opts.resolveId(pluginId)));
  }

  private runtimeKeysForPlugin(pluginId: string): string[] {
    const id = this.opts.resolveId(pluginId);
    return [...this.runtimes.keys()].filter((k) => k.endsWith(`::${id}`));
  }

  private async syncPluginRuntime(pluginId: string): Promise<void> {
    return this.runSerialized(() => this.syncPluginRuntimeInner(pluginId));
  }

  private async syncPluginRuntimeInner(pluginId: string): Promise<void> {
    const catalog = this.resolvePluginEntryOrScan(pluginId);
    if (!catalog) return;

    const targets = new Set(this.listTargetAccountKeys(catalog.id));
    // 卸载不再需要的账号实例
    for (const rk of this.runtimeKeysForPlugin(catalog.id)) {
      const rt = this.runtimes.get(rk);
      if (!rt) continue;
      if (!targets.has(rt.accountKey)) {
        await this.unloadRuntime(rk);
      }
    }
    // 加载缺失实例
    for (const accountKey of targets) {
      const rk = pluginRuntimeKey(accountKey, catalog.id);
      if (this.runtimes.has(rk)) continue;
      await this.loadRuntime(catalog.id, accountKey);
    }

    this.refreshCatalogLoadedFlag(catalog.id);
  }

  private refreshCatalogLoadedFlag(pluginId: string): void {
    const catalog = this.plugins.get(pluginId);
    if (!catalog) return;
    const keys = this.getLoadedAccountKeys(pluginId);
    catalog.loaded = keys.length > 0;
    // enable 对齐总开关意图，勿用「是否已加载」冒充，否则未加载会被标成「已禁用」
    catalog.enable = this.loader.isMasterEnabled(pluginId);
    if (keys.length === 0) {
      catalog.runtime = { status: 'unloaded' };
    } else {
      const rt = this.runtimes.get(pluginRuntimeKey(keys[0]!, pluginId));
      if (rt) {
        catalog.runtime = rt.entry.runtime;
        catalog.pluginPath = rt.entry.pluginPath;
      }
    }
  }

  private cloneCatalogEntry(pluginId: string): PluginEntry | null {
    const installMeta = this.loader.rescanPlugin(
      this.plugins.get(pluginId)?.fileId || pluginId,
    );
    if (!installMeta) return null;
    return { ...installMeta, loaded: false, runtime: { status: 'unloaded' } };
  }

  private prepareRuntimePaths(entry: PluginEntry, accountKey: string): PrepareRuntimeResult {
    return prepareRuntimeCopy(entry, accountKey, (fileId) => this.loader.rescanPlugin(fileId), this.opts.logLabel, this.logger);
  }

  private findConnectionIdForAccount(accountKey: string): string | undefined {
    for (const conn of configService.getConnections().connections) {
      if (!conn.enable || !this.connTypes.includes(conn.type ?? 'onebot')) continue;
      if (pluginAccountService.resolveAccountKey(conn) === accountKey) return conn.id;
    }
    return undefined;
  }

  private async loadRuntime(pluginId: string, accountKey: string): Promise<boolean> {
    const rk = pluginRuntimeKey(accountKey, pluginId);
    if (this.runtimes.has(rk)) return true;

    const entry = this.cloneCatalogEntry(pluginId);
    if (!entry || entry.runtime.status === 'error') return false;
    const prep = this.prepareRuntimePaths(entry, accountKey);
    if (!prep.ok) {
      const reason = '无法准备账号运行副本';
      entry.runtime = { status: 'error', error: reason };
      this.logger.error(`[${this.opts.logLabel}] ${reason} ${pluginId}@${accountKey}`);
      return false;
    }
    // 副本刚被刷新过：代次 +1 让整棵模块图失效，否则新副本会命中按 URL 的 ESM 旧缓存
    if (prep.refreshed) this.loader.bumpGeneration(entry.pluginPath);

    const module = await this.loader.loadPluginModule(entry);
    if (!module) {
      const detail = entry.runtime.error ?? '未知原因';
      this.logger.error(`[${this.opts.logLabel}] 模块加载失败 ${pluginId}@${accountKey}: ${detail}`);
      return false;
    }

    const router = new PluginRouterRegistryImpl(entry.id, entry.pluginPath);
    const context = this.createPluginContext(entry, accountKey, router);

    try {
      await module.plugin_init(context);
      entry.loaded = true;
      entry.runtime = { status: 'loaded', module, context };
      this.runtimes.set(rk, { accountKey, pluginId: entry.id, entry, router });
      this.logger.info(
        `[${this.opts.logLabel}] 初始化: ${entry.id}${entry.version ? ` v${entry.version}` : ''} @${accountKey}`,
      );
      this.refreshCatalogLoadedFlag(entry.id);
      return true;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : '初始化失败';
      router.clear();
      this.loader.clearCache(entry.pluginPath);
      entry.loaded = false;
      entry.runtime = { status: 'error', error: msg };
      this.logger.error(`[${this.opts.logLabel}] 初始化失败 ${entry.id}@${accountKey}:`, error);
      return false;
    }
  }

  private async unloadRuntime(runtimeKey: string): Promise<void> {
    const rt = this.runtimes.get(runtimeKey);
    if (!rt) return;

    const { entry, router, accountKey, pluginId } = rt;
    if (entry.runtime.status === 'loaded') {
      const { module, context } = entry.runtime;
      if (module && context && typeof module.plugin_cleanup === 'function') {
        try {
          const wait = await awaitPluginCleanup(module.plugin_cleanup(context));
          if (wait.timedOut) {
            this.logger.warn(
              `[${this.opts.logLabel}] 插件 ${pluginId}@${accountKey} plugin_cleanup 超过 ${wait.elapsedMs}ms 未返回，放弃等待继续卸载`,
            );
          }
        } catch (error) {
          this.logger.error(`[${this.opts.logLabel}] 清理失败 ${pluginId}@${accountKey}:`, error);
        }
      }
    }

    // 插件卸载 / 重载时归还它对渲染工具浏览器的持有，引用清零会自动关进程
    try {
      const { browserService } = await import('../admin/browser.service.js');
      browserService.releaseByPlugin(pluginId);
    } catch { /* ignore */ }

    router.clear();
    // 摘掉这个插件注册的全部接口代理钩子——否则插件卸载后它的 before/after 还会
    // 被后续调用触发，对着一个已经销毁的上下文继续跑
    getProxyRuntime({ manager: this.connectionManager }).releaseScope(`${pluginId}@${accountKey}`);
    this.loader.clearCache(entry.pluginPath);
    entry.loaded = false;
    entry.runtime = { status: 'unloaded' };
    this.runtimes.delete(runtimeKey);
    this.logger.info(`[${this.opts.logLabel}] 已卸载: ${pluginId}@${accountKey}（运行实例 ${this.runtimes.size}）`);
    this.refreshCatalogLoadedFlag(pluginId);
  }

  protected createPluginContext(
    entry: PluginEntry,
    accountKey: string,
    router: PluginRouterRegistryImpl,
  ): NapCatPluginContext {
    ensurePluginDataLink(entry.id, accountKey);

    const dataPath = pluginAccountService.pluginDataDir(entry.id, accountKey);
    const configPath = path.join(dataPath, 'config.json');
    const pluginLogger = createPluginLogger(`${entry.id}@${accountKey}`, this.opts.loggerCategory
      ? { category: this.opts.loggerCategory }
      : undefined);

    // 动态模式（gf：按连接 mode 取 ob11Mode）优先，否则回退「找连接 id + 静态 mode」
    const resolved = this.opts.resolveConnectionForAccount?.(accountKey);
    const connId = resolved?.id ?? this.findConnectionIdForAccount(accountKey);
    const ob11Mode = resolved?.ob11Mode ?? this.opts.ob11Mode;
    const protocol = (connId ? this.opts.resolveProtocol?.(connId) : undefined) ?? this.opts.protocol;
    const actions = {
      call: this.opts.createActionCaller(
        `${this.opts.adapterName}:${accountKey}:${entry.id}`,
        connId,
      ) as ActionCaller,
    };

    const getPluginExports = <T = PluginModule>(pluginId: string): T | undefined => {
      const prefer = this.runtimes.get(pluginRuntimeKey(accountKey, this.opts.resolveId(pluginId)));
      const rt = prefer ?? [...this.runtimes.values()].find((r) => r.pluginId === this.opts.resolveId(pluginId));
      if (!rt || rt.entry.runtime.status !== 'loaded') return undefined;
      return rt.entry.runtime.module as T;
    };

    const coreCompat: KakakeCoreCompat = {
      context: {
        pathWrapper: {
          configPath: PATHS.configRoot,
          pluginPath: PATHS.plugins,
          dataPath: PATHS.data,
        },
      },
    };

    const oneBotCompat: KakakeOneBotCompat = {};

    return {
      core: coreCompat,
      oneBot: oneBotCompat,
      actions,
      pluginName: entry.id,
      pluginPath: entry.pluginPath,
      dataPath,
      configPath,
      NapCatConfig,
      adapterName: `${this.opts.adapterName}:${accountKey}:${entry.id}`,
      kakake_api: getProxyRuntime({ manager: this.connectionManager })
        .createApi(`${entry.id}@${accountKey}`, {
          connectionId: connId,
          // KakakeProtocol 比 ProxyProtocol 多一类 'onebot'（不区分 NapCat / SnowLuma），
          // 交给代理层连上后自己探测，这里不预设
          protocol: protocol === 'qq_official' ? 'official' : undefined,
        }),
      pluginManager: this as unknown as import('./plugin.types.js').IPluginManager,
      logger: pluginLogger,
      router,
      getPluginExports,
      frameworkEnv: {
        frameworkId: 'kakake',
        frameworkVersion: getFrameworkVersion(),
        projectRoot: PATHS.root,
        adminHost: this.adminHost,
        adminPort: this.adminPort,
        adminAuthRequired: this.adminAuthRequired,
        ob11Mode,
        connectionId: connId,
        ...(protocol ? { protocol } : {}),
      },
    };
  }

  getAllPlugins(): PluginEntry[] {
    return [...this.plugins.values()].map((p) => {
      this.refreshCatalogLoadedFlag(p.id);
      return p;
    });
  }

  getLoadedPlugins(): PluginEntry[] {
    return this.getAllPlugins().filter((p) => p.loaded);
  }

  getPluginInfo(pluginId: string): PluginEntry | undefined {
    const entry = this.resolvePluginEntry(pluginId);
    if (entry) this.refreshCatalogLoadedFlag(entry.id);
    return entry;
  }

  /** @param accountKey 指定账号实例；缺省返回任一已加载实例的路由（列表用） */
  getPluginRouter(pluginId: string, accountKey?: string) {
    const id = this.opts.resolveId(pluginId);
    if (accountKey) {
      return this.runtimes.get(pluginRuntimeKey(accountKey, id))?.router;
    }
    for (const rt of this.runtimes.values()) {
      if (rt.pluginId === id) return rt.router;
    }
    // 兼容未规范化 id 的查找
    const entry = this.resolvePluginEntry(pluginId);
    if (entry && entry.id !== id) {
      if (accountKey) {
        return this.runtimes.get(pluginRuntimeKey(accountKey, entry.id))?.router;
      }
      for (const rt of this.runtimes.values()) {
        if (rt.pluginId === entry.id) return rt.router;
      }
    }
    return undefined;
  }

  getRuntimeEntry(pluginId: string, accountKey: string): PluginEntry | undefined {
    const entry = this.resolvePluginEntry(pluginId);
    const id = entry?.id ?? this.opts.resolveId(pluginId);
    return this.runtimes.get(pluginRuntimeKey(accountKey, id))?.entry;
  }

  private resolvePluginEntry(pluginId: string): PluginEntry | undefined {
    const trimmed = String(pluginId || '').trim();
    if (!trimmed) return undefined;
    const resolved = this.opts.resolveId(trimmed);
    const direct = this.plugins.get(trimmed) ?? this.plugins.get(resolved);
    if (direct) return direct;
    const lower = trimmed.toLowerCase();
    const resolvedLower = resolved.toLowerCase();
    for (const entry of this.plugins.values()) {
      if (entry.id.toLowerCase() === lower || entry.id.toLowerCase() === resolvedLower) return entry;
      if (String(entry.fileId || '').toLowerCase() === lower) return entry;
      if (String(entry.fileId || '').toLowerCase() === resolvedLower) return entry;
      const pkg = entry.packageJson;
      if (pkg?.plugin === trimmed || pkg?.name === trimmed) return entry;
      if (String(pkg?.plugin || '').toLowerCase() === lower) return entry;
      if (String(pkg?.name || '').toLowerCase() === lower) return entry;
    }
    return undefined;
  }

  private resolvePluginEntryOrScan(pluginId: string): PluginEntry | undefined {
    const existing = this.resolvePluginEntry(pluginId);
    if (existing) return existing;
    const dirname = this.loader.findPluginDirById(pluginId);
    if (!dirname) return undefined;
    const newEntry = this.loader.rescanPlugin(dirname);
    if (!newEntry) return undefined;
    this.plugins.set(newEntry.id, newEntry);
    return newEntry;
  }

  async rescanPlugins(): Promise<number> {
    if (!this.enabled) {
      await this.open();
      return this.plugins.size;
    }

    const scanned = await this.loader.scanAllPlugins();
    const scannedMap = new Map(scanned.map((entry) => [entry.id, entry]));

    for (const [id] of Array.from(this.plugins.entries())) {
      if (!scannedMap.has(id)) {
        for (const rk of this.runtimeKeysForPlugin(id)) {
          await this.unloadRuntime(rk);
        }
        this.plugins.delete(id);
        this.logger.info(`[${this.opts.logLabel}] 插件目录已移除: ${id}`);
      }
    }

    for (const fresh of scanned) {
      this.plugins.set(fresh.id, { ...fresh, loaded: false });
    }

    for (const id of this.plugins.keys()) {
      await this.syncPluginRuntime(id);
    }

    this.logger.info(`[${this.opts.logLabel}] 重新扫描完成，共 ${this.plugins.size} 个插件 / ${this.runtimes.size} 个实例`);
    return this.plugins.size;
  }

  async setConnectionPluginStatus(connectionId: string, pluginId: string, enable: boolean): Promise<void> {
    const resolvedId = this.opts.resolveId(pluginId);
    if (enable) {
      if (!this.loader.isMasterEnabled(resolvedId)) {
        throw new Error('总开关已关闭，无法在连接上启用或复制该插件');
      }
      const conn = configService.getConnection(connectionId);
      const accountKey = pluginAccountService.resolveAccountKey(conn);
      if (!accountKey) {
        throw new Error(this.opts.accountNotReadyError);
      }
      pluginAccountService.ensureAccountRuntimeRoot(accountKey);
      pluginAccountService.copyPluginToAccount(resolvedId, accountKey);
    }
    connectionPluginService.setEnabled(connectionId, resolvedId, enable, this.opts.pluginKind);
    await this.syncPluginRuntime(resolvedId);
  }

  /** 导入 zip 后注册：默认打开总开关，不自动打开连接子开关 */
  async registerImportedPlugin(pluginId: string): Promise<boolean> {
    const dirname = this.loader.findPluginDirById(pluginId) ?? pluginId;
    const entry = this.loader.rescanPlugin(dirname);
    if (!entry?.entryPath) {
      this.logger.warn(`[${this.opts.logLabel}] 导入后无法扫描插件: ${pluginId}`);
      return false;
    }
    this.plugins.set(entry.id, entry);
    // 安全默认：导入只落地代码，绝不自动启用。清掉旧状态键（覆盖安装时可能是 true），
    // 让 isMasterEnabled 的缺省禁用生效；用户必须手动点启用才会执行插件代码。
    this.loader.removeMasterStatus(entry.id);
    // 覆盖导入（更新同名插件）时先把已加载实例卸掉：清缓存 + 代次 +1，
    // syncPluginRuntime 会重新走 loadRuntime（副本按指纹判定刷新），新实例吃全新模块图
    for (const rk of this.runtimeKeysForPlugin(entry.id)) {
      await this.unloadRuntime(rk);
    }
    await this.syncPluginRuntime(entry.id);
    return true;
  }

  async setMasterPluginStatus(pluginId: string, enable: boolean): Promise<void> {
    const resolvedId = this.opts.resolveId(pluginId);
    this.loader.setMasterEnabled(resolvedId, enable);
    if (!enable) {
      await this.syncPluginRuntime(resolvedId);
      return;
    }
    // 总开：与连接子开关一致——覆盖复制 plugins_two 并强制重载，避免内存残留旧实例
    await this.runSerialized(async () => {
      const catalog = this.resolvePluginEntryOrScan(resolvedId);
      if (!catalog) return;
      const targets = this.listTargetAccountKeys(catalog.id);
      for (const rk of this.runtimeKeysForPlugin(catalog.id)) {
        await this.unloadRuntime(rk);
      }
      for (const accountKey of targets) {
        pluginAccountService.copyPluginToAccount(catalog.id, accountKey);
        await this.loadRuntime(catalog.id, accountKey);
      }
      this.refreshCatalogLoadedFlag(catalog.id);
    });
  }

  isMasterEnabled(pluginId: string): boolean {
    return this.loader.isMasterEnabled(this.opts.resolveId(pluginId));
  }

  async syncAllPluginRuntimes(): Promise<void> {
    for (const entry of this.plugins.values()) {
      await this.syncPluginRuntime(entry.id);
    }
  }

  async reloadPlugin(pluginId: string): Promise<boolean> {
    const entry = this.resolvePluginEntry(pluginId);
    if (!entry) return false;

    const id = entry.id;
    const accounts = this.getLoadedAccountKeys(id);
    for (const rk of this.runtimeKeysForPlugin(id)) {
      await this.unloadRuntime(rk);
    }
    const newEntry = this.loader.rescanPlugin(entry.fileId || id);
    if (!newEntry) return false;
    this.plugins.set(newEntry.id, newEntry);
    for (const accountKey of accounts.length ? accounts : this.listTargetAccountKeys(id)) {
      // 重载语义 = 吃进新代码：强制覆盖 plugins_two 运行副本再加载
      try {
        pluginAccountService.copyPluginToAccount(id, accountKey);
      } catch (e) {
        this.logger.warn(`[${this.constructor.name}] 覆盖运行副本失败 ${id}@${accountKey}:`, e);
      }
      await this.loadRuntime(id, accountKey);
    }
    return this.getLoadedAccountKeys(id).length > 0;
  }

  /**
   * 只卸掉运行实例，不动启停状态 / 目录 / 数据。
   * 覆盖安装前用：先释放运行副本与模块图，再让 importer 覆盖 plugins/<id>。
   */
  async unregisterPlugin(pluginId: string): Promise<void> {
    for (const rk of this.runtimeKeysForPlugin(pluginId)) {
      await this.unloadRuntime(rk);
    }
  }

  async uninstallPlugin(pluginId: string, cleanData = false): Promise<void> {
    const entry = this.resolvePluginEntry(pluginId);
    if (!entry) throw new Error(`插件 ${pluginId} 不存在`);

    for (const rk of this.runtimeKeysForPlugin(entry.id)) {
      await this.unloadRuntime(rk);
    }
    this.plugins.delete(entry.id);
    this.loader.removeMasterStatus(entry.id);
    connectionPluginService.removePluginEverywhere(entry.id, this.opts.pluginKind);
    pluginAccountService.removePluginEverywhere(entry.id, cleanData);

    removeInstallDir(entry.id);
  }

  /** 仅移除某连接账号下的运行副本，不删 plugins/ 安装目录 */
  async removeConnectionRuntimePlugin(
    connectionId: string,
    pluginId: string,
    cleanData = false,
  ): Promise<void> {
    const resolvedId = this.opts.resolveId(pluginId);
    const conn = configService.getConnection(connectionId);
    if (!conn) throw new Error('连接不存在');
    const accountKey = pluginAccountService.resolveAccountKey(conn);
    connectionPluginService.setEnabled(connectionId, resolvedId, false, this.opts.pluginKind);
    await this.syncPluginRuntime(resolvedId);
    if (accountKey) {
      pluginAccountService.removeRuntimePlugin(accountKey, resolvedId, cleanData);
    }
  }
}
