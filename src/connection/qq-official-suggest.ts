import type { ConnectionConfig } from '../core/types.js';
import { normalizeSuggestPrompts } from '../core/types.js';

/**
 * QQ 官方单聊「自动建议」（suggest_prompt）请求注入。
 *
 * 官方 2026-12-18 新增：单聊发送消息 `POST /v2/users/{user_openid}/messages` 的
 * 文本（msg_type=0）/ Markdown（msg_type=2）消息，以及流式消息 `.../stream_messages`
 * 支持携带自动建议。单条消息最多 3 条、每条最多 20 个汉字，用户点击后直接作为消息发送。
 *
 * 本框架的自动建议是「按账号」的本地配置（connections.json 的 suggestPrompts），
 * 保存后对经本框架发出的单聊文本 / Markdown 消息生效；调用方自己显式传了
 * suggest_prompt 时以调用方为准，不覆盖。
 */

/** 仅匹配单聊发消息：不匹配 /files 上传、/messages/{id} 撤回、/groups 群聊、/stream_messages */
const C2C_MESSAGE_PATH = /^\/v2\/users\/[^/]+\/messages$/;
/** 支持携带自动建议的消息类型：0 文本、2 Markdown */
const SUGGEST_MSG_TYPES = new Set([0, 2]);

/**
 * 按账号配置给单聊文本 / Markdown 请求体补上 `suggest_prompt`。
 * 不满足条件时原样返回（同一个 body 引用，不产生额外副本）。
 */
export function withQqOfficialSuggest(
  conn: Pick<ConnectionConfig, 'type' | 'suggestPrompts'> | undefined,
  method: string,
  path: string,
  body: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!body || !conn) return body;
  if ((conn.type ?? 'onebot') !== 'qq_official') return body;
  if (String(method || '').toUpperCase() !== 'POST') return body;
  const cleanPath = String(path || '').split('?')[0] ?? '';
  if (!C2C_MESSAGE_PATH.test(cleanPath)) return body;
  if (body.suggest_prompt !== undefined) return body;
  const msgType = Number(body.msg_type);
  if (!SUGGEST_MSG_TYPES.has(msgType)) return body;
  const prompts = normalizeSuggestPrompts(conn.suggestPrompts);
  if (!prompts.length) return body;
  return { ...body, suggest_prompt: prompts.map((text) => ({ text })) };
}
