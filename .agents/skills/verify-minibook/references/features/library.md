---
feature: library
watches:
  - packages/ui/src/library/**
  - e2e/smoke-all.spec.ts
  - e2e/production-bundle-webkit.spec.ts
---

# Library Shelf (`@library`)

## User-Facing Cues
- Minimalist Apple Books-benchmarked shelf (`main.mb-library`) sorted by last opened (`openedAt ?? addedAt`) with header title `Library`, Add Books (`+`), and Settings (`⚙`) icon buttons.
- Cover tiles (`.mb-cover-item[role="button"]`) display artwork or framed typographic covers with status footer (`New`, `Finished`, or percentage progress bar).
- Search input (`role="searchbox"`) stays hidden when all books fit on one screen and appears automatically when `books.length > oneScreenCapacity` (e.g. `/?extraBooks=24`) or when a query is active.
- Context menu / long-press (480ms) on a cover opens the `Book Info` sheet with format/size metadata, optional share/download action, Mark as Finished/Unread toggle, and 2-tap Remove confirmation.
- When Read Aloud is active and the user returns to Library, a 1-line persistent mini bar (`.mb-mini-bar`) remains docked at the bottom.

## Selectors (`data-testid` & ARIA)
- Book Info actions: `data-testid="book-info-share-btn"`, `data-testid="book-info-remove-btn"`, `data-testid="book-info-remove-confirm-btn"`.
- Sheet backdrop when Book Info is open: `data-testid="sheet-backdrop"`.
- Production boot recovery guard: `data-testid="boot-error-card"`.
- Structural landmarks: `main.mb-library`, `section.mb-cover-grid`, `article.mb-cover-item[role="button"]`, `getByRole('heading', { name: 'Library' })`, `getByRole('button', { name: 'Settings' })`.

## Shortcuts & Gestures
- Clicking or pressing `Enter`/`Space` on `.mb-cover-item` opens the book in `ReaderScreen`.
- Right-click (`contextmenu`) or 480ms pointer press opens the Book Info sheet; `Escape` dismisses open sheets.
- Drag-and-drop ebook files onto `main.mb-library` delegates to `ImportController`.

## Observable Invariants
- Shelf renders cleanly on `desktop` (`1280×800`) and `mobile` (`393×852`) with zero `console.error`, zero `pageerror`, and zero horizontal overflow.
- Search box is absent on default 3-book shelf and visible when `extraBooks=24`; typing a title filters `.mb-cover-item` deterministically.
- Opening a book transitions smoothly into `data-testid="reader-screen"` and marks the library layer `inert`.
- Confirming book removal (`book-info-remove-confirm-btn`) synchronously locks in-flight deletion (single `host.library.remove` call, disabled confirm/cancel buttons) and surfaces a notice on failure with zero unhandled rejections.

## Gotchas
- `book-info-share-btn` only renders when `host.library.shareFile` is defined on the active `PlatformHost`.
- In E-Ink mode, the shelf switches to discrete zero-scroll `PagedList` pages (`‹ Prev · 1 / N · Next ›`).

## Source Anchors
- `packages/ui/src/library/LibraryScreen.tsx`
- `packages/ui/src/library/CoverTile.tsx`
- `packages/ui/src/library/ImportController.ts`
- `e2e/smoke-all.spec.ts`
- `e2e/production-bundle-webkit.spec.ts`
