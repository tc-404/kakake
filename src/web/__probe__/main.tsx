import { createRoot } from 'react-dom/client';
import { Check, ChevronDown } from 'lucide-react';
import { AppMenu, type MenuEntry, type TriggerSize } from '@/components/glisse-menu';
import { setPerfMode } from '@/lib/device-tier';
import { applyAppearanceTokens, DEFAULT_APPEARANCE_STATE } from '@/lib/appearance';
import '@/lib/i18n';
import '@/lib/i18n-dict/register';

try { localStorage.setItem('kk-perf-mode', 'normal'); } catch { /* noop */ }
setPerfMode('normal');
applyAppearanceTokens(DEFAULT_APPEARANCE_STATE);

const versionItems: MenuEntry[] = [
  { version: '1.9.4', channel: 'stable', name: 'v1.9.4-release', date: '2026-12-01', active: true },
  { version: '2.0.0-beta.3', channel: 'beta', name: 'v2.0.0-beta.3', date: '2026-12-08', active: false },
  { version: '2.0.0-alpha.1', channel: 'alpha', name: '预览通道', date: '2026-11-20', active: false },
  { version: '1.9.3', channel: 'stable', name: '', date: '2026-10-12', active: false },
].map((v) => ({
  label: (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span title={`v${v.version}`} className="min-w-0 break-all text-xs font-semibold tabular-nums text-slate-700">v{v.version}</span>
          {v.channel !== 'stable' ? <span className="inline-flex shrink-0 items-center rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold uppercase leading-none text-amber-700">{v.channel}</span> : null}
          {v.active ? <span className="shrink-0 rounded bg-white/45 px-1 py-px text-[10px] font-semibold leading-none text-slate-600">当前</span> : null}
        </span>
        {v.name ? <span className="block truncate text-[11px] text-slate-500">{v.name}</span> : null}
      </span>
      <span className="ml-auto shrink-0 whitespace-nowrap text-[11px] tabular-nums text-slate-500">{v.date}</span>
    </span>
  ),
  icon: <Check className={`h-4 w-4 ${v.active ? 'opacity-100' : 'opacity-0'}`} />,
}));

const linkSize: TriggerSize = { width: 'auto', height: 'auto', paddingX: '0.25rem', radius: '0.375rem', fontSize: '0.75rem', gap: '0.25rem' };

function App() {
  return (
    <div style={{ padding: 40, background: 'linear-gradient(135deg,#dbeafe,#fae8ff)', minHeight: '100vh' }}>
      <div
        className="kk-update-surface no-scrollbar"
        style={{ position: 'fixed', top: 120, left: 120, width: 340, maxHeight: 'min(80dvh, 40rem)', overflowY: 'auto', borderRadius: 16, padding: 16, border: '1px solid rgba(255,255,255,.5)', background: 'rgba(255,255,255,.55)', backdropFilter: 'blur(20px)' }}
      >
        <div style={{ fontSize: 13, marginBottom: 30 }}>检查更新 · 版本对比区占位</div>
        <div style={{ display: 'flex', gap: 12, borderTop: '1px solid rgba(255,255,255,.5)', paddingTop: 10 }}>
          <span style={{ fontSize: 12, color: '#0f766e' }}>查看发布说明</span>
          <AppMenu bare triggerSize={linkSize} aria-label="选择其他版本" className="kk-uc-version-menu" contentClassName="w-[300px]" trigger={<><span style={{ fontSize: 12, color: '#475569' }}>选择其他版本</span><ChevronDown className="h-3 w-3" /></>} items={versionItems} maxHeightClass="max-h-[320px]" />
        </div>
        <div style={{ height: 260 }} />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
