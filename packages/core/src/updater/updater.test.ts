import { describe, expect, it, vi } from 'vitest';
import {
  GITHUB_RELEASE_API_URL,
  GITHUB_RELEASES_ATOM_URL,
  GITHUB_RELEASES_LIST_URL,
  compareSemver,
  fetchLatestRelease,
  isAllowedGithubReleaseUrl,
  parseGithubReleaseJson,
  parseGithubReleasesAtom,
  parseSemver,
  type ReleaseFetchFn,
} from './updater.js';

describe('@minibook/core GitHub Releases APK updater', () => {
  it('parses and compares semantic versions accurately', () => {
    expect(parseSemver('v0.2.17')).toEqual([0, 2, 17]);
    expect(parseSemver('0.2.16')).toEqual([0, 2, 16]);
    expect(parseSemver('ota-latest')).toBeUndefined();
    expect(compareSemver('v0.2.17', '0.2.16')).toBe(1);
    expect(compareSemver('0.2.16', 'v0.2.16')).toBe(0);
    expect(compareSemver('0.2.15', '0.2.16')).toBe(-1);
    expect(compareSemver('1.0.0', '0.9.99')).toBe(1);
  });

  it('validates GitHub HTTPS allowlist strictly', () => {
    expect(
      isAllowedGithubReleaseUrl(
        'https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
      ),
    ).toBe(true);
    expect(
      isAllowedGithubReleaseUrl('https://release-assets.githubusercontent.com/some/path.apk'),
    ).toBe(true);
    expect(
      isAllowedGithubReleaseUrl('https://objects.githubusercontent.com/some/path.apk'),
    ).toBe(true);
    expect(
      isAllowedGithubReleaseUrl(
        'http://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
      ),
    ).toBe(false);
    expect(isAllowedGithubReleaseUrl('https://evil.example.com/minibook.apk')).toBe(false);
    expect(isAllowedGithubReleaseUrl('https://user:pass@github.com/codescv/minibook/a.apk')).toBe(
      false,
    );
    expect(isAllowedGithubReleaseUrl('https://github.com:8443/codescv/minibook/a.apk')).toBe(false);
    expect(isAllowedGithubReleaseUrl('javascript:alert(1)')).toBe(false);
  });

  it('skips drafts, prereleases (ota-latest), and off-host asset URLs when parsing JSON', () => {
    const parsed = parseGithubReleaseJson([
      {
        tag_name: 'ota-latest',
        name: 'MiniBook Web OTA Channel',
        prerelease: true,
        draft: false,
        assets: [
          {
            name: 'ota-manifest.json',
            browser_download_url:
              'https://github.com/codescv/minibook/releases/download/ota-latest/ota-manifest.json',
          },
        ],
      },
      {
        tag_name: 'v0.2.18',
        draft: true,
        prerelease: false,
      },
      {
        tag_name: 'v0.2.17',
        name: 'MiniBook v0.2.17',
        body: '## Highlights\n- In-app Android OTA updater',
        published_at: '2026-12-25T12:00:00Z',
        html_url: 'https://github.com/codescv/minibook/releases/tag/v0.2.17',
        draft: false,
        prerelease: false,
        assets: [
          {
            name: 'minibook-evil.apk',
            browser_download_url: 'https://evil.example.com/minibook-evil.apk',
            size: 1234,
          },
          {
            name: 'minibook-v0.2.17.apk',
            browser_download_url:
              'https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
            size: 48_500_000,
          },
          {
            name: 'SHA256SUMS.txt',
            browser_download_url:
              'https://github.com/codescv/minibook/releases/download/v0.2.17/SHA256SUMS.txt',
            size: 92,
          },
        ],
      },
    ]);

    expect(parsed).toEqual({
      tagName: 'v0.2.17',
      version: '0.2.17',
      title: 'MiniBook v0.2.17',
      notes: '## Highlights\n- In-app Android OTA updater',
      publishedAt: '2026-12-25T12:00:00Z',
      htmlUrl: 'https://github.com/codescv/minibook/releases/tag/v0.2.17',
      apkUrl:
        'https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
      apkName: 'minibook-v0.2.17.apk',
      apkSizeBytes: 48_500_000,
      sha256SumsUrl:
        'https://github.com/codescv/minibook/releases/download/v0.2.17/SHA256SUMS.txt',
    });
  });

  it('parses releases.atom skipping non-semver ota-latest entries', () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/ota-latest</id>
    <link rel="alternate" type="text/html" href="https://github.com/codescv/minibook/releases/tag/ota-latest"/>
    <title>MiniBook Web OTA Channel</title>
    <updated>2026-12-25T12:10:00Z</updated>
    <content type="html">&lt;p&gt;Web bundle&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v0.2.18-rc.1</id>
    <link rel="alternate" type="text/html" href="https://github.com/codescv/minibook/releases/tag/v0.2.18-rc.1"/>
    <title>MiniBook v0.2.18-rc.1</title>
    <updated>2026-12-25T12:05:00Z</updated>
    <content type="html">&lt;p&gt;Prerelease RC&lt;/p&gt;</content>
  </entry>
  <entry>
    <id>tag:github.com,2008:Repository/1/v0.2.17</id>
    <link rel="alternate" type="text/html" href="https://github.com/codescv/minibook/releases/tag/v0.2.17"/>
    <title>MiniBook v0.2.17</title>
    <updated>2026-12-25T12:00:00Z</updated>
    <content type="html">&lt;p&gt;Added &amp;amp; verified Android OTA updater&lt;/p&gt;</content>
  </entry>
</feed>`;
    const parsed = parseGithubReleasesAtom(atom);
    expect(parsed).toEqual({
      tagName: 'v0.2.17',
      version: '0.2.17',
      title: 'MiniBook v0.2.17',
      notes: 'Added & verified Android OTA updater',
      publishedAt: '2026-12-25T12:00:00Z',
      htmlUrl: 'https://github.com/codescv/minibook/releases/tag/v0.2.17',
      apkUrl:
        'https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
      apkName: 'minibook-v0.2.17.apk',
    });
  });

  it('falls back from /releases/latest -> /releases?per_page=5 on 404, and -> releases.atom on 403 rate limit', async () => {
    // 1. 404 -> /releases?per_page=5
    const calls1: string[] = [];
    const fetch404: ReleaseFetchFn = vi.fn(async (url) => {
      calls1.push(url);
      if (url === GITHUB_RELEASE_API_URL) {
        return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
      }
      if (url === GITHUB_RELEASES_LIST_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              tag_name: 'v0.2.17',
              name: 'MiniBook v0.2.17',
              draft: false,
              prerelease: false,
              assets: [
                {
                  name: 'minibook-v0.2.17.apk',
                  browser_download_url:
                    'https://github.com/codescv/minibook/releases/download/v0.2.17/minibook-v0.2.17.apk',
                  size: 40_000_000,
                },
              ],
            },
          ],
          text: async () => '',
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const rel1 = await fetchLatestRelease(fetch404);
    expect(rel1.version).toBe('0.2.17');
    expect(calls1).toEqual([GITHUB_RELEASE_API_URL, GITHUB_RELEASES_LIST_URL]);

    // 2. 403 rate-limit -> skips list API and jumps straight to releases.atom
    const calls2: string[] = [];
    const fetch403: ReleaseFetchFn = vi.fn(async (url) => {
      calls2.push(url);
      if (url === GITHUB_RELEASE_API_URL) {
        return { ok: false, status: 403, json: async () => ({}), text: async () => '' };
      }
      if (url === GITHUB_RELEASES_ATOM_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({}),
          text: async () =>
            '<feed><entry><link href="https://github.com/codescv/minibook/releases/tag/v0.2.19"/><title>v0.2.19</title></entry></feed>',
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const rel2 = await fetchLatestRelease(fetch403);
    expect(rel2.version).toBe('0.2.19');
    expect(calls2).toEqual([GITHUB_RELEASE_API_URL, GITHUB_RELEASES_ATOM_URL]);
  });
});
