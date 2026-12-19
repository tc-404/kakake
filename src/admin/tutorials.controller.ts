import { Controller, Get, Post, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { loadPluginDevTutorial } from '../tutorials/plugin-dev.tutorial.js';
import { replicatePluginDevExample } from '../tutorials/plugin-dev-replicate.js';
import { registerImportedPluginByKind } from './admin-api.shared.js';

@Controller('api/tutorials')
export class TutorialsController {
  @Get('plugin-dev')
  pluginDev(@Res() res: Response) {
    try {
      const data = loadPluginDevTutorial();
      return res.json({ code: 0, message: 'ok', data });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : '读取教程失败';
      return res.status(404).json({ code: -1, message: msg });
    }
  }

  /**
   * 复刻教程自带的完整示例插件到 plugins/。
   * 已有同名插件时不覆盖，自动追加 _1 / _2… 后登记到对应插件管理器（默认未启用）。
   */
  @Post('plugin-dev/:trackId/replicate')
  async replicatePluginDev(@Param('trackId') trackId: string, @Res() res: Response) {
    try {
      const created = replicatePluginDevExample(trackId);
      const registered = await registerImportedPluginByKind(created.pluginId, created.kind);
      const message = registered
        ? `已复刻到 plugins/${created.pluginId}（默认关闭总开关）`
        : `已复制到 plugins/${created.pluginId}，但登记插件列表失败，请到插件页点刷新`;
      return res.json({
        code: registered ? 0 : -1,
        message,
        data: {
          pluginId: created.pluginId,
          kind: created.kind,
          installPath: created.installPath,
          registered,
        },
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : '复刻失败';
      return res.status(400).json({ code: -1, message: msg });
    }
  }
}
