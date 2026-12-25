/**
 * Freshness guard for `.agents/skills/verify-minibook/references/features/*.md`.
 *
 * Verifies that every `data-testid="..."`, every repo-relative source path,
 * every `watches:` glob, and every `full_sweep_triggers:` glob documented in
 * the MiniBook Feature Map matches real files / attributes in the repository.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { globToRegExp, loadFeatureRegistry, selectFeatures } from '../../../scripts/select-features.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const UI_SRC_DIR = resolve(REPO_ROOT, 'packages/ui/src');
const MAP_ROOT = resolve(REPO_ROOT, '.agents/skills/verify-minibook');
const FEATURES_DIR = resolve(MAP_ROOT, 'references/features');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-dev',
  'build',
  'test-results',
  'playwright-report',
  '.worktrees',
]);

function walkFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = resolve(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, acc);
    else acc.push(relative(REPO_ROOT, full).replace(/\\/g, '/'));
  }
  return acc;
}

const ALL_REPO_FILES = walkFiles(REPO_ROOT);
const ALL_UI_FILES = walkFiles(UI_SRC_DIR);
const RUNTIME_UI_FILES = ALL_UI_FILES.filter(
  (f) => /\.(?:tsx?|css)$/.test(f) && !/\.test\.tsx?$|\.spec\.tsx?$|\/__tests__\/|\/test-setup\.ts$/.test(f),
);
const RUNTIME_UI_CORPUS = RUNTIME_UI_FILES.map((f) => readFileSync(resolve(REPO_ROOT, f), 'utf8')).join('\n');

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether a documented `data-testid` (exact static or `<param>` pattern)
 * exists in runtime `packages/ui/src/**` source files.
 */
function hasTestIdInSource(documentedId: string): boolean {
  if (documentedId.includes('<')) {
    const prefix = documentedId.slice(0, documentedId.indexOf('<'));
    if (!prefix) return false;
    const re = new RegExp(`(?:data-testid=\\{\`|testId:\\s*\`)${escapeRegExp(prefix)}\\$\\{`);
    return re.test(RUNTIME_UI_CORPUS);
  }

  const exactRe = new RegExp(
    `(?:data-testid=["']${escapeRegExp(documentedId)}["']|data-testid=\\{[^\\n}]*["']${escapeRegExp(documentedId)}["'][^\\n}]*\\}|setAttribute\\(["']data-testid["'],\\s*["']${escapeRegExp(documentedId)}["']\\)|testId:\\s*["']${escapeRegExp(documentedId)}["'])`,
  );
  return exactRe.test(RUNTIME_UI_CORPUS);
}

