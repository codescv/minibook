import type { AppSettings, BookSession, Locator, SectionDoc } from '@minibook/core';
import { handleGlobalKeyDown } from '../app/keymap';
import { freezeAnimatedImages } from '../eink/freeze-images';
import { resolveEffectiveDark } from '../theme/theme-manager';
import { Highlighter } from './Highlighter';
import { getLiterataFrameFontCss } from './literata-blobs';
import { computePaginationGeometry, Paginator, type PaginationGeometry } from './Paginator';
import { ResourceUrlScope } from './ResourceUrls';
import { TextMap } from './TextMap';
import { buildFrameUserStylesheet } from './user-stylesheet';

function buildLayoutSignature(options: {
  readonly settings: AppSettings;
  readonly isEink: boolean;
  readonly frameWidth: number;
  readonly frameHeight: number;
  readonly safeTop: number;
  readonly safeBottom: number;
}): string {
  const s = options.settings;
  const dark = resolveEffectiveDark(s);
  return [
    Math.floor(options.frameWidth),
    Math.floor(options.frameHeight),
    Math.round(options.safeTop),
    Math.round(options.safeBottom),
    options.isEink ? 1 : 0,
    s.fontScale,
    s.fontFamily,
    s.lineSpacing,
    s.margins,
    s.justify ? 1 : 0,
    s.theme,
    s.appearanceMode ?? 'system',
    dark ? 1 : 0,
    s.textBoldness,
  ].join('|');
}

export const FRAME_CSP_CONTENT =
  "default-src 'none'; script-src 'none'; connect-src 'none'; img-src blob: data:; font-src blob: data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

let cachedSandboxValue: string | null = null;

/**
 * Startup probe for WebKit bug 218086 (`ARCHITECTURE.md` §6.1):
 * Checks whether a parent-attached event listener fires inside a script-less
 * `sandbox="allow-same-origin"` `about:blank` iframe. Even when `allow-scripts`
 * is required on older WebKit, layer 3 (`script-src 'none'` CSP meta) + layer 1
 * (sanitizer) + `DOMParser` adoption prevent any script from executing.
 */
export function resolveFrameSandboxAttribute(hostDoc: Document = document): string {
  if (cachedSandboxValue !== null) return cachedSandboxValue;
  try {
    const probe = hostDoc.createElement('iframe');
    probe.setAttribute('sandbox', 'allow-same-origin');
    probe.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden;';
    hostDoc.body.appendChild(probe);
    const fDoc = probe.contentDocument;
    let fired = false;
    if (fDoc) {
      fDoc.addEventListener('mb-sandbox-probe', () => {
        fired = true;
      });
      fDoc.dispatchEvent(new Event('mb-sandbox-probe'));
    }
    probe.remove();
    cachedSandboxValue = fired ? 'allow-same-origin' : 'allow-same-origin allow-scripts';
  } catch {
    cachedSandboxValue = 'allow-same-origin';
  }
  return cachedSandboxValue;
}

export interface FrameGestureCallbacks {
  onPrevPage(velocityPxPerMs?: number): void;
  onNextPage(velocityPxPerMs?: number): void;
  onToggleChrome(): void;
  onInternalLink(rawTarget: string): void;
  onExternalLink(url: string): void;
  onImageZoom(src: string, alt: string): void;
  onSelectionChange(selection: { text: string; locator: Locator } | null): void;
  onReadAloudTapLocator(locator: Locator): boolean;
  onContentRelayout?(): void;
}

export interface FilledFrameUnit {
  readonly iframe: HTMLIFrameElement;
  readonly frameDoc: Document;
  readonly sectionDoc: SectionDoc;
  readonly textMap: TextMap;
  readonly paginator: Paginator;
  readonly highlighter: Highlighter;
  readonly resources: ResourceUrlScope;
  matchesLayout(signature: string): boolean;
  updateStylesAndLayout(
    settings: AppSettings,
    isEink: boolean,
    geom: PaginationGeometry,
    frameWidth?: number,
    layoutSignature?: string,
  ): void;
  dispose(): void;
}

function stripExecutableNodes(root: ParentNode): void {
  const forbidden = root.querySelectorAll(
    'script, iframe, object, embed, applet, meta, base, link, frame',
  );
  for (const el of forbidden) el.remove();
  const all = root.querySelectorAll('*');
  for (const el of all) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'srcset' || name === 'ping') {
        el.removeAttribute(attr.name);
      } else if (
        (name === 'src' || name === 'href' || name === 'xlink:href') &&
        /^\s*(javascript|vbscript):/i.test(val)
      ) {
        el.removeAttribute(attr.name);
      } else if (
        (name === 'src' ||
          name === 'xlink:href' ||
          (name === 'href' &&
            (el.localName === 'image' || el.localName === 'use' || el.localName === 'feImage'))) &&
        val !== '' &&
        !val.startsWith('#') &&
        !val.startsWith('mb-res:') &&
        !val.startsWith('blob:') &&
        !/^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);/i.test(val)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
}

const JAPANESE_KANA_GLOBAL_RE =
  /[\u3041-\u3096\u309D-\u309F\u30A1-\u30FA\u30FD-\u30FF\u31F0-\u31FF]/g;
const CJK_HAN_GLOBAL_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g;
const ASCII_LATIN_GLOBAL_RE = /[A-Za-z]/g;

function detectDominantCjkLang(sampleText: string): 'ja' | 'zh-Hans' | null {
  const snippet = sampleText.slice(0, 4096);
  const kanaCount = snippet.match(JAPANESE_KANA_GLOBAL_RE)?.length ?? 0;
  const hanCount = snippet.match(CJK_HAN_GLOBAL_RE)?.length ?? 0;
  const latinCount = snippet.match(ASCII_LATIN_GLOBAL_RE)?.length ?? 0;

  // Distinguish genuine Japanese prose from Chinese text containing an occasional loan `の`
  if (kanaCount >= 3 && kanaCount * 8 >= hanCount && hanCount + kanaCount > latinCount) {
    return 'ja';
  }
  if (hanCount >= 1 && kanaCount === 0 && hanCount >= latinCount) {
    return 'zh-Hans';
  }
  if (hanCount >= 8 && hanCount > latinCount && kanaCount * 8 < hanCount) {
    return 'zh-Hans';
  }
  return null;
}

