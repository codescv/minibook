import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OtaHostApi, OtaStatus, OtaSyncResult } from '@minibook/core';
import {
  createMockPlatformHost,
  createMockSpeechPlayer,
  initWebOta,
  mountMiniBookApp,
  OTA_BOOT_SYNC_DELAY_MS,
  useRouteStore,
  useSettingsStore,
} from '../index';

describe('Silent Web OTA boot hook & Settings pending-restart note', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    useRouteStore.getState().reset();
    useSettingsStore.getState().reset();
    document.body.innerHTML = '';
    document.documentElement.lang = 'en';
  });

  it('calls notifyAppReady on mount and triggers silent sync after boot delay and foreground return', async () => {
    vi.useFakeTimers();
    const ota: OtaHostApi = {
      notifyAppReady: vi.fn().mockResolvedValue({
        confirmed: true,
        bundledVersion: '0.2.15',
        activeVersion: '0.2.15',
        isOtaActive: false,
      }),
      sync: vi.fn().mockResolvedValue({
        status: 'up_to_date',
        bundledVersion: '0.2.15',
        activeVersion: '0.2.15',
        nativeBridgeVersion: 1,
      }),
      getStatus: vi.fn().mockResolvedValue(null),
      resetToBundled: vi.fn().mockResolvedValue(true),
    };

    const dispose = initWebOta(ota);
    expect(ota.notifyAppReady).toHaveBeenCalledTimes(1);
    expect(ota.sync).not.toHaveBeenCalled();

    vi.advanceTimersByTime(OTA_BOOT_SYNC_DELAY_MS);
    expect(ota.sync).toHaveBeenCalledTimes(1);
    expect(ota.sync).toHaveBeenLastCalledWith({ force: true });

    // Foreground visibility change triggers throttled background sync (without force).
    vi.advanceTimersByTime(1000);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(ota.sync).toHaveBeenCalledTimes(2);
    expect(ota.sync).toHaveBeenLastCalledWith();

    // Regaining connectivity triggers throttled background sync.
    vi.advanceTimersByTime(1000);
    window.dispatchEvent(new Event('online'));
    expect(ota.sync).toHaveBeenCalledTimes(3);

    dispose();
  });

  it('shows live OTA checking/downloading progress in 3 locales via subscribeStatus and falls back to initWebOta sync tracking', async () => {
    const listeners = new Set<(status: OtaStatus) => void>();
    const ota: OtaHostApi = {
      notifyAppReady: vi.fn().mockResolvedValue({
        confirmed: true,
        bundledVersion: '0.2.19',
        activeVersion: '0.2.19',
        isOtaActive: false,
      }),
      sync: vi.fn().mockResolvedValue(null),
      getStatus: vi.fn().mockResolvedValue({
        bundledVersion: '0.2.19',
        activeVersion: '0.2.19',
        isOtaActive: false,
        pendingVersion: null,
        nativeBridgeVersion: 1,
        isSyncing: false,
        syncPhase: 'idle',
      }),
      resetToBundled: vi.fn().mockResolvedValue(true),
      subscribeStatus: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'ios',
      initialSettings: { einkMode: 'off', uiLanguage: 'zh-CN' },
      ota,
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    await waitFor(() => {
      expect(listeners.size).toBe(1);
    });

    const emit = (st: OtaStatus) => {
      act(() => {
        for (const cb of listeners) cb(st);
      });
    };

    emit({
      bundledVersion: '0.2.19',
      activeVersion: '0.2.19',
      isOtaActive: false,
      pendingVersion: null,
      nativeBridgeVersion: 1,
      isSyncing: true,
      syncPhase: 'checking',
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在检查更新…');

    emit({
      bundledVersion: '0.2.19',
      activeVersion: '0.2.19',
      isOtaActive: false,
      pendingVersion: null,
      nativeBridgeVersion: 1,
      isSyncing: true,
      syncPhase: 'downloading',
      syncTargetVersion: '0.2.22',
      syncDownloadedBytes: 300,
      syncTotalBytes: 1000,
    });
    expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新 v0.2.22… 30%');

    fireEvent.click(screen.getByRole('tab', { name: 'English' }));
    await waitFor(() => {
      expect(screen.getByTestId('ota-updating-note').textContent).toBe('Updating to v0.2.22… 30%');
    });

    fireEvent.click(screen.getByRole('tab', { name: '日本語' }));
    await waitFor(() => {
      expect(screen.getByTestId('ota-updating-note').textContent).toBe('v0.2.22 にアップデート中… 30%');
    });

    emit({
      bundledVersion: '0.2.19',
      activeVersion: '0.2.19',
      isOtaActive: false,
      pendingVersion: '0.2.22',
      nativeBridgeVersion: 1,
      isSyncing: false,
      syncPhase: 'idle',
    });
    expect(screen.queryByTestId('ota-updating-note')).toBeNull();
    expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.2.22 準備完了（次回起動時に適用）');

    mounted.unmount();
    container.remove();

    // Legacy fallback: OtaHostApi without subscribeStatus still tracks in-flight sync from initWebOta.
    let resolveSync!: (res: OtaSyncResult) => void;
    const legacyOta: OtaHostApi = {
      notifyAppReady: vi.fn().mockResolvedValue(null),
      sync: vi.fn(
        () =>
          new Promise<OtaSyncResult>((resolve) => {
            resolveSync = resolve;
          }),
      ),
      getStatus: vi.fn().mockResolvedValue({
        bundledVersion: '0.2.19',
        activeVersion: '0.2.19',
        isOtaActive: false,
        pendingVersion: null,
        nativeBridgeVersion: 1,
      }),
      resetToBundled: vi.fn().mockResolvedValue(true),
    };
    const disposeLegacy = initWebOta(legacyOta, { bootDelayMs: 0 });
    await waitFor(() => {
      expect(legacyOta.sync).toHaveBeenCalledTimes(1);
    });
    const c2 = document.createElement('div');
    document.body.appendChild(c2);
    useRouteStore.getState().reset();
    useSettingsStore.getState().reset();
    const h2 = createMockPlatformHost({
      platform: 'ios',
      initialSettings: { einkMode: 'off', uiLanguage: 'zh-CN' },
      ota: legacyOta,
    });
    const m2 = mountMiniBookApp(c2, h2, createMockSpeechPlayer());
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    await waitFor(() => {
      expect(screen.getByTestId('ota-updating-note').textContent).toBe('正在更新…');
    });
    await act(async () => {
      resolveSync({
        status: 'staged',
        bundledVersion: '0.2.19',
        activeVersion: '0.2.19',
        pendingVersion: '0.2.22',
        nativeBridgeVersion: 1,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.2.22 已就绪，下次启动生效');
    });
    disposeLegacy();
    m2.unmount();
    c2.remove();
  });

  it('shows a quiet localized pending-restart note on iOS with zero check-for-updates button', async () => {
    const ota: OtaHostApi = {
      notifyAppReady: vi.fn().mockResolvedValue({
        confirmed: true,
        bundledVersion: '0.2.15',
        activeVersion: '0.2.15',
        isOtaActive: false,
      }),
      sync: vi.fn().mockResolvedValue({
        status: 'already_staged',
        bundledVersion: '0.2.15',
        activeVersion: '0.2.15',
        pendingVersion: '0.2.16',
        nativeBridgeVersion: 1,
      }),
      getStatus: vi.fn().mockResolvedValue({
        bundledVersion: '0.2.15',
        activeVersion: '0.2.15',
        isOtaActive: false,
        pendingVersion: '0.2.16',
        nativeBridgeVersion: 1,
      }),
      resetToBundled: vi.fn().mockResolvedValue(true),
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'ios',
      initialSettings: { einkMode: 'off', uiLanguage: 'zh-CN' },
      ota,
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    await waitFor(() => {
      expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.2.16 已就绪，下次启动生效');
    });

    // Switch to English & Japanese and verify translations.
    fireEvent.click(screen.getByRole('tab', { name: 'English' }));
    await waitFor(() => {
      expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.2.16 ready for next launch');
    });

    fireEvent.click(screen.getByRole('tab', { name: '日本語' }));
    await waitFor(() => {
      expect(screen.getByTestId('ota-pending-note').textContent).toBe('v0.2.16 準備完了（次回起動時に適用）');
    });

    // Zero "Check for Updates" button anywhere in Settings.
    expect(screen.queryByTestId('check-update-btn')).toBeNull();
    expect(screen.queryByRole('button', { name: /check for updates|检查更新|アップデート/i })).toBeNull();
    expect(ota.notifyAppReady).toHaveBeenCalled();

    mounted.unmount();
    container.remove();
  });

  it('hides the OTA pending note when nothing is staged and displays active OTA version', async () => {
    const ota: OtaHostApi = {
      notifyAppReady: vi.fn().mockResolvedValue({
        confirmed: true,
        bundledVersion: '0.2.15',
        activeVersion: '0.2.16',
        isOtaActive: true,
      }),
      sync: vi.fn().mockResolvedValue({
        status: 'up_to_date',
        bundledVersion: '0.2.15',
        activeVersion: '0.2.16',
        pendingVersion: null,
        nativeBridgeVersion: 1,
      }),
      getStatus: vi.fn().mockResolvedValue({
        bundledVersion: '0.2.15',
        activeVersion: '0.2.16',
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
      initialSettings: { einkMode: 'off', uiLanguage: 'en' },
      ota,
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    await waitFor(() => {
      expect(screen.getByText(/Version 0\.2\.16 · Licenses/)).toBeInTheDocument();
    });
    expect(screen.queryByTestId('ota-pending-note')).toBeNull();

    mounted.unmount();
    container.remove();
  });
});
