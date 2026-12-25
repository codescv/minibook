import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OtaHostApi } from '@minibook/core';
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

    dispose();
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
