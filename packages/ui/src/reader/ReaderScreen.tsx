import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import type {
  BarePageCaptionMode,
  Bookmark,
  BookSession,
  Locator,
  SavedPosition,
  SectionDoc,
} from '@minibook/core';
import { setReaderShortcutActions } from '../app/keymap';
import {
  measureOpenSheetCoveredHalf,
  registerPageableHandler,
  useRouteStore,
} from '../app/routes';
import {
  fractionForSessionLocator,
  fullSectionLengthFromDoc,
  loadFullSectionText,
  openBookWithHost,
  reanchorLocator,
  recordSectionDocLength,
  resolveLocatorForFraction,
  sectionShareForFraction,
} from '../host/core-bridge';
import { useHostContext } from '../host/HostContext';
import { useT } from '../i18n';
import { resolveEffectiveDark } from '../theme/theme-manager';
import { usePrefersDark } from '../theme/use-prefers-dark';
import { ReadAloudBar } from '../speech/ReadAloudBar';
import { useReadAloudStore, type ReadAloudController } from '../speech/ReadAloudController';
import { SleepTimerSheet, VoiceSheet } from '../speech/VoiceSheet';
import { Chrome } from './Chrome';
import { copyTextWithFallback } from './clipboard';
import { computePaginationGeometry } from './Paginator';
import { SectionFrameManager, type FilledFrameUnit } from './SectionFrame';
import { AppearanceSheet } from './sheets/Appearance';
import { ContentsSheet } from './sheets/Contents';

export interface ReaderScreenProps {
  readonly bookId: string;
  readonly readAloud: ReadAloudController;
}

function readSafeInsets(el: HTMLElement | null): { safeTop: number; safeBottom: number } {
  if (!el || typeof window === 'undefined') return { safeTop: 0, safeBottom: 0 };
  // Fast zero-DOM path: native iOS/Android hosts inject numeric `px` custom properties directly on `:root`
  const rootStyle = el.ownerDocument.documentElement.style;
  const rawTop = rootStyle.getPropertyValue('--m-safe-top').trim();
  const rawBottom = rootStyle.getPropertyValue('--m-safe-bottom').trim();
  const pxRe = /^\d+(?:\.\d+)?px$/;
  if (pxRe.test(rawTop) && pxRe.test(rawBottom)) {
    return {
      safeTop: parseFloat(rawTop) || 0,
      safeBottom: parseFloat(rawBottom) || 0,
    };
  }
  const probe = el.ownerDocument.createElement('div');
  probe.style.cssText =
    'position:fixed;visibility:hidden;pointer-events:none;padding-top:var(--m-safe-top,0px);padding-bottom:var(--m-safe-bottom,0px);';
  el.appendChild(probe);
  const cs = window.getComputedStyle(probe);
  const safeTop = parseFloat(cs.paddingTop) || 0;
  const safeBottom = parseFloat(cs.paddingBottom) || 0;
  probe.remove();
  return { safeTop, safeBottom };
}

function computePageRange(
  unit: FilledFrameUnit,
  page: number,
): { readonly startLoc: Locator; readonly endOffset: number } {
  const startLoc = unit.paginator.firstVisibleLocator(page);
  const total = unit.paginator.getPageCount();
  const endOffset =
    page + 1 < total
      ? unit.paginator.firstVisibleLocator(page + 1).offset
      : unit.sectionDoc.unit.end;
  return { startLoc, endOffset };
}

