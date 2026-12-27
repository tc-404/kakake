import { Controller, Get, Post, Put, Delete, Body, Query, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { configService } from '../core/config.service.js';
import {
  isQqOfficialConnection,
  normalizeSuggestPrompts,
  QQ_SUGGEST_MAX_CHARS,
  QQ_SUGGEST_MAX_ITEMS,
} from '../core/types.js';
import { kakakeApp } from '../kakake-app.js';
import { getDauStats } from '../core/dau.js';
import { PATHS } from '../paths.js';
import { readJsonSafe, writeJsonAtomic } from '../storage/atomic-file.js';
import { clientAddressOf, describeRemoteAddress } from '../core/net-address.js';
import { rootLogger } from '../core/logger.js';
import { ConnectionsApiController } from './connections-api.controller.js';
import {
  fetchQqOfficialAccessToken,
  qqOfficialApiRequest,
  mapQqOfficialMeToProfile,
  pickQqOfficialCredentials,
  type QqOfficialBotProfile,
} from '../connection/qq-official-api.js';
import { createBindTask, bindQrUrl, pollBindResult, decryptBotSecret } from '../connection/qq-bind.js';
import { saveMultipartFile } from './multipart-file.js';

/**
 * 「开放平台」统一管理页：QQ 官方机器人的账号聚合 + 日活 + 扫码接入。
 *
 * 扫码接入的协议对齐腾讯官方 SDK `@tencent-connect/qqbot-connector@1.2.0`
 * （即 OpenClaw / Qwen Code 用的那条通道，等价于 SDK 的 startQrConnect 回调模式）：
 * 二维码指向 `https://q.qq.com/qqbot/openclaw/connect.html`，用户用手机 QQ 扫码后
 * 带回 `{ appId, appSecret }`，后端据此自动建连接——不用申请开发者账号、不用手填凭证。
 * 官方包 license 为 UNLICENSED 且硬依赖 qrcode-terminal，故协议在 connection/qq-bind.ts
 * 自行实现，并未引入或分发该 SDK；官方要求展示平台名称须先邮件申请，本项目未申请，
 * 故 source 留空，扫码页按官方默认显示「第三方机器人」。
 *
 * 账号数据两路来源：
 * 1. data/connections.json 里的 qq_official 连接（已接入的机器人），叠加运行时的
 *    连接状态 / 机器人资料（getStatusList），再补本地统计的日活；
 * 2. data/open-platform.json 里的 pending 列表。官方 SDK 目前一次扫码只带回一个机器人，
 *    其余已有机器人可以手工登记 AppID 后再补密钥接入。
 */

interface PendingAccount {
  appId: string;
  name?: string;
  addedAt?: number;
}

interface OpenPlatformState {
  bind?: {
    openid?: string;
    appId?: string;
    boundAt?: number;
    bindIp?: string;
  };
  pending?: PendingAccount[];
}

/** 自定义菜单：switch 开关、send_message 发消息、link 跳链接、menu 折叠子菜单 */
export type MenuItemType = 'switch' | 'send_message' | 'link' | 'menu';
export type SubMenuItemType = 'send_message' | 'link';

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

export interface MenuConfig {
  items?: MenuItem[];
}

/** 指令面板：command 指令、link 跳链接 */
export type PanelItemType = 'command' | 'link';
export type PanelScope = 'c2c' | 'group' | 'channel' | 'dm';

export interface PanelItem {
  name?: string;
  desc?: string;
  type?: PanelItemType;
  only_admin?: boolean;
  link?: string;
}

export interface PanelConfig {
  items?: PanelItem[];
  remark?: string;
  version?: number;
}

export interface PanelRecord {
  panel_id?: string;
  scope?: string;
  target_type?: string;
  panel?: PanelConfig;
  created_at?: string;
  updated_at?: string;
  version?: number;
}

const PANEL_SCOPES = new Set<string>(['c2c', 'group', 'channel', 'dm']);
const RETRY_LOGGER = (m: string) => rootLogger.warn(`[开放平台] ${m}`);

/** 一次扫码接入的过程态，只存内存（重启即失效，重新扫即可） */
interface BindSession {
  id: string;
  taskId: string;
  /** 解密 AppSecret 用的 AES 密钥，只活在这段内存里 */
  key: string;
  message: string;
  createdAt: number;
  ip: string;
  /** 二维码链接；绑定 task 过期自动换新时递增 version 并重新出图 */
  url: string;
  version: number;
  qrDataUrl: string;
}

async function renderQr(session: BindSession): Promise<void> {
  const QRCode = (await import('qrcode')).default;
  session.qrDataUrl = await QRCode.toDataURL(session.url, {
    width: 280,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: { dark: '#111111', light: '#ffffff' },
  });
}

const bindSessions = new Map<string, BindSession>();
/** 复用「连接管理」那套建连接逻辑，避免两处各写一份 */
const connectionsApi = new ConnectionsApiController();
/** 过程态最长保留 10 分钟 */
const BIND_TTL_MS = 10 * 60 * 1000;

function readState(): OpenPlatformState {
  return readJsonSafe<OpenPlatformState>(PATHS.openPlatform, {}, { label: 'open-platform.json' });
}

function writeState(s: OpenPlatformState): void {
  try {
    writeJsonAtomic(PATHS.openPlatform, s, { trailingNewline: true });
  } catch { /* 落盘失败不影响内存态 */ }
}

/** 清掉过期的过程态 */
function sweepBind(): void {
  const now = Date.now();
  for (const [k, v] of bindSessions) {
    if (now - v.createdAt > BIND_TTL_MS) bindSessions.delete(k);
  }
}

/** GET /users/@me 的响应形状，够 mapQqOfficialMeToProfile 用即可 */
interface QqMeResponse {
  id?: string;
  username?: string;
  avatar?: string;
  union_openid?: string;
  desc?: string;
  bio?: string;
  share_url?: string;
}

interface GuildInfo {
  id?: string;
  name?: string;
  icon?: string;
  member_count?: number;
  max_members?: number;
  description?: string;
}

interface ChannelInfo {
  id?: string;
  name?: string;
  type?: number;
}

@Controller('api/open-platform')
export class OpenPlatformController {
  @Get('state')
  state() {
    const s = readState();
    const bind = s.bind;
    const accounts = this.buildAccounts();
    // 绑定记录只在对应 AppID 仍有现存账号时才算数：删掉机器人后不能继续显示
    // 「已通过扫码接入 AppID xxx」，也不能继续展示已不存在账号的 openid / 绑定 IP
    const boundAppId = String(bind?.appId ?? '').trim();
    const bound = !!boundAppId && accounts.some(
      (a) => !a.pending && String(a.appId ?? '').trim() === boundAppId,
    );
    return {
      ok: true,
      login: {
        bound,
        openid: bound ? (bind?.openid ?? '') : '',
        appId: bound ? boundAppId : '',
        boundAt: bound ? (bind?.boundAt ?? 0) : 0,
        bindIp: bound ? (bind?.bindIp ?? '') : '',
      },
      accounts,
    };
  }

  private buildAccounts() {
    const statusMap = new Map(kakakeApp.connectionManager.getStatusList().map((x) => [x.id, x]));
    const configuredAppIds = new Set<string>();
    const accounts: Array<Record<string, unknown>> = [];

    for (const c of configService.getConnections().connections) {
      if (!isQqOfficialConnection(c)) continue;
      const st = statusMap.get(c.id);
      const appId = String(c.appId ?? '').trim();
      if (appId) configuredAppIds.add(appId);
      accounts.push({
        id: c.id,
        appId,
        name: st?.name || c.name,
        username: st?.botProfile?.username || '',
        avatar: st?.botProfile?.avatar || '',
        desc: st?.botProfile?.desc || '',
        unionOpenid: st?.botProfile?.unionOpenid,
        sandbox: c.sandbox ?? true,
        intents: c.intents,
        suggestPrompts: normalizeSuggestPrompts(c.suggestPrompts),
        enable: c.enable,
        connected: st?.connected ?? false,
        shareUrl: st?.botProfile?.shareUrl,
        listenUrl: st?.listenUrl ?? '',
        mode: st?.mode ?? (c.mode === 'https' ? 'https' : 'forward'),
        webhookVerified: st?.webhookVerified,
        createdAt: c.createdAt,
        hasSecret: !!c.appSecret,
        pending: false,
        dau: appId ? getDauStats(appId) : null,
      });
    }

    for (const p of readState().pending ?? []) {
      const appId = String(p.appId ?? '').trim();
      if (!appId || configuredAppIds.has(appId)) continue;
      accounts.push({
        id: `pending:${appId}`,
        appId,
        name: p.name || '',
        username: '',
        avatar: '',
        desc: '',
        sandbox: true,
        enable: false,
        connected: false,
        listenUrl: '',
        mode: 'forward',
        hasSecret: false,
        pending: true,
        suggestPrompts: [],
        addedAt: p.addedAt ?? 0,
        dau: null,
      });
    }

    return accounts;
  }

  /** 起一次扫码接入：向 q.qq.com 开绑定任务，把二维码链接转成 dataURL 给前端展示 */
  @Post('qr')
  async qr(@Req() req: Request) {
    sweepBind();
    const id = randomUUID().slice(0, 12);
    const session: BindSession = {
      id,
      taskId: '',
      key: '',
      message: '等待扫码',
      createdAt: Date.now(),
      ip: clientAddressOf(req),
      url: '',
      version: 0,
      qrDataUrl: '',
    };

    try {
      const { taskId, key } = await createBindTask();
      session.taskId = taskId;
      session.key = key;
      session.url = bindQrUrl(taskId);
      session.version = 1;
      await renderQr(session);
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '获取二维码失败' };
    }

    bindSessions.set(id, session);
    return { ok: true, id, url: session.url, qrDataUrl: session.qrDataUrl, version: session.version };
  }

  /** 轮询扫码结果；成功后后端自动建连接，账号直接出现在列表里 */
  @Post('poll')
  async poll(@Body() body: { id?: string } = {}) {
    const id = String(body.id ?? '').trim();
    const session = bindSessions.get(id);
    if (!session) return { ok: false, stage: 'error', message: '扫码已结束，请重新生成二维码' };

    // 官方 task 过期后自动开一个新的，二维码跟着换
    let result: { status: string; bots: Array<{ appId: string; encryptedSecret: string; userOpenid?: string }> };
    try {
      result = await pollBindResult(session.taskId);
    } catch (e) {
      session.message = e instanceof Error ? e.message : '查询失败';
      return { ok: true, stage: 'pending', message: session.message, version: session.version };
    }

    if (result.status === 'expired') {
      try {
        const fresh = await createBindTask();
        session.taskId = fresh.taskId;
        session.key = fresh.key;
        session.url = bindQrUrl(fresh.taskId);
        session.version += 1;
        await renderQr(session);
      } catch { /* 换新失败就沿用旧图，下次轮询再试 */ }
      bindSessions.set(id, session);
      return {
        ok: true,
        stage: 'pending',
        message: '二维码已过期，已换新',
        version: session.version,
        qrDataUrl: session.qrDataUrl || undefined,
      };
    }

    if (result.status !== 'completed') {
      session.message = result.status === 'pending' ? '已扫码，请在手机上确认' : '等待扫码';
      return { ok: true, stage: 'pending', message: session.message, version: session.version };
    }

    bindSessions.delete(id);

    const added: string[] = [];
    let lastMessage = '';
    let openid = '';
    for (const bot of result.bots) {
      const appId = String(bot.appId ?? '').trim();
      if (!appId) continue;
      if (bot.userOpenid) openid = bot.userOpenid;
      let appSecret = '';
      try {
        appSecret = decryptBotSecret(session.key, bot.encryptedSecret).trim();
      } catch (e) {
        lastMessage = e instanceof Error ? e.message : 'AppSecret 解密失败';
        continue;
      }
      if (!appSecret) continue;

      const exists = configService.getConnections().connections
        .some((c) => isQqOfficialConnection(c) && String(c.appId ?? '').trim() === appId);
      if (exists) {
        added.push(appId);
        continue;
      }
      const res = await connectionsApi.addConnection({
        type: 'qq_official',
        appId,
        appSecret,
        sandbox: true,
        enable: true,
      });
      if (res && res.ok === false) {
        lastMessage = res.message || '创建连接失败';
        continue;
      }
      added.push(appId);
    }

    if (added.length === 0) {
      return { ok: false, stage: 'error', message: lastMessage || '未能接入任何机器人' };
    }

    const s = readState();
    s.bind = {
      openid: openid || undefined,
      appId: added[0],
      boundAt: Date.now(),
      bindIp: session.ip,
    };
    writeState(s);
    rootLogger.info(
      `[鉴权] 开放平台扫码接入成功（AppID ${added.join('、')}，来源 ${describeRemoteAddress(session.ip)}）`,
    );

    return { ok: true, stage: 'done', appIds: added, openid };
  }

  /** 取消当前扫码 */
  @Post('qr/cancel')
  cancelQr(@Body() body: { id?: string } = {}) {
    const id = String(body.id ?? '').trim();
    bindSessions.delete(id);
    return { ok: true };
  }

  /**
   * 按 AppID 探测机器人资料（GET /users/@me）。
   * 给了密钥就真实拉取；没给密钥只回传 AppID——腾讯没有「无密钥查机器人」的接口。
   */
  @Post('probe')
  async probe(@Body() body: { appId?: string; appSecret?: string; sandbox?: boolean } = {}) {
    const appId = String(body.appId ?? '').trim();
    if (!appId) return { ok: false, message: '请填写 AppID' };
    const secret = String(body.appSecret ?? '').trim();
    if (!secret) return { ok: true, appId, profile: null };

    const onRetry = (m: string) => rootLogger.warn(`[开放平台] ${m}`);
    try {
      const token = await fetchQqOfficialAccessToken(appId, secret, onRetry);
      const me = await qqOfficialApiRequest<QqMeResponse>({
        method: 'GET',
        path: '/users/@me',
        appId,
        accessToken: token.access_token,
        sandbox: body.sandbox ?? true,
        onRetry,
      });
      return { ok: true, appId, profile: mapQqOfficialMeToProfile(me) };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '拉取机器人资料失败' };
    }
  }

  /** 登记一个尚未接入的机器人（只记 AppID，等补密钥） */
  @Post('pending')
  addPending(@Body() body: { appId?: string; name?: string } = {}) {
    const appId = String(body.appId ?? '').trim();
    if (!appId) return { ok: false, message: '请填写 AppID' };
    const s = readState();
    const list = s.pending ?? [];
    if (list.some((x) => x.appId === appId)) return { ok: true, duplicated: true };
    list.push({ appId, name: String(body.name ?? '').trim() || undefined, addedAt: Date.now() });
    s.pending = list;
    writeState(s);
    return { ok: true };
  }

  /** 移除登记的未接入账号 */
  @Post('pending/remove')
  removePending(@Body() body: { appId?: string } = {}) {
    const appId = String(body.appId ?? '').trim();
    const s = readState();
    s.pending = (s.pending ?? []).filter((x) => x.appId !== appId);
    writeState(s);
    return { ok: true };
  }

  /**
   * 已接入账号的全量官方数据：机器人资料 + 频道列表 + 网关接入点。
   * 频道列表只有私域机器人能拉到（公域会 403），这里吞掉当 0 处理。
   */
  @Get('insight')
  async insight(@Query('id') id: string) {
    const conn = configService.getConnections().connections.find((c) => c.id === id);
    if (!conn) return { ok: false, message: '账号不存在' };
    const cred = pickQqOfficialCredentials(conn);
    if (!cred) return { ok: false, message: '该账号未配置 AppID / AppSecret' };

    const onRetry = (m: string) => rootLogger.warn(`[开放平台] ${m}`);
    try {
      const token = await fetchQqOfficialAccessToken(cred.appId, cred.appSecret, onRetry);
      const me = await qqOfficialApiRequest<QqMeResponse>({
        method: 'GET',
        path: '/users/@me',
        appId: cred.appId,
        accessToken: token.access_token,
        sandbox: cred.sandbox,
        onRetry,
      });
      const profile: QqOfficialBotProfile = mapQqOfficialMeToProfile(me);

      let guilds: GuildInfo[] = [];
      try {
        const g = await qqOfficialApiRequest<{ guilds?: GuildInfo[] }>({
          method: 'GET',
          path: '/users/@me/guilds?limit=100',
          appId: cred.appId,
          accessToken: token.access_token,
          sandbox: cred.sandbox,
          onRetry,
        });
        guilds = g.guilds ?? [];
      } catch { /* 公域机器人无权拉取，忽略 */ }

      let gatewayUrl = '';
      try {
        const gw = await qqOfficialApiRequest<{ url?: string }>({
          method: 'GET',
          path: '/gateway',
          appId: cred.appId,
          accessToken: token.access_token,
          sandbox: cred.sandbox,
          onRetry,
        });
        gatewayUrl = String(gw.url ?? '');
      } catch { /* 网关地址非必需 */ }

      return {
        ok: true,
        profile,
        guilds: guilds.map((g) => ({
          id: String(g.id ?? ''),
          name: String(g.name ?? ''),
          icon: String(g.icon ?? ''),
          memberCount: Number(g.member_count ?? 0),
          maxMembers: Number(g.max_members ?? 0),
          description: String(g.description ?? ''),
        })),
        gatewayUrl,
        tokenExpiresIn: token.expires_in,
        fetchedAt: Date.now(),
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '拉取账号数据失败' };
    }
  }

  /** 频道下的子频道列表（GET /guilds/{guild_id}/channels） */
  @Get('channels')
  async channels(@Query('id') id: string, @Query('guildId') guildId: string) {
    const conn = configService.getConnections().connections.find((c) => c.id === id);
    if (!conn) return { ok: false, message: '账号不存在' };
    const cred = pickQqOfficialCredentials(conn);
    if (!cred) return { ok: false, message: '该账号未配置 AppID / AppSecret' };
    if (!guildId) return { ok: false, message: '缺少频道 ID' };

    const onRetry = (m: string) => rootLogger.warn(`[开放平台] ${m}`);
    try {
      const token = await fetchQqOfficialAccessToken(cred.appId, cred.appSecret, onRetry);
      const list = await qqOfficialApiRequest<ChannelInfo[]>({
        method: 'GET',
        path: `/guilds/${encodeURIComponent(guildId)}/channels`,
        appId: cred.appId,
        accessToken: token.access_token,
        sandbox: cred.sandbox,
        onRetry,
      });
      return {
        ok: true,
        channels: (Array.isArray(list) ? list : []).map((c) => ({
          id: String(c.id ?? ''),
          name: String(c.name ?? ''),
          type: Number(c.type ?? 0),
        })),
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '拉取子频道失败' };
    }
  }

  /* ---------- 自定义菜单与指令面板（bot.q.qq.com/wiki/develop/api-v2/server-inter/menu-panel） ---------- */

  /** 取账号凭据 + access token，失败统一成 { ok:false } 的形状返回给前端 */
  private async withToken(id: string): Promise<
    | { ok: true; cred: { appId: string; appSecret: string; sandbox: boolean }; token: string }
    | { ok: false; res: { ok: false; message: string } }
  > {
    const conn = configService.getConnections().connections.find((c) => c.id === id);
    if (!conn) return { ok: false, res: { ok: false, message: '账号不存在' } };
    const cred = pickQqOfficialCredentials(conn);
    if (!cred) return { ok: false, res: { ok: false, message: '该账号未配置 AppID / AppSecret' } };
    try {
      const t = await fetchQqOfficialAccessToken(cred.appId, cred.appSecret, RETRY_LOGGER);
      return { ok: true, cred, token: t.access_token };
    } catch (e) {
      return { ok: false, res: { ok: false, message: e instanceof Error ? e.message : '获取凭据失败' } };
    }
  }

  /** GET /v2/menu — 查询全局自定义菜单（仅单聊场景生效） */
  @Get('menu')
  async getMenu(@Query('id') id: string) {
    const auth = await this.withToken(id);
    if (!auth.ok) return auth.res;
    try {
      const data = await qqOfficialApiRequest<{ version?: number; menu?: MenuConfig }>({
        method: 'GET',
        path: '/v2/menu',
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        onRetry: RETRY_LOGGER,
      });
      return { ok: true, version: Number(data?.version ?? 0), items: data?.menu?.items ?? [] };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '查询自定义菜单失败' };
    }
  }

  /** PUT /v2/menu — 覆盖式修改全局自定义菜单 */
  @Put('menu')
  async putMenu(@Body() body: { id?: string; items?: MenuItem[] } = {}) {
    const auth = await this.withToken(String(body.id ?? ''));
    if (!auth.ok) return auth.res;
    try {
      const data = await qqOfficialApiRequest<{ version?: number }>({
        method: 'PUT',
        path: '/v2/menu',
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        body: { menu: { items: Array.isArray(body.items) ? body.items : [] } },
        onRetry: RETRY_LOGGER,
      });
      return { ok: true, version: Number(data?.version ?? 0) };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '保存自定义菜单失败' };
    }
  }

  /** GET /v2/panels — 查询某场景下的指令面板列表 */
  @Get('panels')
  async getPanels(@Query('id') id: string, @Query('scope') scope: string) {
    const sc = PANEL_SCOPES.has(scope) ? scope : 'c2c';
    const auth = await this.withToken(id);
    if (!auth.ok) return auth.res;
    try {
      const data = await qqOfficialApiRequest<{
        records?: PanelRecord[];
        next_cursor?: string;
        is_end?: boolean;
      }>({
        method: 'GET',
        path: `/v2/panels?scope=${sc}&limit=50`,
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        onRetry: RETRY_LOGGER,
      });
      return {
        ok: true,
        scope: sc,
        records: Array.isArray(data?.records) ? data.records : [],
        isEnd: data?.is_end !== false,
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '查询指令面板失败' };
    }
  }

  /** POST /v2/panels — 创建指令面板 */
  @Post('panels')
  async createPanel(@Body() body: {
    id?: string;
    scope?: string;
    targetType?: string;
    userOpenids?: string[];
    groupOpenids?: string[];
    items?: PanelItem[];
    remark?: string;
  } = {}) {
    const auth = await this.withToken(String(body.id ?? ''));
    if (!auth.ok) return auth.res;
    const scope = PANEL_SCOPES.has(String(body.scope ?? '')) ? String(body.scope) : 'c2c';
    const specific = body.targetType === 'specific' && (scope === 'c2c' || scope === 'group');
    // 指定对象最多 20 个（与界面提示一致，服务端也校验，避免超限请求打到官方接口才报错）
    const rawOpenids = specific ? (scope === 'c2c' ? body.userOpenids : body.groupOpenids) : [];
    const openids = Array.isArray(rawOpenids)
      ? rawOpenids.map((x) => String(x ?? '').trim()).filter(Boolean)
      : [];
    if (specific && openids.length > 20) {
      return { ok: false, message: '最多指定 20 个 openid' };
    }
    try {
      const data = await qqOfficialApiRequest<{ panel_id?: string }>({
        method: 'POST',
        path: '/v2/panels',
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        body: {
          scope,
          target_type: specific ? 'specific' : 'all',
          ...(specific && scope === 'c2c' ? { user_openids: openids } : {}),
          ...(specific && scope === 'group' ? { group_openids: openids } : {}),
          panel: { items: Array.isArray(body.items) ? body.items : [], ...(body.remark ? { remark: body.remark } : {}) },
        },
        onRetry: RETRY_LOGGER,
      });
      return { ok: true, panelId: String(data?.panel_id ?? '') };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '创建指令面板失败' };
    }
  }

  /** PUT /v2/panels/{panel_id} — 修改指令面板内容 */
  @Put('panels/:panelId')
  async updatePanel(
    @Param('panelId') panelId: string,
    @Body() body: { id?: string; items?: PanelItem[]; remark?: string } = {},
  ) {
    const auth = await this.withToken(String(body.id ?? ''));
    if (!auth.ok) return auth.res;
    try {
      await qqOfficialApiRequest({
        method: 'PUT',
        path: `/v2/panels/${encodeURIComponent(panelId)}`,
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        body: { panel: { items: Array.isArray(body.items) ? body.items : [], ...(body.remark ? { remark: body.remark } : {}) } },
        onRetry: RETRY_LOGGER,
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '修改指令面板失败' };
    }
  }

  /** DELETE /v2/panels/{panel_id} — 删除指令面板 */
  @Delete('panels/:panelId')
  async deletePanel(@Param('panelId') panelId: string, @Query('id') id: string) {
    const auth = await this.withToken(id);
    if (!auth.ok) return auth.res;
    try {
      await qqOfficialApiRequest({
        method: 'DELETE',
        path: `/v2/panels/${encodeURIComponent(panelId)}`,
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        onRetry: RETRY_LOGGER,
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '删除指令面板失败' };
    }
  }

  /* ---------- 自动建议（单聊消息 suggest_prompt，官方 2026-12-18 新增） ---------- */

  /** GET /api/open-platform/suggest — 查询账号的自动建议配置（本地 connections.json） */
  @Get('suggest')
  getSuggest(@Query('id') id: string) {
    const conn = configService.getConnection(String(id ?? '').trim());
    if (!conn || !isQqOfficialConnection(conn)) return { ok: false, message: '账号不存在' };
    return { ok: true, prompts: normalizeSuggestPrompts(conn.suggestPrompts) };
  }

  /**
   * PUT /api/open-platform/suggest — 保存账号的自动建议配置。
   * 只改 connections.json 的 suggestPrompts，不重启连接（保存后下一条消息即生效）。
   * 校验：最多 3 条、每条最多 20 个汉字、不能重复；空列表 = 关闭自动建议。
   */
  @Put('suggest')
  putSuggest(@Body() body: { id?: string; prompts?: unknown } = {}) {
    const id = String(body.id ?? '').trim();
    const conn = configService.getConnection(id);
    if (!conn || !isQqOfficialConnection(conn)) return { ok: false, message: '账号不存在' };
    const list = Array.isArray(body.prompts) ? body.prompts : [];
    const cleaned: string[] = [];
    for (const raw of list) {
      const text = String(raw ?? '').trim();
      if (!text) continue;
      if (Array.from(text).length > QQ_SUGGEST_MAX_CHARS) {
        return { ok: false, message: `每条自动建议最多 ${QQ_SUGGEST_MAX_CHARS} 个汉字` };
      }
      if (cleaned.includes(text)) return { ok: false, message: '自动建议内容不能重复' };
      cleaned.push(text);
    }
    if (cleaned.length > QQ_SUGGEST_MAX_ITEMS) {
      return { ok: false, message: `最多配置 ${QQ_SUGGEST_MAX_ITEMS} 条自动建议` };
    }
    configService.mutateConnections((data) => {
      const target = data.connections.find((c) => c.id === id);
      if (!target) return;
      if (cleaned.length) target.suggestPrompts = cleaned;
      else delete target.suggestPrompts;
    });
    return { ok: true, prompts: cleaned };
  }

  /* ---------- 素材库额度（素材图片管理，官方 2026-10-21 新增） ---------- */

  /**
   * GET /api/open-platform/media — 分页查询当前机器人的有效素材图片与总量。
   * 官方 GET /v2/media-images?cursor=...，返回 images / next_cursor / total；
   * 单机器人上限 100 张，total 与上限同口径，因此直接用来展示额度占用。
   */
  @Get('media')
  async getMedia(@Query('id') id: string, @Query('cursor') cursor?: string) {
    const auth = await this.withToken(String(id ?? ''));
    if (!auth.ok) return auth.res;
    try {
      const cur = String(cursor ?? '').trim();
      const data = await qqOfficialApiRequest<MediaListResponse>({
        method: 'GET',
        path: `/v2/media-images${cur ? `?cursor=${encodeURIComponent(cur)}` : ''}`,
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        onRetry: RETRY_LOGGER,
      });
      const images = (Array.isArray(data?.images) ? data.images : []).map((img) => ({
        imageId: String(img?.image_id ?? ''),
        url: String(img?.url ?? ''),
        fileName: String(img?.file_name ?? ''),
        previewUrl: String(img?.preview_url ?? ''),
        createdAt: Number(img?.created_at ?? 0),
        expiresAt: Number(img?.expires_at ?? 0),
      })).filter((img) => !!img.imageId);
      return {
        ok: true,
        images,
        nextCursor: String(data?.next_cursor ?? ''),
        total: Number(data?.total ?? images.length),
        limit: MEDIA_QUOTA_LIMIT,
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '查询素材库失败' };
    }
  }

  /**
   * GET /api/open-platform/media/:imageId/download?id=... — 下载单张素材图片。
   * 官方列表里的 preview_url 是短时效 COS 预签名地址：先按 cursor 分页找到该 image_id 的
   * preview_url，再校验域名（只放行官方 *.myqcloud.com / *.qq.com / *.qpic.cn 的 https 地址，
   * 防 SSRF）由服务端代取字节，以附件形式回给前端；前端统一走 downloadBlob →
   * Android 由 KakakeDownload 桥保存到 kakake/downloads/，桌面走浏览器下载。
   */
  @Get('media/:imageId/download')
  async downloadMedia(@Param('imageId') imageId: string, @Query('id') id: string, @Res() res: Response) {
    const image = String(imageId ?? '').trim();
    if (!image) {
      res.status(400).json({ ok: false, message: '缺少图片 ID' });
      return;
    }
    const auth = await this.withToken(String(id ?? ''));
    if (!auth.ok) {
      res.status(400).json(auth.res);
      return;
    }
    const { appId, sandbox } = auth.cred;
    const token = auth.token;
    try {
      let target: { image_id?: string; file_name?: string; preview_url?: string } | null = null;
      let cursor = '';
      for (let page = 0; page < 200 && !target; page += 1) {
        const data = await qqOfficialApiRequest<MediaListResponse>({
          method: 'GET',
          path: `/v2/media-images${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
          appId,
          accessToken: token,
          sandbox,
          onRetry: RETRY_LOGGER,
        });
        const list = Array.isArray(data?.images) ? data.images : [];
        const found = list.find((img) => String(img?.image_id ?? '') === image);
        if (found) {
          target = found;
          break;
        }
        const next = String(data?.next_cursor ?? '');
        if (!next || next === cursor) break;
        cursor = next;
      }
      if (!target) {
        res.status(404).json({ ok: false, message: '素材不存在或已被删除' });
        return;
      }
      const previewUrl = String(target.preview_url ?? '').trim();
      if (!previewUrl) {
        res.status(502).json({ ok: false, message: '官方未返回素材下载地址' });
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(previewUrl);
      } catch {
        res.status(502).json({ ok: false, message: '素材下载地址无效' });
        return;
      }
      const host = parsed.hostname.toLowerCase();
      const hostAllowed = host === 'myqcloud.com' || host.endsWith('.myqcloud.com')
        || host === 'qq.com' || host.endsWith('.qq.com')
        || host === 'qpic.cn' || host.endsWith('.qpic.cn');
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !hostAllowed) {
        res.status(502).json({ ok: false, message: '素材下载地址不在官方可信域名内' });
        return;
      }

      const upstream = await fetch(previewUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(120_000),
      });
      if (!upstream.ok) {
        res.status(502).json({ ok: false, message: `拉取素材内容失败（HTTP ${upstream.status}），预览链接可能已过期，请重新拉取列表` });
        return;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.length <= 0) {
        res.status(502).json({ ok: false, message: '素材内容为空' });
        return;
      }
      if (buf.length > 20 * 1024 * 1024) {
        res.status(502).json({ ok: false, message: '素材文件超过 20MB 上限' });
        return;
      }
      const rawName = String(target.file_name || '').trim() || `media-${image}`;
      const ext = path.extname(rawName).toLowerCase();
      const contentType = MEDIA_TYPES[ext]
        || String(upstream.headers.get('content-type') || '').split(';')[0].trim()
        || 'application/octet-stream';
      const safeName = rawName.replace(/[\r\n"\\]/g, '_').slice(0, 180) || `media-${image}`;
      const asciiName = safeName.replace(/[^\x20-\x7e]/g, '_');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(buf.length));
      res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
      res.setHeader('Cache-Control', 'no-store');
      res.end(buf);
    } catch (e) {
      const msg = e instanceof Error ? e.message : '下载素材失败';
      if (!res.headersSent) res.status(502).json({ ok: false, message: msg });
      else res.end();
    }
  }

  /**
   * DELETE /api/open-platform/media/:imageId?id=... — 删除素材图片并释放数量额度。
   * 官方 DELETE /v2/media-images/{image_id}/delete；删除后引用链接立即失效。
   */
  @Delete('media/:imageId')
  async deleteMedia(@Param('imageId') imageId: string, @Query('id') id: string) {
    const auth = await this.withToken(String(id ?? ''));
    if (!auth.ok) return auth.res;
    const image = String(imageId ?? '').trim();
    if (!image) return { ok: false, message: '缺少图片 ID' };
    try {
      await qqOfficialApiRequest({
        method: 'DELETE',
        path: `/v2/media-images/${encodeURIComponent(image)}/delete`,
        appId: auth.cred.appId,
        accessToken: auth.token,
        sandbox: auth.cred.sandbox,
        onRetry: RETRY_LOGGER,
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '删除素材失败' };
    }
  }

  /**
   * POST /api/open-platform/media/clear?id=... — 一键清空当前机器人的全部素材图片。
   * 官方没有批量删除接口：先按 cursor 分页收齐所有 image_id，再并发逐个调用删除接口
   * （每删一张释放 1 张额度）。部分失败时返回已删 / 失败数量与首条错误原因。
   */
  @Post('media/clear')
  async clearMedia(@Query('id') id: string) {
    const auth = await this.withToken(String(id ?? ''));
    if (!auth.ok) return auth.res;
    const { appId, sandbox } = auth.cred;
    const token = auth.token;
    try {
      const ids: string[] = [];
      const seen = new Set<string>();
      let cursor = '';
      // 兜底最多翻 200 页（每页官方默认 20 条），防止异常游标导致死循环
      for (let page = 0; page < 200; page += 1) {
        const data = await qqOfficialApiRequest<MediaListResponse>({
          method: 'GET',
          path: `/v2/media-images${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
          appId,
          accessToken: token,
          sandbox,
          onRetry: RETRY_LOGGER,
        });
        const list = Array.isArray(data?.images) ? data.images : [];
        for (const img of list) {
          const iid = String(img?.image_id ?? '').trim();
          if (iid && !seen.has(iid)) {
            seen.add(iid);
            ids.push(iid);
          }
        }
        const next = String(data?.next_cursor ?? '');
        if (!next || next === cursor) break;
        cursor = next;
      }
      if (ids.length === 0) return { ok: true, deleted: 0, failed: 0, total: 0 };

      let deleted = 0;
      let failed = 0;
      let firstError = '';
      let index = 0;
      const WORKERS = 4;
      const worker = async () => {
        for (;;) {
          const at = index;
          index += 1;
          if (at >= ids.length) return;
          const imageId = ids[at];
          try {
            await qqOfficialApiRequest({
              method: 'DELETE',
              path: `/v2/media-images/${encodeURIComponent(imageId)}/delete`,
              appId,
              accessToken: token,
              sandbox,
              onRetry: RETRY_LOGGER,
            });
            deleted += 1;
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            // 40035008：图片不存在或已被删除 —— 清空场景下视作已释放额度（幂等）
            if (msg.includes('40035008')) {
              deleted += 1;
            } else {
              failed += 1;
              if (!firstError) firstError = msg;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(WORKERS, ids.length) }, () => worker()));

      return {
        ok: failed === 0,
        deleted,
        failed,
        total: ids.length,
        ...(failed > 0
          ? { message: `已删除 ${deleted} 张，另有 ${failed} 张删除失败${firstError ? `：${firstError}` : ''}` }
          : {}),
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '清空素材库失败' };
    }
  }

  /**
   * POST /api/open-platform/media/upload?id=... — 上传一张图片到官方素材库（占用 1 张额度）。
   * multipart 字段名 file。流程对齐官方文档：
   *   POST /v2/media-images/prepare → PUT <presigned_url> → POST /v2/media-images/complete
   * 官方单张上限 10MB、单机器人 100 张；PUT 由服务端直传，避免浏览器跨域问题。
   */
  @Post('media/upload')
  async uploadMedia(@Req() req: Request, @Query('id') id: string) {
    const connId = String(id ?? '').trim();
    let saved: { path: string; originalname: string; size: number; mimetype: string } | null = null;
    try {
      saved = await saveMultipartFile(req, 'file', PATHS.tmp, { maxFileSize: MEDIA_MAX_BYTES });
    } catch (e) {
      const msg = e instanceof Error && e.message === '文件过大' ? '图片超过 10MB 上限' : '上传数据解析失败';
      return { ok: false, message: msg };
    }
    if (!saved) return { ok: false, message: '没有收到文件' };
    try {
      if (saved.size <= 0) return { ok: false, message: '文件为空' };
      if (saved.size > MEDIA_MAX_BYTES) return { ok: false, message: '图片超过 10MB 上限' };
      const ext = path.extname(saved.originalname).toLowerCase();
      const contentType = MEDIA_TYPES[ext];
      if (!contentType) return { ok: false, message: '仅支持 png / jpeg / gif / webp 图片' };
      const declared = String(saved.mimetype || '').toLowerCase();
      if (declared && declared !== 'application/octet-stream' && declared !== contentType) {
        return { ok: false, message: '文件类型与扩展名不一致' };
      }

      const auth = await this.withToken(connId);
      if (!auth.ok) return auth.res;
      const { appId, sandbox } = auth.cred;

      // 额度预检：满 100 张时直接给出可读提示，避免上传完才被官方 40035007 拒绝
      try {
        const cur = await qqOfficialApiRequest<MediaListResponse>({
          method: 'GET',
          path: '/v2/media-images',
          appId,
          accessToken: auth.token,
          sandbox,
          onRetry: RETRY_LOGGER,
        });
        if (Number(cur?.total ?? 0) >= MEDIA_QUOTA_LIMIT) {
          return { ok: false, message: `素材库已满（${MEDIA_QUOTA_LIMIT} 张），请先删除不再使用的素材释放额度` };
        }
      } catch { /* 预检失败不拦上传，按官方接口报错处理 */ }

      const buf = fs.readFileSync(saved.path);
      const md5 = createHash('md5').update(buf).digest('hex');
      const sha1 = createHash('sha1').update(buf).digest('hex');
      const uploadName = path.basename(saved.originalname).replace(/[\\/:*?"<>|]/g, '_') || `image${ext}`;

      const prep = await qqOfficialApiRequest<{ upload_id?: string; presigned_url?: string; expires_in?: number }>({
        method: 'POST',
        path: '/v2/media-images/prepare',
        appId,
        accessToken: auth.token,
        sandbox,
        body: {
          file_name: uploadName,
          file_size: saved.size,
          content_type: contentType,
          md5,
          sha1,
        },
        onRetry: RETRY_LOGGER,
      });
      const uploadId = String(prep?.upload_id ?? '');
      const presignedUrl = String(prep?.presigned_url ?? '');
      if (!uploadId || !presignedUrl) return { ok: false, message: '官方未返回素材上传地址' };

      const putRes = await fetch(presignedUrl, {
        method: 'PUT',
        headers: { 'Content-Type': contentType },
        body: new Uint8Array(buf),
        signal: AbortSignal.timeout(120_000),
      });
      if (!putRes.ok) return { ok: false, message: `素材直传失败（HTTP ${putRes.status}）` };
      const etag = String(putRes.headers.get('etag') || '').trim().replace(/^W\//, '').replace(/^"|"$/g, '') || md5;

      const done = await qqOfficialApiRequest<{ image_id?: string; url?: string; ttl?: number; preview_url?: string }>({
        method: 'POST',
        path: '/v2/media-images/complete',
        appId,
        accessToken: auth.token,
        sandbox,
        body: { upload_id: uploadId, md5: etag },
        onRetry: RETRY_LOGGER,
      });
      if (!done?.image_id) return { ok: false, message: '素材上传完成但官方未返回图片 ID' };
      return {
        ok: true,
        image: {
          imageId: String(done.image_id),
          url: String(done.url ?? ''),
          previewUrl: String(done.preview_url ?? ''),
          ttl: Number(done.ttl ?? 0),
        },
      };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '上传素材失败' };
    } finally {
      if (saved) fs.unlink(saved.path, () => undefined);
    }
  }
}

/** 单机器人素材图片数量上限（官方：超过返回 40035007） */
const MEDIA_QUOTA_LIMIT = 100;
/** 单张图片大小上限 10MB */
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
/** 扩展名 → Content-Type（官方要求两者一致） */
const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

interface MediaListResponse {
  images?: Array<{
    image_id?: string;
    url?: string;
    file_name?: string;
    preview_url?: string;
    created_at?: number;
    expires_at?: number;
  }>;
  next_cursor?: string;
  total?: number;
}
