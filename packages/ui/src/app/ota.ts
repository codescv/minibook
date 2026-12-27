import type { OtaHostApi, OtaStatus, OtaSyncResult } from '@minibook/core';

/** Delay after cold boot before firing the silent background OTA check. */
export const OTA_BOOT_SYNC_DELAY_MS = 2_500;

const FOREGROUND_DEBOUNCE_MS = 500;

export type OtaSyncDisplay =
  | { readonly kind: 'updating'; readonly version: string | null; readonly percent: number | null }
  | { readonly kind: 'checking' }
  | { readonly kind: 'pending'; readonly version: string };

interface CapacitorAppLike {
  addListener?: (
    event: 'appStateChange',
    cb: (state: { isActive: boolean }) => void,
  ) => Promise<{ remove?: () => void | Promise<void> }> | { remove?: () => void | Promise<void> };
}

interface FallbackTracker {
  readonly listeners: Set<(status: OtaStatus) => void>;
  syncing: boolean;
  status: OtaStatus | null;
}

const fallbackTrackers = new WeakMap<OtaHostApi, FallbackTracker>();

function getFallbackTracker(ota: OtaHostApi): FallbackTracker {
  let tracker = fallbackTrackers.get(ota);
  if (!tracker) {
    tracker = { listeners: new Set(), syncing: false, status: null };
    fallbackTrackers.set(ota, tracker);
  }
  return tracker;
}

function emptyStatus(): OtaStatus {
  return {
    bundledVersion: '',
    activeVersion: '',
    isOtaActive: false,
    pendingVersion: null,
    nativeBridgeVersion: 0,
  };
}

function emitFallback(tracker: FallbackTracker, next: OtaStatus): void {
  tracker.status = next;
  for (const listener of tracker.listeners) {
    try {
      listener(next);
    } catch {
      // ignore subscriber errors
    }
  }
}

function resolvePendingAfterSync(res: OtaSyncResult, prevPending: string | null): string | null {
  if (typeof res.pendingVersion === 'string') return res.pendingVersion.trim() || null;
  if (res.pendingVersion === null) return null;
  if (res.status === 'staged' || res.status === 'already_staged') {
    return (typeof res.latestVersion === 'string' && res.latestVersion.trim()) || prevPending;
  }
  return null;
}

/** Derives the compact Settings status label model for the current OTA snapshot. */
export function getOtaSyncDisplay(status: OtaStatus | null): OtaSyncDisplay | null {
  if (!status) return null;
  const pending = status.pendingVersion?.trim() || null;
  const target = status.syncTargetVersion?.trim() || null;
  const phase = status.syncPhase;
  const syncing = Boolean(status.isSyncing) || (phase !== undefined && phase !== 'idle');
  if (syncing) {
    if (phase === 'downloading' || phase === 'installing') {
      let percent: number | null = null;
      if (
        phase === 'downloading' &&
        typeof status.syncTotalBytes === 'number' &&
        status.syncTotalBytes > 0 &&
        typeof status.syncDownloadedBytes === 'number' &&
        status.syncDownloadedBytes > 0
      ) {
        percent = Math.min(
          100,
          Math.max(0, Math.round((status.syncDownloadedBytes / status.syncTotalBytes) * 100)),
        );
      }
      return { kind: 'updating', version: target, percent };
    }
    if (pending) return { kind: 'pending', version: pending };
    if (phase === 'checking') return { kind: 'checking' };
    return { kind: 'updating', version: target, percent: null };
  }
  if (pending) return { kind: 'pending', version: pending };
  return null;
}

