---
full_sweep_triggers:
  - packages/core/src/**
  - packages/ui/src/app/App.tsx
  - packages/ui/src/app/routes.ts
  - packages/ui/src/app/back.ts
  - packages/ui/src/app/keymap.ts
  - packages/ui/src/theme/tokens.css
  - packages/ui/src/theme/styles.css
  - packages/ui/src/theme/theme-manager.ts
  - packages/ui/src/theme/use-prefers-dark.ts
  - packages/ui/src/i18n/**
  - packages/ui/src/host/HostContext.tsx
  - packages/ui/src/host/settings-store.ts
  - packages/ui/src/host/mock-host.ts
  - packages/ui/src/dev-main.tsx
  - packages/ui/package.json
  - packages/ui/vite.config.ts
  - playwright.config.ts
  - e2e/helpers/**
  - pnpm-lock.yaml
---

# MiniBook UI Feature Map Index

Master index for `scripts/select-features.mjs` and `pnpm test:e2e:feature`. Any change matching `full_sweep_triggers` forces `mode: "full"` (all 6 features). Changes to shared UI primitives (e.g. `components/Sheet.tsx`, `components/Stepper.tsx`, `components/Toggle.tsx`) are traced upward via the static TS/TSX reverse import graph under `packages/ui/src/`.

## Features

| Feature | E2E Tag | Map | Scope |
| --- | --- | --- | --- |
| `library` | `@library` | [library.md](./features/library.md) | Cover shelf, dynamic search, import tiles, Book Info sheet, mini Read-Aloud bar |
| `reader` | `@reader` | [reader.md](./features/reader.md) | Multicol pagination, 4-layer CSP `SectionFrame`, Chrome, Contents/Bookmarks/Search |
| `appearance-and-themes` | `@appearance-and-themes` | [appearance-and-themes.md](./features/appearance-and-themes.md) | Orthogonal Light/Dark/Match System palettes, typography steppers, live theme sync |
| `read-aloud` | `@read-aloud` | [read-aloud.md](./features/read-aloud.md) | `ReadAloudBar`, guided 3-tab `VoiceSheet` (System / Kokoro / Server), sleep timer |
| `eink-mode` | `@eink-mode` | [eink-mode.md](./features/eink-mode.md) | Strict `#000000`/`#FFFFFF` 2-colour E-Ink mode, zero-scroll `PagedList`, refresh flash |
| `settings-and-feedback` | `@settings-and-feedback` | [settings-and-feedback.md](./features/settings-and-feedback.md) | Reading & About settings, `AgentFeedbackSheet`, diagnostic logs, licenses & recovery |

## Dev Harness Quick URLs (`packages/ui/src/dev-main.tsx`)

- `/?extraBooks=24` — populates shelf beyond one screen to reveal Library search
- `/?book=b_dickens&theme=calm&appearance=light` — opens Reader directly with pinned palette
- `/?book=b_dickens&theme=calm&appearance=dark` — opens Reader directly in Dark palette
- `/?eink=on&platform=android` — enables Android E-Ink mode on MockPlatformHost
- `/?book=b_dickens&kokoroState=ready` — opens Reader with on-device Kokoro model ready
