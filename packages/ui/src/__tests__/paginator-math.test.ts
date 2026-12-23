import { describe, expect, it, vi } from 'vitest';
import {
  AutoPageTurn,
  buildFrameUserStylesheet,
  buildSingleFileFiveChapterFixture,
  computePaginationGeometry,
  createMockPlatformHost,
  Highlighter,
  mergeLineRects,
  Paginator,
  TextMap,
} from '../index';
import {
  ensureSectionCharLength,
  fractionForSessionLocator,
  resolveLocatorForFraction,
} from '../host/core-bridge';
import { DEFAULT_APP_SETTINGS, FONT_SCALE_STEPS } from '@minibook/core';

describe('Integer Multicol Pagination Math (ARCHITECTURE.md §6.3)', () => {
  it('holds Cw <= 34em, G even, and n*(Cw+G) === Vw across widths 320..2560px', () => {
    const margins = ['narrow', 'medium', 'wide'] as const;
    for (let width = 320; width <= 2560; width += 29) {
      for (const height of [680, 900]) {
        for (const margin of margins) {
          for (const scale of [FONT_SCALE_STEPS[0], 100, 150, FONT_SCALE_STEPS[11]]) {
            for (const isEink of [false, true]) {
              const g = computePaginationGeometry({
                frameWidth: width,
                frameHeight: height,
                fontScale: scale,
                margins: margin,
                safeTop: 59,
                safeBottom: 34,
                isEink,
              });

              expect(g.G % 2).toBe(0);
              expect(g.n * (g.Cw + g.G)).toBe(g.Vw);
              expect(g.Cw).toBeLessThanOrEqual(g.M);
              expect(g.pt).toBe(48 + 59);
              expect(g.pb).toBe(64 + 34);

              if (width >= 1100 && width > height) {
                expect(g.n).toBe(2);
                expect(g.G).toBeGreaterThanOrEqual(64);
              } else {
                expect(g.n).toBe(1);
              }

              if (isEink && scale < 100) {
                const base = width >= 840 ? 19 : 18;
                expect(g.fontSizePx).toBe(base);
              }
            }
          }
        }
      }
    }
  });

  it('reproduces exact canonical spec dimensions on 393px phone, 1050px desktop, and 1440px spread', () => {
    const phone = computePaginationGeometry({
      frameWidth: 393,
      frameHeight: 852,
      fontScale: 100,
      margins: 'medium',
      safeTop: 59,
      safeBottom: 34,
      isEink: false,
    });
    expect(phone.Vw).toBe(392);
    expect(phone.n).toBe(1);
    expect(phone.Cw).toBe(328);
    expect(phone.G).toBe(64);

    const desktop1Col = computePaginationGeometry({
      frameWidth: 1050,
      frameHeight: 820,
      fontScale: 100,
      margins: 'medium',
      safeTop: 0,
      safeBottom: 0,
      isEink: false,
    });
    expect(desktop1Col.n).toBe(1);
    expect(desktop1Col.M).toBe(646);
    expect(desktop1Col.Cw).toBe(646);
    expect(desktop1Col.G).toBe(404);

    const spread = computePaginationGeometry({
      frameWidth: 1440,
      frameHeight: 900,
      fontScale: 100,
      margins: 'medium',
      safeTop: 0,
      safeBottom: 0,
      isEink: false,
    });
    expect(spread.n).toBe(2);
    expect(spread.P).toBe(720);
    expect(spread.Cw).toBe(624);
    expect(spread.G).toBe(96);
    expect(spread.n * (spread.Cw + spread.G)).toBe(1440);
  });
});

