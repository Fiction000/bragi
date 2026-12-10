import type { KeyboardEvent } from 'react';

// A radiogroup or a tablist is one tab stop: the chosen item takes Tab, and the arrow keys, Home and End choose another
// and move focus with the choice. With nothing chosen, the first item is the tab stop.
export function roving<T>(values: readonly T[], current: T, choose: (value: T) => void, disabled = false) {
  const at = values.indexOf(current);
  return {
    tabIndex: (value: T) => (value === current || (at < 0 && value === values[0]) ? 0 : -1),
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      // ⌥, ⌃ and ⌘ with an arrow belong to the browser and the system (word jumps, history), not to the choice.
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if ((!step && e.key !== 'Home' && e.key !== 'End') || disabled || !values.length) return;
      e.preventDefault();
      const group = e.currentTarget;
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? values.length - 1 : (Math.max(at, 0) + step + values.length) % values.length;
      choose(values[next]);
      requestAnimationFrame(() => group.querySelector<HTMLElement>('[aria-checked="true"], [aria-selected="true"]')?.focus());
    },
  };
}
