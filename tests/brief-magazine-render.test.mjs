// Shape tests for the deterministic brief magazine renderer.
//
// The renderer is pure — same envelope in, same HTML out. These tests
// pin down the page-sequence rules that the rest of the pipeline
// (edge route, dashboard panel, email teaser, carousel, Tauri reader)
// depends on. If one of these breaks, every consumer gets confused.
//
// The forbidden-field guard protects the invariant that the renderer
// only ever interpolates `envelope.data.*` fields. We prove this two
// ways: (1) assert known field-name TOKENS (JSON keys like
// `"importanceScore":`) never appear in the output, and (2) inject
// sentinels into non-`data` locations of the envelope and assert the
// sentinels are absent. The earlier version of this test matched bare
// substrings like "openai" / "claude" / "gemini", which false-fails
// on any legitimate story covering those companies.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderBriefMagazine } from '../server/_shared/brief-render.js';
import { BRIEF_ENVELOPE_VERSION } from '../shared/brief-envelope.js';

/**
 * @typedef {import('../shared/brief-envelope.js').BriefEnvelope} BriefEnvelope
 * @typedef {import('../shared/brief-envelope.js').BriefStory} BriefStory
 * @typedef {import('../shared/brief-envelope.js').BriefThread} BriefThread
 */

// ── Fixtures ─────────────────────────────────────────────────────────────────

/** @returns {BriefStory} */
function story(overrides = {}) {
  return {
    category: 'Energy',
    country: 'IR',
    threatLevel: 'high',
    headline: 'Iran declares Strait of Hormuz open. Oil drops more than 9%.',
    description:
      'Tehran publicly reopened the Strait of Hormuz to commercial shipping today.',
    source: 'Multiple wires',
    sourceUrl: 'https://example.com/hormuz-open',
    // v4: clusterId required. Tests that exercise clusterId-specific
    // failure modes override this field directly. Default fixture must
    // remain a VALID v4 envelope so the bulk of the suite keeps testing
    // rendering, not validation.
    clusterId: 'cluster-energy-hormuz-001',
    whyMatters:
      'Hormuz is roughly a fifth of global seaborne oil — a 9% move in a single session is a repricing, not a wobble.',
    ...overrides,
  };
}

/** @returns {BriefThread} */
function thread(tag, teaser) {
  return { tag, teaser };
}

/**
 * @param {Partial<import('../shared/brief-envelope.js').BriefData>} overrides
 * @returns {BriefEnvelope}
 */
function envelope(overrides = {}) {
  const data = {
    user: { name: 'Elie', tz: 'UTC' },
    issue: '17.04',
    date: '2026-04-17',
    dateLong: '17 April 2026',
    digest: {
      greeting: 'Good evening.',
      lead: 'The most impactful development today is the reopening of the Strait of Hormuz.',
      numbers: { clusters: 278, multiSource: 21, surfaced: 4 },
      threads: [
        thread('Energy', 'Iran reopens the Strait of Hormuz.'),
        thread('Diplomacy', 'Israel\u2013Lebanon ceasefire takes effect.'),
        thread('Maritime', 'US military expands posture against Iran-linked shipping.'),
        thread('Humanitarian', 'A record year at sea for Rohingya refugees.'),
      ],
      signals: [
        'Adherence to the Israel\u2013Lebanon ceasefire in the first 72 hours.',
        'Long-term stability of commercial shipping through Hormuz.',
      ],
    },
    stories: [
      story(),
      story({ country: 'IL', category: 'Diplomacy' }),
      story({ country: 'US', category: 'Maritime', threatLevel: 'critical' }),
      story({ country: 'MM', category: 'Humanitarian' }),
    ],
    ...overrides,
  };
  return {
    version: BRIEF_ENVELOPE_VERSION,
    issuedAt: 1_700_000_000_000,
    data,
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** @param {string} html */
function pageCount(html) {
  const matches = html.match(/<section class="page/g);
  return matches ? matches.length : 0;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('renderBriefMagazine — page sequence', () => {
  it('default case: cover + 4 digest pages + N stories + back cover = N + 6', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    assert.equal(pageCount(html), env.data.stories.length + 6);
  });

  it('omits the Signals page when signals is empty', () => {
    const env = envelope({
      digest: {
        ...envelope().data.digest,
        signals: [],
      },
    });
    const html = renderBriefMagazine(env);
    // cover + greeting + numbers + threads + N stories + back = N + 5
    assert.equal(pageCount(html), env.data.stories.length + 5);
    assert.ok(!html.includes('Digest / 04'), 'Signals page label should not appear');
    assert.ok(!html.includes('Signals To Watch'), 'Signals heading should not appear');
  });

  it('splits On The Desk into 03a + 03b when threads.length > 6', () => {
    const manyThreads = Array.from({ length: 8 }, (_, i) =>
      thread(`Tag${i}`, `Teaser number ${i}.`),
    );
    const env = envelope({
      digest: { ...envelope().data.digest, threads: manyThreads },
    });
    const html = renderBriefMagazine(env);
    assert.ok(html.includes('Digest / 03a'), 'must emit 03a label');
    assert.ok(html.includes('Digest / 03b'), 'must emit 03b label');
    assert.ok(!html.includes('Digest / 03 \u2014 On The Desk'), 'must not emit the single-page label');
    // cover + greeting + numbers + 03a + 03b + signals + N stories + back = N + 7
    assert.equal(pageCount(html), env.data.stories.length + 7);
  });

  it('splits On The Desk even when signals is empty (still two threads pages)', () => {
    const manyThreads = Array.from({ length: 10 }, (_, i) =>
      thread(`Tag${i}`, `Teaser ${i}.`),
    );
    const env = envelope({
      digest: { ...envelope().data.digest, threads: manyThreads, signals: [] },
    });
    const html = renderBriefMagazine(env);
    // cover + greeting + numbers + 03a + 03b + N stories + back = N + 6
    assert.equal(pageCount(html), env.data.stories.length + 6);
    assert.ok(html.includes('03a'));
    assert.ok(html.includes('03b'));
  });

  it('alternates story palette starting with light', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    const storyMatches = [...html.matchAll(/<section class="page story (light|dark)"/g)];
    assert.equal(storyMatches.length, env.data.stories.length);
    storyMatches.forEach((m, i) => {
      const expected = i % 2 === 0 ? 'light' : 'dark';
      assert.equal(m[1], expected, `story ${i + 1} palette`);
    });
  });

  it('zero-pads the surfaced stat and story rank numbers', () => {
    const env = envelope({
      digest: { ...envelope().data.digest, numbers: { clusters: 5, multiSource: 2, surfaced: 4 } },
    });
    const html = renderBriefMagazine(env);
    assert.ok(html.includes('<div class="stat-num">04</div>'));
    assert.ok(html.includes('<div class="rank-ghost">01</div>'));
    assert.ok(html.includes('<div class="rank-ghost">04</div>'));
  });
});

describe('renderBriefMagazine — chrome invariants', () => {
  it('logo symbol is emitted exactly once; all placements reference it via <use>', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    const symbolDefs = html.match(/<symbol id="wm-logo-core"/g) || [];
    assert.equal(symbolDefs.length, 1, 'exactly one symbol definition');

    // 1 cover + 4 digest pages + N story chromes + 1 back cover = N + 6 logo references
    const useRefs = html.match(/<use href="#wm-logo-core"\s*\/>/g) || [];
    const expected = 1 + 4 + env.data.stories.length + 1;
    assert.equal(useRefs.length, expected);

    // Every reference still carries the aria label for a11y.
    const ariaLabels = html.match(/aria-label="WorldMonitor"/g) || [];
    assert.equal(ariaLabels.length, expected);
  });

  it('every page is full-bleed (100vw / 100vh declared in the shared stylesheet)', () => {
    const html = renderBriefMagazine(envelope());
    assert.ok(/\.page\s*\{[^}]*flex:\s*0\s*0\s*100vw/.test(html));
    assert.ok(/\.page\s*\{[^}]*height:\s*100vh/.test(html));
  });

  it('caps desktop magazine typography and allows long editorial text to wrap', () => {
    const html = renderBriefMagazine(envelope());

    assert.match(html, /\.digest h2\s*\{[^}]*font-size:\s*clamp\(54px,\s*7vw,\s*112px\)/);
    assert.match(html, /\.story h3\s*\{[^}]*font-size:\s*clamp\(44px,\s*5vw,\s*86px\)/);
    assert.match(html, /\.digest blockquote\s*\{[^}]*font-size:\s*clamp\(20px,\s*2vw,\s*34px\)/);
    assert.match(html, /\.story \.desc\s*\{[^}]*font-size:\s*clamp\(17px,\s*1\.55vw,\s*28px\)/);
    assert.match(html, /\.story \.callout \.note\s*\{[^}]*overflow-wrap:\s*anywhere/);
  });

  it('emits the dot-navigation container and digest-index dataset', () => {
    const html = renderBriefMagazine(envelope());
    assert.ok(html.includes('id="navDots"'));
    const m = html.match(/data-digest-indexes='(\[[^']+\])'/);
    assert.ok(m, 'deck must expose digest indexes to nav script');
    const arr = JSON.parse(m[1]);
    assert.ok(Array.isArray(arr));
    assert.equal(arr.length, 4, 'default envelope has 4 digest pages');
    assert.ok(arr.every((n) => typeof n === 'number'), 'digest indexes are numbers only');
  });

  it('each story page has a three-tag row (category, country, threat level)', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    const tagRows = html.match(/<div class="tag-row">([\s\S]*?)<\/div>\s*<h3/g) || [];
    assert.equal(tagRows.length, env.data.stories.length);
    for (const row of tagRows) {
      const tags = row.match(/<span class="tag[^"]*">/g) || [];
      assert.equal(tags.length, 3, `expected 3 tags, got ${tags.length} in ${row}`);
    }
  });

  it('page numbers are 1-indexed and count up to the total', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    const total = pageCount(html);
    const nums = [...html.matchAll(/<div class="page-number mono">(\d{2}) \/ (\d{2})<\/div>/g)];
    assert.equal(nums.length, total);
    nums.forEach((m, i) => {
      assert.equal(Number(m[1]), i + 1);
      assert.equal(Number(m[2]), total);
    });
  });

  // Layout geometry is asserted in a browser by e2e/brief-magazine.spec.ts
  // ("chrome stays clear of page content"). That spec is not in a CI
  // shard, so this pins the CSS it depends on.
  it('keeps the digest running head and text clear of the counter and pager', () => {
    const html = renderBriefMagazine(envelope());
    const css = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    // The running-head reservation assumes a 7-character "NN / NN" counter
    // in the head's own mono face and size, at 0.2em tracking.
    for (const m of html.matchAll(/<div class="page-number mono">([^<]*)<\/div>/g)) {
      assert.equal(m[1].length, 7, `counter "${m[1]}" must stay 7 characters`);
    }
    assert.match(css, /\.page-number \{\s*position: absolute; top: 5vh; inset-inline-end: 4vw;[\s\S]*?letter-spacing: 0\.2em;/);
    assert.match(
      css,
      /\.digest \.running-head \{[^}]*font-family: 'IBM Plex Mono', monospace; font-size: max\(11px, 0\.85vw\);[^}]*padding-inline-end: calc\(7ch \+ 1\.4em - 2vw \+ 1em\);/,
    );
    // Digest copy stops above the fixed pager pill instead of scrolling under it.
    assert.match(css, /\.digest \{[^}]*border-bottom: var\(--pager-band\) solid transparent;/);
    assert.match(css, /\.nav-dots \{[^}]*bottom: var\(--pager-bottom\);[^}]*padding: var\(--pager-pad-y\) 1\.4vw;/);
    // An empty pager (before or without NAV_SCRIPT) is not a bare grey bar.
    assert.match(css, /\.nav-dots:empty \{ display: none; \}/);
  });

  it('applies .crit highlight to critical and high threat levels only', () => {
    const env = envelope({
      stories: [
        story({ threatLevel: 'critical' }),
        story({ threatLevel: 'high' }),
        story({ threatLevel: 'medium' }),
        story({ threatLevel: 'low' }),
      ],
    });
    const html = renderBriefMagazine(env);
    // "Critical" and "High" tags get the .crit class; "Medium" and "Low" do not.
    assert.ok(html.includes('<span class="tag crit">Critical</span>'));
    assert.ok(html.includes('<span class="tag crit">High</span>'));
    assert.ok(html.includes('<span class="tag">Medium</span>'));
    assert.ok(html.includes('<span class="tag">Low</span>'));
  });

  it('fills the light-page .crit tag in ink so its paper text stays readable', () => {
    const css = renderBriefMagazine(envelope()).match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    const rule = css.match(/\.story \.tag\.crit \{([^}]*)\}/)?.[1] ?? '';
    // currentColor resolves to the rule's own color (--paper), which would
    // paint the fill and border the same colour as the text.
    assert.doesNotMatch(rule, /currentColor/);
    assert.match(rule, /background: var\(--paper-ink\);/);
    assert.match(rule, /color: var\(--paper\);/);
    assert.match(rule, /border-color: var\(--paper-ink\);/);
  });
});

