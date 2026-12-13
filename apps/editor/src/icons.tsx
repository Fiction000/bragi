// Unified Plan A letterpress stroke icons (16x16 viewBox, 1.25px stroke, currentColor only).
// See ICONS.md at the repository root for construction rules, sizing, and design decisions.
import type { ReactNode } from 'react';

export const BRAGI_ICON_STROKE = 1.25;

export const ICON_PATHS = {
  // Sidebar (drafts)
  'my-turn': (
    <>
      <path d="M8 2.25v6.5M5.5 6.25 8 8.75l2.5-2.5" />
      <path d="M2.5 9.5h2.3l.95 1.5h4.5l.95-1.5h2.3v3a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2v-3Z" />
    </>
  ),
  'agent-ci': (
    <>
      <path d="M8 2.25v2" />
      <rect x="2.75" y="4.25" width="10.5" height="9" rx="1.6" />
      <path d="M6.1 8.6h.01M9.9 8.6h.01M6.4 11h3.2" />
    </>
  ),
  others: (
    <>
      <rect x="2.75" y="2.25" width="8.25" height="9.75" rx="1.2" />
      <path d="M5 5.4h3.8M5 8h2.6" />
      <path d="M11 4.8h1.1a1.2 1.2 0 0 1 1.2 1.2v6.55a1.2 1.2 0 0 1-1.2 1.2H6a1.2 1.2 0 0 1-1.2-1.2V12" />
    </>
  ),
  published: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M5.6 8.2 7.3 9.9 10.6 6.3" />
    </>
  ),
  'all-drafts': <path d="M2.75 4.5h10.5M2.75 8h10.5M2.75 11.5h7.2" />,

  // Sidebar (judgments, copy, management)
  proposals: (
    <>
      <path d="M2.75 3.7a1.2 1.2 0 0 1 1.2-1.2h8.1a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H9.6L8 13.4 6.4 11H3.95a1.2 1.2 0 0 1-1.2-1.2V3.7Z" />
      <path d="M5.25 5.6h5.5M5.25 8h3.7" />
    </>
  ),
  ledger: (
    <>
      <rect x="2.75" y="2.25" width="10.5" height="11.5" rx="1.2" />
      <path d="M5.6 2.25v11.5M7.8 5.6h3.2M7.8 8.2h3.2M7.8 10.8h2" />
    </>
  ),
  'ui-copy': (
    <>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.2" />
      <path d="M2.25 5.8h11.5M4.8 8.4h6.4M4.8 10.8h4.2" />
    </>
  ),
  archived: (
    <>
      <rect x="2.25" y="2.75" width="11.5" height="3" rx="0.9" />
      <path d="M3.4 5.75v6.55a1.2 1.2 0 0 0 1.2 1.2h6.8a1.2 1.2 0 0 0 1.2-1.2V5.75" />
      <path d="M6.4 8.75h3.2" />
    </>
  ),
  settings: (
    <>
      <path d="M2.25 5.25h1.9M7.35 5.25h6.4" />
      <circle cx="5.75" cy="5.25" r="1.6" />
      <path d="M2.25 10.75h6.4M11.85 10.75h1.9" />
      <circle cx="10.25" cy="10.75" r="1.6" />
    </>
  ),

  // Channels & category sections
  'ch-sns': (
    <>
      <path d="M2.75 3.75a1.2 1.2 0 0 1 1.2-1.2h8.1a1.2 1.2 0 0 1 1.2 1.2v5.9a1.2 1.2 0 0 1-1.2 1.2H6.5l-2.6 2.2v-2.2h-.15a1.2 1.2 0 0 1-1.2-1.2v-5.9Z" />
      <path d="M5.2 5.7h5.6M5.2 8.1h3.8" />
    </>
  ),
  'ch-zenn': (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.4" />
      <path d="M6.1 6.1 4.5 8l1.6 1.9M9.9 6.1 11.5 8l-1.6 1.9M8.5 5.6 7.5 10.4" />
    </>
  ),
  'ch-note': (
    <>
      <path d="M4.2 2.25h5.2l2.9 2.9v7.4a1.2 1.2 0 0 1-1.2 1.2H4.2a1.2 1.2 0 0 1-1.2-1.2v-9.1a1.2 1.2 0 0 1 1.2-1.2Z" />
      <path d="M9.4 2.25v2.9h2.9M5.5 8.1h4.6M5.5 10.6h3.2" />
    </>
  ),
  'ch-site': (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5a8.2 8.2 0 0 1 0 11M8 2.5a8.2 8.2 0 0 0 0 11" />
    </>
  ),
  'ch-poetry': (
    <>
      <path d="M8 3.6c-1.15-.65-2.65-.85-5.25-.75v9.6c2.6-.1 4.1.1 5.25.85 1.15-.75 2.65-.95 5.25-.85v-9.6c-2.6-.1-4.1.1-5.25.75Z" />
      <path d="M8 3.6v9.7" />
    </>
  ),

  // Setup & editor actions
  'setup-folder': (
    <path d="M2.25 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.6h4.6a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2h-9.1a1.2 1.2 0 0 1-1.2-1.2V4.2Z" />
  ),
  'setup-agent': (
    <>
      <circle cx="11.8" cy="3.8" r="1.6" />
      <circle cx="4.2" cy="8" r="1.6" />
      <circle cx="11.8" cy="12.2" r="1.6" />
      <path d="M5.6 7.2l4.8-2.6M5.6 8.8l4.8 2.6" />
    </>
  ),
  'setup-return': (
    <path d="M12.75 4.25v3.2a2 2 0 0 1-2 2H3.5M6.1 6.85 3.5 9.45l2.6 2.6" />
  ),
  'editor-source': (
    <>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.2" />
      <path d="M8 2.75v10.5M4.3 6h1.7M4.3 8.5h1.7M10 6h1.7M10 8.5h1.7" />
    </>
  ),
  'editor-done': <path d="M3.2 8.4 6.5 11.7 12.8 4.6" />,
  'edit-pen': (
    <>
      <path d="M11.35 2.55a1.5 1.5 0 0 1 2.1 2.1L5.85 12.25l-3.1.8.8-3.1 7.8-7.4Z" />
      <path d="M9.95 3.95l2.1 2.1" />
    </>
  ),
} as const satisfies Record<string, ReactNode>;

export type BragiIconName = keyof typeof ICON_PATHS;

export const BRAGI_ICON_NAMES = Object.keys(ICON_PATHS) as readonly BragiIconName[];

export function BragiIcon({
  name,
  size = 16,
  className,
}: {
  name: BragiIconName;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      className={className ? `bragi-icon ${className}` : 'bragi-icon'}
      data-icon={name}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={BRAGI_ICON_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}
