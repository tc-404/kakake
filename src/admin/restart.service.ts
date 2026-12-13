import { rootLogger } from '../core/logger.js';
import { isManagedRelaunch, RELAUNCH_EXIT_CODE } from './launch-mode.js';
import { getPendingUpdate } from './update-install.service.js';

/**
 * 网页触发的「确定重启」。
 *
 * 只有受管启动器（start.bat / start.sh / 便携启动脚本 / mk 拉起的重启循环，均会设置
 * KAKAKE_MANAGED_RELAUNCH=1）才允许：进程以约定退出码 RELAUNCH_EXIT_CODE 退出，外层脚本
 * 看到该码后 →（若有 data/update-pending.json）调用 scripts/apply-update.mjs 应用暂存更新 →
 * 重新拉起框架。未受管的启动方式一律拒绝，提示用户手动重启。
 *
 * 这里只负责「优雅地结束本进程」，绝不自行替换文件——替换在进程退出后由启动器完成，
 * 从根本上规避运行中文件被占用（尤其 Windows 文件锁）的问题。
 *
 * ★ 退出前必须 await 完整清理（graceful-cleanup.ts）再调用 process.exit：
 * process.exit 触发的 exit 事件只能跑同步代码，插件的 plugin_cleanup 是异步的，
 * 若在 exit 钩子里清理根本来不及执行 → 插件 spawn 的常驻子进程变孤儿 →
 * 每次在线更新重启多留一批，CPU 逐次翻倍。清理函数由 main.ts 在 bootstrap 时注入。
 */

let scheduled = false;

/** main.ts 注入的退出前完整清理（返回 Promise，必须 await 完再退出） */
let cleanupFn: (() => Promise<void>) | null = null;

/** 仅供测试注入 exit / cleanup / delay，避免测试进程真的被 process.exit 干掉 */
type TestHooks = {
  delayMs: number;
  cleanup: () => Promise<void>;
  exit: (code: number) => void;
};
let testHooks: TestHooks | null = null;

export type RestartResult = {
  ok: boolean;
  canRestart: boolean;
  willApplyUpdate: boolean;
  message: string;
};

/** main.ts 在 bootstrap 时注册完整清理函数；未注册时退化为只关浏览器（兼容旧路径） */
export function registerRestartCleanup(fn: () => Promise<void>): void {
  cleanupFn = fn;
}

/** 测试专用：注入可控的清理 / 退出 / 延时，避免真的结束测试进程 */
export function setRestartHooksForTest(hooks: TestHooks): void {
  testHooks = hooks;
}

/** 测试专用：复位模块级状态，避免用例间相互污染 */
export function resetRestartStateForTest(): void {
  scheduled = false;
  cleanupFn = null;
  testHooks = null;
}

export function requestRestart(): RestartResult {
  const canRestart = isManagedRelaunch();
  const pending = getPendingUpdate();
  const willApplyUpdate = !!pending;

  if (!canRestart) {
    return {
      ok: false,
      canRestart: false,
      willApplyUpdate,
      message: '当前启动方式不支持自动重启，请手动重启进程后生效。',
    };
  }

  if (scheduled) {
    return { ok: true, canRestart: true, willApplyUpdate, message: '重启已在进行中…' };
  }
  scheduled = true;

  rootLogger.info(
    willApplyUpdate
      ? `[update] 收到重启请求，将应用暂存更新 v${pending?.version} 后重启`
      : '[restart] 收到重启请求，进程即将退出并由启动器重新拉起',
  );

  // 延迟一小段，确保本次 HTTP 响应先回到浏览器，再开始清理 + 退出进程
  const delayMs = testHooks?.delayMs ?? 800;
  setTimeout(() => {
    void (async () => {
      const cleanup = testHooks?.cleanup ?? cleanupFn;
      const exit = testHooks?.exit ?? ((code: number) => process.exit(code));
      if (cleanup) {
        // 硬超时兜底：某个插件的 plugin_cleanup 卡死时不能让用户永远停在「正在重启」。
        // 与 main.ts 的 SIGTERM shutdown 同为 8 秒；超时后照常 exit(86)，
        // 让启动器应用更新并拉起——少数没退干净的插件子进程由 watchdog/新进程重启兜底。
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('退出前清理超时 8s')), 8000);
        });
        try {
          await Promise.race([cleanup(), timeout]);
        } catch (e) {
          rootLogger.warn('[restart] 退出前清理失败或超时，仍继续重启：', e instanceof Error ? e.message : String(e));
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      rootLogger.info(`[restart] 清理完成，以退出码 ${RELAUNCH_EXIT_CODE} 退出，交由启动器处理重启/更新`);
      exit(RELAUNCH_EXIT_CODE);
    })();
  }, delayMs);

  return {
    ok: true,
    canRestart: true,
    willApplyUpdate,
    message: willApplyUpdate ? '正在应用更新并重启…' : '正在重启…',
  };
}
