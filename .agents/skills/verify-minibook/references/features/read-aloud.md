---
feature: read-aloud
watches:
  - packages/ui/src/speech/**
  - e2e/smoke-all.spec.ts
---

# Read Aloud & Guided VoiceSheet (`@read-aloud`)

## User-Facing Cues
- Starting Read Aloud (Chrome `🎧` or `r` key) opens the floating `ReadAloudBar` (`nav.mb-tts-bar`) with Stop (`✕`), Previous/Next sentence (long-press 450ms for paragraph), Play/Pause, speed pill (`1.0×`), Voice button, and Sleep Timer (`⏾`).
- Tapping the speed or Voice button opens the guided 3-tab `VoiceSheet` (`System`, `On-Device` Kokoro-82M, `Server`: Local GPU / OpenAI API / Edge Online) with speed stepper (`0.5×–3.0×`) and plain-language guide cards at the top of each tab.
- On-device Kokoro card maintains constant vertical geometry (`0px` layout shift) across `absent`, `downloading`, `paused`, `verifying`, `ready`, and `error` states.

## Selectors (`data-testid`)
- Bar trigger: `data-testid="tts-bar-voice-btn"`.
- Tabs & guides: `data-testid="tts-category-tabs"`, `data-testid="tts-guide-system"`, `data-testid="tts-guide-on-device"`, `data-testid="tts-guide-server"`, `data-testid="system-show-all-btn"`.
- Kokoro model card: `data-testid="kokoro-model-card"`, `data-testid="kokoro-backend-badge"`, `data-testid="kokoro-model-status-row"`, `data-testid="kokoro-status-text"`, `data-testid="kokoro-download-btn"`, `data-testid="kokoro-pause-btn"`, `data-testid="kokoro-resume-btn"`, `data-testid="kokoro-delete-paused-btn"`, `data-testid="kokoro-upgrade-variant-btn"`, `data-testid="kokoro-delete-btn"`, `data-testid="kokoro-retry-btn"`, `data-testid="kokoro-progress-track"`, `data-testid="kokoro-precision-row"`, `data-testid="kokoro-download-from-row"`, `data-testid="kokoro-get-<voiceId>"`, `data-testid="kokoro-more-voices-btn"`.
- Server sub-tabs: `data-testid="tts-server-subtabs"`, `data-testid="qwen-mac-script-hint"`, `data-testid="qwen-url-input"`, `data-testid="qwen-model-input"`, `data-testid="qwen-voice-input"`, `data-testid="qwen-instruct-input"`, `data-testid="qwen-clone-toggle"`, `data-testid="qwen-ref-audio-input"`, `data-testid="qwen-ref-text-input"`, `data-testid="qwen-test-btn"`, `data-testid="qwen-save-btn"`, `data-testid="qwen-clear-btn"`, `data-testid="qwen-test-status"`, `data-testid="openai-subhint"`, `data-testid="openai-url-input"`, `data-testid="openai-model-input"`, `data-testid="openai-voice-input"`, `data-testid="openai-key-input"`, `data-testid="openai-save-btn"`, `data-testid="openai-clear-btn"`, `data-testid="edge-subhint"`, `data-testid="edge-enable-row"`, `data-testid="server-fallback-row"`.

## Shortcuts & Gestures
- `r` toggles Read Aloud; `p` / `MediaPlayPause` toggles Play/Pause; `[` / `]` adjusts playback speed by `±0.1×`; `Escape` dismisses `VoiceSheet` or `ReadAloudBar`.

## Observable Invariants
- Opening `ReadAloudBar` causes zero reader text reflow; switching across all 3 `VoiceSheet` tabs and Server sub-tabs renders cleanly with zero `console.error`, zero `pageerror`, and zero horizontal overflow.
- On desktop (`>= 720px`, non-E-Ink), `VoiceSheet` and `SleepTimerSheet` float cleanly above `ReadAloudBar` with zero overlap and full scroll reachability.
- Server `Test connection` (`qwen-test-btn`) synchronously locks in-flight (`disabled` + `aria-busy` + `Testing…`) against rapid double-clicks, aborts/invalidates stale requests on parameter changes or tab/sheet switches so late errors never overwrite newer results, and renders clear bordered secondary/danger affordances alongside `qwen-save-btn`, `qwen-clear-btn`, and `openai-clear-btn`.
- `VoiceSheet` stays backed by `PagedList` (`layer="sheet"`) so E-Ink mode stays zero-scroll.
- Normal-mode `ReadAloudBar` auto-hides after 4s unless a sheet is open; E-Ink mode never auto-hides.

## Gotchas
- `On-Device` tab only renders when `host.speech.models` is available (`MockPlatformHost` enables it by default; pass `?kokoroState=ready|downloading|absent` to inspect specific states).
- `kokoro-precision-row` is hidden on `platform=ios` (CoreML uses its single bundled variant).

## Source Anchors
- `packages/ui/src/speech/ReadAloudBar.tsx`
- `packages/ui/src/speech/VoiceSheet.tsx`
- `packages/ui/src/speech/ReadAloudController.ts`
- `packages/ui/src/speech/speech-model-store.ts`
- `e2e/smoke-all.spec.ts`
