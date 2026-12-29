import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHANGELOG_FILES, missingReleaseHeadings } from '../scripts/check-changelog-release.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const checker = resolve(root, 'scripts/check-changelog-release.mjs');

const md = (...versions) => ['# Changelog', '', '## [Unreleased]', '', ...versions.map((v) => `## [${v}] - 2026-11-26\n\n- Entry.\n`)].join('\n');
const mdx = (...versions) => versions.map((v) => `<Update label="v${v} - November 26, 2026" description="v${v}">\n\n- Entry.\n\n</Update>\n`).join('\n');
const sources = (version, overrides = {}) => ({
  'CHANGELOG.md': md(version),
  'docs/changelog.mdx': mdx(version),
  'docs/zh/changelog.mdx': mdx(version),
  ...overrides,
});

describe('missingReleaseHeadings', () => {
  it('passes when all three changelogs carry a dated heading for the version', () => {
    assert.deepEqual(missingReleaseHeadings('2.12.0', sources('2.12.0')), []);
  });

  it('fails every changelog on a version bump without a heading', () => {
    assert.deepEqual(missingReleaseHeadings('2.12.0', sources('2.11.9')), CHANGELOG_FILES);
  });

  it('names only the changelog that is missing the heading', () => {
    assert.deepEqual(
      missingReleaseHeadings('2.12.0', sources('2.12.0', { 'docs/zh/changelog.mdx': mdx('2.11.9') })),
      ['docs/zh/changelog.mdx'],
    );
  });

  it('matches the version exactly, so 2.11.1 does not satisfy 2.11.10', () => {
    assert.deepEqual(missingReleaseHeadings('2.11.10', sources('2.11.1')), CHANGELOG_FILES);
    assert.deepEqual(missingReleaseHeadings('2.11.1', sources('2.11.10')), CHANGELOG_FILES);
  });

  it('does not count an undated heading as a release', () => {
    const undated = {
      'CHANGELOG.md': '## [Unreleased]\n\n## [2.12.0]\n\n- Entry.\n',
      'docs/changelog.mdx': '<Update label="v2.12.0" description="v2.12.0">\n</Update>\n',
      'docs/zh/changelog.mdx': '<Update label="Unreleased" description="v2.12.0">\n</Update>\n',
    };
    assert.deepEqual(missingReleaseHeadings('2.12.0', undated), CHANGELOG_FILES);
  });

  it('does not count an impossible date as a release date', () => {
    for (const [isoDate, label] of [['2026-99-99', 'November 99, 2026'], ['2026-02-30', 'February 30, 2026'], ['2026-13-01', 'Smarch 01, 2026']]) {
      const impossible = {
        'CHANGELOG.md': `## [2.12.0] - ${isoDate}\n\n- Entry.\n`,
        'docs/changelog.mdx': `<Update label="v2.12.0 - ${label}" description="v2.12.0">\n</Update>\n`,
        'docs/zh/changelog.mdx': `<Update label="v2.12.0 - ${label}" description="v2.12.0">\n</Update>\n`,
      };
      assert.deepEqual(missingReleaseHeadings('2.12.0', impossible), CHANGELOG_FILES, isoDate);
    }
  });

  it('accepts a leap day and a single-digit day in the label', () => {
    const leap = {
      'CHANGELOG.md': '## [2.12.0] - 2028-02-29\n',
      'docs/changelog.mdx': '<Update label="v2.12.0 - February 29, 2028" description="v2.12.0">\n</Update>\n',
      'docs/zh/changelog.mdx': '<Update label="v2.12.0 - March 1, 2028" description="v2.12.0">\n</Update>\n',
    };
    assert.deepEqual(missingReleaseHeadings('2.12.0', leap), []);
  });

  it('treats a missing file as missing its heading', () => {
    assert.deepEqual(
      missingReleaseHeadings('2.12.0', { 'CHANGELOG.md': md('2.12.0'), 'docs/changelog.mdx': mdx('2.12.0') }),
      ['docs/zh/changelog.mdx'],
    );
  });
});

describe('check-changelog-release CLI', () => {
  const run = (cwdRoot) => spawnSync(process.execPath, [checker, '--root', cwdRoot], { encoding: 'utf8' });

  it('passes on the current tree', () => {
    const result = run(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /OK/);
  });

  it('exits 1 when package.json is bumped without a heading', () => {
    const dir = mkdtempSync(join(tmpdir(), 'changelog-release-'));
    try {
      const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
      const [major, minor, patch] = version.split('.').map(Number);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: `${major}.${minor}.${patch + 1}` }));
      for (const file of CHANGELOG_FILES) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), readFileSync(join(root, file), 'utf8'));
      }
      const result = run(dir);
      assert.equal(result.status, 1);
      for (const file of CHANGELOG_FILES) assert.match(result.stderr, new RegExp(file.replace(/[.]/g, '\\.')));
      // Invoked through a symlink, the CLI must still run rather than exit 0 unchecked.
      const linked = join(dir, 'linked-checker.mjs');
      symlinkSync(checker, linked);
      const viaLink = spawnSync(process.execPath, [linked, '--root', dir], { encoding: 'utf8' });
      assert.equal(viaLink.status, 1, viaLink.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
