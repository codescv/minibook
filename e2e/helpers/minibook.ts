import { mkdirSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';

export interface ViewportPreset {
  readonly name: 'desktop' | 'mobile' | 'eink';
  readonly width: number;
  readonly height: number;
  readonly hasTouch: boolean;
}

export const VIEWPORTS: Readonly<Record<ViewportPreset['name'], ViewportPreset>> = {
  desktop: { name: 'desktop', width: 1280, height: 800, hasTouch: false },
  mobile: { name: 'mobile', width: 393, height: 852, hasTouch: true },
  eink: { name: 'eink', width: 758, height: 1024, hasTouch: true },
};

export interface ErrorCollector {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  assertZeroErrors(label?: string): void;
}

/**
 * Intercepts all non-loopback network requests so E2E tests remain 100% offline,
 * deterministic, and free of third-party network flakiness.
 */
export async function mockExternalNetwork(page: Page): Promise<void> {
  await page.route('**/*', async (route) => {
    const rawUrl = route.request().url();
    if (
      rawUrl.startsWith('data:') ||
      rawUrl.startsWith('blob:') ||
      rawUrl.startsWith('about:')
    ) {
      await route.continue();
      return;
    }
    try {
      const u = new URL(rawUrl);
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
        await route.continue();
        return;
      }
    } catch {
      await route.continue();
      return;
    }
    await route.abort('blockedbyclient');
  });
}

/** Strict zero `console.error` & `pageerror` collector. */
export function attachErrorCollector(page: Page): ErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const locUrl = msg.location()?.url ?? '';
    // SectionFrame intentionally sandboxes book chapters with `sandbox="allow-same-origin"`
    // (no `allow-scripts`); Chromium emits this notice during frame creation/inspection.
    if (/Blocked script execution in .* because the document's frame is sandboxed/i.test(text)) {
      return;
    }
    consoleErrors.push(locUrl ? `${text} (${locUrl})` : text);
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  });

  return {
    consoleErrors,
    pageErrors,
    assertZeroErrors(label = 'page') {
      expect(pageErrors, `[${label}] uncaught pageerror(s)`).toEqual([]);
      expect(consoleErrors, `[${label}] console.error(s)`).toEqual([]);
    },
  };
}

/** Creates an isolated context for a viewport preset with offline routes and strict error tracking. */
export async function openPresetPage(
  browser: Browser,
  preset: ViewportPreset['name'],
  path = '/',
  baseURL = 'http://127.0.0.1:4173',
  colorScheme: 'light' | 'dark' = 'light',
): Promise<{ context: BrowserContext; page: Page; errors: ErrorCollector }> {
  const vp = VIEWPORTS[preset];
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    hasTouch: vp.hasTouch,
    colorScheme,
    baseURL,
  });
  const page = await context.newPage();
  const errors = attachErrorCollector(page);
  await mockExternalNetwork(page);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.locator('.mb-app').waitFor({ state: 'visible' });
  return { context, page, errors };
}

/** Asserts that the page has zero unintentional horizontal overflow. */
export async function assertNoHorizontalOverflow(page: Page, label = 'viewport'): Promise<void> {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(
    metrics.docScrollWidth,
    `[${label}] documentElement.scrollWidth (${metrics.docScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(
    metrics.bodyScrollWidth,
    `[${label}] body.scrollWidth (${metrics.bodyScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

/**
 * Captures a settled PNG screenshot when `VIBE_SCOUT_MEDIA_DIR` (or
 * `SCREENSHOT_DIR`) is set; strictly a no-op during normal `pnpm test:e2e` runs.
 * Refuses to write inside CitC (`/google/src/` or `/Volumes/google/src/`).
 */
export async function captureVibeScoutScreenshot(page: Page, name: string): Promise<string | null> {
  const rawDir = (process.env.VIBE_SCOUT_MEDIA_DIR ?? process.env.SCREENSHOT_DIR ?? '').trim();
  if (!rawDir) return null;

  const resolvedDir = resolve(rawDir);
  if (/^\/(?:Volumes\/)?google\/src\//.test(resolvedDir)) {
    throw new Error(`Refusing to write Vibe Scout screenshot inside CitC: ${resolvedDir}`);
  }

  const safeBase = basename(name.trim()).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safeBase || /^\.+$/.test(safeBase)) {
    throw new Error(`Invalid screenshot name: ${JSON.stringify(name)}`);
  }
  const fileName = safeBase.toLowerCase().endsWith('.png') ? safeBase : `${safeBase}.png`;
  const outPath = resolve(resolvedDir, fileName);
  if (!outPath.startsWith(`${resolvedDir}${sep}`)) {
    throw new Error(`Screenshot path escaped target directory: ${outPath}`);
  }

  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
  await page.screenshot({ path: outPath, fullPage: false, animations: 'disabled' });
  return outPath;
}
