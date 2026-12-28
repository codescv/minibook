import './theme/styles.css';
import { createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { PlatformHost, SpeechPlayer } from '@minibook/core';
import { App, type AppProps } from './app/App';
import { AppErrorBoundary, type AppErrorBoundaryProps } from './app/ErrorBoundary';
import { useRouteStore } from './app/routes';
import { useSettingsStore } from './host/HostContext';
import { syncDocumentLang } from './i18n';
import { useImportStore } from './library/ImportController';
import { installWebDiagLog } from './settings/web-diag-log';
import { useReadAloudStore } from './speech/ReadAloudController';
import { useSpeechModelStore } from './speech/speech-model-store';
import { useUpdateStore } from './updater/updater';

export interface MountedMiniBookApp {
  unmount(): void;
}

export function mountMiniBookApp(
  container: HTMLElement,
  host: PlatformHost,
  speechPlayer: SpeechPlayer,
): MountedMiniBookApp {
  if (typeof window !== 'undefined') {
    window.__minibookMounted = false;
  }
  installWebDiagLog();
  syncDocumentLang();
  useRouteStore.getState().reset();
  useSettingsStore.getState().reset();
  useImportStore.getState().reset();
  useReadAloudStore.getState().reset();
  useSpeechModelStore.getState().setStatus(null);
  useUpdateStore.getState().reset();

  const root = createRoot(container);
  root.render(createElement(StrictMode, null, createElement(App, { host, speechPlayer })));

  return {
    unmount() {
      root.unmount();
      if (typeof window !== 'undefined') {
        window.__minibookMounted = false;
      }
      useRouteStore.getState().reset();
      useSettingsStore.getState().reset();
      useImportStore.getState().reset();
      useReadAloudStore.getState().reset();
      useSpeechModelStore.getState().setStatus(null);
    },
  };
}

export { App, type AppProps, AppErrorBoundary, type AppErrorBoundaryProps };
export {
  getOtaSyncDisplay,
  initWebOta,
  mergePolledOtaStatus,
  OTA_BOOT_SYNC_DELAY_MS,
  subscribeHostOtaStatus,
  type OtaSyncDisplay,
} from './app/ota';
export {
  DISMISSED_UPDATE_TAG_KEY,
  STARTUP_UPDATE_DELAY_MS,
  STARTUP_UPDATE_THROTTLE_MS,
  useUpdateStore,
  type CheckForUpdateOptions,
  type UpdateStatus,
  type UpdateStoreState,
} from './updater/updater';
export { UpdateBanner } from './updater/UpdateBanner';
export {
  HostProvider,
  useHost,
  useHostContext,
  useSpeechPlayer,
  useSettingsStore,
} from './host/HostContext';
export {
  MockPlatformHost,
  createMockPlatformHost,
  MockSpeechPlayer,
  createMockSpeechPlayer,
  buildDefaultMockFixtures,
  buildSingleFileFiveChapterFixture,
  type MockPlatformHostOptions,
  type MockBookFixture,
  type MockSectionFixture,
} from './host/mock-host';
export {
  WebSpeechPlayer,
  createWebSpeechPlayer,
  type WebSpeechPlayerOptions,
} from './speech/WebSpeechPlayer';
export {
  ReadAloudController,
  resolveEffectiveBookLang,
  useReadAloudStore,
  type ReadAloudStoreState,
} from './speech/ReadAloudController';
export {
  KokoroG2PClient,
  isKokoroCompatibleLang,
  type KokoroG2PClientOptions,
  type MinimalWorkerLike,
} from './speech/KokoroG2PClient';
export {
  KokoroWebEngine,
  type KokoroWebEngineOptions,
} from './speech/KokoroWebEngine';
export {
  KokoroSynthesisCore,
  sliceKokoroVoiceStyle,
  KOKORO_SELF_TEST_IDS,
  KOKORO_SELF_TEST_VOICE,
  type KokoroCoreEnv,
  type KokoroSynthesizePayload,
  type KokoroSynthesizeOutput,
  type OrtRuntimeLike,
  type OrtSessionLike,
  type OrtTensorLike,
} from './speech/kokoro-synthesis-core';
export {
  useSpeechModelStore,
  useSpeechModelStatus,
  SpeechModelUiThrottle,
  computeModelProgressPct,
  stepEinkPct,
  formatSteppedEinkPct,
  formatKokoroVoiceLabel,
  formatModelBackendBadge,
  formatModelErrorInfo,
  getSpeechModelsApi,
  isNaturalSystemVoiceEntry,
  canonicalizeSystemVoiceLang,
  filterAndRankSystemVoices,
  formatSystemVoiceMeta,
  type FilteredSystemVoices,
} from './speech/speech-model-store';
export { QWEN_PRESETS, type QwenPresetItem } from './speech/VoiceSheet';
export { AutoPageTurn, type AutoPageTurnViewAdapter } from './speech/AutoPageTurn';
export {
  copyTextViaExecCommand,
  copyTextWithFallback,
  type CopyTextResult,
} from './reader/clipboard';
export {
  computePaginationGeometry,
  Paginator,
  type PaginationGeometry,
  type PaginationGeometryInput,
} from './reader/Paginator';
export { TextMap, fnv1aHash, type TextMapEntry } from './reader/TextMap';
export { Highlighter, mergeLineRects, type MergedRect } from './reader/Highlighter';
export {
  SectionFrameManager,
  FRAME_CSP_CONTENT,
  resolveFrameSandboxAttribute,
  normalizeAndDetectSectionLang,
  type FilledFrameUnit,
  type FrameGestureCallbacks,
} from './reader/SectionFrame';
export { ResourceUrlScope } from './reader/ResourceUrls';
export {
  buildFrameUserStylesheet,
  computeBookLineHeight,
  resolveBookSerifStack,
  resolveBookSansStack,
} from './reader/user-stylesheet';
export { RefreshController, type RefreshControllerDeps } from './eink/RefreshController';
export { PagedList, type PagedListProps } from './eink/PagedList';
export { FlashOverlay } from './eink/FlashOverlay';
export { freezeAnimatedImages } from './eink/freeze-images';
export {
  useRouteStore,
  registerPageableHandler,
  computeTopmostLayerIsPageable,
  type ScreenName,
  type ActiveSheetKind,
  type ContentsTab,
} from './app/routes';
export {
  dispatchBackNavigation,
  registerBackInterceptor,
  useBackInterceptor,
  installGlobalBackHandler,
} from './app/back';
export {
  computeKeyPolicyVolumePaging,
  handleHardwareKey,
  handleGlobalKeyDown,
  isImeComposingKeyEvent,
} from './app/keymap';
export {
  applyDocumentTheme,
  computeEffectiveEink,
  computeEffectiveVolumeKeyPaging,
  detectPrefersDark,
  resolveActiveThemeColors,
  resolveAppearanceMode,
  resolveEffectiveDark,
  subscribePrefersDark,
  THEME_PALETTES,
  type ActiveThemeColors,
  type ResolvedAppearance,
} from './theme/theme-manager';
export { usePrefersDark } from './theme/use-prefers-dark';
export {
  resolveLocale,
  resolveActiveLocale,
  localeToHtmlLang,
  syncDocumentLang,
  translate,
  useLocale,
  useT,
  type SupportedLocale,
  type I18nKey,
} from './i18n';
export {
  AGENT_FEEDBACK_EMAIL_PLACEHOLDER,
  AGENT_FEEDBACK_EMAIL_STORAGE_KEY,
  AGENT_FEEDBACK_MAX_IMAGE_BYTES,
  AGENT_FEEDBACK_PROJECT_ALIAS,
  buildAgentFeedbackBody,
  buildAgentFeedbackEmail,
  buildAgentFeedbackSubject,
  deriveFeedbackSummary,
  isValidFeedbackEmail,
  readAgentFeedbackAttachment,
  readAgentFeedbackEmail,
  sanitizeAttachmentName,
  writeAgentFeedbackEmail,
  type AgentFeedbackAttachment,
  type AgentFeedbackEmail,
  type AgentFeedbackEmailInput,
} from './settings/agent-feedback';
export {
  WEB_DIAG_DEFAULT_EXPORT_MAX_BYTES,
  WEB_DIAG_DEFAULT_WINDOW_MS,
  WEB_DIAG_MAX_BYTES,
  WEB_DIAG_MAX_ENTRIES,
  exportRecentWebLogs,
  formatLocalIsoTimestamp,
  getWebDiagStats,
  ingestBootDiagArrays,
  installWebDiagLog,
  recordWebDiag,
  redactWebLog,
  resetWebDiagLogForTests,
  uninstallWebDiagLogForTests,
} from './settings/web-diag-log';
