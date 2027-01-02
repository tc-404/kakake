/** Android WebView 注入的 KakakeRuntime 桥接类型与读取工具 */

export type KakakeRuntimeBridge = {
  restart?: (clearCache: boolean) => string;
  /** JSON：{"enabled":boolean,"stealth":boolean,"granted":boolean}，悬浮窗保活开关状态 */
  floatingBallState?: () => string;
  /** 开关悬浮球保活：返回 "OK" / "NEED_PERMISSION" / "ERROR: …" */
  setFloatingBall?: (enabled: boolean) => string;
  /** 开关隐形悬浮窗保活（1×1 透明、不可触摸）：返回值同上 */
  setStealthOverlay?: (enabled: boolean) => string;
  /** 打开系统「显示在其他应用上层」授权页 */
  openOverlaySettings?: () => string;
};

export function getKakakeRuntimeBridge(): KakakeRuntimeBridge | null {
  // 以桥接对象为准，不依赖 UA——UA 丢失时也要能重启
  const bridge = (window as unknown as { KakakeRuntime?: KakakeRuntimeBridge }).KakakeRuntime;
  return bridge && typeof bridge.restart === 'function' ? bridge : null;
}
