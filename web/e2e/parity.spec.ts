import { expect, test } from '@playwright/test';
import { assistants, onboardWithMock, sendMessage } from './helpers';

test('medium parity: fork/share/delete actions, prompts, tools toggles, settings sections', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { get: () => true }));
  await onboardWithMock(page);
  await sendMessage(page, 'parity check');
  await expect(assistants(page).first()).toHaveAttribute('data-status', 'done');
  await expect(page.getByTestId('fork').first()).toBeVisible();
  await expect(page.getByTestId('share-msg').first()).toBeVisible();
  await expect(page.getByTestId('delete-msg').first()).toBeVisible();

  await page.getByTestId('tools').click();
  await expect(page.getByTestId('tool-rag')).toBeVisible();
  await expect(page.getByTestId('tool-imagegen')).toBeVisible();
  await expect(page.getByTestId('conv-prompt')).toBeVisible();
  await page.getByTestId('conv-prompt').selectOption('builtin-concise');

  await page.mouse.click(380, 60);
  await page.getByTestId('open-drawer').click();
  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('prompts-section')).toBeVisible();
  await expect(page.getByTestId('skills-section')).toBeVisible();
  await expect(page.getByTestId('library-tools')).toBeVisible();
  await page.getByTestId('language-select').selectOption('es');
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('conv-title')).toBeVisible();
});
