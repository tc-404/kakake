import fs from 'node:fs';
import path from 'node:path';

/**
 * 启动自检报告的持久化。
 *
 * 规则已改为「任何启动方式都自检」：进程启动时跑一轮自检，报告直接写
 * data/maintenance-last-report.json；控制台重启流程里的自检也只是新一轮
 * 报告，不再用待写文件 / 重启标志区分启动来源。
 */

export interface MaintenanceCheck {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface MaintenanceReport {
  at: number;
  version: string;
  ok: boolean;
  checks: MaintenanceCheck[];
}

const REPORT_NAME = 'maintenance-last-report.json';

function file(dir: string, name: string): string {
  return path.join(dir, name);
}

/** 写入本轮自检报告；每次启动 / 每次维护流程都会覆盖上一轮 */
export function writeMaintenanceReport(dataDir: string, report: MaintenanceReport): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file(dataDir, REPORT_NAME), JSON.stringify(report, null, 2), 'utf8');
}

/** 读取设置页展示的最近一次自检报告 */
export function readLastMaintenanceReport(dataDir: string): MaintenanceReport | null {
  try {
    const p = file(dataDir, REPORT_NAME);
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as MaintenanceReport;
    return raw && Array.isArray(raw.checks) ? raw : null;
  } catch {
    return null;
  }
}
