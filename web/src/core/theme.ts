// Theme mode (Android: ThemeMode LIGHT / DARK / FOLLOW_DEVICE). Licensed under GPL-3.0.
// The mode lives in Settings (IndexedDB); a localStorage mirror lets main.tsx
// apply it before first paint. CSS does the rest: styles.css keys the neutral
// Material palette off [data-theme] plus prefers-color-scheme for "system".

export type ThemeMode = 'light' | 'dark' | 'system';

export const THEME_STORAGE_KEY = 'agora.theme';
export const DEFAULT_THEME: ThemeMode = 'system';

/** Page background per resolved scheme; keep in sync with --bg in styles.css. */
const THEME_COLOR: Record<'light' | 'dark', string> = { light: '#fafafa', dark: '#121214' };

export function isThemeMode(v: unknown): v is ThemeMode {
  return v === 'light' || v === 'dark' || v === 'system';
}

export function resolveTheme(mode: ThemeMode, systemDark: boolean): 'light' | 'dark' {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
}

/** Pre-paint mirror read; anything unrecognized falls back to follow-system. */
export function storedTheme(): ThemeMode {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeMode(v) ? v : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

let current: ThemeMode = DEFAULT_THEME;
let listening = false;

/** Sets data-theme on <html>, mirrors to localStorage, syncs the theme-color meta. */
export function applyTheme(mode: ThemeMode): void {
  current = isThemeMode(mode) ? mode : DEFAULT_THEME;
  document.documentElement.dataset.theme = current;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, current);
  } catch {
    // Private mode etc.: theme still applies for this session.
  }
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLOR[resolveTheme(current, !!mq?.matches)];
  if (mq && !listening) {
    listening = true;
    mq.addEventListener?.('change', () => applyTheme(current));
  }
}
