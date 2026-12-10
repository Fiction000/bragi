const DEFAULT_MARGIN = 8;
const DEFAULT_GAP = 6;
const HEADING_CLEARANCE = 4;

// Computes fixed viewport coordinates for `.writer-selection-tools`.
// `safeLeft` and `safeTop` are the first free pixels right of an open margin rail and under the top bar.
// `left` is the clamped horizontal center (paired with CSS `translateX(-50%)`).
// `top` is the toolbar's bottom edge when `placement === 'above'` (paired with `translateY(-100%)`),
// or its top edge when `placement === 'below'` (paired with `translateY(0)`).
export function computeSelectionToolbarPosition({
  anchorX,
  anchorTop,
  anchorBottom,
  anchorStartBottom = anchorBottom,
  toolbarWidth,
  toolbarHeight,
  viewportWidth,
  viewportHeight,
  safeTop = DEFAULT_MARGIN,
  safeLeft = DEFAULT_MARGIN,
  headingBottom = null,
  margin = DEFAULT_MARGIN,
  gap = DEFAULT_GAP,
}) {
  const maxWidth = Math.max(0, viewportWidth - margin * 2);
  const clampedWidth = Math.min(Math.max(0, toolbarWidth), maxWidth);
  const halfWidth = clampedWidth / 2;
  const minCenter = halfWidth + Math.max(margin, safeLeft);
  const maxCenter = viewportWidth - halfWidth - margin;
  const left = minCenter <= maxCenter
    ? Math.max(minCenter, Math.min(anchorX, maxCenter))
    : viewportWidth / 2;

  const minTop = Math.max(margin, safeTop);
  const visibleTop = Math.max(0, safeTop);
  if (anchorBottom <= visibleTop || anchorTop >= viewportHeight) {
    return { left, top: minTop, placement: 'below', visible: false };
  }

  const maxBottom = Math.max(minTop + toolbarHeight, viewportHeight - margin);

  const aboveBottom = anchorTop - gap;
  const aboveTop = aboveBottom - toolbarHeight;
  const hitsTop = aboveTop < minTop;
  const hitsHeading = headingBottom != null && aboveTop < headingBottom + HEADING_CLEARANCE;

  const belowTop = Math.max(minTop, anchorBottom + gap);
  const belowFits = belowTop + toolbarHeight <= maxBottom;

  if (!hitsTop && !hitsHeading && aboveBottom <= maxBottom) {
    return { left, top: aboveBottom, placement: 'above', visible: true };
  }

  if (belowFits) {
    return { left, top: belowTop, placement: 'below', visible: true };
  }

  const startBelowTop = Math.max(minTop, anchorStartBottom + gap);
  if (startBelowTop + toolbarHeight <= maxBottom) {
    return { left, top: startBelowTop, placement: 'below', visible: true };
  }

  if (!hitsTop && aboveBottom <= maxBottom) {
    return { left, top: aboveBottom, placement: 'above', visible: true };
  }

  const clampedTop = Math.max(minTop, Math.min(belowTop, maxBottom - toolbarHeight));
  return { left, top: clampedTop, placement: 'below', visible: true };
}