describe('TextMap I-TEXT Invariant & Skipped Subtrees (§5.3)', () => {
  it('skips ruby <rt> and footnote [data-mb-skip] nodes and matches SectionText 1-to-1', () => {
    const container = document.createElement('div');
    container.innerHTML =
      '<h2>故乡</h2><p>第一句<sup data-mb-skip="">[1]</sup>。</p><p><ruby>漢字<rt data-mb-skip="">かんじ</rt></ruby>語</p>';

    const expected = '故乡第一句。漢字語';
    const tm = new TextMap(container, expected);

    expect(tm.text).toBe(expected);
    expect(tm.invariantMatched).toBe(true);

    // Range spanning ruby base + following char cleanly bridges skipped <rt>
    const kanjiIdx = expected.indexOf('漢字語');
    const r = tm.rangeFor(kanjiIdx, kanjiIdx + 3);
    expect(r).not.toBeNull();
    expect(r!.toString()).toContain('漢字');

    // Hitting a skipped <rt> node snaps forward to '語'
    const rtText = container.querySelector('rt')!.firstChild!;
    const snapped = tm.offsetFromPointOrRangeNode(rtText, 1);
    expect(snapped).toBe(expected.indexOf('語'));
  });
});

describe('Highlighter Seam-Free Line Rects & E-Ink 2px Underline (§8.7, #13 P2 #3)', () => {
  it('merges inline fragments and clamps vertical adjacency so zero pixels overlap', () => {
    const raw = [
      { left: 32, top: 100.4, right: 140, bottom: 124.7, width: 108, height: 24.3 },
      { left: 140, top: 100.2, right: 320, bottom: 124.8, width: 180, height: 24.6 },
      // Second line slightly overlapping by 1.2px due to font ascent/descent box:
      { left: 32, top: 123.6, right: 290, bottom: 148.2, width: 258, height: 24.6 },
    ];

    const merged = mergeLineRects(raw, 0);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.left).toBe(32);
    expect(merged[0]!.right).toBe(320);
    // Zero vertical overlap seam!
    expect(merged[0]!.bottom).toBeLessThanOrEqual(merged[1]!.top);
  });

  it('draws 2px #000000 underline only in E-Ink mode and never registers word highlight', () => {
    const doc = document.implementation.createHTMLDocument('test');
    doc.body.innerHTML = '<p>Hello quiet world.</p>';
    const tm = new TextMap(doc.body, 'Hello quiet world.');
    const sectionDoc = {
      index: 0,
      unit: { start: 0, end: 18 },
      xhtml: '<p>Hello quiet world.</p>',
      css: '',
      lang: 'en',
      dir: 'ltr' as const,
      text: { text: 'Hello quiet world.', blocks: [{ start: 0, end: 18, kind: 'p' as const, lang: 'en' }] },
      resources: [],
    };

    // Stub Range.prototype.getClientRects in jsdom for this document
    const textRangeProto = Object.getPrototypeOf(doc.createRange()) as Range;
    const origGetRects = textRangeProto.getClientRects;
    textRangeProto.getClientRects = () =>
      ([
        { left: 32, top: 100, right: 180, bottom: 122, width: 148, height: 22, x: 32, y: 100, toJSON: () => ({}) },
      ] as unknown as DOMRectList);

    try {
      const hl = new Highlighter({
        frameDoc: doc,
        textMap: tm,
        sectionDoc,
        forceOverlayFallback: true,
      });

      hl.paintSpeech({
        sentence: { start: 0, end: 18 },
        word: { start: 6, end: 11 },
        settings: DEFAULT_APP_SETTINGS,
        isEink: true,
      });

      const lines = doc.querySelectorAll('.mb-hl-overlay-eink-line');
      expect(lines).toHaveLength(1);
      expect((lines[0] as HTMLElement).style.height).toBe('2px');
      expect((lines[0] as HTMLElement).style.backgroundColor).toBe('rgb(0, 0, 0)');
      expect(doc.querySelectorAll('.mb-hl-overlay-box')).toHaveLength(0);

      // Independent speechLayer and searchLayer: paintSearchHit clears old search lines and survives paintSpeech
      hl.paintSearchHit({ start: 0, end: 5 }, true);
      hl.paintSearchHit({ start: 6, end: 11 }, true);
      expect(doc.querySelectorAll('[data-layer="search"] .mb-hl-overlay-eink-line')).toHaveLength(1);

      hl.paintSpeech({
        sentence: { start: 0, end: 18 },
        word: null,
        settings: DEFAULT_APP_SETTINGS,
        isEink: true,
      });
      expect(doc.querySelectorAll('[data-layer="speech"] .mb-hl-overlay-eink-line')).toHaveLength(1);
      expect(doc.querySelectorAll('[data-layer="search"] .mb-hl-overlay-eink-line')).toHaveLength(1);

      hl.paintSearchHit(null, true);
      expect(doc.querySelectorAll('[data-layer="search"] .mb-hl-overlay-eink-line')).toHaveLength(0);
      expect(doc.querySelectorAll('[data-layer="speech"] .mb-hl-overlay-eink-line')).toHaveLength(1);
    } finally {
      textRangeProto.getClientRects = origGetRects;
    }
  });
});