describe('renderBriefMagazine — envelope internals never leak into HTML', () => {
  // Structural invariant: the renderer only reads `envelope.data.*`.
  // We verify this two ways: (1) field-name tokens that only appear in
  // upstream seed data (importanceScore, etc.) never leak; (2) sentinel
  // values injected into non-data envelope locations are absent from
  // the output.

  it('does not emit upstream seed field-name tokens as JSON keys or bare names', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    // Field-name tokens — these are structural keys that would only
    // appear if the renderer accidentally interpolated an envelope
    // object (e.g. JSON.stringify(envelope)). Free-text content
    // cannot plausibly emit `"importanceScore":` or `_seed`.
    const forbiddenKeys = [
      '"importanceScore"',
      '"primaryLink"',
      '"pubDate"',
      '"generatedAt"',
      '"briefModel"',
      '"briefProvider"',
      '"fetchedAt"',
      '"recordCount"',
      '"_seed"',
    ];
    for (const token of forbiddenKeys) {
      assert.ok(!html.includes(token), `forbidden token ${token} appeared in HTML`);
    }
  });

  it('validator rejects extension fields on envelope root (importanceScore, _seed, etc.)', () => {
    // Stricter than "renderer does not interpolate them". Forbidden
    // fields must be impossible to PERSIST in the envelope at all —
    // the renderer runs after they are already written to Redis, so
    // the only place the invariant can live is the validator at
    // write + read time.
    const env = /** @type {any} */ ({
      ...envelope(),
      importanceScore: 999,
      primaryLink: 'https://example.com',
      pubDate: 123,
      _seed: { version: 1, fetchedAt: 0 },
    });
    assert.throws(() => renderBriefMagazine(env), /envelope has unexpected key/);
  });

  it('HTML-escapes user-provided content (no raw angle brackets from stories)', () => {
    const env = envelope({
      stories: [
        story({
          headline: 'Something with <script>alert(1)</script> in it',
          whyMatters: 'Why matters with <img src=x> attempt',
        }),
        ...envelope().data.stories.slice(1),
      ],
    });
    const html = renderBriefMagazine(env);
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(!html.includes('<img src=x>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  // #8402: personalised /api/brief/{userId}/{issueDate} renders through the
  // same renderBriefMagazine path. Minting an HMAC URL was out of reach for
  // the pentest, so pin the escape invariant here without a signed URL —
  // every string envelope field that is interpolated must survive as text.
  it('HTML-escapes metacharacters in every interpolated envelope string field (#8402)', () => {
    const payload = `"><img src=x onerror=alert(1)>'&<>`;
    const escaped = '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#39;&amp;&lt;&gt;';
    const env = envelope({
      user: { name: `Name ${payload}`, tz: `TZ${payload}` },
      issue: `17.${payload}`,
      dateLong: `17 April ${payload}`,
      digest: {
        greeting: `Good evening ${payload}.`,
        lead: `Lead ${payload}`,
        numbers: { clusters: 1, multiSource: 1, surfaced: 1 },
        threads: [{ tag: `Tag ${payload}`, teaser: `Teaser ${payload}` }],
        signals: [`Signal ${payload}`],
      },
      stories: [
        story({
          category: `Cat ${payload}`,
          country: 'XX',
          threatLevel: 'high',
          headline: `Headline ${payload}`,
          description: `Description ${payload}`,
          source: `Source ${payload}`,
          sourceUrl: 'https://example.com/ok',
          clusterId: 'cluster-escape-test-001',
          whyMatters: `Why ${payload}`,
        }),
      ],
    });

    const html = renderBriefMagazine(env);

    // Raw hostile sequences must never appear as live markup. Substrings like
    // `onerror=alert` still occur inside escaped text (&lt;img … onerror=…),
    // which is correct — assert the attacker angle-bracket form is gone instead.
    // Do not ban bare `<script>`: the magazine legitimately loads fonts/tracker
    // scripts; ban only the payload's unescaped img form and live onerror attrs.
    assert.equal(html.includes(payload), false, 'raw metacharacter payload must not appear');
    assert.equal(html.includes('<img src=x'), false);
    assert.ok(
      !/<img\b[^>]*\bonerror\s*=/i.test(html),
      'must not contain a live img-onerror attribute',
    );

    // Each interpolated field must appear in escaped form at least once.
    // `user.name` is validated on the envelope but not currently rendered into
    // the magazine HTML — still poison it so a future interpolation cannot
    // land unescaped. `user.tz` and the rest are rendered.
    assert.ok(html.includes(escaped), 'escaped payload must appear for interpolated fields');
    assert.equal(html.includes(`Name ${payload}`), false);
    for (const fragment of [
      `TZ${escaped}`,
      `17.${escaped}`,
      `17 April ${escaped}`,
      `Good evening ${escaped}`,
      `Lead ${escaped}`,
      `Tag ${escaped}`,
      `Teaser ${escaped}`,
      `Signal ${escaped}`,
      `Cat ${escaped}`,
      `Headline ${escaped}`,
      `Description ${escaped}`,
      `Source ${escaped}`,
      `Why ${escaped}`,
    ]) {
      assert.ok(html.includes(fragment), `expected escaped fragment: ${fragment.slice(0, 40)}…`);
    }
  });
});

describe('renderBriefMagazine — envelope validation', () => {
  it('throws when envelope is not an object', () => {
    assert.throws(() => renderBriefMagazine(/** @type {any} */ (null)), /must be an object/);
    assert.throws(() => renderBriefMagazine(/** @type {any} */ ('string')), /must be an object/);
  });

  it('throws when version is outside the supported set', () => {
    const env = /** @type {any} */ ({ ...envelope(), version: 99 });
    assert.throws(
      () => renderBriefMagazine(env),
      /is not in supported set/,
    );
  });

  it('throws when issuedAt is missing or non-finite', () => {
    const env = /** @type {any} */ ({ ...envelope() });
    delete env.issuedAt;
    assert.throws(() => renderBriefMagazine(env), /issuedAt/);
  });

  it('throws when envelope.data is missing', () => {
    const env = /** @type {any} */ ({ version: BRIEF_ENVELOPE_VERSION, issuedAt: 0 });
    assert.throws(() => renderBriefMagazine(env), /envelope\.data is required/);
  });

  it('throws when envelope.data.date is not YYYY-MM-DD', () => {
    const env = envelope();
    env.data.date = '04/17/2026';
    assert.throws(() => renderBriefMagazine(env), /YYYY-MM-DD/);
  });

  it('throws when digest.signals is missing', () => {
    const env = /** @type {any} */ (envelope());
    delete env.data.digest.signals;
    assert.throws(() => renderBriefMagazine(env), /digest\.signals must be an array/);
  });

  it('throws when digest.threads is missing', () => {
    const env = /** @type {any} */ (envelope());
    delete env.data.digest.threads;
    assert.throws(() => renderBriefMagazine(env), /digest\.threads must be an array/);
  });

  it('throws when digest.numbers.clusters is missing', () => {
    const env = /** @type {any} */ (envelope());
    delete env.data.digest.numbers.clusters;
    assert.throws(() => renderBriefMagazine(env), /digest\.numbers\.clusters/);
  });

  it('throws when a story has an invalid threatLevel', () => {
    const env = envelope();
    /** @type {any} */ (env.data.stories[0]).threatLevel = 'moderate';
    assert.throws(
      () => renderBriefMagazine(env),
      /threatLevel must be one of critical\|high\|medium\|low/,
    );
  });

  it('throws when stories is empty', () => {
    const env = envelope({ stories: [] });
    assert.throws(() => renderBriefMagazine(env), /stories must be a non-empty array/);
  });

  it('throws when a story carries an extension field (importanceScore, etc.)', () => {
    const env = envelope();
    /** @type {any} */ (env.data.stories[0]).importanceScore = 999;
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[0\] has unexpected key "importanceScore"/,
    );
  });

  it('throws when envelope.data carries an extra key', () => {
    const env = /** @type {any} */ (envelope());
    env.data.primaryLink = 'https://leak.example/story';
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data has unexpected key "primaryLink"/,
    );
  });

  it('throws when digest.numbers carries an extra key', () => {
    const env = /** @type {any} */ (envelope());
    env.data.digest.numbers.fetchedAt = Date.now();
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.digest\.numbers has unexpected key "fetchedAt"/,
    );
  });

  it('throws when digest.numbers.surfaced does not equal stories.length', () => {
    // Cover copy ("N threads that shaped the world today") and the
    // at-a-glance stat both surface this count; the validator must
    // keep them in lockstep so no brief can ship a self-contradictory
    // number.
    const env = envelope();
    env.data.digest.numbers.surfaced = 99;
    assert.throws(
      () => renderBriefMagazine(env),
      /surfaced=99 must equal.*stories\.length=4/,
    );
  });
});

