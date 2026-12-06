/** 远程咔咔公告（原生 Markdown）——仅展示，门禁见 /api/agreement */

/**
 * GitHub 源：主仓库 tc-404/kakake 内的 fallback 公告（src/web/content/announcement-fallback.md）。
 * 与本地内置公告同源，避免旧「插件仓库咔咔公告.md」的版本漂移。
 * ⚠️ 不能用 blob 页面地址——那个是 HTML 外壳，正文夹在页面数据里，取不到干净 Markdown。
 * 后端清单见 src/admin/announcement-source.ts，两边保持一致。
 */
export const ANNOUNCEMENT_GITHUB_URL =
  'https://raw.githubusercontent.com/tc-404/kakake/main/src/web/content/announcement-fallback.md';

/** github = 远程 GitHub 源，fallback = 本地备用文案 */
export type AnnouncementSource = 'github' | 'fallback';
