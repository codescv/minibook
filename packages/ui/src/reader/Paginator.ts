import type { Locator, MarginPreset, ReadingDirection, SectionDoc } from '@minibook/core';
import type { TextMap } from './TextMap';

export interface PaginationGeometryInput {
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly fontScale: number;
  readonly margins: MarginPreset;
  readonly safeTop: number;
  readonly safeBottom: number;
  readonly isEink: boolean;
  readonly isCoverLike?: boolean;
}

export interface PaginationGeometry {
  /** Floored viewport width: exact integer multiple of `2 * n`. */
  readonly Vw: number;
  readonly Vh: number;
  /** Columns per screen (`1`, or `2` when `frameWidth >= 1100` in landscape). */
  readonly n: 1 | 2;
  /** Column stride `P = Vw / n` (even integer). */
  readonly P: number;
  /** Column text measure `Cw <= round(34 * fontSizePx)`. */
  readonly Cw: number;
  /** Column gap `G = P - Cw` (even integer, `>= gMin`; `n * (Cw + G) === Vw`). */
  readonly G: number;
  /** Maximum measure `round(34 * fontSizePx)`. */
  readonly M: number;
  readonly fontSizePx: number;
  /** Constant top padding `48 + safeTop` (never changes when Chrome toggles). */
  readonly pt: number;
  /** Constant bottom padding `64 + safeBottom` (never changes when Chrome/ReadAloudBar toggles). */
  readonly pb: number;
  readonly contentHeight: number;
}

const BASE_SIDE_MARGIN: Record<MarginPreset, number> = {
  narrow: 24,
  medium: 32,
  wide: 48,
};

/**
 * Computes exact integer multicol geometry (`ARCHITECTURE.md` §6.3 & `UI_SPEC.md` §3.3).
 * Guarantees:
 *   1. `Cw <= round(34 * fontSizePx)` (whenever `P > gMin`)
 *   2. `G` is an even integer (`G/2` is an exact integer)
 *   3. `n * (Cw + G) === Vw`
 *   4. `pt = 48 + safeTop`, `pb = 64 + safeBottom` (constant across bare / chrome / TTS)
 */
export function computePaginationGeometry(input: PaginationGeometryInput): PaginationGeometry {
  const rawW = Math.max(120, Math.floor(input.frameWidth));
  const Vh = Math.max(180, Math.floor(input.frameHeight));

  const n: 1 | 2 =
    !input.isCoverLike && rawW >= 1100 && rawW > Vh ? 2 : 1;

  const Vw = Math.max(2 * n, Math.floor(rawW / (2 * n)) * (2 * n));
  const P = Vw / n;

  const baseFontPx = rawW >= 840 ? 19 : 18;
  const effectiveScale = input.isEink ? Math.max(100, input.fontScale) : input.fontScale;
  const fontSizePx = Math.round(((baseFontPx * effectiveScale) / 100) * 100) / 100;
  const M = Math.round(34 * fontSizePx);

  const baseMargin = BASE_SIDE_MARGIN[input.margins];
  const m = rawW >= 840 ? Math.round(baseMargin * 1.5) : baseMargin;
  const gMin = n === 2 ? Math.max(2 * m, 64) : 2 * m;

  let Cw = Math.min(P - gMin, M);
  if (Cw < 40) {
    Cw = Math.max(2, P - Math.min(P - 2, 32));
  }
  if ((P - Cw) % 2 !== 0) {
    Cw -= 1;
  }
  const G = P - Cw;

  const pt = Math.round(48 + Math.max(0, input.safeTop));
  const pb = Math.round(64 + Math.max(0, input.safeBottom));
  const contentHeight = Math.max(60, Vh - pt - pb);

  return {
    Vw,
    Vh,
    n,
    P,
    Cw,
    G,
    M,
    fontSizePx,
    pt,
    pb,
    contentHeight,
  };
}

let cachedRtlNegativeScroll: boolean | null = null;

