/**
 * Authoritative TypeScript contract for `@CapacitorPlugin(name = "MiniBook")`
 * (`ARCHITECTURE.md` §3.2, §3.3, §8.5–§8.6, §9).
 *
 * Shared 1-to-1 across:
 *   1. `@minibook/host-android` (`MiniBookPlugin.java`)
 *   2. iOS Google3 host (`//experimental/users/chii/ios/minibook` `MiniBookPlugin.swift`)
 *
 * Capacitor's native bridge dispatches flat method names (`MiniBookNativeBridge`: `fsRead`,
 * `fsWriteAtomic`, `speechEnqueue`, `deviceFullRefresh`, …) and resolves JSON objects (`JSObject` /
 * `[String: Any]`). `wrapNativeBridge()` adapts that flat Capacitor surface into the structured
 * `MiniBookPlugin` (`fs.*`, `import.*`, `http.*`, `socket.*`, `speech.*`, `device.*`, `secrets.*`)
 * described in `ARCHITECTURE.md` §3.2.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { createWebFallbackMiniBookBridge } from './web-bridge-fallback.js';
import type {
  ApkDownloadAndInstallRequest,
  ApkDownloadProgress,
  ApkInstallResult,
  ApkInstallResumed,
  DeviceInfo,
  EpochMs,
  HardwareKey,
  KeyPolicy,
  SleepTimerConfig,
  SpeechEngineId,
  SpeechModelId,
  SpeechModelStatus,
  SpeechModelVariant,
  SpeechSession,
  SpeechState,
  UiLanguage,
  Utterance,
  Voice,
  VoiceRef,
  WordMark,
} from '@minibook/core';

// ---------------------------------------------------------------------------
// §1. Filesystem (`fs.*`) — bounded random access & atomic persistence
// ---------------------------------------------------------------------------

export interface NativeFsReadRequest {
  /** Path relative to `MiniBookData/` (e.g. `'books/b_123/book.epub'` or `'tmp/pick_1.azw3'`). */
  readonly path: string;
  /** Non-negative byte offset (`Number.longValue()` in Java, `UInt64` in Swift). */
  readonly offset: number;
  /** Bounded byte count (`0 < length <= 1_048_576` = 1 MiB). */
  readonly length: number;
}

export interface NativeFsReadResponse {
  readonly base64: string;
  readonly bytesRead: number;
}

export interface NativeFsWriteAtomicRequest {
  readonly path: string;
  /** Exactly one of `text` (UTF-8) or `base64` (raw bytes) must be supplied. */
  readonly text?: string;
  readonly base64?: string;
}

export interface NativeFsAppendRequest {
  readonly path: string;
  readonly base64: string;
}

export interface NativeFsEntry {
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: EpochMs;
  readonly isDirectory: boolean;
}

export interface NativeFsStatResponse {
  readonly exists: boolean;
  readonly size?: number;
  readonly mtimeMs?: EpochMs;
  readonly isDirectory?: boolean;
}

// ---------------------------------------------------------------------------
// §2. Import (`import.*`) — SAF / UIDocumentPicker copy-on-import & Open-With
// ---------------------------------------------------------------------------

export interface NativePickedFile {
  /** Staged path inside `MiniBookData/tmp/` (content URI is already copied natively). */
  readonly tempPath: string;
  readonly name: string;
  readonly size: number;
}

export interface NativeAdoptRequest {
  readonly tempPath: string;
  readonly bookId: string;
  /** Canonical extension without leading dot (e.g. `'epub'`, `'azw3'`, `'mobi'`, `'fb2'`, `'txt'`, `'md'`). */
  readonly ext: string;
  /** Optional human-readable book filename or title (preserves Unicode CJK characters in Files app). */
  readonly preferredName?: string;
}

export interface NativeAdoptResponse {
  /** Adopted relative path, e.g. `'userbooks/<ReadableName>.<ext>'` or `'books/<bookId>/book.<ext>'`. */
  readonly path: string;
  readonly size: number;
}

export interface NativeFsShareRequest {
  readonly path: string;
  readonly title?: string;
  readonly mimeType?: string;
}

// ---------------------------------------------------------------------------
// §3. Network (`http.*` & `socket.*`) — CORS-free speech transports + secrets
// ---------------------------------------------------------------------------

export interface NativeHttpRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  /** Header values may contain `{{secret:<name>}}`, substituted natively before send. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyBase64?: string;
  readonly timeoutMs?: number;
}

export interface NativeHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBase64: string;
}

export interface NativeSocketOpenRequest {
  readonly id: string;
  readonly url: string;
  /** Caller-supplied WebSocket handshake headers (e.g. `Origin`, `User-Agent` for Edge TTS). */
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export interface NativeSocketSendRequest {
  readonly id: string;
  readonly text?: string;
  readonly base64?: string;
}

