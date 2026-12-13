import { rootLogger } from '../core/logger.js';

/**
 * 进程退出前的统一资源清理——SIGTERM 优雅退出与在线更新重启（退出码 86）共用。
 *
 * 背景：在线更新曾直接 process.exit(86)，只靠 exit 钩子同步关浏览器，插件的
 * plugin_cleanup（停插件 spawn 的常驻子进程 / 定时器）和连接端点完全没跑，
 * 于是每更新一次就残留一批孤儿进程，CPU 逐次翻倍，只能重启服务器清掉。
 *
 * 本函数只清理由主进程持有的跨进程资源与落盘数据，不负责 process.exit——
 * 调用方决定退出码（正常退出 0 / 交由启动器应用更新 86）。
 * 单项失败全部吞掉但记 warn：清理中的一个坏插件不能挡住进程退出，更不能挡住其它项。
 */
export type GracefulCleanupDeps = {
  browserService: { shutdown(): void };
  connectionManager: { stopAll(): void };
  pluginManagers: Array<{ close(): Promise<void> }>;
  flushDau(): void;
  closeLogStream(): void;
};

export async function runGracefulCleanup(deps: GracefulCleanupDeps): Promise<void> {
  try {
    deps.browserService.shutdown();
  } catch (e) {
    rootLogger.warn('[清理] 关闭渲染工具失败:', e instanceof Error ? e.message : String(e));
  }

  try {
    deps.connectionManager.stopAll();
  } catch (e) {
    rootLogger.warn('[清理] 停止连接端点失败:', e instanceof Error ? e.message : String(e));
  }

  // 各插件管理器串行隔离：一个插件的 plugin_cleanup 抛错不能影响其它插件
  await Promise.allSettled(
    deps.pluginManagers.map(async (m) => {
      try {
        await m.close();
      } catch (e) {
        rootLogger.warn('[清理] 插件管理器 close 失败:', e instanceof Error ? e.message : String(e));
      }
    }),
  );

  try {
    deps.flushDau();
  } catch (e) {
    rootLogger.warn('[清理] DAU 落盘失败:', e instanceof Error ? e.message : String(e));
  }

  try {
    deps.closeLogStream();
  } catch (e) {
    rootLogger.warn('[清理] 关闭日志流失败:', e instanceof Error ? e.message : String(e));
  }
}