function usesNegativeRtlScroll(doc: Document): boolean {
  if (cachedRtlNegativeScroll !== null) return cachedRtlNegativeScroll;
  try {
    const probe = doc.createElement('div');
    probe.dir = 'rtl';
    probe.style.cssText =
      'position:fixed;top:-9999px;width:10px;height:10px;overflow:scroll;direction:rtl;';
    const inner = doc.createElement('div');
    inner.style.cssText = 'width:30px;height:10px;';
    probe.appendChild(inner);
    doc.body.appendChild(probe);
    probe.scrollLeft = -5;
    cachedRtlNegativeScroll = probe.scrollLeft < 0;
    probe.remove();
  } catch {
    cachedRtlNegativeScroll = true;
  }
  return cachedRtlNegativeScroll;
}

export class Paginator {
  private readonly frameDoc: Document;
  private readonly textMap: TextMap;
  private readonly sectionDoc: SectionDoc;
  private geom: PaginationGeometry;
  private dir: ReadingDirection;
  private isEink: boolean;
  private columnCount = 1;
  private screenCount = 1;
  private currentPage = 0;
  private tweenRaf: number | null = null;
  private layoutVersion = 0;
  private snapTrackKey = '';
  private readonly firstLocatorCache = new Map<number, Locator>();
  private readonly pageOfCache = new Map<number, number>();

  constructor(options: {
    readonly frameDoc: Document;
    readonly textMap: TextMap;
    readonly sectionDoc: SectionDoc;
    readonly geometry: PaginationGeometry;
    readonly isEink?: boolean;
  }) {
    this.frameDoc = options.frameDoc;
    this.textMap = options.textMap;
    this.sectionDoc = options.sectionDoc;
    this.geom = options.geometry;
    this.dir = options.sectionDoc.dir;
    this.isEink = Boolean(options.isEink);
    this.ensureSentinel();
    this.scaleOversizedBlocks();
    this.measure();
  }

  getGeometry(): PaginationGeometry {
    return this.geom;
  }

  getLayoutVersion(): number {
    return this.layoutVersion;
  }

  getPageCount(): number {
    return this.screenCount;
  }

  getColumnCount(): number {
    return this.columnCount;
  }

  getCurrentPage(): number {
    return this.currentPage;
  }

  isTweening(): boolean {
    return this.tweenRaf !== null;
  }

  pauseSnap(): void {
    if (!this.isEink) {
      this.frameDoc.documentElement.setAttribute('data-mb-snap-paused', '1');
    }
  }

  resumeSnap(): void {
    this.frameDoc.documentElement.removeAttribute('data-mb-snap-paused');
  }

  updateGeometry(next: PaginationGeometry, isEink?: boolean): void {
    this.cancelTween();
    if (isEink !== undefined) {
      this.isEink = isEink;
    }
    this.geom = next;
    this.ensureSentinel();
    this.scaleOversizedBlocks();
    this.measure();
  }

