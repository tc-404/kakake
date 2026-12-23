/**
 * sharp 安装加固的跨平台回归：
 * - 平台包校验不只看目录名：版本匹配、原生 .node、libvips 运行时（Windows DLL / Linux so / macOS dylib）
 * - Linux glibc / musl、macOS、Windows 各自解析到正确的 @img 包名
 * - 平台包缺失时的换源策略不覆盖用户显式指定的 registry
 * - npm 日志里的 optional 依赖失败行被提取出来（npm 退出码 0 时也能给出真实原因）
 * - 桌面单文件 exe（免 node 分发）不会进入 npm 安装路径
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import '../src/storage/atomic-file.js';
import {
  verifySharpPlatformPackage,
  fallbackNpmRegistry,
  extractNpmOptionalFailures,
  startSharpInstall,
} from '../src/admin/sharp-install.service.js';

type Fixture = {
  root: string;
  cleanup: () => void;
};

function makeInstallDir(opts: {
  sharpVersion?: string;
  sharpOptional?: Record<string, string>;
  platformPkg: string;
  platformVersion?: string;
  native?: boolean;
  winDll?: boolean;
  libvipsPkg?: string;
  libvipsFile?: string;
}): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-sharp-verify-'));
  const nm = path.join(root, 'node_modules');
  const writeJson = (p: string, obj: unknown) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(obj));
  };
  const touch = (p: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(16, 1));
  };
  writeJson(path.join(nm, 'sharp', 'package.json'), {
    name: 'sharp',
    version: opts.sharpVersion ?? '0.35.6',
    optionalDependencies: opts.sharpOptional ?? {},
  });
  const platformDir = path.join(nm, '@img', opts.platformPkg);
  writeJson(path.join(platformDir, 'package.json'), {
    name: `@img/${opts.platformPkg}`,
    version: opts.platformVersion ?? opts.sharpVersion ?? '0.35.6',
  });
  if (opts.native !== false) touch(path.join(platformDir, 'lib', 'sharp.node'));
  if (opts.winDll) touch(path.join(platformDir, 'lib', 'libvips-42.dll'));
  if (opts.libvipsPkg) {
    const libDir = path.join(nm, '@img', opts.libvipsPkg.replace(/^@img\//, ''));
    writeJson(path.join(libDir, 'package.json'), { name: opts.libvipsPkg, version: '1.3.5' });
    if (opts.libvipsFile !== null) touch(path.join(libDir, 'lib', opts.libvipsFile ?? 'libvips.so.42'));
  }
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('Windows x64：完整平台包通过；缺 DLL / 版本不匹配被识别', () => {
  const complete = makeInstallDir({
    platformPkg: 'sharp-win32-x64',
    native: true,
    winDll: true,
  });
  try {
    const ok = verifySharpPlatformPackage(complete.root, 'win32', 'x64', '');
    assert.equal(ok.ok, true, ok.issues.join('；'));
    assert.equal(ok.packageName, 'sharp-win32-x64');
  } finally {
    complete.cleanup();
  }

  const noDll = makeInstallDir({ platformPkg: 'sharp-win32-x64', native: true, winDll: false });
  try {
    const r = verifySharpPlatformPackage(noDll.root, 'win32', 'x64', '');
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((s) => s.includes('*.dll')));
  } finally {
    noDll.cleanup();
  }

  const mismatch = makeInstallDir({
    platformPkg: 'sharp-win32-x64',
    platformVersion: '0.34.3',
    native: true,
    winDll: true,
  });
  try {
    const r = verifySharpPlatformPackage(mismatch.root, 'win32', 'x64', '');
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((s) => s.includes('不匹配')));
  } finally {
    mismatch.cleanup();
  }

  const half = makeInstallDir({ platformPkg: 'sharp-win32-x64', native: false, winDll: true });
  try {
    const r = verifySharpPlatformPackage(half.root, 'win32', 'x64', '');
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((s) => s.includes('*.node')));
  } finally {
    half.cleanup();
  }
});

test('Linux glibc：按 sharp 声明的 libvips 包名校验 .so.42', () => {
  const fx = makeInstallDir({
    platformPkg: 'sharp-linux-x64',
    native: true,
    sharpOptional: { '@img/sharp-libvips-linux-x64': '1.3.5' },
    libvipsPkg: '@img/sharp-libvips-linux-x64',
    libvipsFile: 'libvips.so.42',
  });
  try {
    const r = verifySharpPlatformPackage(fx.root, 'linux', 'x64', 'glibc');
    assert.equal(r.ok, true, r.issues.join('；'));
    assert.equal(r.packageName, 'sharp-linux-x64');
  } finally {
    fx.cleanup();
  }

  const noLibvips = makeInstallDir({
    platformPkg: 'sharp-linux-x64',
    native: true,
    sharpOptional: { '@img/sharp-libvips-linux-x64': '1.3.5' },
  });
  try {
    const r = verifySharpPlatformPackage(noLibvips.root, 'linux', 'x64', 'glibc');
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((s) => s.includes('sharp-libvips-linux-x64')));
  } finally {
    noLibvips.cleanup();
  }
});

test('Linux musl 与 macOS：解析到 musl / darwin 平台包与对应运行时', () => {
  const musl = makeInstallDir({
    platformPkg: 'sharp-linuxmusl-arm64',
    native: true,
    sharpOptional: { '@img/sharp-libvips-linuxmusl-arm64': '1.3.5' },
    libvipsPkg: '@img/sharp-libvips-linuxmusl-arm64',
    libvipsFile: 'libvips.so.42',
  });
  try {
    const r = verifySharpPlatformPackage(musl.root, 'linux', 'arm64', 'musl');
    assert.equal(r.ok, true, r.issues.join('；'));
    assert.equal(r.packageName, 'sharp-linuxmusl-arm64');
  } finally {
    musl.cleanup();
  }

  const mac = makeInstallDir({
    platformPkg: 'sharp-darwin-arm64',
    native: true,
    sharpOptional: { '@img/sharp-libvips-darwin-arm64': '1.3.5' },
    libvipsPkg: '@img/sharp-libvips-darwin-arm64',
    libvipsFile: 'libvips.42.dylib',
  });
  try {
    const r = verifySharpPlatformPackage(mac.root, 'darwin', 'arm64', '');
    assert.equal(r.ok, true, r.issues.join('；'));
    assert.equal(r.packageName, 'sharp-darwin-arm64');
  } finally {
    mac.cleanup();
  }
});

test('换源策略：国内外源互切（含 env 指定的公开源），自定义源不被覆盖', () => {
  const cn = fallbackNpmRegistry({ registry: 'https://registry.npmmirror.com', source: 'default' });
  assert.equal(cn.registry, 'https://registry.npmjs.org');
  const global = fallbackNpmRegistry({ registry: 'https://registry.npmjs.org', source: 'mirror' });
  assert.equal(global.registry, 'https://registry.npmmirror.com');
  // 用户显式把 npm_config_registry 指到官方源，首次失败后仍应临时切到国内镜像重试一次
  const envGlobal = fallbackNpmRegistry({ registry: 'https://registry.npmjs.org', source: 'env' });
  assert.equal(envGlobal.registry, 'https://registry.npmmirror.com');
  const custom = { registry: 'https://registry.example.com', source: 'env' as const };
  assert.equal(fallbackNpmRegistry(custom), custom);
});

test('npm 日志提取：optional 依赖失败行可见，普通日志忽略', () => {
  const lines = [
    'added 32 packages in 3s',
    'npm warn optional Skipping failed optional dependency /@img/sharp-win32-x64:',
    'npm ERR! path D:\\data\\runtime-deps\\node_modules\\@img\\sharp-linux-x64',
    'npm warn unrelated warning',
  ];
  assert.deepEqual(extractNpmOptionalFailures(lines), lines.slice(1, 3));
  assert.deepEqual(extractNpmOptionalFailures(['added 12 packages']), []);
});

test('免 node 的单文件 exe：不进入 npm 安装路径', async () => {
  const prev = process.env.KAKAKE_DESKTOP_EXE;
  process.env.KAKAKE_DESKTOP_EXE = '1';
  try {
    const r = await startSharpInstall();
    assert.equal(r.ok, false);
    assert.match(r.message || '', /桌面版已内置/);
  } finally {
    if (prev === undefined) delete process.env.KAKAKE_DESKTOP_EXE;
    else process.env.KAKAKE_DESKTOP_EXE = prev;
  }
});