describe('MiniBook Feature Map freshness', () => {
  it('has SKILL.md, README.md, and all 6 concise (<= 80 lines) feature maps', () => {
    expect(existsSync(resolve(MAP_ROOT, 'SKILL.md'))).toBe(true);
    expect(existsSync(resolve(MAP_ROOT, 'references/README.md'))).toBe(true);

    const files = readdirSync(FEATURES_DIR)
      .filter((f) => f.endsWith('.md'))
      .sort();
    expect(files).toEqual([
      'appearance-and-themes.md',
      'eink-mode.md',
      'library.md',
      'read-aloud.md',
      'reader.md',
      'settings-and-feedback.md',
    ]);

    for (const file of files) {
      const content = readFileSync(resolve(FEATURES_DIR, file), 'utf8');
      const lineCount = content.trimEnd().split(/\r?\n/).length;
      expect(lineCount, `${file} exceeds 80 lines (${lineCount})`).toBeLessThanOrEqual(80);
    }
  });

  it('every full_sweep_triggers and feature watches glob matches at least one real file', () => {
    const registry = loadFeatureRegistry(REPO_ROOT);
    expect(registry.fullSweepTriggers.length).toBeGreaterThan(0);

    for (const trig of registry.fullSweepTriggers) {
      const re = globToRegExp(trig.glob);
      const matches = ALL_REPO_FILES.filter((f) => re.test(f));
      expect(matches.length, `full_sweep_trigger "${trig.glob}" matches no files`).toBeGreaterThan(0);
    }

    for (const feat of registry.features) {
      expect(feat.watches.length, `${feat.feature} has empty watches`).toBeGreaterThan(0);
      for (const glob of feat.watches) {
        const re = globToRegExp(glob);
        const matches = ALL_REPO_FILES.filter((f) => re.test(f));
        expect(matches.length, `${feat.feature} watch "${glob}" matches no files`).toBeGreaterThan(0);
      }
    }
  });

  it('every data-testid and source path documented in features/*.md exists in the repo', () => {
    const files = readdirSync(FEATURES_DIR)
      .filter((f) => f.endsWith('.md'))
      .sort();

    const missingTestIds: string[] = [];
    const missingPaths: string[] = [];

    for (const file of files) {
      const content = readFileSync(resolve(FEATURES_DIR, file), 'utf8');

      for (const match of content.matchAll(/data-testid=(?:"([^"]+)"|'([^']+)'|`([^`]+)`)/g)) {
        const testId = (match[1] ?? match[2] ?? match[3])!;
        if (!hasTestIdInSource(testId)) {
          missingTestIds.push(`${file}: data-testid="${testId}"`);
        }
      }

      const pathMatches = content.matchAll(
        /(?:^|[\s(`[(])((?:packages|e2e)\/[A-Za-z0-9._/-]+\.(?:tsx?|css|mjs|json))(?=$|[\s)`\],;:])/gm,
      );
      for (const match of pathMatches) {
        const relPath = match[1]!;
        if (!existsSync(resolve(REPO_ROOT, relPath))) {
          missingPaths.push(`${file}: ${relPath}`);
        }
      }
    }

    expect(missingTestIds, 'stale data-testid entries in feature maps').toEqual([]);
    expect(missingPaths, 'stale source paths in feature maps').toEqual([]);
    expect(hasTestIdInSource('definitely-stale-testid')).toBe(false);
    expect(hasTestIdInSource('kokoro-bogus-<id>')).toBe(false);
  });

  it('traces shared primitives, core, harness, and E2E spec edits accurately', () => {
    const stepperBlast = selectFeatures({
      rootDir: REPO_ROOT,
      files: ['packages/ui/src/components/Stepper.tsx'],
    });
    expect(stepperBlast.mode).toBe('scoped');
    expect(stepperBlast.features).toEqual([
      'appearance-and-themes',
      'read-aloud',
      'reader',
      'settings-and-feedback',
    ]);

    const sheetBlast = selectFeatures({
      rootDir: REPO_ROOT,
      files: ['packages/ui/src/components/Sheet.tsx'],
    });
    expect(sheetBlast.mode).toBe('scoped');
    expect(sheetBlast.features).toContain('library');
    expect(sheetBlast.features).toContain('reader');
    expect(sheetBlast.features).toContain('appearance-and-themes');
    expect(sheetBlast.features).toContain('read-aloud');
    expect(sheetBlast.features).toContain('settings-and-feedback');

    for (const fullFile of [
      'packages/ui/src/app/App.tsx',
      'packages/core/src/index.ts',
      'packages/ui/src/host/mock-host.ts',
      'packages/ui/src/dev-main.tsx',
      'packages/ui/package.json',
      'packages/ui/vite.config.ts',
      'playwright.config.ts',
      'e2e/helpers/minibook.ts',
      'pnpm-lock.yaml',
    ]) {
      const res = selectFeatures({ rootDir: REPO_ROOT, files: [fullFile] });
      expect(res.mode, `${fullFile} should trigger full sweep`).toBe('full');
      expect(res.features).toHaveLength(6);
    }

    for (const unitTestFile of [
      'packages/core/src/__tests__/formats-and-budgets.test.ts',
      'packages/ui/src/__tests__/ui-screens.test.tsx',
    ]) {
      const unitRes = selectFeatures({ rootDir: REPO_ROOT, files: [unitTestFile] });
      expect(unitRes.mode, `${unitTestFile} should not trigger browser sweep`).toBe('none');
      expect(unitRes.features).toEqual([]);
    }

    expect(
      selectFeatures({ rootDir: REPO_ROOT, files: ['e2e/apple-books-themes.spec.ts'] }).features,
    ).toEqual(['appearance-and-themes']);
    expect(
      selectFeatures({ rootDir: REPO_ROOT, files: ['e2e/eink-histogram.spec.ts'] }).features,
    ).toEqual(['eink-mode']);
    expect(
      selectFeatures({ rootDir: REPO_ROOT, files: ['e2e/agent-feedback.spec.ts'] }).features,
    ).toEqual(['settings-and-feedback']);
  });
});
