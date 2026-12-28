import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_FEEDBACK_EMAIL_STORAGE_KEY,
  AGENT_FEEDBACK_MAX_IMAGE_BYTES,
  WEB_DIAG_MAX_BYTES,
  WEB_DIAG_MAX_ENTRIES,
  buildAgentFeedbackEmail,
  buildAgentFeedbackSubject,
  createMockPlatformHost,
  createMockSpeechPlayer,
  deriveFeedbackSummary,
  exportRecentWebLogs,
  formatLocalIsoTimestamp,
  getWebDiagStats,
  ingestBootDiagArrays,
  installWebDiagLog,
  isValidFeedbackEmail,
  mountMiniBookApp,
  readAgentFeedbackAttachment,
  readAgentFeedbackEmail,
  recordWebDiag,
  redactWebLog,
  resetWebDiagLogForTests,
  sanitizeAttachmentName,
  uninstallWebDiagLogForTests,
  useRouteStore,
  writeAgentFeedbackEmail,
} from '../index';

describe('web-diag-log redactor, ring buffer & boot-diag ingestion', () => {
  beforeEach(() => {
    uninstallWebDiagLogForTests();
    delete window.__minibookBootErrors;
    delete window.__minibookCSPViolations;
  });

  afterEach(() => {
    uninstallWebDiagLogForTests();
    delete window.__minibookBootErrors;
    delete window.__minibookCSPViolations;
  });

  it('redacts every secret class and is strictly idempotent', () => {
    const samples = [
      'WIFI:T:WPA;S:ReaderNet;P:MyWifiPass123;;',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'Authorization: Basic dXNlcjpwYXNzMTIz',
      'standalone Bearer superSecretToken12345 and Basic YWJjZGVmZ2hpamts',
      'https://alice:s3cr3tPass@dav.example.org/books/lib.epub',
      'webdavs://bob:hunter2@files.example.com/path',
      '{"password":"p1","ftp_password":"p2","webdav_password":"p3","api_key":"k1","client_secret":"cs1","access_token":"at1","refresh_token":"rt1","id_token":"it1","pin":"1234","x_goog_api_key":"gk1"}',
      'x-goog-api-key: AIzaSyDemoKey1234567890abcdefg x-api-key: secret999',
      'https://api.example.com/v1/tts?key=AIzaSyDemoKey1234567890abcdefg&code=oauth_code_99&token=sess987654321&tok=ab',
      '{"token":"abcdef123456","tok":"xy"}',
      'standalone key AIzaSyD1234567890abcdefghijk',
    ];

    for (const raw of samples) {
      const once = redactWebLog(raw);
      const twice = redactWebLog(once);
      expect(twice).toBe(once);
    }

    expect(redactWebLog('WIFI:T:WPA;S:ReaderNet;P:MyWifiPass123;;')).toBe(
      'WIFI:T:WPA;S:ReaderNet;P:<redacted>;;',
    );
    expect(redactWebLog('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc')).toBe(
      'Authorization: Bearer <redacted>',
    );
    expect(redactWebLog('https://alice:s3cr3tPass@dav.example.org/books')).toBe(
      'https://alice:<redacted>@dav.example.org/books',
    );
    expect(
      redactWebLog('https://api.example.com/tts?key=secretKey123&code=auth999&tok=abcdef123'),
    ).toBe('https://api.example.com/tts?key=<redacted>&code=<redacted>&tok=abcd\u2026');
    expect(redactWebLog('{"token":"abcdef123456","tok":"xy"}')).toBe(
      '{"token":"abcd\u2026","tok":"\u2026"}',
    );
    expect(redactWebLog('AIzaSyD1234567890abcdefghijk')).toBe('<redacted>');
  });

  it('redacts secrets at start of multi-line messages (raw & already-escaped) and quoted KV / dict values (B1/B2/N1)', () => {
    // B1: Raw multi-line messages pushed via recordWebDiag (redacted BEFORE collapsing newlines)
    const now = 1_770_000_000_000;
    const rawMulti = [
      'err\npassword=nlPw',
      'err\nBearer abcdefghijkl1234',
      'err\nBasic dXNlcjpwYXNzMTIz',
      'err\ntoken=nlTok12345',
      'err\nhttps://alice:nlPass@dav.example.org/lib',
      'err\nAIzaSyDemoMultilineKey1234567890ab',
      'err\napi_key=nlApiKey999',
    ];
    for (const msg of rawMulti) {
      recordWebDiag('MULTI', msg, now);
    }
    const exported = exportRecentWebLogs(600_000, 48 * 1024, now);
    for (const secret of [
      'nlPw',
      'abcdefghijkl1234',
      'dXNlcjpwYXNzMTIz',
      'nlTok12345',
      'nlPass',
      'AIzaSyDemoMultilineKey1234567890ab',
      'nlApiKey999',
    ]) {
      expect(exported).not.toContain(secret);
    }
    expect(exported).toContain('password=<redacted>');
    expect(exported).toContain('Bearer <redacted>');
    expect(exported).toContain('Basic <redacted>');
    expect(exported).toContain('token=nlTo\u2026');
    expect(exported).toContain('https://alice:<redacted>@dav.example.org/lib');
    expect(exported).toContain('api_key=<redacted>');

    // B1 defense-in-depth: already-escaped literal \\n strings passed directly to redactWebLog
    const escapedSamples = [
      'err\\npassword=escPw',
      'err\\nBearer escBearerToken1234',
      'err\\nBasic ZXNjdXNlcjplc2NwYXNz',
      'err\\ntoken=escTok12345',
      'err\\nhttps://bob:escPass@dav.example.org/x',
      'err\\nAIzaSyEscapedKey1234567890abcdef',
      'err\\napi_key=escApiKey777',
    ];
    for (const sample of escapedSamples) {
      const once = redactWebLog(sample);
      expect(redactWebLog(once)).toBe(once);
    }
    expect(redactWebLog('err\\npassword=escPw')).toBe('err\\npassword=<redacted>');
    expect(redactWebLog('err\\nBearer escBearerToken1234')).toBe('err\\nBearer <redacted>');
    expect(redactWebLog('err\\nBasic ZXNjdXNlcjplc2NwYXNz')).toBe('err\\nBasic <redacted>');
    expect(redactWebLog('err\\ntoken=escTok12345')).toBe('err\\ntoken=escT\u2026');
    expect(redactWebLog('err\\nhttps://bob:escPass@dav.example.org/x')).toBe(
      'err\\nhttps://bob:<redacted>@dav.example.org/x',
    );
    expect(redactWebLog('err\\nAIzaSyEscapedKey1234567890abcdef')).toBe('err\\n<redacted>');
    expect(redactWebLog('err\\napi_key=escApiKey777')).toBe('err\\napi_key=<redacted>');

    // B2 + N1: double/single-quoted KV values, single-quoted dict, dotted key, hyphenated key
    const quotedSamples = [
      'password="hunter2"',
      "password='hunter2'",
      "api_key='AKEY987654'",
      "secret: 'abc123'",
      'secret: "abc123"',
      'token="tokSecret999"',
      "token='tokSecret999'",
      "token: 'tokSecret999'",
      'user.password=dotSecret',
      "{'password': 'dictSecret', 'token': 'dictTok12345'}",
      'access-token: hypSecret99',
    ];
    for (const sample of quotedSamples) {
      const once = redactWebLog(sample);
      expect(redactWebLog(once)).toBe(once);
    }
    expect(redactWebLog('password="hunter2"')).toBe('password="<redacted>"');
    expect(redactWebLog("password='hunter2'")).toBe("password='<redacted>'");
    expect(redactWebLog("api_key='AKEY987654'")).toBe("api_key='<redacted>'");
    expect(redactWebLog("secret: 'abc123'")).toBe("secret: '<redacted>'");
    expect(redactWebLog('token="tokSecret999"')).toBe('token="tokS\u2026"');
    expect(redactWebLog("token='tokSecret999'")).toBe("token='tokS\u2026'");
    expect(redactWebLog("token: 'tokSecret999'")).toBe("token: 'tokS\u2026'");
    expect(redactWebLog('user.password=dotSecret')).toBe('user.password=<redacted>');
    expect(redactWebLog("{'password': 'dictSecret', 'token': 'dictTok12345'}")).toBe(
      "{'password': '<redacted>', 'token': 'dict\u2026'}",
    );
    expect(redactWebLog('access-token: hypSecret99')).toBe('access-token: <redacted>');
  });

  it('formats local ISO-8601 timestamps with numeric UTC offset (never Z)', () => {
    const ts = formatLocalIsoTimestamp(Date.UTC(2026, 4, 10, 12, 34, 56, 789));
    expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
    expect(ts.endsWith('Z')).toBe(false);
  });

  it('bounds ring buffer to 500 entries / 64 KiB, filters 10-min window, and truncates newest-preserving', () => {
    const now = 1_770_000_000_000;
    recordWebDiag('OLD', 'too-old-entry', now - 600_001);
    recordWebDiag('BOUNDARY', 'just-inside-window', now - 600_000);
    for (let i = 0; i < 650; i++) {
      recordWebDiag('STRESS', `entry-${i} ${'x'.repeat(200)}`, now - 5_000 + i);
    }

    const stats = getWebDiagStats();
    expect(stats.entries).toBeLessThanOrEqual(WEB_DIAG_MAX_ENTRIES);
    expect(stats.bytes).toBeLessThanOrEqual(WEB_DIAG_MAX_BYTES);

    const exportedAll = exportRecentWebLogs(600_000, 48 * 1024, now);
    expect(exportedAll).not.toContain('too-old-entry');
    expect(exportedAll).toContain('entry-649');

    const truncated = exportRecentWebLogs(600_000, 1024, now);
    expect(new TextEncoder().encode(truncated).byteLength).toBeLessThanOrEqual(1024);
    expect(truncated).toMatch(/^# \u2026 truncated \d+ earlier bytes \u2026\n/);
    expect(truncated).toContain('entry-649');
  });

  it('ingests boot-diag.js arrays and wraps console.warn/error without duplicates', () => {
    window.__minibookBootErrors = ['err:early boot failure?key=secret123'];
    window.__minibookCSPViolations = ['script-src:https://evil.example'];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      installWebDiagLog();
      installWebDiagLog(); // idempotent
      console.warn('warn with Bearer secretToken123456789');
      console.error(new Error('boom password=hunter2'));
      window.__minibookBootErrors.push('rej:late promise failure');
      ingestBootDiagArrays();

      // N5: When boot-diag.js pushes to __minibookCSPViolations before our listener runs, do not duplicate
      window.__minibookCSPViolations.push('img-src:https://tracker.example');
      const cspEv = new Event('securitypolicyviolation');
      Object.defineProperty(cspEv, 'violatedDirective', { value: 'img-src' });
      Object.defineProperty(cspEv, 'blockedURI', { value: 'https://tracker.example' });
      window.dispatchEvent(cspEv);

      const out = exportRecentWebLogs();
      expect(out).toContain('[BOOT] err:early boot failure?key=<redacted>');
      expect(out).toContain('[BOOT] rej:late promise failure');
      expect(out).toContain('[CSP] script-src:https://evil.example');
      expect(out).toContain('[CSP] img-src:https://tracker.example');
      expect(out.match(/tracker\.example/g)?.length).toBe(1);
      expect(out).toContain('[JS_WARN] warn with Bearer <redacted>');
      expect(out).toContain('[JS_ERR]');
      expect(out).toContain('password=<redacted>');
      expect(out).not.toContain('hunter2');
      expect(out.match(/early boot failure/g)?.length).toBe(1);
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

describe('agent-feedback helpers & AgentFeedbackSheet UI', () => {
  beforeEach(() => {
    localStorage.removeItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
    resetWebDiagLogForTests();
  });

  afterEach(() => {
    localStorage.removeItem(AGENT_FEEDBACK_EMAIL_STORAGE_KEY);
    useRouteStore.getState().reset();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('validates emails, persists in localStorage, formats minibook subject/body, and reads images', async () => {
    expect(isValidFeedbackEmail('agent@example.com')).toBe(true);
    expect(isValidFeedbackEmail('user+vibe@example.com')).toBe(true);
    expect(isValidFeedbackEmail('')).toBe(false);
    expect(isValidFeedbackEmail('bad\r\n@example.com')).toBe(false);

    expect(readAgentFeedbackEmail()).toBe('');
    expect(writeAgentFeedbackEmail('  agent@example.com  ')).toBe('agent@example.com');
    expect(readAgentFeedbackEmail()).toBe('agent@example.com');
    expect(writeAgentFeedbackEmail('  ')).toBe('');
    expect(readAgentFeedbackEmail()).toBe('');

    expect(deriveFeedbackSummary(' \n ', 'First detail line\nSecond line', 'App Feedback')).toBe(
      'First detail line',
    );
    expect(buildAgentFeedbackSubject('Page\tturn\nlag', '0.2.9')).toBe(
      'minibook: [v0.2.9] Page turn lag',
    );
    const mail = buildAgentFeedbackEmail({
      email: 'agent@example.com',
      summary: 'EPUB pagination',
      details: 'Chapter 3 clips last line',
      version: '0.2.9',
      platform: 'android',
      device: 'onyx BOOX Poke5 E-Ink',
      attachmentName: '../dir/screen\nshot.png',
      includeLogs: true,
    });
    expect(mail.subject).toBe('minibook: [v0.2.9] EPUB pagination');
    expect(mail.body).toContain('Project: minibook');
    expect(mail.body).toContain('App: Books (MiniBook) v0.2.9');
    expect(mail.body).toContain('Diagnostic Logs: recent ~10 min attached');
    expect(mail.mailtoUrl.startsWith('mailto:agent@example.com?subject=')).toBe(true);
    expect(sanitizeAttachmentName('../../foo\x00bar.png')).toBe('foo bar.png');

    await expect(
      readAgentFeedbackAttachment(new File(['hi'], 'note.txt', { type: 'text/plain' })),
    ).rejects.toThrow('Unsupported image type');
    await expect(
      readAgentFeedbackAttachment({
        name: 'big.png',
        type: 'image/png',
        size: AGENT_FEEDBACK_MAX_IMAGE_BYTES + 1,
      } as unknown as File),
    ).rejects.toThrow('Image exceeds 10 MB limit');

    const img = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    const parsed = await readAgentFeedbackAttachment(img);
    expect(parsed.base64).toBe('iVBORw==');
  });

  it('opens from Settings, validates content gate despite default-ON logs, dispatches native & mailto, and shows Gmail share toast', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'ios',
      appVersion: '0.2.9',
      initialSettings: { einkMode: 'off', uiLanguage: 'en' },
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    await waitFor(() => expect(screen.getByTestId('settings-screen')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    await waitFor(() => expect(screen.getByTestId('agent-feedback-dialog')).toBeInTheDocument());

    // Log toggle is ON by default
    const logSwitch = screen.getByRole('switch', { name: 'Attach recent ~10 min diagnostic logs' });
    expect(logSwitch).toHaveAttribute('aria-checked', 'true');

    // Toggling logs ON must NOT bypass content gate
    fireEvent.change(screen.getByTestId('agent-feedback-email-input'), {
      target: { value: 'agent@example.com' },
    });
    fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    expect(screen.getByTestId('agent-feedback-summary-error')).toBeInTheDocument();

    // Fill title -> verify live subject preview
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), {
      target: { value: 'Kokoro voice crackle' },
    });
    expect(screen.getByTestId('agent-feedback-subject-preview').textContent).toBe(
      'Subject: minibook: [v0.2.9] Kokoro voice crackle',
    );

    // Native send with includeLogs ON (even without image!) -> calls device.sendFeedbackEmail
    recordWebDiag('SPEECH', 'sample diag breadcrumb');
    host.feedbackEmailResult = { ok: true, mode: 'share', copiedRecipient: true };
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });

    expect(host.feedbackEmailRequests).toHaveLength(1);
    expect(host.feedbackEmailRequests[0]!.includeLogs).toBe(true);
    expect(host.feedbackEmailRequests[0]!.webLogText).toContain('sample diag breadcrumb');
    expect(useRouteStore.getState().noticeMessage).toContain('Recipient email copied');

    // Re-open, toggle logs OFF with no image -> routes via mailto (openExternal), NOT native sendFeedbackEmail
    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    await waitFor(() => expect(screen.getByTestId('agent-feedback-dialog')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), {
      target: { value: 'Plain text feedback' },
    });
    fireEvent.click(screen.getByRole('switch', { name: 'Attach recent ~10 min diagnostic logs' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('send-agent-feedback-btn'));
    });

    expect(host.feedbackEmailRequests).toHaveLength(1);
    expect(host.externalOpenedUrls).toHaveLength(1);
    expect(host.externalOpenedUrls[0]).toContain('mailto:agent@example.com?subject=');

    mounted.unmount();
    container.remove();
  });

  it('synchronously locks Send against same-frame double-clicks and unlocks cleanly after error or completion', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'android',
      appVersion: '0.2.22',
      initialSettings: { einkMode: 'off', uiLanguage: 'en' },
    });

    let resolveNative: ((res: { ok: boolean; mode: 'email' }) => void) | null = null;
    let rejectNative: ((err: Error) => void) | null = null;
    const sendSpy = vi.fn(
      () =>
        new Promise<{ ok: boolean; mode: 'email' }>((resolve, reject) => {
          resolveNative = resolve;
          rejectNative = reject;
        }),
    );
    host.device.sendFeedbackEmail = sendSpy;

    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    await waitFor(() => expect(screen.getByTestId('settings-screen')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('open-agent-feedback-btn'));
    await waitFor(() => expect(screen.getByTestId('agent-feedback-dialog')).toBeInTheDocument());

    fireEvent.change(screen.getByTestId('agent-feedback-email-input'), {
      target: { value: 'agent@example.com' },
    });
    fireEvent.change(screen.getByTestId('agent-feedback-summary-input'), {
      target: { value: 'Double tap guard' },
    });

    const sendBtn = screen.getByTestId('send-agent-feedback-btn') as HTMLButtonElement;
    // Two synchronous clicks in the same frame before React disables the DOM button
    act(() => {
      sendBtn.click();
      sendBtn.click();
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendBtn).toBeDisabled();
    expect(sendBtn).toHaveAttribute('aria-busy', 'true');

    // Failure path: unlocks cleanly so user can retry
    await act(async () => {
      rejectNative!(new Error('No installed app'));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(sendBtn).not.toBeDisabled();
    });
    expect(screen.getByTestId('agent-feedback-inline-notice')).toHaveTextContent(
      'No email app available',
    );

    // Retry with two rapid clicks -> still dispatches only once, then closes cleanly on resolve
    act(() => {
      sendBtn.click();
      sendBtn.click();
    });
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendBtn).toBeDisabled();

    await act(async () => {
      resolveNative!({ ok: true, mode: 'email' });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(useRouteStore.getState().activeSheet).toBeNull();
    });

    mounted.unmount();
    container.remove();
  });
});
