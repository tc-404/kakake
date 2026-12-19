import type { ReactNode } from 'react';

/**
 * 插件开发教程列表的图标：按轨道/平台给出各自可辨识的标识与配色。
 * 纯内联 SVG，不依赖外部图片资源。
 */

const FONT = "system-ui, -apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Consolas, monospace";

function Tile({
  id,
  bg,
  border = 'rgba(255,255,255,0.34)',
  children,
}: {
  id: string;
  bg: string;
  border?: string;
  children: ReactNode;
}) {
  return (
    <svg
      viewBox="0 0 48 48"
      className="h-11 w-11 shrink-0"
      aria-hidden="true"
      data-platform-icon={id}
    >
      <rect x="1" y="1" width="46" height="46" rx="13" fill={bg} />
      <rect
        x="1.5"
        y="1.5"
        width="45"
        height="45"
        rx="12.5"
        fill="none"
        stroke={border}
        strokeWidth="1"
      />
      {children}
    </svg>
  );
}

/** QQ 开放平台标识（蓝色圆角回环 + 尾部；GF- 官方机器人插件用） */
function QqOpenPlatform({ transform = '', withLabel = false }: { transform?: string; withLabel?: boolean }) {
  return (
    <g transform={transform || undefined}>
      <g transform="rotate(-27 24 23)">
        <rect
          x="10.5"
          y="12.5"
          width="27"
          height="20"
          rx="6.2"
          fill="none"
          stroke="#2B8CFF"
          strokeWidth="3.6"
        />
      </g>
      <path
        d="M31.2 29.4 36.6 36.4 28.6 36.4"
        fill="none"
        stroke="#2B8CFF"
        strokeWidth="3.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {withLabel ? (
        <text
          x="24"
          y="44"
          fontSize="5.6"
          fontWeight="700"
          textAnchor="middle"
          fill="#1D6FE0"
          fontFamily={FONT}
        >
          开放平台
        </text>
      ) : null}
    </g>
  );
}

