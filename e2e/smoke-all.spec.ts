import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  captureVibeScoutScreenshot,
  openPresetPage,
} from './helpers/minibook';

test.describe('@library Library Shelf & Book Info', () => {
  test('renders desktop & mobile shelves with dynamic search, book info sheet, and zero overflow/errors', async ({
    browser,
    baseURL,
  }) => {
    const desktop = await openPresetPage(browser, 'desktop', '/', baseURL, 'light');
    try {
      await expect(desktop.page.getByRole('heading', { name: 'Library' })).toBeVisible();
      const firstCover = desktop.page.locator('.mb-cover-item[role="button"]').first();
      await expect(firstCover).toBeVisible();
      // Default 3-book shelf fits on 1 screen -> search box stays hidden
      await expect(desktop.page.getByRole('searchbox')).toHaveCount(0);

      await assertNoHorizontalOverflow(desktop.page, 'library desktop light');
      await captureVibeScoutScreenshot(desktop.page, '01-library-desktop');

      // Right-click opens Book Info sheet; Escape dismisses cleanly
      await firstCover.click({ button: 'right' });
      await expect(desktop.page.getByTestId('sheet-backdrop')).toBeVisible();
      await assertNoHorizontalOverflow(desktop.page, 'library book-info sheet');
      await desktop.page.keyboard.press('Escape');
      await expect(desktop.page.getByTestId('sheet-backdrop')).toHaveCount(0);

      desktop.errors.assertZeroErrors('library desktop');
    } finally {
      await desktop.context.close();
    }

    // Large shelf reveals search input & filters deterministically on mobile
    const mobile = await openPresetPage(browser, 'mobile', '/?extraBooks=24', baseURL, 'dark');
    try {
      const search = mobile.page.getByRole('searchbox');
      await expect(search).toBeVisible();
      await search.fill('Tale of Two Cities');
      await expect(mobile.page.locator('.mb-cover-item[role="button"]')).toHaveCount(1);
      await assertNoHorizontalOverflow(mobile.page, 'library mobile search dark');
      mobile.errors.assertZeroErrors('library mobile');
    } finally {
      await mobile.context.close();
    }
  });
});

test.describe('@reader @appearance-and-themes Reader Light & Dark Themes and Contents', () => {
  test('renders Reader in Light and Dark palettes, opens Contents/Search, and captures settled screenshots', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(
      browser,
      'desktop',
      '/?book=b_dickens&theme=calm&appearance=light',
      baseURL,
      'light',
    );
    try {
      await expect(page.getByTestId('reader-screen')).toBeVisible();
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const f = document.querySelector<HTMLIFrameElement>(
              'iframe.mb-reader-frame[data-frame-role="active"]',
            );
            return f?.contentDocument?.body?.textContent?.includes('best of times') ?? false;
          }),
        )
        .toBe(true);

      await expect(page.locator('html')).toHaveAttribute('data-theme', 'calm');
      await expect(page.locator('html')).toHaveAttribute('data-appearance', 'light');
      await assertNoHorizontalOverflow(page, 'reader calm light');
      await captureVibeScoutScreenshot(page, '02-reader-light');

      // Open Appearance via keyboard shortcut and switch to Dark theme
      await page.keyboard.press('a');
      const appearanceDialog = page.getByRole('dialog', { name: 'Appearance' });
      await expect(appearanceDialog).toBeVisible();
      await appearanceDialog.getByRole('tab', { name: 'Dark' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark');
      await assertNoHorizontalOverflow(page, 'reader appearance dark');
      await page.keyboard.press('Escape');
      await expect(appearanceDialog).toHaveCount(0);

      await assertNoHorizontalOverflow(page, 'reader calm dark');
      await captureVibeScoutScreenshot(page, '03-reader-dark');

      // Open Contents & Search sheet via shortcut ('t')
      await page.keyboard.press('t');
      const contentsDialog = page.getByRole('dialog', { name: 'Contents' });
      await expect(contentsDialog).toBeVisible();
      await contentsDialog.getByRole('tab', { name: 'Search' }).click();
      const searchInput = contentsDialog.getByRole('searchbox');
      await expect(searchInput).toBeVisible();
      await searchInput.fill('best of times');
      await expect(contentsDialog.locator('.mb-list-row').first()).toBeVisible();
      await assertNoHorizontalOverflow(page, 'reader contents search');

      // IME composition guard: Escape during composition must NOT blur search input or close sheet
      await searchInput.focus();
      const stillFocusedDuringIme = await searchInput.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'zh' }));
        const ev = new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        });
        el.dispatchEvent(ev);
        const focused1 = document.activeElement === el && !ev.defaultPrevented;
        const ev2 = new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        });
        el.dispatchEvent(ev2);
        const focused2 = document.activeElement === el && !ev2.defaultPrevented;
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
        return focused1 && focused2;
      });
      expect(stillFocusedDuringIme).toBe(true);
      await expect(contentsDialog).toBeVisible();

      // After composition ends, first Escape blurs search input; second Escape closes Contents sheet
      await page.keyboard.press('Escape');
      expect(await searchInput.evaluate((el) => document.activeElement === el)).toBe(false);
      await expect(contentsDialog).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(contentsDialog).toHaveCount(0);

      errors.assertZeroErrors('reader light/dark & contents');
    } finally {
      await context.close();
    }
  });
});