describe('BRIEF_ENVELOPE_VERSION', () => {
  it('is the literal 4 (bump requires cross-producer coordination)', () => {
    // Bumped 3 → 4 (2026-05-06, Sprint 1 canonical contract) when
    // BriefStory gained the required `clusterId` field. v1-v3
    // envelopes still in the 7-day TTL window remain readable — see
    // SUPPORTED_ENVELOPE_VERSIONS = [1, 2, 3, 4] — but composers
    // ONLY ever emit version=4 from this point. clusterId is the
    // stable rep `hash` (mergedHashes[0]) per the Sprint-1 plan;
    // U3 wires the value, U1 (this commit) only adds the schema +
    // assertion plumbing.
    assert.equal(BRIEF_ENVELOPE_VERSION, 4);
  });
});

describe('renderBriefMagazine — v3 publicLead field (Codex Round-3 Medium #2)', () => {
  it('accepts a v3 envelope with publicLead', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.publicLead = 'A non-personalised editorial lead for share-URL surface readers.';
    // Should NOT throw — publicLead is now an allowed digest key.
    const html = renderBriefMagazine(env);
    assert.ok(typeof html === 'string' && html.length > 0);
  });

  it('rejects a publicLead that is not a non-empty string', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.publicLead = 42;
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.digest\.publicLead, when present, must be a non-empty string/,
    );
  });

  it('accepts a v2 envelope still in TTL window without publicLead (back-compat)', () => {
    // v2 envelopes already in Redis at v3 rollout MUST keep rendering
    // — SUPPORTED_ENVELOPE_VERSIONS = [1, 2, 3]. publicLead is
    // optional; absence is the v2 shape.
    const env = envelope();
    env.version = 2;
    delete env.data.digest.publicLead;
    const html = renderBriefMagazine(env);
    assert.ok(typeof html === 'string' && html.length > 0);
  });

  it('rejects an envelope with an unknown digest key (closed-key-set still enforced)', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.synthesisLevel = 1;  // would-be ad-hoc metadata
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.digest has unexpected key "synthesisLevel"/,
    );
  });
});

