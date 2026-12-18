import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const outDir = path.resolve(__dirname, '../../packages/web/dist');

const gzipAsync = promisify(zlib.gzip) as (data: Buffer, opts?: zlib.ZlibOptions) => Promise<Buffer>;
const brotliAsync = promisify(zlib.brotliCompress) as (
  data: Buffer,
  opts?: zlib.BrotliOptions,
) => Promise<Buffer>;

/** 需要预压缩的文本类静态资源后缀 */
const PRECOMPRESS_EXTS = new Set(['.js', '.css', '.html', '.svg', '.json', '.txt']);

/**
 * 构建完成后为文本资源生成 .gz/.br 旁文件（main.ts 的 precompressedStatic 会按
 * Accept-Encoding 优先发变体）。用 node:zlib 内联实现，零新增依赖；
 * brotli quality 5 在体积与构建耗时之间取平衡。
 */
function precompressPlugin(): Plugin {
  return {
    name: 'kakake-precompress',
    apply: 'build',
    closeBundle: async () => {
      const files: string[] = [];
      const walk = (dir: string): void => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(p);
          else if (PRECOMPRESS_EXTS.has(path.extname(ent.name).toLowerCase())) files.push(p);
        }
      };
      walk(outDir);

      let count = 0;
      await Promise.all(files.map(async (file) => {
        const data = await fs.promises.readFile(file);
        if (data.length < 1024) return; // 小文件不值得压
        await Promise.all([
          fs.promises.writeFile(`${file}.gz`, await gzipAsync(data, { level: 6 })),
          fs.promises.writeFile(`${file}.br`, await brotliAsync(data, {
            params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
          })),
        ]);
        count += 1;
      }));
      console.log(`[precompress] ${count} files → .gz/.br`);
    },
  };
}

/** antd 及其专属依赖（react-markdown 系因有首屏消费方，仍留在 vendor，不在此拆） */
const ANTD_VENDOR_RE =
  /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(antd|@ant-design\/[^/]+|@rc-component\/[^/]+|rc-[\w.-]+)\//;

function isAntdModule(id: string): boolean {
  return ANTD_VENDOR_RE.test(id.replace(/\\/g, '/'));
}

/**
 * mermaid（含 @mermaid-js/* 图表包）只被 Markdown 里的 ```mermaid 懒加载。
 * 不交给它单独拆块的话，manualChunks 会把整棵依赖树塞进首屏 vendor；交回 Rollup，
 * 它会按动态 import 边界拆成独立 chunk，打开带图表的文档时才下载对应图表。
 */
const MERMAID_VENDOR_RE =
  /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(mermaid|@mermaid-js)\//;

function isMermaidModule(id: string): boolean {
  return MERMAID_VENDOR_RE.test(id.replace(/\\/g, '/'));
}

export default defineConfig(() => {
  // Android 构建强制剔除 Web 控制台登录链：页面、守卫、会话跳转、登录字典
  // 全部换成空实现，产物里不再包含任何登录界面代码或文案。
  const androidNoLogin = process.env.KAKAKE_ANDROID_NO_LOGIN === '1';
  const stub = (name: string) => path.resolve(__dirname, 'android-no-login', name);
  const aliases = [
    ...(androidNoLogin
      ? [
          { find: '@/pages/LoginPage', replacement: stub('LoginPage.tsx') },
          { find: '@/pages/SetupPasswordPage', replacement: stub('SetupPasswordPage.tsx') },
          { find: '@/components/auth-guard', replacement: stub('auth-guard.tsx') },
          { find: '@/lib/session-activity', replacement: stub('session-activity.ts') },
          { find: '@/lib/post-login', replacement: stub('post-login.ts') },
          { find: '@/lib/i18n-dict/login', replacement: stub('i18n-login.ts') },
        ]
      : []),
    { find: '@', replacement: path.resolve(__dirname) },
  ];

  return {
  plugins: [react(), precompressPlugin()],
  define: {
    'import.meta.env.VITE_KAKAKE_ANDROID_NO_LOGIN': JSON.stringify(androidNoLogin),
  },
  resolve: {
    alias: aliases,
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        // node_modules 统一进 vendor 块：业务改动后浏览器只需重新下载小的 app 块，vendor 长期缓存。
        // 实测按 react/radix/markdown 再细拆会因包间交叉依赖产生循环 chunk（初始化顺序风险），
        // 且 react 系 vendor 本就属于首屏关键路径，细拆只优化缓存粒度、不减小首屏，收益不抵风险。
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          // antd 全家（antd / @ant-design / @rc-component / rc-*）只被懒加载的 SettingsPage
          // （经 color-panel）使用，拆成独立块随该页异步加载；其余仍进首屏 vendor。
          if (isAntdModule(id)) return 'antd-vendor';
          // mermaid 系只随 ```mermaid 代码块动态加载，交回 Rollup 按动态 import 自动拆块
          if (isMermaidModule(id)) return undefined;
          return 'vendor';
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
      '/plugin': 'http://127.0.0.1:8787',
      '/onebot': 'http://127.0.0.1:8787',
      '/gfbot': 'http://127.0.0.1:8787',
      '/gf_bot': 'http://127.0.0.1:8787',
    },
  },
  };
});