/** Merges a polled `getStatus()` result without discarding live syncing metadata from subscriptions. */
export function mergePolledOtaStatus(prev: OtaStatus | null, polled: OtaStatus): OtaStatus {
  if (polled.isSyncing !== undefined || polled.syncPhase !== undefined) {
    return polled;
  }
  if (prev?.isSyncing) {
    return {
      ...polled,
      isSyncing: true,
      ...(prev.syncPhase !== undefined ? { syncPhase: prev.syncPhase } : {}),
      ...(prev.syncTargetVersion !== undefined ? { syncTargetVersion: prev.syncTargetVersion } : {}),
      ...(prev.syncDownloadedBytes !== undefined
        ? { syncDownloadedBytes: prev.syncDownloadedBytes }
        : {}),
      ...(prev.syncTotalBytes !== undefined ? { syncTotalBytes: prev.syncTotalBytes } : {}),
    };
  }
  return polled;
}

/** Subscribes to live OTA status updates from `ota.subscribeStatus`, or falls back to `initWebOta` tracking. */
export function subscribeHostOtaStatus(
  ota: OtaHostApi,
  listener: (status: OtaStatus) => void,
): () => void {
  if (typeof ota.subscribeStatus === 'function') {
    return ota.subscribeStatus(listener);
  }
  const tracker = getFallbackTracker(ota);
  tracker.listeners.add(listener);
  if (tracker.status) {
    try {
      listener(tracker.status);
    } catch {
      // ignore subscriber errors
    }
  }
  return () => {
    tracker.listeners.delete(listener);
  };
}

function runTrackedSync(
  ota: OtaHostApi,
  options?: { readonly force?: boolean; readonly now?: number },
): void {
  const invoke = () => (options ? ota.sync(options) : ota.sync());
  if (typeof ota.subscribeStatus === 'function') {
    try {
      void Promise.resolve(invoke()).catch(() => {});
    } catch {
      // ignore sync errors
    }
    return;
  }
  const tracker = getFallbackTracker(ota);
  let pending: Promise<OtaSyncResult | null>;
  try {
    pending = Promise.resolve(invoke());
  } catch {
    return;
  }
  tracker.syncing = true;
  emitFallback(tracker, {
    ...(tracker.status ?? emptyStatus()),
    isSyncing: true,
  });
  void pending
    .then((res) => {
      tracker.syncing = false;
      const prev = tracker.status ?? emptyStatus();
      if (res && res.status !== 'error' && res.status !== 'in_progress') {
        emitFallback(tracker, {
          ...prev,
          bundledVersion: res.bundledVersion || prev.bundledVersion,
          activeVersion: res.activeVersion || prev.activeVersion,
          pendingVersion: resolvePendingAfterSync(res, prev.pendingVersion),
          nativeBridgeVersion: Number.isFinite(Number(res.nativeBridgeVersion))
            ? Number(res.nativeBridgeVersion)
            : prev.nativeBridgeVersion,
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      } else {
        emitFallback(tracker, {
          ...prev,
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      }
    })
    .catch(() => {
      tracker.syncing = false;
      const prev = tracker.status ?? emptyStatus();
      emitFallback(tracker, {
        ...prev,
        isSyncing: false,
        syncPhase: 'idle',
        syncTargetVersion: null,
        syncDownloadedBytes: null,
        syncTotalBytes: null,
      });
    });
}

/**
 * Silent next-launch Web OTA boot hook:
 * 1. Immediately confirms healthy mount (`notifyAppReady()`) to cancel the native startup rollback
 *    watchdog.
 * 2. Schedules a quiet background `sync({ force: true })` shortly after first paint.
 * 3. Re-checks silently on foreground return or network recovery (throttled by the host OTA bridge).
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
      runTrackedSync(ota, { force: true });
    }
  }, delayMs);

  const onForeground = (): void => {
    if (disposed) return;
    const now = Date.now();
    if (now - lastForegroundAt < FOREGROUND_DEBOUNCE_MS) return;
    lastForegroundAt = now;
    runTrackedSync(ota);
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

  const onOnline = (): void => {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      onForeground();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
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
      window.removeEventListener('online', onOnline);
    }
    void appStateHandle?.remove?.();
  };
}
