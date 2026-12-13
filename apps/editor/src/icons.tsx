// Unified Plan A letterpress stroke icons (16x16 viewBox, 1.25px stroke, currentColor only).
// Designed as a single typed registry so PR 2 can extend the remaining sidebar, editor, and ledger icons here.
import type { ReactNode } from 'react';

export const BRAGI_ICON_STROKE = 1.25;

export const ICON_PATHS = {
  agent: (
    <>
      <path d="M8 2.25v2" />
      <rect x="2.75" y="4.25" width="10.5" height="9" rx="1.6" />
      <path d="M6.1 8.6h.01M9.9 8.6h.01M6.4 11h3.2" />
    </>
  ),
  'edit-pen': (
    <>
      <path d="M11.35 2.55a1.5 1.5 0 0 1 2.1 2.1L5.85 12.25l-3.1.8.8-3.1 7.8-7.4Z" />
      <path d="M9.95 3.95l2.1 2.1" />
    </>
  ),
  ledger: (
    <>
      <rect x="2.75" y="2.25" width="10.5" height="11.5" rx="1.2" />
      <path d="M5.6 2.25v11.5M7.8 5.6h3.2M7.8 8.2h3.2M7.8 10.8h2" />
    </>
  ),
  check: <path d="M3.2 8.4 6.5 11.7 12.8 4.6" />,
  'ui-copy': (
    <>
      <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.2" />
      <path d="M2.25 5.8h11.5M4.8 8.4h6.4M4.8 10.8h4.2" />
    </>
  ),
  'setup-agent': (
    <>
      <circle cx="11.8" cy="3.8" r="1.6" />
      <circle cx="4.2" cy="8" r="1.6" />
      <circle cx="11.8" cy="12.2" r="1.6" />
      <path d="M5.6 7.2l4.8-2.6M5.6 8.8l4.8 2.6" />
    </>
  ),
  'setup-folder': (
    <path d="M2.25 4.2a1.2 1.2 0 0 1 1.2-1.2h3.1l1.4 1.6h4.6a1.2 1.2 0 0 1 1.2 1.2v6a1.2 1.2 0 0 1-1.2 1.2h-9.1a1.2 1.2 0 0 1-1.2-1.2V4.2Z" />
  ),
  'setup-return': (
    <path d="M12.75 4.25v3.2a2 2 0 0 1-2 2H3.5M6.1 6.85 3.5 9.45l2.6 2.6" />
  ),
  'ch-sns': (
    <>
      <path d="M2.75 3.75a1.2 1.2 0 0 1 1.2-1.2h8.1a1.2 1.2 0 0 1 1.2 1.2v5.9a1.2 1.2 0 0 1-1.2 1.2H6.5l-2.6 2.2v-2.2h-.15a1.2 1.2 0 0 1-1.2-1.2v-5.9Z" />
      <path d="M5.2 5.7h5.6M5.2 8.1h3.8" />
    </>
  ),
  'ch-site': (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5a8.2 8.2 0 0 1 0 11M8 2.5a8.2 8.2 0 0 0 0 11" />
    </>
  ),
} as const satisfies Record<string, ReactNode>;

export type BragiIconName = keyof typeof ICON_PATHS;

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
