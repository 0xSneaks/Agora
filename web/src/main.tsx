// 0x Sneaky Alpha web entry point. Licensed under GPL-3.0.
import { render } from 'preact';
import { App } from './app';
import './styles.css';
import { applyTheme, storedTheme } from './core/theme';

// Pre-paint: apply the mirrored theme before first render (Settings/IndexedDB
// is the source of truth and re-applies on load via app.tsx).
applyTheme(storedTheme());

render(<App />, document.getElementById('app')!);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => undefined);
  });
}
