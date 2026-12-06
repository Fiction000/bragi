import { useEffect, useState, type ReactNode } from 'react';

type Phase = 'appearing' | 'opening' | 'open' | 'closing' | 'closed';
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
// Longer than the slowest fold animation: if animationend never arrives (an ancestor hidden mid-fold), the fold still settles.
const SETTLE_MS = 400;
const settle = (phase: Phase): Phase => phase === 'closing' ? 'closed' : phase === 'closed' ? phase : 'open';

// A block that opens by growing its one grid row from 0fr to 1fr and closes the same way back, so the content around it
// glides instead of jumping. Children mount when it opens and stay mounted only while it closes. A fold that is open from
// its first render only fades in: it arrives with its surroundings, so there is nothing to push aside.
export function Fold({ open, className, children }: { open: boolean; className?: string; children: ReactNode }) {
  const [phase, setPhase] = useState<Phase>(open ? 'appearing' : 'closed');
  if (open && (phase === 'closed' || phase === 'closing')) setPhase('opening');
  if (!open && (phase === 'open' || phase === 'opening' || phase === 'appearing')) setPhase(reducedMotion() ? 'closed' : 'closing');
  useEffect(() => {
    if (phase === 'open' || phase === 'closed') return;
    const timer = setTimeout(() => setPhase(settle), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [phase]);
  if (phase === 'closed') return null;
  return <div className={`fold is-${phase}${className ? ` ${className}` : ''}`} onAnimationEnd={event => {
    if (event.target !== event.currentTarget) return;
    setPhase(settle);
  }}><div className="fold-inner">{children}</div></div>;
}
