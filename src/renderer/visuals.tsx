import { useId } from 'react';
import type { AgentId } from '../shared/types';

// Отличительные признаки участников: цвет — сдержанный акцент, форма значка и
// имя различают участников и без цвета. Цвета подключения — отдельные лампочки.
export const AGENT_LOOK: Record<AgentId, { color: string; letter: string; shape: 'square' | 'circle' }> = {
  kodi: { color: 'var(--kodi)', letter: 'К', shape: 'square' },
  klod: { color: 'var(--klod)', letter: 'К', shape: 'circle' }
};

export function AgentBadge({ id, size = 28 }: { id: AgentId; size?: number }) {
  const look = AGENT_LOOK[id];
  const h = size / 2;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" style={{ color: look.color }}>
      <g fill="currentColor" fillOpacity={0.12} stroke="currentColor" strokeWidth={1.5}>
        {look.shape === 'square'
          ? <rect x={2} y={2} width={size - 4} height={size - 4} rx={size * 0.24} />
          : <circle cx={h} cy={h} r={h - 2} />}
      </g>
      <text x={h} y={h + size * 0.17} textAnchor="middle" fontSize={size * 0.42} fontWeight={700} fill="currentColor"
        fontFamily="Segoe UI, sans-serif">{look.letter}</text>
    </svg>
  );
}

/** Знак приложения: два кольца, светлое пересечение — общий результат. */
export function RingsMark({ width = 30 }: { width?: number }) {
  const clip = 'rings' + useId().replace(/[^a-zA-Z0-9]/g, '');
  const h = width * 0.66, r = h / 2 - 1.5, x1 = h / 2, x2 = width - h / 2;
  return (
    <svg width={width} height={h} viewBox={`0 0 ${width} ${h}`} aria-hidden="true">
      <defs><clipPath id={clip}><circle cx={x1} cy={h / 2} r={r} /></clipPath></defs>
      <circle cx={x2} cy={h / 2} r={r} fill="#ECECEE" clipPath={`url(#${clip})`} opacity={0.9} />
      <circle cx={x1} cy={h / 2} r={r} fill="none" strokeWidth={2} style={{ stroke: 'var(--kodi)' }} />
      <circle cx={x2} cy={h / 2} r={r} fill="none" strokeWidth={2} style={{ stroke: 'var(--klod)' }} />
    </svg>
  );
}

/** Состав: цепочка колец, по одному на участника. */
export function RingsChain({ ids, size = 14 }: { ids: AgentId[]; size?: number }) {
  const step = size * 0.62, w = size + step * (ids.length - 1), r = size / 2 - 1.2;
  return (
    <svg width={w} height={size} viewBox={`0 0 ${w} ${size}`} aria-hidden="true">
      {ids.map((id, i) => (
        <circle key={id} cx={size / 2 + i * step} cy={size / 2} r={r} fill="none" strokeWidth={1.7} style={{ stroke: AGENT_LOOK[id].color }} />
      ))}
    </svg>
  );
}
