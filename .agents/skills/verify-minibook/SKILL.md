---
name: verify-minibook
description: Feature-map-driven real-browser verification for MiniBook UI in Chromium. MUST use after editing `packages/ui/**` or when investigating MiniBook UI, pagination, theme, E-Ink, or Read-Aloud bugs.
---

# Verify MiniBook UI

Use this workflow **whenever you edit `packages/ui/**`** or investigate a MiniBook UI/layout/pagination/interaction bug. Unit tests in jsdom do not catch real browser multicol pagination geometry, iframe CSP behavior, E-Ink two-colour purity, or CSS overflow regressions.

## Workflow

1. **Select affected features deterministically** from your diff (combines `watches:` globs, `full_sweep_triggers:`, and the static TS/TSX reverse import graph):
   ```bash
   pnpm verify:select
   # Or inspect blast radius for specific files:
   pnpm verify:select -- --files packages/ui/src/components/Stepper.tsx
   ```
2. **Read the matched feature map(s)** in [references/README.md](./references/README.md) and `references/features/<feature>.md` to review selectors, shortcuts, invariants, and known gotchas before changing or verifying UI behavior.
3. **Run real-browser E2E tests** (Chromium against `MockPlatformHost` on `127.0.0.1:4173`):
   ```bash
   # Scoped to git-changed features:
   pnpm test:e2e:feature -- --changed

   # Single feature:
   pnpm test:e2e:feature -- --feature reader

   # Full sweep (required when mode === "full"):
   pnpm test:e2e --project=chromium
   ```
4. **Verify static gates & map freshness**:
   ```bash
   pnpm check:native
   pnpm typecheck
   pnpm test
   ```

## Viewport Matrix

| Preset | Dimensions | Input | Layout Class |
| --- | --- | --- | --- |
| `desktop` | `1280×800` | Mouse/Keyboard | Wide library grid, 1–2 column reader |
| `mobile` | `393×852` | Touch (`hasTouch: true`) | Compact phone shelf, single-column reader |
| `eink` | `758×1024` | Touch/Hardware keys | Zero-scroll `PagedList`, strict `#000000`/`#FFFFFF` |

## Verification Bar

- `chromium` Playwright project passes 100%.
- Zero `console.error` and zero uncaught `pageerror` events.
- Zero unintentional horizontal overflow (`documentElement.scrollWidth <= window.innerWidth + 1`).
- Reader `SectionFrame` iframes enforce 4-layer CSP with zero script execution or remote network leaks.

## Update-on-Change Rule

Whenever you add, rename, or remove a `data-testid`, keyboard shortcut, route, or interaction invariant in `packages/ui/src/**`, **update the corresponding `references/features/<feature>.md` in the same commit** and verify `packages/ui/src/feature-map.freshness.test.ts` passes via `pnpm test`.
