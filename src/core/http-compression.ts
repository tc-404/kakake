import compression from 'compression';
import type { Request, Response, NextFunction } from 'express';

/**
 * HTTP 响应压缩策略（公网部署的关键性能闸门）。
 *
 * 为什么需要：后台日志接口单次可返回数 MB 未压缩 JSON（2000 条 × detail 上限），
 * 公网窄带宽下要几十秒；前端默认 120s 超时，所以只慢不报错。gzip 后体积通常降到 1/5~1/10。
 *
 * 为什么必须排除 SSE：/api/events 是 text/event-stream，压缩中间件会缓冲事件，
 * 破坏「建流即推 status」「日志 150ms 合批」的实时性。流式响应一律不压。
 */
const NO_COMPRESS_RE = /^(?:text\/event-stream|image\/|video\/|audio\/|application\/(?:zip|gzip|x-tar|octet-stream|pdf|wasm))/i;

/**
 * 判定单条响应是否可压缩。抽出来是为了可单测（不依赖真实 socket）。
 */
export function shouldCompressResponse(req: Request, res: Response): boolean {
  // 上游已压过就别二次压缩
  if (res.getHeader('Content-Encoding')) return false;
  const type = res.getHeader('Content-Type');
  if (typeof type === 'string' && NO_COMPRESS_RE.test(type.trim())) return false;
  // 交给 compression 自带 filter：只压 GET、只压 compressible MIME、尊重 no-transform / q=0
  return compression.filter(req, res);
}

/**
 * 供 Express/Nest 挂载的压缩中间件。threshold 1024：小响应压缩反而更慢。
 * level 6 是体积与 CPU 的平衡点；日志 JSON 重复度高，6 级已能压到极小。
 */
export function createApiCompression() {
  return compression({
    filter: shouldCompressResponse,
    threshold: 1024,
    level: 6,
  }) as unknown as (req: Request, res: Response, next: NextFunction) => void;
}