export function PluginDevIcon({ trackId }: { trackId: string }) {
  switch (trackId) {
    case 'intro':
      return (
        <Tile id="intro" bg="#0F766E">
          <path d="M11 16.5c4.2-2 8.6-2 12.2 0v18c-3.6-2-8-2-12.2 0z" fill="#ffffff" opacity="0.96" />
          <path d="M37 16.5c-4.2-2-8.6-2-12.2 0v18c3.6-2 8-2 12.2 0z" fill="#ffffff" opacity="0.72" />
          <path d="M24 16.5v18" stroke="#0F766E" strokeWidth="1.6" />
        </Tile>
      );

    case 'typescript':
      return (
        <Tile id="typescript" bg="#3178C6">
          <rect x="8" y="8" width="12" height="12" rx="3" fill="#ffffff" opacity="0.2" />
          <text x="31" y="36" fontSize="23" fontWeight="800" textAnchor="middle" fill="#ffffff" fontFamily={FONT}>
            TS
          </text>
        </Tile>
      );

    case 'javascript-esm':
    case 'javascript-cjs': {
      const isEsm = trackId === 'javascript-esm';
      return (
        <Tile id={trackId} bg="#F7DF1E">
          <rect x="7" y="7" width="23" height="10" rx="4" fill={isEsm ? '#0F766E' : '#1E3A8A'} />
          <text
            x="18.5"
            y="14.3"
            fontSize="6.8"
            fontWeight="800"
            textAnchor="middle"
            fill="#ffffff"
            fontFamily={FONT}
          >
            {isEsm ? 'ESM' : 'CJS'}
          </text>
          <text x="31" y="38" fontSize="22" fontWeight="800" textAnchor="middle" fill="#111827" fontFamily={FONT}>
            JS
          </text>
        </Tile>
      );
    }

    case 'sssx-twin':
      return (
        <Tile id="sssx-twin" bg="#F7DF1E">
          <rect x="7" y="7" width="23" height="10" rx="4" fill="#7C3AED" />
          <text
            x="18.5"
            y="14.4"
            fontSize="6.4"
            fontWeight="800"
            textAnchor="middle"
            fill="#ffffff"
            fontFamily={FONT}
          >
            双生
          </text>
          <text x="31" y="38" fontSize="22" fontWeight="800" textAnchor="middle" fill="#111827" fontFamily={FONT}>
            JS
          </text>
        </Tile>
      );

    case 'gf-official':
      return (
        <Tile id="gf-official" bg="#F5FAFF" border="rgba(43,140,255,0.24)">
          <QqOpenPlatform withLabel />
        </Tile>
      );

    case 'kz-extension':
      return (
        <Tile id="kz-extension" bg="#EA580C">
          <g transform="translate(13.5 13.5) scale(0.875)" fill="#ffffff" stroke="#ffffff" strokeWidth="2" strokeLinejoin="round">
            <path d="M4 7h4a2 2 0 1 1 4 0h4v4a2 2 0 1 0 0 4v4h-4a2 2 0 1 1-4 0H4v-4a2 2 0 1 0 0-4z" />
          </g>
        </Tile>
      );

    case 'tg-telegram':
      return (
        <Tile id="tg-telegram" bg="#229ED9">
          <path
            d="M11.4 23.6 37.6 12.4a1 1 0 0 1 1.3 1.2l-8.2 24.1a1 1 0 0 1-1.7.4l-5.1-5.3-4.9 3.4a.8.8 0 0 1-1.2-.8l1.1-6.2-6.7-3.2a1 1 0 0 1 .2-1.9z"
            fill="#ffffff"
            opacity="0.97"
          />
          <path d="M18.5 29.2 36.5 13.6" stroke="#229ED9" strokeWidth="1.6" strokeLinecap="round" />
        </Tile>
      );

    case 'api-reference':
      return (
        <Tile id="api-reference" bg="#334155">
          <text x="24" y="31" fontSize="20" fontWeight="700" textAnchor="middle" fill="#ffffff" fontFamily={MONO}>
            {'{ }'}
          </text>
          <rect x="14" y="35" width="20" height="2.4" rx="1.2" fill="#5EEAD4" opacity="0.85" />
        </Tile>
      );

    case 'advanced-panel':
      return (
        <Tile id="advanced-panel" bg="#4F46E5">
          <rect x="10" y="14" width="28" height="21" rx="4.5" fill="#ffffff" opacity="0.96" />
          <path d="M10 18.5a4.5 4.5 0 0 1 4.5-4.5h19a4.5 4.5 0 0 1 4.5 4.5V21H10z" fill="#C7D2FE" />
          <circle cx="14.4" cy="17.5" r="1.15" fill="#4F46E5" />
          <circle cx="17.8" cy="17.5" r="1.15" fill="#4F46E5" />
          <rect x="14" y="24.5" width="8" height="7" rx="1.6" fill="#4F46E5" />
          <rect x="24.5" y="24.5" width="9.5" height="2.4" rx="1.2" fill="#4F46E5" opacity="0.78" />
          <rect x="24.5" y="28.5" width="6.5" height="2.4" rx="1.2" fill="#4F46E5" opacity="0.48" />
        </Tile>
      );

    default:
      return (
        <Tile id="default" bg="#64748B">
          <rect x="13" y="10" width="22" height="28" rx="4" fill="#ffffff" opacity="0.94" />
          <rect x="17" y="16" width="14" height="2.2" rx="1.1" fill="#64748B" opacity="0.75" />
          <rect x="17" y="21" width="14" height="2.2" rx="1.1" fill="#64748B" opacity="0.55" />
          <rect x="17" y="26" width="9" height="2.2" rx="1.1" fill="#64748B" opacity="0.4" />
        </Tile>
      );
  }
}