test.describe('@read-aloud Read Aloud Bar & Guided 3-Tab VoiceSheet', () => {
  test('opens ReadAloudBar and switches across System, On-Device Kokoro, and Server TTS tabs', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(
      browser,
      'desktop',
      '/?book=b_dickens&theme=original&appearance=light&kokoroState=ready',
      baseURL,
      'light',
    );
    try {
      await expect(page.getByTestId('reader-screen')).toBeVisible();
      await expect
        .poll(async () =>
          page.evaluate(() => {
            const f = document.querySelector<HTMLIFrameElement>(
              'iframe.mb-reader-frame[data-frame-role="active"]',
            );
            return f?.contentDocument?.body?.textContent?.includes('best of times') ?? false;
          }),
        )
        .toBe(true);

      // Start Read Aloud via 'r' shortcut
      await page.keyboard.press('r');
      const voiceBtn = page.getByTestId('tts-bar-voice-btn');
      await expect(voiceBtn).toBeVisible();
      await assertNoHorizontalOverflow(page, 'read-aloud bar');

      // Open guided 3-tab VoiceSheet
      await voiceBtn.click();
      const catTabs = page.getByTestId('tts-category-tabs');
      await expect(catTabs).toBeVisible();
      await expect(page.getByTestId('tts-guide-system')).toBeVisible();

      // Switch to On-Device (Kokoro) tab
      const tabs = catTabs.getByRole('tab');
      await expect(tabs).toHaveCount(3);
      await tabs.nth(1).click();
      await expect(page.getByTestId('tts-guide-on-device')).toBeVisible();
      await expect(page.getByTestId('kokoro-model-card')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'read-aloud on-device tab');

      // VoiceSheet must float cleanly above ReadAloudBar on desktop with zero overlap
      const voiceLayout = await page.evaluate(() => {
        const sheet = document.querySelector<HTMLElement>('.mb-voice-sheet');
        const bar = document.querySelector<HTMLElement>('.mb-tts-bar');
        const scroll = sheet?.querySelector<HTMLElement>('.mb-paged-scroll');
        if (!sheet || !bar || !scroll) return null;
        const sRect = sheet.getBoundingClientRect();
        const bRect = bar.getBoundingClientRect();
        scroll.scrollTop = scroll.scrollHeight;
        const lastItem = scroll.querySelector<HTMLElement>('.mb-voice-tab-item:last-child');
        const lastRect = lastItem?.getBoundingClientRect();
        const scrollRect = scroll.getBoundingClientRect();
        scroll.scrollTop = 0;
        return {
          sheetBottom: sRect.bottom,
          barTop: bRect.top,
          lastBottom: lastRect?.bottom ?? 0,
          scrollBottom: scrollRect.bottom,
        };
      });
      expect(voiceLayout).not.toBeNull();
      expect(voiceLayout!.sheetBottom).toBeLessThanOrEqual(voiceLayout!.barTop - 4);
      expect(voiceLayout!.lastBottom).toBeLessThanOrEqual(voiceLayout!.scrollBottom + 1);
      await captureVibeScoutScreenshot(page, '04-read-aloud-voice-sheet');

      // Switch to Server tab and verify sub-tabs render cleanly
      await tabs.nth(2).click();
      await expect(page.getByTestId('tts-guide-server')).toBeVisible();
      await expect(page.getByTestId('tts-server-subtabs')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'read-aloud server tab');

      await page.keyboard.press('Escape');
      errors.assertZeroErrors('read-aloud voice sheet');
    } finally {
      await context.close();
    }

    // Mobile narrow viewport: VoiceSheet renders cleanly in Dark mode without overflow or errors
    const mobile = await openPresetPage(
      browser,
      'mobile',
      '/?book=b_dickens&theme=original&appearance=dark&kokoroState=ready',
      baseURL,
      'dark',
    );
    try {
      await expect(mobile.page.getByTestId('reader-screen')).toBeVisible();
      await mobile.page.keyboard.press('r');
      await mobile.page.getByTestId('tts-bar-voice-btn').click();
      const tabs = mobile.page.getByTestId('tts-category-tabs').getByRole('tab');
      await tabs.nth(1).click();
      await expect(mobile.page.getByTestId('kokoro-model-card')).toBeVisible();
      await assertNoHorizontalOverflow(mobile.page, 'read-aloud mobile dark');
      await mobile.page.keyboard.press('Escape');
      mobile.errors.assertZeroErrors('read-aloud mobile dark');
    } finally {
      await mobile.context.close();
    }
  });
});