describe('renderBriefMagazine — v4 clusterId field (Sprint 1 canonical contract)', () => {
  /**
   * Build a v4-shaped envelope: every story carries `clusterId`. The
   * default `envelope()` factory already produces v4 (since the v3→v4
   * bump in this PR), so v4Envelope() is a thin alias that exists
   * mostly to make the back-compat shape contrast obvious.
   */
  function v4Envelope() {
    return envelope();
  }

  /**
   * Build a v3-shaped envelope (no clusterId on stories). Emulates
   * what's still resident in Redis under the 7-day brief TTL at the
   * moment the v4 renderer deploys — the renderer must keep accepting
   * the v3 shape for the full back-compat window before
   * SUPPORTED_ENVELOPE_VERSIONS can shrink. Mirrors the v1 back-compat
   * pattern below.
   */
  function v3Envelope() {
    const v4 = v4Envelope();
    const stories = v4.data.stories.map(({ clusterId: _ignore, ...rest }) => rest);
    return /** @type {any} */ ({ ...v4, version: 3, data: { ...v4.data, stories } });
  }

  it('accepts a v4 envelope where every story carries a non-empty clusterId', () => {
    const env = v4Envelope();
    const html = renderBriefMagazine(env);
    assert.ok(typeof html === 'string' && html.length > 0);
  });

  it('rejects a v4 envelope when ANY story is missing clusterId', () => {
    const env = v4Envelope();
    /** @type {any} */ (env.data.stories[0]).clusterId = undefined;
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[0\]\.clusterId must be a non-empty string on v4\+ envelopes/,
    );
  });

  it('rejects a v4 envelope when clusterId is the empty string', () => {
    const env = v4Envelope();
    /** @type {any} */ (env.data.stories[1]).clusterId = '';
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[1\]\.clusterId must be a non-empty string on v4\+ envelopes/,
    );
  });

  it('rejects a v4 envelope when clusterId is a non-string type', () => {
    const env = v4Envelope();
    /** @type {any} */ (env.data.stories[0]).clusterId = 12345;
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[0\]\.clusterId must be a non-empty string on v4\+ envelopes/,
    );
  });

  // Characterization snapshot: v3 envelopes still in the 7-day TTL
  // window MUST keep rendering after the v4 bump — this is the
  // back-compat regression guard. If a future change tightens
  // assertBriefEnvelope to refuse the absence of clusterId on v3,
  // this test fails loudly. The 7d brief TTL covers every downstream
  // TTL (story:track:v1 7d, digest:accumulator:v1 shorter, panel
  // circuit-breaker shorter), so we don't need a longer window here.
  it('accepts a v3 envelope WITHOUT clusterId on any story (7d TTL back-compat)', () => {
    const env = v3Envelope();
    const html = renderBriefMagazine(env);
    assert.ok(typeof html === 'string' && html.length > 0);
    // Sanity: the rendered HTML still emits a source line per story.
    const labelCount = (html.match(/<div class="source">/g) ?? []).length;
    assert.equal(labelCount, env.data.stories.length);
  });

  it('rejects a v3 envelope where a story carries an empty-string clusterId (defence-in-depth)', () => {
    // A v3 envelope shouldn't carry clusterId at all; if a composer
    // bug somehow stamps an empty string, surface it loudly rather
    // than poisoning the dedup key in U4.
    const env = v3Envelope();
    /** @type {any} */ (env.data.stories[0]).clusterId = '';
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[0\]\.clusterId, when present on v3, must be a non-empty string/,
    );
  });

  // Codex PR #3614 P2 regression — sourceUrl is required on v2+, not
  // just on the latest version. Pre-fix (`env.version === BRIEF_ENVELOPE_VERSION`)
  // exempted v2 + v3 envelopes from the required-sourceUrl check after
  // the v4 bump, contradicting the v2+ contract. Tests below lock in
  // the corrected `env.version >= 2` semantic.
  it('rejects a v3 envelope where a story is missing sourceUrl (Codex PR #3614 P2)', () => {
    const env = v3Envelope();
    /** @type {any} */ (env.data.stories[0]).sourceUrl = undefined;
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[0\]\.sourceUrl/,
    );
  });

  it('rejects a v2-shaped envelope where a story is missing sourceUrl (Codex PR #3614 P2)', () => {
    // v2 envelopes don't carry publicLead/publicSignals/publicThreads
    // (that's v3) and don't carry clusterId (that's v4). Build the v2
    // shape from v3Envelope by stripping v3-only public-share fields.
    const v3 = v3Envelope();
    const v2Stories = v3.data.stories.map(({ ...rest }) => rest);
    const v2 = /** @type {any} */ ({
      ...v3,
      version: 2,
      data: { ...v3.data, stories: v2Stories },
    });
    delete v2.data.publicLead;
    delete v2.data.publicSignals;
    delete v2.data.publicThreads;
    /** @type {any} */ (v2.data.stories[0]).sourceUrl = undefined;
    assert.throws(
      () => renderBriefMagazine(v2),
      /envelope\.data\.stories\[0\]\.sourceUrl/,
    );
  });

  it('accepts a v3 envelope where every story has a valid sourceUrl (positive control)', () => {
    const env = v3Envelope();
    const html = renderBriefMagazine(env);
    assert.ok(typeof html === 'string' && html.length > 0);
  });

  it('accepts a v5 envelope that carries a valid lang', () => {
    for (const lang of ['fr', 'zh-TW', 'pt']) {
      const env = /** @type {any} */ ({ ...v4Envelope(), version: 5, lang });
      const html = renderBriefMagazine(env);
      assert.ok(typeof html === 'string' && html.length > 0, lang);
    }
  });

  it('rejects a v5 envelope without lang', () => {
    const env = /** @type {any} */ ({ ...v4Envelope(), version: 5 });
    assert.throws(() => renderBriefMagazine(env), /envelope\.lang must be/);
  });

  it('rejects a v5 envelope whose lang is "en" or malformed', () => {
    for (const lang of ['en', 'FR', 'fr-tw', 'french', '', 7, 'fr"><script>']) {
      const env = /** @type {any} */ ({ ...v4Envelope(), version: 5, lang });
      assert.throws(() => renderBriefMagazine(env), /envelope\.lang must be/, String(lang));
    }
  });

  it('rejects lang on a v4 envelope as an unexpected key', () => {
    const env = /** @type {any} */ ({ ...v4Envelope(), lang: 'fr' });
    assert.throws(() => renderBriefMagazine(env), /envelope has unexpected key "lang"/);
  });

  it('rejects a v6 envelope', () => {
    const env = /** @type {any} */ ({ ...v4Envelope(), version: 6 });
    assert.throws(() => renderBriefMagazine(env), /is not in supported set/);
  });

  it('requires clusterId on v5 stories', () => {
    const base = v4Envelope();
    const stories = base.data.stories.map((s, i) => (i === 0 ? { ...s, clusterId: undefined } : s));
    const env = /** @type {any} */ ({ ...base, version: 5, lang: 'fr', data: { ...base.data, stories } });
    assert.throws(() => renderBriefMagazine(env), /stories\[0\]\.clusterId must be a non-empty string on v4\+ envelopes/);
  });

  it('renders v5 fixed chrome in the envelope language', () => {
    const v5 = /** @type {any} */ ({ ...v4Envelope(), version: 5, lang: 'fr' });
    const html = renderBriefMagazine(v5, { shareUrl: 'https://worldmonitor.app/brief/public/abc' });
    for (const label of ['Les chiffres du jour', 'Pourquoi c’est important', 'Merci de votre lecture', 'Signaux à surveiller', 'Partager', '← → / balayer / défiler']) {
      assert.ok(html.includes(label), label);
    }
    assert.ok(!html.includes('The Numbers Today'));
    assert.ok(html.includes('WorldMonitor Brief'));
    assert.ok(html.startsWith('<!DOCTYPE html><html lang="fr">'));
  });

  it('a v4 envelope renders <html lang="en">', () => {
    assert.ok(renderBriefMagazine(v4Envelope()).startsWith('<!DOCTYPE html><html lang="en">'));
  });

  it('a v5 fr envelope renders <html lang="fr">', () => {
    const html = renderBriefMagazine(/** @type {any} */ ({ ...v4Envelope(), version: 5, lang: 'fr' }));
    assert.ok(html.startsWith('<!DOCTYPE html><html lang="fr">'));
  });

  it('zh renders lang="zh-CN" and zh-TW renders lang="zh-TW"', () => {
    for (const [lang, tag] of [['zh', 'zh-CN'], ['zh-TW', 'zh-TW']]) {
      const html = renderBriefMagazine(/** @type {any} */ ({ ...v4Envelope(), version: 5, lang }));
      assert.ok(html.startsWith(`<!DOCTYPE html><html lang="${tag}">`), lang);
    }
  });

  it('public mode renders lang="en" for a v5 envelope', () => {
    const html = renderBriefMagazine(/** @type {any} */ ({ ...v4Envelope(), version: 5, lang: 'fr' }), { publicMode: true });
    assert.ok(html.startsWith('<!DOCTYPE html><html lang="en">'));
  });

  it('a v5 envelope with a lang outside the UI list is rejected', () => {
    for (const lang of ['fil', 'xx', 'pt-BR']) {
      const env = /** @type {any} */ ({ ...v4Envelope(), version: 5, lang });
      assert.throws(() => renderBriefMagazine(env), /envelope\.lang must be a non-English UI language code/, lang);
    }
  });

  it('the lang attribute value is HTML-escaped', () => {
    const src = readFileSync(new URL('../server/_shared/brief-render.js', import.meta.url), 'utf8');
    assert.ok(src.includes(`'<html lang="' + escapeHtml(htmlLangFor(lang)) + '"'`));
  });

  it('English CSS output is unchanged apart from the appended :lang() rules', () => {
    const html = renderBriefMagazine(v4Envelope());
    const firstLang = html.indexOf(':lang(');
    assert.ok(firstLang > 0);
    assert.ok(firstLang > html.indexOf('.wm-public-strip { font-size: 11px'), 'every :lang() rule comes after the existing rules');
    const appended = html.slice(firstLang, html.indexOf('</style>', firstLang));
    assert.doesNotMatch(appended, /font-family|font-weight|font-feature|font-variant|direction/);
  });

  it('keeps v4 chrome English', () => {
    const html = renderBriefMagazine(v4Envelope());
    for (const label of ['The Numbers Today', 'Why this is important', 'Thank you for reading', '← → / swipe / scroll']) {
      assert.ok(html.includes(label), label);
    }
  });

  it('marks every text of a story left in English, and only those', () => {
    const partial = (/** @type {string} */ lang) => {
      const env = /** @type {any} */ (structuredClone({ ...v4Envelope(), version: 5, lang }));
      env.data.stories[0].lang = 'en';
      env.data.digest.threads[0].lang = 'en';
      return env;
    };
    const ar = renderBriefMagazine(partial('ar'));
    const body = ar.slice(ar.indexOf('<body'));
    assert.equal(body.match(/ lang="en"/g)?.length, 5);
    for (const tag of ['<p class="thread" lang="en" dir="ltr">', '<span class="tag" lang="en" dir="ltr">', '<h3 lang="en" dir="ltr">', '<p class="desc" lang="en" dir="ltr">', '<p class="note" lang="en" dir="ltr">']) {
      assert.equal(body.split(tag).length, 2, tag);
    }
    const dePage = renderBriefMagazine(partial('de'));
    const de = dePage.slice(dePage.indexOf('<body'));
    assert.ok(de.includes('<h3 lang="en">'));
    assert.ok(!de.includes('dir="ltr"'));
    // A shared page is English throughout, so nothing on it is marked.
    assert.ok(!renderBriefMagazine(partial('ar'), { publicMode: true }).includes('<h3 lang'));
  });

  it('localizes the threads page label for a private v5 envelope', () => {
    const v5 = /** @type {any} */ ({ ...v4Envelope(), version: 5, lang: 'fr' });
    assert.ok(renderBriefMagazine(v5).includes('<div class="label mono">Les fils du jour</div>'));
    assert.ok(renderBriefMagazine(v4Envelope()).includes('<div class="label mono">Today\u2019s Threads</div>'));
  });

  it('public mode renders English chrome even for a v5 envelope', () => {
    const v5 = /** @type {any} */ ({ ...v4Envelope(), version: 5, lang: 'fr' });
    const html = renderBriefMagazine(v5, { publicMode: true });
    assert.ok(html.includes('The Numbers Today'));
    assert.ok(!html.includes('Les chiffres du jour'));
  });
});