export function ReaderScreen({ bookId, readAloud }: ReaderScreenProps): ReactElement {
  const t = useT();
  const { host, settings, isEink, refreshController, updateSettings } = useHostContext();
  // Live OS light/dark (Match System): flipping it must re-apply iframe theme colours immediately.
  const prefersDark = usePrefersDark();
  const effectiveDark = resolveEffectiveDark(settings, prefersDark);

  const isReaderScreen = useRouteStore((s) => s.screen === 'reader');
  const chromeOpen = useRouteStore((s) => s.chromeOpen);
  const activeSheet = useRouteStore((s) => s.activeSheet);
  const imagePreviewUrl = useRouteStore((s) => s.imagePreviewUrl);
  const imagePreviewAlt = useRouteStore((s) => s.imagePreviewAlt);

  const raActive = useReadAloudStore((s) => s.active);
  const raBookId = useReadAloudStore((s) => s.bookId);
  const raUtterance = useReadAloudStore((s) => s.activeUtterance);
  const raWord = useReadAloudStore((s) => s.activeWordRange);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const frameManagerRef = useRef<SectionFrameManager | null>(null);
  const sessionRef = useRef<BookSession | null>(null);

  /**
   * Sticky reading anchor (`[P1-U2]` / DoD #2):
   * Updated ONLY by intentional navigation (open, manual turn, link/TOC/scrubber jump, TTS advance).
   * Never overwritten by relayout (`fontScale`, `margins`, `lineSpacing`, `ResizeObserver`, late fonts/images),
   * eliminating cumulative backward page-boundary rounding drift.
   */
  const readingAnchorRef = useRef<Locator>({ section: 0, offset: 0 });
  const pendingAnchorRef = useRef<{ unit: FilledFrameUnit; page: number } | null>(null);
  const prerenderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const relayoutFnRef = useRef<() => void>(() => {});
  const loadSeqRef = useRef<number>(0);
  const navCursorRef = useRef<{
    sectionIndex: number;
    unitIndex: number;
    inFlight: boolean;
  }>({ sectionIndex: 0, unitIndex: 0, inFlight: false });
  const liveSettingsRef = useRef(settings);
  liveSettingsRef.current = settings;
  const liveIsEinkRef = useRef(isEink);
  liveIsEinkRef.current = isEink;

  const [session, setSession] = useState<BookSession | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sectionIndex, setSectionIndex] = useState<number>(0);
  const [unitIndex, setUnitIndex] = useState<number>(0);
  const [pageIndex, setPageIndex] = useState<number>(0);
  const [pageCount, setPageCount] = useState<number>(1);
  const [layoutVersion, setLayoutVersion] = useState<number>(0);
  const [anchorVersion, setAnchorVersion] = useState<number>(0);
  const [rightMarginPx, setRightMarginPx] = useState<number>(32);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [selectionState, setSelectionState] = useState<{ text: string; locator: Locator } | null>(null);
  const [copyingSelection, setCopyingSelection] = useState(false);
  const mountedRef = useRef(true);
  const copyingSelectionRef = useRef(false);
  const [finishedScreen, setFinishedScreen] = useState<boolean>(false);
  const [backJump, setBackJump] = useState<{ locator: Locator; label: string } | null>(null);
  const [searchHighlight, setSearchHighlight] = useState<{
    section: number;
    start: number;
    end: number;
  } | null>(null);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSaveRef = useRef<{
    readonly bookId: string;
    readonly position: Omit<SavedPosition, 'updatedAt'>;
  } | null>(null);

  const flushPendingPositionSave = useCallback(() => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    void host.state
      .savePosition(pending.bookId, {
        ...pending.position,
        updatedAt: Date.now(),
      })
      .catch(() => {});
  }, [host]);

  const flushPendingAnchor = useCallback((): Locator => {
    const pending = pendingAnchorRef.current;
    if (pending && frameManagerRef.current?.getActive() === pending.unit) {
      const resolved = pending.unit.paginator.firstVisibleLocator(pending.page);
      readingAnchorRef.current = resolved;
      pendingAnchorRef.current = null;
      return resolved;
    }
    pendingAnchorRef.current = null;
    return readingAnchorRef.current;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    void host.device.setImmersive(true).catch(() => {});
    return () => {
      void host.device.setImmersive(false).catch(() => {});
      void host.device.setKeepScreenOn(false).catch(() => {});
    };
  }, [host]);

  useEffect(() => {
    void host.device.setKeepScreenOn(Boolean(settings.keepScreenOn && !isEink)).catch(() => {});
  }, [host, settings.keepScreenOn, isEink]);

  const schedulePositionSave = useCallback(
    (sess: BookSession, unit: FilledFrameUnit, anchorLoc: Locator) => {
      const fullLen = recordSectionDocLength(sess, unit.sectionDoc);
      const frac = fractionForSessionLocator(sess, anchorLoc, fullLen);
      const localOff = Math.max(0, anchorLoc.offset - unit.sectionDoc.unit.start);
      const snippet = unit.sectionDoc.text.text.slice(localOff, localOff + 32);

      pendingSaveRef.current = {
        bookId,
        position: {
          section: anchorLoc.section,
          offset: anchorLoc.offset,
          fraction: frac,
          snippet,
        },
      };

      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        flushPendingPositionSave();
      }, 450);
    },
    [bookId, flushPendingPositionSave],
  );

  useEffect(() => {
    if (!isReaderScreen) {
      flushPendingPositionSave();
    }
  }, [isReaderScreen, flushPendingPositionSave]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const onPageHide = (): void => {
      flushPendingPositionSave();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        flushPendingPositionSave();
      }
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [flushPendingPositionSave]);

  const loadAndShowUnit = useCallback(
    async (
      sess: BookSession,
      targetSection: number,
      options?: {
        readonly targetOffset?: number;
        readonly targetEndOfSection?: boolean;
        readonly targetUnitIndex?: number;
        readonly preserveStickyAnchor?: boolean;
        readonly notifySpeechFollow?: boolean;
      },
    ): Promise<FilledFrameUnit | null> => {
      const stage = stageRef.current;
      const mgr = frameManagerRef.current;
      if (!stage || !mgr) return null;

      const seq = ++loadSeqRef.current;
      navCursorRef.current = {
        sectionIndex: targetSection,
        unitIndex: options?.targetUnitIndex ?? 0,
        inFlight: true,
      };

      if (prerenderTimerRef.current) {
        clearTimeout(prerenderTimerRef.current);
        prerenderTimerRef.current = null;
      }
      pendingAnchorRef.current = null;

      const reconcileCursorToActive = (): void => {
        const curActive = frameManagerRef.current?.getActive();
        const curUnits = curActive?.sectionDoc.units;
        const activeUnitIdx = curActive
          ? Math.max(
              0,
              curUnits?.findIndex((u) => u.start === curActive.sectionDoc.unit.start) ?? 0,
            )
          : 0;
        navCursorRef.current = {
          sectionIndex: curActive?.sectionDoc.index ?? 0,
          unitIndex: activeUnitIdx,
          inFlight: false,
        };
      };

      const isStaleLoad = (): boolean =>
        seq !== loadSeqRef.current ||
        frameManagerRef.current !== mgr ||
        sessionRef.current !== sess;

      let chosenDoc: SectionDoc;
      let chosenUnitIdx = options?.targetUnitIndex ?? 0;
      try {
        const prewarmed = mgr.findPrewarmedDoc(targetSection, {
          ...(options?.targetUnitIndex !== undefined
            ? { targetUnitIndex: options.targetUnitIndex }
            : {}),
          ...(options?.targetOffset !== undefined ? { targetOffset: options.targetOffset } : {}),
          ...(options?.targetEndOfSection !== undefined
            ? { targetEndOfSection: options.targetEndOfSection }
            : {}),
        });

        if (prewarmed) {
          chosenDoc = prewarmed;
          if (options?.targetUnitIndex !== undefined) {
            chosenUnitIdx = options.targetUnitIndex;
          } else if (options?.targetEndOfSection && prewarmed.units && prewarmed.units.length > 0) {
            chosenUnitIdx = Math.max(0, prewarmed.units.length - 1);
          } else if (prewarmed.units && prewarmed.units.length > 0) {
            const matchedIdx = prewarmed.units.findIndex(
              (u) => u.start === prewarmed.unit.start && u.end === prewarmed.unit.end,
            );
            if (matchedIdx >= 0) chosenUnitIdx = matchedIdx;
          }
        } else if (
          sess.loadSectionUnits &&
          options?.targetUnitIndex === undefined &&
          (options?.targetOffset !== undefined || options?.targetEndOfSection)
        ) {
          const allUnits = await sess.loadSectionUnits(targetSection);
          if (isStaleLoad()) return null;
          if (options.targetEndOfSection) {
            chosenUnitIdx = Math.max(0, allUnits.length - 1);
            chosenDoc = allUnits[chosenUnitIdx]!;
          } else {
            const off = options.targetOffset ?? 0;
            const foundIdx = allUnits.findIndex((u) => off >= u.unit.start && off < u.unit.end);
            chosenUnitIdx = foundIdx >= 0 ? foundIdx : Math.max(0, allUnits.length - 1);
            chosenDoc = allUnits[chosenUnitIdx]!;
          }
        } else {
          chosenDoc = await sess.loadSection(targetSection, chosenUnitIdx);
          if (isStaleLoad()) return null;
        }
      } catch (err) {
        if (seq === loadSeqRef.current) {
          reconcileCursorToActive();
        }
        throw err;
      }

      if (isStaleLoad()) {
        return null;
      }

      navCursorRef.current = {
        sectionIndex: targetSection,
        unitIndex: chosenUnitIdx,
        inFlight: true,
      };

      const curSettings = liveSettingsRef.current;
      const curEink = liveIsEinkRef.current;
      const w = stage.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 393) || 393;
      const h = stage.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 852) || 852;
      const { safeTop, safeBottom } = readSafeInsets(stage);

      let filled: FilledFrameUnit | null;
      try {
        filled = await mgr.renderActive({
          session: sess,
          sectionDoc: chosenDoc,
          settings: curSettings,
          isEink: curEink,
          frameWidth: w,
          frameHeight: h,
          safeTop,
          safeBottom,
        });
      } catch (err) {
        if (seq === loadSeqRef.current) {
          mgr.resetEdgeTransforms();
          reconcileCursorToActive();
        }
        throw err;
      }
      if (!filled || isStaleLoad()) {
        if (seq === loadSeqRef.current) {
          reconcileCursorToActive();
        }
        return null;
      }
      recordSectionDocLength(sess, filled.sectionDoc);

      const totalPages = filled.paginator.getPageCount();
      let destPage = 0;
      if (options?.targetEndOfSection) {
        destPage = Math.max(0, totalPages - 1);
      } else if (options?.targetOffset !== undefined) {
        destPage = filled.paginator.pageOf(options.targetOffset);
      }

      filled.paginator.goToPage(destPage, { animate: false, isEink: curEink });

      if (!options?.preserveStickyAnchor) {
        readingAnchorRef.current =
          options?.targetOffset !== undefined
            ? { section: targetSection, offset: options.targetOffset }
            : filled.paginator.firstVisibleLocator(destPage);
      }

      navCursorRef.current = {
        sectionIndex: targetSection,
        unitIndex: chosenUnitIdx,
        inFlight: false,
      };
      setSectionIndex(targetSection);
      setUnitIndex(chosenUnitIdx);
      setPageIndex(destPage);
      setPageCount(totalPages);
      setLayoutVersion((v) => v + 1);
      setRightMarginPx(filled.paginator.getGeometry().G / 2);
      setFinishedScreen(false);
      schedulePositionSave(sess, filled, readingAnchorRef.current);

      if (
        options?.notifySpeechFollow &&
        useReadAloudStore.getState().active &&
        useReadAloudStore.getState().bookId === bookId
      ) {
        const { startLoc, endOffset } = computePageRange(filled, destPage);
        readAloud.notifyManualPageTurn(startLoc, endOffset);
      }

      // Defer neighbor iframe pre-rendering until after chapter slide animation settles so
      // DOMParser + multicol layout never competes with the 120Hz promote transition.
      // Always read live settings/dimensions/insets at execution time to avoid stale closures.
      const scheduleNeighbors = (): void => {
        const liveStage = stageRef.current;
        if (!liveStage || isStaleLoad()) return;
        const liveSettings = liveSettingsRef.current;
        const liveEink = liveIsEinkRef.current;
        const liveW =
          liveStage.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 393) || 393;
        const liveH =
          liveStage.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 852) || 852;
        const liveInsets = readSafeInsets(liveStage);

        const totalUnits = chosenDoc.units?.length ?? 1;
        const nextUnitSameSec = chosenUnitIdx + 1 < totalUnits ? chosenUnitIdx + 1 : null;
        const nextSection =
          nextUnitSameSec !== null
            ? targetSection
            : sess.spine.find((s) => s.index > targetSection && s.linear)?.index ?? null;
        if (nextSection !== null) {
          void sess
            .loadSection(nextSection, nextUnitSameSec ?? 0)
            .then((adjDoc) =>
              mgr.prerenderAdjacent(
                {
                  session: sess,
                  sectionDoc: adjDoc,
                  settings: liveSettings,
                  isEink: liveEink,
                  frameWidth: liveW,
                  frameHeight: liveH,
                  safeTop: liveInsets.safeTop,
                  safeBottom: liveInsets.safeBottom,
                },
                'next',
              ),
            )
            .catch(() => {});
        } else {
          mgr.clearNeighbor('next');
        }

        if (!liveEink) {
          const prevUnitSameSec = chosenUnitIdx > 0 ? chosenUnitIdx - 1 : null;
          const prevSection =
            prevUnitSameSec !== null
              ? targetSection
              : [...sess.spine].reverse().find((s) => s.index < targetSection && s.linear)?.index ??
                null;
          if (prevSection !== null) {
            void (async () => {
              try {
                let prevDoc: SectionDoc;
                if (prevUnitSameSec !== null) {
                  prevDoc = await sess.loadSection(prevSection, prevUnitSameSec);
                } else if (sess.loadSectionUnits) {
                  const prevUnits = await sess.loadSectionUnits(prevSection);
                  prevDoc = prevUnits[Math.max(0, prevUnits.length - 1)]!;
                } else {
                  prevDoc = await sess.loadSection(prevSection, 0);
                }
                await mgr.prerenderAdjacent(
                  {
                    session: sess,
                    sectionDoc: prevDoc,
                    settings: liveSettings,
                    isEink: liveEink,
                    frameWidth: liveW,
                    frameHeight: liveH,
                    safeTop: liveInsets.safeTop,
                    safeBottom: liveInsets.safeBottom,
                  },
                  'prev',
                );
              } catch {
                // Non-fatal pre-render failure
              }
            })();
          } else {
            mgr.clearNeighbor('prev');
          }
        } else {
          mgr.clearNeighbor('prev');
        }
      };

      prerenderTimerRef.current = setTimeout(() => {
        prerenderTimerRef.current = null;
        scheduleNeighbors();
      }, curEink ? 20 : 220);

      return filled;
    },
    [bookId, schedulePositionSave, readAloud],
  );

  const turnPage = useCallback(
    (delta: -1 | 1, manual = true, velocityPxPerMs?: number): void => {
      const sess = sessionRef.current;
      const active = frameManagerRef.current?.getActive();
      if (!sess || !active) return;

      setSearchHighlight(null);

      const performSwap = async (): Promise<void> => {
        const liveActive = frameManagerRef.current?.getActive();
        if (!liveActive || sessionRef.current !== sess) return;
        if (manual && useRouteStore.getState().chromeOpen) {
          useRouteStore.getState().setChromeOpen(false);
        }

        const cursor = navCursorRef.current;
        if (cursor.inFlight) {
          // A chapter/unit transition is already in flight: step directly from the pending target
          // instead of re-reading stale React state (`sectionIndex`/`unitIndex`) or the old `active` frame.
          if (delta > 0) {
            const curDocUnits =
              cursor.sectionIndex === liveActive.sectionDoc.index
                ? liveActive.sectionDoc.units?.length ?? 1
                : 1;
            if (cursor.unitIndex + 1 < curDocUnits) {
              await loadAndShowUnit(sess, cursor.sectionIndex, {
                targetUnitIndex: cursor.unitIndex + 1,
                notifySpeechFollow: manual,
              });
              return;
            }
            const nextLinear = sess.spine.find((s) => s.index > cursor.sectionIndex && s.linear);
            if (nextLinear) {
              await loadAndShowUnit(sess, nextLinear.index, {
                targetOffset: 0,
                notifySpeechFollow: manual,
              });
              return;
            }
            setFinishedScreen(true);
            void host.library.setFinished(bookId, true).catch(() => {});
            return;
          }
          if (finishedScreen) {
            setFinishedScreen(false);
            return;
          }
          if (cursor.unitIndex > 0) {
            await loadAndShowUnit(sess, cursor.sectionIndex, {
              targetUnitIndex: cursor.unitIndex - 1,
              targetEndOfSection: true,
              notifySpeechFollow: manual,
            });
            return;
          }
          const prevLinear = [...sess.spine]
            .reverse()
            .find((s) => s.index < cursor.sectionIndex && s.linear);
          if (prevLinear) {
            await loadAndShowUnit(sess, prevLinear.index, {
              targetEndOfSection: true,
              notifySpeechFollow: manual,
            });
          }
          return;
        }

        const curSectionIdx = liveActive.sectionDoc.index;
        const activeUnits = liveActive.sectionDoc.units;
        const matchedActiveUnitIdx = activeUnits
          ? activeUnits.findIndex((u) => u.start === liveActive.sectionDoc.unit.start)
          : -1;
        const curUnitIdx = matchedActiveUnitIdx >= 0 ? matchedActiveUnitIdx : cursor.unitIndex;
        const curPage = liveActive.paginator.getCurrentPage();
        const total = liveActive.paginator.getPageCount();

        const commitIntraPage = (targetPage: number): void => {
          // Settle any prior in-flight turn BEFORE writing the next page's anchor/state so
          // the previous turn's `onSettled` never clobbers `readingAnchorRef`/`pendingAnchorRef`.
          liveActive.paginator.settlePendingTransition();
          frameManagerRef.current?.resetEdgeTransforms();
          const cachedLoc = liveActive.paginator.peekCachedFirstVisibleLocator(targetPage);
          if (cachedLoc) {
            readingAnchorRef.current = cachedLoc;
            pendingAnchorRef.current = null;
          } else {
            pendingAnchorRef.current = { unit: liveActive, page: targetPage };
          }
          setPageIndex(targetPage);

          const onSettled = (): void => {
            if (frameManagerRef.current?.getActive() !== liveActive) return;
            if (liveActive.paginator.getCurrentPage() !== targetPage) return;
            const startLoc = liveActive.paginator.firstVisibleLocator(targetPage);
            const hadPending = pendingAnchorRef.current !== null;
            readingAnchorRef.current = startLoc;
            pendingAnchorRef.current = null;
            if (hadPending && (useRouteStore.getState().chromeOpen || liveSettingsRef.current.captionMode === 'percent')) {
              setAnchorVersion((v) => v + 1);
            }
            schedulePositionSave(sess, liveActive, startLoc);
            if (manual) {
              const ra = useReadAloudStore.getState();
              if (ra.active && ra.bookId === bookId) {
                const endOffset =
                  targetPage + 1 < total
                    ? liveActive.paginator.firstVisibleLocator(targetPage + 1).offset
                    : liveActive.sectionDoc.unit.end;
                readAloud.notifyManualPageTurn(startLoc, endOffset);
              }
            }
          };

          liveActive.paginator.goToPage(targetPage, {
            animate: manual,
            isEink,
            ...(velocityPxPerMs !== undefined ? { velocityPxPerMs } : {}),
            onSettled,
          });
        };

        if (delta > 0) {
          if (curPage + 1 < total) {
            commitIntraPage(curPage + 1);
            return;
          }

          const unitsCount = liveActive.sectionDoc.units?.length ?? 1;
          if (curUnitIdx + 1 < unitsCount) {
            await loadAndShowUnit(sess, curSectionIdx, {
              targetUnitIndex: curUnitIdx + 1,
              notifySpeechFollow: manual,
            });
            return;
          }

          const nextLinear = sess.spine.find((s) => s.index > curSectionIdx && s.linear);
          if (nextLinear) {
            await loadAndShowUnit(sess, nextLinear.index, {
              targetOffset: 0,
              notifySpeechFollow: manual,
            });
            return;
          }

          setFinishedScreen(true);
          void host.library.setFinished(bookId, true).catch(() => {});
        } else {
          if (finishedScreen) {
            setFinishedScreen(false);
            return;
          }
          if (curPage > 0) {
            commitIntraPage(curPage - 1);
            return;
          }

          if (curUnitIdx > 0) {
            await loadAndShowUnit(sess, curSectionIdx, {
              targetUnitIndex: curUnitIdx - 1,
              targetEndOfSection: true,
              notifySpeechFollow: manual,
            });
            return;
          }

          const prevLinear = [...sess.spine]
            .reverse()
            .find((s) => s.index < curSectionIdx && s.linear);
          if (prevLinear) {
            await loadAndShowUnit(sess, prevLinear.index, {
              targetEndOfSection: true,
              notifySpeechFollow: manual,
            });
          }
        }
      };

      void refreshController.runTurn({
        isEink,
        cadence: settings.fullRefreshEvery,
        swap: performSwap,
      });
    },
    [
      isEink,
      settings.fullRefreshEvery,
      settings.captionMode,
      refreshController,
      schedulePositionSave,
      readAloud,
      loadAndShowUnit,
      finishedScreen,
      host,
      bookId,
    ],
  );

  const gestureHandlersRef = useRef({
    onPrev: (_vel?: number) => {},
    onNext: (_vel?: number) => {},
    onToggleChrome: () => {},
    onInternalLink: (_dest: string) => {},
    onExternalLink: (_url: string) => {},
    onReadAloudTap: (_loc: Locator): boolean => false,
  });

  gestureHandlersRef.current = {
    onPrev: (vel?: number) => turnPage(-1, true, vel),
    onNext: (vel?: number) => turnPage(1, true, vel),
    onToggleChrome: () => {
      const route = useRouteStore.getState();
      if (route.activeSheet !== null) {
        route.closeSheetWithRefresh();
        return;
      }
      if (raActive && raBookId === bookId) {
        if (route.readAloudBarOpen) {
          route.setReadAloudBarOpen(false);
          route.setChromeOpen(true);
        } else if (route.chromeOpen) {
          route.closeChromeWithRefresh();
        } else {
          route.setReadAloudBarOpen(true);
        }
        return;
      }
      route.toggleChrome();
    },
    onInternalLink: (rawTarget: string) => {
      const sess = sessionRef.current;
      const active = frameManagerRef.current?.getActive();
      if (!sess || !active) return;
      const curSectionIdx = navCursorRef.current.inFlight
        ? navCursorRef.current.sectionIndex
        : active.sectionDoc.index;
      const resolved = sess.resolveHref(curSectionIdx, rawTarget);
      if (!resolved) return;
      if ('external' in resolved) {
        void host.files.openExternal(resolved.external);
        return;
      }
      setBackJump({ locator: flushPendingAnchor(), label: `p. ${pageIndex + 1}` });
      void refreshController.runTurn({
        isEink,
        cadence: settings.fullRefreshEvery,
        swap: async () => {
          await loadAndShowUnit(sess, resolved.section, {
            targetOffset: resolved.offset,
            notifySpeechFollow: true,
          });
        },
      });
    },
    onExternalLink: (url: string) => {
      void host.files.openExternal(url);
    },
    onReadAloudTap: (loc: Locator) => {
      const route = useRouteStore.getState();
      if (
        raActive &&
        raBookId === bookId &&
        route.readAloudBarOpen &&
        route.activeSheet === null
      ) {
        readingAnchorRef.current = loc;
        pendingAnchorRef.current = null;
        return readAloud.seekToLocator(loc);
      }
      return false;
    },
  };

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const mgr = new SectionFrameManager(stage, {
      onPrevPage: (vel) => gestureHandlersRef.current.onPrev(vel),
      onNextPage: (vel) => gestureHandlersRef.current.onNext(vel),
      onToggleChrome: () => gestureHandlersRef.current.onToggleChrome(),
      onInternalLink: (tDest) => gestureHandlersRef.current.onInternalLink(tDest),
      onExternalLink: (url) => gestureHandlersRef.current.onExternalLink(url),
      onImageZoom: (src, alt) => useRouteStore.getState().openImagePreview(src, alt),
      onSelectionChange: (sel) => setSelectionState(sel),
      onReadAloudTapLocator: (loc) => gestureHandlersRef.current.onReadAloudTap(loc),
      onContentRelayout: () => relayoutFnRef.current(),
    });
    frameManagerRef.current = mgr;

    let cancelled = false;
    setErrorMsg(null);

    void (async () => {
      try {
        const [detail, savedPos, initialBookmarks] = await Promise.all([
          host.library.get(bookId),
          host.state.getPosition(bookId),
          host.state.listBookmarks(bookId),
        ]);
        if (cancelled) return;
        setBookmarks(initialBookmarks);

        const sess = await openBookWithHost(host, bookId, detail);
        if (cancelled) {
          sess.close();
          return;
        }
        sessionRef.current = sess;
        setSession(sess);

        const ra = useReadAloudStore.getState();
        if (ra.active && ra.bookId === bookId && ra.activeUtterance) {
          await loadAndShowUnit(sess, ra.activeUtterance.section, {
            targetOffset: ra.activeUtterance.start,
          });
          return;
        }

        if (savedPos) {
          const fullText = await loadFullSectionText(sess, savedPos.section);
          const anchored = reanchorLocator(fullText, savedPos);
          await loadAndShowUnit(sess, savedPos.section, { targetOffset: anchored });
        } else {
          const firstLinear = sess.spine.find((s) => s.linear)?.index ?? 0;
          await loadAndShowUnit(sess, firstLinear, { targetOffset: 0 });
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : t('errorCorrupt'));
        }
      }
    })();

    return () => {
      cancelled = true;
      loadSeqRef.current += 1;
      navCursorRef.current = { sectionIndex: 0, unitIndex: 0, inFlight: false };
      flushPendingPositionSave();
      if (prerenderTimerRef.current) {
        clearTimeout(prerenderTimerRef.current);
        prerenderTimerRef.current = null;
      }
      pendingAnchorRef.current = null;
      mgr.disposeAll();
      frameManagerRef.current = null;
      sessionRef.current?.close();
      sessionRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, host]);

  // Live re-pagination on Appearance / E-Ink / viewport resize / late image/font load
  // Always re-anchors to sticky `readingAnchorRef.current` without mutating it (`[P1-U2]`).
  const applyRelayout = useCallback((): void => {
    const stage = stageRef.current;
    const curUnit = frameManagerRef.current?.getActive();
    const curSess = sessionRef.current;
    if (!stage || !curUnit || !curSess) return;

    const curSettings = liveSettingsRef.current;
    const curEink = liveIsEinkRef.current;
    const anchor = flushPendingAnchor();
    const unitRange = curUnit.sectionDoc.unit;
    if (
      anchor.section === curUnit.sectionDoc.index &&
      unitRange.end > unitRange.start &&
      (anchor.offset < unitRange.start || anchor.offset >= unitRange.end)
    ) {
      void loadAndShowUnit(curSess, anchor.section, {
        targetOffset: anchor.offset,
        preserveStickyAnchor: true,
      });
      return;
    }

    const w = stage.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 393) || 393;
    const h = stage.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 852) || 852;
    const { safeTop, safeBottom } = readSafeInsets(stage);
    const geom =
      frameManagerRef.current?.updateActiveStylesAndLayout({
        settings: curSettings,
        isEink: curEink,
        frameWidth: w,
        frameHeight: h,
        safeTop,
        safeBottom,
      }) ??
      computePaginationGeometry({
        frameWidth: w,
        frameHeight: h,
        fontScale: curSettings.fontScale,
        margins: curSettings.margins,
        safeTop,
        safeBottom,
        isEink: curEink,
        ...(curUnit.sectionDoc.isCoverLike !== undefined
          ? { isCoverLike: curUnit.sectionDoc.isCoverLike }
          : {}),
      });
    frameManagerRef.current?.updateNeighborsStylesAndLayout({
      settings: curSettings,
      isEink: curEink,
      frameWidth: w,
      frameHeight: h,
      safeTop,
      safeBottom,
    });
    const newPage = curUnit.paginator.pageOf(anchor.offset);
    curUnit.paginator.goToPage(newPage, { animate: false, isEink: curEink });
    setPageIndex(newPage);
    setPageCount(curUnit.paginator.getPageCount());
    setLayoutVersion((v) => v + 1);
    setRightMarginPx(geom.G / 2);
  }, [flushPendingAnchor, loadAndShowUnit]);

  // Keep `relayoutFnRef` live from mount so late image/font loads trigger relayout even on a fresh open.
  relayoutFnRef.current = applyRelayout;

  // Observe stage resize/rotation unconditionally from mount, decoupled from async book load & settings changes.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    let lastStageW = stage.clientWidth;
    let lastStageH = stage.clientHeight;
    const ro = new ResizeObserver(() => {
      if (useRouteStore.getState().textInputFocused) return;
      const curStage = stageRef.current;
      if (!curStage) return;
      const nextW = curStage.clientWidth;
      const nextH = curStage.clientHeight;
      if (nextW === lastStageW && nextH === lastStageH) return;
      lastStageW = nextW;
      lastStageH = nextH;
      relayoutFnRef.current();
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [bookId, host, errorMsg]);

  // Re-paginate only when appearance/theme/E-Ink settings change AND an active frame exists
  // (avoids redundant initial-open relayout while preserving live updates on setting changes).
  useLayoutEffect(() => {
    if (!frameManagerRef.current?.getActive() || !sessionRef.current) return;
    applyRelayout();
  }, [
    settings.fontScale,
    settings.fontFamily,
    settings.lineSpacing,
    settings.margins,
    settings.justify,
    settings.theme,
    settings.appearanceMode,
    settings.matchSystemTheme,
    effectiveDark,
    settings.textBoldness,
    isEink,
    applyRelayout,
  ]);

  useEffect(() => {
    if (!isReaderScreen) return;
    return registerPageableHandler({
      id: 'reader-paginator',
      layer: 'screen',
      nextPage: () => turnPage(1, true),
      prevPage: () => turnPage(-1, true),
    });
  }, [turnPage, isReaderScreen]);

  // Connect ReadAloudController view adapter (exposing `visibleUnitRange` for `[P1-U3]`)
  useEffect(() => {
    readAloud.attachViewAdapter({
      get visibleSection() {
        return sectionIndex;
      },
      get visibleUnitRange() {
        return frameManagerRef.current?.getActive()?.sectionDoc.unit ?? { start: 0, end: 0 };
      },
      currentPage: () => frameManagerRef.current?.getActive()?.paginator.getCurrentPage() ?? 0,
      pageOf: (off) => frameManagerRef.current?.getActive()?.paginator.pageOf(off) ?? 0,
      countCharsOnPage: (s, e, p) =>
        frameManagerRef.current?.getActive()?.paginator.countCharsOnPage(s, e, p) ?? 1,
      goToPage: (targetPage) => {
        const active = frameManagerRef.current?.getActive();
        const sess = sessionRef.current;
        if (!active || !sess) return;
        pendingAnchorRef.current = null;
        void refreshController.runTurn({
          isEink,
          cadence: settings.fullRefreshEvery,
          swap: () => {
            const p = active.paginator.goToPage(targetPage, { animate: true, isEink });
            const loc = active.paginator.firstVisibleLocator(p);
            readingAnchorRef.current = loc;
            pendingAnchorRef.current = null;
            setPageIndex(p);
            schedulePositionSave(sess, active, loc);
          },
        });
      },
      jumpToLocator: (loc) => {
        const sess = sessionRef.current;
        if (!sess) return;
        readingAnchorRef.current = loc;
        pendingAnchorRef.current = null;
        void refreshController.runTurn({
          isEink,
          cadence: settings.fullRefreshEvery,
          swap: async () => {
            await loadAndShowUnit(sess, loc.section, { targetOffset: loc.offset });
          },
        });
      },
    });

    const onVis = (): void => {
      if (document.visibilityState === 'visible') {
        void readAloud.reconcileOnWake();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      readAloud.attachViewAdapter(null);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [
    readAloud,
    sectionIndex,
    isEink,
    settings.fullRefreshEvery,
    refreshController,
    schedulePositionSave,
    loadAndShowUnit,
  ]);

  useEffect(() => {
    const active = frameManagerRef.current?.getActive();
    if (!active) return;

    if (raActive && raBookId === bookId && raUtterance && raUtterance.section === sectionIndex) {
      active.highlighter.paintSpeech({
        sentence: { start: raUtterance.start, end: raUtterance.end },
        word: raWord,
        settings,
        isEink,
      });
    } else {
      active.highlighter.paintSpeech({
        sentence: null,
        word: null,
        settings,
        isEink,
      });
    }

    if (searchHighlight && searchHighlight.section === sectionIndex) {
      active.highlighter.paintSearchHit(
        { start: searchHighlight.start, end: searchHighlight.end },
        isEink,
      );
    } else {
      active.highlighter.paintSearchHit(null, isEink);
    }
  }, [
    raActive,
    raBookId,
    bookId,
    raUtterance,
    raWord,
    sectionIndex,
    unitIndex,
    layoutVersion,
    settings,
    isEink,
    searchHighlight,
  ]);

  const activeUnit = frameManagerRef.current?.getActive() ?? null;
  const currentFirstLoc: Locator = useMemo(() => {
    if (!activeUnit) return readingAnchorRef.current;
    const cached = activeUnit.paginator.peekCachedFirstVisibleLocator(pageIndex);
    if (cached) return cached;
    if (pendingAnchorRef.current === null) {
      return activeUnit.paginator.firstVisibleLocator(pageIndex);
    }
    const u = activeUnit.sectionDoc.unit;
    const estOff =
      u.start + Math.floor(((u.end - u.start) * pageIndex) / Math.max(1, pageCount));
    return { section: activeUnit.sectionDoc.index, offset: estOff };
  }, [activeUnit, pageIndex, pageCount, layoutVersion, anchorVersion, chromeOpen]);

  const currentFraction = session
    ? fractionForSessionLocator(
        session,
        currentFirstLoc,
        activeUnit ? fullSectionLengthFromDoc(activeUnit.sectionDoc) : undefined,
      )
    : 0;

  const currentChapterTitle =
    session?.spine.find((s) => s.index === sectionIndex)?.title ??
    session?.toc.find((item) => item.locator.section === sectionIndex)?.title ??
    '';

  const bookmarkByPage = useMemo(() => {
    const map = new Map<number, Bookmark>();
    if (!activeUnit) return map;
    for (const bm of bookmarks) {
      if (bm.section !== sectionIndex) continue;
      const p = activeUnit.paginator.pageOf(bm.offset);
      if (!map.has(p)) {
        map.set(p, bm);
      }
    }
    return map;
  }, [bookmarks, sectionIndex, activeUnit, layoutVersion]);

  const currentBookmark = bookmarkByPage.get(pageIndex);

  const handleToggleBookmark = useCallback(() => {
    if (!session || !activeUnit) return;
    if (currentBookmark) {
      void host.state.removeBookmark(bookId, currentBookmark.id).then(async () => {
        setBookmarks(await host.state.listBookmarks(bookId));
      });
    } else {
      const exactLoc = activeUnit.paginator.firstVisibleLocator(pageIndex);
      const localOff = Math.max(0, exactLoc.offset - activeUnit.sectionDoc.unit.start);
      const label =
        activeUnit.sectionDoc.text.text.slice(localOff, localOff + 60).trim() ||
        currentChapterTitle ||
        session.meta.title;
      void host.state
        .addBookmark(bookId, {
          section: exactLoc.section,
          offset: exactLoc.offset,
          fraction: fractionForSessionLocator(
            session,
            exactLoc,
            fullSectionLengthFromDoc(activeUnit.sectionDoc),
          ),
          label,
        })
        .then(async () => {
          setBookmarks(await host.state.listBookmarks(bookId));
        });
    }
  }, [
    session,
    activeUnit,
    currentBookmark,
    host,
    bookId,
    pageIndex,
    currentChapterTitle,
  ]);

  const handleStartReadAloud = useCallback(
    (fromSelectionLocator?: Locator) => {
      const sess = session ?? sessionRef.current;
      const curActive = frameManagerRef.current?.getActive();
      const pageRange = curActive ? computePageRange(curActive, pageIndex) : null;
      void readAloud.start({
        bookId,
        startLocator: fromSelectionLocator ?? pageRange?.startLoc ?? currentFirstLoc,
        ...(fromSelectionLocator === undefined && pageRange !== null
          ? { pageEndOffset: pageRange.endOffset }
          : {}),
        preferContaining: fromSelectionLocator !== undefined,
        ...(sess ? { sharedSession: sess } : {}),
        ...(sess ? { chapterTitle: currentChapterTitle || sess.meta.title } : {}),
      });
    },
    [session, readAloud, bookId, pageIndex, currentFirstLoc, currentChapterTitle],
  );

  useEffect(() => {
    return setReaderShortcutActions({
      toggleBookmark: handleToggleBookmark,
      toggleReadAloud: () => {
        if (raActive && raBookId === bookId) readAloud.stop();
        else handleStartReadAloud();
      },
      togglePlayPause: () => {
        if (raActive && raBookId === bookId) readAloud.togglePlayPause();
        else handleStartReadAloud();
      },
      adjustSpeed: (delta) => {
        if (raActive && raBookId === bookId) {
          readAloud.setRate(useReadAloudStore.getState().rate + delta);
        }
      },
    });
  }, [handleToggleBookmark, handleStartReadAloud, raActive, raBookId, bookId, readAloud]);

  const handleSheetClose = useCallback((coveredHalf: boolean) => {
    useRouteStore.getState().closeSheetWithRefresh(coveredHalf);
  }, []);

  const handleCopySelection = useCallback(async (): Promise<void> => {
    if (!selectionState || copyingSelectionRef.current) return;
    copyingSelectionRef.current = true;
    setCopyingSelection(true);
    const textToCopy = selectionState.text;
    try {
      const result = await copyTextWithFallback(
        textToCopy,
        typeof document !== 'undefined' ? document : null,
      );
      if (!mountedRef.current) return;
      if (result.ok) {
        frameManagerRef.current?.getActive()?.frameDoc.getSelection()?.removeAllRanges();
        setSelectionState(null);
        useRouteStore.getState().showNotice(t('copiedToClipboard'));
      } else {
        const reasonMsg =
          result.reason === 'denied' ? t('copyFailedDenied') : t('copyFailedUnavailable');
        useRouteStore.getState().showNotice(reasonMsg);
      }
    } finally {
      copyingSelectionRef.current = false;
      if (mountedRef.current) {
        setCopyingSelection(false);
      }
    }
  }, [selectionState, t]);

  const pagesLeft = Math.max(0, pageCount - pageIndex - 1);
  const cycleCaptionMode = (): void => {
    const order: readonly BarePageCaptionMode[] = ['pages-left', 'percent', 'hidden'];
    const idx = order.indexOf(settings.captionMode);
    const next = order[(idx + 1) % order.length] ?? 'pages-left';
    void updateSettings({ captionMode: next });
  };

  const captionText =
    settings.captionMode === 'hidden'
      ? ''
      : settings.captionMode === 'percent'
        ? `${Math.round(currentFraction * 100)}%`
        : pagesLeft === 0
          ? t('lastPageOfChapter')
          : pagesLeft === 1
            ? t('onePageLeftInChapter')
            : t('pagesLeftInChapter', { n: pagesLeft });

  if (errorMsg) {
    return (
      <main className="mb-reader">
        <section className="mb-empty-state">
          <p className="mb-empty-desc">{errorMsg}</p>
          <button
            type="button"
            className="mb-primary-btn"
            onClick={() => useRouteStore.getState().openLibrary()}
          >
            {t('backToLibrary')}
          </button>
        </section>
      </main>
    );
  }

  return (
    <main className="mb-reader" data-testid="reader-screen">
      <div ref={stageRef} className="mb-reader-stage" data-testid="reader-stage" />

      {!chromeOpen &&
        !(raActive && raBookId === bookId && useRouteStore.getState().readAloudBarOpen) &&
        !finishedScreen && (
          <button
            type="button"
            className="mb-page-caption"
            style={{ right: `${rightMarginPx}px` }}
            aria-label={t('readingProgressCaption')}
            onClick={cycleCaptionMode}
          >
            {captionText}
          </button>
        )}

      {finishedScreen && (
        <section className="mb-image-viewer" aria-label={t('finishedBook')}>
          <h2 className="mb-library-title" style={{ marginBottom: 16 }}>
            {t('finishedBook')}
          </h2>
          <button
            type="button"
            className="mb-primary-btn"
            onClick={() => useRouteStore.getState().openLibrary()}
          >
            {t('backToLibrary')}
          </button>
        </section>
      )}

      {selectionState && (
        <div
          className="mb-selection-bar"
          role="toolbar"
          aria-label={t('textSelectionActions')}
          data-testid="reader-selection-bar"
        >
          <button
            type="button"
            className="mb-icon-btn"
            disabled={copyingSelection}
            aria-busy={copyingSelection || undefined}
            onClick={() => void handleCopySelection()}
            data-testid="reader-selection-copy-btn"
          >
            {t('copy')}
          </button>
          <button
            type="button"
            className="mb-icon-btn"
            onClick={() => {
              const target = selectionState.locator;
              frameManagerRef.current?.getActive()?.frameDoc.getSelection()?.removeAllRanges();
              setSelectionState(null);
              handleStartReadAloud(target);
            }}
            data-testid="reader-selection-read-btn"
          >
            {t('readFromHere')}
          </button>
        </div>
      )}

      <Chrome
        open={chromeOpen}
        isEink={isEink}
        bookTitle={session?.meta.title ?? ''}
        chapterTitle={currentChapterTitle}
        fraction={currentFraction}
        isBookmarked={Boolean(currentBookmark)}
        backJumpLabel={backJump?.label ?? null}
        onBackToLibrary={() => useRouteStore.getState().openLibrary()}
        onManualRefresh={() => {
          void refreshController.runTurn({
            isEink: true,
            cadence: settings.fullRefreshEvery,
            userPressedRefresh: true,
            swap: () => {},
          });
        }}
        onToggleBookmark={handleToggleBookmark}
        onStartReadAloud={() => handleStartReadAloud()}
        onScrubFraction={(targetFrac) => {
          if (!session) return;
          setBackJump({ locator: flushPendingAnchor(), label: `${Math.round(currentFraction * 100)}%` });
          void refreshController.runTurn({
            isEink,
            cadence: settings.fullRefreshEvery,
            swap: async () => {
              const dest = await resolveLocatorForFraction(session, targetFrac);
              await loadAndShowUnit(session, dest.section, {
                targetOffset: dest.offset,
                notifySpeechFollow: true,
              });
            },
          });
        }}
        onPreviewChapterForFraction={(frac) => {
          if (!session) return '';
          const { section } = sectionShareForFraction(session.spine, frac);
          return (
            session.spine.find((s) => s.index === section)?.title ??
            session.meta.title
          );
        }}
        onStepChapter={(delta) => {
          if (!session) return;
          const linear = session.spine.filter((s) => s.linear);
          const curSection = navCursorRef.current.inFlight
            ? navCursorRef.current.sectionIndex
            : frameManagerRef.current?.getActive()?.sectionDoc.index ?? sectionIndex;
          const curPos = linear.findIndex((s) => s.index === curSection);
          const target = linear[Math.max(0, Math.min(linear.length - 1, curPos + delta))];
          if (target) {
            void refreshController.runTurn({
              isEink,
              cadence: settings.fullRefreshEvery,
              swap: async () => {
                await loadAndShowUnit(session, target.index, {
                  targetOffset: 0,
                  notifySpeechFollow: true,
                });
              },
            });
          }
        }}
        onReturnBackJump={() => {
          if (!session || !backJump) return;
          const target = backJump.locator;
          setBackJump(null);
          void refreshController.runTurn({
            isEink,
            cadence: settings.fullRefreshEvery,
            swap: async () => {
              await loadAndShowUnit(session, target.section, {
                targetOffset: target.offset,
                notifySpeechFollow: true,
              });
            },
          });
        }}
      />

      <ReadAloudBar controller={readAloud} isEink={isEink} bookId={bookId} />

      <AppearanceSheet
        open={activeSheet === 'appearance'}
        onClose={handleSheetClose}
      />

      <ContentsSheet
        open={activeSheet === 'contents'}
        session={session}
        currentSection={sectionIndex}
        bookmarks={bookmarks}
        onSelectLocator={(loc, matchLen) => {
          if (!session) return;
          const coveredHalf = measureOpenSheetCoveredHalf();
          setBackJump({ locator: flushPendingAnchor(), label: `p. ${pageIndex + 1}` });
          if (matchLen && matchLen > 0) {
            setSearchHighlight({
              section: loc.section,
              start: loc.offset,
              end: loc.offset + matchLen,
            });
          } else {
            setSearchHighlight(null);
          }
          void refreshController.runTurn({
            isEink,
            cadence: settings.fullRefreshEvery,
            closedSheetCoveredHalfScreen: coveredHalf,
            swap: async () => {
              useRouteStore.getState().closeSheet();
              useRouteStore.getState().setChromeOpen(false);
              await loadAndShowUnit(session, loc.section, {
                targetOffset: loc.offset,
                notifySpeechFollow: true,
              });
            },
          });
        }}
        onRemoveBookmark={(id) => {
          void host.state.removeBookmark(bookId, id).then(async () => {
            setBookmarks(await host.state.listBookmarks(bookId));
          });
        }}
        onClose={handleSheetClose}
      />

      <VoiceSheet
        open={activeSheet === 'voice'}
        controller={readAloud}
        onCloseSheet={handleSheetClose}
      />

      <SleepTimerSheet
        open={activeSheet === 'sleep'}
        controller={readAloud}
        onCloseSheet={handleSheetClose}
      />

      {imagePreviewUrl && (
        <section
          className="mb-image-viewer"
          role="dialog"
          aria-label={imagePreviewAlt || 'Image preview'}
          onClick={() => useRouteStore.getState().closeImagePreview()}
        >
          <img src={imagePreviewUrl} alt={imagePreviewAlt} />
        </section>
      )}
    </main>
  );
}
