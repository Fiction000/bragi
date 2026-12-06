import { useId } from 'react';
import { BADGE_BOX, BADGE_PATH, EMBLEM_BOX, GLYPH_PATH, MICRO_GLYPH_PATH, SLITS } from './brand-mark-paths.mjs';

// The 4C mark: a Didone B with three letterpress slits in its stem. `tone` names the colour of the letters:
// "paper" is the paper-coloured B for obsidian surfaces, "ink" is the obsidian B for paper.
export type Tone = 'paper' | 'ink';
const letters = (tone: Tone) => (tone === 'paper' ? 'var(--on-masthead)' : 'var(--ink-strong)');

// The slit-cut B alone. `size` is its height in px.
export function BrandEmblem({ size = 24, tone = 'ink', className }: { size?: number; tone?: Tone; className?: string }) {
  const mask = `brand-slits-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const { x, y, width, height } = EMBLEM_BOX;
  return <svg className={className} xmlns="http://www.w3.org/2000/svg" viewBox={`${x} ${y} ${width} ${height}`} width={Math.round((size * width) / height * 100) / 100} height={size} aria-hidden="true" focusable="false">
    <defs>
      <mask id={mask} maskUnits="userSpaceOnUse" x={x} y={y} width={width} height={height}>
        <rect x={x} y={y} width={width} height={height} fill="#fff" />
        {SLITS.map(slit => <rect key={slit.x} {...slit} fill="#000" />)}
      </mask>
    </defs>
    <g mask={`url(#${mask})`}><path style={{ fill: letters(tone) }} fillRule="evenodd" d={GLYPH_PATH} /></g>
  </svg>;
}

// 24px and below: the slit-free B in a rounded obsidian badge (apps/desktop/build/icon-small.svg).
// `onDark` draws a visible edge so the badge still reads against an obsidian bar.
export function BrandMicroMark({ size = 20, onDark = false, className }: { size?: number; onDark?: boolean; className?: string }) {
  const { x, y, width, height } = BADGE_BOX;
  return <svg className={className} xmlns="http://www.w3.org/2000/svg" viewBox={`${x} ${y} ${width} ${height}`} width={size} height={size} aria-hidden="true" focusable="false">
    <path style={{ fill: onDark ? 'var(--masthead)' : 'var(--accent)' }} d={BADGE_PATH} />
    <path style={{ fill: onDark ? 'var(--on-masthead)' : 'var(--ink-inverse)' }} fillRule="evenodd" d={MICRO_GLYPH_PATH} />
    {onDark && <path style={{ fill: 'none', stroke: 'var(--on-masthead)' }} strokeOpacity="0.3" strokeWidth="20" d={BADGE_PATH} />}
  </svg>;
}

// Emblem + "Bragi" in Bodoni Moda Medium. The emblem stands on the wordmark's baseline at cap height; the gap is the width of the three slits.
// `compact` (and phones, by CSS) swap the emblem for the micro-mark.
export function BrandLockup({ tone = 'ink', compact = false, className }: { tone?: Tone; compact?: boolean; className?: string }) {
  return <span className={`brand-lockup tone-${tone}${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}>
    {!compact && <BrandEmblem className="brand-lockup-emblem" size={20} tone={tone} />}
    <BrandMicroMark className="brand-lockup-micro" size={20} onDark={tone === 'paper'} />
    <span className="brand-lockup-word">Bragi</span>
  </span>;
}

// Three 1px rules, 3px apart (the grooves of the 4C B). `animated` darkens them in turn while something is waiting.
export function ThreeStrings({ animated = false, height = 14, className }: { animated?: boolean; height?: number; className?: string }) {
  return <span className={`three-strings${animated ? ' is-animated' : ''}${className ? ` ${className}` : ''}`} style={{ height }} aria-hidden="true"><i /><i /><i /></span>;
}