export interface NativeSocketCloseRequest {
  readonly id: string;
  readonly code?: number;
}

// ---------------------------------------------------------------------------
// §4. Speech (`speech.*`) — Native queue, MediaSession / NowPlaying, Journal
// ---------------------------------------------------------------------------

export interface NativeSpeechEnqueueRequest {
  readonly items: readonly Utterance[];
  readonly replaceFromId?: string;
}

export interface NativeSpeechAttachAudioRequest {
  readonly id: string;
  /** Native file path returned by `speech.cachePut`. */
  readonly path: string;
  readonly durationMs?: number;
  readonly marks?: readonly WordMark[];
}

export interface SpeechJournalCheckpoint {
  readonly bookId: string;
  readonly section: number;
  readonly offset: number;
  readonly utteranceId?: string;
  readonly wallMs: EpochMs;
}

export interface NativeSpeechCachePutRequest {
  readonly key: string;
  readonly base64: string;
  /** File extension (`'mp3'` | `'wav'`), default `'mp3'`. */
  readonly ext?: string;
}

export interface NativeSpeechCachePutResponse {
  readonly path: string;
  readonly bytes: number;
}

// ---------------------------------------------------------------------------
// §4b. On-Device Neural Models (`models.*` / `modelStatus`, `modelDownload`, `modelPause`, `modelRemove`)
// ---------------------------------------------------------------------------

export interface NativeModelFileSpec {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  /** Optional per-file Hugging Face repo override (e.g. `.bin` voices vs Core ML stages on iOS). */
  readonly repo?: string;
  /** Optional per-file commit revision override. */
  readonly revision?: string;
}

export interface NativeModelDownloadRequest {
  readonly id: SpeechModelId;
  readonly variant: SpeechModelVariant;
  readonly files: readonly NativeModelFileSpec[];
  readonly repo: string;
  readonly revision: string;
  /** Ordered mirror base URLs (`https://huggingface.co`, `https://hf-mirror.com`, custom mirror). */
  readonly sources: readonly string[];
  /** Redirect host allow-list (`huggingface.co`, `hf-mirror.com`, `.hf.co`, `.huggingface.co`, `.hf-mirror.com`). */
  readonly allowHosts: readonly string[];
}

// ---------------------------------------------------------------------------
// §4c. Agent Feedback (`sendFeedbackEmail`)
// ---------------------------------------------------------------------------

export interface NativeSendFeedbackEmailRequest {
  readonly email: string;
  readonly subject: string;
  readonly body: string;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly base64?: string;
  readonly includeLogs?: boolean;
  readonly webLogText?: string;
}

export interface NativeSendFeedbackEmailResponse {
  readonly ok: boolean;
  readonly mode?: 'email' | 'chooser' | 'share' | 'mailto' | 'cancelled';
  readonly copiedRecipient?: boolean;
  readonly attachmentDropped?: boolean;
}

// ---------------------------------------------------------------------------
// §5. Native Event Payloads (`MiniBookPluginEventMap`)
// ---------------------------------------------------------------------------

export interface MiniBookPluginEventMap {
  readonly 'incoming-file': {
    readonly files: readonly NativePickedFile[];
  };
  readonly 'socket-open': {
    readonly id: string;
  };
  readonly 'socket-message': {
    readonly id: string;
    readonly text?: string;
    readonly base64?: string;
  };
  readonly 'socket-close': {
    readonly id: string;
    readonly code: number;
    readonly reason?: string;
  };
  readonly 'socket-error': {
    readonly id: string;
    readonly message: string;
  };
  readonly 'speech-state': SpeechState;
  readonly 'utterance-start': {
    readonly id: string;
    readonly section: number;
    readonly start: number;
    readonly end: number;
    readonly usingFallback?: boolean;
  };
  readonly 'utterance-word': {
    readonly id: string;
    readonly start: number;
    readonly end: number;
    readonly timeMs?: number;
  };
  readonly 'utterance-done': {
    readonly id: string;
  };
  readonly 'queue-low': {
    readonly remaining: number;
  };
  readonly 'speech-fallback': {
    readonly reason: string;
    readonly utteranceId?: string;
  };
  readonly 'speech-ended': {
    readonly reason: 'completed' | 'end-of-buffer' | 'stopped' | 'sleep-timer';
  };
  readonly 'sleep-timer': {
    readonly mode: SleepTimerConfig['mode'];
    readonly remainingMs?: number;
    readonly expired?: boolean;
  };
  readonly 'engine-slow': {
    readonly rtf: number;
    readonly engine?: SpeechEngineId;
  };
  readonly 'speech-model': SpeechModelStatus;
  readonly 'hardware-key': {
    readonly key: HardwareKey;
  };
  readonly 'apkDownloadProgress': ApkDownloadProgress;
  readonly 'apkInstallResumed': ApkInstallResumed;
}

