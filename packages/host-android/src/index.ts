export {
  CAPACITOR_HOST_VERSION,
  createCapacitorPlatformHost,
  type CapacitorHostOptions,
} from './capacitor-host.js';
export * from './plugin-types.js';
export {
  NativeOta,
  OTA_BOOT_SYNC_DELAY_MS,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  createNativeOtaHostApi,
  getOtaStatus,
  notifyOtaAppReady,
  resetOtaClientState,
  resetOtaToBundled,
  subscribeOtaStatus,
  syncOtaInBackground,
  type MiniBookOtaPlugin,
  type OtaListenerHandle,
} from './ota.js';
export { NativeSpeechPlayer } from './speech/NativeSpeechPlayer.js';
export {
  createPluginHttpTransport,
  createPluginSocketTransport,
} from './speech/plugin-transports.js';
export {
  FileLibraryStore,
  type PersistedBookIndexFile,
  type PersistedBookStateFile,
} from './storage/FileLibraryStore.js';
export {
  PLUGIN_MAX_CACHE_BYTES,
  PLUGIN_MAX_READ_BYTES,
  PLUGIN_WINDOW_BYTES,
  PluginByteSource,
  type PluginByteSourceOptions,
} from './storage/PluginByteSource.js';
export { base64ToBytes, bytesToBase64 } from './storage/base64.js';
