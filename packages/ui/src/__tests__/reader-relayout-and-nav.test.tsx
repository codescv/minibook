import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BookSession, SectionDoc } from '@minibook/core';
import {
  createMockPlatformHost,
  createMockSpeechPlayer,
  mountMiniBookApp,
  useRouteStore,
} from '../index';
import { useSettingsStore } from '../host/HostContext';
import { SectionFrameManager } from '../reader/SectionFrame';

interface ControlledResizeObserverHarness {
  readonly observed: Element[];
  trigger(target?: Element): void;
  restore(): void;
}

function installControlledResizeObserver(): ControlledResizeObserverHarness {
  const OriginalRO = globalThis.ResizeObserver;
  const entries: Array<{ cb: ResizeObserverCallback; targets: Set<Element>; inst: ResizeObserver }> = [];
  const observed: Element[] = [];

  globalThis.ResizeObserver = class ControlledResizeObserver implements ResizeObserver {
    private readonly record: { cb: ResizeObserverCallback; targets: Set<Element>; inst: ResizeObserver };

    constructor(cb: ResizeObserverCallback) {
      this.record = { cb, targets: new Set<Element>(), inst: this };
      entries.push(this.record);
    }

    observe(target: Element): void {
      this.record.targets.add(target);
      observed.push(target);
    }

    unobserve(target: Element): void {
      this.record.targets.delete(target);
    }

    disconnect(): void {
      this.record.targets.clear();
    }
  };

  return {
    observed,
    trigger(target?: Element): void {
      for (const entry of [...entries]) {
        const matched = target
          ? entry.targets.has(target)
            ? [target]
            : []
          : [...entry.targets];
        if (matched.length === 0) continue;
        const roEntries = matched.map(
          (el) =>
            ({
              target: el,
              contentRect: el.getBoundingClientRect(),
              borderBoxSize: [],
              contentBoxSize: [],
              devicePixelContentBoxSize: [],
            }) as unknown as ResizeObserverEntry,
        );
        entry.cb(roEntries, entry.inst);
      }
    },
    restore(): void {
      globalThis.ResizeObserver = OriginalRO;
    },
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setElementSize(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => height });
}

function wrapSessionMethods(
  sess: BookSession,
  overrides: Partial<Pick<BookSession, 'loadSection' | 'loadSectionUnits'>>,
): BookSession {
  const proxy = Object.create(sess) as BookSession;
  if (overrides.loadSection) {
    proxy.loadSection = overrides.loadSection;
  }
  if (overrides.loadSectionUnits) {
    proxy.loadSectionUnits = overrides.loadSectionUnits;
  }
  return proxy;
}

