---
feature: eink-mode
watches:
  - packages/ui/src/eink/**
  - packages/ui/src/theme/eink.css
  - e2e/eink-histogram.spec.ts
  - e2e/png-decoder.ts
---

# Android E-Ink Mode (`@eink-mode`)

## User-Facing Cues
- Activated via `/?eink=on&platform=android` or Settings `E-Ink mode -> On`.
- Entire app switches to strict high-contrast monochrome (`#000000` / `#FFFFFF`), `0px` border-radius, `0s` transitions/animations, zero shadows/filters/opacity attenuation, and zero scrollable list containers.
- Lists (Library, Settings, Contents/Bookmarks/Search, VoiceSheet) render inside `PagedList` with discrete `‹ Prev · page / total · Next ›` controls.
- Reader Chrome expands to 6 controls (adding manual full-refresh `⟳`) and replaces the continuous scrubber with stepped `‹ Chapter · N% · Chapter ›` + `Go to %`.

## Selectors (`data-testid`)
- Zero-scroll paged container: `data-testid="paged-list-eink"`.
- Full-refresh waveform flash overlay: `data-testid="flash-overlay"`.
- E-Ink On/Off toggle groups inside Agent Feedback: `data-testid="agent-feedback-include-logs"` (`.mb-eink-toggle-group`, zero `[role="switch"]` sliders).

## Shortcuts & Gestures
- Hardware Volume Down / PageDown and Volume Up / PageUp turn pages on the topmost pageable layer (`ReaderScreen`, or `PagedList` screens/list-sheets in E-Ink mode).
- `Chrome` and `ReadAloudBar` never auto-hide in E-Ink mode.

## Observable Invariants
- Unmasked screenshots (excluding book/cover `<img>`) contain 0 chromatic pixels and 0 uniform `4×4` grey area fills; masked structural surfaces are 100.000% `#000000` or `#FFFFFF`.
- Every `PagedList` item fits strictly inside viewport bounds with zero clipping and zero scrollable overflow across 4 E-Ink viewport profiles (`600×800`, `758×1024`, `1072×1448`, `824×1200`).
- Read Aloud highlights sentences with a crisp 2px black underline instead of translucent tinted fills.

## Gotchas
- `e2e/eink-histogram.spec.ts` decodes raw PNG bytes via `e2e/png-decoder.ts` to enforce pixel-level 2-colour purity; never introduce grey borders, translucency, or rounded corners into `eink.css`.

## Source Anchors
- `packages/ui/src/eink/PagedList.tsx`
- `packages/ui/src/eink/RefreshController.ts`
- `packages/ui/src/eink/FlashOverlay.tsx`
- `packages/ui/src/eink/freeze-images.ts`
- `packages/ui/src/theme/eink.css`
- `e2e/eink-histogram.spec.ts`