test.describe('@settings-and-feedback Settings & Feedback UI', () => {
  test('renders Settings in Light & Dark modes, opens Agent Feedback dialog, and has zero overflow/errors', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors } = await openPresetPage(
      browser,
      'desktop',
      '/?platform=desktop',
      baseURL,
      'light',
    );
    try {
      await page.getByRole('button', { name: 'Settings' }).click();
      await expect(page.getByTestId('settings-screen')).toBeVisible();
      await expect(page.getByTestId('open-agent-feedback-btn')).toBeVisible();

      // Storage Clear button must have explicit destructive button affordance (color + border + fill)
      const clearBtn = page.getByTestId('settings-clear-cache-btn');
      await expect(clearBtn).toBeVisible();
      const lightClearStyle = await clearBtn.evaluate((el) => {
        const cs = getComputedStyle(el);
        const rowCs = getComputedStyle(el.closest('[data-setting-row="storage"]')!);
        return {
          color: cs.color,
          rowColor: rowCs.color,
          bg: cs.backgroundColor,
          borderWidth: parseFloat(cs.borderTopWidth),
        };
      });
      expect(lightClearStyle.color).not.toBe(lightClearStyle.rowColor);
      expect(lightClearStyle.bg).not.toBe('rgba(0, 0, 0, 0)');
      expect(lightClearStyle.borderWidth).toBeGreaterThanOrEqual(1);

      await assertNoHorizontalOverflow(page, 'settings desktop light');
      await captureVibeScoutScreenshot(page, '05-settings-desktop');

      // Open & dismiss Agent Feedback sheet cleanly
      await page.getByTestId('open-agent-feedback-btn').click();
      await expect(page.getByTestId('agent-feedback-dialog')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'settings feedback dialog');
      await page.getByTestId('cancel-agent-feedback-btn').click();
      await expect(page.getByTestId('agent-feedback-dialog')).toHaveCount(0);

      // Verify Dark colorScheme parity on Settings (including Clear button affordance)
      await page.emulateMedia({ colorScheme: 'dark' });
      const darkClearStyle = await clearBtn.evaluate((el) => {
        const cs = getComputedStyle(el);
        const rowCs = getComputedStyle(el.closest('[data-setting-row="storage"]')!);
        return {
          color: cs.color,
          rowColor: rowCs.color,
          bg: cs.backgroundColor,
        };
      });
      expect(darkClearStyle.color).not.toBe(darkClearStyle.rowColor);
      expect(darkClearStyle.bg).not.toBe('rgba(0, 0, 0, 0)');
      await assertNoHorizontalOverflow(page, 'settings desktop dark');

      // Clicking Clear empties cache and hides button cleanly
      await clearBtn.click();
      await expect(clearBtn).toHaveCount(0);

      errors.assertZeroErrors('settings & feedback');
    } finally {
      await context.close();
    }
  });
});
