import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ApkDownloadProgress,
  ApkInstallResult,
  ApkInstallResumed,
  OtaHostApi,
  ReleaseFetchFn,
  UpdaterHostApi,
} from '@minibook/core';
import {
  DISMISSED_UPDATE_TAG_KEY,
  createMockPlatformHost,
  createMockSpeechPlayer,
  mountMiniBookApp,
  useRouteStore,
  useSettingsStore,
  useUpdateStore,
} from '../index';

function makeReleaseFetch(version: string, notes = 'Bug fixes & OTA updater'): ReleaseFetchFn {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: `v${version}`,
      name: `MiniBook v${version}`,
      body: notes,
      published_at: '2026-12-25T12:00:00Z',
      html_url: `https://github.com/codescv/minibook/releases/tag/v${version}`,
      draft: false,
      prerelease: false,
      assets: [
        {
          name: `minibook-v${version}.apk`,
          browser_download_url: `https://github.com/codescv/minibook/releases/download/v${version}/minibook-v${version}.apk`,
          size: 48_500_000,
        },
        {
          name: 'SHA256SUMS.txt',
          browser_download_url: `https://github.com/codescv/minibook/releases/download/v${version}/SHA256SUMS.txt`,
          size: 88,
        },
      ],
    }),
    text: async () => '',
  }));
}

