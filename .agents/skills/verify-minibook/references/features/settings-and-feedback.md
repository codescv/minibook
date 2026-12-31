---
feature: settings-and-feedback
watches:
  - packages/ui/src/settings/**
  - packages/ui/src/updater/**
  - packages/ui/src/app/ota.ts
  - packages/ui/src/app/ErrorBoundary.tsx
  - e2e/agent-feedback.spec.ts
  - e2e/smoke-all.spec.ts
---

# Settings & Agent Feedback (`@settings-and-feedback`)

## User-Facing Cues
- `SettingsScreen` contains two focused sections (`READING` and `ABOUT`), backed by `PagedList` for zero-scroll E-Ink support: UI Language (`System Default` / `中文` / `English` / `日本語`), E-Ink mode (`Auto` / `On` / `Off`), Android volume-key paging, Keep screen on (or E-Ink Full refresh & Text boldness), Storage usage, Agent Feedback, Android-only App Update (GitHub Releases APK OTA), and Version · Licenses.
- Tapping `Agent Feedback` opens `AgentFeedbackSheet` with recipient email input + Save, summary/title & details fields, live `minibook: [v<ver>] <summary>` subject preview, optional image attachment, and default-ON 10-minute diagnostic log toggle (with automatic secret redaction).
- On Android, `UpdateBanner` surfaces newer GitHub Releases APK updates cleanly above the Library shelf (strictly hidden on iOS and Desktop), with 1-tap download + verification + direct installer launch.

## Selectors (`data-testid`)
- Settings root & rows: `data-testid="settings-screen"`, `data-testid="settings-clear-cache-btn"`, `data-testid="open-agent-feedback-btn"`, `data-testid="agent-feedback-status"`, `data-testid="ota-pending-note"`, `data-testid="settings-update-section"`, `data-testid="update-status-text"`, `data-testid="check-update-btn"`, `data-testid="download-update-btn"`, `data-testid="install-update-btn"`, `data-testid="settings-update-progress"`, `data-testid="update-release-notes"`.
- Library update banner: `data-testid="update-banner"`, `data-testid="update-banner-progress"`, `data-testid="update-banner-action-btn"`, `data-testid="update-banner-install-btn"`, `data-testid="update-banner-dismiss-btn"`.
- Agent Feedback sheet: `data-testid="agent-feedback-dialog"`, `data-testid="agent-feedback-email-input"`, `data-testid="agent-feedback-email-error"`, `data-testid="agent-feedback-summary-input"`, `data-testid="agent-feedback-summary-error"`, `data-testid="agent-feedback-details-input"`, `data-testid="agent-feedback-subject-preview"`, `data-testid="agent-feedback-image"`, `data-testid="agent-feedback-image-input"`, `data-testid="agent-feedback-add-image-btn"`, `data-testid="agent-feedback-image-name"`, `data-testid="agent-feedback-remove-image-btn"`, `data-testid="agent-feedback-include-logs-row"`, `data-testid="agent-feedback-include-logs"`, `data-testid="agent-feedback-inline-notice"`, `data-testid="cancel-agent-feedback-btn"`, `data-testid="save-agent-feedback-email-btn"`, `data-testid="send-agent-feedback-btn"`.
- Error recovery card: `data-testid="boot-error-card"`.

## Shortcuts & Gestures
- `Escape` closes `AgentFeedbackSheet` or Licenses sheet first, then navigates back from Settings to Library.

## Observable Invariants
- Default-ON diagnostic log attachment never bypasses the summary/details validation gate (`agent-feedback-summary-error`).
- Rapid double-clicking Send (`send-agent-feedback-btn`) is synchronously locked in-flight so only one feedback dispatch fires before completion or unlock on failure.
- Rapid double-clicking Storage Clear (`settings-clear-cache-btn`) is synchronously locked in-flight (`disabled` + `aria-busy`) so only one `clearCache()` call fires, and failures show a non-modal `.mb-notice-banner` error and unlock for retry without unhandled promise rejections.
- Native feedback dispatch redacts secrets (e.g. `password=<redacted>`) in `webLogText`; turning diagnostic logs OFF without an image falls back cleanly to `mailto:` via `host.files.openExternal`.
- Settings screen renders cleanly in Light, Dark, and E-Ink modes with zero `console.error`, zero `pageerror`, and zero horizontal overflow; Android APK updater is hidden on iOS and Desktop.

## Gotchas
- `ota-pending-note` only appears when `host.ota.getStatus()` reports a staged `pendingVersion`.
- All TTS / Voice settings live inside the Reader `VoiceSheet`, never in `SettingsScreen`.

## Source Anchors
- `packages/ui/src/settings/SettingsScreen.tsx`
- `packages/ui/src/settings/AgentFeedbackSheet.tsx`
- `packages/ui/src/settings/agent-feedback.ts`
- `packages/ui/src/settings/web-diag-log.ts`
- `packages/ui/src/updater/updater.ts`
- `packages/ui/src/updater/UpdateBanner.tsx`
- `packages/ui/src/app/ErrorBoundary.tsx`
- `e2e/agent-feedback.spec.ts`
