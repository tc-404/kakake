import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ChevronDown, ChevronRight, ClipboardCheck, Copy, Download, FileUp, WandSparkles } from 'lucide-react';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { copyToClipboard } from '@/lib/clipboard';
import { downloadTextAsDateFile } from '@/pages/tools/base64-media';
import {
  detectKind,
  formatJson,
  formatXml,
  fixJson,
  fixXml,
  validateJson,
  validateXml,
  type CodecError,
  type CodecKind,
} from '@/pages/tools/json-xml-codec';
import { highlightJson, highlightXml, type HighlightToken, type TokenType } from '@/pages/tools/json-xml-highlight';
import { buildFoldLines } from '@/pages/tools/json-xml-fold';
import {
  buildFoldView,
  foldStartForLine,
  gutterMetrics,
  sourceToViewPosition,
  toggleFold,
} from '@/pages/tools/json-xml-editor';

const ACTION_BTN =
  'inline-flex h-10 w-auto min-w-0 items-center justify-center gap-1.5 rounded-xl px-4 text-sm font-semibold transition disabled:opacity-50';

/** token 类型 → 语法色变量；浅色/暗色两套取值定义在 utilities.css，随主题自动切换 */
const TOKEN_COLOR: Record<TokenType, string> = {
  punct: 'var(--kk-jsonxml-punct)',
  key: 'var(--kk-jsonxml-key)',
  string: 'var(--kk-jsonxml-string)',
  number: 'var(--kk-jsonxml-number)',
  boolean: 'var(--kk-jsonxml-boolean)',
  null: 'var(--kk-jsonxml-null)',
  tag: 'var(--kk-jsonxml-tag)',
  attr: 'var(--kk-jsonxml-attr)',
  attrvalue: 'var(--kk-jsonxml-string)',
  comment: 'var(--kk-jsonxml-comment)',
  decl: 'var(--kk-jsonxml-decl)',
  text: 'var(--kk-jsonxml-text)',
  plain: 'var(--kk-jsonxml-text)',
};

function tokenStyle(type: TokenType) {
  return { color: TOKEN_COLOR[type], fontStyle: type === 'comment' ? ('italic' as const) : undefined };
}

/** 字体/行高/padding 三层必须完全一致，否则高亮与光标逐字错位。20px 整行便于对齐 */
const TEXT_STYLE = 'font-mono text-[14px] font-semibold leading-5';
const PAD_Y = 'py-3';
/** 行号栏里箭头槽宽度：与 json-xml-editor.ts 的 GUTTER_EXTRA_PX 配套 */
const ARROW_SLOT_PX = 18;

/** 把第 errorColumn 个字符（1 起）单独框出来；不插入任何字符，保证与 textarea 逐字对齐 */
function HighlightedLine({ tokens, errorColumn }: { tokens: HighlightToken[]; errorColumn?: number }) {
  const target = errorColumn === undefined ? -1 : errorColumn - 1;
  const parts: ReactNode[] = [];
  let offset = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const start = offset;
    const end = offset + tok.value.length;
    offset = end;
    if (target < start || target >= end) {
      parts.push(
        <span key={i} style={tokenStyle(tok.type)}>
          {tok.value}
        </span>,
      );
      continue;
    }
    const local = target - start;
    const before = tok.value.slice(0, local);
    const bad = tok.value.slice(local, local + 1);
    const after = tok.value.slice(local + 1);
    if (before) {
      parts.push(
        <span key={`${i}-a`} style={tokenStyle(tok.type)}>
          {before}
        </span>,
      );
    }
    parts.push(
      <span
        key={`${i}-bad`}
        data-error-char="true"
        className="rounded-sm bg-rose-500/35 text-inherit underline decoration-2 underline-offset-2"
        style={{ textDecorationColor: 'var(--kk-jsonxml-error)' }}
      >
        {bad}
      </span>,
    );
    if (after) {
      parts.push(
        <span key={`${i}-b`} style={tokenStyle(tok.type)}>
          {after}
        </span>,
      );
    }
  }
  return <>{parts}</>;
}