// ---------------------------------------------------------------------------
// §6. Structured `MiniBookPlugin` API (`ARCHITECTURE.md` §3.2)
// ---------------------------------------------------------------------------

export interface MiniBookPlugin {
  readonly fs: {
    read(opts: NativeFsReadRequest): Promise<NativeFsReadResponse>;
    writeAtomic(opts: NativeFsWriteAtomicRequest): Promise<void>;
    append(opts: NativeFsAppendRequest): Promise<void>;
    list(opts: { readonly path: string }): Promise<readonly NativeFsEntry[]>;
    remove(opts: { readonly path: string }): Promise<void>;
    stat(opts: { readonly path: string }): Promise<NativeFsStatResponse>;
    fileUrl(opts: { readonly path: string }): Promise<{ readonly url: string }>;
    share(opts: NativeFsShareRequest): Promise<void>;
  };

  readonly import: {
    pick(opts?: { readonly multiple?: boolean }): Promise<readonly NativePickedFile[]>;
    adopt(opts: NativeAdoptRequest): Promise<NativeAdoptResponse>;
    consumePending(): Promise<readonly NativePickedFile[]>;
  };

  readonly http: {
    request(opts: NativeHttpRequest): Promise<NativeHttpResponse>;
  };

  readonly socket: {
    open(opts: NativeSocketOpenRequest): Promise<void>;
    send(opts: NativeSocketSendRequest): Promise<void>;
    close(opts: NativeSocketCloseRequest): Promise<void>;
  };

  readonly speech: {
    voices(): Promise<readonly Voice[]>;
    load(session: SpeechSession): Promise<void>;
    enqueue(opts: NativeSpeechEnqueueRequest): Promise<void>;
    attachAudio(opts: NativeSpeechAttachAudioRequest): Promise<void>;
    play(): Promise<void>;
    pause(): Promise<void>;
    stop(): Promise<void>;
    seekTo(opts: { readonly id: string }): Promise<void>;
    setRate(opts: { readonly rate: number }): Promise<void>;
    setVoice(opts: { readonly voice: VoiceRef }): Promise<void>;
    setSleepTimer(opts: SleepTimerConfig): Promise<void>;
    getState(): Promise<SpeechState>;
    readJournal(): Promise<SpeechJournalCheckpoint | null>;
    cachePut(opts: NativeSpeechCachePutRequest): Promise<NativeSpeechCachePutResponse>;
    cacheClear(): Promise<void>;
    cacheSize(): Promise<number>;
  };

  readonly models: {
    status(opts: { readonly id: SpeechModelId }): Promise<SpeechModelStatus>;
    download(opts: NativeModelDownloadRequest): Promise<SpeechModelStatus>;
    pause(opts: { readonly id: SpeechModelId }): Promise<SpeechModelStatus>;
    remove(opts: { readonly id: SpeechModelId }): Promise<void>;
  };

  readonly device: {
    info(): Promise<DeviceInfo>;
    setImmersive(opts: { readonly enabled: boolean }): Promise<void>;
    setKeepScreenOn(opts: { readonly enabled: boolean }): Promise<void>;
    fullRefresh(): Promise<{ readonly done: boolean }>;
    setKeyPolicy(opts: KeyPolicy): Promise<void>;
  };

  readonly secrets: {
    set(opts: { readonly name: string; readonly value: string | null }): Promise<void>;
    has(opts: { readonly name: string }): Promise<boolean>;
    remove(opts: { readonly name: string }): Promise<void>;
  };

  openExternal(opts: { readonly url: string }): Promise<void>;
  setUiLanguage(opts: { readonly lang: UiLanguage }): Promise<void>;
  sendFeedbackEmail(opts: NativeSendFeedbackEmailRequest): Promise<NativeSendFeedbackEmailResponse>;

  readonly updater?: {
    downloadAndInstallApk(opts: ApkDownloadAndInstallRequest): Promise<ApkInstallResult>;
    installApkFile(opts: { readonly filePath: string }): Promise<ApkInstallResult>;
  };

  addListener<K extends keyof MiniBookPluginEventMap>(
    eventName: K,
    listener: (payload: MiniBookPluginEventMap[K]) => void,
  ): Promise<PluginListenerHandle>;
}

