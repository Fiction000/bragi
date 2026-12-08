export type ImeKeyEventLike = {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
};

export function isImeComposing(event: ImeKeyEventLike | null | undefined): boolean;