describe('ReaderScreen relayout & chapter navigation concurrency regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    useSettingsStore.getState().reset();
    useRouteStore.getState().openLibrary();
  });

  it('observes reader-stage ResizeObserver and wires onContentRelayout immediately on fresh book open without touching Appearance settings', async () => {
    const roHarness = installControlledResizeObserver();
    const updateActiveSpy = vi.spyOn(SectionFrameManager.prototype, 'updateActiveStylesAndLayout');
    const origInnerW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const origInnerH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 393 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 852 });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({ initialSettings: { einkMode: 'off' } });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    try {
      act(() => {
        useRouteStore.getState().openBook('b_dickens');
      });

      const stage = await screen.findByTestId('reader-stage');

      // Wait for initial async book open & iframe render without ever opening Appearance settings
      await waitFor(() => {
        const activeFrame = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(activeFrame?.contentDocument?.body?.textContent).toContain('best of times');
      });

      // ResizeObserver MUST already be observing `[data-testid="reader-stage"]` on fresh open
      expect(roHarness.observed).toContain(stage);
      // Fresh open must not have run redundant settings-driven relayout
      expect(updateActiveSpy).toHaveBeenCalledTimes(0);

      const activeFrame = container.querySelector<HTMLIFrameElement>(
        'iframe.mb-reader-frame[data-frame-role="active"]',
      )!;
      expect(activeFrame.style.width).toBe('392px');

      // 1. Stage resize / rotation (393x852 -> 852x393 landscape) immediately reflows iframe width & pagination
      setElementSize(stage, 852, 393);
      act(() => {
        roHarness.trigger(stage);
      });

      expect(updateActiveSpy).toHaveBeenCalledTimes(1);
      expect(activeFrame.style.width).toBe('852px');
      expect(activeFrame.style.height).toBe('393px');

      // Duplicate ResizeObserver firing with unchanged dimensions is a clean no-op
      act(() => {
        roHarness.trigger(stage);
      });
      expect(updateActiveSpy).toHaveBeenCalledTimes(1);

      // 2. Late image `load` event on fresh open fires `onContentRelayout` -> live `applyRelayout`
      const origCompleteDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete');
      Object.defineProperty(HTMLImageElement.prototype, 'complete', {
        configurable: true,
        get: () => false,
      });

      const container2 = document.createElement('div');
      document.body.appendChild(container2);
      const host2 = createMockPlatformHost({ initialSettings: { einkMode: 'off' } });
      const mounted2 = mountMiniBookApp(container2, host2, createMockSpeechPlayer());
      try {
        updateActiveSpy.mockClear();
        act(() => {
          useRouteStore.getState().openBook('b_dickens');
        });
        await waitFor(() => {
          const f = container2.querySelector<HTMLIFrameElement>(
            'iframe.mb-reader-frame[data-frame-role="active"]',
          );
          expect(f?.contentDocument?.body?.textContent).toContain('best of times');
        });
        expect(updateActiveSpy).toHaveBeenCalledTimes(0);

        const freshFrame = container2.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        )!;
        const freshImg = freshFrame.contentDocument!.querySelector('img')!;
        expect(freshImg).not.toBeNull();

        act(() => {
          freshImg.dispatchEvent(new Event('load'));
        });

        await waitFor(
          () => {
            expect(updateActiveSpy).toHaveBeenCalledTimes(1);
          },
          { timeout: 1000 },
        );
      } finally {
        if (origCompleteDesc) {
          Object.defineProperty(HTMLImageElement.prototype, 'complete', origCompleteDesc);
        } else {
          delete (HTMLImageElement.prototype as unknown as Record<string, unknown>).complete;
        }
        mounted2.unmount();
        container2.remove();
      }
    } finally {
      if (origInnerW) Object.defineProperty(window, 'innerWidth', origInnerW);
      if (origInnerH) Object.defineProperty(window, 'innerHeight', origInnerH);
      roHarness.restore();
      mounted.unmount();
      container.remove();
    }
  });

  it('prevents out-of-order slow chapter loads from overwriting a newer TOC navigation target', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({ initialSettings: { einkMode: 'off' } });
    const origOpen = host.openMockSession.bind(host);

    const deferredCh1 = createDeferred<SectionDoc>();
    let ch1RealDoc: SectionDoc | null = null;
    let ch1Intercepted = false;

    host.openMockSession = async (bookId) => {
      const sess = await origOpen(bookId);
      const origLoadSection = sess.loadSection.bind(sess);
      const origLoadUnits = sess.loadSectionUnits?.bind(sess);

      return wrapSessionMethods(sess, {
        loadSection: (sectionIndex, unitIndex) => {
          if (sectionIndex === 1 && !ch1Intercepted) {
            ch1Intercepted = true;
            void origLoadSection(sectionIndex, unitIndex).then((doc) => {
              ch1RealDoc = doc;
            });
            return deferredCh1.promise;
          }
          return origLoadSection(sectionIndex, unitIndex);
        },
        ...(origLoadUnits
          ? {
              loadSectionUnits: async (sectionIndex) => {
                if (sectionIndex === 1 && !ch1Intercepted) {
                  ch1Intercepted = true;
                  const units = await origLoadUnits(sectionIndex);
                  ch1RealDoc = units[0]!;
                  const resolvedDoc = await deferredCh1.promise;
                  return [resolvedDoc];
                }
                return origLoadUnits(sectionIndex);
              },
            }
          : {}),
      });
    };

    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());
    try {
      act(() => {
        useRouteStore.getState().openBook('b_dickens');
      });

      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('I. The Period');
      });

      // Open Contents sheet and tap Chapter II (slow, intercepted)
      act(() => {
        useRouteStore.getState().setChromeOpen(true);
        useRouteStore.getState().openSheet('contents');
      });
      fireEvent.click(await screen.findByRole('button', { name: /II\. The Mail/i }));

      await waitFor(() => {
        expect(ch1Intercepted).toBe(true);
        expect(ch1RealDoc).not.toBeNull();
      });

      // Immediately jump to Chapter III (fast) before Chapter II resolves
      act(() => {
        useRouteStore.getState().setChromeOpen(true);
        useRouteStore.getState().openSheet('contents');
      });
      fireEvent.click(await screen.findByRole('button', { name: /III\. The Night Shadows/i }));

      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('III. The Night Shadows');
      });

      // Now resolve the slower earlier Chapter II load — it MUST be discarded by loadSeqRef!
      await act(async () => {
        deferredCh1.resolve(ch1RealDoc!);
        await new Promise((r) => setTimeout(r, 30));
      });

      const finalActive = container.querySelector<HTMLIFrameElement>(
        'iframe.mb-reader-frame[data-frame-role="active"]',
      )!;
      expect(finalActive.contentDocument?.body?.textContent).toContain('III. The Night Shadows');
      expect(finalActive.contentDocument?.body?.textContent).not.toContain('II. The Mail');
    } finally {
      mounted.unmount();
      container.remove();
    }
  });

  it('advances Ch 0 -> Ch 1 -> Ch 2 on rapid double chapter turns (both synchronous and during in-flight cold loadSection)', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({ initialSettings: { einkMode: 'off' } });
    const origOpen = host.openMockSession.bind(host);

    const ch1Deferred = createDeferred<SectionDoc>();
    let ch1LoadedDoc: SectionDoc | null = null;
    let ch1LoadCalls = 0;

    host.openMockSession = async (bookId) => {
      const sess = await origOpen(bookId);
      const origLoadSection = sess.loadSection.bind(sess);
      const origLoadUnits = sess.loadSectionUnits?.bind(sess);
      return wrapSessionMethods(sess, {
        loadSection: (sectionIndex, unitIndex) => {
          if (sectionIndex === 1) {
            ch1LoadCalls += 1;
            void origLoadSection(sectionIndex, unitIndex).then((doc) => {
              ch1LoadedDoc = doc;
            });
            return ch1Deferred.promise;
          }
          return origLoadSection(sectionIndex, unitIndex);
        },
        ...(origLoadUnits
          ? {
              loadSectionUnits: async (sectionIndex) => {
                if (sectionIndex === 1) {
                  ch1LoadCalls += 1;
                  const units = await origLoadUnits(sectionIndex);
                  ch1LoadedDoc = units[0]!;
                  const resolved = await ch1Deferred.promise;
                  return [resolved];
                }
                return origLoadUnits(sectionIndex);
              },
            }
          : {}),
      });
    };

    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());
    try {
      act(() => {
        useRouteStore.getState().openBook('b_dickens');
      });

      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('I. The Period');
      });

      // Because jsdom layout reports 0 rects for #mb-end, each mock chapter has 1 page (`S === 1`).
      // Pressing ArrowRight twice synchronously from Ch 0 (before pre-render finishes AND while Ch 1
      // cold `loadSection` is still pending) MUST advance Ch 0 -> Ch 1 -> Ch 2 without stalling on Ch 1!
      act(() => {
        fireEvent.keyDown(document.body, { key: 'ArrowRight' });
        fireEvent.keyDown(document.body, { key: 'ArrowRight' });
      });

      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('III. The Night Shadows');
      });

      // Even after the slow Ch 1 cold load later resolves, active chapter stays on Ch 2 (`III. The Night Shadows`)!
      await waitFor(() => {
        expect(ch1LoadCalls).toBeGreaterThanOrEqual(1);
        expect(ch1LoadedDoc).not.toBeNull();
      });
      await act(async () => {
        ch1Deferred.resolve(ch1LoadedDoc!);
        await new Promise((r) => setTimeout(r, 30));
      });

      const activeAfterCh1Resolves = container.querySelector<HTMLIFrameElement>(
        'iframe.mb-reader-frame[data-frame-role="active"]',
      )!;
      expect(activeAfterCh1Resolves.contentDocument?.body?.textContent).toContain(
        'III. The Night Shadows',
      );
      expect(activeAfterCh1Resolves.contentDocument?.body?.textContent).not.toContain(
        'II. The Mail',
      );

      // Now verify rapid reverse chapter double-turn: Ch 2 -> Ch 1 -> Ch 0 even with a fresh slow Ch 1 load
      act(() => {
        fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
        fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
      });

      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('I. The Period');
      });
    } finally {
      mounted.unmount();
      container.remove();
    }
  });

  it('preserves v0.2.12 rapid touch swipe handoff without stalling or dropping turns across chapter boundary', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({ initialSettings: { einkMode: 'off' } });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    try {
      act(() => {
        useRouteStore.getState().openBook('b_dickens');
      });

      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('I. The Period');
      });

      // Wait for prewarmed `next` neighbor frame to exist so edge-commit swipe path is exercised
      await waitFor(
        () => {
          const nextFrame = container.querySelector<HTMLIFrameElement>(
            'iframe.mb-reader-frame[data-frame-role="next"]',
          );
          expect(nextFrame?.contentDocument?.body?.textContent).toContain('II. The Mail');
        },
        { timeout: 1500 },
      );

      const activeFrame = container.querySelector<HTMLIFrameElement>(
        'iframe.mb-reader-frame[data-frame-role="active"]',
      )!;
      const fDoc = activeFrame.contentDocument!;

      // Dispatch a fast left swipe (`-90px`) across the active frame to commit chapter edge
      const PointerEv =
        typeof PointerEvent !== 'undefined' ? PointerEvent : (MouseEvent as unknown as typeof PointerEvent);
      act(() => {
        fDoc.dispatchEvent(
          new PointerEv('pointerdown', {
            bubbles: true,
            clientX: 280,
            clientY: 400,
          }),
        );
        fDoc.dispatchEvent(
          new PointerEv('pointermove', {
            bubbles: true,
            clientX: 190,
            clientY: 400,
          }),
        );
        fDoc.dispatchEvent(
          new PointerEv('pointerup', {
            bubbles: true,
            clientX: 190,
            clientY: 400,
          }),
        );
      });

      // Immediately interrupt the in-flight edge-commit transition with a new pointerdown on stage
      // (exercises SectionFrameManager.settlePendingEdgeCommit + synchronous handoff)
      const stage = screen.getByTestId('reader-stage');
      act(() => {
        stage.dispatchEvent(
          new PointerEv('pointerdown', {
            bubbles: true,
            clientX: 280,
            clientY: 400,
          }),
        );
      });

      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('II. The Mail');
      });
    } finally {
      mounted.unmount();
      container.remove();
    }
  });

  it('flushes pending debounced savePosition on unmount and pagehide instead of dropping it', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({ initialSettings: { einkMode: 'off' } });
    const saved: Array<{ bookId: string; section: number; offset: number }> = [];
    const origSave = host.state.savePosition.bind(host.state);
    host.state.savePosition = async (bookId, pos) => {
      saved.push({ bookId, section: pos.section, offset: pos.offset });
      return origSave(bookId, pos);
    };

    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());
    try {
      act(() => {
        useRouteStore.getState().openBook('b_dickens');
      });
      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('I. The Period');
      });

      // Turn to Chapter II, then immediately navigate back to Library BEFORE the 450ms debounce fires!
      saved.length = 0;
      act(() => {
        fireEvent.keyDown(document.body, { key: 'ArrowRight' });
      });
      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('II. The Mail');
      });
      // Navigating back to Library (< 450ms debounce) flushes section 1 immediately!
      act(() => {
        useRouteStore.getState().openLibrary();
      });
      expect(saved.some((s) => s.bookId === 'b_dickens' && s.section === 1)).toBe(true);

      // Re-open book and verify pagehide flushes immediately before the 450ms timer expires
      saved.length = 0;
      act(() => {
        useRouteStore.getState().openBook('b_dickens');
      });
      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('II. The Mail');
      });
      saved.length = 0;
      act(() => {
        fireEvent.keyDown(document.body, { key: 'ArrowRight' });
      });
      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('III. The Night Shadows');
      });
      act(() => {
        window.dispatchEvent(new Event('pagehide'));
      });
      expect(saved.some((s) => s.bookId === 'b_dickens' && s.section === 2)).toBe(true);

      // Turn back to Chapter II and immediately unmount the whole app (< 450ms debounce) -> unmount cleanup flushes section 1!
      saved.length = 0;
      act(() => {
        fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
      });
      await waitFor(() => {
        const f = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(f?.contentDocument?.body?.textContent).toContain('II. The Mail');
      });
      act(() => {
        mounted.unmount();
      });
      expect(saved.some((s) => s.bookId === 'b_dickens' && s.section === 1)).toBe(true);
    } finally {
      mounted.unmount();
      container.remove();
    }
  });
});
