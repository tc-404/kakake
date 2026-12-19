import { createContext, useContext, useEffect, type DependencyList, type ReactNode } from 'react';

/** 由 ToolsPage 提供的顶栏动作写入器，让具体工具页可以把操作按钮挂到顶栏 */
export const ToolHeaderActionsContext = createContext<((actions: ReactNode | null) => void) | null>(null);

/**
 * 工具子页把自己的顶栏按钮交给 ToolsPage 统一渲染。
 * 卸载或依赖变化时自动清理，避免切走工具后残留在顶栏。
 */
export function useToolHeaderActions(actions: ReactNode | null, deps: DependencyList): void {
  const setActions = useContext(ToolHeaderActionsContext);
  useEffect(() => {
    if (!setActions) return;
    setActions(actions);
    return () => setActions(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 由调用方传入依赖
  }, [setActions, ...deps]);
}
