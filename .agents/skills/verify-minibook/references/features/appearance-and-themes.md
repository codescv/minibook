---
feature: appearance-and-themes
watches:
  - packages/ui/src/reader/sheets/Appearance.tsx
  - packages/ui/src/theme/themes.css
  - e2e/apple-books-themes.spec.ts
  - e2e/smoke-all.spec.ts
---

# Appearance & Orthogonal Themes (`@appearance-and-themes`)

## User-Facing Cues
- `AppearanceSheet` (opened via Chrome `Aa` or `a` shortcut) renders discrete steppers and segmented controls (`>= 44px` touch targets, zero continuous sliders): text size (`A−`/`A+`), font family (`Original`/`Serif`/`Sans`), Appearance mode (`Light`/`Dark`/`Match System`), 4 `Aa` theme swatches (`Original`, `Paper`, `Calm`, `Quiet`), line spacing (`Tight`/`Normal`/`Loose`), margins (`Narrow`/`Medium`/`Wide`), and justify toggle.
- Each of the 4 reading themes has distinct Light and Dark palettes (e.g. `Calm`: `#F4ECD8`/`#3B3024` Light, `#2B251E`/`#DDD2C0` Dark; `Original` Dark `#141416`; `Paper` Dark `#232220`; `Quiet` Light `#F2F2F7`, Dark `#2C2C2E`).

## Selectors (`data-testid` & ARIA)
- Reader container: `data-testid="reader-screen"`, `data-testid="sheet-backdrop"`.
- Sheet & controls: `getByRole('dialog', { name: 'Appearance' })`, `getByRole('tablist', { name: 'Appearance' })` (`Light`, `Dark`, `Match System`), `getByRole('radio', { name: 'Original|Paper|Calm|Quiet' })`, `.mb-swatch[data-swatch="<id>"]`.
- Document attributes: `html[data-theme]` (`original|paper|calm|quiet`) and `html[data-appearance]` (`light|dark|system`).

## Shortcuts & Gestures
- Pressing `a` inside Reader opens/closes `AppearanceSheet`; `Escape` dismisses it cleanly.

## Observable Invariants
- Theme swatch selection and Appearance mode (`light`/`dark`/`system`) are strictly orthogonal: changing a swatch never alters `appearanceMode`, and changing `appearanceMode` never alters `theme`.
- In `Match System` mode, live OS `prefers-color-scheme` changes immediately update `documentElement` tokens, the active reader `iframe`, and pre-rendered `next` neighbor iframes without reloading.
- Both Light and Dark palettes render cleanly in Reader with zero `console.error`, zero `pageerror`, and zero horizontal overflow.

## Gotchas
- In E-Ink mode, theme swatches and Light/Dark tabs are replaced by `Text boldness` (`0–3`), font scale clamps to `>= 100%`, and line spacing clamps to `Normal`/`Loose`.
- Legacy dev query `/?theme=<id>` without `&appearance=` pins Light (`Quiet` pins Dark); pass `&appearance=light|dark|system` explicitly in tests.

## Source Anchors
- `packages/ui/src/reader/sheets/Appearance.tsx`
- `packages/ui/src/theme/themes.css`
- `packages/ui/src/theme/theme-manager.ts`
- `e2e/apple-books-themes.spec.ts`
- `e2e/smoke-all.spec.ts`
