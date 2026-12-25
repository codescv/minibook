import { Capacitor, registerPlugin } from '@capacitor/core';
import type { OtaHostApi, OtaReadyResult, OtaStatus, OtaSyncResult } from '@minibook/core';

export interface MiniBookOtaPlugin {
  notifyAppReady(): Promise<OtaReadyResult>;
  sync(): Promise<OtaSyncResult>;
  getStatus(): Promise<OtaStatus>;
  resetToBundled(): Promise<{ ok: boolean }>;
}

export const NativeOta = registerPlugin<MiniBookOtaPlugin>('MiniBookOta');

/** Minimum interval between silent foreground OTA checks after a successful check (30 min). */
export const OTA_FOREGROUND_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
/** Short retry backoff after a transient network/offline OTA check failure (60 seconds). */
export const OTA_ERROR_RETRY_BACKOFF_MS = 60 * 1000;
/** Delay after cold boot before firing the silent background OTA check. */
export const OTA_BOOT_SYNC_DELAY_MS = 2_500;

let lastSuccessfulSyncAt = 0;
let lastFailedSyncAt = 0;
let readyNotified = false;

function isNativePlatform(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/** Reset module-level throttling state (for unit tests). */
export function resetOtaClientState(): void {
  lastSuccessfulSyncAt = 0;
  lastFailedSyncAt = 0;
  readyNotified = false;
}

/**
 * Confirms to the native OTA watchdog that the web app mounted cleanly.
 * Safe no-op on Web / Desktop / older native shells without `MiniBookOta`.
 */
export async function notifyOtaAppReady(): Promise<OtaReadyResult | null> {
  if (!isNativePlatform() || readyNotified) return null;
  readyNotified = true;
  try {
    return await NativeOta.notifyAppReady();
  } catch {
    readyNotified = false;
    return null;
  }
}

/**
 * Silently checks the signed OTA manifest and downloads any newer compatible bundle to take
 * effect on the next cold launch. Never throws or interrupts active UI.
 */
export async function syncOtaInBackground(options?: {
  readonly force?: boolean;
  readonly now?: number;
}): Promise<OtaSyncResult | null> {
  if (!isNativePlatform()) return null;
  const now = options?.now ?? Date.now();
  if (!options?.force) {
    if (lastSuccessfulSyncAt > 0 && now - lastSuccessfulSyncAt < OTA_FOREGROUND_SYNC_COOLDOWN_MS) {
      return null;
    }
    if (lastFailedSyncAt > 0 && now - lastFailedSyncAt < OTA_ERROR_RETRY_BACKOFF_MS) {
      return null;
    }
  }
  try {
    const res = await NativeOta.sync();
    if (res && res.status !== 'error') {
      lastSuccessfulSyncAt = now;
      lastFailedSyncAt = 0;
    } else {
      lastFailedSyncAt = now;
    }
    return res;
  } catch {
    lastFailedSyncAt = now;
    return null;
  }
}

/** Reads the current native OTA state (bundled, active, and staged next-launch version). */
export async function getOtaStatus(): Promise<OtaStatus | null> {
  if (!isNativePlatform()) return null;
  try {
    const raw = await NativeOta.getStatus();
    if (!raw || typeof raw !== 'object') return null;
    const pending =
      typeof raw.pendingVersion === 'string' && raw.pendingVersion.trim()
        ? raw.pendingVersion.trim()
        : null;
    return {
      bundledVersion: String(raw.bundledVersion ?? ''),
      activeVersion: String(raw.activeVersion ?? ''),
      isOtaActive: Boolean(raw.isOtaActive),
      pendingVersion: pending,
      nativeBridgeVersion: Number(raw.nativeBridgeVersion ?? 0),
      ...(typeof raw.manifestUrl === 'string' ? { manifestUrl: raw.manifestUrl } : {}),
    };
  } catch {
    return null;
  }
}

/** Clears active/staged OTA bundles so the next cold launch falls back to the binary bundle. */
export async function resetOtaToBundled(): Promise<boolean> {
  if (!isNativePlatform()) return false;
  try {
    const res = await NativeOta.resetToBundled();
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

/** Returns an `OtaHostApi` backed by the native `MiniBookOta` Capacitor plugin. */
export function createNativeOtaHostApi(): OtaHostApi {
  return {
    notifyAppReady: () => notifyOtaAppReady(),
    sync: (options) => syncOtaInBackground(options),
    getStatus: () => getOtaStatus(),
    resetToBundled: () => resetOtaToBundled(),
  };
}
