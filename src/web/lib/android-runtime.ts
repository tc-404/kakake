/** Android WebView 注入的 KakakeRuntime 桥接类型与读取工具 */

export type KakakeRuntimeBridge = {
  restart?: (clearCache: boolean) => string;
};

export function getKakakeRuntimeBridge(): KakakeRuntimeBridge | null {
  // 以桥接对象为准，不依赖 UA——UA 丢失时也要能重启
  const bridge = (window as unknown as { KakakeRuntime?: KakakeRuntimeBridge }).KakakeRuntime;
  return bridge && typeof bridge.restart === 'function' ? bridge : null;
}
