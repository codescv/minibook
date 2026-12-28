import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';

const APP_VERSION = (
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8')) as {
    version: string;
  }
).version;

test.describe('@settings-and-feedback MiniBook Agent Feedback Sheet (Normal & E-Ink)', () => {
  test('saves email, previews minibook subject, dispatches native feedback with 10m logs, and falls back to mailto when logs OFF', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await page.goto('/?platform=android&eink=off');

    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-screen')).toBeVisible();

    await page.getByTestId('open-agent-feedback-btn').click();
    await expect(page.getByTestId('agent-feedback-dialog')).toBeVisible();

    // Default-ON 10-min log toggle must NOT bypass content gate
    const logSwitch = page.getByRole('switch', { name: 'Attach recent ~10 min diagnostic logs' });
    await expect(logSwitch).toHaveAttribute('aria-checked', 'true');

    await page.getByTestId('agent-feedback-email-input').fill('agent@example.com');
    await page.getByTestId('send-agent-feedback-btn').click();
    await expect(page.getByTestId('agent-feedback-summary-error')).toBeVisible();

    // Fill title & details -> verify live subject preview
    await page.getByTestId('agent-feedback-summary-input').fill('Playwright E2E check');
    await page.getByTestId('agent-feedback-details-input').fill('Pagination looks crisp');
    await expect(page.getByTestId('agent-feedback-subject-preview')).toContainText(
      `minibook: [v${APP_VERSION}] Playwright E2E check`,
    );

    // Trigger console.warn to populate web diag ring buffer, then send
    await page.evaluate(() => {
      console.warn('e2e-diag-probe password=secretPassword123');
    });
    await page.getByTestId('send-agent-feedback-btn').click();
    await expect(page.getByTestId('agent-feedback-dialog')).toHaveCount(0);

    const reqs = await page.evaluate(
      () =>
        (
          window as Window & {
            __minibookTestHarness?: {
              host: {
                feedbackEmailRequests: Array<{
                  email: string;
                  subject: string;
                  includeLogs?: boolean;
                  webLogText?: string;
                }>;
                externalOpenedUrls: string[];
              };
            };
          }
        ).__minibookTestHarness?.host.feedbackEmailRequests ?? [],
    );
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.email).toBe('agent@example.com');
    expect(reqs[0]?.subject).toBe(`minibook: [v${APP_VERSION}] Playwright E2E check`);
    expect(reqs[0]?.includeLogs).toBe(true);
    expect(reqs[0]?.webLogText).toContain('e2e-diag-probe password=<redacted>');
    expect(reqs[0]?.webLogText).not.toContain('secretPassword123');

    // Re-open, toggle logs OFF with no image -> routes via mailto (openExternal)
    await page.getByTestId('open-agent-feedback-btn').click();
    await expect(page.getByTestId('agent-feedback-dialog')).toBeVisible();
    await page.getByTestId('agent-feedback-summary-input').fill('Mailto only feedback');
    await logSwitch.click();
    await expect(logSwitch).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('send-agent-feedback-btn').click();
    await expect(page.getByTestId('agent-feedback-dialog')).toHaveCount(0);

    const mailtoUrls = await page.evaluate(
      () =>
        (
          window as Window & {
            __minibookTestHarness?: {
              host: { externalOpenedUrls: string[] };
            };
          }
        ).__minibookTestHarness?.host.externalOpenedUrls ?? [],
    );
    expect(mailtoUrls).toHaveLength(1);
    expect(mailtoUrls[0]).toContain('mailto:agent@example.com?subject=');
  });

  test('prevents duplicate feedback requests on rapid same-frame double-click of Send', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/?platform=android&eink=off');

    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-screen')).toBeVisible();
    await page.getByTestId('open-agent-feedback-btn').click();
    await expect(page.getByTestId('agent-feedback-dialog')).toBeVisible();

    await page.getByTestId('agent-feedback-email-input').fill('agent@example.com');
    await page.getByTestId('agent-feedback-summary-input').fill('Rapid double click guard');

    // Wrap sendFeedbackEmail in an explicit deferred promise to simulate in-flight latency
    await page.evaluate(() => {
      const harness = (
        window as Window & {
          __minibookTestHarness?: {
            host: {
              feedbackEmailRequests: unknown[];
              device: {
                sendFeedbackEmail?: (req: unknown) => Promise<{ ok: boolean; mode: string }>;
              };
            };
          };
          __resolvePendingFeedback?: () => void;
          __feedbackInvokeCount?: number;
        }
      ).__minibookTestHarness;
      if (!harness?.host.device.sendFeedbackEmail) return;
      const orig = harness.host.device.sendFeedbackEmail.bind(harness.host.device);
      (window as Window & { __feedbackInvokeCount?: number }).__feedbackInvokeCount = 0;
      harness.host.device.sendFeedbackEmail = (req: unknown) => {
        (window as Window & { __feedbackInvokeCount?: number }).__feedbackInvokeCount =
          ((window as Window & { __feedbackInvokeCount?: number }).__feedbackInvokeCount ?? 0) + 1;
        return new Promise((resolve, reject) => {
          (window as Window & { __resolvePendingFeedback?: () => void }).__resolvePendingFeedback =
            () => {
              void orig(req).then(resolve, reject);
            };
        });
      };
    });

    // Fire two synchronous clicks in the same frame before React commits disabled state
    await page.getByTestId('send-agent-feedback-btn').evaluate((btn) => {
      (btn as HTMLButtonElement).click();
      (btn as HTMLButtonElement).click();
    });

    await expect(page.getByTestId('send-agent-feedback-btn')).toBeDisabled();
    const invokeCount = await page.evaluate(
      () => (window as Window & { __feedbackInvokeCount?: number }).__feedbackInvokeCount ?? 0,
    );
    expect(invokeCount).toBe(1);

    await page.evaluate(() => {
      (window as Window & { __resolvePendingFeedback?: () => void }).__resolvePendingFeedback?.();
    });
    await expect(page.getByTestId('agent-feedback-dialog')).toHaveCount(0);
  });

  test('renders Agent Feedback sheet cleanly in E-Ink mode with On/Off toggle group', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 758, height: 1024 });
    await page.goto('/?eink=on&platform=android');

    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-screen')).toBeVisible();
    await page.getByTestId('open-agent-feedback-btn').click();
    await expect(page.getByTestId('agent-feedback-dialog')).toBeVisible();

    // E-Ink uses 2px-bordered On/Off button group, zero switch sliders
    await expect(page.locator('[role="switch"]')).toHaveCount(0);
    await expect(
      page.getByTestId('agent-feedback-include-logs').locator('.mb-eink-toggle-group'),
    ).toBeVisible();
  });

  test('checks Android GitHub APK updates in Settings, renders Library UpdateBanner, and hides updater on iOS', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 393, height: 852 });
    await page.goto('/?platform=android&eink=off');

    // Attach mock native Android updater bridge on the test harness (respects strict CSP connect-src)
    await page.evaluate(() => {
      const harness = (
        window as Window & {
          __minibookTestHarness?: {
            host: {
              updater?: {
                fetchText(url: string): Promise<{ status: number; body: string }>;
                downloadAndInstallApk(opts: { url: string; version: string }): Promise<{
                  filePath: string;
                  installerLaunched: boolean;
                  needsPermission: boolean;
                }>;
                installApkFile(opts: { filePath: string }): Promise<{
                  filePath: string;
                  installerLaunched: boolean;
                  needsPermission: boolean;
                }>;
                onDownloadProgress(
                  cb: (ev: { downloadedBytes: number; totalBytes: number; percent: number }) => void,
                ): () => void;
                onInstallResumed(
                  cb: (ev: { filePath: string; installerLaunched: boolean }) => void,
                ): () => void;
              };
            };
          };
        }
      ).__minibookTestHarness;
      if (!harness) return;
      let progressCb:
        | ((ev: { downloadedBytes: number; totalBytes: number; percent: number }) => void)
        | null = null;
      let resumedCb:
        | ((ev: { filePath: string; installerLaunched: boolean }) => void)
        | null = null;
      (
        window as Window & {
          __emitUpdaterResumed?: () => void;
        }
      ).__emitUpdaterResumed = () => {
        resumedCb?.({ filePath: '/cache/updates/minibook-9.9.9.apk', installerLaunched: true });
      };
      harness.host.updater = {
        async fetchText() {
          return {
            status: 200,
            body: JSON.stringify({
              tag_name: 'v9.9.9',
              name: 'MiniBook v9.9.9',
              body: '- Added Android APK OTA updater',
              published_at: '2026-12-25T12:00:00Z',
              html_url: 'https://github.com/codescv/minibook/releases/tag/v9.9.9',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: 'minibook-v9.9.9.apk',
                  browser_download_url:
                    'https://github.com/codescv/minibook/releases/download/v9.9.9/minibook-v9.9.9.apk',
                  size: 48_500_000,
                },
              ],
            }),
          };
        },
        async downloadAndInstallApk() {
          progressCb?.({ downloadedBytes: 24_250_000, totalBytes: 48_500_000, percent: 50 });
          return {
            filePath: '/cache/updates/minibook-9.9.9.apk',
            installerLaunched: false,
            needsPermission: true,
          };
        },
        async installApkFile(opts) {
          return {
            filePath: opts.filePath,
            installerLaunched: true,
            needsPermission: false,
          };
        },
        onDownloadProgress(cb) {
          progressCb = cb;
          return () => {
            progressCb = null;
          };
        },
        onInstallResumed(cb) {
          resumedCb = cb;
          return () => {
            resumedCb = null;
          };
        },
      };
    });

    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-update-section')).toBeVisible();

    await page.getByTestId('check-update-btn').click();
    await expect(page.getByTestId('download-update-btn')).toBeVisible();
    await expect(page.getByTestId('update-status-text')).toContainText('9.9.9');
    await expect(page.getByTestId('update-release-notes')).toBeVisible();

    // Return to Library -> UpdateBanner appears cleanly above the shelf
    await page.getByRole('button', { name: 'Back to Library' }).click();
    await expect(page.getByTestId('update-banner')).toBeVisible();
    await expect(page.getByTestId('update-banner')).toContainText('9.9.9');

    // Start download -> needsPermission -> simulate Android onResume permission grant
    await page.getByTestId('update-banner-action-btn').click();
    await expect(page.getByTestId('update-banner-install-btn')).toContainText('Grant & Install');
    await page.evaluate(() => {
      (window as Window & { __emitUpdaterResumed?: () => void }).__emitUpdaterResumed?.();
    });
    await expect(page.getByTestId('update-banner-install-btn')).toContainText('Install');

    // Dismissing hides the banner
    await page.getByTestId('update-banner-dismiss-btn').click();
    await expect(page.getByTestId('update-banner')).toHaveCount(0);

    // iOS never renders Settings update row or UpdateBanner
    await page.goto('/?platform=ios&eink=off');
    await page.getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-screen')).toBeVisible();
    await expect(page.getByTestId('settings-update-section')).toHaveCount(0);
    await expect(page.getByTestId('check-update-btn')).toHaveCount(0);
  });
});
