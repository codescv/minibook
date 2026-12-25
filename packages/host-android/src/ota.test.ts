import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const otaMock = vi.hoisted(() => ({
  platform: 'web' as 'web' | 'ios' | 'android',
  notifyAppReady: vi.fn(),
  sync: vi.fn(),
  getStatus: vi.fn(),
  resetToBundled: vi.fn(),
}));

vi.mock('@capacitor/core', async () => {
  const actual = await vi.importActual<typeof import('@capacitor/core')>('@capacitor/core');
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      getPlatform: () => otaMock.platform,
      isNativePlatform: () => otaMock.platform !== 'web',
    },
    registerPlugin: (name: string) => {
      if (name === 'MiniBookOta') {
        return {
          notifyAppReady: otaMock.notifyAppReady,
          sync: otaMock.sync,
          getStatus: otaMock.getStatus,
          resetToBundled: otaMock.resetToBundled,
        };
      }
      return actual.registerPlugin(name);
    },
  };
});

import {
  getOtaStatus,
  notifyOtaAppReady,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  resetOtaClientState,
  resetOtaToBundled,
  syncOtaInBackground,
} from './ota.js';
// @ts-expect-error -- untyped ESM release script
import { buildZipBuffer, packageOtaBundle, verifyOtaManifest } from '../../../scripts/release-ota.mjs';

const repoRoot = resolve(import.meta.dirname, '../../..');

beforeEach(() => {
  otaMock.platform = 'web';
  otaMock.notifyAppReady.mockReset();
  otaMock.sync.mockReset();
  otaMock.getStatus.mockReset();
  otaMock.resetToBundled.mockReset();
  resetOtaClientState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MiniBookOta native client bridge', () => {
  it('is a silent no-op on Web platforms', async () => {
    otaMock.platform = 'web';
    expect(await notifyOtaAppReady()).toBeNull();
    expect(await syncOtaInBackground({ force: true })).toBeNull();
    expect(await getOtaStatus()).toBeNull();
    expect(await resetOtaToBundled()).toBe(false);
    expect(otaMock.notifyAppReady).not.toHaveBeenCalled();
    expect(otaMock.sync).not.toHaveBeenCalled();
  });

  it('notifies native readiness once and throttles foreground syncs', async () => {
    otaMock.platform = 'ios';
    otaMock.notifyAppReady.mockResolvedValue({
      confirmed: true,
      bundledVersion: '0.2.15',
      activeVersion: '0.2.16',
      isOtaActive: true,
      pendingVersion: null,
      nativeBridgeVersion: 1,
    });
    otaMock.sync.mockResolvedValue({
      status: 'staged',
      bundledVersion: '0.2.15',
      activeVersion: '0.2.15',
      pendingVersion: '0.2.16',
      nativeBridgeVersion: 1,
    });

    const r1 = await notifyOtaAppReady();
    const r2 = await notifyOtaAppReady();
    expect(r1?.confirmed).toBe(true);
    expect(r2).toBeNull();
    expect(otaMock.notifyAppReady).toHaveBeenCalledTimes(1);

    const s1 = await syncOtaInBackground({ force: true, now: 1_000_000 });
    expect(s1?.status).toBe('staged');
    const s2 = await syncOtaInBackground({ now: 1_000_000 + 60_000 });
    expect(s2).toBeNull();
    const s3 = await syncOtaInBackground({ now: 1_000_000 + OTA_FOREGROUND_SYNC_COOLDOWN_MS + 1 });
    expect(s3?.status).toBe('staged');
    expect(otaMock.sync).toHaveBeenCalledTimes(2);
  });

  it('swallows native plugin rejections silently and uses short retry backoff instead of 30m cooldown on error', async () => {
    otaMock.platform = 'android';
    otaMock.notifyAppReady.mockRejectedValueOnce(new Error('transient'));
    otaMock.notifyAppReady.mockResolvedValueOnce({
      confirmed: true,
      bundledVersion: '0.2.15',
      activeVersion: '0.2.15',
      isOtaActive: false,
    });
    otaMock.sync.mockResolvedValueOnce({
      status: 'error',
      bundledVersion: '0.2.15',
      activeVersion: '0.2.15',
      nativeBridgeVersion: 1,
      error: 'offline',
    });
    otaMock.sync.mockResolvedValueOnce({
      status: 'staged',
      bundledVersion: '0.2.15',
      activeVersion: '0.2.15',
      pendingVersion: '0.2.16',
      nativeBridgeVersion: 1,
    });
    otaMock.getStatus.mockRejectedValue(new Error('unimplemented'));
    otaMock.resetToBundled.mockRejectedValue(new Error('unimplemented'));

    // Failed notifyAppReady resets readyNotified so a retry can succeed.
    expect(await notifyOtaAppReady()).toBeNull();
    expect((await notifyOtaAppReady())?.confirmed).toBe(true);

    // Failed sync throttles for short retry backoff, NOT the full 30-min cooldown.
    expect((await syncOtaInBackground({ force: true, now: 2_000_000 }))?.status).toBe('error');
    expect(await syncOtaInBackground({ now: 2_000_000 + 5_000 })).toBeNull();
    expect((await syncOtaInBackground({ now: 2_000_000 + OTA_ERROR_RETRY_BACKOFF_MS + 1 }))?.status).toBe('staged');
    expect(await getOtaStatus()).toBeNull();
    expect(await resetOtaToBundled()).toBe(false);
  });
});