export default function JsonXmlTool() {
  const t = useT();
  /** 源文本始终保存完整内容；折叠只改变显示视图，绝不删数据 */
  const [source, setSource] = useState('');
  const [kind, setKind] = useState<CodecKind>('json');
  const [error, setError] = useState<CodecError | null>(null);
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const fileRef = useRef<HTMLInputElement | null>(null);
  const overlayRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterInnerRef = useRef<HTMLDivElement | null>(null);

  const sourceLines = useMemo(() => source.split('\n'), [source]);
  const gutter = useMemo(() => gutterMetrics(sourceLines.length), [sourceLines.length]);
  const foldLines = useMemo(() => buildFoldLines(source, kind), [source, kind]);
  const view = useMemo(() => buildFoldView(source, collapsed, foldLines), [source, collapsed, foldLines]);
  const viewLines = useMemo(() => view.text.split('\n'), [view.text]);

  const onTextChange = useCallback(
    (value: string) => {
      if (collapsed.size > 0) {
        if (value !== view.text) toast.message(t('tools.jsonxmlUnfoldToEdit'));
        return;
      }
      setSource(value);
      if (value.trim()) setKind(detectKind(value));
      setError(null);
    },
    [collapsed.size, view.text, t],
  );

  /** textarea 滚动 → 高亮层同步；行号层只跟纵向滚动，横向保持固定 */
  const onScroll = useCallback(() => {
    const ta = overlayRef.current;
    if (!ta) return;
    const overlay = ta.parentElement?.querySelector<HTMLElement>('[data-highlight-overlay]');
    if (overlay) {
      overlay.scrollTop = ta.scrollTop;
      overlay.scrollLeft = ta.scrollLeft;
    }
    if (gutterInnerRef.current) {
      gutterInnerRef.current.style.transform = `translateY(${-ta.scrollTop}px)`;
    }
  }, []);

  /** 报错时把出错行滚进视野，并同步高亮层 */
  useEffect(() => {
    const ta = overlayRef.current;
    if (!error || !ta) return;
    const lineHeight = Number.parseFloat(window.getComputedStyle(ta).lineHeight) || 20;
    const top = Math.max(0, (error.line - 1) * lineHeight);
    if (top < ta.scrollTop || top + lineHeight > ta.scrollTop + ta.clientHeight) {
      ta.scrollTop = Math.max(0, top - ta.clientHeight / 2);
      onScroll();
    }
  }, [error, onScroll]);

  /** 所有失败提示统一走气泡，并把字符级位置与原因带进描述 */
  const notifyError = useCallback(
    (title: string, err: CodecError) => {
      toast.error(title, {
        description: `${t('tools.jsonxmlErrorAt', { line: err.line, column: err.column })} · ${err.message}`,
      });
    },
    [t],
  );

  const toggleAt = useCallback((sourceLine: number) => {
    setCollapsed((prev) => toggleFold(prev, sourceLine));
    setError(null);
  }, []);

  /** 就地格式化：结果写回同一个输入框 */
  const runFormat = useCallback(() => {
    if (!source.trim()) {
      toast.message(t('tools.jsonxmlInputFirst'));
      return;
    }
    const detected = detectKind(source);
    setKind(detected);
    const result = detected === 'json' ? formatJson(source) : formatXml(source);
    if (result.ok) {
      setSource(result.text);
      setError(null);
      setCollapsed(new Set());
      toast.success(t('tools.jsonxmlFormatOk'));
    } else {
      setError(result.error);
      notifyError(t('tools.jsonxmlFormatFail'), result.error);
    }
  }, [source, t, notifyError]);

  const runCheck = useCallback(() => {
    if (!source.trim()) {
      toast.message(t('tools.jsonxmlInputFirst'));
      return;
    }
    const detected = detectKind(source);
    setKind(detected);
    const issues = detected === 'json' ? validateJson(source) : validateXml(source);
    if (issues.length === 0) {
      setError(null);
      toast.success(t('tools.jsonxmlValid'));
      return;
    }
    const err = issues[0];
    let nextCollapsed = collapsed;
    let currentView = view;
    if (collapsed.size > 0) {
      // 错误落在被折叠的行里：自动展开最内层折叠，让出错字符真正可见
      const start = foldStartForLine(collapsed, foldLines, err.line - 1);
      if (start !== undefined) {
        nextCollapsed = new Set(collapsed);
        nextCollapsed.delete(start);
        setCollapsed(nextCollapsed);
        currentView = buildFoldView(source, nextCollapsed, foldLines);
      }
    }
    const pos = sourceToViewPosition(currentView, err.line, err.column);
    setError(pos ? { ...err, line: pos.line, column: pos.column } : err);
    notifyError(t('tools.jsonxmlInvalid'), err);
  }, [source, collapsed, view, foldLines, t, notifyError]);

  const runFix = useCallback(() => {
    if (!source.trim()) {
      toast.message(t('tools.jsonxmlInputFirst'));
      return;
    }
    const detected = detectKind(source);
    setKind(detected);
    const fixed = detected === 'json' ? fixJson(source) : fixXml(source);
    if (!fixed.changed) {
      toast.message(t('tools.jsonxmlNothingToFix'));
      return;
    }
    const result = detected === 'json' ? formatJson(fixed.text) : formatXml(fixed.text);
    if (result.ok) {
      setSource(result.text);
      setError(null);
      setCollapsed(new Set());
      toast.success(t('tools.jsonxmlFixed'));
    } else {
      // 修正后仍非法：结果如实落在输入框并报错，绝不静默吞内容
      setSource(fixed.text);
      setError(result.error);
      setCollapsed(new Set());
      notifyError(t('tools.jsonxmlFixIncomplete'), result.error);
    }
  }, [source, t, notifyError]);

  const onClear = useCallback(() => {
    setSource('');
    setError(null);
    setCollapsed(new Set());
    setKind('json');
  }, []);

  async function copyText() {
    if (!source) {
      toast.message(t('tools.nothingToCopy'));
      return;
    }
    const ok = await copyToClipboard(source);
    if (ok) toast.success(t('tools.copied'));
    else toast.error(t('tools.copyFailed'));
  }

  function onDownload() {
    if (!source) {
      toast.message(t('tools.nothingToDownload'));
      return;
    }
    downloadTextAsDateFile(source);
    toast.success(t('tools.downloadStarted'));
  }

  async function loadFile(file: File) {
    try {
      const content = await file.text();
      setSource(content);
      setCollapsed(new Set());
      setError(null);
      if (content.trim()) setKind(detectKind(content));
      toast.success(t('tools.loadedFile', { name: file.name }));
    } catch {
      toast.error(t('tools.readFileFailed'));
    }
  }

  const highlightLine = useCallback(
    (line: string): HighlightToken[] => (kind === 'json' ? highlightJson(line) : highlightXml(line)),
    [kind],
  );

  /**
   * 单一输入框，三层结构：
   * 1) 高亮层（底）：只画 token 与出错字符，跟随 textarea 双向滚动；
   * 2) textarea（中）：透明文字 + 可见光标，折叠时只读；
   * 3) 行号层（顶）：pointer-events-none，仅箭头 pointer-events-auto。
   * 折叠行直接从 view.text 移除，行数真实减少；源文本仍完整保存在 source 里。
   */
  const renderedRows: ReactNode[] = [];
  const gutterRows: ReactNode[] = [];
  for (let vi = 0; vi < viewLines.length; vi++) {
    const si = view.viewToSource[vi];
    const f = foldLines[si];
    const isCollapsed = collapsed.has(si);
    const isFoldStart = isCollapsed && f?.collapsible && f.foldEnd > si;
    const isErrorLine = error?.line === vi + 1;
    const rowClass = cn('flex h-5 min-w-max items-start whitespace-pre', isErrorLine && 'bg-rose-500/10');

    renderedRows.push(
      <div key={`c-${vi}`} className={rowClass}>
        <HighlightedLine tokens={highlightLine(viewLines[vi])} errorColumn={isErrorLine ? error?.column : undefined} />
        {isFoldStart ? (
          <span
            data-fold-badge
            className="ml-1 shrink-0 rounded px-1.5 font-semibold text-[11px] leading-5"
            style={{ backgroundColor: 'rgb(var(--kk-comp-rgb) / 0.16)', color: 'var(--kk-jsonxml-lineno)' }}
          >
            {t('tools.jsonxmlFoldedHint', { count: f.foldEnd - si })}
          </span>
        ) : null}
      </div>,
    );

    gutterRows.push(
      <div key={`g-${vi}`} className={cn('flex h-5 items-start', isErrorLine && 'bg-rose-500/10')}>
        {f?.collapsible ? (
          <button
            type="button"
            data-fold-line={si}
            aria-label={isCollapsed ? t('tools.jsonxmlExpand') : t('tools.jsonxmlCollapse')}
            aria-expanded={!isCollapsed}
            onClick={() => toggleAt(si)}
            className={cn(
              'kk-tool-seg pointer-events-auto inline-flex h-5 shrink-0 items-center justify-center rounded font-semibold text-slate-500 hover:text-slate-800',
              'focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-500',
            )}
            style={{ width: ARROW_SLOT_PX }}
          >
            {isCollapsed ? (
              <ChevronRight className="h-3.5 w-3.5" strokeWidth={2.5} />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={2.5} />
            )}
          </button>
        ) : (
          <span className="inline-block h-5 shrink-0" style={{ width: ARROW_SLOT_PX }} />
        )}
        <span
          className="h-5 min-w-0 flex-1 select-none pr-2.5 text-right font-bold leading-5"
          style={{ color: isErrorLine ? 'var(--kk-jsonxml-error)' : 'var(--kk-jsonxml-lineno)' }}
          data-line-number={si + 1}
        >
          {si + 1}
        </span>
      </div>,
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-3">
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="inline-flex rounded-full p-0.5" style={{ backgroundColor: 'var(--glass-bg-soft)' }}>
          {(['json', 'xml'] as CodecKind[]).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => setKind(k)}
              aria-pressed={kind === k}
              className="kk-tool-seg rounded-full px-3 py-1 text-xs font-semibold uppercase transition"
            >
              {k}
            </button>
          ))}
        </div>
        <button type="button" onClick={runFormat} className={cn(ACTION_BTN, 'kk-tool-ctl kk-tool-ctl--on')}>
          {t('tools.jsonxmlFormatBtn')}
        </button>
        <button type="button" onClick={runCheck} className={cn(ACTION_BTN, 'kk-tool-ctl')}>
          <ClipboardCheck className="h-3.5 w-3.5" />
          {t('tools.jsonxmlCheckBtn')}
        </button>
        <button type="button" onClick={runFix} className={cn(ACTION_BTN, 'kk-tool-ctl')}>
          <WandSparkles className="h-3.5 w-3.5" />
          {t('tools.jsonxmlFixBtn')}
        </button>
        <button type="button" onClick={onClear} className={cn(ACTION_BTN, 'kk-tool-ctl')}>
          {t('tools.clearBtn')}
        </button>
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          className="kk-tool-ctl inline-flex h-10 items-center gap-1 rounded-xl px-3 text-sm font-semibold"
        >
          <FileUp className="h-3.5 w-3.5" />
          {t('tools.chooseFile')}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,.xml,.txt,application/json,application/xml,text/plain"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void loadFile(file);
          }}
        />
        <button type="button" onClick={() => void copyText()} className="kk-tool-ctl inline-flex h-10 items-center gap-1 rounded-xl px-3 text-sm font-semibold">
          <Copy className="h-3.5 w-3.5" />
          {t('tools.copyBtn')}
        </button>
        <button type="button" onClick={onDownload} className="kk-tool-ctl inline-flex h-10 items-center gap-1 rounded-xl px-3 text-sm font-semibold">
          <Download className="h-3.5 w-3.5" />
          {t('tools.downloadBtn')}
        </button>
        {collapsed.size > 0 ? (
          <span className="ml-auto font-semibold text-xs text-slate-500">{t('tools.jsonxmlFoldedReadonly')}</span>
        ) : null}
      </div>

      {/*
        三层结构：高亮层（底，跟随双向滚动）→ 透明 textarea（中，折叠时只读）→ 行号层（顶，
        仅箭头可点）。折叠行从 view.text 真正移除，行数随之减少；source 始终保留完整内容。
      */}
      <div className="kk-glass relative min-h-0 flex-1 overflow-hidden rounded-2xl">
        <div
          data-highlight-overlay
          aria-hidden
          className={cn('absolute inset-0 overflow-hidden', TEXT_STYLE, PAD_Y)}
          style={{ paddingLeft: gutter.widthCss, paddingRight: 12 }}
        >
          {source ? renderedRows : (
            <div className="px-3 font-semibold text-sm text-slate-500">{t('tools.jsonxmlPlaceholder')}</div>
          )}
        </div>
        <textarea
          ref={overlayRef}
          data-editor-input
          value={view.text}
          onChange={(e) => onTextChange(e.target.value)}
          onScroll={onScroll}
          placeholder=""
          spellCheck={false}
          wrap="off"
          readOnly={collapsed.size > 0}
          className={cn(
            'kk-scroll absolute inset-0 z-[1] h-full w-full resize-none bg-transparent outline-none',
            TEXT_STYLE,
            PAD_Y,
          )}
          style={{ color: 'transparent', caretColor: 'hsl(var(--foreground))', paddingLeft: gutter.widthCss, paddingRight: 12 }}
        />
        <div
          data-gutter
          className={cn('kk-jsonxml-gutter pointer-events-none absolute inset-y-0 left-0 z-[2] overflow-hidden', TEXT_STYLE)}
          style={{ width: gutter.widthCss }}
        >
          <div ref={gutterInnerRef} className={cn(TEXT_STYLE, PAD_Y)}>
            {gutterRows}
          </div>
        </div>
      </div>
    </div>
  );
}
