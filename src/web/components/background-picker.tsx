import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import {
  BACKGROUND_ACCEPT,
  backgroundKindFromFile,
  backgroundMaxBytesOf,
  isSupportedBackgroundFile,
  type BackgroundKind,
  type BackgroundOrientation,
} from '@/lib/appearance';

/** 存 i18n key 而不是文案：切换语言时 ARIA 标签也要跟着变 */
const ORIENTATION_LABEL_KEY: Record<BackgroundOrientation, string> = {
  portrait: 'settings.bgPortrait',
  landscape: 'settings.bgLandscape',
};

/** 一次上传的实时进度；speed 单位是字节/秒，null 表示没在传 */
export interface BackgroundUploadProgress {
  loaded: number;
  total: number;
  /** 0–100 */
  percent: number;
  speed: number;
}

function formatBytes(n: number): string {
  if (n < 1024) return `${Math.max(0, Math.round(n))} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 选择器卡片里正在展示的那份预览：本地草稿或已保存资源 */
export interface BackgroundPreview {
  url: string;
  kind: BackgroundKind;
}

/** 竖屏 9:16、横屏 16:9；等高排布，宽度由比例决定，卡片形状本身即是说明 */
const SHAPE: Record<BackgroundOrientation, string> = {
  portrait: 'aspect-[9/16]',
  landscape: 'aspect-[16/9]',
};

function BackgroundCard({
  orientation,
  preview,
  disabled,
  selected,
  progress,
  onPick,
  onClear,
  onLongPress,
}: {
  orientation: BackgroundOrientation;
  preview: BackgroundPreview | null;
  disabled?: boolean;
  selected?: boolean;
  progress: BackgroundUploadProgress | null;
  onPick: (file: File) => void;
  onClear: () => void;
  onLongPress?: (orientation: BackgroundOrientation) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressAt = useRef(0);
  const [dragOver, setDragOver] = useState(false);
  const [arming, setArming] = useState(false);
  const t = useT();
  const label = t(ORIENTATION_LABEL_KEY[orientation]);

  const clearPress = () => {
    if (pressTimer.current) {
      clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    setArming(false);
  };

  const startPress = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || progress || !preview || !onLongPress) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    clearPress();
    longPressAt.current = 0;
    setArming(true);
    pressTimer.current = setTimeout(() => {
      pressTimer.current = null;
      longPressAt.current = Date.now();
      setArming(false);
      onLongPress(orientation);
    }, 3000);
  };

  /**
   * 视频预览只当「封面缩略图」：不自动播放、不循环，只解出首帧显示。
   * 全屏背景已有 <AmbientVideo /> 在实时播放；选择器卡片若再各自 autoPlay+loop，
   * 设置页就会同时跑 3 路（全屏 1 + 竖横预览 2）视频解码、且默认 preload=auto 会把
   * 整段视频（最大 100MB）全缓冲进内存——这正是「只有设置页卡顿、且担心内存溢出」的原因。
   */
  const showVideoFirstFrame = useCallback((el: HTMLVideoElement | null) => {
    if (!el) return;
    el.muted = true;
    const seek = () => {
      // seek 到极靠前的位置即可让暂停态渲染出画面，无需持续解码
      try {
        if (el.currentTime < 0.05) el.currentTime = 0.05;
      } catch {
        /* 个别格式不支持精确 seek，退化为黑帧，忽略 */
      }
    };
    if (el.readyState >= 1) seek();
    else el.addEventListener('loadedmetadata', seek, { once: true });
  }, []);

  const accept = (file: File | undefined | null) => {
    // 上传中不接受第二次选择：同一方向并发两路上传会让进度和结果互相覆盖
    if (!file || progress) return;
    if (!isSupportedBackgroundFile(file)) {
      toast.error(t('settings.bgUnsupported'));
      return;
    }
    const kind = backgroundKindFromFile(file);
    if (file.size > backgroundMaxBytesOf(kind)) {
      toast.error(kind === 'video' ? t('settings.bgVideoTooBig') : t('settings.bgImageTooBig'));
      return;
    }
    onPick(file);
  };

  const openPicker = () => {
    if (disabled || progress) return;
    inputRef.current?.click();
  };

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-disabled={disabled || !!progress || undefined}
      aria-busy={!!progress || undefined}
      className={cn(
        'kk-bg-card h-[9.5rem] sm:h-[11.5rem]',
        SHAPE[orientation],
        preview && 'kk-bg-card--filled',
        dragOver && 'kk-bg-card--drop',
        selected && 'kk-bg-card--selected',
        arming && 'kk-bg-card--arming',
        progress && 'kk-bg-card--uploading',
        disabled && 'pointer-events-none opacity-60',
      )}
      onClick={() => {
        if (Date.now() - longPressAt.current < 1000) {
          longPressAt.current = 0;
          return;
        }
        openPicker();
      }}
      onPointerDown={startPress}
      onPointerUp={clearPress}
      onPointerLeave={clearPress}
      onPointerCancel={clearPress}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        openPicker();
      }}
      onDragEnter={(e) => {
        e.preventDefault();
        if (!progress) setDragOver(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        if (progress) return;
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        accept(e.dataTransfer?.files?.[0]);
      }}
    >
      {preview ? (
        preview.kind === 'video' ? (
          <video
            src={preview.url}
            className="kk-bg-card__img"
            muted
            playsInline
            preload="metadata"
            aria-hidden
            tabIndex={-1}
            ref={showVideoFirstFrame}
          />
        ) : (
          <img src={preview.url} alt="" className="kk-bg-card__img" draggable={false} />
        )
      ) : null}

      <span aria-hidden className="kk-bg-card__plus">
        <Plus className="h-6 w-6" strokeWidth={2.4} />
      </span>

      {preview && !progress ? (
        <button
          type="button"
          aria-label={t('settings.bgRemoveAria', { label })}
          className="kk-bg-card__clear"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onClear();
          }}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      ) : null}

      {progress ? (
        <div
          className="kk-bg-card__upload"
          role="progressbar"
          aria-label={t('settings.bgUploading')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress.percent}
        >
          <span className="kk-bg-card__upload-label">{t('settings.bgUploading')}</span>
          {/* 竖屏卡只有约 85px 宽，百分比 / 速度 / 大小一律纵向堆叠，不并排 */}
          <span className="kk-bg-card__upload-pct">{progress.percent}%</span>
          {progress.percent >= 100 ? (
            // 字节全发完了但服务端还在落盘：别让界面停在「100% + 上一次的速度」，
            // 那看着就像卡死——这正是没有反馈时用户以为上传失败的场景。
            <span className="kk-bg-card__upload-detail">{t('settings.bgProcessing')}</span>
          ) : (
            <>
              <span className="kk-bg-card__upload-detail">
                {progress.speed > 0
                  ? progress.speed >= 1048576
                    ? `${(progress.speed / 1048576).toFixed(1)} MB/s`
                    : `${Math.max(1, Math.round(progress.speed / 1024))} KB/s`
                  : t('settings.bgSpeedWait')}
              </span>
              <span className="kk-bg-card__upload-detail">
                {formatBytes(progress.loaded)} / {formatBytes(progress.total)}
              </span>
            </>
          )}
          <span className="kk-bg-card__upload-track">
            <span
              className="kk-bg-card__upload-fill"
              style={{ width: `${progress.percent}%` }}
            />
          </span>
        </div>
      ) : null}

      <input
        ref={inputRef}
        type="file"
        accept={BACKGROUND_ACCEPT}
        className="sr-only"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        onChange={(e) => {
          accept(e.target.files?.[0]);
          // 同一文件再次选择也要触发 change
          e.target.value = '';
        }}
      />
    </div>
  );
}

/**
 * 自定义背景选择：竖屏与横屏各一份，互不相干，图片与视频（mp4 / 实况图）都可。
 * 点击卡片选文件，或直接把文件拖到卡片上（拖入时卡片高亮）。
 */
export function BackgroundPicker({
  previews,
  disabled,
  selected,
  progress,
  onPick,
  onClear,
  onLongPress,
}: {
  previews: Record<BackgroundOrientation, BackgroundPreview | null>;
  disabled?: boolean;
  selected?: BackgroundOrientation | null;
  progress: Record<BackgroundOrientation, BackgroundUploadProgress | null>;
  onPick: (orientation: BackgroundOrientation, file: File) => void;
  onClear: (orientation: BackgroundOrientation) => void;
  onLongPress?: (orientation: BackgroundOrientation) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-center gap-4">
      <BackgroundCard
        orientation="portrait"
        preview={previews.portrait}
        disabled={disabled}
        selected={selected === 'portrait'}
        progress={progress.portrait}
        onLongPress={onLongPress}
        onPick={(file) => onPick('portrait', file)}
        onClear={() => onClear('portrait')}
      />
      <BackgroundCard
        orientation="landscape"
        preview={previews.landscape}
        disabled={disabled}
        selected={selected === 'landscape'}
        progress={progress.landscape}
        onLongPress={onLongPress}
        onPick={(file) => onPick('landscape', file)}
        onClear={() => onClear('landscape')}
      />
    </div>
  );
}