describe('renderBriefMagazine — v1 envelopes (back-compat window)', () => {
  /**
   * Build a v1-shaped envelope: version=1 and stories carry no
   * sourceUrl. Emulates what's still resident in Redis under the 7-day
   * TTL at the moment the v2 renderer deploys — the renderer must
   * degrade gracefully instead of 404ing the still-live link.
   *
   * v1 envelopes also don't carry clusterId (a v4 field) — strip it
   * here so the fixture matches the historical Redis shape exactly.
   * The validator's "absent OR non-empty string" rule for clusterId
   * on v1-v3 envelopes is exercised by the v4 back-compat block above.
   */
  function v1Envelope() {
    const v4 = envelope();
    const stories = v4.data.stories.map(({ sourceUrl: _ignoreUrl, clusterId: _ignoreCluster, ...rest }) => rest);
    return /** @type {any} */ ({ ...v4, version: 1, data: { ...v4.data, stories } });
  }

  it('accepts version=1 without sourceUrl and renders plain source line (no anchor)', () => {
    const env = v1Envelope();
    const html = renderBriefMagazine(env);
    // No source-link anchors at all — v1 degrades to plain text.
    assert.equal((html.match(/<a class="source-link"/g) ?? []).length, 0);
    // The source label itself is still emitted for every story.
    const labelCount = (html.match(/<div class="source">Source · /g) ?? []).length;
    assert.equal(labelCount, env.data.stories.length);
  });

  it('still validates every v1 story field except sourceUrl', () => {
    const env = v1Envelope();
    env.data.stories[0].headline = '';
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[0\]\.headline must be a non-empty string/,
    );
  });

  it('does not accept v1 with a malformed sourceUrl (defence-in-depth)', () => {
    const env = v1Envelope();
    env.data.stories[0].sourceUrl = 'javascript:alert(1)';
    assert.throws(
      () => renderBriefMagazine(env),
      /sourceUrl .* is not allowed \(http\/https only\)/,
    );
  });
});

describe('renderBriefMagazine — source link (v2)', () => {
  it('wraps every story source in an outgoing anchor with UTM params', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    // N stories → N source anchors.
    const anchorCount = (html.match(/<a class="source-link"/g) ?? []).length;
    assert.equal(anchorCount, env.data.stories.length);
    // target=_blank + rel=noopener noreferrer are both present on each
    // anchor. We match the literal attribute string the renderer emits.
    assert.ok(html.includes('target="_blank" rel="noopener noreferrer"'));
    // UTM params on every tracked href — check by presence of the
    // four params at least once, plus the issueDate as utm_campaign.
    assert.ok(html.includes('utm_source=worldmonitor'));
    assert.ok(html.includes('utm_medium=brief'));
    assert.ok(html.includes(`utm_campaign=${env.data.date}`));
    assert.ok(html.includes('utm_content=story-01'));
    assert.ok(html.includes('utm_content=story-02'));
  });

  it('escapes ampersands inside source URL query strings', () => {
    // A real URL with multiple query params contains raw "&" characters
    // that MUST be escaped to "&amp;" when interpolated into an href
    // attribute — otherwise the HTML parser can terminate the href
    // early on certain entity-like sequences (e.g. &copy=...).
    const env = envelope({
      stories: [
        story({ sourceUrl: 'https://example.com/path?a=1&copy=2&b=3' }),
        ...envelope().data.stories.slice(1),
      ],
    });
    const html = renderBriefMagazine(env);
    // The emitted href must contain escaped ampersands.
    assert.ok(html.includes('?a=1&amp;copy=2&amp;b=3'), 'href ampersands must be escaped');
    // Raw ampersand sequences (without the &amp;) must NOT appear in
    // the emitted href for this story.
    assert.ok(!/href="[^"]*?a=1&copy=/.test(html), 'raw ampersand leaked into href');
  });

  it('preserves pre-existing UTM tags on the upstream URL', () => {
    const env = envelope({
      stories: [
        story({ sourceUrl: 'https://example.com/path?utm_source=publisher&utm_campaign=oem' }),
        ...envelope().data.stories.slice(1),
      ],
    });
    const html = renderBriefMagazine(env);
    assert.ok(html.includes('utm_source=publisher'), 'publisher utm_source kept');
    assert.ok(html.includes('utm_campaign=oem'), 'publisher utm_campaign kept');
    // Ours still appended for the fields the publisher didn't set.
    assert.ok(html.includes('utm_medium=brief'));
  });

  it('throws when sourceUrl is missing', () => {
    const env = envelope();
    /** @type {any} */ (env.data.stories[0]).sourceUrl = '';
    assert.throws(
      () => renderBriefMagazine(env),
      /envelope\.data\.stories\[0\]\.sourceUrl must be a non-empty string/,
    );
  });

  it('throws when sourceUrl is not a parseable URL', () => {
    const env = envelope();
    /** @type {any} */ (env.data.stories[0]).sourceUrl = 'not a url';
    assert.throws(
      () => renderBriefMagazine(env),
      /sourceUrl must be a parseable absolute URL/,
    );
  });

  it('throws when sourceUrl uses a disallowed scheme', () => {
    const env = envelope();
    /** @type {any} */ (env.data.stories[0]).sourceUrl = 'javascript:alert(1)';
    assert.throws(
      () => renderBriefMagazine(env),
      /sourceUrl .* is not allowed \(http\/https only\)/,
    );
  });

  it('throws when sourceUrl carries userinfo credentials', () => {
    const env = envelope();
    /** @type {any} */ (env.data.stories[0]).sourceUrl = 'https://user:pass@example.com/x';
    assert.throws(
      () => renderBriefMagazine(env),
      /sourceUrl must not include userinfo credentials/,
    );
  });
});

