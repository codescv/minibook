---
feature: reader
watches:
  - packages/ui/src/reader/ReaderScreen.tsx
  - packages/ui/src/reader/clipboard.ts
  - packages/ui/src/reader/Chrome.tsx
  - packages/ui/src/reader/Paginator.ts
  - packages/ui/src/reader/SectionFrame.ts
  - packages/ui/src/reader/TextMap.ts
  - packages/ui/src/reader/Highlighter.ts
  - packages/ui/src/reader/ResourceUrls.ts
  - packages/ui/src/reader/user-stylesheet.ts
  - packages/ui/src/reader/literata-blobs.ts
  - packages/ui/src/reader/sheets/Contents.tsx
  - packages/ui/src/host/core-bridge.ts
  - e2e/pagination-and-security.spec.ts
  - e2e/production-bundle-webkit.spec.ts
  - e2e/smoke-all.spec.ts
---

# Paginated Reader & Security (`@reader`)

## User-Facing Cues
- `ReaderScreen` hosts sandboxed CSS-multicol `iframe.mb-reader-frame` instances (`data-frame-role="prev|active|next"`) inside a constant-geometry stage (`reader-stage`).
- Tapping center or interacting with Chrome reveals top/bottom overlays (`mb-chrome-top`, `mb-chrome-bottom`) with Library back button, Bookmark, Contents (`☰`), Appearance (`Aa`), Read Aloud (`🎧`), and scrubber without shifting page line breaks.
- `ContentsSheet` provides 3 segments (`Contents`, `Bookmarks`, `Search`) with exact counted-character percentage labels and bolded search snippets.

## Selectors (`data-testid` & DOM)
- Root & stage: `data-testid="reader-screen"`, `data-testid="reader-stage"`.
- In-frame highlight overlay: `data-testid="mb-highlight-overlay"`.
- Sheet dismissal backdrop: `data-testid="sheet-backdrop"`.
- Active frame: `iframe.mb-reader-frame[data-frame-role="active"]`.
- Text selection action bar: `data-testid="reader-selection-bar"`, `data-testid="reader-selection-copy-btn"`, `data-testid="reader-selection-read-btn"`.

## Shortcuts & Gestures
- `ArrowRight` / `PageDown` / `Space` advances page; `ArrowLeft` / `PageUp` / `Shift+Space` turns back.
- `t` toggles Contents sheet; `/` or `Ctrl/Cmd+F` opens in-book Search; `b` toggles Bookmark; `a` opens Appearance; `r` toggles Read Aloud; `Escape` unwinds sheets/chrome/reader LIFO (while preserving focus during active IME composition in editable inputs).
- 1:1 horizontal pointer/touch drag reveals adjacent page or neighbor chapter frame mid-gesture.

## Observable Invariants
- Multicol geometry strictly obeys `Cw <= 34em`, even `G`, `padLeft == G/2`, `n * (Cw + G) == Vw` (1 col mobile/tablet, 2 cols wide desktop), and zero text rects bleed past `[G/2 - 1, Vw - G/2 + 1]`.
- Toggling Chrome or `ReadAloudBar` causes zero reflow and zero line-break shift.
- 4-layer CSP inside `SectionFrame` (`default-src 'none'; script-src 'none'; connect-src 'none'`) blocks all `<script>` tags and external tracking requests while rewriting internal resources (`mb-res:`) to `blob:` URLs.
- Selection Copy falls back to `document.execCommand('copy')` when `navigator.clipboard.writeText` fails, reports success or failure reason via `.mb-notice-banner`, and preserves the selection if both copy paths fail.
- Zero `console.error`, zero `pageerror`, and zero horizontal overflow on Reader and Contents sheets.

## Gotchas
- Normal-mode Chrome auto-hides after 4s of inactivity unless a sheet or Go-to-% popover is open.
- `b_long40k` fixture exercises virtual render units for 42,000+ char chapters; `b_xss` exercises CSP enforcement.

## Source Anchors
- `packages/ui/src/reader/ReaderScreen.tsx`
- `packages/ui/src/reader/clipboard.ts`
- `packages/ui/src/reader/Chrome.tsx`
- `packages/ui/src/reader/Paginator.ts`
- `packages/ui/src/reader/SectionFrame.ts`
- `packages/ui/src/reader/sheets/Contents.tsx`
- `e2e/pagination-and-security.spec.ts`