describe('Android In-App APK OTA Updater (Banner + Settings + Native Direct Install)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    try {
      localStorage.removeItem(DISMISSED_UPDATE_TAG_KEY);
    } catch {
      // ignore
    }
    useUpdateStore.getState().reset();
    useRouteStore.getState().reset();
    useSettingsStore.getState().reset();
    document.body.innerHTML = '';
    document.documentElement.lang = 'en';
  });

  it('compares GitHub releases against bundledVersion (never hidden by active Web OTA) and completes permission -> auto-resume install flow', async () => {
    let progressCb: ((ev: ApkDownloadProgress) => void) | null = null;
    let resumedCb: ((ev: ApkInstallResumed) => void) | null = null;
    let resolveDownload!: (res: {
      filePath: string;
      installerLaunched: boolean;
      needsPermission: boolean;
    }) => void;

    const updater: UpdaterHostApi = {
      downloadAndInstallApk: vi.fn(
        () =>
          new Promise<ApkInstallResult>((resolve) => {
            resolveDownload = resolve;
          }),
      ),
      installApkFile: vi.fn().mockResolvedValue({
        filePath: '/cache/updates/minibook-0.2.17.apk',
        installerLaunched: true,
        needsPermission: false,
      }),
      onDownloadProgress: vi.fn((cb) => {
        progressCb = cb;
        return () => {
          progressCb = null;
        };
      }),
      onInstallResumed: vi.fn((cb) => {
        resumedCb = cb;
        return () => {
          resumedCb = null;
        };
      }),
    };

    // Active Web OTA is already 0.2.17, but installed native APK binary (`bundledVersion`) is 0.2.16!
    const ota: OtaHostApi = {
      notifyAppReady: vi.fn().mockResolvedValue(null),
      sync: vi.fn().mockResolvedValue(null),
      getStatus: vi.fn().mockResolvedValue({
        bundledVersion: '0.2.16',
        activeVersion: '0.2.17',
        isOtaActive: true,
        pendingVersion: null,
        nativeBridgeVersion: 1,
      }),
      resetToBundled: vi.fn().mockResolvedValue(true),
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'android',
      appVersion: '0.2.17',
      initialSettings: { einkMode: 'off', uiLanguage: 'zh-CN' },
      ota,
      updater,
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    // Check for update comparing against bundledVersion 0.2.16 -> finds 0.2.17 APK!
    await act(async () => {
      await useUpdateStore
        .getState()
        .checkForUpdate(host, { silent: true, fetchImpl: makeReleaseFetch('0.2.17') });
    });

    // Library shows UpdateBanner
    expect(await screen.findByTestId('update-banner')).toBeInTheDocument();
    expect(screen.getByTestId('update-banner').textContent).toContain('0.2.17');

    // Navigate to Settings -> verify update row + release notes + download button
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(await screen.findByTestId('settings-update-section')).toBeInTheDocument();
    expect(screen.getByTestId('update-status-text').textContent).toContain('0.2.17');
    expect(screen.getByTestId('update-release-notes')).toBeInTheDocument();

    // Tap "更新至 v0.2.17" -> streams progress -> needsPermission -> auto-resume on foreground
    fireEvent.click(screen.getByTestId('download-update-btn'));
    await waitFor(() => {
      expect(updater.downloadAndInstallApk).toHaveBeenCalledWith({
        url: 'https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
        version: '0.2.17',
        expectedSize: 48_500_000,
        apkName: 'minibook-v0.2.17.apk',
        sha256SumsUrl:
          'https://github.com/codescv/minibook/releases/download/v0.2.17/SHA256SUMS.txt',
      });
    });

    act(() => {
      progressCb?.({ downloadedBytes: 24_250_000, totalBytes: 48_500_000, percent: 50 });
    });
    expect(screen.getByTestId('update-status-text').textContent).toContain('50%');
    expect(screen.getByTestId('settings-update-progress')).toBeInTheDocument();

    // Finish download requiring unknown-apps permission
    await act(async () => {
      resolveDownload({
        filePath: '/cache/updates/minibook-0.2.17.apk',
        installerLaunched: false,
        needsPermission: true,
      });
    });

    expect(await screen.findByTestId('install-update-btn')).toHaveTextContent('授权并安装');
    expect(screen.getByTestId('update-status-text').textContent).toContain('允许安装未知应用');

    // Simulate returning from Android Settings with permission granted -> apkInstallResumed fires
    act(() => {
      resumedCb?.({
        filePath: '/cache/updates/minibook-0.2.17.apk',
        installerLaunched: true,
      });
    });
    expect(screen.getByTestId('install-update-btn')).toHaveTextContent('安装更新');
    expect(screen.getByTestId('update-status-text').textContent).toContain('已调起系统安装程序');

    // Re-tapping Install triggers installApkFile
    fireEvent.click(screen.getByTestId('install-update-btn'));
    await waitFor(() => {
      expect(updater.installApkFile).toHaveBeenCalledWith({
        filePath: '/cache/updates/minibook-0.2.17.apk',
      });
    });

    mounted.unmount();
    container.remove();
  });

  it('falls back cleanly to external browser download when older Android APK returns UNIMPLEMENTED', async () => {
    const updater: UpdaterHostApi = {
      downloadAndInstallApk: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('not implemented'), { code: 'UNIMPLEMENTED' })),
      installApkFile: vi.fn(),
    };

    const host = createMockPlatformHost({
      platform: 'android',
      appVersion: '0.2.16',
      updater,
    });

    await useUpdateStore
      .getState()
      .checkForUpdate(host, { silent: true, fetchImpl: makeReleaseFetch('0.2.17') });
    await useUpdateStore.getState().downloadUpdate(host);

    expect(host.externalOpenedUrls).toEqual([
      'https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
    ]);
    expect(useUpdateStore.getState().status).toBe('available');
  });

  it('renders E-Ink stepped progress with zero progress bars and persists banner dismiss per tag', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'android',
      appVersion: '0.2.16',
      capabilities: { einkDetected: true, volumeKeyPaging: true },
      initialSettings: { einkMode: 'on', uiLanguage: 'en' },
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    await act(async () => {
      await useUpdateStore
        .getState()
        .checkForUpdate(host, { silent: true, fetchImpl: makeReleaseFetch('0.2.17') });
    });

    expect(await screen.findByTestId('update-banner')).toBeInTheDocument();

    // Simulate downloading at 43% -> E-Ink mode steps to 40%, renders no progress bar track,
    // and omits live MB readouts to avoid 5 Hz E-Ink partial redraws.
    act(() => {
      useUpdateStore.setState({
        status: 'downloading',
        progressPercent: 43,
        downloadedBytes: 20_000_000,
        totalBytes: 48_500_000,
      });
    });
    expect(screen.getByTestId('update-banner-progress').textContent).toContain('40%');
    expect(screen.getByTestId('update-banner-progress').textContent).not.toContain('MB');
    expect(container.querySelector('.mb-progress-track')).toBeNull();

    // Return to available and dismiss -> hidden and persisted in localStorage
    act(() => {
      useUpdateStore.setState({ status: 'available' });
    });
    fireEvent.click(screen.getByTestId('update-banner-dismiss-btn'));
    expect(screen.queryByTestId('update-banner')).toBeNull();
    expect(localStorage.getItem(DISMISSED_UPDATE_TAG_KEY)).toBe('v0.2.17');

    mounted.unmount();
    container.remove();
  });

  it('keeps Check button available after up-to-date followed by a failed re-check', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'android',
      appVersion: '0.2.16',
      initialSettings: { einkMode: 'off', uiLanguage: 'en' },
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    expect(await screen.findByTestId('settings-update-section')).toBeInTheDocument();

    // 1. Check finds current version (up-to-date) -> clears release
    await act(async () => {
      await useUpdateStore
        .getState()
        .checkForUpdate(host, { silent: true, fetchImpl: makeReleaseFetch('0.2.16') });
    });
    expect(useUpdateStore.getState().status).toBe('up-to-date');
    expect(useUpdateStore.getState().release).toBeUndefined();

    // 2. Subsequent check fails -> Settings still offers Check button, NOT "Update to v0.2.16"
    const failFetch: ReleaseFetchFn = vi.fn(async () => {
      throw new Error('offline');
    });
    await act(async () => {
      await useUpdateStore
        .getState()
        .checkForUpdate(host, { silent: true, fetchImpl: failFetch });
    });
    expect(screen.getByTestId('check-update-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('download-update-btn')).toBeNull();

    mounted.unmount();
    container.remove();
  });

  it('stays completely hidden and inert on iOS and Desktop hosts', async () => {
    for (const platform of ['ios', 'desktop'] as const) {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const host = createMockPlatformHost({
        platform,
        appVersion: '0.2.16',
        initialSettings: { einkMode: 'off', uiLanguage: 'en' },
      });
      const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

      const fetchSpy = makeReleaseFetch('0.2.99');
      const result = await useUpdateStore
        .getState()
        .checkForUpdate(host, { silent: false, fetchImpl: fetchSpy });
      expect(result).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(screen.queryByTestId('update-banner')).toBeNull();

      fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
      expect(await screen.findByTestId('settings-screen')).toBeInTheDocument();
      expect(screen.queryByTestId('settings-update-section')).toBeNull();
      expect(screen.queryByTestId('check-update-btn')).toBeNull();

      mounted.unmount();
      container.remove();
    }
  });
});
