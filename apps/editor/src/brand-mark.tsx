import { useId } from 'react';
import { EMBLEM_BOX, GLYPH_PATH, RAGI_PATH, SLITS, WORDMARK_BOX, WORDMARK_SLITS } from './brand-mark-paths.mjs';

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

// The horizontal wordmark: the slit-cut B and "ragi" drawn as one Black Didone word, so the B is read once. It takes currentColor,
// and its size is the cap height in --wordmark-cap. The drawing is hidden from assistive technology; the name beside it is real text,
// so links, screen readers and text searches still find "Bragi".
export function BrandWordmark({ className }: { className?: string }) {
  const mask = `brand-wordmark-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const { x, y, width, height } = WORDMARK_BOX;
  return <span className={`brand-wordmark${className ? ` ${className}` : ''}`}>
    <svg xmlns="http://www.w3.org/2000/svg" viewBox={`${x} ${y} ${width} ${height}`} width={width} height={height} aria-hidden="true" focusable="false">
      <defs>
        <mask id={mask} maskUnits="userSpaceOnUse" x={EMBLEM_BOX.x} y={EMBLEM_BOX.y} width={EMBLEM_BOX.width} height={EMBLEM_BOX.height}>
          <rect {...EMBLEM_BOX} fill="#fff" />
          {WORDMARK_SLITS.map(slit => <rect key={slit.x} {...slit} fill="#000" />)}
        </mask>
      </defs>
      <g fill="currentColor">
        <path mask={`url(#${mask})`} fillRule="evenodd" d={GLYPH_PATH} />
        <path d={RAGI_PATH} />
      </g>
    </svg>
    <span className="brand-wordmark-name">Bragi</span>
  </span>;
}

// Three 1px rules, 3px apart (the grooves of the 4C B). `animated` darkens them in turn while something is waiting.
export function ThreeStrings({ animated = false, height = 14, className }: { animated?: boolean; height?: number; className?: string }) {
  return <span className={`three-strings${animated ? ' is-animated' : ''}${className ? ` ${className}` : ''}`} style={{ height }} aria-hidden="true"><i /><i /><i /></span>;
}
