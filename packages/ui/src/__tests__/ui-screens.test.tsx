import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_APP_SETTINGS } from '@minibook/core';
import {
  computeKeyPolicyVolumePaging,
  copyTextWithFallback,
  createMockPlatformHost,
  createMockSpeechPlayer,
  formatKokoroVoiceLabel,
  mountMiniBookApp,
  normalizeAndDetectSectionLang,
  registerPageableHandler,
  resolveBookSansStack,
  resolveBookSerifStack,
  syncDocumentLang,
  useReadAloudStore,
  useRouteStore,
} from '../index';

describe('Screens, 11-Row Settings Capability Gating, Back Stack & KeyPolicy', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('mounts Library cover tiles, hides search when <= 1 screen, and shows search on large shelves', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost();
    const speech = createMockSpeechPlayer();
    const mounted = mountMiniBookApp(container, host, speech);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /A Tale of Two Cities/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByText('62%')).toBeInTheDocument();
    expect(screen.getByText('Finished ✓')).toBeInTheDocument();

    // Right-click opens Book info / Share or Download file / Mark as finished / Remove… sheet
    const tile = screen.getByRole('button', { name: /A Tale of Two Cities/i });
    fireEvent.contextMenu(tile);
    expect(await screen.findByRole('dialog', { name: /Book info/i })).toBeInTheDocument();
    expect(screen.getByTestId('book-info-share-btn')).toHaveTextContent(/Download file/i);
    expect(screen.getByText(/Mark as finished/i)).toBeInTheDocument();
    expect(screen.getByText(/Remove…/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('book-info-share-btn'));
    await waitFor(() => {
      expect(host.sharedBookIds).toEqual(['b_dickens']);
    });

    mounted.unmount();
    container.remove();

    // Large shelf (> 1 screen) reveals search box; in E-Ink mode PagedList paginates with Next ›
    const container2 = document.createElement('div');
    document.body.appendChild(container2);
    const largeHost = createMockPlatformHost({
      extraShelfBooks: 18,
      initialSettings: { einkMode: 'on' },
    });
    const mounted2 = mountMiniBookApp(container2, largeHost, speech);
    expect(await screen.findByRole('searchbox')).toBeInTheDocument();
    expect(screen.getByText(/1 \//)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next ›' }));
    expect(await screen.findByText(/2 \//)).toBeInTheDocument();
    mounted2.unmount();
    container2.remove();
  });

  it('keeps Settings focused on READING and ABOUT only (zero TTS rows in Settings) and gates rows by host capabilities and E-Ink mode', async () => {
    // 1. Desktop Normal Mode: 4 rows (READING: eink-mode, keep-screen-on; ABOUT: storage, version-licenses)
    const c1 = document.createElement('div');
    document.body.appendChild(c1);
    const desktopHost = createMockPlatformHost({
      platform: 'desktop',
      initialSettings: { einkMode: 'off' },
    });
    const m1 = mountMiniBookApp(c1, desktopHost, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    await waitFor(() => {
      expect(screen.getByTestId('settings-screen')).toBeInTheDocument();
    });

    const desktopRows = [...c1.querySelectorAll('[data-setting-row]')].map((el) =>
      el.getAttribute('data-setting-row'),
    );
    expect(desktopRows).toEqual([
      'ui-language',
      'eink-mode',
      'keep-screen-on',
      'storage',
      'agent-feedback',
      'version-licenses',
    ]);
    expect(c1.textContent).not.toContain('READ ALOUD');
    m1.unmount();
    c1.remove();

    // 2. Android E-Ink Mode: 7 rows (ui-language + volume keys + full refresh + text boldness shown; keep-screen-on hidden; zero TTS rows)
    const c2 = document.createElement('div');
    document.body.appendChild(c2);
    const androidEinkHost = createMockPlatformHost({
      platform: 'android',
      capabilities: { einkDetected: true, volumeKeyPaging: true },
      initialSettings: { einkMode: 'on' },
    });
    const m2 = mountMiniBookApp(c2, androidEinkHost, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    await waitFor(() => {
      expect(screen.getByTestId('settings-screen')).toBeInTheDocument();
    });

    const einkRows = [...c2.querySelectorAll('[data-setting-row]')].map((el) =>
      el.getAttribute('data-setting-row'),
    );
    expect(einkRows).toEqual([
      'ui-language',
      'eink-mode',
      'volume-keys',
      'full-refresh',
      'text-boldness',
      'storage',
      'agent-feedback',
      'app-update',
      'version-licenses',
    ]);

    // Distinct union of all settings rows across both modes is 10 (READING 6 + ABOUT 4)
    const allDistinctRows = new Set([...desktopRows, ...einkRows]);
    expect(allDistinctRows.size).toBe(10);

    // E-Ink toggles use 2px-bordered On/Off group (`role="group"`), zero switch sliders
    expect(c2.querySelectorAll('[role="switch"]')).toHaveLength(0);
    expect(c2.querySelectorAll('.mb-eink-toggle-group').length).toBeGreaterThanOrEqual(1);

    m2.unmount();
    c2.remove();
  });

  it('unwinds LIFO back stack via window.__minibookHandleBack accurately', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost();
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    await waitFor(() => {
      expect(window.__minibookHandleBack).toBeTypeOf('function');
    });

    // At root Library with no sheet -> returns false
    expect(window.__minibookHandleBack!()).toBe(false);

    act(() => {
      useRouteStore.getState().openBook('b_dickens');
      useRouteStore.getState().setChromeOpen(true);
      useRouteStore.getState().openSheet('appearance');
    });

    // 1st back closes Appearance sheet
    expect(window.__minibookHandleBack!()).toBe(true);
    expect(useRouteStore.getState().activeSheet).toBeNull();
    expect(useRouteStore.getState().chromeOpen).toBe(true);

    // 2nd back hides Reader chrome
    expect(window.__minibookHandleBack!()).toBe(true);
    expect(useRouteStore.getState().chromeOpen).toBe(false);
    expect(useRouteStore.getState().screen).toBe('reader');

    // 3rd back returns to Library
    expect(window.__minibookHandleBack!()).toBe(true);
    expect(useRouteStore.getState().screen).toBe('library');

    // 4th back at root returns false
    expect(window.__minibookHandleBack!()).toBe(false);

    mounted.unmount();
    container.remove();
  });

  it('computes keyPolicy.volumePaging accurately across layer stack, focus, and visibility (§9.5)', () => {
    const androidHost = createMockPlatformHost({
      platform: 'android',
      capabilities: { volumeKeyPaging: true, einkDetected: true },
    });
    const einkSettings = { ...DEFAULT_APP_SETTINGS, einkMode: 'on' as const, volumeKeyPaging: null };

    const unregisterScreen = registerPageableHandler({
      id: 'test-screen',
      layer: 'screen',
      nextPage: () => {},
      prevPage: () => {},
    });
    const unregisterSheet = registerPageableHandler({
      id: 'test-sheet',
      layer: 'sheet',
      nextPage: () => {},
      prevPage: () => {},
    });

    try {
      // Bare reader -> true
      expect(
        computeKeyPolicyVolumePaging(einkSettings, androidHost, {
          screen: 'reader',
          activeSheet: null,
          imagePreviewUrl: null,
          goToPercentOpen: false,
          textInputFocused: false,
          appVisible: true,
        }),
      ).toBe(true);

      // Contents / Voice / Settings-Voice PagedList sheets in E-Ink -> true
      expect(
        computeKeyPolicyVolumePaging(einkSettings, androidHost, {
          screen: 'reader',
          activeSheet: 'contents',
          imagePreviewUrl: null,
          goToPercentOpen: false,
          textInputFocused: false,
          appVisible: true,
        }),
      ).toBe(true);

      expect(
        computeKeyPolicyVolumePaging(einkSettings, androidHost, {
          screen: 'reader',
          activeSheet: 'voice',
          imagePreviewUrl: null,
          goToPercentOpen: false,
          textInputFocused: false,
          appVisible: true,
        }),
      ).toBe(true);

      // Non-list Appearance & Custom-Server sheets -> false!
      expect(
        computeKeyPolicyVolumePaging(einkSettings, androidHost, {
          screen: 'reader',
          activeSheet: 'appearance',
          imagePreviewUrl: null,
          goToPercentOpen: false,
          textInputFocused: false,
          appVisible: true,
        }),
      ).toBe(false);
    } finally {
      unregisterSheet();
      unregisterScreen();
    }
  });

  it('formats Kokoro voice labels accurately across locales (§7.2 & §8.2)', () => {
    expect(formatKokoroVoiceLabel('zf_018', 'zh-CN')).toBe('Kokoro · 女声 18（温柔叙事 ★）');
    expect(formatKokoroVoiceLabel('zf_018', 'en')).toBe('Kokoro · Female 18 · Warm ★');
    expect(formatKokoroVoiceLabel('zf_004', 'zh-CN')).toBe('Kokoro · 女声 04（清亮播音 ★）');
    expect(formatKokoroVoiceLabel('zf_028', 'zh-CN')).toBe('Kokoro · 女声 28（自然舒缓）');
    expect(formatKokoroVoiceLabel('zf_001', 'zh-CN')).toBe('Kokoro · 女声 01（标准）');
    expect(formatKokoroVoiceLabel('zf_001', 'en')).toBe('Kokoro · Female 01');
    expect(formatKokoroVoiceLabel('zm_010', 'zh-CN')).toBe('Kokoro · 男声 10（沉稳有声书 ★）');
    expect(formatKokoroVoiceLabel('zm_029', 'en')).toBe('Kokoro · Male 29 · Warm');
    expect(formatKokoroVoiceLabel('zf_002', 'zh-CN')).toBe('Kokoro · 女声 02');
    expect(formatKokoroVoiceLabel('zm_100', 'zh-CN')).toBe('Kokoro · 男声 100');
    expect(formatKokoroVoiceLabel('zm_009', 'en')).toBe('Kokoro · Male 09');
    expect(formatKokoroVoiceLabel('af_maple', 'en')).toBe('Kokoro · Maple (US)');
    expect(formatKokoroVoiceLabel('af_sol', 'zh-CN')).toBe('Kokoro · Sol (US)');
    expect(formatKokoroVoiceLabel('bf_vale', 'en')).toBe('Kokoro · Vale (UK)');
  });

  it('renders guided On-Device Kokoro tab inside Reader VoiceSheet, 2-tap Delete confirmation, and E-Ink stepped progress throttling (§7.2 & §8.2)', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'android',
      capabilities: { einkDetected: true, volumeKeyPaging: true },
      initialSettings: { einkMode: 'on' },
    });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    // Open Chinese book ('b_luxun') -> start Read Aloud -> tap Voice button in ReadAloudBar -> switch to On-Device tab
    act(() => {
      useRouteStore.getState().openBook('b_luxun');
    });
    await waitFor(() => {
      expect(container.querySelector('iframe.mb-reader-frame')).not.toBeNull();
    });
    act(() => {
      useRouteStore.getState().setChromeOpen(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Read aloud' }));
    const barVoiceBtn = await screen.findByTestId('tts-bar-voice-btn');
    fireEvent.click(barVoiceBtn);

    expect(await screen.findByTestId('tts-guide-system')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'On-Device' }));

    expect(await screen.findByTestId('tts-guide-on-device')).toBeInTheDocument();
    expect(await screen.findByTestId('kokoro-download-btn')).toBeInTheDocument();
    expect(screen.getByTestId('kokoro-status-text').textContent).toMatch(/126 MB · 9 voices/i);

    // E-Ink progress throttling: 100 progress events from 1% to 100% over 10 s -> <= 20 DOM text updates (>= 5% step AND >= 3s interval)
    vi.useFakeTimers();
    try {
      const total = 100_000_000;
      const seenStatusTexts: string[] = [];
      let lastText = '';

      for (let i = 1; i <= 100; i++) {
        vi.advanceTimersByTime(100); // 100ms per event -> 10s total
        act(() => {
          host.setModelStatus({
            state: 'downloading',
            bytesDone: i * 1_000_000,
            bytesTotal: total,
            source: 'hf-mirror.com',
          });
        });
        const curText = screen.getByTestId('kokoro-status-text').textContent ?? '';
        if (curText !== lastText) {
          seenStatusTexts.push(curText);
          lastText = curText;
        }
      }

      expect(seenStatusTexts.length).toBeGreaterThanOrEqual(2);
      expect(seenStatusTexts.length).toBeLessThanOrEqual(20);
      expect(seenStatusTexts[0]).toContain('[ 0% ]');
      expect(seenStatusTexts.some((s) => s.includes('[ 30% ]'))).toBe(true);

      // Transition to paused -> verifying -> error -> ready
      act(() => {
        host.setModelStatus({
          state: 'paused',
          bytesDone: 45_000_000,
          bytesTotal: total,
        });
      });
      expect(screen.getByTestId('kokoro-resume-btn')).toBeInTheDocument();

      act(() => {
        host.setModelStatus({ state: 'verifying' });
      });
      expect(screen.getByTestId('kokoro-status-text').textContent).toBe('Checking…');
      expect(screen.getByTestId('kokoro-progress-track')).toBeInTheDocument();

      act(() => {
        host.setModelStatus({
          state: 'error',
          error: { code: 'speech-unavailable', message: 'sha256 integrity mismatch' },
        });
      });
      expect(screen.getByTestId('kokoro-status-text').textContent).toMatch(/Model file is damaged/i);
      expect(screen.getByTestId('kokoro-retry-btn').textContent).toBe('Try again');

      act(() => {
        host.setModelStatus({
          state: 'ready',
          bytesDone: total,
          installedBytes: total,
          installedVoices: ['zf_001', 'zm_010', 'af_maple', 'af_sol', 'bf_vale'],
          rtf: 0.25,
        });
      });
      expect(screen.getByTestId('kokoro-status-text').textContent).toMatch(/Ready · 95 MB/i);

      // 2-tap Delete confirmation: 1st tap shows 'Delete?'; after 4s without 2nd tap it resets to 'Delete'
      const delBtn = screen.getByTestId('kokoro-delete-btn');
      expect(delBtn.textContent).toBe('Delete');
      fireEvent.click(delBtn);
      expect(delBtn.textContent).toBe('Delete?');

      act(() => {
        vi.advanceTimersByTime(4100);
      });
      expect(delBtn.textContent).toBe('Delete');

      // 2nd tap within 4s deletes the model and returns state to 'absent'
      fireEvent.click(delBtn);
      expect(delBtn.textContent).toBe('Delete?');
      await act(async () => {
        fireEvent.click(delBtn);
      });
      expect(host.getModelStatus().state).toBe('absent');
    } finally {
      vi.useRealTimers();
    }

    mounted.unmount();
    container.remove();
  });

  it('[v0.2.3] supports guided 3-tab VoiceSheet (System / On-Device / Server: LAN GPU, OpenAI API, Edge Online) with descriptive placeholders and immediate Save & Use activation', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'desktop',
      initialSettings: { einkMode: 'off' },
    });
    const speech = createMockSpeechPlayer();
    const mounted = mountMiniBookApp(container, host, speech);

    // Open Chinese book ('b_luxun') -> start Read Aloud -> open VoiceSheet via ReadAloudBar `Voice` button
    act(() => {
      useRouteStore.getState().openBook('b_luxun');
    });
    await waitFor(() => {
      expect(container.querySelector('iframe.mb-reader-frame')).not.toBeNull();
    });
    act(() => {
      useRouteStore.getState().setChromeOpen(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Read aloud' }));
    fireEvent.click(await screen.findByTestId('tts-bar-voice-btn'));

    // 1. On-Device tab: guide card + Download -> Kokoro voices appear and `Use` activates zf_001!
    fireEvent.click(screen.getByRole('tab', { name: 'On-Device' }));
    expect(screen.getByTestId('tts-guide-on-device')).toHaveTextContent(/Kokoro-82M/i);
    expect(screen.getByLabelText('Custom mirror').getAttribute('placeholder')).toMatch(
      /https:\/\/hf-mirror\.com/i,
    );
    fireEvent.click(screen.getByTestId('kokoro-download-btn'));
    await waitFor(() => {
      expect(screen.getByText(/Kokoro · Female 18 · Warm ★/i)).toBeInTheDocument();
      expect(screen.getByText(/Kokoro · Female 01/i)).toBeInTheDocument();
    });
    const useButtons = screen.getAllByRole('button', { name: 'Use' });
    fireEvent.click(useButtons[0]!);
    expect(useReadAloudStore.getState().voice).toEqual({ kind: 'kokoro', voiceId: 'zf_018' });

    // [P2-2] Fetching an extra voice (`state: 'downloading'` while `installedVoices` is non-empty) keeps voice rows mounted with zero jump!
    act(() => {
      host.setModelStatus({
        state: 'downloading',
        bytesDone: 50_000,
        bytesTotal: 100_000,
        installedBytes: 129_967_797,
        installedVoices: ['zf_001'],
        source: 'hf-mirror.com',
      });
    });
    expect(screen.getByText(/Kokoro · Female 01/i)).toBeInTheDocument();
    act(() => {
      host.setModelStatus({
        state: 'ready',
        bytesDone: 100_000,
        bytesTotal: 100_000,
        installedBytes: 129_967_797,
        installedVoices: ['zf_001', 'zm_010'],
      });
    });

    // 2. Server tab -> LAN GPU (Qwen/MLX): descriptive placeholders on every field + Test + Save & Use activates qwen immediately!
    fireEvent.click(screen.getByRole('tab', { name: 'Server' }));
    expect(screen.getByTestId('tts-guide-server')).toBeInTheDocument();
    expect(screen.getByTestId('qwen-mac-script-hint')).toHaveTextContent(
      /scripts\/mac-gpu-tts-server\.sh/i,
    );
    expect(screen.getByTestId('qwen-url-input').getAttribute('placeholder')).toMatch(
      /http:\/\/192\.168\.1\.10:8000/i,
    );
    expect(screen.getByTestId('qwen-model-input').getAttribute('placeholder')).toMatch(
      /Qwen3-TTS/i,
    );
    expect(screen.getByTestId('qwen-voice-input').getAttribute('placeholder')).toMatch(/Vivian/i);
    expect(screen.getByTestId('qwen-instruct-input').getAttribute('placeholder')).toMatch(
      /Optional:/i,
    );

    // Expand advanced voice clone fields -> verify descriptive placeholders on Ref Audio & Ref Text too!
    fireEvent.click(screen.getByTestId('qwen-clone-toggle'));
    expect(screen.getByTestId('qwen-ref-audio-input').getAttribute('placeholder')).toMatch(
      /cloning/i,
    );
    expect(screen.getByTestId('qwen-ref-text-input').getAttribute('placeholder')).toMatch(
      /transcript/i,
    );

    // Cycle preset stepper -> switches to 1.7B preset
    fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
    expect(screen.getByDisplayValue(/Qwen3-TTS-12Hz-1\.7B/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('qwen-test-btn'));
    expect(screen.getByTestId('qwen-test-btn')).toBeDisabled();
    expect(screen.getByTestId('qwen-test-btn')).toHaveClass('mb-secondary-btn');
    expect(screen.getByTestId('qwen-test-status')).toHaveTextContent(/Testing/i);
    await waitFor(() => {
      expect(screen.getByTestId('qwen-test-status')).toHaveTextContent(/OK ·/i);
    });
    expect(screen.getByTestId('qwen-test-btn')).not.toBeDisabled();

    fireEvent.change(screen.getByTestId('qwen-url-input'), {
      target: { value: 'http://192.168.1.20:8000' },
    });
    fireEvent.click(screen.getByTestId('qwen-save-btn'));
    await waitFor(() => {
      expect(useReadAloudStore.getState().voice?.kind).toBe('qwen');
      expect(useReadAloudStore.getState().voice?.voiceId).toBe('Vivian');
    });
    expect(screen.getByTestId('qwen-clear-btn')).toHaveClass('mb-danger-text', 'mb-danger-btn');

    // 3. Server tab -> OpenAI API sub-tab: descriptive placeholders + Save & Use activates openai immediately!
    fireEvent.click(screen.getByRole('tab', { name: 'OpenAI API' }));
    expect(screen.getByTestId('openai-url-input').getAttribute('placeholder')).toMatch(
      /https:\/\/api\.openai\.com/i,
    );
    expect(screen.getByTestId('openai-model-input').getAttribute('placeholder')).toMatch(/tts-1/i);
    expect(screen.getByTestId('openai-voice-input').getAttribute('placeholder')).toMatch(/alloy/i);
    expect(screen.getByTestId('openai-key-input').getAttribute('placeholder')).toMatch(/sk-/i);

    fireEvent.change(screen.getByTestId('openai-url-input'), {
      target: { value: 'http://127.0.0.1:9090' },
    });
    fireEvent.change(screen.getByTestId('openai-voice-input'), {
      target: { value: 'nova' },
    });
    fireEvent.click(screen.getByTestId('openai-save-btn'));
    await waitFor(() => {
      expect(useReadAloudStore.getState().voice).toEqual({
        kind: 'openai',
        voiceId: 'nova',
        model: 'tts-1',
      });
    });
    expect(screen.getByTestId('openai-clear-btn')).toHaveClass('mb-danger-text', 'mb-danger-btn');

    mounted.unmount();
    container.remove();
  });

  it('[v0.2.3] resolves language-aware CJK font stacks (PingFang SC before serif, zero Japanese Hiragino leak on zh) and auto-detects section lang', () => {
    const zhSerif = resolveBookSerifStack('zh-CN');
    expect(zhSerif.indexOf('"PingFang SC"')).toBeGreaterThan(0);
    expect(zhSerif.indexOf('"PingFang SC"')).toBeLessThan(zhSerif.lastIndexOf('serif'));
    expect(zhSerif).not.toContain('Hiragino Mincho');
    expect(zhSerif).not.toContain('Noto Serif CJK JP');

    const jaSerif = resolveBookSerifStack('ja-JP');
    expect(jaSerif.indexOf('"Hiragino Mincho ProN"')).toBeGreaterThan(0);
    expect(jaSerif.indexOf('"Hiragino Mincho ProN"')).toBeLessThan(
      jaSerif.indexOf('"PingFang SC"'),
    );

    const hantSerif = resolveBookSerifStack('zh-TW');
    expect(hantSerif.indexOf('"Songti TC"')).toBeGreaterThan(0);
    expect(hantSerif.indexOf('"PingFang TC"')).toBeLessThan(hantSerif.indexOf('"PingFang SC"'));

    const zhSans = resolveBookSansStack('zh-Hans');
    expect(zhSans.indexOf('"PingFang SC"')).toBeLessThan(zhSans.indexOf('system-ui'));

    expect(normalizeAndDetectSectionLang('zh-CN', '')).toBe('zh-Hans');
    expect(normalizeAndDetectSectionLang('zh-HK', '')).toBe('zh-Hant');
    expect(normalizeAndDetectSectionLang('ja-JP', '')).toBe('ja');
    expect(
      normalizeAndDetectSectionLang(null, '我们在这里说话，没有觉得奇怪，还会继续前进。'),
    ).toBe('zh-Hans');
    // Mis-tagged Calibre/Sigil `lang="en"` Chinese EPUB & Chinese text with occasional `の` override to `zh-Hans`
    expect(
      normalizeAndDetectSectionLang('en', '第一章 科学边界\n汪淼觉得自己最近遇到的事情有些奇怪。'),
    ).toBe('zh-Hans');
    expect(
      normalizeAndDetectSectionLang('en', '我们在这里说话の没有觉得奇怪，还会继续前进。'),
    ).toBe('zh-Hans');
    expect(normalizeAndDetectSectionLang('en', 'It was the best of times, it was the worst of times.')).toBe('en');
    expect(normalizeAndDetectSectionLang('und', '吾輩は猫である。名前はまだ無い。')).toBe('ja');
    expect(normalizeAndDetectSectionLang(null, 'It was the best of times.')).toBeNull();

    expect(syncDocumentLang('zh-CN')).toBe('zh-Hans');
    expect(document.documentElement.lang).toBe('zh-Hans');
    expect(syncDocumentLang('en')).toBe('en');
  });

  it('[v0.2.1] live-switches active Kokoro download from hf-mirror.com to huggingface.co when clicking Hugging Face and supports Sheet grabber pull-down-to-dismiss', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'desktop',
      initialSettings: {
        einkMode: 'off',
        modelDownloadSource: 'hf-mirror',
        modelMirrorBaseUrl: 'https://custom-mirror.example.com',
      },
      initialModelStatus: {
        state: 'downloading',
        bytesDone: 25_000_000,
        bytesTotal: 100_000_000,
        source: 'hf-mirror.com',
      },
    });
    const speech = createMockSpeechPlayer();
    const mounted = mountMiniBookApp(container, host, speech);

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    await waitFor(() => {
      expect(screen.getByTestId('settings-screen')).toBeInTheDocument();
    });

    // Library layer remains mounted underneath with inert + aria-hidden in normal mode
    const libLayer = container.querySelector('.mb-screen-layer.mb-screen-library');
    expect(libLayer).not.toBeNull();
    expect(libLayer?.getAttribute('aria-hidden')).toBe('true');
    expect(libLayer?.hasAttribute('inert')).toBe('' === '' ? true : false);

    // Return to Reader -> open VoiceSheet -> On-Device tab -> initially shows 'via hf-mirror.com'
    act(() => {
      useRouteStore.getState().openBook('b_dickens');
    });
    await waitFor(() => {
      expect(container.querySelector('iframe.mb-reader-frame')).not.toBeNull();
    });
    act(() => {
      useRouteStore.getState().setChromeOpen(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Read aloud' }));
    fireEvent.click(await screen.findByTestId('tts-bar-voice-btn'));
    fireEvent.click(screen.getByRole('tab', { name: 'On-Device' }));
    expect(await screen.findByTestId('kokoro-status-text')).toHaveTextContent(/via hf-mirror\.com/i);

    // Click 'Hugging Face' in 'Download from' Segmented control -> clears custom mirror URL and live-switches active download to huggingface.co!
    const hfTab = screen.getByRole('tab', { name: 'Hugging Face' });
    await act(async () => {
      fireEvent.click(hfTab);
    });

    await waitFor(() => {
      expect(screen.getByTestId('kokoro-status-text')).toHaveTextContent(/via huggingface\.co/i);
    });
    expect((await host.settings.get()).modelDownloadSource).toBe('huggingface');
    expect((await host.settings.get()).modelMirrorBaseUrl).toBeNull();

    // Test Sheet grabber pull-down-to-dismiss: < 56px springs back, >= 56px closes sheet
    const grabber = container.querySelector('.mb-sheet-grabber')!;
    expect(grabber).not.toBeNull();
    fireEvent.touchStart(grabber, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(grabber, { touches: [{ clientY: 130 }] });
    fireEvent.touchEnd(grabber);
    expect(screen.getByRole('dialog', { name: /Voice and speed/i })).toBeInTheDocument();

    fireEvent.touchStart(grabber, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(grabber, { touches: [{ clientY: 180 }] });
    fireEvent.touchEnd(grabber);
    expect(screen.queryByRole('dialog', { name: /Voice and speed/i })).toBeNull();

    mounted.unmount();
    container.remove();
  });

  it('[v0.2.2] guards worker modules on window, sanitizes legacy/malformed settings & books, and renders AppErrorBoundary recovery card instead of white screen', async () => {
    window.onmessage = null;
    await import('../speech/kokoro.worker');
    await import('../speech/kokoro-g2p.worker');
    expect(window.onmessage).toBeNull();

    const { sanitizeAppSettings } = await import('@minibook/core');
    const sanitized = sanitizeAppSettings({
      theme: 'sepia-legacy',
      fontScale: 9999,
      speechRate: -5,
      preferredVoices: { default: null, zh: { kind: 'kokoro', voiceId: 'zf_001' }, bad: { foo: 1 } },
      qwenServer: 'not-an-object',
      customSpeechServer: { baseUrl: 'http://127.0.0.1:9000' },
    });
    expect(sanitized.theme).toBe('original');
    expect(sanitized.fontScale).toBe(200);
    expect(sanitized.speechRate).toBe(1.0);
    expect(sanitized.preferredVoices).toEqual({ zh: { kind: 'kokoro', voiceId: 'zf_001' } });
    expect(sanitized.qwenServer).toBeNull();
    expect(sanitized.customSpeechServer).toEqual({
      baseUrl: 'http://127.0.0.1:9000',
      model: 'tts-1',
      voice: 'alloy',
    });

    // Mount App with malformed legacy settings + book missing authors array
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'ios',
      initialSettings: {
        preferredVoices: null as unknown as Record<string, never>,
      },
    });
    const origList = host.library.list.bind(host.library);
    host.library.list = async () => {
      const base = await origList();
      return [
        {
          ...base[0]!,
          authors: undefined as unknown as readonly string[],
          fraction: Number.NaN,
        },
      ];
    };
    const speech = createMockSpeechPlayer();
    const mounted = mountMiniBookApp(container, host, speech);
    expect(await screen.findByRole('heading', { name: 'Library' })).toBeInTheDocument();
    expect((window as unknown as { __minibookMounted?: boolean }).__minibookMounted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByTestId('settings-screen')).toBeInTheDocument();
    mounted.unmount();

    // Verify AppErrorBoundary catches render crash and displays visible recovery card
    const { createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { AppErrorBoundary } = await import('../app/ErrorBoundary');
    let shouldThrow = true;
    function Boom() {
      if (shouldThrow) {
        throw new Error('Synthetic render explosion');
      }
      return createElement('div', { 'data-testid': 'recovered-view' }, 'Recovered');
    }
    (window as unknown as { __minibookBootErrors?: string[] }).__minibookBootErrors = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const errRoot = createRoot(container);
    await act(async () => {
      errRoot.render(
        createElement(
          AppErrorBoundary,
          {
            onResetSettings: () => {
              shouldThrow = false;
            },
          },
          createElement(Boom),
        ),
      );
    });
    expect(screen.getByTestId('boot-error-card')).toBeInTheDocument();
    expect(screen.getByText(/Synthetic render explosion/)).toBeInTheDocument();
    expect(
      (window as unknown as { __minibookBootErrors?: string[] }).__minibookBootErrors,
    ).toContain('react:Synthetic render explosion');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Retry with defaults/i }));
    });
    expect(screen.getByTestId('recovered-view')).toBeInTheDocument();
    errRoot.unmount();
    errSpy.mockRestore();
    container.remove();
  });

  it('[v0.2.4] auto-selects newly fetched voice on 1-tap Get from 5-voice install, switches Android q8 <-> fp32 precision cleanly, and hides ONNX toggle on iOS', async () => {
    // 1. Android with existing v0.2.3 5-voice `ready` install (`zf_018` NOT yet installed)
    const c1 = document.createElement('div');
    document.body.appendChild(c1);
    const androidHost = createMockPlatformHost({
      platform: 'android',
      initialSettings: { einkMode: 'off' },
      initialModelStatus: {
        state: 'ready',
        variant: 'onnx-q8',
        bytesDone: 129_967_797,
        bytesTotal: 129_967_797,
        installedBytes: 129_967_797,
        installedVoices: ['zf_001', 'zm_010', 'af_maple', 'af_sol', 'bf_vale'],
      },
    });
    const m1 = mountMiniBookApp(c1, androidHost, createMockSpeechPlayer());
    await screen.findByRole('button', { name: /A Tale of Two Cities/i });
    act(() => {
      useRouteStore.getState().openBook('b_luxun');
    });
    await waitFor(() => {
      expect(c1.querySelector('iframe.mb-reader-frame')).not.toBeNull();
    });
    act(() => {
      useRouteStore.getState().setChromeOpen(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Read aloud' }));
    fireEvent.click(await screen.findByTestId('tts-bar-voice-btn'));
    fireEvent.click(screen.getByRole('tab', { name: 'On-Device' }));

    // Existing 5-voice install stays `ready` (`Ready · 124 MB`), precision row is shown on Android, and `zf_018` shows 1-tap `Get`!
    expect(await screen.findByTestId('kokoro-status-text')).toHaveTextContent(/Ready · 124 MB/i);
    expect(screen.getByTestId('kokoro-precision-row')).toBeInTheDocument();
    const getZf018Btn = screen.getByTestId('kokoro-get-zf_018');
    expect(getZf018Btn).toHaveTextContent('Get');

    // 1-tap `Get` on `zf_018` downloads `zf_018` AND auto-activates `{ kind: 'kokoro', voiceId: 'zf_018' }`!
    await act(async () => {
      fireEvent.click(getZf018Btn);
    });
    await waitFor(() => {
      expect(useReadAloudStore.getState().voice).toEqual({ kind: 'kokoro', voiceId: 'zf_018' });
    });
    expect(androidHost.getModelStatus().installedVoices).toContain('zf_018');
    expect(androidHost.getModelStatus().installedVoices).toContain('zf_001');

    // Switch precision `Standard · 121 MB` -> `HD FP32 · 324 MB`: upgrades to `onnx-fp32` while preserving all 6 voices!
    expect(screen.getByRole('tab', { name: /Standard · 121 MB/i })).toBeInTheDocument();
    const fp32Tab = screen.getByRole('tab', { name: /HD FP32 · 324 MB/i });
    await act(async () => {
      fireEvent.click(fp32Tab);
    });
    await waitFor(() => {
      expect(androidHost.getModelStatus().variant).toBe('onnx-fp32');
      expect(androidHost.getModelStatus().state).toBe('ready');
    });
    expect((await androidHost.settings.get()).kokoroPrecision).toBe('fp32');
    expect(androidHost.getModelStatus().installedVoices).toContain('zf_018');

    m1.unmount();
    c1.remove();

    // 2. iOS hides `kokoro-precision-row` and shows Siri/Premium & curated ★ studio voice guidance!
    const c2 = document.createElement('div');
    document.body.appendChild(c2);
    const iosHost = createMockPlatformHost({
      platform: 'ios',
      initialSettings: { einkMode: 'off' },
    });
    const m2 = mountMiniBookApp(c2, iosHost, createMockSpeechPlayer());
    await screen.findByRole('button', { name: /A Tale of Two Cities/i });
    act(() => {
      useRouteStore.getState().openBook('b_luxun');
    });
    await waitFor(() => {
      expect(c2.querySelector('iframe.mb-reader-frame')).not.toBeNull();
    });
    act(() => {
      useRouteStore.getState().setChromeOpen(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Read aloud' }));
    fireEvent.click(await screen.findByTestId('tts-bar-voice-btn'));
    const iosSysGuide = await screen.findByTestId('tts-guide-system');
    expect(iosSysGuide).toHaveTextContent(/restricts Siri voices/i);
    expect(iosSysGuide).toHaveTextContent(/Premium/i);
    expect(screen.getByRole('option', { name: 'System Default' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'On-Device' }));
    expect(await screen.findByTestId('tts-guide-on-device')).toHaveTextContent(/Female 18 Warm ★/i);
    expect(screen.queryByTestId('kokoro-precision-row')).toBeNull();

    m2.unmount();
    c2.remove();
  });

  it('preserves search input focus on Escape during IME composition and blurs cleanly after compositionend', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({ initialSettings: { einkMode: 'off' } });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    await screen.findByRole('button', { name: /A Tale of Two Cities/i });
    act(() => {
      useRouteStore.getState().openBook('b_dickens');
      useRouteStore.getState().openSheet('contents', { contentsTab: 'search' });
    });

    const searchInput = (await screen.findByRole('searchbox')) as HTMLInputElement;
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    // 1. Escape with native `isComposing: true` must NOT blur or preventDefault
    const nativeComposingEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      searchInput.dispatchEvent(nativeComposingEsc);
    });
    expect(document.activeElement).toBe(searchInput);
    expect(nativeComposingEsc.defaultPrevented).toBe(false);
    expect(useRouteStore.getState().activeSheet).toBe('contents');

    // 2. Active `compositionstart` session protects Escape even if synthetic keydown omits `isComposing`
    act(() => {
      searchInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    const sessionComposingEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      searchInput.dispatchEvent(sessionComposingEsc);
    });
    expect(document.activeElement).toBe(searchInput);
    expect(sessionComposingEsc.defaultPrevented).toBe(false);
    expect(useRouteStore.getState().activeSheet).toBe('contents');

    // 3. `key === 'Process'` / `keyCode === 229` IME keydown must NOT blur
    const processEsc = new KeyboardEvent('keydown', {
      key: 'Process',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      searchInput.dispatchEvent(processEsc);
    });
    expect(document.activeElement).toBe(searchInput);

    // 4. After `compositionend`, Escape blurs the search input, and a second Escape closes the sheet
    act(() => {
      searchInput.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    const postComposeEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      searchInput.dispatchEvent(postComposeEsc);
    });
    expect(document.activeElement).not.toBe(searchInput);
    expect(postComposeEsc.defaultPrevented).toBe(true);
    expect(useRouteStore.getState().activeSheet).toBe('contents');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useRouteStore.getState().activeSheet).toBeNull();

    mounted.unmount();
    container.remove();
  });

  it('renders Settings Storage Clear button with destructive button affordance and updates storage on click', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({ platform: 'desktop', initialSettings: { einkMode: 'off' } });
    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    const clearBtn = await screen.findByTestId('settings-clear-cache-btn');
    expect(clearBtn).toHaveClass('mb-danger-text');
    expect(clearBtn).toHaveClass('mb-danger-btn');

    const storageRow = container.querySelector('[data-setting-row="storage"]')!;
    const beforeText = storageRow.textContent ?? '';
    fireEvent.click(clearBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('settings-clear-cache-btn')).toBeNull();
    });
    expect(storageRow.textContent).not.toBe(beforeText);

    mounted.unmount();
    container.remove();
  });

  it('synchronously locks Book Info confirm-remove against rapid double-clicks and handles errors with a notice', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'desktop',
      initialSettings: { einkMode: 'on', uiLanguage: 'en' },
    });

    let resolveRemove: (() => void) | null = null;
    let rejectRemove: ((err: Error) => void) | null = null;
    const origRemove = host.library.remove.bind(host.library);
    const removeSpy = vi.fn(
      (id: string) =>
        new Promise<void>((resolve, reject) => {
          resolveRemove = () => {
            void origRemove(id).then(resolve, reject);
          };
          rejectRemove = reject;
        }),
    );
    host.library.remove = removeSpy;

    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());
    const tile = await screen.findByRole('button', { name: /A Tale of Two Cities/i });
    fireEvent.contextMenu(tile);
    expect(await screen.findByRole('dialog', { name: /Book info/i })).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('book-info-remove-btn'));
    const confirmBtn = screen.getByTestId('book-info-remove-confirm-btn') as HTMLButtonElement;

    // Two synchronous clicks in the same frame before React re-renders disabled state
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(confirmBtn).toBeDisabled();
    expect(confirmBtn).toHaveAttribute('aria-busy', 'true');

    // Rejection is caught cleanly with a friendly notice and unlocks the button for retry
    await act(async () => {
      rejectRemove!(new Error('Storage busy'));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(confirmBtn).not.toBeDisabled();
    });
    expect(useRouteStore.getState().noticeMessage).toBe(
      'Could not remove this book. Please try again.',
    );

    // Retry with two rapid clicks -> still invokes remove only once, then closes sheet
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });
    expect(removeSpy).toHaveBeenCalledTimes(2);
    expect(confirmBtn).toBeDisabled();

    await act(async () => {
      resolveRemove!();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(useRouteStore.getState().activeSheet).toBeNull();
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /A Tale of Two Cities/i })).toBeNull();
    });

    mounted.unmount();
    container.remove();
  });

  it('copies selection with execCommand fallback when clipboard API is denied and surfaces status notices', async () => {
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const origExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    try {
      // 1. Direct helper checks across all fallback branches
      const writeDenied = vi.fn(() =>
        Promise.reject(new DOMException('Write permission denied', 'NotAllowedError')),
      );
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writeDenied },
      });

      const execOk = vi.fn(() => true);
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execOk,
      });
      const resFallback = await copyTextWithFallback('fallback text', document);
      expect(resFallback).toEqual({ ok: true, method: 'execCommand' });
      expect(writeDenied).toHaveBeenCalledWith('fallback text');
      expect(execOk).toHaveBeenCalledWith('copy');
      expect(useRouteStore.getState().textInputFocused).toBe(false);
      expect(document.querySelectorAll('textarea')).toHaveLength(0);

      const execFail = vi.fn(() => false);
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execFail,
      });
      const resDenied = await copyTextWithFallback('denied text', document);
      expect(resDenied.ok).toBe(false);
      if (!resDenied.ok) expect(resDenied.reason).toBe('denied');

      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      });
      const resUnavailable = await copyTextWithFallback('no clipboard', document);
      expect(resUnavailable).toEqual({ ok: false, reason: 'unavailable' });

      // 2. ReaderScreen selection bar integration: failure preserves selection + shows reason; fallback success copies + clears + notifies
      const container = document.createElement('div');
      document.body.appendChild(container);
      const host = createMockPlatformHost({
        platform: 'desktop',
        initialSettings: { einkMode: 'on', uiLanguage: 'en' },
      });
      const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());
      act(() => {
        useRouteStore.getState().openBook('b_dickens');
      });
      const iframe = await waitFor(() => {
        const el = container.querySelector<HTMLIFrameElement>(
          'iframe.mb-reader-frame[data-frame-role="active"]',
        );
        expect(el).not.toBeNull();
        expect(el!.contentDocument?.querySelector('p')).toBeTruthy();
        return el!;
      });
      const frameDoc = iframe.contentDocument!;
      const textNode = frameDoc.querySelector('p')!.firstChild!;
      const range = frameDoc.createRange();
      range.setStart(textNode, 0);
      range.setEnd(textNode, 12);
      const frameSel = frameDoc.getSelection()!;
      frameSel.removeAllRanges();
      frameSel.addRange(range);
      act(() => {
        frameDoc.dispatchEvent(new Event('selectionchange'));
      });

      const copyBtn = await screen.findByTestId('reader-selection-copy-btn');
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writeDenied },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execFail,
      });

      await act(async () => {
        fireEvent.click(copyBtn);
      });
      expect(useRouteStore.getState().noticeMessage).toBe(
        'Could not copy — clipboard permission was denied.',
      );
      // Selection bar and iframe selection are preserved when both copy methods fail
      expect(screen.getByTestId('reader-selection-bar')).toBeInTheDocument();
      expect(frameDoc.getSelection()?.toString().length).toBeGreaterThan(0);

      // Now allow execCommand fallback -> succeeds, clears selection, closes toolbar, and notifies
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execOk,
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId('reader-selection-copy-btn'));
      });
      expect(execOk).toHaveBeenCalledWith('copy');
      expect(useRouteStore.getState().noticeMessage).toBe('Copied to clipboard');
      expect(screen.queryByTestId('reader-selection-bar')).toBeNull();
      expect(frameDoc.getSelection()?.rangeCount ?? 0).toBe(0);

      mounted.unmount();
      container.remove();
    } finally {
      if (origClipboard) {
        Object.defineProperty(navigator, 'clipboard', origClipboard);
      } else {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      }
      if (origExecCommand) {
        Object.defineProperty(document, 'execCommand', origExecCommand);
      } else {
        delete (document as unknown as { execCommand?: unknown }).execCommand;
      }
    }
  });

  it('synchronously locks Qwen Test connection against rapid double-clicks and invalidates stale responses on edit', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'desktop',
      initialSettings: { einkMode: 'on', uiLanguage: 'en' },
    });

    interface PendingSynth {
      readonly url: string | undefined;
      readonly signal: AbortSignal | undefined;
      readonly resolve: (res: {
        audio: Uint8Array;
        mimeType: string;
        marks: [];
        synthMs: number;
        durationMs: number;
      }) => void;
      readonly reject: (err: Error) => void;
    }
    const pending: PendingSynth[] = [];
    const synthSpy = vi.fn(
      (req: { baseUrl?: string }, signal?: AbortSignal) =>
        new Promise<{
          audio: Uint8Array;
          mimeType: string;
          marks: [];
          synthMs: number;
          durationMs: number;
        }>((resolve, reject) => {
          pending.push({ url: req.baseUrl, signal, resolve, reject });
        }),
    );
    host.speech.synthesize = synthSpy as unknown as typeof host.speech.synthesize;

    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());
    act(() => {
      useRouteStore.getState().openBook('b_dickens');
    });
    await waitFor(() => {
      expect(container.querySelector('iframe.mb-reader-frame')).not.toBeNull();
    });
    act(() => {
      useRouteStore.getState().setChromeOpen(true);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Read aloud' }));
    fireEvent.click(await screen.findByTestId('tts-bar-voice-btn'));
    fireEvent.click(screen.getByRole('tab', { name: 'Server' }));

    const urlInput = await screen.findByTestId('qwen-url-input');
    const testBtn = screen.getByTestId('qwen-test-btn') as HTMLButtonElement;
    expect(testBtn).toHaveClass('mb-secondary-btn');

    // 1. Enter unreachable URL and fire two synchronous clicks in the same frame
    fireEvent.change(urlInput, { target: { value: 'http://10.255.255.1:8000' } });
    act(() => {
      testBtn.click();
      testBtn.click();
    });
    expect(synthSpy).toHaveBeenCalledTimes(1);
    expect(pending[0]?.url).toBe('http://10.255.255.1:8000');
    expect(testBtn).toBeDisabled();
    expect(testBtn).toHaveAttribute('aria-busy', 'true');
    expect(testBtn).toHaveTextContent('Testing…');
    expect(screen.getByTestId('qwen-test-status')).toHaveTextContent('Testing…');

    // 2. Edit URL while request #1 is in flight -> aborts #1, clears status, unlocks Test button immediately
    fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1:8000' } });
    expect(pending[0]?.signal?.aborted).toBe(true);
    expect(testBtn).not.toBeDisabled();
    expect(testBtn).toHaveTextContent('Test connection');
    expect(screen.queryByTestId('qwen-test-status')).toBeNull();

    // 3. Re-test valid URL -> #2 resolves cleanly
    act(() => {
      testBtn.click();
      testBtn.click();
    });
    expect(synthSpy).toHaveBeenCalledTimes(2);
    expect(pending[1]?.url).toBe('http://127.0.0.1:8000');
    expect(testBtn).toBeDisabled();

    await act(async () => {
      pending[1]!.resolve({
        audio: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
        marks: [],
        synthMs: 300,
        durationMs: 1000,
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId('qwen-test-status')).toHaveTextContent(
      'OK · 0.3 s for 1.0 s of audio',
    );
    expect(testBtn).not.toBeDisabled();

    // 4. Stale request #1 rejects AFTER #2 succeeded -> must NOT overwrite the newer success status
    await act(async () => {
      pending[0]!.reject(new Error('ETIMEDOUT'));
      await Promise.resolve();
    });
    expect(screen.getByTestId('qwen-test-status')).toHaveTextContent(
      'OK · 0.3 s for 1.0 s of audio',
    );
    expect(testBtn).not.toBeDisabled();

    // 5. Save & Use reveals bordered Clear button, and clicking Clear resets test status
    fireEvent.click(screen.getByTestId('qwen-save-btn'));
    const clearBtn = await screen.findByTestId('qwen-clear-btn');
    expect(clearBtn).toHaveClass('mb-danger-text', 'mb-danger-btn');
    fireEvent.click(clearBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('qwen-test-status')).toBeNull();
    });

    mounted.unmount();
    container.remove();
  });

  it('synchronously locks Settings Clear cache against rapid double-clicks and shows an error notice on failure', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const host = createMockPlatformHost({
      platform: 'desktop',
      initialSettings: { einkMode: 'off', uiLanguage: 'en' },
    });

    let resolveClear: (() => void) | null = null;
    let rejectClear: ((err: Error) => void) | null = null;
    const origClear = host.speech.clearCache.bind(host.speech);
    const clearSpy = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          resolveClear = () => {
            void origClear().then(resolve, reject);
          };
          rejectClear = reject;
        }),
    );
    host.speech.clearCache = clearSpy;

    const mounted = mountMiniBookApp(container, host, createMockSpeechPlayer());
    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));
    const clearBtn = (await screen.findByTestId('settings-clear-cache-btn')) as HTMLButtonElement;

    // Two synchronous clicks in the same frame before React commits disabled state
    act(() => {
      clearBtn.click();
      clearBtn.click();
    });
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(clearBtn).toBeDisabled();
    expect(clearBtn).toHaveAttribute('aria-busy', 'true');

    // Failure surfaces non-modal notice banner and unlocks button for retry
    await act(async () => {
      rejectClear!(new Error('Disk I/O error'));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(clearBtn).not.toBeDisabled();
    });
    expect(useRouteStore.getState().noticeMessage).toBe(
      'Could not clear cache. Please try again.',
    );
    expect(container.querySelector('.mb-notice-banner')).toHaveTextContent(
      'Could not clear cache. Please try again.',
    );

    // Retry with two rapid clicks -> still invokes clearCache only once, then hides button on success
    act(() => {
      clearBtn.click();
      clearBtn.click();
    });
    expect(clearSpy).toHaveBeenCalledTimes(2);
    expect(clearBtn).toBeDisabled();

    await act(async () => {
      resolveClear!();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByTestId('settings-clear-cache-btn')).toBeNull();
    });

    mounted.unmount();
    container.remove();
  });
});
