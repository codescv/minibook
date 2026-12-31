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

      // Right-click opens Book Info sheet; rapid double-click on confirm-remove invokes remove once & handles errors
      await firstCover.click({ button: 'right' });
      await expect(desktop.page.getByTestId('sheet-backdrop')).toBeVisible();
      await assertNoHorizontalOverflow(desktop.page, 'library book-info sheet');

      await desktop.page.getByTestId('book-info-remove-btn').click();
      const confirmRemoveBtn = desktop.page.getByTestId('book-info-remove-confirm-btn');
      await expect(confirmRemoveBtn).toBeVisible();

      // Intercept host.library.remove: first attempt fails, verifying single-call lock + notice + recovery
      await desktop.page.evaluate(() => {
        const w = window as Window & {
          __minibookTestHarness?: {
            host: { library: { remove: (id: string) => Promise<void> } };
          };
          __removeCallCount?: number;
          __settleRemove?: (ok: boolean) => void;
        };
        const lib = w.__minibookTestHarness?.host.library;
        if (!lib) return;
        const origRemove = lib.remove.bind(lib);
        w.__removeCallCount = 0;
        lib.remove = (id: string) => {
          w.__removeCallCount = (w.__removeCallCount ?? 0) + 1;
          return new Promise<void>((resolve, reject) => {
            w.__settleRemove = (ok: boolean) => {
              if (ok) void origRemove(id).then(resolve, reject);
              else reject(new Error('Disk busy'));
            };
          });
        };
      });

      await confirmRemoveBtn.evaluate((btn) => {
        (btn as HTMLButtonElement).click();
        (btn as HTMLButtonElement).click();
      });
      await expect(confirmRemoveBtn).toBeDisabled();
      expect(
        await desktop.page.evaluate(
          () => (window as Window & { __removeCallCount?: number }).__removeCallCount ?? 0,
        ),
      ).toBe(1);

      await desktop.page.evaluate(() => {
        (window as Window & { __settleRemove?: (ok: boolean) => void }).__settleRemove?.(false);
      });
      await expect(desktop.page.locator('.mb-notice-banner')).toContainText(
        'Could not remove this book',
      );
      await expect(confirmRemoveBtn).toBeEnabled();

      // Dismiss notice & Book Info cleanly with Escape
      await desktop.page.getByRole('button', { name: 'Dismiss notice' }).click();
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

      // Selection Copy: falls back to execCommand when clipboard API is denied, shows notice, and preserves selection if both fail
      const selectFirstSentence = async (): Promise<void> => {
        await page.evaluate(() => {
          const f = document.querySelector<HTMLIFrameElement>(
            'iframe.mb-reader-frame[data-frame-role="active"]',
          );
          const fDoc = f?.contentDocument;
          const p = fDoc?.querySelector('p');
          if (!fDoc || !p?.firstChild) return;
          const range = fDoc.createRange();
          range.setStart(p.firstChild, 0);
          range.setEnd(p.firstChild, Math.min(20, p.firstChild.textContent?.length ?? 0));
          const sel = fDoc.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          fDoc.dispatchEvent(new Event('selectionchange'));
        });
      };

      // Case 1: navigator.clipboard.writeText denied + execCommand fails -> failure reason shown, selection preserved
      await page.evaluate(() => {
        const w = window as Window & {
          __execCopyCalls?: number;
          __origExecCommand?: typeof document.execCommand;
        };
        w.__origExecCommand = document.execCommand.bind(document);
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: () =>
              Promise.reject(new DOMException('Write permission denied', 'NotAllowedError')),
          },
        });
        w.__execCopyCalls = 0;
        document.execCommand = (cmd: string) => {
          if (cmd === 'copy') {
            w.__execCopyCalls = (w.__execCopyCalls ?? 0) + 1;
          }
          return false;
        };
      });

      await selectFirstSentence();
      await expect(page.getByTestId('reader-selection-bar')).toBeVisible();
      await page.getByTestId('reader-selection-copy-btn').click();
      await expect(page.locator('.mb-notice-banner')).toContainText('clipboard permission was denied');
      await expect(page.getByTestId('reader-selection-bar')).toBeVisible();
      expect(
        await page.evaluate(
          () => (window as Window & { __execCopyCalls?: number }).__execCopyCalls ?? 0,
        ),
      ).toBe(1);

      // Case 2: navigator.clipboard.writeText denied + real Chromium execCommand('copy') fallback succeeds -> copies, clears selection, shows notice
      await page.evaluate(() => {
        const w = window as Window & {
          __execCopyCalls?: number;
          __origExecCommand?: typeof document.execCommand;
        };
        const orig = w.__origExecCommand!;
        document.execCommand = (cmd: string, showUI?: boolean, value?: string) => {
          if (cmd === 'copy') {
            w.__execCopyCalls = (w.__execCopyCalls ?? 0) + 1;
          }
          return orig(cmd, showUI, value);
        };
      });
      await page.getByTestId('reader-selection-copy-btn').click();
      await expect(page.locator('.mb-notice-banner')).toContainText('Copied to clipboard');
      await expect(page.getByTestId('reader-selection-bar')).toHaveCount(0);
      expect(
        await page.evaluate(
          () => (window as Window & { __execCopyCalls?: number }).__execCopyCalls ?? 0,
        ),
      ).toBe(2);
      await assertNoHorizontalOverflow(page, 'reader selection copy notice');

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

      // Switch to Server tab and verify sub-tabs, bordered action hierarchy, double-click lock, and stale-request invalidation
      await tabs.nth(2).click();
      await expect(page.getByTestId('tts-guide-server')).toBeVisible();
      await expect(page.getByTestId('tts-server-subtabs')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'read-aloud server tab');

      const qwenUrlInput = page.getByTestId('qwen-url-input');
      const qwenTestBtn = page.getByTestId('qwen-test-btn');
      const qwenSaveBtn = page.getByTestId('qwen-save-btn');
      await qwenUrlInput.fill('http://127.0.0.1:8000');
      await qwenSaveBtn.click();
      const qwenClearBtn = page.getByTestId('qwen-clear-btn');
      await expect(qwenClearBtn).toBeVisible();
      await qwenTestBtn.scrollIntoViewIfNeeded();

      // Secondary Test connection & destructive Clear buttons must have explicit borders & fills matching Settings hierarchy
      const serverActionStyles = await page.evaluate(() => {
        const testEl = document.querySelector<HTMLElement>('[data-testid="qwen-test-btn"]');
        const clearEl = document.querySelector<HTMLElement>('[data-testid="qwen-clear-btn"]');
        const rowEl = clearEl?.closest<HTMLElement>('.mb-sheet-row');
        if (!testEl || !clearEl || !rowEl) return null;
        const testCs = getComputedStyle(testEl);
        const clearCs = getComputedStyle(clearEl);
        const rowCs = getComputedStyle(rowEl);
        return {
          testBg: testCs.backgroundColor,
          testBorder: parseFloat(testCs.borderTopWidth),
          clearBg: clearCs.backgroundColor,
          clearBorder: parseFloat(clearCs.borderTopWidth),
          clearColor: clearCs.color,
          rowColor: rowCs.color,
        };
      });
      expect(serverActionStyles).not.toBeNull();
      expect(serverActionStyles!.testBg).not.toBe('rgba(0, 0, 0, 0)');
      expect(serverActionStyles!.testBorder).toBeGreaterThanOrEqual(1);
      expect(serverActionStyles!.clearBg).not.toBe('rgba(0, 0, 0, 0)');
      expect(serverActionStyles!.clearBorder).toBeGreaterThanOrEqual(1);
      expect(serverActionStyles!.clearColor).not.toBe(serverActionStyles!.rowColor);
      await captureVibeScoutScreenshot(page, '04b-read-aloud-server-actions-light');

      // Intercept host.speech.synthesize: verify same-frame double-click lock & stale error never overwrites newer success
      await page.evaluate(() => {
        const w = window as Window & {
          __minibookTestHarness?: {
            host: {
              speech: {
                synthesize: (req: unknown, signal?: AbortSignal) => Promise<unknown>;
              };
            };
          };
          __qwenProbes?: Array<{
            baseUrl?: string;
            aborted: boolean;
            resolve: (v: unknown) => void;
            reject: (err: Error) => void;
          }>;
        };
        const speech = w.__minibookTestHarness?.host.speech;
        if (!speech) return;
        w.__qwenProbes = [];
        speech.synthesize = (req: unknown, signal?: AbortSignal) =>
          new Promise((resolve, reject) => {
            const entry = {
              baseUrl: (req as { baseUrl?: string }).baseUrl,
              aborted: Boolean(signal?.aborted),
              resolve,
              reject,
            };
            signal?.addEventListener('abort', () => {
              entry.aborted = true;
            });
            w.__qwenProbes!.push(entry);
          });
      });

      await qwenUrlInput.fill('http://10.255.255.1:8000');
      await qwenTestBtn.evaluate((btn) => {
        (btn as HTMLButtonElement).click();
        (btn as HTMLButtonElement).click();
      });
      await expect(qwenTestBtn).toBeDisabled();
      await expect(qwenTestBtn).toHaveAttribute('aria-busy', 'true');
      await expect(page.getByTestId('qwen-test-status')).toContainText('Testing');
      expect(
        await page.evaluate(
          () => (window as Window & { __qwenProbes?: unknown[] }).__qwenProbes?.length ?? 0,
        ),
      ).toBe(1);

      // Edit to valid URL while stale probe #0 is still in flight -> aborts #0, unlocks Test button immediately
      await qwenUrlInput.fill('http://127.0.0.1:8000');
      await expect(qwenTestBtn).toBeEnabled();
      expect(
        await page.evaluate(
          () =>
            (window as Window & { __qwenProbes?: Array<{ aborted: boolean }> }).__qwenProbes?.[0]
              ?.aborted ?? false,
        ),
      ).toBe(true);

      await qwenTestBtn.click();
      await expect(qwenTestBtn).toBeDisabled();
      expect(
        await page.evaluate(
          () => (window as Window & { __qwenProbes?: unknown[] }).__qwenProbes?.length ?? 0,
        ),
      ).toBe(2);

      // Resolve newer probe #1 -> shows OK
      await page.evaluate(() => {
        const probes = (
          window as Window & {
            __qwenProbes?: Array<{ resolve: (v: unknown) => void; reject: (err: Error) => void }>;
          }
        ).__qwenProbes;
        probes?.[1]?.resolve({
          audio: new Uint8Array([1, 2, 3]),
          mimeType: 'audio/wav',
          marks: [],
          synthMs: 300,
          durationMs: 1000,
        });
      });
      await expect(page.getByTestId('qwen-test-status')).toContainText('OK · 0.3 s for 1.0 s');
      await expect(qwenTestBtn).toBeEnabled();

      // Reject stale probe #0 later -> must NOT overwrite the newer OK result
      await page.evaluate(() => {
        const probes = (
          window as Window & {
            __qwenProbes?: Array<{ reject: (err: Error) => void }>;
          }
        ).__qwenProbes;
        probes?.[0]?.reject(new Error('ETIMEDOUT'));
      });
      await expect(page.getByTestId('qwen-test-status')).toContainText('OK · 0.3 s for 1.0 s');

      // Also verify OpenAI sub-tab Clear button has matching bordered danger styling
      await page.getByTestId('tts-server-subtabs').getByRole('tab', { name: 'OpenAI API' }).click();
      await page.getByTestId('openai-save-btn').click();
      const openaiClearBtn = page.getByTestId('openai-clear-btn');
      await expect(openaiClearBtn).toBeVisible();
      const openaiClearStyle = await openaiClearBtn.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { bg: cs.backgroundColor, border: parseFloat(cs.borderTopWidth) };
      });
      expect(openaiClearStyle.bg).not.toBe('rgba(0, 0, 0, 0)');
      expect(openaiClearStyle.border).toBeGreaterThanOrEqual(1);
      await assertNoHorizontalOverflow(page, 'read-aloud server openai tab');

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

      // Also verify Server tab with all 3 action buttons (Test / Save & Use / Clear) on 393px Dark mobile
      await tabs.nth(2).click();
      await mobile.page.getByTestId('qwen-save-btn').click();
      await expect(mobile.page.getByTestId('qwen-clear-btn')).toBeVisible();
      await mobile.page.getByTestId('qwen-test-btn').scrollIntoViewIfNeeded();
      const darkMobileBtnStyles = await mobile.page.evaluate(() => {
        const testEl = document.querySelector<HTMLElement>('[data-testid="qwen-test-btn"]');
        const clearEl = document.querySelector<HTMLElement>('[data-testid="qwen-clear-btn"]');
        if (!testEl || !clearEl) return null;
        return {
          testBg: getComputedStyle(testEl).backgroundColor,
          testBorder: parseFloat(getComputedStyle(testEl).borderTopWidth),
          clearBg: getComputedStyle(clearEl).backgroundColor,
          clearBorder: parseFloat(getComputedStyle(clearEl).borderTopWidth),
        };
      });
      expect(darkMobileBtnStyles).not.toBeNull();
      expect(darkMobileBtnStyles!.testBg).not.toBe('rgba(0, 0, 0, 0)');
      expect(darkMobileBtnStyles!.testBorder).toBeGreaterThanOrEqual(1);
      expect(darkMobileBtnStyles!.clearBg).not.toBe('rgba(0, 0, 0, 0)');
      expect(darkMobileBtnStyles!.clearBorder).toBeGreaterThanOrEqual(1);
      await assertNoHorizontalOverflow(mobile.page, 'read-aloud mobile server dark');
      await captureVibeScoutScreenshot(mobile.page, '04c-read-aloud-server-mobile-dark');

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

      // Intercept host.speech.clearCache: verify same-frame double-click lock, failure notice (zero unhandled rejection), and retry success
      await page.evaluate(() => {
        const w = window as Window & {
          __minibookTestHarness?: {
            host: { speech: { clearCache: () => Promise<void> } };
          };
          __clearCacheCalls?: number;
          __settleClearCache?: (ok: boolean) => void;
        };
        const speech = w.__minibookTestHarness?.host.speech;
        if (!speech) return;
        const origClear = speech.clearCache.bind(speech);
        w.__clearCacheCalls = 0;
        speech.clearCache = () => {
          w.__clearCacheCalls = (w.__clearCacheCalls ?? 0) + 1;
          return new Promise<void>((resolve, reject) => {
            w.__settleClearCache = (ok: boolean) => {
              if (ok) void origClear().then(resolve, reject);
              else reject(new Error('Cache lock busy'));
            };
          });
        };
      });

      await clearBtn.evaluate((btn) => {
        (btn as HTMLButtonElement).click();
        (btn as HTMLButtonElement).click();
      });
      await expect(clearBtn).toBeDisabled();
      await expect(clearBtn).toHaveAttribute('aria-busy', 'true');
      expect(
        await page.evaluate(
          () => (window as Window & { __clearCacheCalls?: number }).__clearCacheCalls ?? 0,
        ),
      ).toBe(1);

      await page.evaluate(() => {
        (window as Window & { __settleClearCache?: (ok: boolean) => void }).__settleClearCache?.(
          false,
        );
      });
      await expect(page.locator('.mb-notice-banner')).toContainText('Could not clear cache');
      await expect(clearBtn).toBeEnabled();
      await page.getByRole('button', { name: 'Dismiss notice' }).click();

      // Retry succeeds, empties cache, and hides button cleanly
      await clearBtn.click();
      await page.evaluate(() => {
        (window as Window & { __settleClearCache?: (ok: boolean) => void }).__settleClearCache?.(
          true,
        );
      });
      await expect(clearBtn).toHaveCount(0);

      errors.assertZeroErrors('settings & feedback');
    } finally {
      await context.close();
    }
  });
});
