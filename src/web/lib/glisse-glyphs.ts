/**
 * 侧栏导航图标：单条 path，配合 components/glisse-surface.tsx 的 glyph() 使用，
 * 形状与原先的 lucide 图标一一对应，保证换到 glisse 声明式 items 格式后观感不变。
 *
 * 每条 path 都是 24×24 viewBox、stroke=currentColor，尺寸由外层统一的
 * navIconClass（h-4 w-4）控制。
 */
export const NAV_GLYPHS = {
  // LayoutDashboard：四个方块
  dashboard:
    'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
  // Cable：两端插头 + 线缆
  connections:
    'M4 8h4M4 16h4M16 8h4M16 16h4M8 6v4M8 14v4M16 6v4M16 14v4M8 8h8M8 16h8',
  // Puzzle：拼图块
  plugins:
    'M4 7h4a2 2 0 1 1 4 0h4v4a2 2 0 1 0 0 4v4h-4a2 2 0 1 1-4 0H4v-4a2 2 0 1 0 0-4z',
  // Store：店面
  pluginStore:
    'M4 9h16l-1-5H5zM4 9v10a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9M9 20v-6h6v6',
  // Wrench
  tools:
    'M14 6a4 4 0 0 1-5 5L4 16l4 4 5-5a4 4 0 0 0 5-5l-3 3-3-3z',
  // Paintbrush
  renderTools:
    'M4 20c4 0 6-2 6-5 0-2-1-3-3-3s-3 1-3 3c0 2 2 3 4 3M14 4l6 6-8 8-6-6z',
  // Rocket
  openPlatform:
    'M12 3c3 2 5 6 5 10l-5 3-5-3c0-4 2-8 5-10zM9 13l-3 2 1 3 3-1M15 13l3 2-1 3-3-1M12 16v4',
  // Sparkles
  ai:
    'M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5zM18 15l.8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8z',
  // MessagesSquare
  simulate:
    'M8 8h9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-5l-4 3v-3H6a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2zM6 6V4h10v2',
  // ScrollText
  logs:
    'M6 4h12v16H6zM9 8h6M9 12h6M9 16h4',
  // Network
  proxyApi:
    'M12 4v6M5 20v-4h14v4M12 10l-7 10M12 10l7 10M9 4h6',
  // HeartHandshake
  sponsors:
    'M12 20s-7-4.5-7-9a4 4 0 0 1 7-2.6A4 4 0 0 1 19 11c0 4.5-7 9-7 9zM8 12l3 3 5-5',
  // Settings：齿轮
  settings:
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1',
} as const;

export type NavGlyphKey = keyof typeof NAV_GLYPHS;
