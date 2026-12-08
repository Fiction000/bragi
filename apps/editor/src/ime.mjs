/**
 * Whether a keyboard event belongs to an active IME composition (including WebKit's keyCode 229 on commit).
 * Accepts both React SyntheticEvent wrappers and native DOM KeyboardEvents.
 */
export function isImeComposing(event) {
  if (!event) return false;
  const native = event.nativeEvent;
  return Boolean(
    event.isComposing ||
    native?.isComposing ||
    event.keyCode === 229 ||
    native?.keyCode === 229,
  );
}
