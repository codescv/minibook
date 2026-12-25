/**
 * Android in-app APK OTA updater store & actions (`codescv/minibook`).
 *
 * - Strictly Android-only (`host.info.platform === 'android'`); completely inert on iOS & Desktop.
 * - Compares GitHub Releases (`api.github.com` -> `/releases?per_page=5` -> `releases.atom`)
 *   against the installed native binary version (`host.ota.getStatus().bundledVersion || host.info.appVersion`),
 *   so an active Web OTA bundle never masks a newer native APK release.
 * - Single tap on Update streams the signed APK natively into `<cacheDir>/updates/`, verifies
 *   ZIP/APK structure + optional `SHA256SUMS.txt` + packageName/versionCode + signing certificate
 *   match, and launches the Android system installer directly (or opens unknown-sources settings
 *   and auto-resumes via `apkInstallResumed` on `MainActivity.onResume()`).
 * - Gracefully falls back to `host.files.openExternal` if an older native APK lacks
 *   `downloadAndInstallApk` (`UNIMPLEMENTED`).
 */
import { create } from 'zustand';
import {
  CURRENT_APP_VERSION,
  compareSemver,
  fetchLatestRelease,
  isAllowedGithubReleaseUrl,
  type PlatformHost,
  type ReleaseFetchFn,
  type ReleaseInfo,
  type Unsubscribe,
} from '@minibook/core';

export const DISMISSED_UPDATE_TAG_KEY = 'minibook:update:dismissedTag';
export const STARTUP_UPDATE_THROTTLE_MS = 5 * 60_000;
export const STARTUP_UPDATE_DELAY_MS = 3_000;

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready-to-install'
  | 'error';

export interface CheckForUpdateOptions {
  readonly silent?: boolean | undefined;
  readonly throttleMs?: number | undefined;
  readonly fetchImpl?: ReleaseFetchFn | undefined;
}

export interface UpdateStoreState {
  readonly status: UpdateStatus;
  readonly currentVersion: string;
  readonly release: ReleaseInfo | undefined;
  readonly progressPercent: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly downloadedFilePath: string | undefined;
  readonly needsPermission: boolean;
  readonly installerLaunched: boolean;
  readonly error: string | undefined;
  readonly dismissedTag: string;
  readonly lastCheckedAt: number | undefined;
  checkForUpdate(host: PlatformHost, options?: CheckForUpdateOptions): Promise<ReleaseInfo | undefined>;
  downloadUpdate(host: PlatformHost): Promise<void>;
  installDownloadedApk(host: PlatformHost): Promise<void>;
  dismiss(tagName: string): void;
  reset(): void;
}

let installResumedUnsub: Unsubscribe | undefined;

function clearInstallResumedListener(): void {
  const unsub = installResumedUnsub;
  installResumedUnsub = undefined;
  if (unsub) {
    try {
      unsub();
    } catch {
      // ignore cleanup errors
    }
  }
}

function readDismissedTag(): string {
  try {
    return typeof localStorage !== 'undefined'
      ? (localStorage.getItem(DISMISSED_UPDATE_TAG_KEY) ?? '')
      : '';
  } catch {
    return '';
  }
}

function writeDismissedTag(tag: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      if (tag) {
        localStorage.setItem(DISMISSED_UPDATE_TAG_KEY, tag);
      } else {
        localStorage.removeItem(DISMISSED_UPDATE_TAG_KEY);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function isUnimplementedBridgeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && code.toUpperCase() === 'UNIMPLEMENTED') return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === 'string' && /not implemented|unimplemented/i.test(msg);
}

function buildHostReleaseFetch(host: PlatformHost): ReleaseFetchFn | undefined {
  const fetchText = host.updater?.fetchText;
  if (typeof fetchText !== 'function') return undefined;
  return async (url, init) => {
    try {
      const res = await fetchText(url, init?.headers);
      const ok = res.status >= 200 && res.status < 300;
      return {
        ok,
        status: res.status,
        async json() {
          return JSON.parse(res.body);
        },
        async text() {
          return res.body;
        },
      };
    } catch {
      if (typeof globalThis.fetch === 'function') {
        return globalThis.fetch(url, init);
      }
      throw new Error('Network request failed');
    }
  };
}

function resolveSafeExternalReleaseUrl(release: ReleaseInfo): string {
  if (release.apkUrl && isAllowedGithubReleaseUrl(release.apkUrl)) {
    return release.apkUrl;
  }
  if (isAllowedGithubReleaseUrl(release.htmlUrl)) {
    return release.htmlUrl;
  }
  return `https://github.com/codescv/minibook/releases/tag/${encodeURIComponent(release.tagName)}`;
}

