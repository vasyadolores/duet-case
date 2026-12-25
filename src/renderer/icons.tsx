import type { ReactNode } from 'react';

// Значки из макета «Концепция 2.1».
function Sv({ w = 18, sw = 1.6, children }: { w?: number; sw?: number; children: ReactNode }) {
  return (
    <svg width={w} height={w} viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth={sw}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const IconPlus = () => <Sv><path d="M9 4v10" /><path d="M4 9h10" /></Sv>;
export const IconClose = ({ w = 16 }: { w?: number }) => <Sv w={w}><path d="M5 5l8 8" /><path d="M13 5l-8 8" /></Sv>;
export const IconFolder = () => (
  <Sv w={16}><path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 1.5h5.5a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z" /></Sv>
);
export const IconUp = () => <Sv sw={1.9}><path d="M9 14V4" /><path d="M4.5 8.5L9 4l4.5 4.5" /></Sv>;
export const IconSquare = ({ w = 11 }: { w?: number }) => (
  <svg width={w} height={w} viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="12" height="12" rx="2.5" fill="currentColor" /></svg>
);
export const IconChev = () => <Sv w={12}><path d="M5 7l4 4 4-4" /></Sv>;
export const IconInfo = () => <Sv sw={1.5}><circle cx="9" cy="9" r="6.5" /><path d="M9 8.2v4" /><path d="M9 5.8v.2" /></Sv>;
export const IconCheck = () => (
  <svg width={15} height={15} viewBox="0 0 18 18" fill="none" stroke="#7FC8A0" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 9.5l3 3 7-7" /></svg>
);
export const IconWarn = () => (
  <svg width={18} height={18} viewBox="0 0 18 18" fill="none" stroke="#fab219" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 3l7 12H2z" /><path d="M9 7.5v3.5" /><path d="M9 13.2v.3" /></svg>
);
export const IconGauge = () => <Sv sw={1.5}><path d="M3 12.5a6 6 0 1 1 12 0" /><path d="M9 12.5l3-4" /></Sv>;
export const IconClip = () => (
  <Sv><path d="M14.6 8.6l-5.5 5.5a3.2 3.2 0 0 1-4.5-4.5l6-6a2.1 2.1 0 0 1 3 3l-6 6a1 1 0 0 1-1.5-1.5l5.4-5.4" /></Sv>
);
export const IconMic = () => <Sv><rect x="6.5" y="2.5" width="5" height="8.5" rx="2.5" /><path d="M4 9a5 5 0 0 0 10 0" /><path d="M9 14v2" /></Sv>;
export const IconMenu = () => <Sv><path d="M3 5h12" /><path d="M3 9h12" /><path d="M3 13h12" /></Sv>;
