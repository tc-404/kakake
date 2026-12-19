import { randomUUID } from 'node:crypto';

/**
 * 当前服务端进程实例的唯一标识：每次启动 / 重启生成一次。
 *
 * 前端「重启中」等待逻辑用它判断服务是否真的换成了新进程：
 * 重启接口返回即将退出进程的 bootId，前端轮询 /api/version，
 * 只有拿到与重启前不同的 bootId 才认为重启完成（不再依赖「必须探测到一次下线」，
 * 重启很快或经过反向代理返回 502 时也不会误判）。
 */
export const BOOT_ID = randomUUID();
