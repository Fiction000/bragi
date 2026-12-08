export interface SelectionToolbarPositionInput {
  anchorX: number;
  anchorTop: number;
  anchorBottom: number;
  anchorStartBottom?: number;
  toolbarWidth: number;
  toolbarHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  safeTop?: number;
  headingBottom?: number | null;
  margin?: number;
  gap?: number;
}

export interface SelectionToolbarPosition {
  left: number;
  top: number;
  placement: 'above' | 'below';
  visible: boolean;
}

export function computeSelectionToolbarPosition(input: SelectionToolbarPositionInput): SelectionToolbarPosition;
