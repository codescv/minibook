import type { ReactElement } from 'react';
import { IconButton } from '../components/IconButton';
import { CloseIcon, DownloadIcon } from '../components/icons';
import { useHostContext } from '../host/HostContext';
import { useT } from '../i18n';
import { stepEinkPct } from '../speech/speech-model-store';
import { useUpdateStore } from './updater';

function formatBytesMb(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function summarizeNotes(notes: string): string {
  const firstLine = notes
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, '').trim())
    .find((line) => line.length > 0 && !line.startsWith('```'));
  if (!firstLine) return '';
  return firstLine.length > 110 ? `${firstLine.slice(0, 107)}…` : firstLine;
}

/**
 * Calm, minimalist update banner surfaced on the Android Library screen when a newer APK
 * release is available on GitHub (`codescv/minibook`).
 *
 * - Strictly Android-only (`host.info.platform === 'android'`); renders nothing on iOS or Desktop.
 * - Fully compliant with E-Ink 1-bit mode (`isEink` renders discrete stepped text progress,
 *   zero animated bars, 2px borders, strict `#FFFFFF`/`#000000`).
 * - Single tap downloads, verifies (ZIP + SHA-256 + signing cert), and launches the system
 *   installer directly.
 */
export function UpdateBanner(): ReactElement | null {
  const t = useT();
  const { host, isEink } = useHostContext();

  const status = useUpdateStore((s) => s.status);
  const release = useUpdateStore((s) => s.release);
  const dismissedTag = useUpdateStore((s) => s.dismissedTag);
  const progressPercent = useUpdateStore((s) => s.progressPercent);
  const downloadedBytes = useUpdateStore((s) => s.downloadedBytes);
  const totalBytes = useUpdateStore((s) => s.totalBytes);
  const needsPermission = useUpdateStore((s) => s.needsPermission);
  const installerLaunched = useUpdateStore((s) => s.installerLaunched);
  const downloadUpdate = useUpdateStore((s) => s.downloadUpdate);
  const installDownloadedApk = useUpdateStore((s) => s.installDownloadedApk);
  const dismiss = useUpdateStore((s) => s.dismiss);

  if (host.info.platform !== 'android') return null;
  if (!release) return null;

  const actionable =
    status === 'available' || status === 'downloading' || status === 'ready-to-install';
  if (!actionable) return null;
  if (
    (status === 'available' || status === 'ready-to-install') &&
    dismissedTag === release.tagName
  ) {
    return null;
  }

  const summary = summarizeNotes(release.notes);
  const sizeBadge =
    release.apkSizeBytes && release.apkSizeBytes > 0
      ? ` · ${formatBytesMb(release.apkSizeBytes)}`
      : '';
  const rawPct = progressPercent >= 0 ? Math.min(100, Math.round(progressPercent)) : -1;
  const displayPct = rawPct >= 0 ? (isEink ? stepEinkPct(rawPct) : rawPct) : -1;

  return (
    <section
      className="mb-update-banner"
      role="region"
      aria-label={t('updateBannerTitle', { version: release.version })}
      data-testid="update-banner"
    >
      <div className="mb-update-banner-icon" aria-hidden="true">
        <DownloadIcon />
      </div>

      <div className="mb-update-banner-body">
        <div className="mb-update-banner-headline">
          <span className="mb-badge">{t('updateNewBadge')}</span>
          <span className="mb-update-banner-title">
            {t('updateBannerTitle', { version: release.version })}
            {sizeBadge}
          </span>
        </div>

        {status === 'downloading' ? (
          <div className="mb-update-banner-progress" data-testid="update-banner-progress">
            <div className="mb-list-row-meta">
              {displayPct >= 0
                ? t('updateDownloadingPct', { pct: displayPct })
                : t('updateConnecting')}
              {!isEink && downloadedBytes > 0
                ? ` · ${formatBytesMb(downloadedBytes)}${
                    totalBytes > 0 ? ` / ${formatBytesMb(totalBytes)}` : ''
                  }`
                : ''}
            </div>
            {!isEink && displayPct >= 0 && (
              <div className="mb-progress-track" data-block="true">
                <div className="mb-progress-fill" style={{ width: `${displayPct}%` }} />
              </div>
            )}
          </div>
        ) : status === 'ready-to-install' ? (
          <div className="mb-list-row-meta">
            {needsPermission
              ? t('updateNeedsPermission', { version: release.version })
              : installerLaunched
                ? t('updateInstallerLaunched', { version: release.version })
                : t('updateReadyToInstall', { version: release.version })}
          </div>
        ) : summary ? (
          <div className="mb-list-row-meta mb-update-banner-summary">{summary}</div>
        ) : null}
      </div>

      <div className="mb-update-banner-actions">
        {status === 'ready-to-install' ? (
          <button
            type="button"
            className="mb-primary-btn mb-update-action-btn"
            data-testid="update-banner-install-btn"
            onClick={() => {
              void installDownloadedApk(host);
            }}
          >
            {needsPermission ? t('updateGrantAndInstall') : t('updateInstallApk')}
          </button>
        ) : (
          <button
            type="button"
            className="mb-primary-btn mb-update-action-btn"
            disabled={status === 'downloading'}
            data-testid="update-banner-action-btn"
            onClick={() => {
              void downloadUpdate(host);
            }}
          >
            {status === 'downloading'
              ? displayPct >= 0
                ? `${displayPct}%`
                : t('updateCheckingShort')
              : t('updateNow')}
          </button>
        )}

        {status !== 'downloading' && (
          <IconButton
            label={t('updateLater')}
            data-testid="update-banner-dismiss-btn"
            onClick={() => dismiss(release.tagName)}
          >
            <CloseIcon />
          </IconButton>
        )}
      </div>
    </section>
  );
}