describe('renderBriefMagazine — Share button (non-public views)', () => {
  const SHARE_URL = 'https://worldmonitor.app/api/brief/public/abcDEF012345';

  it('renders a Share button with data-share-url and issue date', () => {
    const env = envelope();
    const html = renderBriefMagazine(env, { shareUrl: SHARE_URL });
    assert.ok(html.includes('class="wm-share"'), 'share button must be present');
    assert.ok(html.includes(`data-share-url="${SHARE_URL}"`), 'share button carries pre-derived URL');
    assert.ok(html.includes(`data-issue-date="${env.data.date}"`), 'share button carries issue date');
    assert.ok(html.includes('aria-label="Share this brief"'), 'share button has a11y label');
  });

  it('emits the inline share script exactly once', () => {
    const env = envelope();
    const html = renderBriefMagazine(env, { shareUrl: SHARE_URL });
    const matches = html.match(/document\.querySelector\('\.wm-share'\)/g) ?? [];
    assert.equal(matches.length, 1, 'share script emitted once');
  });

  it('click handler reads from dataset rather than fetching — no auth round-trip', () => {
    const env = envelope();
    const html = renderBriefMagazine(env, { shareUrl: SHARE_URL });
    // The script must NOT contain any fetch call. It reads the URL
    // from btn.dataset.shareUrl (server-derived) and invokes
    // navigator.share / clipboard directly.
    const scriptStart = html.indexOf("document.querySelector('.wm-share')");
    const scriptEnd = html.indexOf('</script>', scriptStart);
    assert.ok(scriptStart > -1 && scriptEnd > scriptStart);
    const scriptBody = html.slice(scriptStart, scriptEnd);
    assert.ok(!scriptBody.includes('fetch('), 'inline share script must not make fetch calls');
    assert.ok(scriptBody.includes('btn.dataset.shareUrl'), 'script reads URL from dataset');
    assert.ok(scriptBody.includes('navigator.share'), 'script uses Web Share API');
    assert.ok(scriptBody.includes('navigator.clipboard'), 'script has clipboard fallback');
  });

  it('gracefully hides the Share button when shareUrl is absent', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    assert.ok(!html.includes('class="wm-share"'), 'no Share button when shareUrl unset');
    assert.ok(
      !html.includes("document.querySelector('.wm-share')"),
      'no Share script when shareUrl unset',
    );
  });

  it('HTML-escapes the shareUrl into the data attribute', () => {
    const env = envelope();
    const hostile = 'https://example.com/path?a=1&b="evil"';
    const html = renderBriefMagazine(env, { shareUrl: hostile });
    // The raw " must not appear inside data-share-url — would
    // break the HTML attribute parser.
    assert.ok(
      html.includes('&quot;evil&quot;'),
      'hostile quotes are HTML-escaped in data-share-url',
    );
  });

  it('reserves top clearance above the page counter when Share button renders', () => {
    const env = envelope();
    const withShare = renderBriefMagazine(env, { shareUrl: SHARE_URL });
    const withoutShare = renderBriefMagazine(env);
    const publicHtml = renderBriefMagazine(env, { publicMode: true, shareUrl: SHARE_URL });

    assert.ok(withShare.includes('<body class="has-share">'), 'has-share class set when Share renders');
    assert.ok(withoutShare.includes('<body>'), 'plain body when Share is absent');
    assert.ok(!withoutShare.includes('<body class="has-share">'), 'no has-share body class when Share is absent');
    assert.ok(publicHtml.includes('<body>'), 'plain body on public view');

    const css = withShare.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    assert.match(css, /--share-top:\s*max\(10px,\s*1\.5vh\);/);
    assert.match(css, /--share-band:\s*calc\(var\(--share-top\) \+ 40px\);/);
    assert.match(
      css,
      /body\.has-share \.page \{\s*border-top: var\(--share-band\) solid transparent;\s*padding-top: max\(8px, calc\(6vh - var\(--share-band\)\)\);\s*\}/,
    );
    assert.match(css, /body\.has-share \.cover\.back \{\s*padding-top: 0; padding-bottom: 6vh;\s*\}/);
    assert.match(css, /body\.has-share \.cover\.back \.meta-bottom \{\s*position: static; margin-top: 2vh; padding: 0;\s*\}/);
    assert.match(css, /body\.has-share \.page-number \{\s*top: max\(4px, calc\(5vh - var\(--share-band\)\)\);\s*\}/);
    assert.match(
      css,
      /@media \(max-width: 640px\) \{[\s\S]*?body\.has-share \.page \{\s*padding-top: max\(8px, calc\(5vh - var\(--share-band\)\)\);\s*\}[\s\S]*?body\.has-share \.page-number \{\s*top: max\(4px, calc\(4vh - var\(--share-band\)\)\);\s*\}/,
    );
    assert.match(
      css,
      /\.wm-share \{[^}]*top: var\(--share-top\); inset-inline-end: 4vw;[^}]*font-size: clamp\(11px, 0\.8vw, 14px\);[^}]*line-height: 1\.2;/,
    );
  });
});