// ---------------------------------------------------------------------------
// §7. Flat Capacitor Native Bridge (`@CapacitorPlugin(name = "MiniBook")`)
//     Exact method names implemented by `MiniBookPlugin.java` & `MiniBookPlugin.swift`
// ---------------------------------------------------------------------------

export interface MiniBookNativeBridge {
  // fs
  fsRead(opts: NativeFsReadRequest): Promise<NativeFsReadResponse>;
  fsWriteAtomic(opts: NativeFsWriteAtomicRequest): Promise<void>;
  fsAppend(opts: NativeFsAppendRequest): Promise<void>;
  fsList(opts: { path: string }): Promise<{ entries: NativeFsEntry[] }>;
  fsRemove(opts: { path: string }): Promise<void>;
  fsStat(opts: { path: string }): Promise<NativeFsStatResponse>;
  fsFileUrl(opts: { path: string }): Promise<{ url: string }>;
  fsShare(opts: NativeFsShareRequest): Promise<void>;

  // import
  importPick(opts: { multiple: boolean }): Promise<{ files: NativePickedFile[] }>;
  importAdopt(opts: NativeAdoptRequest): Promise<NativeAdoptResponse>;
  importConsumePending(): Promise<{ files: NativePickedFile[] }>;

  // http & socket
  httpRequest(opts: NativeHttpRequest): Promise<NativeHttpResponse>;
  socketOpen(opts: NativeSocketOpenRequest): Promise<void>;
  socketSend(opts: NativeSocketSendRequest): Promise<void>;
  socketClose(opts: NativeSocketCloseRequest): Promise<void>;

  // speech
  speechVoices(): Promise<{ voices: Voice[] }>;
  speechLoad(session: SpeechSession): Promise<void>;
  speechEnqueue(opts: NativeSpeechEnqueueRequest): Promise<void>;
  speechAttachAudio(opts: NativeSpeechAttachAudioRequest): Promise<void>;
  speechPlay(): Promise<void>;
  speechPause(): Promise<void>;
  speechStop(): Promise<void>;
  speechSeekTo(opts: { id: string }): Promise<void>;
  speechSetRate(opts: { rate: number }): Promise<void>;
  speechSetVoice(opts: { voice: VoiceRef }): Promise<void>;
  speechSetSleepTimer(opts: SleepTimerConfig): Promise<void>;
  speechGetState(): Promise<SpeechState>;
  speechReadJournal(): Promise<{ checkpoint: SpeechJournalCheckpoint | null }>;
  speechCachePut(opts: NativeSpeechCachePutRequest): Promise<NativeSpeechCachePutResponse>;
  speechCacheClear(): Promise<void>;
  speechCacheSize(): Promise<{ bytes: number }>;

  // models (`TTS_V2_SPEC.md` §5.2)
  modelStatus(opts: { id: SpeechModelId }): Promise<SpeechModelStatus>;
  modelDownload(opts: NativeModelDownloadRequest): Promise<SpeechModelStatus>;
  modelPause(opts: { id: SpeechModelId }): Promise<SpeechModelStatus>;
  modelRemove(opts: { id: SpeechModelId }): Promise<void>;

  // device
  deviceInfo(): Promise<DeviceInfo>;
  deviceSetImmersive(opts: { enabled: boolean }): Promise<void>;
  deviceSetKeepScreenOn(opts: { enabled: boolean }): Promise<void>;
  deviceFullRefresh(): Promise<{ done: boolean }>;
  deviceSetKeyPolicy(opts: KeyPolicy): Promise<void>;

  // secrets
  secretsSet(opts: { name: string; value: string | null }): Promise<void>;
  secretsHas(opts: { name: string }): Promise<{ exists: boolean }>;
  secretsRemove(opts: { name: string }): Promise<void>;

  // external URL, locale, feedback & Android APK OTA updater
  openExternal(opts: { url: string }): Promise<void>;
  setUiLanguage(opts: { lang: UiLanguage }): Promise<void>;
  sendFeedbackEmail(opts: NativeSendFeedbackEmailRequest): Promise<NativeSendFeedbackEmailResponse>;
  downloadAndInstallApk?(opts: ApkDownloadAndInstallRequest): Promise<ApkInstallResult>;
  installApkFile?(opts: { filePath: string }): Promise<ApkInstallResult>;

  // events
  addListener<K extends keyof MiniBookPluginEventMap>(
    eventName: K,
    listenerFunc: (payload: MiniBookPluginEventMap[K]) => void,
  ): Promise<PluginListenerHandle>;
}

