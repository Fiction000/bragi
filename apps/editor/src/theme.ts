// The writer's appearance: follow the system, or stay light or dark. The choice lives in localStorage and on <html data-theme>;
// "system" has no attribute, so tokens.css lets the OS decide. index.html applies the saved value before the first paint.
export type ThemeMode = 'system' | 'light' | 'dark';
export const THEME_MODES: readonly ThemeMode[] = ['system', 'light', 'dark'];
export const THEME_STORAGE_KEY = 'bragi.theme';

type Desktop = { setThemeSource?: (mode: ThemeMode) => Promise<boolean> };

export const isThemeMode = (value: unknown): value is ThemeMode => THEME_MODES.includes(value as ThemeMode);

export function getTheme(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(stored) ? stored : 'system';
  } catch { return 'system'; }
}

// Sets the attribute and, in the desktop app, nativeTheme.themeSource, so the title bar, traffic lights and native menus match.
export function applyTheme(mode: ThemeMode): void {
  const dataset = document.documentElement.dataset;
  if (mode === 'system') delete dataset.theme;
  else dataset.theme = mode;
  const bridge = (window as unknown as { bragiDesktop?: Desktop }).bragiDesktop;
  void Promise.resolve(bridge?.setThemeSource?.(mode)).catch(() => { /* the page already changed; the native frame follows next launch */ });
}

export function setTheme(mode: ThemeMode): void {
  try { localStorage.setItem(THEME_STORAGE_KEY, mode); } catch { /* the choice then lasts for this page only */ }
  applyTheme(mode);
}
