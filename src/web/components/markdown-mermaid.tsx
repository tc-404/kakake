import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Code2, Copy, Eye, Loader2, Maximize2, Minimize2, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { copyToClipboard } from '@/lib/clipboard';
import { useT } from '@/lib/i18n';

type RenderState =
  | { status: 'loading' }
  | { status: 'ready'; svg: string }
  | { status: 'error'; message: string };

/** 当前是否为深色主题（波浪预设） */
function readMermaidTheme(): 'default' | 'dark' {
  if (typeof document === 'undefined') return 'default';
  const root = document.documentElement;
  if (root.getAttribute('data-kk-bg-preset') === 'waves') return 'dark';
  try {
    return getComputedStyle(root).getPropertyValue('--kk-dark').trim() === '1' ? 'dark' : 'default';
  } catch {
    return 'default';
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return typeof error === 'string' ? error : 'Unknown error';
}

/** 取 Mermaid 输出的自然宽度：容器比它窄时保留横向滚动，而不是把整张图缩成蚂蚁字 */
function naturalDiagramWidth(svg: string): number | null {
  const styleMax = /style="[^"]*max-width:\s*([\d.]+)px/i.exec(svg);
  const viewBox = /viewBox="[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+[-\d.]+"/i.exec(svg);
  const raw = styleMax?.[1] ?? viewBox?.[1];
  const n = raw ? Number.parseFloat(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(Math.ceil(n), 2400);
}

/**
 * Markdown 里的 ```mermaid 代码块。
 *
 * mermaid 体积较大且只在文档里出现图表时才会用到，所以动态 import，单独懒加载；
 * 渲染前 / 渲染失败都退回源码视图，正文不会因为图表挂了而缺一块。
 */
export function MermaidDiagram({ code }: { code: string }) {
  const t = useT();
  const rawId = useId();
  const domId = useMemo(() => `kk-mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId]);
  const seqRef = useRef(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const autoFitChosenRef = useRef(false);
  const [theme, setTheme] = useState<'default' | 'dark'>(() => readMermaidTheme());
  const [state, setState] = useState<RenderState>({ status: 'loading' });
  const [showSource, setShowSource] = useState(false);
  /** 适宽与否：窄图/中等图默认适应宽度；超宽图默认原始大小横向滚动，避免缩成蚂蚁字 */
  const [fitWidth, setFitWidth] = useState(true);
  const [copied, setCopied] = useState(false);

  // 跟随外观切换（浅色玻璃 ↔ 波浪暗色）重新渲染，避免图表在深色底上刺眼
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    const sync = () => setTheme(readMermaidTheme());
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-kk-bg-preset', 'style', 'class'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    const source = code.replace(/\n+$/, '');
    if (!source.trim()) {
      setState({ status: 'error', message: 'Empty diagram' });
      return;
    }
    void (async () => {
      try {
        const mod = await import('mermaid');
        const mermaid = mod.default;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme,
          fontFamily: 'inherit',
        });
        seqRef.current += 1;
        const { svg } = await mermaid.render(`${domId}-${seqRef.current}`, source);
        if (!cancelled) setState({ status: 'ready', svg });
      } catch (error) {
        if (!cancelled) setState({ status: 'error', message: errorMessage(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, theme, domId]);

  async function onCopy() {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopied(true);
      toast.success(t('components.codeCopied'));
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error(t('components.copyFailed'));
    }
  }

  const naturalWidth = state.status === 'ready' ? naturalDiagramWidth(state.svg) : null;

  // 首次拿到 SVG 时按容器宽度决定默认档：缩得超过 1.5 倍就默认原始大小（可点击切回适应宽度）
  useEffect(() => {
    if (state.status !== 'ready' || autoFitChosenRef.current) return;
    autoFitChosenRef.current = true;
    const available = (bodyRef.current?.clientWidth ?? 640) - 24;
    if (naturalWidth && available > 0 && naturalWidth > available * 1.5) {
      setFitWidth(false);
    }
  }, [state, naturalWidth]);

  return (
    <div className="kk-md-mermaid" data-status={state.status}>
      <div className="kk-md-code-head">
        <span className="kk-md-code-lang">{t('components.mermaidDiagram')}</span>
        <div className="kk-md-mermaid-actions">
          {state.status === 'ready' ? (
            <button
              type="button"
              onClick={() => setFitWidth((v) => !v)}
              className="kk-md-code-copy"
              aria-pressed={!fitWidth}
            >
              {fitWidth ? <Maximize2 className="h-3.5 w-3.5" /> : <Minimize2 className="h-3.5 w-3.5" />}
              {fitWidth ? t('components.mermaidActualSize') : t('components.mermaidFitWidth')}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className="kk-md-code-copy"
            aria-pressed={showSource}
          >
            {showSource ? <Eye className="h-3.5 w-3.5" /> : <Code2 className="h-3.5 w-3.5" />}
            {showSource ? t('components.mermaidShowDiagram') : t('components.mermaidShowSource')}
          </button>
          <button type="button" onClick={() => void onCopy()} className="kk-md-code-copy">
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {t('btn.copy')}
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="kk-md-code-body kk-scroll">
          <code>{code}</code>
        </pre>
      ) : state.status === 'ready' ? (
        <div ref={bodyRef} className="kk-md-mermaid-body kk-scroll">
          <div
            className="kk-md-mermaid-canvas"
            style={!fitWidth && naturalWidth ? { minWidth: `${naturalWidth}px` } : undefined}
            // Mermaid 以 securityLevel: 'strict' 生成 SVG，输出已由其内部净化
            dangerouslySetInnerHTML={{ __html: state.svg }}
          />
        </div>
      ) : state.status === 'error' ? (
        <div className="kk-md-mermaid-error">
          <p className="kk-md-mermaid-error-tip">
            <TriangleAlert className="h-4 w-4 shrink-0" />
            <span>{t('components.mermaidFailed')}</span>
            <span className="kk-md-mermaid-error-msg">{state.message}</span>
          </p>
          <pre className="kk-md-code-body kk-scroll">
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div className="kk-md-mermaid-loading">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t('components.mermaidRendering')}
        </div>
      )}
    </div>
  );
}