export function normalizeAndDetectSectionLang(
  rawLang: string | null | undefined,
  sampleText: string,
): string | null {
  const trimmed = (rawLang ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (lower && lower !== 'und' && lower !== 'mul' && lower !== 'zxx' && lower !== 'unknown') {
    if (/^(?:ja(?=$|[-_])|jpn\b)/.test(lower)) {
      return 'ja';
    }
    if (/^zh[-_](?:tw|hk|mo|hant)\b/.test(lower)) {
      return 'zh-Hant';
    }
    if (/^(?:zh(?=$|[-_])|zho\b|chi\b)/.test(lower)) {
      return 'zh-Hans';
    }
    if (/^(?:ko(?=$|[-_])|kor\b)/.test(lower)) {
      return 'ko';
    }
    // Many Chinese/Japanese EPUBs exported from Calibre or Sigil carry a default `lang="en"`:
    // when the actual section text is predominantly CJK, override so WebKit/CSS uses CJK fonts & 2em indent.
    const cjkOverride = detectDominantCjkLang(sampleText);
    if (cjkOverride && sampleText.slice(0, 4096).match(CJK_HAN_GLOBAL_RE)?.length) {
      const hanLen = sampleText.slice(0, 4096).match(CJK_HAN_GLOBAL_RE)?.length ?? 0;
      const kanaLen = sampleText.slice(0, 4096).match(JAPANESE_KANA_GLOBAL_RE)?.length ?? 0;
      if (hanLen + kanaLen >= 6) {
        return cjkOverride;
      }
    }
    return trimmed;
  }
  const detected = detectDominantCjkLang(sampleText);
  if (detected) {
    return detected;
  }
  const snippet = sampleText.slice(0, 4096);
  if ((snippet.match(JAPANESE_KANA_GLOBAL_RE)?.length ?? 0) > 0) {
    return 'ja';
  }
  if ((snippet.match(CJK_HAN_GLOBAL_RE)?.length ?? 0) > 0) {
    return 'zh-Hans';
  }
  return null;
}

function parseBookXhtml(xhtml: string, lang: string | null, dir: 'ltr' | 'rtl'): Document {
  const langAttr = lang ? ` xml:lang="${lang}" lang="${lang}"` : '';
  const wrapped = `<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"${langAttr} dir="${dir}"><head></head><body>${xhtml}</body></html>`;
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(wrapped, 'application/xhtml+xml');
  if (!xmlDoc.querySelector('parsererror')) {
    return xmlDoc;
  }
  const htmlDoc = parser.parseFromString(
    `<!DOCTYPE html><html${lang ? ` lang="${lang}"` : ''} dir="${dir}"><head></head><body>${xhtml}</body></html>`,
    'text/html',
  );
  return htmlDoc;
}

/**
 * Manages the active + pre-warmed neighbor iframes (`prevUnit` and `nextUnit`)
 * with 4-layer security isolation and direct `frameDoc` 1:1 gesture bridging (`ARCHITECTURE.md` §6.1).
 */
export class SectionFrameManager {
  private readonly stageEl: HTMLElement;
  private readonly callbacks: FrameGestureCallbacks;
  private activeUnit: FilledFrameUnit | null = null;
  private prevUnit: FilledFrameUnit | null = null;
  private nextUnit: FilledFrameUnit | null = null;
  private isEink = false;
  private edgeTweenTimer: ReturnType<typeof setTimeout> | null = null;
  private edgeTweenCancel: (() => void) | null = null;
  private edgeTweenSettle: (() => void) | null = null;
  private edgeAlreadySlid = false;
  private generation = 0;
  private disposed = false;
  private readonly onStagePointerDown: () => void;

  constructor(stageEl: HTMLElement, callbacks: FrameGestureCallbacks) {
    this.stageEl = stageEl;
    this.callbacks = callbacks;
    // Settle any in-flight chapter-edge commit if the user touches the incoming `pointerEvents: none`
    // neighbor half of the stage mid-animation, preventing a dropped rapid second swipe.
    this.onStagePointerDown = () => {
      this.settlePendingEdgeCommit();
    };
    this.stageEl.addEventListener('pointerdown', this.onStagePointerDown);
  }

  getActive(): FilledFrameUnit | null {
    return this.activeUnit;
  }

  getPrerender(): FilledFrameUnit | null {
    return this.nextUnit ?? this.prevUnit;
  }

  getPrevNeighbor(): FilledFrameUnit | null {
    return this.prevUnit;
  }

  getNextNeighbor(): FilledFrameUnit | null {
    return this.nextUnit;
  }

  /**
   * Returns an already pre-warmed neighbor `SectionDoc` if it matches the requested target,
   * letting `ReaderScreen` bypass redundant `session.loadSection()` work on chapter turns.
   * Priority: explicit `targetUnitIndex` -> explicit `targetOffset` -> `targetEndOfSection` -> unit 0.
   */
  findPrewarmedDoc(
    sectionIndex: number,
    options?: {
      readonly targetUnitIndex?: number;
      readonly targetOffset?: number;
      readonly targetEndOfSection?: boolean;
    },
  ): SectionDoc | null {
    for (const candidate of [this.nextUnit, this.prevUnit]) {
      if (!candidate || candidate.sectionDoc.index !== sectionIndex) continue;
      const doc = candidate.sectionDoc;
      const units = doc.units;
      if (options?.targetUnitIndex !== undefined) {
        if (!units || units.length === 0) {
          if (options.targetUnitIndex === 0) return doc;
          continue;
        }
        const targetRange = units[options.targetUnitIndex];
        if (targetRange && doc.unit.start === targetRange.start) {
          return doc;
        }
        continue;
      }
      if (options?.targetOffset !== undefined) {
        const off = options.targetOffset;
        if (
          off >= doc.unit.start &&
          (off < doc.unit.end || (off === 0 && doc.unit.start === 0))
        ) {
          return doc;
        }
        continue;
      }
      if (options?.targetEndOfSection) {
        if (!units || units.length <= 1) return doc;
        const last = units[units.length - 1];
        if (last && doc.unit.start === last.start) {
          return doc;
        }
        continue;
      }
      if (!units || units.length === 0 || doc.unit.start === units[0]!.start) {
        return doc;
      }
    }
    return null;
  }

  private isEdgeAnimating(): boolean {
    return this.edgeTweenCancel !== null;
  }

  private cancelEdgeTween(): void {
    if (this.edgeTweenTimer !== null) {
      clearTimeout(this.edgeTweenTimer);
      this.edgeTweenTimer = null;
    }
    this.edgeTweenSettle = null;
    if (this.edgeTweenCancel !== null) {
      const cancel = this.edgeTweenCancel;
      this.edgeTweenCancel = null;
      cancel();
    }
  }

  /**
   * Synchronously completes an in-flight chapter-edge commit transition (ONLY invoked by a new
   * user `pointerdown` gesture, never by `resetEdgeTransforms`/`renderActive`/`disposeAll`).
   */
  private settlePendingEdgeCommit(): void {
    const settle = this.edgeTweenSettle;
    if (settle !== null) {
      this.edgeTweenSettle = null;
      settle();
    } else if (this.edgeTweenCancel !== null) {
      this.cancelEdgeTween();
    }
  }

  private setFrameDragging(iframe: HTMLIFrameElement, dragging: boolean): void {
    if (dragging) {
      iframe.setAttribute('data-dragging', 'true');
    } else {
      iframe.removeAttribute('data-dragging');
    }
  }

  resetEdgeTransforms(): void {
    this.cancelEdgeTween();
    this.edgeAlreadySlid = false;
    if (this.activeUnit) {
      this.activeUnit.iframe.style.transition = '';
      this.activeUnit.iframe.style.transform = '';
      this.setFrameDragging(this.activeUnit.iframe, false);
      this.activeUnit.iframe.style.zIndex = '2';
      this.activeUnit.iframe.setAttribute('data-frame-role', 'active');
    }
    if (this.prevUnit) {
      this.prevUnit.iframe.style.transition = '';
      this.prevUnit.iframe.style.transform = '';
      this.setFrameDragging(this.prevUnit.iframe, false);
      this.prevUnit.iframe.style.visibility = 'hidden';
      this.prevUnit.iframe.style.pointerEvents = 'none';
      this.prevUnit.iframe.style.zIndex = '1';
      this.prevUnit.iframe.setAttribute('data-frame-role', 'prev');
    }
    if (this.nextUnit) {
      this.nextUnit.iframe.style.transition = '';
      this.nextUnit.iframe.style.transform = '';
      this.setFrameDragging(this.nextUnit.iframe, false);
      this.nextUnit.iframe.style.visibility = 'hidden';
      this.nextUnit.iframe.style.pointerEvents = 'none';
      this.nextUnit.iframe.style.zIndex = '1';
      this.nextUnit.iframe.setAttribute('data-frame-role', 'next');
    }
  }

  clearNeighbor(role: 'prev' | 'next'): void {
    if (role === 'prev') {
      this.prevUnit?.dispose();
      this.prevUnit = null;
    } else {
      this.nextUnit?.dispose();
      this.nextUnit = null;
    }
  }

  updateActiveStylesAndLayout(options: {
    readonly settings: AppSettings;
    readonly isEink: boolean;
    readonly frameWidth: number;
    readonly frameHeight: number;
    readonly safeTop: number;
    readonly safeBottom: number;
  }): PaginationGeometry | null {
    const active = this.activeUnit;
    if (!active) return null;
    this.isEink = options.isEink;
    const layoutSig = buildLayoutSignature(options);
    const geom = computePaginationGeometry({
      frameWidth: options.frameWidth,
      frameHeight: options.frameHeight,
      fontScale: options.settings.fontScale,
      margins: options.settings.margins,
      safeTop: options.safeTop,
      safeBottom: options.safeBottom,
      isEink: options.isEink,
      ...(active.sectionDoc.isCoverLike !== undefined
        ? { isCoverLike: active.sectionDoc.isCoverLike }
        : {}),
    });
    active.updateStylesAndLayout(
      options.settings,
      options.isEink,
      geom,
      options.frameWidth,
      layoutSig,
    );
    return geom;
  }

  updateNeighborsStylesAndLayout(options: {
    readonly settings: AppSettings;
    readonly isEink: boolean;
    readonly frameWidth: number;
    readonly frameHeight: number;
    readonly safeTop: number;
    readonly safeBottom: number;
  }): void {
    this.isEink = options.isEink;
    this.resetEdgeTransforms();
    const layoutSig = buildLayoutSignature(options);
    for (const [role, unit] of [
      ['prev', this.prevUnit],
      ['next', this.nextUnit],
    ] as const) {
      if (!unit) continue;
      if (unit.matchesLayout(layoutSig)) continue;
      const geom = computePaginationGeometry({
        frameWidth: options.frameWidth,
        frameHeight: options.frameHeight,
        fontScale: options.settings.fontScale,
        margins: options.settings.margins,
        safeTop: options.safeTop,
        safeBottom: options.safeBottom,
        isEink: options.isEink,
        ...(unit.sectionDoc.isCoverLike !== undefined
          ? { isCoverLike: unit.sectionDoc.isCoverLike }
          : {}),
      });
      unit.updateStylesAndLayout(
        options.settings,
        options.isEink,
        geom,
        options.frameWidth,
        layoutSig,
      );
      this.positionIframe(unit.iframe, options.frameWidth, geom, false, role);
      const parkPage = role === 'prev' ? Math.max(0, unit.paginator.getPageCount() - 1) : 0;
      unit.paginator.goToPage(parkPage, { animate: false, isEink: true });
    }
  }

  async renderActive(options: {
    readonly session: BookSession;
    readonly sectionDoc: SectionDoc;
    readonly settings: AppSettings;
    readonly isEink: boolean;
    readonly frameWidth: number;
    readonly frameHeight: number;
    readonly safeTop: number;
    readonly safeBottom: number;
  }): Promise<FilledFrameUnit | null> {
    this.isEink = options.isEink;
    this.cancelEdgeTween();
    if (this.disposed) {
      return null;
    }
    const myGen = ++this.generation;
    const layoutSig = buildLayoutSignature(options);

    const computeGeomFor = (doc: SectionDoc): PaginationGeometry =>
      computePaginationGeometry({
        frameWidth: options.frameWidth,
        frameHeight: options.frameHeight,
        fontScale: options.settings.fontScale,
        margins: options.settings.margins,
        safeTop: options.safeTop,
        safeBottom: options.safeBottom,
        isEink: options.isEink,
        ...(doc.isCoverLike !== undefined ? { isCoverLike: doc.isCoverLike } : {}),
      });

    // Fast-promote if `nextUnit` matches `(section, unit.start)`
    if (
      this.nextUnit &&
      this.nextUnit.sectionDoc.index === options.sectionDoc.index &&
      this.nextUnit.sectionDoc.unit.start === options.sectionDoc.unit.start
    ) {
      const alreadySlid = this.edgeAlreadySlid;
      this.edgeAlreadySlid = false;
      const promoted = this.nextUnit;
      this.nextUnit = null;
      this.prevUnit?.dispose();
      this.prevUnit = null;

      const oldActive = this.activeUnit;
      if (oldActive && !options.isEink) {
        const prevGeom = oldActive.matchesLayout(layoutSig)
          ? oldActive.paginator.getGeometry()
          : computeGeomFor(oldActive.sectionDoc);
        if (!oldActive.matchesLayout(layoutSig)) {
          oldActive.updateStylesAndLayout(
            options.settings,
            options.isEink,
            prevGeom,
            options.frameWidth,
            layoutSig,
          );
        }
        this.positionIframe(oldActive.iframe, options.frameWidth, prevGeom, false, 'prev');
        this.prevUnit = oldActive;
      } else {
        oldActive?.dispose();
      }

      this.activeUnit = promoted;
      promoted.frameDoc.getSelection()?.removeAllRanges();
      const geom = promoted.matchesLayout(layoutSig)
        ? promoted.paginator.getGeometry()
        : computeGeomFor(options.sectionDoc);
      if (!promoted.matchesLayout(layoutSig)) {
        promoted.updateStylesAndLayout(
          options.settings,
          options.isEink,
          geom,
          options.frameWidth,
          layoutSig,
        );
      }
      this.positionIframe(promoted.iframe, options.frameWidth, geom, true, 'active');

      if (oldActive && this.prevUnit === oldActive) {
        const parkPrev = (): void => {
          oldActive.paginator.goToPage(Math.max(0, oldActive.paginator.getPageCount() - 1), {
            animate: false,
            isEink: true,
          });
        };
        if (!alreadySlid && !options.isEink) {
          const incomingSign: -1 | 1 = options.sectionDoc.dir === 'rtl' ? -1 : 1;
          this.startPromoteSlide(promoted, oldActive, incomingSign, geom.Vw, parkPrev);
        } else {
          parkPrev();
        }
      }
      return promoted;
    }

    // Fast-promote if `prevUnit` matches `(section, unit.start)`
    if (
      this.prevUnit &&
      this.prevUnit.sectionDoc.index === options.sectionDoc.index &&
      this.prevUnit.sectionDoc.unit.start === options.sectionDoc.unit.start
    ) {
      const alreadySlid = this.edgeAlreadySlid;
      this.edgeAlreadySlid = false;
      const promoted = this.prevUnit;
      this.prevUnit = null;
      this.nextUnit?.dispose();
      this.nextUnit = null;

      const oldActive = this.activeUnit;
      if (oldActive && !options.isEink) {
        const nextGeom = oldActive.matchesLayout(layoutSig)
          ? oldActive.paginator.getGeometry()
          : computeGeomFor(oldActive.sectionDoc);
        if (!oldActive.matchesLayout(layoutSig)) {
          oldActive.updateStylesAndLayout(
            options.settings,
            options.isEink,
            nextGeom,
            options.frameWidth,
            layoutSig,
          );
        }
        this.positionIframe(oldActive.iframe, options.frameWidth, nextGeom, false, 'next');
        this.nextUnit = oldActive;
      } else {
        oldActive?.dispose();
      }

      this.activeUnit = promoted;
      promoted.frameDoc.getSelection()?.removeAllRanges();
      const geom = promoted.matchesLayout(layoutSig)
        ? promoted.paginator.getGeometry()
        : computeGeomFor(options.sectionDoc);
      if (!promoted.matchesLayout(layoutSig)) {
        promoted.updateStylesAndLayout(
          options.settings,
          options.isEink,
          geom,
          options.frameWidth,
          layoutSig,
        );
      }
      this.positionIframe(promoted.iframe, options.frameWidth, geom, true, 'active');

      if (oldActive && this.nextUnit === oldActive) {
        const parkNext = (): void => {
          oldActive.paginator.goToPage(0, { animate: false, isEink: true });
        };
        if (!alreadySlid && !options.isEink) {
          const incomingSign: -1 | 1 = options.sectionDoc.dir === 'rtl' ? 1 : -1;
          this.startPromoteSlide(promoted, oldActive, incomingSign, geom.Vw, parkNext);
        } else {
          parkNext();
        }
      }
      return promoted;
    }

    const alreadySlid = this.edgeAlreadySlid;
    this.edgeAlreadySlid = false;
    const unit = await this.createFilledUnit(options, true, 'active', layoutSig);
    if (this.disposed || this.generation !== myGen) {
      unit.dispose();
      return this.disposed ? null : this.activeUnit;
    }
    const oldActive = this.activeUnit;
    this.prevUnit?.dispose();
    this.prevUnit = null;
    this.nextUnit?.dispose();
    this.nextUnit = null;
    this.activeUnit = unit;

    if (
      oldActive &&
      !options.isEink &&
      (oldActive.sectionDoc.index !== options.sectionDoc.index ||
        oldActive.sectionDoc.unit.start !== options.sectionDoc.unit.start)
    ) {
      const isForward =
        options.sectionDoc.index > oldActive.sectionDoc.index ||
        (options.sectionDoc.index === oldActive.sectionDoc.index &&
          options.sectionDoc.unit.start > oldActive.sectionDoc.unit.start);
      const demotedRole: 'prev' | 'next' = isForward ? 'prev' : 'next';
      const demotedGeom = oldActive.matchesLayout(layoutSig)
        ? oldActive.paginator.getGeometry()
        : computeGeomFor(oldActive.sectionDoc);
      if (!oldActive.matchesLayout(layoutSig)) {
        oldActive.updateStylesAndLayout(
          options.settings,
          options.isEink,
          demotedGeom,
          options.frameWidth,
          layoutSig,
        );
      }
      this.positionIframe(oldActive.iframe, options.frameWidth, demotedGeom, false, demotedRole);
      if (demotedRole === 'prev') {
        this.prevUnit = oldActive;
      } else {
        this.nextUnit = oldActive;
      }
      const parkDemoted = (): void => {
        const p =
          demotedRole === 'prev'
            ? Math.max(0, oldActive.paginator.getPageCount() - 1)
            : 0;
        oldActive.paginator.goToPage(p, { animate: false, isEink: true });
      };
      if (!alreadySlid) {
        const isRtl = options.sectionDoc.dir === 'rtl';
        const incomingSign: -1 | 1 = isForward ? (isRtl ? -1 : 1) : isRtl ? 1 : -1;
        this.startPromoteSlide(
          unit,
          oldActive,
          incomingSign,
          unit.paginator.getGeometry().Vw,
          parkDemoted,
        );
      } else {
        parkDemoted();
      }
    } else {
      oldActive?.dispose();
    }
    return unit;
  }

  async prerenderAdjacent(
    options: {
      readonly session: BookSession;
      readonly sectionDoc: SectionDoc;
      readonly settings: AppSettings;
      readonly isEink: boolean;
      readonly frameWidth: number;
      readonly frameHeight: number;
      readonly safeTop: number;
      readonly safeBottom: number;
    },
    role: 'prev' | 'next' = 'next',
  ): Promise<void> {
    if (this.disposed) return;
    const myGen = this.generation;
    const existing = role === 'prev' ? this.prevUnit : this.nextUnit;
    const layoutSig = buildLayoutSignature(options);
    if (
      existing &&
      existing.sectionDoc.index === options.sectionDoc.index &&
      existing.sectionDoc.unit.start === options.sectionDoc.unit.start &&
      existing.matchesLayout(layoutSig)
    ) {
      if (!this.isEdgeAnimating()) {
        const parkPage = role === 'prev' ? Math.max(0, existing.paginator.getPageCount() - 1) : 0;
        existing.paginator.goToPage(parkPage, { animate: false, isEink: true });
      }
      return;
    }
    existing?.dispose();
    if (role === 'prev') this.prevUnit = null;
    else this.nextUnit = null;

    try {
      const unit = await this.createFilledUnit(options, false, role, layoutSig);
      if (
        this.disposed ||
        this.generation !== myGen ||
        (this.activeUnit &&
          this.activeUnit.sectionDoc.index === options.sectionDoc.index &&
          this.activeUnit.sectionDoc.unit.start === options.sectionDoc.unit.start)
      ) {
        unit.dispose();
        return;
      }
      const parkPage = role === 'prev' ? Math.max(0, unit.paginator.getPageCount() - 1) : 0;
      unit.paginator.goToPage(parkPage, { animate: false, isEink: true });
      if (role === 'prev') {
        this.prevUnit?.dispose();
        this.prevUnit = unit;
      } else {
        this.nextUnit?.dispose();
        this.nextUnit = unit;
      }
    } catch {
      // Non-fatal pre-render failure
    }
  }

  private positionIframe(
    iframe: HTMLIFrameElement,
    containerWidth: number,
    geom: PaginationGeometry,
    visible: boolean,
    role: 'active' | 'prev' | 'next' = 'active',
  ): void {
    const leftOffset = Math.max(0, Math.floor((containerWidth - geom.Vw) / 2));
    iframe.style.width = `${geom.Vw}px`;
    iframe.style.height = `${geom.Vh}px`;
    iframe.style.left = `${leftOffset}px`;
    iframe.style.transition = '';
    iframe.style.transform = '';
    this.setFrameDragging(iframe, false);
    iframe.style.visibility = visible ? 'visible' : 'hidden';
    iframe.style.pointerEvents = visible ? 'auto' : 'none';
    iframe.style.zIndex = visible ? '2' : '1';
    iframe.setAttribute('data-frame-role', role);
  }

  /**
   * GPU-composited CSS `transform` transition (runs on native 120Hz CoreAnimation / Blink compositor).
   */
  private startPromoteSlide(
    promoted: FilledFrameUnit,
    demoted: FilledFrameUnit,
    incomingSign: -1 | 1,
    Vw: number,
    onFinishPark?: () => void,
  ): void {
    this.cancelEdgeTween();
    if (this.isEink || prefersReducedMotion() || Vw <= 0) {
      onFinishPark?.();
      return;
    }

    const durationMs = 190;
    const ease = 'cubic-bezier(0.22, 1, 0.36, 1)';
    const promEl = promoted.iframe;
    const demEl = demoted.iframe;

    promEl.style.transition = 'none';
    demEl.style.transition = 'none';
    this.setFrameDragging(promEl, true);
    this.setFrameDragging(demEl, true);
    promEl.style.visibility = 'visible';
    promEl.style.transform = `translate3d(${incomingSign * Vw}px, 0, 0)`;
    demEl.style.visibility = 'visible';
    demEl.style.transform = 'translate3d(0px, 0, 0)';

    // Commit starting transform once before engaging compositor transition
    void promEl.offsetWidth;

    let finished = false;
    const onEnd = (ev: TransitionEvent): void => {
      if (ev.target === promEl && ev.propertyName === 'transform') {
        finish();
      }
    };

    const finish = (): void => {
      if (finished) return;
      finished = true;
      promEl.removeEventListener('transitionend', onEnd);
      promEl.removeEventListener('transitioncancel', onEnd);
      if (this.edgeTweenTimer !== null) {
        clearTimeout(this.edgeTweenTimer);
        this.edgeTweenTimer = null;
      }
      if (this.edgeTweenCancel === finish) {
        this.edgeTweenCancel = null;
      }
      promEl.style.transition = '';
      promEl.style.transform = '';
      this.setFrameDragging(promEl, false);
      demEl.style.transition = '';
      demEl.style.transform = '';
      this.setFrameDragging(demEl, false);
      if (this.activeUnit !== demoted) {
        demEl.style.visibility = 'hidden';
      }
      onFinishPark?.();
    };

    this.edgeTweenCancel = finish;
    promEl.addEventListener('transitionend', onEnd);
    promEl.addEventListener('transitioncancel', onEnd);
    promEl.style.transition = `transform ${durationMs}ms ${ease}`;
    demEl.style.transition = `transform ${durationMs}ms ${ease}`;
    promEl.style.transform = 'translate3d(0px, 0, 0)';
    demEl.style.transform = `translate3d(${-incomingSign * Vw}px, 0, 0)`;
    this.edgeTweenTimer = setTimeout(finish, durationMs + 50);
  }

  private animateEdgeTransition(
    startDx: number,
    targetDx: number,
    neighbor: FilledFrameUnit | null,
    neighborOffsetSign: -1 | 1,
    onDone: () => void,
    velocityPxPerMs = 0,
  ): void {
    this.cancelEdgeTween();
    const active = this.activeUnit;
    if (
      !active ||
      this.isEink ||
      prefersReducedMotion() ||
      Math.abs(targetDx - startDx) <= 1
    ) {
      if (active) {
        this.setFrameDragging(active.iframe, false);
        active.iframe.style.transition = '';
      }
      if (neighbor) {
        this.setFrameDragging(neighbor.iframe, false);
        neighbor.iframe.style.transition = '';
      }
      onDone();
      return;
    }

    const Vw = active.paginator.getGeometry().Vw;
    const delta = targetDx - startDx;
    const dist = Math.abs(delta);
    const vToward = Math.max(0, velocityPxPerMs * Math.sign(delta));
    const durationMs =
      vToward > 0.05
        ? Math.max(100, Math.min(210, Math.round(dist / Math.max(0.9, vToward * 0.6 + 0.9))))
        : Math.max(110, Math.min(200, Math.round(105 + (dist / Math.max(1, Vw)) * 90)));
    const ease =
      vToward > 0.6 ? 'cubic-bezier(0.16, 1, 0.3, 1)' : 'cubic-bezier(0.22, 1, 0.36, 1)';

    const actEl = active.iframe;
    const nbrEl = neighbor?.iframe ?? null;

    actEl.style.transition = 'none';
    this.setFrameDragging(actEl, true);
    actEl.style.transform = `translate3d(${startDx.toFixed(2)}px, 0, 0)`;
    if (nbrEl) {
      nbrEl.style.transition = 'none';
      this.setFrameDragging(nbrEl, true);
      nbrEl.style.visibility = 'visible';
      nbrEl.style.zIndex = '1';
      nbrEl.style.transform = `translate3d(${(neighborOffsetSign * Vw + startDx).toFixed(2)}px, 0, 0)`;
    }
    void actEl.offsetWidth;

    let finished = false;
    const cleanupOnly = (): void => {
      if (finished) return;
      finished = true;
      actEl.removeEventListener('transitionend', onEnd);
      actEl.removeEventListener('transitioncancel', onEnd);
      if (this.edgeTweenTimer !== null) {
        clearTimeout(this.edgeTweenTimer);
        this.edgeTweenTimer = null;
      }
      if (this.edgeTweenCancel === cancel) {
        this.edgeTweenCancel = null;
      }
      if (this.edgeTweenSettle === complete) {
        this.edgeTweenSettle = null;
      }
      actEl.style.transition = '';
      this.setFrameDragging(actEl, false);
      if (nbrEl) {
        nbrEl.style.transition = '';
        this.setFrameDragging(nbrEl, false);
      }
    };

    const complete = (): void => {
      if (finished) return;
      cleanupOnly();
      actEl.style.transform = targetDx === 0 ? '' : `translate3d(${targetDx}px, 0, 0)`;
      if (nbrEl) {
        const nX = neighborOffsetSign * Vw + targetDx;
        nbrEl.style.transform = nX === 0 ? '' : `translate3d(${nX}px, 0, 0)`;
        if (targetDx === 0) {
          nbrEl.style.visibility = 'hidden';
        }
      }
      onDone();
    };

    // Cancellation is strictly cleanup-only (NEVER invokes `onDone()` — prevents re-entrant double-turns).
    const cancel = (): void => {
      if (finished) return;
      cleanupOnly();
      actEl.style.transform = '';
      if (nbrEl) {
        nbrEl.style.transform = '';
        nbrEl.style.visibility = 'hidden';
      }
    };

    const onEnd = (ev: TransitionEvent): void => {
      if (ev.target === actEl && ev.propertyName === 'transform') {
        complete();
      }
    };

    this.edgeTweenCancel = cancel;
    this.edgeTweenSettle = targetDx !== 0 ? complete : null;
    actEl.addEventListener('transitionend', onEnd);
    actEl.addEventListener('transitioncancel', onEnd);
    actEl.style.transition = `transform ${durationMs}ms ${ease}`;
    actEl.style.transform = `translate3d(${targetDx}px, 0, 0)`;
    if (nbrEl) {
      nbrEl.style.transition = `transform ${durationMs}ms ${ease}`;
      nbrEl.style.transform = `translate3d(${neighborOffsetSign * Vw + targetDx}px, 0, 0)`;
    }
    this.edgeTweenTimer = setTimeout(complete, durationMs + 50);
  }

  private async createFilledUnit(
    options: {
      readonly session: BookSession;
      readonly sectionDoc: SectionDoc;
      readonly settings: AppSettings;
      readonly isEink: boolean;
      readonly frameWidth: number;
      readonly frameHeight: number;
      readonly safeTop: number;
      readonly safeBottom: number;
    },
    visible: boolean,
    role: 'active' | 'prev' | 'next' = 'active',
    initialLayoutSig?: string,
  ): Promise<FilledFrameUnit> {
    const hostDoc = this.stageEl.ownerDocument;
    const iframe = hostDoc.createElement('iframe');
    iframe.className = 'mb-reader-frame';
    iframe.setAttribute('sandbox', resolveFrameSandboxAttribute(hostDoc));
    iframe.setAttribute('title', options.sectionDoc.text.text.slice(0, 48) || 'Book page');
    iframe.src = 'about:blank';

    const geom = computePaginationGeometry({
      frameWidth: options.frameWidth,
      frameHeight: options.frameHeight,
      fontScale: options.settings.fontScale,
      margins: options.settings.margins,
      safeTop: options.safeTop,
      safeBottom: options.safeBottom,
      isEink: options.isEink,
      ...(options.sectionDoc.isCoverLike !== undefined
        ? { isCoverLike: options.sectionDoc.isCoverLike }
        : {}),
    });

    this.positionIframe(iframe, options.frameWidth, geom, visible, role);
    this.stageEl.appendChild(iframe);

    const frameDoc = iframe.contentDocument;
    if (!frameDoc) {
      iframe.remove();
      throw new Error('Unable to initialize SectionFrame document');
    }

    // Initialize blank frame in Standards Mode (`CSS1Compat`) with Layer-3 CSP BEFORE any book content exists (`§6.1`)
    frameDoc.open();
    frameDoc.write(
      `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP_CONTENT}"></head><body></body></html>`,
    );
    frameDoc.close();

    const [literataFontCss, resources] = await Promise.all([
      getLiterataFrameFontCss(),
      (async () => {
        const scope = new ResourceUrlScope();
        await scope.preloadSectionResources(options.session, options.sectionDoc);
        return scope;
      })(),
    ]);

    const effectiveLang = normalizeAndDetectSectionLang(
      options.sectionDoc.lang,
      options.sectionDoc.text.text,
    );

    const parsed = parseBookXhtml(
      options.sectionDoc.xhtml,
      effectiveLang,
      options.sectionDoc.dir,
    );
    stripExecutableNodes(parsed);
    // Rewrite all `mb-res:` placeholders (incl. `<img>`, inline styles, and XML-namespaced
    // `<image xlink:href="mb-res:...">`) on the inert `DOMParser` tree BEFORE `adoptNode`!
    // WebKit starts `<img>` loads inside `didMoveToNewDocument` during `frameDoc.adoptNode(...)`,
    // so rewriting after `adoptNode` would trigger `img-src` CSP errors on `mb-res:` in WebKit.
    resources.applyToRoot(parsed.documentElement);

    const adoptedRoot = frameDoc.adoptNode(parsed.documentElement);
    if (effectiveLang) {
      adoptedRoot.setAttribute('lang', effectiveLang);
    }
    let head = adoptedRoot.querySelector('head');
    if (!head) {
      head = frameDoc.createElement('head');
      adoptedRoot.insertBefore(head, adoptedRoot.firstChild);
    }

    const cspMeta = frameDoc.createElement('meta');
    cspMeta.setAttribute('http-equiv', 'Content-Security-Policy');
    cspMeta.setAttribute('content', FRAME_CSP_CONTENT);
    head.insertBefore(cspMeta, head.firstChild);

    const pubStyle = frameDoc.createElement('style');
    pubStyle.id = 'mb-publisher-css';
    pubStyle.textContent = resources.rewriteCss(options.sectionDoc.css);
    head.appendChild(pubStyle);

    const userStyle = frameDoc.createElement('style');
    userStyle.id = 'mb-user-css';
    userStyle.textContent = buildFrameUserStylesheet({
      settings: options.settings,
      isEink: options.isEink,
      geom,
      bookLang: effectiveLang,
      ...(options.sectionDoc.isCoverLike !== undefined
        ? { isCoverLike: options.sectionDoc.isCoverLike }
        : {}),
      literataFontCss,
    });
    head.appendChild(userStyle);

    frameDoc.replaceChild(adoptedRoot, frameDoc.documentElement);
    if (options.isEink) {
      freezeAnimatedImages(frameDoc);
    }

    // Wait for font readiness capped at 1.5s (`ARCHITECTURE.md` §6.3)
    if (frameDoc.fonts?.ready) {
      let settledBeforeCap = false;
      await Promise.race([
        frameDoc.fonts.ready.then(() => {
          settledBeforeCap = true;
        }),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
      if (!settledBeforeCap) {
        void frameDoc.fonts.ready.then(() => {
          this.callbacks.onContentRelayout?.();
        });
      }
    }

    const textMap = new TextMap(frameDoc.body, options.sectionDoc.text.text);
    const paginator = new Paginator({
      frameDoc,
      textMap,
      sectionDoc: options.sectionDoc,
      geometry: geom,
      isEink: options.isEink,
    });
    const highlighter = new Highlighter({
      frameDoc,
      textMap,
      sectionDoc: options.sectionDoc,
    });

    const detachGestures = this.attachFrameGestures(iframe, frameDoc, paginator, options.sectionDoc);

    let disposed = false;
    let currentLayoutSig = initialLayoutSig ?? buildLayoutSignature(options);
    let currentFrameWidth = options.frameWidth;

    return {
      iframe,
      frameDoc,
      sectionDoc: options.sectionDoc,
      textMap,
      paginator,
      highlighter,
      resources,
      matchesLayout: (signature: string) => signature === currentLayoutSig,
      updateStylesAndLayout: (nextSettings, nextEink, nextGeom, nextFrameWidth, nextLayoutSig) => {
        if (disposed) return;
        // Settle any in-flight page turn before mutating iframe dimensions / stylesheet so
        // `onSettled` never observes mismatched CSS with old geometry.
        paginator.settlePendingTransition();
        if (nextFrameWidth !== undefined) {
          currentFrameWidth = nextFrameWidth;
        }
        if (nextLayoutSig !== undefined) {
          currentLayoutSig = nextLayoutSig;
        } else {
          currentLayoutSig = '';
        }
        const curRole =
          (iframe.getAttribute('data-frame-role') as 'active' | 'prev' | 'next' | null) ?? 'active';
        this.positionIframe(
          iframe,
          currentFrameWidth,
          nextGeom,
          curRole === 'active',
          curRole,
        );
        const styleEl = frameDoc.getElementById('mb-user-css');
        if (styleEl) {
          styleEl.textContent = buildFrameUserStylesheet({
            settings: nextSettings,
            isEink: nextEink,
            geom: nextGeom,
            bookLang: effectiveLang,
            ...(options.sectionDoc.isCoverLike !== undefined
              ? { isCoverLike: options.sectionDoc.isCoverLike }
              : {}),
            literataFontCss,
          });
        }
        if (nextEink) {
          freezeAnimatedImages(frameDoc);
        }
        paginator.updateGeometry(nextGeom, nextEink);
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        detachGestures();
        paginator.destroy();
        resources.dispose();
        iframe.remove();
      },
    };
  }

  private attachFrameGestures(
    iframe: HTMLIFrameElement,
    frameDoc: Document,
    paginator: Paginator,
    sectionDoc: SectionDoc,
  ): () => void {
    const hostDoc = this.stageEl.ownerDocument;
    let cachedRectLeft = 0;
    let cachedRectTop = 0;
    // Exact `translate3d(X, 0, 0)` currently applied to `iframe` during chapter-boundary drags:
    // added back to `cachedRectLeft` so `frameDoc` `clientX` converts to stationary host
    // coordinates with ZERO `getBoundingClientRect()` layout reads and ZERO oscillation.
    let appliedEdgeTransformX = 0;
    let startStationaryX = 0;
    let startStationaryY = 0;
    let dragOriginX = 0;
    let downClientX = 0;
    let downClientY = 0;
    let downTime = 0;
    let pointerActive = false;
    let activePointerId: number | null = null;
    let dragLocked = false;
    let dragKind: 'none' | 'intra' | 'edge' = 'none';
    let lastDragDx = 0;
    let lastAppliedDx = Number.NaN;
    let hadSelectionOnDown = false;
    let lastImageTap: { target: Element; time: number; timer: ReturnType<typeof setTimeout> } | null = null;
    let lastWheelAt = 0;
    let relayoutDebounce: ReturnType<typeof setTimeout> | null = null;

    // Sliding 80ms pointer velocity window (immune to jitter and duplicate finger-lift coords)
    const velocitySamples: Array<{ x: number; t: number }> = [];
    const pushVelocitySample = (x: number, now: number): void => {
      const prev = velocitySamples[velocitySamples.length - 1];
      if (prev && prev.x === x && now - prev.t < 24) {
        return;
      }
      velocitySamples.push({ x, t: now });
      while (velocitySamples.length > 6 || (velocitySamples.length > 2 && now - velocitySamples[0]!.t > 80)) {
        velocitySamples.shift();
      }
    };
    const computeReleaseVelocity = (now: number): number => {
      while (velocitySamples.length > 2 && now - velocitySamples[0]!.t > 80) {
        velocitySamples.shift();
      }
      if (velocitySamples.length < 2) return 0;
      const first = velocitySamples[0]!;
      const last = velocitySamples[velocitySamples.length - 1]!;
      const dt = last.t - first.t;
      if (dt < 4 || now - last.t > 90) return 0;
      return (last.x - first.x) / dt;
    };

    const getStationaryPoint = (e: PointerEvent): { x: number; y: number } => {
      if (e.view && e.view !== frameDoc.defaultView) {
        return { x: e.clientX, y: e.clientY };
      }
      return {
        x: cachedRectLeft + appliedEdgeTransformX + e.clientX,
        y: cachedRectTop + e.clientY,
      };
    };

    const resetLocalEdgeState = (): void => {
      appliedEdgeTransformX = 0;
      this.resetEdgeTransforms();
    };

    const scheduleRelayout = (): void => {
      if (relayoutDebounce) clearTimeout(relayoutDebounce);
      relayoutDebounce = setTimeout(() => {
        relayoutDebounce = null;
        if (this.activeUnit?.iframe === iframe) {
          this.callbacks.onContentRelayout?.();
        } else {
          paginator.measure();
          const curRole = iframe.getAttribute('data-frame-role');
          const parkPage =
            curRole === 'prev' ? Math.max(0, paginator.getPageCount() - 1) : 0;
          paginator.goToPage(parkPage, { animate: false, isEink: true });
        }
      }, 100);
    };

    const images = Array.from(frameDoc.querySelectorAll('img'));
    for (const img of images) {
      if (!img.complete) {
        img.addEventListener('load', scheduleRelayout, { once: true });
      }
    }

    const getNonEmptySelection = (): Selection | null => {
      const sel = frameDoc.getSelection();
      if (!sel || sel.isCollapsed || sel.toString().trim().length === 0) return null;
      return sel;
    };

    const applyEdgeDragVisual = (dx: number, wantsNext: boolean, wantsPrev: boolean): void => {
      const Vw = paginator.getGeometry().Vw;
      const neighbor = wantsNext ? this.nextUnit : wantsPrev ? this.prevUnit : null;
      const otherNeighbor = wantsNext ? this.prevUnit : this.nextUnit;
      if (otherNeighbor) {
        otherNeighbor.iframe.style.visibility = 'hidden';
        otherNeighbor.iframe.style.transform = '';
        otherNeighbor.iframe.style.zIndex = '1';
        this.setFrameDragging(otherNeighbor.iframe, false);
      }

      this.setFrameDragging(iframe, true);
      if (neighbor) {
        const clampedDx = Math.max(-Vw, Math.min(Vw, dx));
        const offsetSign: -1 | 1 = clampedDx < 0 ? 1 : -1;
        appliedEdgeTransformX = clampedDx;
        iframe.style.transform = `translate3d(${clampedDx.toFixed(2)}px, 0, 0)`;
        this.setFrameDragging(neighbor.iframe, true);
        neighbor.iframe.style.zIndex = '1';
        neighbor.iframe.style.visibility = 'visible';
        neighbor.iframe.style.transform = `translate3d(${(offsetSign * Vw + clampedDx).toFixed(2)}px, 0, 0)`;
      } else {
        const dampedDx = dx * 0.22;
        appliedEdgeTransformX = dampedDx;
        iframe.style.transform = `translate3d(${dampedDx.toFixed(2)}px, 0, 0)`;
      }
    };

    const onClickCapture = (e: MouseEvent): void => {
      const target = e.target as Element | null;
      const anchor = target?.closest?.('a');
      if (anchor) {
        e.preventDefault();
      }
    };

    const abortActivePointerDrag = (): void => {
      if (dragLocked) {
        paginator.cancelDrag();
        if (this.activeUnit?.iframe === iframe) {
          resetLocalEdgeState();
        } else {
          appliedEdgeTransformX = 0;
        }
      }
      pointerActive = false;
      activePointerId = null;
      dragLocked = false;
      dragKind = 'none';
      lastDragDx = 0;
      lastAppliedDx = Number.NaN;
    };

    const onPointerDown = (e: PointerEvent): void => {
      if (this.activeUnit?.iframe !== iframe) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;

      // Ignore secondary multi-touch pointers while a primary gesture is active; if a new primary
      // pointer arrives (even reusing the same pointerId after an OS gesture swallowed `pointerup`),
      // cleanly recover any stranded drag state before reading `getBoundingClientRect()`.
      if (pointerActive) {
        if (activePointerId !== null && e.pointerId !== activePointerId && e.isPrimary === false) {
          return;
        }
        abortActivePointerDrag();
      }

      hadSelectionOnDown = getNonEmptySelection() !== null;
      if (e.pointerType === 'mouse' && !hadSelectionOnDown) {
        e.preventDefault();
      }

      // Immediately settle any in-flight page/chapter transition so rapid consecutive swipes
      // never stall, drop turns, or leave frames mid-flight.
      paginator.settlePendingTransition();
      this.settlePendingEdgeCommit();
      if (this.activeUnit?.iframe !== iframe) return;

      // Cache iframe rect once on pointerdown — eliminates per-pointermove getBoundingClientRect() thrash!
      const rect = iframe.getBoundingClientRect();
      cachedRectLeft = rect.left;
      cachedRectTop = rect.top;
      appliedEdgeTransformX = 0;

      const pt = getStationaryPoint(e);
      pointerActive = true;
      activePointerId = e.pointerId;
      startStationaryX = pt.x;
      startStationaryY = pt.y;
      dragOriginX = pt.x;
      downClientX = e.clientX;
      downClientY = e.clientY;
      downTime = Date.now();
      velocitySamples.length = 0;
      pushVelocitySample(pt.x, performance.now());
      dragLocked = false;
      dragKind = 'none';
      lastDragDx = 0;
      lastAppliedDx = Number.NaN;
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (
        !pointerActive ||
        (activePointerId !== null && e.pointerId !== undefined && e.pointerId !== activePointerId)
      ) {
        return;
      }
      if (this.activeUnit?.iframe !== iframe) {
        pointerActive = false;
        activePointerId = null;
        return;
      }
      if (this.isEink) return;
      if (hadSelectionOnDown || getNonEmptySelection() !== null) return;

      const pt = getStationaryPoint(e);
      const rawDx = pt.x - startStationaryX;
      const dy = pt.y - startStationaryY;
      pushVelocitySample(pt.x, performance.now());

      if (!dragLocked) {
        // Generous 45-degree horizontal cone (`|dx| >= |dy|`) since Reader has zero vertical scroll,
        // so natural one-handed iPhone thumb arcs lock cleanly on the first try.
        if (Math.abs(rawDx) >= 8 && Math.abs(rawDx) >= Math.abs(dy)) {
          dragLocked = true;
          // Subtract deadzone threshold so drag starts smoothly from 0px without an 8px teleport jump
          dragOriginX = startStationaryX + Math.sign(rawDx) * 8;
        } else {
          return;
        }
      }

      const dx = pt.x - dragOriginX;
      lastDragDx = dx;
      if (!Number.isNaN(lastAppliedDx) && Math.abs(dx - lastAppliedDx) < 0.25) {
        return;
      }
      lastAppliedDx = dx;

      const curPage = paginator.getCurrentPage();
      const totalPages = paginator.getPageCount();
      const isRtl = sectionDoc.dir === 'rtl';
      const wantsNext = isRtl ? dx > 0 : dx < 0;
      const wantsPrev = isRtl ? dx < 0 : dx > 0;
      const canIntraNext = wantsNext && curPage + 1 < totalPages;
      const canIntraPrev = wantsPrev && curPage > 0;

      if (canIntraNext || canIntraPrev || dx === 0) {
        if (dragKind === 'edge') {
          resetLocalEdgeState();
        }
        dragKind = 'intra';
        paginator.setDragOffset(dx);
        return;
      }

      // At render-unit / chapter edge (including single-page chapters): park `body` at 0px
      // and slide active + pre-warmed neighbor iframes 1:1 on the GPU compositor.
      if (dragKind === 'intra') {
        paginator.cancelDrag();
      }
      dragKind = 'edge';
      applyEdgeDragVisual(dx, wantsNext, wantsPrev);
    };

    const executeZoneAction = (clientX: number, clientY: number): void => {
      const Vw = Math.max(1, paginator.getGeometry().Vw);
      const ratio = clientX / Vw;
      const isRtl = sectionDoc.dir === 'rtl';
      // Side zones (<28% / >72%) ALWAYS turn pages, even while Read Aloud is active (`[P0-2]`)
      if (ratio < 0.28) {
        if (isRtl) this.callbacks.onNextPage();
        else this.callbacks.onPrevPage();
        return;
      }
      if (ratio > 0.72) {
        if (isRtl) this.callbacks.onPrevPage();
        else this.callbacks.onNextPage();
        return;
      }

      // Center zone: sentence-seek ONLY if point hits actual glyph rects and ReadAloudBar is open
      const hitLoc = paginator.locatorAtPoint(clientX, clientY, { strictHitRect: true });
      if (hitLoc && this.callbacks.onReadAloudTapLocator(hitLoc)) {
        return;
      }
      this.callbacks.onToggleChrome();
    };

    const finishPointerGesture = (e: PointerEvent, isCancel: boolean): void => {
      if (
        !pointerActive ||
        (activePointerId !== null && e.pointerId !== undefined && e.pointerId !== activePointerId)
      ) {
        return;
      }
      pointerActive = false;
      activePointerId = null;

      if (this.activeUnit?.iframe !== iframe) {
        paginator.cancelDrag();
        return;
      }

      const now = performance.now();
      const pt = getStationaryPoint(e);
      if (!isCancel) {
        pushVelocitySample(pt.x, now);
      }
      const dx = dragLocked
        ? isCancel
          ? lastDragDx
          : pt.x - dragOriginX
        : isCancel
          ? 0
          : pt.x - startStationaryX;
      const dy = isCancel ? 0 : pt.y - startStationaryY;
      const elapsed = Date.now() - downTime;
      const releaseVel = computeReleaseVelocity(now);
      const selectionActive = hadSelectionOnDown || getNonEmptySelection() !== null;

      if (dragLocked && !this.isEink) {
        const curPage = paginator.getCurrentPage();
        const totalPages = paginator.getPageCount();
        const Vw = paginator.getGeometry().Vw;
        const isRtl = sectionDoc.dir === 'rtl';
        const wantsNext = isRtl ? dx > 0 : dx < 0;
        const wantsPrev = isRtl ? dx < 0 : dx > 0;
        const dirSign = Math.sign(dx);
        const absDx = Math.abs(dx);
        const velToward = releaseVel * dirSign;

        // Apple Books-tuned commit rule:
        // - Casual short drag (`>= min(52px, 13% of Vw)`) commits unless actively flung back (`velToward <= -0.35`)
        // - Light flick (`>= 24px` post-deadzone, i.e. `>= 32px` total thumb travel, at `>= 0.28 px/ms`) commits immediately
        // - Far drag (`>= 42% of Vw`) always commits
        const distanceCommit = absDx >= Math.min(52, Vw * 0.13) && velToward > -0.35;
        const flickCommit = absDx >= 24 && velToward >= 0.28;
        const farDragCommit = absDx >= Vw * 0.42;
        const shouldCommit =
          !isCancel &&
          !selectionActive &&
          dirSign !== 0 &&
          (distanceCommit || flickCommit || farDragCommit);

        // Re-derive intra vs edge from final release `dx` so fast direction reversals on `pointerup`
        // never animate the wrong neighbor or trigger a chapter turn from an intra-chapter position.
        const finalCanIntra =
          (wantsNext && curPage + 1 < totalPages) || (wantsPrev && curPage > 0) || dx === 0;
        const effectiveKind: 'intra' | 'edge' = finalCanIntra ? 'intra' : 'edge';

        if (effectiveKind === 'intra') {
          resetLocalEdgeState();
          if (shouldCommit && wantsNext && curPage + 1 < totalPages) {
            this.callbacks.onNextPage(releaseVel);
          } else if (shouldCommit && wantsPrev && curPage > 0) {
            this.callbacks.onPrevPage(releaseVel);
          } else {
            paginator.goToPage(curPage, {
              animate: true,
              isEink: false,
              velocityPxPerMs: releaseVel,
            });
          }
          return;
        }

        if (dragKind === 'intra') {
          paginator.cancelDrag();
        }
        const neighbor = wantsNext ? this.nextUnit : wantsPrev ? this.prevUnit : null;
        const otherNeighbor = wantsNext ? this.prevUnit : this.nextUnit;
        if (otherNeighbor) {
          otherNeighbor.iframe.style.visibility = 'hidden';
          otherNeighbor.iframe.style.transform = '';
          otherNeighbor.iframe.style.zIndex = '1';
          this.setFrameDragging(otherNeighbor.iframe, false);
        }
        const clampedDx = neighbor ? Math.max(-Vw, Math.min(Vw, dx)) : dx * 0.22;
        const offsetSign: -1 | 1 = dx < 0 ? 1 : -1;

        if (shouldCommit && neighbor) {
          const targetDx = dx < 0 ? -Vw : Vw;
          this.animateEdgeTransition(
            clampedDx,
            targetDx,
            neighbor,
            offsetSign,
            () => {
              appliedEdgeTransformX = 0;
              this.edgeAlreadySlid = true;
              if (wantsNext) this.callbacks.onNextPage(releaseVel);
              else this.callbacks.onPrevPage(releaseVel);
            },
            releaseVel,
          );
        } else if (shouldCommit && !neighbor && (wantsNext || wantsPrev)) {
          // Smoothly rebound at book start/end (if `onPrevPage`/`onNextPage` loads an un-prewarmed
          // chapter, `renderActive` cancels this rebound and plays `startPromoteSlide`).
          this.animateEdgeTransition(
            clampedDx,
            0,
            null,
            offsetSign,
            () => {
              resetLocalEdgeState();
            },
            releaseVel,
          );
          if (wantsNext) this.callbacks.onNextPage(releaseVel);
          else this.callbacks.onPrevPage(releaseVel);
        } else {
          this.animateEdgeTransition(
            clampedDx,
            0,
            neighbor,
            offsetSign,
            () => {
              resetLocalEdgeState();
            },
            releaseVel,
          );
        }
        return;
      }

      if (isCancel) {
        paginator.cancelDrag();
        if (!this.isEdgeAnimating()) {
          resetLocalEdgeState();
        }
        return;
      }

      // Active text selection suppresses page turn (`ARCHITECTURE.md` §6.1.1)
      if (getNonEmptySelection() !== null || hadSelectionOnDown) {
        return;
      }

      // Horizontal swipe on release (`>= 40px` and `|dx| > 2*|dy|`, e.g. E-Ink discrete mode or ultra-fast single-event touch)
      if (Math.abs(dx) >= 40 && Math.abs(dx) > 2 * Math.abs(dy)) {
        const isRtl = sectionDoc.dir === 'rtl';
        if (dx < 0) {
          if (isRtl) this.callbacks.onPrevPage();
          else this.callbacks.onNextPage();
        } else {
          if (isRtl) this.callbacks.onNextPage();
          else this.callbacks.onPrevPage();
        }
        return;
      }

      // Tap within 10px and 300ms
      if (Math.hypot(dx, dy) <= 10 && elapsed <= 300) {
        const target = e.target as Element | null;
        const internalLink = target?.closest?.('a[data-mb-loc]');
        if (internalLink) {
          const dest = internalLink.getAttribute('data-mb-loc');
          if (dest) this.callbacks.onInternalLink(dest);
          return;
        }
        const extLink = target?.closest?.('a[data-mb-ext]');
        if (extLink) {
          const url = extLink.getAttribute('data-mb-ext');
          if (url) this.callbacks.onExternalLink(url);
          return;
        }

        const mediaEl = target?.closest?.('img');
        if (mediaEl) {
          const tapNow = Date.now();
          if (lastImageTap && lastImageTap.target === mediaEl && tapNow - lastImageTap.time <= 300) {
            clearTimeout(lastImageTap.timer);
            lastImageTap = null;
            const src = mediaEl.getAttribute('src') ?? '';
            const alt = mediaEl.getAttribute('alt') ?? '';
            if (src) this.callbacks.onImageZoom(src, alt);
            return;
          }
          const cx = downClientX;
          const cy = downClientY;
          const timer = setTimeout(() => {
            lastImageTap = null;
            executeZoneAction(cx, cy);
          }, 300);
          lastImageTap = { target: mediaEl, time: tapNow, timer };
          return;
        }

        executeZoneAction(downClientX, downClientY);
      }
    };

    const onPointerUp = (e: PointerEvent): void => {
      finishPointerGesture(e, false);
    };

    const onPointerCancel = (e: PointerEvent): void => {
      finishPointerGesture(e, true);
    };

    const onSelectionChange = (): void => {
      const sel = getNonEmptySelection();
      if (!sel || sel.rangeCount === 0) {
        this.callbacks.onSelectionChange(null);
        return;
      }
      // If a native long-press selection begins while a pointer is held down, abort any
      // in-progress page drag so extending the selection never turns pages underneath.
      if (pointerActive) {
        hadSelectionOnDown = true;
        if (dragLocked) {
          paginator.cancelDrag();
          resetLocalEdgeState();
          dragLocked = false;
          dragKind = 'none';
        }
      }
      const loc = paginator.locatorFromRange(sel.getRangeAt(0));
      if (!loc) {
        this.callbacks.onSelectionChange(null);
        return;
      }
      this.callbacks.onSelectionChange({
        text: sel.toString(),
        locator: loc,
      });
    };

    const onHostVisibilityOrBlur = (): void => {
      if (hostDoc.visibilityState === 'hidden' || !hostDoc.hasFocus?.()) {
        if (pointerActive) {
          abortActivePointerDrag();
        }
      }
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      handleGlobalKeyDown(e);
    };

    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const now = Date.now();
      if (now - lastWheelAt < 250) return;
      const dominant = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (Math.abs(dominant) < 6) return;
      lastWheelAt = now;
      if (dominant > 0) this.callbacks.onNextPage();
      else this.callbacks.onPrevPage();
    };

    const hostWin = hostDoc.defaultView;
    frameDoc.addEventListener('click', onClickCapture, true);
    frameDoc.addEventListener('pointerdown', onPointerDown);
    frameDoc.addEventListener('pointermove', onPointerMove);
    frameDoc.addEventListener('pointerup', onPointerUp);
    frameDoc.addEventListener('pointercancel', onPointerCancel);
    hostDoc.addEventListener('pointermove', onPointerMove);
    hostDoc.addEventListener('pointerup', onPointerUp);
    hostDoc.addEventListener('pointercancel', onPointerCancel);
    hostDoc.addEventListener('visibilitychange', onHostVisibilityOrBlur);
    hostWin?.addEventListener('blur', onHostVisibilityOrBlur);
    frameDoc.addEventListener('selectionchange', onSelectionChange);
    frameDoc.addEventListener('keydown', onKeyDown);
    frameDoc.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      if (relayoutDebounce) {
        clearTimeout(relayoutDebounce);
        relayoutDebounce = null;
      }
      if (lastImageTap) {
        clearTimeout(lastImageTap.timer);
        lastImageTap = null;
      }
      frameDoc.removeEventListener('click', onClickCapture, true);
      frameDoc.removeEventListener('pointerdown', onPointerDown);
      frameDoc.removeEventListener('pointermove', onPointerMove);
      frameDoc.removeEventListener('pointerup', onPointerUp);
      frameDoc.removeEventListener('pointercancel', onPointerCancel);
      hostDoc.removeEventListener('pointermove', onPointerMove);
      hostDoc.removeEventListener('pointerup', onPointerUp);
      hostDoc.removeEventListener('pointercancel', onPointerCancel);
      hostDoc.removeEventListener('visibilitychange', onHostVisibilityOrBlur);
      hostWin?.removeEventListener('blur', onHostVisibilityOrBlur);
      frameDoc.removeEventListener('selectionchange', onSelectionChange);
      frameDoc.removeEventListener('keydown', onKeyDown);
      frameDoc.removeEventListener('wheel', onWheel);
    };
  }

  disposeAll(): void {
    this.disposed = true;
    this.generation += 1;
    this.edgeAlreadySlid = false;
    this.stageEl.removeEventListener('pointerdown', this.onStagePointerDown);
    this.cancelEdgeTween();
    this.activeUnit?.dispose();
    this.activeUnit = null;
    this.prevUnit?.dispose();
    this.prevUnit = null;
    this.nextUnit?.dispose();
    this.nextUnit = null;
  }
}