function watchInstallResumed(
  host: PlatformHost,
  set: (partial: Partial<UpdateStoreState>) => void,
): void {
  if (installResumedUnsub || !host.updater?.onInstallResumed) return;
  try {
    installResumedUnsub = host.updater.onInstallResumed((ev) => {
      set({
        needsPermission: false,
        installerLaunched: ev.installerLaunched !== false,
      });
      clearInstallResumedListener();
    });
  } catch {
    installResumedUnsub = undefined;
  }
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: 'idle',
  currentVersion: CURRENT_APP_VERSION,
  release: undefined,
  progressPercent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  downloadedFilePath: undefined,
  needsPermission: false,
  installerLaunched: false,
  error: undefined,
  dismissedTag: readDismissedTag(),
  lastCheckedAt: undefined,

  async checkForUpdate(host, options) {
    if (host.info.platform !== 'android') {
      return undefined;
    }
    const state = get();
    if (state.status === 'checking' || state.status === 'downloading') {
      return state.release;
    }
    const now = Date.now();
    if (
      options?.throttleMs !== undefined &&
      options.throttleMs > 0 &&
      state.lastCheckedAt !== undefined &&
      now - state.lastCheckedAt < options.throttleMs
    ) {
      return state.release;
    }

    // Compare GitHub APK releases against the installed native binary (`bundledVersion`), not an
    // active Web OTA bundle version, so newer native APKs are never hidden.
    const otaStatus = host.ota ? await host.ota.getStatus().catch(() => null) : null;
    const currentVersion =
      otaStatus?.bundledVersion || host.info.appVersion || CURRENT_APP_VERSION;

    set({
      status: 'checking',
      currentVersion,
      error: undefined,
      dismissedTag: readDismissedTag(),
    });

    try {
      const fetchFn = options?.fetchImpl ?? buildHostReleaseFetch(host);
      const release = await fetchLatestRelease(
        fetchFn,
        host.updater?.fetchText ? { userAgent: `MiniBook/${currentVersion}` } : undefined,
      );
      const checkedAt = Date.now();
      const hasUpdate = compareSemver(release.version, currentVersion) > 0;

      if (hasUpdate) {
        set({
          status: 'available',
          currentVersion,
          release,
          lastCheckedAt: checkedAt,
          error: undefined,
        });
      } else {
        set({
          status: 'up-to-date',
          currentVersion,
          release: undefined,
          lastCheckedAt: checkedAt,
          error: undefined,
        });
      }
      return release;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        status: 'error',
        currentVersion,
        error: msg,
        lastCheckedAt: Date.now(),
      });
      return undefined;
    }
  },

  async downloadUpdate(host) {
    if (host.info.platform !== 'android') return;
    const { release, status } = get();
    if (!release || status === 'downloading') return;

    const updater = host.updater;
    if (updater?.downloadAndInstallApk && release.apkUrl) {
      set({
        status: 'downloading',
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: release.apkSizeBytes ?? 0,
        needsPermission: false,
        installerLaunched: false,
        error: undefined,
      });
      clearInstallResumedListener();
      // Attach BEFORE calling native so a fast return from Android unknown-apps Settings (or
      // backgrounded download resume) can never fire `apkInstallResumed` before JS is listening.
      watchInstallResumed(host, set);

      let unsubProgress: Unsubscribe | undefined;
      try {
        if (updater.onDownloadProgress) {
          unsubProgress = updater.onDownloadProgress((ev) => {
            set({
              downloadedBytes: ev.downloadedBytes,
              totalBytes: ev.totalBytes > 0 ? ev.totalBytes : (release.apkSizeBytes ?? 0),
              progressPercent: ev.percent,
            });
          });
        }

        const res = await updater.downloadAndInstallApk({
          url: release.apkUrl,
          version: release.version,
          ...(release.apkSizeBytes !== undefined ? { expectedSize: release.apkSizeBytes } : {}),
          ...(release.apkName ? { apkName: release.apkName } : {}),
          ...(release.sha256SumsUrl ? { sha256SumsUrl: release.sha256SumsUrl } : {}),
        });

        const needsPermission = Boolean(res.needsPermission);
        const installerLaunched = Boolean(res.installerLaunched) && !needsPermission;
        set({
          status: 'ready-to-install',
          progressPercent: 100,
          downloadedFilePath: res.filePath,
          needsPermission,
          installerLaunched,
          error: undefined,
        });

        if (installerLaunched) {
          clearInstallResumedListener();
        }
      } catch (err) {
        clearInstallResumedListener();
        if (isUnimplementedBridgeError(err)) {
          set({ status: 'available', progressPercent: 0, error: undefined });
          await host.files.openExternal(resolveSafeExternalReleaseUrl(release));
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        set({ status: 'error', error: msg });
      } finally {
        if (unsubProgress) {
          try {
            unsubProgress();
          } catch {
            // ignore
          }
        }
      }
      return;
    }

    await host.files.openExternal(resolveSafeExternalReleaseUrl(release));
  },

  async installDownloadedApk(host) {
    if (host.info.platform !== 'android') return;
    const { downloadedFilePath } = get();
    if (downloadedFilePath && host.updater?.installApkFile) {
      clearInstallResumedListener();
      watchInstallResumed(host, set);
      try {
        const res = await host.updater.installApkFile({ filePath: downloadedFilePath });
        const needsPermission = Boolean(res.needsPermission);
        const installerLaunched = Boolean(res.installerLaunched) && !needsPermission;
        set({
          needsPermission,
          installerLaunched,
          error: undefined,
        });
        if (installerLaunched) {
          clearInstallResumedListener();
        }
        return;
      } catch (err) {
        clearInstallResumedListener();
        const msg = err instanceof Error ? err.message : String(err);
        set({ status: 'error', error: msg });
        return;
      }
    }
    await get().downloadUpdate(host);
  },

  dismiss(tagName) {
    writeDismissedTag(tagName);
    set({ dismissedTag: tagName });
  },

  reset() {
    clearInstallResumedListener();
    set({
      status: 'idle',
      currentVersion: CURRENT_APP_VERSION,
      release: undefined,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadedFilePath: undefined,
      needsPermission: false,
      installerLaunched: false,
      error: undefined,
      dismissedTag: readDismissedTag(),
      lastCheckedAt: undefined,
    });
  },
}));