describe('AutoPageTurn Straddling Sentence Logic (§8.7)', () => {
  it('turns proportionally across a page break when no word event arrives, or immediately on word boundary', () => {
    vi.useFakeTimers();
    try {
      const apt = new AutoPageTurn();
      let page = 0;
      const adapter = {
        visibleSection: 0,
        currentPage: () => page,
        pageOf: (off: number) => (off < 40 ? 0 : 1),
        countCharsOnPage: () => 40,
        goToPage: (p: number) => {
          page = p;
        },
        jumpToLocator: () => {},
      };

      const straddling = {
        id: '0:0-100',
        section: 0,
        start: 0,
        end: 100,
        blockIndex: 0,
        text: 'a'.repeat(100),
        lang: 'en',
        pauseAfterMs: 200,
      };

      // Attached duration 2000ms at 1.0x, 40/100 chars on page 0 -> turns at 800ms
      apt.onUtteranceStart(straddling, adapter, { rate: 1.0, attachedDurationMs: 2000, now: 1000 });
      expect(page).toBe(0);
      vi.advanceTimersByTime(790);
      expect(page).toBe(0);
      vi.advanceTimersByTime(20);
      expect(page).toBe(1);

      // Word boundary crossing page break turns immediately and cancels timer
      page = 0;
      apt.onUtteranceStart(straddling, adapter, { rate: 1.0, attachedDurationMs: 2000, now: 3000 });
      apt.onUtteranceWord(straddling, 45, adapter);
      expect(page).toBe(1);
      apt.reset();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('[P1-F1] Char-Based Section Fraction & Go-to-% Share Resolution', () => {
  it('computes exact 0/20/40/60/80% TOC labels and exact char-share locators on single-file 5-chapter EPUB with byte sizeHint mismatch', async () => {
    const fixture = buildSingleFileFiveChapterFixture();
    const host = createMockPlatformHost({ books: [fixture] });
    const session = await host.openMockSession('b_single5');

    // sizeHint is 42,000 bytes whereas counted text is 75,000 chars across 2 virtual render units
    expect(session.spine[0]!.sizeHint).toBe(42_000);
    const fullCharLen = await ensureSectionCharLength(session, 0);
    expect(fullCharLen).toBe(75_000);

    const tocPercents = session.toc.map((item) =>
      Math.round(fractionForSessionLocator(session, item.locator) * 100),
    );
    expect(tocPercents).toEqual([0, 20, 40, 60, 80]);

    // Resolving fraction -> locator uses 75,000 char count (not 42,000 byte sizeHint!)
    const at60 = await resolveLocatorForFraction(session, 0.6);
    expect(at60).toEqual({ section: 0, offset: 45_000 });
    expect(Math.round(fractionForSessionLocator(session, at60) * 100)).toBe(60);

    const at99 = await resolveLocatorForFraction(session, 0.99);
    expect(at99).toEqual({ section: 0, offset: 74_250 });
    expect(Math.round(fractionForSessionLocator(session, at99) * 100)).toBe(99);

    session.close();
  });
});

describe('[v0.2.12] Unified Zero-Snap Paging (ARCHITECTURE.md §6.3), Paginator Caching & Highlighter No-Op Guards', () => {
  it('enforces overflow:hidden + descendant touch-action:none + no-user-drag without CSS scroll-snap in both normal and E-Ink modes', () => {
    const geom = computePaginationGeometry({
      frameWidth: 393,
      frameHeight: 852,
      fontScale: 100,
      margins: 'medium',
      safeTop: 59,
      safeBottom: 34,
      isEink: false,
    });
    const normalCss = buildFrameUserStylesheet({
      settings: DEFAULT_APP_SETTINGS,
      isEink: false,
      geom,
      bookLang: 'zh-Hans',
    });
    expect(normalCss).toContain('overflow: hidden !important;');
    expect(normalCss).toContain('html, body, body *');
    expect(normalCss).toContain('touch-action: none !important;');
    expect(normalCss).toContain('-webkit-overflow-scrolling: auto !important;');
    expect(normalCss).toContain('overflow: visible !important;');
    expect(normalCss).toContain('-webkit-user-drag: none;');
    expect(normalCss).not.toContain('scroll-snap-type');
    expect(normalCss).not.toContain('overflow-x: auto');

    const einkCss = buildFrameUserStylesheet({
      settings: DEFAULT_APP_SETTINGS,
      isEink: true,
      geom,
      bookLang: 'zh-Hans',
    });
    expect(einkCss).toContain('overflow: hidden !important;');
    expect(einkCss).toContain('touch-action: none !important;');
    expect(einkCss).not.toContain('scroll-snap-type');
  });

  it('drives intra-chapter drags & Hermite tweens via html.scrollLeft without body transforms, settles interrupted turns, and caches firstVisibleLocator', () => {
    vi.useFakeTimers();
    const doc = document.implementation.createHTMLDocument('scroll-turn-test');
    const text = 'A'.repeat(200) + 'B'.repeat(200) + 'C'.repeat(200);
    doc.body.innerHTML = `<p>${text}</p>`;
    const tm = new TextMap(doc.body, text);
    const sectionDoc = {
      index: 0,
      unit: { start: 0, end: text.length },
      xhtml: `<p>${text}</p>`,
      css: '',
      lang: 'en',
      dir: 'ltr' as const,
      text: { text, blocks: [{ start: 0, end: text.length, kind: 'p' as const, lang: 'en' }] },
      resources: [],
    };
    const geom = computePaginationGeometry({
      frameWidth: 393,
      frameHeight: 852,
      fontScale: 100,
      margins: 'medium',
      safeTop: 0,
      safeBottom: 0,
      isEink: false,
    });

    // Stub sentinel + char rects so chapter spans 3 pages (0, 1, 2)
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    const rangeProto = Object.getPrototypeOf(doc.createRange()) as Range;
    const origRangeRects = rangeProto.getClientRects;
    let rangeRectCalls = 0;

    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.id === 'mb-end') {
        const x = geom.G / 2 + 2 * geom.P + 40 - doc.documentElement.scrollLeft;
        return {
          left: x,
          right: x,
          top: 100,
          bottom: 101,
          width: 0,
          height: 1,
          x,
          y: 100,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect.call(this);
    };

    rangeProto.getClientRects = function () {
      rangeRectCalls += 1;
      const off = this.startOffset;
      const page = off < 200 ? 0 : off < 400 ? 1 : 2;
      const x = geom.G / 2 + page * geom.P + 10 - doc.documentElement.scrollLeft;
      return ([
        {
          left: x,
          right: x + 10,
          top: 100,
          bottom: 120,
          width: 10,
          height: 20,
          x,
          y: 100,
          toJSON: () => ({}),
        },
      ] as unknown) as DOMRectList;
    };

    try {
      const pag = new Paginator({
        frameDoc: doc,
        textMap: tm,
        sectionDoc,
        geometry: geom,
        isEink: false,
      });

      expect(pag.getPageCount()).toBe(3);
      expect(doc.getElementById('mb-snap-track')).toBeNull();

      // Page 0 is O(1) without touching DOM rects
      rangeRectCalls = 0;
      expect(pag.firstVisibleLocator(0)).toEqual({ section: 0, offset: 0 });
      expect(rangeRectCalls).toBe(0);

      // First call to page 1 resolves and caches; second call makes 0 DOM rect calls
      const loc1 = pag.firstVisibleLocator(1);
      expect(loc1).toEqual({ section: 0, offset: 200 });
      expect(rangeRectCalls).toBeGreaterThan(0);
      const afterFirst = rangeRectCalls;
      expect(pag.peekCachedFirstVisibleLocator(1)).toEqual({ section: 0, offset: 200 });
      expect(pag.firstVisibleLocator(1)).toEqual({ section: 0, offset: 200 });
      expect(rangeRectCalls).toBe(afterFirst);

      // Live drag updates `html.scrollLeft` directly (never mutating `body.style.transform`) and clamps at Page 0
      pag.setDragOffset(80);
      expect(doc.documentElement.scrollLeft).toBe(0);
      expect(doc.body.style.transform).toBe('');
      pag.setDragOffset(-72);
      expect(doc.documentElement.scrollLeft).toBe(72);
      expect(doc.body.style.transform).toBe('');

      // Animated turn to Page 1 runs velocity-matched Hermite tween and settles synchronously on interruption
      let settledCount = 0;
      pag.goToPage(1, {
        animate: true,
        isEink: false,
        velocityPxPerMs: -0.6,
        onSettled: () => {
          settledCount += 1;
        },
      });
      expect(pag.isTransitioning()).toBe(true);
      expect(doc.body.style.transform).toBe('');

      pag.settlePendingTransition();
      expect(pag.isTransitioning()).toBe(false);
      expect(settledCount).toBe(1);
      expect(doc.documentElement.scrollLeft).toBe(geom.Vw);

      // Cancelled short drag springs back cleanly to Page 1
      pag.setDragOffset(-24);
      expect(doc.documentElement.scrollLeft).toBe(geom.Vw + 24);
      pag.goToPage(1, { animate: true, isEink: false });
      expect(pag.isTransitioning()).toBe(true);
      vi.advanceTimersByTime(300);
      expect(pag.isTransitioning()).toBe(false);
      expect(doc.documentElement.scrollLeft).toBe(geom.Vw);

      // E-Ink mode applies instant `scrollLeft` with zero tween or transform
      pag.updateGeometry(geom, true);
      expect(pag.peekCachedFirstVisibleLocator(1)).toBeNull();
      pag.goToPage(2, { animate: true, isEink: true });
      expect(pag.isTransitioning()).toBe(false);
      expect(doc.body.style.transform).toBe('');
      expect(doc.documentElement.scrollLeft).toBe(geom.Vw * 2);
      pag.destroy();
    } finally {
      vi.useRealTimers();
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
      rangeProto.getClientRects = origRangeRects;
    }
  });

  it('handles RTL scrollLeft drag/turn direction and never poisons firstLocatorCache on trailing blank/image pages', () => {
    const doc = document.implementation.createHTMLDocument('rtl-blank-test');
    const text = 'A'.repeat(200) + 'B'.repeat(200);
    doc.body.innerHTML = `<p>${text}</p>`;
    const tm = new TextMap(doc.body, text);
    const sectionDoc = {
      index: 0,
      unit: { start: 0, end: text.length },
      xhtml: `<p>${text}</p>`,
      css: '',
      lang: 'ar',
      dir: 'rtl' as const,
      text: { text, blocks: [{ start: 0, end: text.length, kind: 'p' as const, lang: 'ar' }] },
      resources: [],
    };
    const geom = computePaginationGeometry({
      frameWidth: 393,
      frameHeight: 852,
      fontScale: 100,
      margins: 'medium',
      safeTop: 0,
      safeBottom: 0,
      isEink: false,
    });

    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    const rangeProto = Object.getPrototypeOf(doc.createRange()) as Range;
    const origRangeRects = rangeProto.getClientRects;

    // 3 pages total (sentinel on page 2), but all text lives on pages 0 and 1 (page 2 is image-only!)
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.id === 'mb-end') {
        const right = geom.Vw - (geom.G / 2 + 2 * geom.P + 40);
        return {
          left: right,
          right,
          top: 100,
          bottom: 101,
          width: 0,
          height: 1,
          x: right,
          y: 100,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect.call(this);
    };

    rangeProto.getClientRects = function () {
      const off = this.startOffset;
      const page = off < 200 ? 0 : 1;
      const right = geom.Vw - (geom.G / 2 + page * geom.P + 10);
      return ([
        {
          left: right - 10,
          right,
          top: 100,
          bottom: 120,
          width: 10,
          height: 20,
          x: right - 10,
          y: 100,
          toJSON: () => ({}),
        },
      ] as unknown) as DOMRectList;
    };

    try {
      const pag = new Paginator({
        frameDoc: doc,
        textMap: tm,
        sectionDoc,
        geometry: geom,
        isEink: false,
      });

      expect(pag.getPageCount()).toBe(3);
      // Trailing image-only page (page 2) must clamp to end of text (399), NEVER poison cache with 0
      expect(pag.firstVisibleLocator(2)).toEqual({ section: 0, offset: text.length - 1 });
      // Earlier page 1 still resolves cleanly to 200!
      expect(pag.firstVisibleLocator(1)).toEqual({ section: 0, offset: 200 });

      // RTL drag right (+60px) reveals Page 1 without mutating `body.style.transform`, and `goToPage(1)` lands on Page 1
      pag.setDragOffset(60);
      expect(Math.abs(doc.documentElement.scrollLeft)).toBe(60);
      expect(doc.body.style.transform).toBe('');
      pag.goToPage(1, { animate: false, isEink: false });
      expect(Math.abs(doc.documentElement.scrollLeft)).toBe(geom.Vw);
      pag.destroy();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
      rangeProto.getClientRects = origRangeRects;
    }
  });

  it('skips DOM allocation on no-op Highlighter clears when Read Aloud and Search are inactive', () => {
    const doc = document.implementation.createHTMLDocument('hl-noop');
    doc.body.innerHTML = '<p>Quiet text.</p>';
    const tm = new TextMap(doc.body, 'Quiet text.');
    const sectionDoc = {
      index: 0,
      unit: { start: 0, end: 11 },
      xhtml: '<p>Quiet text.</p>',
      css: '',
      lang: 'en',
      dir: 'ltr' as const,
      text: { text: 'Quiet text.', blocks: [{ start: 0, end: 11, kind: 'p' as const, lang: 'en' }] },
      resources: [],
    };
    const hl = new Highlighter({
      frameDoc: doc,
      textMap: tm,
      sectionDoc,
      forceOverlayFallback: true,
    });
    hl.paintSpeech({ sentence: null, word: null, settings: DEFAULT_APP_SETTINGS, isEink: false });
    hl.paintSearchHit(null, false);
    expect(doc.querySelector('[data-testid="mb-highlight-overlay"]')).toBeNull();
  });

  it('scales oversized table/pre/figure in narrow portrait and clears sticky inline transform when viewport widens without clobbering publisher transforms', () => {
    const doc = document.implementation.createHTMLDocument('oversized-scale-test');
    doc.body.innerHTML = [
      '<p>Prose</p>',
      '<table id="wide-table"><tr><td>Wide</td></tr></table>',
      '<pre id="wide-pre">const x = 1;</pre>',
      '<figure id="pub-figure" style="transform: rotate(2deg); transform-origin: center center;"><figcaption>Fig</figcaption></figure>',
    ].join('');

    const wideTable = doc.getElementById('wide-table') as HTMLElement;
    const widePre = doc.getElementById('wide-pre') as HTMLElement;
    const pubFigure = doc.getElementById('pub-figure') as HTMLElement;

    let tableWidth = 600;
    let preWidth = 500;
    let pubFigWidth = 200;

    Object.defineProperty(wideTable, 'scrollWidth', { configurable: true, get: () => tableWidth });
    Object.defineProperty(widePre, 'scrollWidth', { configurable: true, get: () => preWidth });
    Object.defineProperty(pubFigure, 'scrollWidth', { configurable: true, get: () => pubFigWidth });

    const tm = new TextMap(doc.body, 'ProseWideconst x = 1;Fig');
    const sectionDoc = {
      index: 0,
      unit: { start: 0, end: 24 },
      xhtml: doc.body.innerHTML,
      css: '',
      lang: 'en',
      dir: 'ltr' as const,
      text: { text: 'ProseWideconst x = 1;Fig', blocks: [{ start: 0, end: 24, kind: 'p' as const, lang: 'en' }] },
      resources: [],
    };

    // 1. Phone portrait (393x852 -> Cw = 328): table (600) and pre (500) are scaled down and tagged; publisher-styled figure (200) stays untouched
    const portraitGeom = computePaginationGeometry({
      frameWidth: 393,
      frameHeight: 852,
      fontScale: 100,
      margins: 'medium',
      safeTop: 0,
      safeBottom: 0,
      isEink: false,
    });
    expect(portraitGeom.Cw).toBe(328);

    const pag = new Paginator({
      frameDoc: doc,
      textMap: tm,
      sectionDoc,
      geometry: portraitGeom,
      isEink: false,
    });

    expect(wideTable.dataset.minibookScaled).toBe('1');
    expect(wideTable.style.transform).toBe(`scale(${(328 / 600).toFixed(4)})`);
    expect(wideTable.style.transformOrigin).toBe('top left');
    expect(widePre.dataset.minibookScaled).toBe('1');
    expect(widePre.style.transform).toBe(`scale(${(328 / 500).toFixed(4)})`);
    expect(pubFigure.dataset.minibookScaled).toBeUndefined();
    expect(pubFigure.style.transform).toBe('rotate(2deg)');
    expect(pubFigure.style.transformOrigin).toBe('center center');

    // 2. Rotate to wider tablet/landscape (1050x820 -> Cw = 646): previously scaled table & pre clear inline transform and marker; publisher figure stays untouched
    const wideGeom = computePaginationGeometry({
      frameWidth: 1050,
      frameHeight: 820,
      fontScale: 100,
      margins: 'medium',
      safeTop: 0,
      safeBottom: 0,
      isEink: false,
    });
    expect(wideGeom.Cw).toBe(646);

    pag.updateGeometry(wideGeom, false);

    expect(wideTable.style.transform).toBe('');
    expect(wideTable.style.transformOrigin).toBe('');
    expect(wideTable.dataset.minibookScaled).toBeUndefined();
    expect(widePre.style.transform).toBe('');
    expect(widePre.style.transformOrigin).toBe('');
    expect(widePre.dataset.minibookScaled).toBeUndefined();
    expect(pubFigure.style.transform).toBe('rotate(2deg)');
    expect(pubFigure.style.transformOrigin).toBe('center center');
    expect(pubFigure.dataset.minibookScaled).toBeUndefined();

    // 3. Intermediate width (520x820 -> Cw = 456): table (600) re-scales freshly (ratio 456/600) while pre (500 -> 456/500) re-scales accurately,
    // and widening again clears both cleanly.
    const midGeom = computePaginationGeometry({
      frameWidth: 520,
      frameHeight: 820,
      fontScale: 100,
      margins: 'medium',
      safeTop: 0,
      safeBottom: 0,
      isEink: false,
    });
    expect(midGeom.Cw).toBe(456);
    pag.updateGeometry(midGeom, false);
    expect(wideTable.dataset.minibookScaled).toBe('1');
    expect(wideTable.style.transform).toBe(`scale(${(456 / 600).toFixed(4)})`);
    expect(widePre.dataset.minibookScaled).toBe('1');
    expect(widePre.style.transform).toBe(`scale(${(456 / 500).toFixed(4)})`);

    // 4. Shrinking content width (or widening viewport back) restores full width
    tableWidth = 400;
    preWidth = 400;
    pubFigWidth = 200;
    pag.updateGeometry(midGeom, false);
    expect(wideTable.style.transform).toBe('');
    expect(wideTable.dataset.minibookScaled).toBeUndefined();
    expect(widePre.style.transform).toBe('');
    expect(widePre.dataset.minibookScaled).toBeUndefined();
    expect(pubFigure.style.transform).toBe('rotate(2deg)');

    pag.destroy();
  });
});