const RawMiniBookBridge = registerPlugin<MiniBookNativeBridge>('MiniBook');

export function wrapNativeBridge(bridge: MiniBookNativeBridge): MiniBookPlugin {
  return {
    fs: {
      read: (opts) => bridge.fsRead(opts),
      writeAtomic: (opts) => bridge.fsWriteAtomic(opts),
      append: (opts) => bridge.fsAppend(opts),
      async list(opts) {
        const res = await bridge.fsList(opts);
        return Array.isArray(res?.entries) ? res.entries : [];
      },
      remove: (opts) => bridge.fsRemove(opts),
      stat: (opts) => bridge.fsStat(opts),
      fileUrl: (opts) => bridge.fsFileUrl(opts),
      share: (opts) => bridge.fsShare(opts),
    },
    import: {
      async pick(opts) {
        const res = await bridge.importPick({ multiple: opts?.multiple ?? true });
        return Array.isArray(res?.files) ? res.files : [];
      },
      adopt: (opts) => bridge.importAdopt(opts),
      async consumePending() {
        const res = await bridge.importConsumePending();
        return Array.isArray(res?.files) ? res.files : [];
      },
    },
    http: {
      request: (opts) => bridge.httpRequest(opts),
    },
    socket: {
      open: (opts) => bridge.socketOpen(opts),
      send: (opts) => bridge.socketSend(opts),
      close: (opts) => bridge.socketClose(opts),
    },
    speech: {
      async voices() {
        const res = await bridge.speechVoices();
        return Array.isArray(res?.voices) ? res.voices : [];
      },
      load: (session) => bridge.speechLoad(session),
      enqueue: (opts) => bridge.speechEnqueue(opts),
      attachAudio: (opts) => bridge.speechAttachAudio(opts),
      play: () => bridge.speechPlay(),
      pause: () => bridge.speechPause(),
      stop: () => bridge.speechStop(),
      seekTo: (opts) => bridge.speechSeekTo(opts),
      setRate: (opts) => bridge.speechSetRate(opts),
      setVoice: (opts) => bridge.speechSetVoice(opts),
      setSleepTimer: (opts) => bridge.speechSetSleepTimer(opts),
      getState: () => bridge.speechGetState(),
      async readJournal() {
        const res = await bridge.speechReadJournal();
        return res?.checkpoint ?? null;
      },
      cachePut: (opts) => bridge.speechCachePut(opts),
      cacheClear: () => bridge.speechCacheClear(),
      async cacheSize() {
        const res = await bridge.speechCacheSize();
        return typeof res?.bytes === 'number' ? res.bytes : 0;
      },
    },
    models: {
      status: (opts) => bridge.modelStatus(opts),
      download: (opts) => bridge.modelDownload(opts),
      pause: (opts) => bridge.modelPause(opts),
      remove: (opts) => bridge.modelRemove(opts),
    },
    device: {
      info: () => bridge.deviceInfo(),
      setImmersive: (opts) => bridge.deviceSetImmersive(opts),
      setKeepScreenOn: (opts) => bridge.deviceSetKeepScreenOn(opts),
      fullRefresh: () => bridge.deviceFullRefresh(),
      setKeyPolicy: (opts) => bridge.deviceSetKeyPolicy(opts),
    },
    secrets: {
      set: (opts) => bridge.secretsSet(opts),
      async has(opts) {
        const res = await bridge.secretsHas(opts);
        return Boolean(res?.exists);
      },
      remove: (opts) => bridge.secretsRemove(opts),
    },
    openExternal: (opts) => bridge.openExternal(opts),
    setUiLanguage: (opts) => bridge.setUiLanguage(opts),
    sendFeedbackEmail: (opts) => bridge.sendFeedbackEmail(opts),
    ...(typeof bridge.downloadAndInstallApk === 'function' &&
    typeof bridge.installApkFile === 'function'
      ? {
          updater: {
            downloadAndInstallApk: (opts) => bridge.downloadAndInstallApk!(opts),
            installApkFile: (opts) => bridge.installApkFile!(opts),
          },
        }
      : {}),
    addListener: (eventName, listener) => bridge.addListener(eventName, listener),
  };
}

let cachedWebFallbackPlugin: MiniBookPlugin | null = null;

export function createDefaultMiniBookPlugin(): MiniBookPlugin {
  if (!Capacitor.isNativePlatform()) {
    cachedWebFallbackPlugin ??= wrapNativeBridge(createWebFallbackMiniBookBridge());
    return cachedWebFallbackPlugin;
  }
  return wrapNativeBridge(RawMiniBookBridge);
}