  private cancelTween(): void {
    if (this.tweenRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.tweenRaf);
      this.tweenRaf = null;
    }
    this.resumeSnap();
  }

  private invalidateCaches(): void {
    this.layoutVersion += 1;
    this.firstLocatorCache.clear();
    this.pageOfCache.clear();
  }

  private ensureSentinel(): HTMLElement {
    let el = this.frameDoc.getElementById('mb-end');
    if (!el) {
      el = this.frameDoc.createElement('span');
      el.id = 'mb-end';
      el.setAttribute('data-mb-skip', '');
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = 'display:inline-block;width:0px;height:1px;padding:0;margin:0;vertical-align:baseline;';
      this.frameDoc.body.appendChild(el);
    } else if (el !== this.frameDoc.body.lastElementChild) {
      this.frameDoc.body.appendChild(el);
    }
    return el;
  }

  /**
   * Ensures `html.scrollWidth >= S * Vw` even when trailing end padding (`G/2`) or an empty
   * trailing spread column (`n = 2`, odd `K`) would otherwise cause `scrollLeft` to clamp short
   * of `(S - 1) * Vw` on the last page of a render unit. In normal mode (`!isEink`), also
   * maintains invisible per-page CSS Scroll Snap targets (`#mb-snap-track`) so native 120Hz
   * compositor scrolling (`UIScrollView` / Blink `cc`) snaps cleanly to every page boundary.
   */
  private syncScrollExtentSpacer(screenCount: number): void {
    const html = this.frameDoc.documentElement;
    const negRtl = this.dir === 'rtl' && usesNegativeRtlScroll(this.frameDoc);
    let spacer = this.frameDoc.getElementById('mb-scroll-spacer');
    if (!spacer) {
      spacer = this.frameDoc.createElement('div');
      spacer.id = 'mb-scroll-spacer';
      spacer.setAttribute('data-mb-skip', '');
      spacer.setAttribute('aria-hidden', 'true');
      html.appendChild(spacer);
    }
    const totalPx = Math.max(1, screenCount * this.geom.Vw);
    if (negRtl) {
      spacer.style.cssText = `position:absolute;top:0;right:${totalPx - 1}px;width:1px;height:1px;pointer-events:none;`;
    } else {
      spacer.style.cssText = `position:absolute;top:0;left:${totalPx - 1}px;width:1px;height:1px;pointer-events:none;`;
    }

    if (this.isEink) {
      html.removeAttribute('data-mb-single-page');
      html.removeAttribute('data-mb-snap-paused');
      html.removeAttribute('data-mb-selection-lock');
      const existingTrack = this.frameDoc.getElementById('mb-snap-track');
      if (existingTrack) existingTrack.remove();
      this.snapTrackKey = '';
      return;
    }

    if (screenCount <= 1) {
      html.setAttribute('data-mb-single-page', '1');
    } else {
      html.removeAttribute('data-mb-single-page');
    }

    const nextKey = `${screenCount}:${this.geom.Vw}:${negRtl ? 'r' : 'l'}`;
    if (nextKey === this.snapTrackKey) {
      return;
    }
    this.snapTrackKey = nextKey;

    let track = this.frameDoc.getElementById('mb-snap-track');
    if (screenCount <= 1) {
      if (track) track.replaceChildren();
      return;
    }
    const edgeProp = negRtl ? 'right' : 'left';
    if (!track) {
      track = this.frameDoc.createElement('div');
      track.id = 'mb-snap-track';
      track.setAttribute('data-mb-skip', '');
      track.setAttribute('aria-hidden', 'true');
      html.appendChild(track);
    }
    // Align the track origin with `html`'s inline-start edge (`right: 0` for negative RTL so
    // `stop[0]` covers `[0, Vw]` instead of `[-Vw, 0]`).
    track.style.cssText = `position:absolute;top:0;${edgeProp}:0;width:0;height:0;overflow:visible;pointer-events:none;`;

    const frag = this.frameDoc.createDocumentFragment();
    const Vw = this.geom.Vw;
    for (let s = 0; s < screenCount; s++) {
      const stop = this.frameDoc.createElement('div');
      stop.style.cssText = `position:absolute;top:0;${edgeProp}:${s * Vw}px;width:${Vw}px;height:1px;scroll-snap-align:start;scroll-snap-stop:always;pointer-events:none;`;
      frag.appendChild(stop);
    }
    track.replaceChildren(frag);
  }

  private scaleOversizedBlocks(): void {
    const maxW = this.geom.Cw;
    if (maxW <= 0) return;
    const candidates = this.frameDoc.body.querySelectorAll('table, pre, figure');
    for (const node of candidates) {
      const el = node as HTMLElement;
      const w = el.scrollWidth;
      if (w > maxW + 2) {
        const ratio = maxW / w;
        el.style.transformOrigin = this.dir === 'rtl' ? 'top right' : 'top left';
        el.style.transform = `scale(${ratio.toFixed(4)})`;
      }
    }
  }

  /**
   * Measures total columns `K` and screens `S = ceil(K / n)` using `#mb-end` sentinel
   * (`ARCHITECTURE.md` §6.3 — never relies on `scrollWidth` padding ambiguities).
   */
  measure(): { columnCount: number; pageCount: number } {
    this.invalidateCaches();
    if (this.sectionDoc.isCoverLike) {
      this.columnCount = 1;
      this.screenCount = 1;
      this.currentPage = 0;
      this.syncScrollExtentSpacer(1);
      return { columnCount: 1, pageCount: 1 };
    }

    const sentinel = this.ensureSentinel();
    const rect = sentinel.getBoundingClientRect();
    const html = this.frameDoc.documentElement;
    const { P, G, Vw, n } = this.geom;

    if (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.right === 0) {
      this.columnCount = 1;
      this.screenCount = 1;
      this.syncScrollExtentSpacer(1);
      return { columnCount: 1, pageCount: 1 };
    }

    let K: number;
    if (this.dir === 'rtl') {
      const scrollMag = usesNegativeRtlScroll(this.frameDoc) ? -html.scrollLeft : html.scrollLeft;
      const distFromRight = Vw - rect.right + scrollMag;
      K = Math.max(1, Math.floor((distFromRight - G / 2 + 1) / P) + 1);
    } else {
      const docLeft = rect.left + html.scrollLeft;
      K = Math.max(1, Math.floor((docLeft - G / 2 + 1) / P) + 1);
    }

    const S = Math.max(1, Math.ceil(K / n));
    this.columnCount = K;
    this.screenCount = S;
    this.syncScrollExtentSpacer(S);
    if (this.currentPage >= S) {
      this.currentPage = S - 1;
    }
    return { columnCount: K, pageCount: S };
  }

  targetScrollLeftForPage(page: number): number {
    const s = Math.max(0, Math.min(this.screenCount - 1, page));
    if (this.dir === 'rtl') {
      return usesNegativeRtlScroll(this.frameDoc) ? -s * this.geom.Vw : s * this.geom.Vw;
    }
    return s * this.geom.Vw;
  }

  /**
   * Synchronizes `currentPage` from native compositor scroll (`scrollend` / settle)
   * without writing `scrollLeft` or interrupting GPU scroll physics.
   */
  syncPageFromScroll(): { readonly page: number; readonly changed: boolean } {
    const html = this.frameDoc.documentElement;
    const Vw = Math.max(1, this.geom.Vw);
    const negRtl = this.dir === 'rtl' && usesNegativeRtlScroll(this.frameDoc);
    const signed = negRtl ? -html.scrollLeft : html.scrollLeft;
    const page = Math.max(0, Math.min(this.screenCount - 1, Math.round(signed / Vw)));
    const changed = page !== this.currentPage;
    this.currentPage = page;
    return { page, changed };
  }

  /**
   * Returns logical overscroll past chapter boundaries (`> 0` past last page toward next unit,
   * `< 0` before page 0 toward prev unit, `0` while inside `[0, (S - 1) * Vw]`).
   * Non-zero during iOS/macOS `WKChildScrollView` rubber-banding at chapter edges.
   */
  getBoundaryOverscroll(): number {
    const sl = this.frameDoc.documentElement.scrollLeft;
    const maxMag = Math.max(0, (this.screenCount - 1) * this.geom.Vw);
    if (this.dir === 'rtl' && usesNegativeRtlScroll(this.frameDoc)) {
      if (sl < -maxMag) return -maxMag - sl;
      if (sl > 0) return -sl;
      return 0;
    }
    if (sl > maxMag) return sl - maxMag;
    if (sl < 0) return sl;
    return 0;
  }

  /**
   * Applies a live 1:1 horizontal pointer drag offset (`dx` in screen px, `< 0` when dragging left,
   * `> 0` when dragging right) relative to `currentPage`, revealing the adjacent page content
   * continuously from the viewport edge in normal mode (`!isEink`).
   */
  setDragOffset(dx: number): void {
    if (this.tweenRaf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.tweenRaf);
      this.tweenRaf = null;
    }
    this.pauseSnap();
    const html = this.frameDoc.documentElement;
    const maxMag = Math.max(0, (this.screenCount - 1) * this.geom.Vw);
    const base = this.targetScrollLeftForPage(this.currentPage);

    if (this.dir === 'rtl') {
      if (usesNegativeRtlScroll(this.frameDoc)) {
        const next = Math.max(-maxMag, Math.min(0, base - dx));
        html.scrollLeft = next;
      } else {
        const next = Math.max(0, Math.min(maxMag, base + dx));
        html.scrollLeft = next;
      }
      return;
    }

    const next = Math.max(0, Math.min(maxMag, base - dx));
    html.scrollLeft = next;
  }

  goToPage(
    page: number,
    options?: {
      readonly animate?: boolean;
      readonly isEink?: boolean;
      readonly durationMs?: number;
      readonly velocityPxPerMs?: number;
      readonly onSettled?: () => void;
    },
  ): number {
    this.cancelTween();

    const targetPage = Math.max(0, Math.min(this.screenCount - 1, page));
    this.currentPage = targetPage;
    const html = this.frameDoc.documentElement;
    const targetScroll = this.targetScrollLeftForPage(targetPage);

    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const shouldAnimate =
      Boolean(options?.animate) &&
      !this.isEink &&
      !options?.isEink &&
      !reducedMotion &&
      typeof requestAnimationFrame === 'function' &&
      Math.abs(html.scrollLeft - targetScroll) > 1;

    if (!shouldAnimate) {
      this.resumeSnap();
      html.scrollLeft = targetScroll;
      options?.onSettled?.();
      return targetPage;
    }

    const startScroll = html.scrollLeft;
    const delta = targetScroll - startScroll;
    const dist = Math.abs(delta);
    const rawVel = options?.velocityPxPerMs ?? 0;
    const posRtl = this.dir === 'rtl' && !usesNegativeRtlScroll(this.frameDoc);
    const scrollVel = posRtl ? rawVel : -rawVel;
    const vToward = Math.max(0, scrollVel * Math.sign(delta));

    const durationMs =
      options?.durationMs ??
      (vToward > 0.05
        ? Math.max(90, Math.min(210, Math.round(dist / Math.max(0.85, vToward * 0.55 + 0.85))))
        : Math.max(100, Math.min(185, Math.round(95 + (dist / Math.max(1, this.geom.Vw)) * 85))));

    // Velocity-matched monotone cubic Hermite (`m0 in [1.2, 3.0]` guarantees `h'(t) >= 0`, zero overshoot)
    const m0 =
      vToward > 0.05
        ? Math.max(1.2, Math.min(3.0, (vToward * durationMs) / Math.max(1, dist)))
        : 2.65;

    this.pauseSnap();
    const t0 = performance.now();

    const tick = (now: number): void => {
      const elapsed = now - t0;
      if (elapsed >= durationMs) {
        html.scrollLeft = targetScroll;
        this.tweenRaf = null;
        this.resumeSnap();
        options?.onSettled?.();
        return;
      }
      const p = Math.max(0, Math.min(1, elapsed / durationMs));
      const eased = ((m0 - 2) * p + (3 - 2 * m0)) * p * p + m0 * p;
      html.scrollLeft = startScroll + delta * eased;
      this.tweenRaf = requestAnimationFrame(tick);
    };

    this.tweenRaf = requestAnimationFrame(tick);
    return targetPage;
  }

  /**
   * Finds the first non-empty client rect for `localOffset` (`ARCHITECTURE.md` §6.5):
   * probes forward up to 64 chars, then backward up to 64 chars, and falls back to
   * the containing element's bounding rect so collapsed whitespace never throws or returns undefined.
   */
  rectAt(localOffset: number): DOMRect | null {
    const len = this.textMap.length;
    if (len === 0) {
      return this.frameDoc.body.getBoundingClientRect();
    }
    const base = Math.max(0, Math.min(len - 1, localOffset));

    const tryAt = (idx: number, requirePositiveWidth: boolean): DOMRect | null => {
      const r = this.textMap.charRangeAt(idx);
      if (!r) return null;
      const rects = r.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const rect = rects[i]!;
        if (requirePositiveWidth ? rect.width > 0 : rect.width > 0 || rect.height > 0) {
          return rect;
        }
      }
      return null;
    };

    const maxForward = Math.min(len - 1, base + 64);
    for (let i = base; i <= maxForward; i++) {
      const hit = tryAt(i, true);
      if (hit) return hit;
    }

    const minBackward = Math.max(0, base - 64);
    for (let i = base - 1; i >= minBackward; i--) {
      const hit = tryAt(i, true);
      if (hit) return hit;
    }

    const zeroWidthHit = tryAt(base, false);
    if (zeroWidthHit) return zeroWidthHit;

    const located = this.textMap.locateOffset(base);
    const parentEl = located?.node.parentElement ?? this.frameDoc.body;
    return parentEl.getBoundingClientRect();
  }

  pageOf(sectionOffset: number): number {
    if (this.screenCount <= 1 || this.textMap.length === 0) return 0;
    const local = Math.max(
      0,
      Math.min(this.textMap.length - 1, sectionOffset - this.sectionDoc.unit.start),
    );
    const cached = this.pageOfCache.get(local);
    if (cached !== undefined) return cached;

    const rect = this.rectAt(local);
    if (!rect) return 0;

    const html = this.frameDoc.documentElement;
    const { P, G, Vw, n } = this.geom;

    let column: number;
    if (this.dir === 'rtl') {
      const scrollMag = usesNegativeRtlScroll(this.frameDoc) ? -html.scrollLeft : html.scrollLeft;
      const distFromRight = Vw - rect.right + scrollMag;
      column = Math.floor((distFromRight - G / 2 + 0.5) / P);
    } else {
      const docLeft = rect.left + html.scrollLeft;
      column = Math.floor((docLeft - G / 2 + 0.5) / P);
    }

    const page = Math.max(0, Math.min(this.screenCount - 1, Math.floor(Math.max(0, column) / n)));
    if (this.pageOfCache.size < 2048) {
      this.pageOfCache.set(local, page);
    }
    return page;
  }

  private pointHitsLocalOffset(x: number, y: number, localOffset: number): boolean {
    if (this.textMap.length === 0) return false;
    const candidates = [
      Math.max(0, Math.min(this.textMap.length - 1, localOffset)),
      Math.max(0, Math.min(this.textMap.length - 1, localOffset - 1)),
    ];
    for (const idx of candidates) {
      const r = this.textMap.charRangeAt(idx);
      if (!r) continue;
      const rects = r.getClientRects();
      for (let i = 0; i < rects.length; i++) {
        const rect = rects[i]!;
        if (rect.width <= 0 && rect.height <= 0) continue;
        if (
          x >= rect.left - 8 &&
          x <= rect.right + 8 &&
          y >= rect.top - 6 &&
          y <= rect.bottom + 6
        ) {
          return true;
        }
      }
    }
    return false;
  }

  locatorAtPoint(
    x: number,
    y: number,
    options?: { readonly strictHitRect?: boolean },
  ): Locator | null {
    const doc = this.frameDoc as Document & {
      caretPositionFromPoint?: (px: number, py: number) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (px: number, py: number) => Range | null;
    };

    if (typeof doc.caretPositionFromPoint === 'function') {
      const pos = doc.caretPositionFromPoint(x, y);
      if (pos) {
        const local = this.textMap.offsetFromPointOrRangeNode(pos.offsetNode, pos.offset);
        if (local !== null) {
          if (options?.strictHitRect && !this.pointHitsLocalOffset(x, y, local)) {
            return null;
          }
          return { section: this.sectionDoc.index, offset: this.sectionDoc.unit.start + local };
        }
      }
    }

    if (typeof doc.caretRangeFromPoint === 'function') {
      const range = doc.caretRangeFromPoint(x, y);
      if (range) {
        const local = this.textMap.offsetFromPointOrRangeNode(
          range.startContainer,
          range.startOffset,
        );
        if (local !== null) {
          if (options?.strictHitRect && !this.pointHitsLocalOffset(x, y, local)) {
            return null;
          }
          return { section: this.sectionDoc.index, offset: this.sectionDoc.unit.start + local };
        }
      }
    }

    return null;
  }

  locatorFromRange(range: Range): Locator | null {
    const local = this.textMap.offsetFromPointOrRangeNode(range.startContainer, range.startOffset);
    if (local === null) return null;
    return {
      section: this.sectionDoc.index,
      offset: this.sectionDoc.unit.start + local,
    };
  }

  peekCachedFirstVisibleLocator(page = this.currentPage): Locator | null {
    const clampedPage = Math.max(0, Math.min(this.screenCount - 1, page));
    if (clampedPage <= 0 || this.textMap.length === 0) {
      return { section: this.sectionDoc.index, offset: this.sectionDoc.unit.start };
    }
    return this.firstLocatorCache.get(clampedPage) ?? null;
  }

  firstVisibleLocator(page = this.currentPage): Locator {
    const clampedPage = Math.max(0, Math.min(this.screenCount - 1, page));
    if (clampedPage <= 0 || this.textMap.length === 0) {
      return { section: this.sectionDoc.index, offset: this.sectionDoc.unit.start };
    }

    const cached = this.firstLocatorCache.get(clampedPage);
    if (cached) return cached;

    const unitStart = this.sectionDoc.unit.start;
    let lo = 0;
    let hi = this.textMap.length - 1;

    // Narrow search range using cached neighbor pages
    const prevCached = this.firstLocatorCache.get(clampedPage - 1);
    if (prevCached) {
      lo = Math.max(lo, prevCached.offset - unitStart);
    }
    const nextCached = this.firstLocatorCache.get(clampedPage + 1);
    if (nextCached) {
      hi = Math.min(hi, Math.max(lo, nextCached.offset - unitStart));
    }

    // If `clampedPage` is currently visible, use O(1) top-of-column caret probe to shrink `hi`
    const html = this.frameDoc.documentElement;
    if (Math.abs(html.scrollLeft - this.targetScrollLeftForPage(clampedPage)) <= 2) {
      const probeX =
        this.dir === 'rtl' ? this.geom.Vw - this.geom.G / 2 - 8 : this.geom.G / 2 + 8;
      const probeY = this.geom.pt + Math.round(this.geom.fontSizePx * 0.85);
      const hit = this.locatorAtPoint(probeX, probeY);
      if (hit) {
        const hitLocal = hit.offset - unitStart;
        if (hitLocal >= lo && hitLocal <= hi && this.pageOf(hit.offset) >= clampedPage) {
          hi = hitLocal;
        }
      }
    }

    // Binary search over TextMap for the smallest local offset whose `pageOf` >= `clampedPage`.
    // Track `found` so trailing image/blank pages clamp to `textMap.length - 1` instead of poisoning
    // `firstLocatorCache` with `0` and collapsing `hi` for earlier pages.
    let ans = lo;
    let found = false;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const p = this.pageOf(unitStart + mid);
      if (p >= clampedPage) {
        ans = mid;
        found = true;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (!found) {
      ans = this.textMap.length - 1;
    }

    const result: Locator = {
      section: this.sectionDoc.index,
      offset: unitStart + ans,
    };
    this.firstLocatorCache.set(clampedPage, result);
    return result;
  }

  /**
   * Counts how many characters of `[start, end)` fall on `firstPage` (for `AutoPageTurn` straddling math).
   */
  countCharsOnPage(sectionStart: number, sectionEnd: number, targetPage: number): number {
    const s = Math.max(this.sectionDoc.unit.start, sectionStart);
    const e = Math.min(this.sectionDoc.unit.end, sectionEnd);
    if (e <= s) return 0;

    let lo = s;
    let hi = e - 1;
    let lastOnPage = s;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.pageOf(mid) <= targetPage) {
        lastOnPage = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return Math.max(1, lastOnPage - s + 1);
  }

  destroy(): void {
    this.cancelTween();
    this.firstLocatorCache.clear();
    this.pageOfCache.clear();
  }
}
