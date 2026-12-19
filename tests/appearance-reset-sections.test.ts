/**
 * 外观按节点重置回归：resetSections 只回退所选节点，未选字段保持原值。
 * 用临时数据根加载服务，避免碰本机 data/appearance.json。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-appearance-reset-'));
process.env.KAKAKE_DATA_ROOT = dataRoot;

const {
  APPEARANCE_RESET_SECTIONS,
  AppearanceService,
  DEFAULT_APPEARANCE,
  DEFAULT_BACKGROUND_FIT,
  DEFAULT_BACKGROUND_PRESET,
  isAppearanceResetSection,
} = await import('../src/admin/appearance.service.js');
const { PATHS } = await import('../src/paths.js');

const GRADIENT = 'linear-gradient(90deg, #ff0000 0%, #00ff00 100%)';

/** 每个用例独立一份服务与磁盘状态 */
function seeded() {
  fs.rmSync(PATHS.data, { recursive: true, force: true });
  fs.rmSync(PATHS.appearanceDir, { recursive: true, force: true });
  fs.mkdirSync(PATHS.appearanceDir, { recursive: true });
  fs.writeFileSync(path.join(PATHS.appearanceDir, 'background-portrait.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  fs.writeFileSync(path.join(PATHS.appearanceDir, 'background-landscape.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const svc = new AppearanceService();
  svc.saveSettings({
    uiSpeed: 2,
    cardOpacity: 0.5,
    inkHue: 10,
    compSat: 20,
    logoVal: 30,
    watermarkHue: 40,
    watermarkAngle: 30,
    watermarkDensity: 20,
    watermarkSize: 30,
    watermarkAlpha: 70,
    cursorSize: 60,
    cursorDot: 12,
    inkGradient: GRADIENT,
    compGradient: GRADIENT,
    logoGradient: GRADIENT,
    watermarkGradient: GRADIENT,
    cursorColor: '#112233',
    cursorTargetColor: '#445566',
    bgTune: {
      portrait: { rotate: 45, scale: 10, y: 5, x: -5 },
      landscape: { rotate: -20, scale: 0, y: 0, x: 0 },
    },
  });
  svc.saveCustomTitle('我的控制台');
  svc.saveWatermark('内部资料');
  svc.saveBackgroundFit('contain');
  svc.saveBackgroundPreset('waves');
  return svc;
}

test('isAppearanceResetSection：只认白名单节点名', () => {
  assert.equal(isAppearanceResetSection('palette'), true);
  assert.equal(isAppearanceResetSection('nope'), false);
  assert.equal(isAppearanceResetSection(1), false);
  assert.equal(APPEARANCE_RESET_SECTIONS.length, 7);
});

test('resetSections([])：空选与非法节点不改任何字段', () => {
  const svc = seeded();
  const before = svc.getState();
  const empty = svc.resetSections([]);
  const invalid = svc.resetSections(['unknown', null]);
  assert.deepEqual(empty, before);
  assert.deepEqual(invalid, before);
  assert.equal(svc.getCustomTitle(), '我的控制台');
  assert.equal(svc.getWatermark(), '内部资料');
});

test('resetSections([title])：只清自定义标题', () => {
  const svc = seeded();
  const s = svc.resetSections(['title']);
  assert.equal(s.customTitle, '');
  assert.equal(s.watermarkText, '内部资料');
  assert.equal(s.cardOpacity, 0.5);
  assert.equal(s.cursorSize, 60);
  assert.equal(s.bgPreset, 'waves');
  assert.ok(s.backgrounds.portrait);
});

test('resetSections([panel])：只回退滑动条数值，配色 / 水印 / 光标不变', () => {
  const svc = seeded();
  const s = svc.resetSections(['panel']);
  assert.equal(s.uiSpeed, DEFAULT_APPEARANCE.uiSpeed);
  assert.equal(s.cardOpacity, DEFAULT_APPEARANCE.cardOpacity);
  assert.equal(s.sidebarWidthPc, DEFAULT_APPEARANCE.sidebarWidthPc);
  assert.equal(s.sidebarWidthMobile, DEFAULT_APPEARANCE.sidebarWidthMobile);
  assert.equal(s.inkHue, 10);
  assert.equal(s.watermarkAngle, 30);
  assert.equal(s.cursorSize, 60);
  assert.equal(s.customTitle, '我的控制台');
  assert.equal(s.watermarkText, '内部资料');
  assert.equal(s.inkGradient, GRADIENT);
});

test('resetSections([palette])：只回退四组颜色与渐变', () => {
  const svc = seeded();
  const s = svc.resetSections(['palette']);
  assert.equal(s.inkHue, DEFAULT_APPEARANCE.inkHue);
  assert.equal(s.compSat, DEFAULT_APPEARANCE.compSat);
  assert.equal(s.logoVal, DEFAULT_APPEARANCE.logoVal);
  assert.equal(s.watermarkHue, DEFAULT_APPEARANCE.watermarkHue);
  assert.equal(s.inkGradient, '');
  assert.equal(s.compGradient, '');
  assert.equal(s.logoGradient, '');
  assert.equal(s.watermarkGradient, '');
  assert.equal(s.cardOpacity, 0.5);
  assert.equal(s.watermarkText, '内部资料');
  assert.equal(s.cursorColor, '#112233');
});

test('resetSections([background])：清两张背景图 + 调整参数 + 适配方式，其它保持', () => {
  const svc = seeded();
  const s = svc.resetSections(['background']);
  assert.equal(s.backgrounds.portrait, null);
  assert.equal(s.backgrounds.landscape, null);
  assert.equal(fs.existsSync(path.join(PATHS.appearanceDir, 'background-portrait.jpg')), false);
  assert.equal(fs.existsSync(path.join(PATHS.appearanceDir, 'background-landscape.jpg')), false);
  assert.equal(s.bgFit, DEFAULT_BACKGROUND_FIT);
  assert.deepEqual(s.bgTune.portrait, { rotate: 0, scale: 0, y: 0, x: 0 });
  assert.deepEqual(s.bgTune.landscape, { rotate: 0, scale: 0, y: 0, x: 0 });
  assert.equal(s.bgPreset, 'waves');
  assert.equal(s.cardOpacity, 0.5);
  assert.equal(s.customTitle, '我的控制台');
});

test('resetSections([cursor])：只回退准星参数与颜色', () => {
  const svc = seeded();
  const s = svc.resetSections(['cursor']);
  assert.equal(s.cursorSize, DEFAULT_APPEARANCE.cursorSize);
  assert.equal(s.cursorDot, DEFAULT_APPEARANCE.cursorDot);
  assert.equal(s.cursorColor, '');
  assert.equal(s.cursorTargetColor, '');
  assert.equal(s.cardOpacity, 0.5);
  assert.equal(s.watermarkText, '内部资料');
  assert.equal(s.inkGradient, GRADIENT);
});

test('resetSections([watermark])：只清水印文字与水印滑动条', () => {
  const svc = seeded();
  const s = svc.resetSections(['watermark']);
  assert.equal(s.watermarkText, '');
  assert.equal(s.watermarkAngle, DEFAULT_APPEARANCE.watermarkAngle);
  assert.equal(s.watermarkDensity, DEFAULT_APPEARANCE.watermarkDensity);
  assert.equal(s.watermarkSize, DEFAULT_APPEARANCE.watermarkSize);
  assert.equal(s.watermarkAlpha, DEFAULT_APPEARANCE.watermarkAlpha);
  assert.equal(s.watermarkHue, 40);
  assert.equal(s.watermarkGradient, GRADIENT);
  assert.equal(s.customTitle, '我的控制台');
  assert.equal(s.cursorSize, 60);
});

test('resetSections([preset])：只把背景预设回默认', () => {
  const svc = seeded();
  const s = svc.resetSections(['preset']);
  assert.equal(s.bgPreset, DEFAULT_BACKGROUND_PRESET);
  assert.equal(s.bgFit, 'contain');
  assert.ok(s.backgrounds.portrait);
  assert.equal(s.cardOpacity, 0.5);
});

test('组合节点：只重置所选两项，其它不受影响', () => {
  const svc = seeded();
  const s = svc.resetSections(['title', 'watermark', 'bad-key']);
  assert.equal(s.customTitle, '');
  assert.equal(s.watermarkText, '');
  assert.equal(s.watermarkAngle, DEFAULT_APPEARANCE.watermarkAngle);
  assert.equal(s.uiSpeed, 2);
  assert.equal(s.inkHue, 10);
  assert.equal(s.cursorSize, 60);
  assert.equal(s.bgPreset, 'waves');
});

test('全选等价整份回出厂（连同清掉旧键）', () => {
  const svc = seeded();
  const s = svc.resetSections([...APPEARANCE_RESET_SECTIONS]);
  assert.equal(s.customTitle, '');
  assert.equal(s.watermarkText, '');
  assert.equal(s.bgFit, DEFAULT_BACKGROUND_FIT);
  assert.equal(s.bgPreset, DEFAULT_BACKGROUND_PRESET);
  assert.equal(s.inkGradient, '');
  assert.equal(s.cursorColor, '');
  assert.equal(s.cursorTargetColor, '');
  assert.equal(s.backgrounds.portrait, null);
  assert.deepEqual(s.bgTune.portrait, { rotate: 0, scale: 0, y: 0, x: 0 });
  for (const key of Object.keys(DEFAULT_APPEARANCE) as (keyof typeof DEFAULT_APPEARANCE)[]) {
    assert.equal(s[key], DEFAULT_APPEARANCE[key], `字段 ${key} 应回到默认值`);
  }
});

test('软重置（部分节点）不丢磁盘上的未知旧键，全选才按出厂文件重写', () => {
  const svc = seeded();
  const raw = JSON.parse(fs.readFileSync(PATHS.appearance, 'utf8')) as Record<string, unknown>;
  raw.someLegacyKey = 'keep-me';
  fs.writeFileSync(PATHS.appearance, JSON.stringify(raw));
  svc.resetSections(['title']);
  const afterPartial = JSON.parse(fs.readFileSync(PATHS.appearance, 'utf8')) as Record<string, unknown>;
  assert.equal(afterPartial.someLegacyKey, 'keep-me');
  svc.resetSections([...APPEARANCE_RESET_SECTIONS]);
  const afterAll = JSON.parse(fs.readFileSync(PATHS.appearance, 'utf8')) as Record<string, unknown>;
  assert.equal(afterAll.someLegacyKey, undefined);
});