describe('renderBriefMagazine — publicMode', () => {
  it('strips Share button + share script on public mode even when shareUrl is passed', () => {
    const env = envelope();
    const html = renderBriefMagazine(env, {
      publicMode: true,
      shareUrl: 'https://worldmonitor.app/api/brief/public/abcDEF012345',
    });
    assert.ok(!html.includes('class="wm-share"'), 'share button absent on public');
    assert.ok(
      !html.includes("document.querySelector('.wm-share')"),
      'share script (runtime) absent on public',
    );
  });

  it('replaces whyMatters with a generic callout on every story page', () => {
    const env = envelope();
    // Pre-test sanity: the fixture uses the Hormuz whyMatters on all
    // stories, so we know it appears in the private render.
    const privateHtml = renderBriefMagazine(env);
    assert.ok(privateHtml.includes('Hormuz is roughly a fifth'), 'private render carries whyMatters');

    const publicHtml = renderBriefMagazine(env, { publicMode: true });
    assert.ok(!publicHtml.includes('Hormuz is roughly a fifth'), 'whyMatters stripped on public');
    assert.ok(
      publicHtml.includes('Subscribe to WorldMonitor Brief to see the full editorial'),
      'generic placeholder callout rendered',
    );
  });

  it('emits a noindex meta tag on public views', () => {
    const env = envelope();
    const privateHtml = renderBriefMagazine(env);
    const publicHtml = renderBriefMagazine(env, { publicMode: true });
    assert.ok(!privateHtml.includes('noindex'), 'private render is indexable');
    assert.ok(publicHtml.includes('<meta name="robots" content="noindex,nofollow">'), 'public render sets noindex meta');
  });

  it('prepends a Subscribe strip on public views', () => {
    const env = envelope();
    const html = renderBriefMagazine(env, { publicMode: true });
    assert.ok(html.includes('class="wm-public-strip"'), 'subscribe strip element emitted');
    assert.ok(html.includes('worldmonitor.app/pro'), 'strip links to /pro');
    assert.ok(html.includes('Subscribe'), 'strip CTA text present');
  });

  it('attaches ?ref= to public CTAs when refCode is provided', () => {
    const env = envelope();
    const html = renderBriefMagazine(env, { publicMode: true, refCode: 'ABC123' });
    assert.ok(html.includes('worldmonitor.app/pro?ref=ABC123'), 'refCode appended to /pro URL');
  });

  it('HTML-escapes a hostile refCode before interpolation', () => {
    const env = envelope();
    const hostile = '"><script>1';
    const html = renderBriefMagazine(env, { publicMode: true, refCode: hostile });
    // encodeURIComponent handles most of the sanitisation; the result
    // should contain percent-encoded chars and NO raw <script> tag.
    assert.ok(!html.includes('<script>1'), 'raw hostile payload never appears');
  });

  it('swaps the back cover to a Subscribe CTA on public views', () => {
    const env = envelope();
    const privateHtml = renderBriefMagazine(env);
    const publicHtml = renderBriefMagazine(env, { publicMode: true });
    assert.ok(privateHtml.includes('End of'), 'private back cover reads "End of Transmission"');
    assert.ok(publicHtml.includes('Get your own'), 'public back cover reads Subscribe-style headline');
    assert.ok(publicHtml.includes('class="mono back-cta"'), 'public back cover has CTA anchor');
  });

  it('does NOT leak the original user name on public views', () => {
    const env = envelope({
      user: { name: 'Alice Personally', tz: 'UTC' },
    });
    const html = renderBriefMagazine(env, { publicMode: true });
    assert.ok(!html.includes('Alice Personally'), 'user name must not appear on public mirror');
  });

  it('keeps story headlines, categories, sources on public views (shared content)', () => {
    const env = envelope();
    const html = renderBriefMagazine(env, { publicMode: true });
    // Story content itself IS shared — that's the point of the mirror.
    assert.ok(html.includes('Iran declares Strait of Hormuz open'));
    assert.ok(html.includes('Multiple wires'));
  });

  it('default options (no second arg) behaves identically to the private path', () => {
    const env = envelope();
    const a = renderBriefMagazine(env);
    const b = renderBriefMagazine(env, {});
    assert.equal(a, b);
  });

  // ── Public-share lead fail-safe (Codex Round-2 High security) ──────
  //
  // Personalised `digest.lead` carries profile context (watched assets,
  // saved regions, etc.). On the public-share surface we MUST render
  // `publicLead` (a non-personalised parallel synthesis) instead, OR
  // omit the pull-quote entirely. NEVER fall back to the personalised
  // lead.

  it('renders publicLead in the pull-quote when v3 envelope carries it', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.lead = 'Personal lead with watched-asset details that must NOT leak.';
    env.data.digest.publicLead = 'A non-personalised editorial lead suitable for share readers.';
    const html = renderBriefMagazine(env, { publicMode: true });
    assert.ok(
      html.includes('non-personalised editorial lead'),
      'pull-quote must render the publicLead text',
    );
    assert.ok(
      !html.includes('watched-asset details'),
      'personalised lead text must NEVER appear on the public surface',
    );
  });

  it('OMITS the pull-quote when publicLead is absent (v2 envelope back-compat)', () => {
    // v2 envelopes still in TTL window have no publicLead. Public-mode
    // render MUST omit the blockquote rather than render the
    // personalised lead.
    const env = envelope();
    env.version = 2;
    env.data.digest.lead = 'Personal lead with watched-asset details that must NOT leak.';
    delete env.data.digest.publicLead;
    const html = renderBriefMagazine(env, { publicMode: true });
    assert.ok(
      !html.includes('watched-asset details'),
      'personalised lead text must NEVER appear on the public surface',
    );
    // Sanity: the rest of the page (greeting + greeting block) is
    // still rendered — only the blockquote is omitted.
    assert.ok(html.includes('At The Top Of The Hour'));
  });

  it('OMITS the pull-quote when publicLead is empty string (defensive)', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.lead = 'Personal lead that must NOT leak.';
    // Defensive: publicLead set to empty string by a buggy producer.
    // The render path treats empty as absent, omitting the pull-quote.
    // (assertBriefEnvelope rejects publicLead='' as a non-empty-string
    // violation, so this only matters if a future code path bypasses
    // validation — belt-and-braces.)
    env.data.digest.publicLead = '';
    // Validator rejects empty publicLead first, so render throws —
    // proves the contract is enforced before redactForPublic runs.
    assert.throws(
      () => renderBriefMagazine(env, { publicMode: true }),
      /publicLead, when present, must be a non-empty string/,
    );
  });

  it('private (non-public) render still uses the personalised lead', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.lead = 'Personal lead for the authenticated reader.';
    env.data.digest.publicLead = 'Generic public lead.';
    const html = renderBriefMagazine(env);  // private path
    assert.ok(html.includes('Personal lead for the authenticated reader'));
    assert.ok(!html.includes('Generic public lead'), 'publicLead is share-only');
  });

  // ── Public signals + threads fail-safe (extends Codex Round-2 High security) ──

  it('substitutes publicSignals when present — personalised signals never reach the public surface', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.lead = 'Personal lead.';
    env.data.digest.publicLead = 'Generic public lead.';
    // Personalised signals can echo a user's watched assets ("your
    // Saudi exposure"). Anonymous public readers must never see this.
    env.data.digest.signals = ['Watch Saudi crude exposure on your watchlist for OPEC moves'];
    env.data.digest.publicSignals = ['Watch OPEC for production-quota signals'];
    const html = renderBriefMagazine(env, { publicMode: true });
    assert.ok(html.includes('OPEC for production-quota'), 'publicSignals must render');
    assert.ok(!html.includes('your watchlist'), 'personalised signals must NEVER appear on public');
    assert.ok(!html.includes('Saudi crude exposure'), 'personalised signal phrase must NEVER appear on public');
  });

  it('OMITS the signals page when publicSignals is absent (fail-safe — never serves personalised signals)', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.lead = 'Personal lead.';
    env.data.digest.publicLead = 'Generic public lead.';
    env.data.digest.signals = ['Watch your private watchlist for OPEC moves'];
    delete env.data.digest.publicSignals;
    const html = renderBriefMagazine(env, { publicMode: true });
    // Renderer's hasSignals gate hides the signals page when the
    // array is empty. Personalised signal phrase must NOT appear.
    assert.ok(!html.includes('your private watchlist'), 'personalised signals must NEVER appear on public');
    assert.ok(!html.includes('Digest / 04'), 'signals page section must be omitted');
  });

  it('substitutes publicThreads when present — personalised thread teasers never reach public', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.lead = 'Personal lead.';
    env.data.digest.publicLead = 'Generic public lead.';
    env.data.digest.threads = [
      { tag: 'Energy', teaser: 'Saudi exposure on your portfolio is at risk this week' },
    ];
    env.data.digest.publicThreads = [
      { tag: 'Energy', teaser: 'OPEC production quota debate intensifies' },
    ];
    const html = renderBriefMagazine(env, { publicMode: true });
    assert.ok(html.includes('OPEC production quota'), 'publicThreads must render');
    assert.ok(!html.includes('your portfolio'), 'personalised thread teaser must NEVER appear on public');
  });

  it('falls back to category-derived threads stub when publicThreads absent', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.lead = 'Personal lead.';
    env.data.digest.publicLead = 'Generic public lead.';
    env.data.digest.threads = [
      { tag: 'Energy', teaser: 'Saudi exposure on your portfolio is at risk this week' },
    ];
    delete env.data.digest.publicThreads;
    const html = renderBriefMagazine(env, { publicMode: true });
    assert.ok(!html.includes('your portfolio'), 'personalised thread must NEVER appear on public');
    // Stub teaser pattern — generic phrasing derived from story
    // categories. Renderer still produces a threads page.
    assert.ok(
      html.includes('thread on the desk today') || html.includes('threads on the desk today'),
      'category-derived threads stub renders',
    );
  });

  it('rejects malformed publicSignals (validator contract)', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.publicSignals = ['ok signal', 42];  // 42 is not a string
    assert.throws(
      () => renderBriefMagazine(env, { publicMode: true }),
      /publicSignals\[1\] must be a non-empty string/,
    );
  });

  it('rejects malformed publicThreads (validator contract)', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.publicThreads = [{ tag: 'Energy' }];  // missing teaser
    assert.throws(
      () => renderBriefMagazine(env, { publicMode: true }),
      /publicThreads\[0\]\.teaser must be a non-empty string/,
    );
  });

  it('private render ignores publicSignals + publicThreads — uses personalised', () => {
    const env = envelope();
    env.version = 3;
    env.data.digest.signals = ['Personalised signal for authenticated reader'];
    env.data.digest.publicSignals = ['Generic public signal'];
    env.data.digest.threads = [{ tag: 'Energy', teaser: 'Personalised teaser' }];
    env.data.digest.publicThreads = [{ tag: 'Energy', teaser: 'Generic public teaser' }];
    const html = renderBriefMagazine(env);
    assert.ok(html.includes('Personalised signal'), 'private render uses personalised signals');
    assert.ok(!html.includes('Generic public signal'), 'public siblings ignored on private path');
    assert.ok(html.includes('Personalised teaser'), 'private render uses personalised threads');
  });
});

