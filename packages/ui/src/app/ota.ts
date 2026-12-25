import type { OtaHostApi } from '@minibook/core';

/** Delay after cold boot before firing the silent background OTA check. */
export const OTA_BOOT_SYNC_DELAY_MS = 2_500;

const FOREGROUND_DEBOUNCE_MS = 500;

interface CapacitorAppLike {
  addListener?: (
    event: 'appStateChange',
    cb: (state: { isActive: boolean }) => void,
  ) => Promise<{ remove?: () => void | Promise<void> }> | { remove?: () => void | Promise<void> };
}

/**
 * Silent next-launch Web OTA boot hook:
 * 1. Immediately confirms healthy mount (`notifyAppReady()`) to cancel the native startup rollback
 *    watchdog.
 * 2. Schedules a quiet background `sync({ force: true })` shortly after first paint.
 * 3. Re-checks silently on foreground return (throttled by the host OTA bridge).
 */
export function initWebOta(
  ota: OtaHostApi | undefined,
  options?: { readonly bootDelayMs?: number },
): () => void {
  if (!ota) return () => {};

  let disposed = false;
  let lastForegroundAt = 0;
  let appStateHandle: { remove?: () => void | Promise<void> } | null = null;

  void Promise.resolve(ota.notifyAppReady()).catch(() => {});

  const delayMs = options?.bootDelayMs ?? OTA_BOOT_SYNC_DELAY_MS;
  const bootTimer = setTimeout(() => {
    if (!disposed) {
      void Promise.resolve(ota.sync({ force: true })).catch(() => {});
    }
  }, delayMs);

  const onForeground = (): void => {
    if (disposed) return;
    const now = Date.now();
    if (now - lastForegroundAt < FOREGROUND_DEBOUNCE_MS) return;
    lastForegroundAt = now;
    void Promise.resolve(ota.sync()).catch(() => {});
  };

  const onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
      onForeground();
    }
  };

  const onPageShow = (ev: PageTransitionEvent): void => {
    if (ev.persisted && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
      onForeground();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', onPageShow);
    const capApp = (
      window as unknown as {
        Capacitor?: { Plugins?: { App?: CapacitorAppLike } };
      }
    ).Capacitor?.Plugins?.App;
    if (typeof capApp?.addListener === 'function') {
      void Promise.resolve(
        capApp.addListener('appStateChange', ({ isActive }) => {
          if (isActive) onForeground();
        }),
      )
        .then((handle) => {
          if (disposed) void handle?.remove?.();
          else appStateHandle = handle;
        })
        .catch(() => {});
    }
  }

  return () => {
    disposed = true;
    clearTimeout(bootTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pageshow', onPageShow);
    }
    void appStateHandle?.remove?.();
  };
}
