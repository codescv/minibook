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
});
