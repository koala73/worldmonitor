import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  assertGithubStarsSnapshotFresh,
  latestValidGithubStarsSnapshot,
  MAX_GITHUB_STARS_SNAPSHOT_AGE_DAYS,
  starsInteractionCounter,
} from '../scripts/github-stars-snapshot.mjs';

const githubStarsRefreshWorkflow = readFileSync(
  new URL('../.github/workflows/github-stars-refresh.yml', import.meta.url),
  'utf8',
);

function fixtureDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-stars-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function snapshot(capturedAt, stargazersCount, repository = 'koala73/worldmonitor') {
  return JSON.stringify({
    repository,
    stargazers_count: stargazersCount,
    capturedAt,
  });
}

describe('github stars snapshot lookup', () => {
  it('prefers the newest valid snapshot', () => {
    const dir = fixtureDir({
      'github-stars-2026-09-01.json': snapshot('2026-09-01', 1),
      'github-stars-2026-09-03.json': snapshot('2026-09-03', 3),
    });
    try {
      assert.equal(latestValidGithubStarsSnapshot(dir, '2026-09-04').stargazers_count, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back past a corrupt newest snapshot instead of failing the build', () => {
    const dir = fixtureDir({
      'github-stars-2026-09-01.json': snapshot('2026-09-01', 1),
      'github-stars-2026-09-03.json': '{not json',
    });
    try {
      const snapshot = latestValidGithubStarsSnapshot(dir, '2026-09-04');
      assert.equal(snapshot.stargazers_count, 1);
      assert.equal(snapshot.snapshotFile, 'github-stars-2026-09-01.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed naming remediation when no valid snapshot exists', () => {
    const empty = fixtureDir({});
    const bad = fixtureDir({ 'github-stars-2026-09-03.json': JSON.stringify({ stargazers_count: 'many' }) });
    try {
      assert.throws(() => latestValidGithubStarsSnapshot(empty), /freeze:github-stars/);
      assert.throws(() => latestValidGithubStarsSnapshot(bad), /freeze:github-stars/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(bad, { recursive: true, force: true });
    }
  });

  it('rejects snapshots captured from a different repository', () => {
    const dir = fixtureDir({
      'github-stars-2026-09-03.json': snapshot('2026-09-03', 42, 'someone/else'),
    });
    try {
      assert.throws(
        () => latestValidGithubStarsSnapshot(dir, '2026-09-04'),
        /repository must be koala73\/worldmonitor/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed and filename-mismatched capture dates', () => {
    const malformed = fixtureDir({
      'github-stars-2026-09-03.json': snapshot('2026-02-30', 42),
    });
    const mismatched = fixtureDir({
      'github-stars-2026-09-03.json': snapshot('2026-09-02', 42),
    });
    try {
      assert.throws(
        () => latestValidGithubStarsSnapshot(malformed, '2026-09-04'),
        /capturedAt must be a real YYYY-MM-DD calendar date/,
      );
      assert.throws(
        () => latestValidGithubStarsSnapshot(mismatched, '2026-09-04'),
        /capturedAt 2026-09-02 does not match filename date 2026-09-03/,
      );
    } finally {
      rmSync(malformed, { recursive: true, force: true });
      rmSync(mismatched, { recursive: true, force: true });
    }
  });

  it('rejects snapshots captured after the current UTC date', () => {
    const dir = fixtureDir({
      'github-stars-2026-09-05.json': snapshot('2026-09-05', 42),
    });
    try {
      assert.throws(
        () => latestValidGithubStarsSnapshot(dir, '2026-09-04'),
        /capturedAt 2026-09-05 is in the future/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds with a snapshot past the freshness bound but rejects it for publishing', () => {
    const dir = fixtureDir({
      'github-stars-2026-07-01.json': snapshot('2026-07-01', 42),
    });
    try {
      // 2026-07-01 is 65 days before 2026-09-04. A pinned checkout must still
      // build (#11050); publishing must not ship the rotting figure (#7641).
      const found = latestValidGithubStarsSnapshot(dir, '2026-09-04');
      assert.equal(found.stargazers_count, 42);
      assert.throws(
        () => assertGithubStarsSnapshotFresh(found, '2026-09-04'),
        /github-stars-2026-07-01\.json is 65 days old \(max \d+\) as of 2026-09-04; run npm run freeze:github-stars/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a snapshot exactly at the freshness bound', () => {
    const capturedAt = '2026-07-21'; // 45 days before 2026-09-04
    const dir = fixtureDir({
      [`github-stars-${capturedAt}.json`]: snapshot(capturedAt, 42),
    });
    try {
      const found = latestValidGithubStarsSnapshot(dir, '2026-09-04');
      assert.equal(found.stargazers_count, 42);
      assert.equal(found.snapshotFile, `github-stars-${capturedAt}.json`);
      assert.doesNotThrow(() => assertGithubStarsSnapshotFresh(found, '2026-09-04'));
      assert.throws(() => assertGithubStarsSnapshotFresh(found, '2026-09-05'), /46 days old/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The refresh cron and the staleness ceiling are one contract (mirrors the
  // pulse cadence guard in tests/crawlable-corpus.test.mjs): relaxing one
  // alone silently reopens the rotting-figure gap from #7641.
  it('keeps the star-snapshot staleness ceiling within reach of the refresh cron', () => {
    const cron = githubStarsRefreshWorkflow.match(/^\s*- cron: '([^']+)'/m)?.[1];
    assert.ok(cron, 'the star refresh workflow must declare a cron schedule');

    const [, , dayOfMonth, month, dayOfWeek] = cron.split(/\s+/);
    assert.equal(dayOfMonth, '1', 'the monthly refresh must run on the first day');
    assert.equal(month, '*', 'the monthly refresh must run every month');
    assert.equal(dayOfWeek, '*', 'the monthly refresh must not be limited to a weekday');
    const cadenceDays = 31;

    assert.ok(
      MAX_GITHUB_STARS_SNAPSHOT_AGE_DAYS > cadenceDays,
      `the ${MAX_GITHUB_STARS_SNAPSHOT_AGE_DAYS}-day ceiling must exceed the ${cadenceDays}-day refresh cadence, or a healthy refresh cycle blocks publishing`,
    );
    assert.ok(
      MAX_GITHUB_STARS_SNAPSHOT_AGE_DAYS <= cadenceDays * 2,
      `the ${MAX_GITHUB_STARS_SNAPSHOT_AGE_DAYS}-day ceiling tolerates more than two missed ${cadenceDays}-day refreshes; the published figure would rot that long`,
    );
  });

  it('keeps a prior snapshot so corrupt-newest fallback survives refresh pruning', () => {
    assert.match(
      githubStarsRefreshWorkflow,
      /\| tail -n \+3 \\/,
      'refresh pruning must retain the two newest snapshots',
    );
  });

  it('fails loudly when the monthly snapshot PR was closed without merging', () => {
    assert.match(githubStarsRefreshWorkflow, /gh pr view "\$existing_pr" --json state --jq \.state/);
    assert.match(githubStarsRefreshWorkflow, /if \[ "\$existing_state" = "CLOSED" \]; then[\s\S]*exit 1/);
    assert.match(githubStarsRefreshWorkflow, /::error title=Closed unmerged star-snapshot PR/);
  });

  it('builds the InteractionCounter shape the homepage publishes', () => {
    assert.deepEqual(starsInteractionCounter({ stargazers_count: 85478 }), {
      '@type': 'InteractionCounter',
      interactionType: 'https://schema.org/LikeAction',
      name: 'GitHub stars',
      userInteractionCount: 85478,
    });
  });
});

describe('freeze-github-stars', () => {
  it('throws without writing on non-OK status or invalid counts', async () => {
    const { freezeGithubStars } = await import('../scripts/freeze-github-stars.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'wm-freeze-'));
    try {
      const badStatus = () => Promise.resolve({ ok: false, status: 403 });
      await assert.rejects(
        freezeGithubStars({ fetchImpl: badStatus, outputDir: dir, today: '2026-09-03' }),
        /403/,
      );
      const badCount = () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      await assert.rejects(
        freezeGithubStars({ fetchImpl: badCount, outputDir: dir, today: '2026-09-03' }),
        /no stargazers_count/,
      );
      assert.equal(readdirSync(dir).length, 0, 'failed freezes must not write snapshots');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the snapshot shape on a valid payload', async () => {
    const { freezeGithubStars } = await import('../scripts/freeze-github-stars.mjs');
    const { readFileSync, readdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'wm-freeze-'));
    try {
      const ok = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ stargazers_count: 42 }) });
      const { path, snapshot } = await freezeGithubStars({ fetchImpl: ok, outputDir: dir, today: '2026-09-03' });
      assert.deepEqual(snapshot, { repository: 'koala73/worldmonitor', stargazers_count: 42, capturedAt: '2026-09-03' });
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), snapshot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('injectStarsInteractionCounter', () => {
  const wrap = (node) =>
    `<html><head><script type="application/ld+json">${JSON.stringify(node)}</script></head><body></body></html>`;

  it('populates the #software node and never double-injects', async () => {
    const { injectStarsInteractionCounter } = await import('../scripts/github-stars-snapshot.mjs');
    const page = {
      '@context': 'https://schema.org',
      '@type': 'SoftwareApplication',
      '@id': 'https://www.worldmonitor.app/#software',
    };
    const first = injectStarsInteractionCounter(wrap(page), { stargazers_count: 42 });
    assert.equal(first.injected, true);
    assert.match(first.html, /"userInteractionCount": 42/);
    const second = injectStarsInteractionCounter(first.html, { stargazers_count: 43 });
    assert.equal(second.injected, false);
    assert.match(second.html, /"userInteractionCount": 42/);
  });

  it('leaves pages without a #software node untouched', async () => {
    const { injectStarsInteractionCounter } = await import('../scripts/github-stars-snapshot.mjs');
    const html = wrap({ '@context': 'https://schema.org', '@type': 'WebPage' });
    const { html: next, injected } = injectStarsInteractionCounter(html, { stargazers_count: 1 });
    assert.equal(injected, false);
    assert.equal(next, html);
  });
});

describe('github stars publishing check', () => {
  it('exits non-zero for a stale snapshot and passes for a fresh one', () => {
    const root = mkdtempSync(join(tmpdir(), 'wm-stars-check-'));
    try {
      const snapshotsDir = join(root, 'docs', 'snapshots');
      mkdirSync(snapshotsDir, { recursive: true });
      const check = () => execFileSync(
        process.execPath,
        [new URL('../scripts/github-stars-snapshot.mjs', import.meta.url).pathname],
        { cwd: root, encoding: 'utf8', stdio: 'pipe' },
      );
      const stale = new Date(Date.now() - (MAX_GITHUB_STARS_SNAPSHOT_AGE_DAYS + 5) * 86_400_000)
        .toISOString().slice(0, 10);
      writeFileSync(join(snapshotsDir, `github-stars-${stale}.json`), snapshot(stale, 7));
      assert.throws(check, { status: 1, stderr: new RegExp(`github-stars-${stale}\\.json is \\d+ days old`) });

      const today = new Date().toISOString().slice(0, 10);
      writeFileSync(join(snapshotsDir, `github-stars-${today}.json`), snapshot(today, 8));
      assert.match(check(), /GitHub star snapshot is fresh/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  // A release tag is published from an immutable tree, sometimes days after
  // it was cut (v2.11.9: tagged 2026-11-26, published 2026-12-05). The
  // publishing workflows pin the reference date to the tagged commit, so the
  // check asks whether the snapshot was fresh when the release was cut.
  it('measures age against SNAPSHOT_FRESHNESS_AS_OF when the workflow pins it', () => {
    const root = mkdtempSync(join(tmpdir(), 'wm-stars-as-of-'));
    try {
      const snapshotsDir = join(root, 'docs', 'snapshots');
      mkdirSync(snapshotsDir, { recursive: true });
      writeFileSync(join(snapshotsDir, 'github-stars-2026-01-01.json'), snapshot('2026-01-01', 7));
      const check = (asOf) => execFileSync(
        process.execPath,
        [new URL('../scripts/github-stars-snapshot.mjs', import.meta.url).pathname],
        { cwd: root, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, SNAPSHOT_FRESHNESS_AS_OF: asOf } },
      );
      assert.match(check('2026-01-20'), /GitHub star snapshot is fresh/);
      assert.throws(() => check('2026-03-01'), {
        status: 1,
        stderr: /github-stars-2026-01-01\.json is 59 days old .*as of 2026-03-01/,
      });
      for (const invalid of ['yesterday', '2026-02-30', '2026-01-20T00:00:00Z']) {
        assert.throws(() => check(invalid), { status: 1, stderr: /SNAPSHOT_FRESHNESS_AS_OF/ });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
