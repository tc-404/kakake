import { createContext, useContext } from 'react';

/**
 * 布局编辑态上下文：由 ConsoleShell 提供，供总览页等需要“编辑模式里可隐藏/恢复”的页面消费。
 *
 * - editing：侧边栏底部铅笔进入的全局编辑态
 * - layoutReady：导航/组件布局是否已从后端拉回；未就绪前页面不应挂载组件，避免隐藏项先发请求再消失
 * - hiddenWidgets：当前应视为隐藏的组件 id 集合（普通模式取已保存配置，编辑模式取草稿）
 * - toggleWidget：编辑模式里切换某个组件的冻结/恢复草稿
 */
export interface LayoutEditState {
  editing: boolean;
  layoutReady: boolean;
  hiddenWidgets: ReadonlySet<string>;
  toggleWidget: (id: string) => void;
}

const DEFAULT_STATE: LayoutEditState = {
  editing: false,
  layoutReady: false,
  hiddenWidgets: new Set<string>(),
  toggleWidget: () => { /* 默认空实现，页面必须在 ConsoleShell 内使用 */ },
};

export const LayoutEditContext = createContext<LayoutEditState>(DEFAULT_STATE);

export function useLayoutEdit(): LayoutEditState {
  return useContext(LayoutEditContext);
}