// ── Regression: cover greeting follows envelope.data.digest.greeting ─────────
// Previously the cover hardcoded "Good evening" regardless of issue time, so
// a brief composed at 13:02 local (envelope greeting = "Good afternoon.")
// rendered "Good evening" on the cover and "Good afternoon." on slide 2 —
// visibly inconsistent. Fix wires digest.greeting into the cover (period
// stripped for the mono-cased slot).
describe('cover greeting ↔ digest.greeting parity', () => {
  /**
   * Extract the cover <section> so we can assert on it in isolation without
   * matching the identical greeting that appears on slide 2.
   */
  function extractCover(html) {
    const match = html.match(/<section class="page cover">[\s\S]*?<\/section>/);
    assert.ok(match, 'cover section must be present');
    return match[0];
  }

  it('renders "Good afternoon" on the cover when digest.greeting is "Good afternoon."', () => {
    const env = envelope({
      digest: { ...envelope().data.digest, greeting: 'Good afternoon.' },
    });
    const cover = extractCover(renderBriefMagazine(env));
    assert.ok(cover.includes('>Good afternoon<'), `cover should contain "Good afternoon" without period, got: ${cover}`);
    assert.ok(!cover.includes('Good evening'), 'cover must NOT say "Good evening" when digest.greeting is afternoon');
  });

  it('renders "Good morning" on the cover when digest.greeting is "Good morning."', () => {
    const env = envelope({
      digest: { ...envelope().data.digest, greeting: 'Good morning.' },
    });
    const cover = extractCover(renderBriefMagazine(env));
    assert.ok(cover.includes('>Good morning<'));
    assert.ok(!cover.includes('Good evening'));
    assert.ok(!cover.includes('Good afternoon'));
  });

  it('renders "Good evening" on the cover when digest.greeting is "Good evening."', () => {
    const env = envelope({
      digest: { ...envelope().data.digest, greeting: 'Good evening.' },
    });
    const cover = extractCover(renderBriefMagazine(env));
    assert.ok(cover.includes('>Good evening<'));
  });

  it('strips trailing period(s) — cover is mono-cased, no punctuation', () => {
    const env = envelope({
      digest: { ...envelope().data.digest, greeting: 'Good afternoon...' },
    });
    const cover = extractCover(renderBriefMagazine(env));
    // Envelope can send any trailing dot count; cover strips all of them.
    assert.ok(cover.includes('>Good afternoon<'));
    assert.ok(!cover.includes('Good afternoon.'));
  });

  it('HTML-escapes the greeting (defense-in-depth, even though envelope values are controlled)', () => {
    const env = envelope({
      digest: { ...envelope().data.digest, greeting: '<script>alert(1)</script>.' },
    });
    const cover = extractCover(renderBriefMagazine(env));
    assert.ok(!cover.includes('<script>alert'));
    assert.ok(cover.includes('&lt;script&gt;'));
  });
});


describe('renderBriefMagazine — page-overflow / scroll-vs-paginate contract', () => {
  // User-reported on a Pro subscription (2026-05-19): "the text is outside
  // of the window and I have to zoom the page out to read it ... if I try
  // to scroll down to read it, it just goes to the next page instead. The
  // only way I found that works is to enable Responsive Design Mode and
  // change the preset to iPhone Pro Max." Three compounding bugs in the
  // pre-fix renderer:
  //   1. .page CSS was `overflow: hidden` with `height: 100vh` — long
  //      content was silently clipped.
  //   2. Fonts size via vw units, so wide desktop viewports scale text UP
  //      and trigger overflow more often than narrow ones (iPhone Pro Max
  //      responsive mode "worked" by shrinking everything proportionally).
  //   3. The global wheel handler paginated on every wheel tick, regardless
  //      of whether the current page could still scroll — so a long page
  //      was unreachable past the first 100vh.
  // These tests pin the fix shape so a future "simplification" can't
  // silently reintroduce any of the three.

  // Extract the top-level `.page { ... }` rule body and strip CSS
  // `/* ... */` comments. Necessary because the production CSS carries a
  // multi-line comment explaining WHY overflow changed shape — a naive
  // regex against the raw HTML matches the comment text (e.g. "body has
  // overflow:hidden anyway") and fires false-positives. The body is what
  // the browser actually applies, so that's what we assert against.
  function getPageRuleBlock(html) {
    const m = html.match(/\.page\s*\{((?:[^{}]|\{[^}]*\})*?)\}/);
    assert.ok(m, '.page rule block not found in rendered CSS');
    return m[1].replace(/\/\*[\s\S]*?\*\//g, '');
  }

  it('.page CSS allows internal vertical scroll (overflow-y: auto)', () => {
    const env = envelope();
    const body = getPageRuleBlock(renderBriefMagazine(env));
    assert.match(
      body,
      /\boverflow-y\s*:\s*auto\b/,
      '.page must set overflow-y: auto so long content is reachable instead of clipped',
    );
    // The killer regression: shorthand `overflow: hidden` would re-clip
    // everything. Require declaration form (terminated by `;` or end of
    // block) so the assertion can't be defeated by a property name like
    // `overflow-x`.
    assert.doesNotMatch(
      body,
      /\boverflow\s*:\s*hidden\s*[;}]/,
      '.page must NOT use the shorthand `overflow: hidden` — that re-enables the clipping bug',
    );
  });

  it('.page keeps overflow-x: hidden so the horizontal deck carousel is not fought by per-page scrollbars', () => {
    const env = envelope();
    const body = getPageRuleBlock(renderBriefMagazine(env));
    assert.match(body, /\boverflow-x\s*:\s*hidden\b/);
  });

  it('NAV_SCRIPT wheel handler defers to native page scroll when the page can still scroll in that direction', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    // The function name itself is the contract — if a future refactor
    // renames or removes it, this test fails with a clear message.
    assert.match(
      html,
      /function\s+pageCanScrollVertical\s*\(/,
      'NAV_SCRIPT must expose a pageCanScrollVertical predicate the wheel handler can call to defer to native scroll',
    );
    // Wheel handler must consult the predicate before paginating.
    assert.match(
      html,
      /pageCanScrollVertical\s*\(\s*pages\s*\[\s*current\s*\]/,
      'wheel handler must check pageCanScrollVertical on the current page before paginating, or long pages stay unreachable',
    );
  });

  it('NAV_SCRIPT keyboard handler routes PageDown/PageUp/Space through the scroll-then-paginate predicate', () => {
    const env = envelope();
    const html = renderBriefMagazine(env);
    // Spec match: the predicate must appear inside the keydown branches
    // for PageDown and PageUp (Space is included in the PageDown branch).
    // Looser regex than a structural parse, but tight enough that the
    // predicate-less original code would fail.
    const pageDownBranch = /PageDown[^}]+pageCanScrollVertical/;
    const pageUpBranch = /PageUp[^}]+pageCanScrollVertical/;
    assert.match(html, pageDownBranch, 'PageDown/Space must defer to native scroll before paginating');
    assert.match(html, pageUpBranch, 'PageUp must defer to native scroll before paginating');
    // ArrowRight/Left are the deck axis (no scroll conflict) and should
    // still paginate immediately — guard against a future "fix" that
    // routes them through the predicate too and breaks deck navigation.
    assert.doesNotMatch(html, /ArrowRight[^}]+pageCanScrollVertical/);
    assert.doesNotMatch(html, /ArrowLeft[^}]+pageCanScrollVertical/);
  });
});
