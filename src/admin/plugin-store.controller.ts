import {
  Controller, Get, Post, Body, Query, Param, Req, Res, ParseIntPipe,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import { kakakeApp } from '../kakake-app.js';
import {
  pluginStoreService,
  PLUGIN_STORE_CAT_NAME,
  Sha256MismatchError,
  StoreFetchError,
  StoreInstallCancelledError,
  acquireInstallSlot,
  isCustomIndexUrl,
  withInstallSlot,
  type StoreOrigin,
} from '../plugin/plugin-store.service.js';
import type { ImportProgress } from '../plugin/plugin.importer.js';
import { ArchiveCancelledError } from '../plugin/archive.js';
import { mirrorPrefixFor, getActiveMirrorId, MIRRORS } from './update-check.service.js';

/** 「我要上传」教程视频，与前端 plugin-store-origin.ts 保持一致 */
const UPLOAD_GUIDE_VIDEO_URL =
  'https://github.com/tc-404/kakake-plugin-main/releases/download/444/kakake-PR.720p.60hz.mp4';
import { readSessionId } from './auth.middleware.js';
import { clientAddressOf } from '../core/net-address.js';
import { registerImportedPluginByKind } from './admin-api.shared.js';

/**
 * 错误码透传：商城的超时 / 网络失败 / HTTP 状态码都带 code，
 * 控制台按码翻译，不再直接把后端的中文（或底层英文）原样上屏。
 */
function storeErrorPayload(e: unknown, fallback: string): { ok: false; code?: string; message: string } {
  if (e instanceof Sha256MismatchError) return { ok: false, code: e.code, message: e.message };
  if (e instanceof StoreFetchError) return { ok: false, code: e.code, message: e.message };
  return { ok: false, message: e instanceof Error ? e.message : fallback };
}

function parseOrigin(raw?: string): StoreOrigin | undefined {
  // 旧客户端可能仍传 kakake：自有源已下线，统一按 github 处理
  if (raw === 'kakake') return 'github';
  if (raw === 'github' || raw === 'custom') return raw;
  return undefined;
}

function updateSessionKey(req: Request): string {
  const sid = readSessionId(req);
  if (sid) return `sid:${sid}`;
  const ip = clientAddressOf(req) || 'unknown';
  return `ip:${ip}`;
}

/**
 * 解析本次请求应使用的镜像前缀：优先用前端传来的镜像 id（用户在更新中心的选择），
 * 缺省时回退到本会话自动选定的镜像——与在线更新共用同一个源。
 */
type InstallOutcome = { ok: boolean; code?: string; message: string; pluginId?: string; kind?: string };

/** 注册到管理器步骤的硬超时：串行队列被前一个卡死插件堵住时，至少让安装以明确失败收场 */
const REGISTER_STEP_TIMEOUT_MS = 30_000;

function withStepTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function resolveMirrorPrefix(req: Request, mirrorRaw?: string): string {
  const explicit = (mirrorRaw || '').trim();
  const id = explicit || getActiveMirrorId(updateSessionKey(req));
  return mirrorPrefixFor(id);
}

@Controller('api/plugin-store')
export class PluginStoreController {
  @Get('origin')
  origin() {
    return {
      ok: true,
      origin: pluginStoreService.getOrigin(),
      customIndexUrl: pluginStoreService.getCustomIndexUrl(),
    };
  }

  /**
   * 「我要上传」教程视频的候选下载地址。
   * 当前选中的镜像排第一，其余镜像依次兜底，最后才直连 GitHub。
   * Android 端按这个顺序逐个尝试，避免直连抖动导致整个下载失败。
   */
  @Get('upload-guide-urls')
  uploadGuideUrls(@Req() req: Request, @Query('mirror') mirror?: string) {
    const selected = (mirror || '').trim() || getActiveMirrorId(updateSessionKey(req));
    const prefixes = [
      mirrorPrefixFor(selected),
      ...MIRRORS.map((m) => mirrorPrefixFor(m.id)),
      '',
    ];
    const urls: string[] = [];
    for (const p of prefixes) {
      if (!p) continue;
      const url = `${p}${UPLOAD_GUIDE_VIDEO_URL}`;
      if (!urls.includes(url)) urls.push(url);
    }
    if (!urls.includes(UPLOAD_GUIDE_VIDEO_URL)) urls.push(UPLOAD_GUIDE_VIDEO_URL);
    return { ok: true, urls };
  }

  @Post('origin')
  setOrigin(@Body() body: { origin?: string; customIndexUrl?: string }) {
    const next = parseOrigin(body?.origin);
    if (!next) {
      return { ok: false, message: '无效的来源（仅 kakake / github / custom）' };
    }
    if (next === 'custom') {
      if (!isCustomIndexUrl(body?.customIndexUrl)) {
        return { ok: false, message: '自定义源地址必须是精确到 .json 的 http(s) 链接' };
      }
      pluginStoreService.setCustomIndexUrl(body.customIndexUrl);
    }
    const saved = pluginStoreService.setOrigin(next);
    return { ok: true, origin: saved };
  }

  @Get('custom-url')
  getCustomUrl() {
    return { ok: true, customIndexUrl: pluginStoreService.getCustomIndexUrl() };
  }

  @Post('custom-url')
  setCustomUrl(@Body() body: { customIndexUrl?: string }) {
    if (!isCustomIndexUrl(body?.customIndexUrl)) {
      return { ok: false, message: '自定义源地址必须是精确到 .json 的 http(s) 链接' };
    }
    const url = pluginStoreService.setCustomIndexUrl(body.customIndexUrl);
    return { ok: true, customIndexUrl: url };
  }

  @Post('validate-custom')
  async validateCustom(@Body() body: { customIndexUrl?: string }) {
    const result = await pluginStoreService.validateCustomIndex(body?.customIndexUrl);
    return { ok: true, ...result };
  }

  @Get('list')
  async list(
    @Req() req: Request,
    @Query('refresh') refresh?: string,
    @Query('origin') originRaw?: string,
    @Query('mirror') mirror?: string,
  ) {
    try {
      const force = refresh === '1' || refresh === 'true';
      const origin = parseOrigin(originRaw);
      const mirrorPrefix = resolveMirrorPrefix(req, mirror);
      const data = await pluginStoreService.fetchList(force, origin, mirrorPrefix);
      return {
        ok: true,
        origin: data.origin,
        catName: PLUGIN_STORE_CAT_NAME,
        catId: data.catId,
        categories: data.categories,
        pinned: data.pinned,
        resources: data.resources,
        stale: data.stale === true,
        /** 数据能力：GitHub 源的「下载次数」依赖本机配置的 Token，没配就没有 */
        capabilities: {
          downloadCounts: pluginStoreService.downloadCountsAvailable(data.origin),
        },
      };
    } catch (e: unknown) {
      return storeErrorPayload(e, '获取商城列表失败');
    }
  }

  @Get('readme')
  async readme(
    @Req() req: Request,
    @Query('repo') repo?: string,
    @Query('refresh') refresh?: string,
    @Query('mirror') mirror?: string,
  ) {
    try {
      const r = (repo || '').trim();
      if (!r) return { ok: false, message: '缺少 repo 参数' };
      const force = refresh === '1' || refresh === 'true';
      const mirrorPrefix = resolveMirrorPrefix(req, mirror);
      const markdown = await pluginStoreService.fetchReadme(r, force, mirrorPrefix);
      if (markdown == null) return { ok: false, message: '未找到文档' };
      return { ok: true, markdown };
    } catch (e: unknown) {
      return storeErrorPayload(e, '获取文档失败');
    }
  }

  @Get('comments')
  async comments(
    @Query('id', ParseIntPipe) id: number,
    @Query('limit') limitRaw?: string,
  ) {
    try {
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
      const data = await pluginStoreService.fetchComments(id, Number.isFinite(limit) ? limit : 50);
      return { ok: true, ...data };
    } catch (e: unknown) {
      return storeErrorPayload(e, '获取评论失败');
    }
  }

  @Get('cover')
  async cover(@Query('id', ParseIntPipe) id: number, @Res() res: Response) {
    try {
      const { buffer, contentType } = await pluginStoreService.fetchCoverBuffer(id);
      res.status(200);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(buffer);
    } catch (e: unknown) {
      res.status(404).json({
        ok: false,
        message: e instanceof Error ? e.message : '封面不可用',
      });
    }
  }

  @Post('install')
  async install(@Req() req: Request, @Body() body: { id?: number; mirror?: string; taskId?: string }) {
    const id = Number(body?.id);
    if (!Number.isFinite(id) || id <= 0) {
      return { ok: false, accepted: false, message: '缺少有效的资源 id' };
    }
    const taskId = typeof body?.taskId === 'string' ? body.taskId.slice(0, 128).trim() : '';
    const mirrorPrefix = resolveMirrorPrefix(req, body?.mirror);

    // 无 taskId 的旧调用方：保持同步返回最终结果（脚本 / 第三方兼容路径）
    if (!taskId) {
      const abort = new AbortController();
      try {
        return await withInstallSlot(() => this.runInstall(id, mirrorPrefix, '', abort.signal));
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : '安装失败' };
      }
    }

    // 同 taskId 已受理（重复点击 / 重试）：幂等返回 accepted，前端继续轮询进度即可
    if (pluginStoreService.hasActiveInstall(taskId)) {
      return { ok: true, accepted: true, taskId, message: '安装任务已在进行中' };
    }

    // 同步申请安装槽：槽位满了当场拒绝，不让用户等一个必然失败的异步任务
    let release: () => void;
    try {
      release = acquireInstallSlot();
    } catch (e) {
      return { ok: false, accepted: false, message: e instanceof Error ? e.message : '安装失败' };
    }
    // 请求入口登记取消通道与进度，随后立即返回：
    // 安装耗时（下载 + 解压 + 注册）不再挂在一个长 POST 上，避免被浏览器 / 代理 / Android WebView
    // 以及前端全局 API 超时单方面切断；前端凭 taskId 轮询 install/progress 与 install/result。
    const abort = pluginStoreService.beginInstall(taskId);
    void this.runInstallTask(id, mirrorPrefix, taskId, abort.signal, release);
    return { ok: true, accepted: true, taskId, message: '安装任务已提交' };
  }

  /**
   * 后台安装任务：无论成功 / 抛错 / 取消，收尾都会写结果、清进度、释放安装槽。
   * 失败任务的 taskId 因此不会残留占位，也不会堵住后续安装。
   */
  private async runInstallTask(
    id: number,
    mirrorPrefix: string,
    taskId: string,
    signal: AbortSignal,
    release: () => void,
  ): Promise<void> {
    let result: InstallOutcome = { ok: false, message: '安装失败' };
    try {
      result = await this.runInstall(id, mirrorPrefix, taskId, signal);
    } catch (e: unknown) {
      result = storeErrorPayload(e, '安装失败');
    } finally {
      try {
        pluginStoreService.finishInstall(taskId, result);
      } finally {
        release();
      }
    }
  }

  /** install 主体：无论成败都归一成 InstallOutcome 交给调用方入暂存 */
  private async runInstall(
    id: number,
    mirrorPrefix: string,
    taskId: string,
    signal: AbortSignal,
  ): Promise<InstallOutcome> {
    let zipPath = '';
    try {
      const { zipPath: downloaded } = await pluginStoreService.downloadToTemp(id, mirrorPrefix, taskId || undefined);
      zipPath = downloaded;
      if (signal.aborted) return { ok: false, code: 'cancelled', message: '已取消安装' };
      if (taskId) pluginStoreService.setInstallPhase(taskId, 'installing');

      const onProgress = taskId
        ? (p: ImportProgress) => pluginStoreService.setInstallStage(taskId, p.stage, p.done, p.count)
        : undefined;
      const result = await kakakeApp.pluginImporter.importFromZip(zipPath, signal, onProgress);
      if (signal.aborted) return { ok: false, code: 'cancelled', message: '已取消安装' };
      if (result.ok && result.pluginId) {
        if (taskId) pluginStoreService.setInstallStage(taskId, 'register');
        let registered = false;
        try {
          registered = await withStepTimeout(
            registerImportedPluginByKind(result.pluginId, result.kind),
            REGISTER_STEP_TIMEOUT_MS,
            '注册插件超时，请稍后到插件页刷新确认',
          );
        } catch (e: unknown) {
          if (signal.aborted) return { ok: false, code: 'cancelled', message: '已取消安装' };
          throw e;
        }
        if (!registered) {
          return {
            ok: false,
            pluginId: result.pluginId,
            kind: result.kind,
            message: '插件已解压，但注册到管理器失败，请到插件页点刷新重试',
          };
        }
      }
      return {
        ok: result.ok,
        pluginId: result.pluginId,
        kind: result.kind,
        message: result.message,
      };
    } catch (e: unknown) {
      if (e instanceof Sha256MismatchError) {
        return { ok: false, code: e.code, message: e.message };
      }
      const cancelled = signal.aborted
        || e instanceof StoreInstallCancelledError
        || e instanceof ArchiveCancelledError
        || (e instanceof Error && (
          e.name === 'StoreInstallCancelledError' || e.name === 'ArchiveCancelledError'
        ));
      if (cancelled) {
        return { ok: false, code: 'cancelled', message: '已取消安装' };
      }
      return storeErrorPayload(e, '安装失败');
    } finally {
      if (zipPath && fs.existsSync(zipPath)) {
        try {
          fs.unlinkSync(zipPath);
        } catch { /* ignore */ }
      }
    }
  }

  /** 用户取消下载：掐断在途 fetch，install 的 POST 会以 code='cancelled' 收场 */
  @Post('install/cancel')
  cancelInstall(@Body() body: { taskId?: string }) {
    const t = typeof body?.taskId === 'string' ? body.taskId.trim() : '';
    if (!t) return { ok: false, message: '缺少 taskId' };
    return pluginStoreService.cancelInstall(t);
  }

  /** 刷新重连：凭 taskId 读结果（可重复查询，不消费；过期由服务端 TTL 清理） */
  @Get('install/result')
  installResult(@Query('taskId') taskId?: string) {
    const t = (taskId || '').trim();
    if (!t) return { found: false };
    const r = pluginStoreService.getInstallResult(t);
    if (!r) return { found: false };
    return { found: true, result: r };
  }

  /** 安装下载进度轮询：前端凭 taskId 读真实字节数与安装子阶段 */
  @Get('install/progress')
  installProgress(@Query('taskId') taskId?: string) {
    const t = (taskId || '').trim();
    if (!t) return { ok: false };
    const p = pluginStoreService.getInstallProgress(t);
    if (!p) return { ok: false };
    return {
      ok: true,
      downloaded: p.downloaded,
      total: p.total,
      phase: p.phase,
      stage: p.stage,
      done: p.done,
      count: p.count,
    };
  }

  @Get('download-config')
  downloadConfig() {
    return { ok: true, ...pluginStoreService.getDownloadConfig() };
  }

  @Post('download-config')
  setDownloadConfig(@Body() body: { multiThread?: boolean; mode?: string; minSizeMB?: number; threads?: number }) {
    const next = pluginStoreService.setDownloadConfig({
      multiThread: typeof body?.multiThread === 'boolean' ? body.multiThread : undefined,
      mode: body?.mode === 'always' || body?.mode === 'minSize' ? body.mode : undefined,
      minSizeMB: typeof body?.minSizeMB === 'number' ? body.minSizeMB : undefined,
      threads: typeof body?.threads === 'number' ? body.threads : undefined,
    });
    return { ok: true, ...next };
  }

  /** 兼容路径参数形式的封面 */
  @Get('cover/:id')
  async coverByParam(@Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    return this.cover(id, res);
  }
}