describe('OTA config parity and release-ota packaging', () => {
  it('keeps packages/host-android/ota-config.json aligned with Android MiniBookOtaConfig.java and valid P-256 SPKI key', () => {
    const cfg = JSON.parse(
      readFileSync(resolve(repoRoot, 'packages/host-android/ota-config.json'), 'utf8'),
    ) as {
      schema: number;
      appId: string;
      nativeBridgeVersion: number;
      manifestUrl: string;
      allowedBundleHosts: string[];
      publicKeySpkiBase64: string;
    };
    expect(cfg.schema).toBe(1);
    expect(cfg.appId).toBe('dev.minibook.app');
    expect(cfg.nativeBridgeVersion).toBeGreaterThanOrEqual(1);
    expect(cfg.manifestUrl).toMatch(
      /^https:\/\/github\.com\/codescv\/minibook\/releases\/download\/ota-latest\/ota-manifest\.json$/,
    );

    // Public key must parse as an EC prime256v1 SPKI key.
    const pub = createPublicKey({
      key: Buffer.from(cfg.publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });
    expect(pub.asymmetricKeyType).toBe('ec');
    expect(pub.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');

    const javaSrc = readFileSync(
      resolve(
        repoRoot,
        'packages/host-android/android/app/src/main/java/dev/minibook/app/MiniBookOtaConfig.java',
      ),
      'utf8',
    );
    expect(javaSrc).toContain(`APP_ID = "${cfg.appId}"`);
    expect(javaSrc).toContain(`NATIVE_BRIDGE_VERSION = ${cfg.nativeBridgeVersion};`);
    expect(javaSrc).toContain(`"${cfg.manifestUrl}"`);
    expect(javaSrc).toContain(`"${cfg.publicKeySpkiBase64}"`);
    for (const host of cfg.allowedBundleHosts) {
      expect(javaSrc).toContain(`"${host}"`);
    }
  });

  it('packages full www/ (including kokoro-g2p/ & boot-diag.js), excludes native-bridge.js, rejects symlinks, and signs/verifies P-256 manifest', () => {
    const work = mkdtempSync(resolve(tmpdir(), 'minibook-ota-pack-'));
    try {
      const distDir = resolve(work, 'www');
      const outDir = resolve(work, 'out');
      mkdirSync(resolve(distDir, 'assets'), { recursive: true });
      mkdirSync(resolve(distDir, 'kokoro-g2p/v1'), { recursive: true });
      writeFileSync(resolve(distDir, 'index.html'), '<!doctype html><title>MiniBook 0.2.16</title>');
      writeFileSync(resolve(distDir, 'boot-diag.js'), '/* clang-format off */\nwindow.__minibookBootErrors=[];');
      writeFileSync(resolve(distDir, 'native-bridge.js'), '/* must be excluded */');
      writeFileSync(resolve(distDir, 'assets/index-abc.js'), '/* clang-format off */\nconsole.log("hi");');
      writeFileSync(resolve(distDir, 'kokoro-g2p/v1/misaki_tables.json.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00]));

      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

      const res = packageOtaBundle({
        distDir,
        outDir,
        otaConfig: {
          appId: 'dev.minibook.app',
          allowedBundleHosts: ['github.com'],
          publicKeySpkiBase64: pubB64,
        },
        webVersion: '0.2.16',
        minNativeBridgeVersion: 1,
        bundleUrl: 'https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip',
        privateKeyPem: privPem,
        publishedAt: '2026-12-25T09:00:00Z',
      });

      expect(res.zipName).toBe('minibook-web-0.2.16.zip');
      expect(res.entryCount).toBe(4); // index.html, boot-diag.js, assets/index-abc.js, kokoro-g2p/v1/misaki_tables.json.gz
      const zipBytes = readFileSync(res.zipPath);
      expect(zipBytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
      expect(createHash('sha256').update(zipBytes).digest('hex')).toBe(res.manifest.sha256);
      expect(zipBytes.toString('latin1')).toContain('kokoro-g2p/v1/misaki_tables.json.gz');
      expect(zipBytes.toString('latin1')).toContain('boot-diag.js');
      expect(zipBytes.toString('latin1')).not.toContain('native-bridge.js');

      expect(verifyOtaManifest(res.manifest, pubB64)).toBe(true);
      expect(verifyOtaManifest({ ...res.manifest, webVersion: '0.2.99' }, pubB64)).toBe(false);

      // Deterministic ZIP output for identical entries.
      const z1 = buildZipBuffer([
        { path: 'b.txt', data: Buffer.from('bbb') },
        { path: 'a.txt', data: Buffer.from('aaa') },
      ]);
      const z2 = buildZipBuffer([
        { path: 'a.txt', data: Buffer.from('aaa') },
        { path: 'b.txt', data: Buffer.from('bbb') },
      ]);
      expect(z1.equals(z2)).toBe(true);

      // Symbolic links inside distDir must be rejected.
      symlinkSync(resolve(distDir, 'index.html'), resolve(distDir, 'evil-link.html'));
      expect(() =>
        packageOtaBundle({
          distDir,
          outDir,
          otaConfig: {
            appId: 'dev.minibook.app',
            allowedBundleHosts: ['github.com'],
            publicKeySpkiBase64: pubB64,
          },
          webVersion: '0.2.16',
          minNativeBridgeVersion: 1,
          bundleUrl: 'https://github.com/codescv/minibook/releases/download/ota-latest/minibook-web-0.2.16.zip',
          privateKeyPem: privPem,
        }),
      ).toThrow(/symbolic link/i);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
