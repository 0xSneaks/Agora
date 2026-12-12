// Theme mode + icon set. Licensed under GPL-3.0.
import { describe, expect, it, beforeEach } from 'vitest';
import { h, render } from 'preact';
import { applyTheme, isThemeMode, resolveTheme, storedTheme, THEME_STORAGE_KEY } from '../src/core/theme';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import * as icons from '../src/ui/icons';

describe('theme mode', () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
  });

  it('defaults to follow-system (Android FOLLOW_DEVICE)', () => {
    expect(DEFAULT_SETTINGS.theme).toBe('system');
    expect(storedTheme()).toBe('system');
  });

  it('validates modes and resolves system against the OS scheme', () => {
    expect(isThemeMode('light')).toBe(true);
    expect(isThemeMode('neon')).toBe(false);
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });

  it('applyTheme sets data-theme and mirrors to localStorage for pre-paint', () => {
    applyTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(storedTheme()).toBe('dark');
    applyTheme('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(storedTheme()).toBe('light');
  });

  it('ignores a corrupt stored value', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'pink');
    expect(storedTheme()).toBe('system');
  });
});

describe('icons', () => {
  const expected = [
    'MenuIcon', 'EditIcon', 'TrashIcon', 'SettingsIcon', 'SendIcon', 'PlusIcon',
    'StopIcon', 'SearchIcon', 'PinIcon', 'CloseIcon', 'CheckIcon', 'ChevronIcon',
    'ChevronRightIcon', 'ChevronDownIcon', 'ChevronLeftIcon', 'ChevronUpIcon',
    'AttachmentIcon', 'ToolsIcon', 'WrenchIcon', 'CopyIcon', 'RefreshIcon',
  ] as const;

  it('exports the full set and each renders an aria-hidden svg', () => {
    for (const name of expected) {
      const Icon = icons[name];
      expect(typeof Icon, name).toBe('function');
      const host = document.createElement('div');
      render(h(Icon, { size: 20 }), host);
      const svg = host.querySelector('svg');
      expect(svg, name).not.toBeNull();
      expect(svg!.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(svg!.getAttribute('aria-hidden')).toBe('true');
      expect(svg!.getAttribute('width')).toBe('20');
      render(null, host);
    }
  });
});
