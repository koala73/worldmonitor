import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  INTERNAL_FN_TYPES,
  PUBLIC_FN_TYPES,
  convexMissingPublicFunctionPattern,
  listInternalConvexFunctionExports,
  listInternalMissingPublicFunctionPatterns,
  listPublicConvexFunctionExports,
  listConvexFunctionExports,
} from '../scripts/lib/convex-function-exports.mjs';
import {
  LEGACY_TUTORIAL_PROBE_FILTERS,
  PROTECTED_ERROR_MESSAGE_FILTERS,
  assertPublicFunctionsRemainVisible,
  digestTrialRefusalPattern,
  digestTrialRefusalPatterns,
  expectedInternalPatternsFromSource,
  formatCommittedFilterList,
  generatedFilterPatterns,
  mergeErrorMessageFilters,
  parseCommittedFilterList,
  planChangeRefusalPattern,
  planChangeRefusalPatterns,
  splitErrorMessageFilters,
} from '../scripts/sync-sentry-convex-probe-filters.mjs';
import { PLAN_CHANGE_REFUSAL_KINDS } from '../shared/plan-change-refusals.ts';
import { DIGEST_TRIAL_REFUSAL_CODES } from '../shared/digest-trial-refusals.ts';

const REPO_CONVEX = join(process.cwd(), 'convex');

describe('convex-function-exports enumerator', () => {
  it('does not attribute a preceding constant to a later internal factory', () => {
    const root = mkdtempSync(join(tmpdir(), 'convex-exports-'));
    try {
      writeFileSync(
        join(root, 'sample.ts'),
        [
          'export const TOUCH_DEBOUNCE_MS = 60_000;',
          'export const onlyInternal = internalQuery({',
          '  args: {},',
          '  handler: async () => null,',
          '});',
          'export const onlyPublic = query({',
          '  args: {},',
          '  handler: async () => null,',
          '});',
          '',
        ].join('\n'),
        'utf8',
      );

      const exports = listConvexFunctionExports(join(root, 'sample.ts'));
      assert.equal(exports.has('TOUCH_DEBOUNCE_MS'), false);
      assert.equal(exports.get('onlyInternal'), 'internalQuery');
      assert.equal(exports.get('onlyPublic'), 'query');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps typed exports whose type annotations contain semicolons', () => {
    const root = mkdtempSync(join(tmpdir(), 'convex-typed-exports-'));
    try {
      writeFileSync(
        join(root, 'typed.ts'),
        [
          'type Payload = { a: string; b: number };',
          'export const typedInternal: import("./_generated/server").InternalQuery<',
          '  { args: { id: string }; returns: Payload | null },',
          '  Payload | null',
          '> = internalQuery({',
          '  args: {},',
          '  handler: async (): Promise<Payload | null> => null,',
          '});',
          'export const typedPublic: QueryGeneric<{ x: string; y: number }> = query({',
          '  args: {},',
          '  handler: async () => ({ x: "a", y: 1 }),',
          '});',
          '',
        ].join('\n'),
        'utf8',
      );

      const exports = listConvexFunctionExports(join(root, 'typed.ts'));
      assert.equal(exports.get('typedInternal'), 'internalQuery');
      assert.equal(exports.get('typedPublic'), 'query');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enumerates real convex/ internals and publics as disjoint sets', () => {
    const internals = listInternalConvexFunctionExports(REPO_CONVEX);
    const publics = listPublicConvexFunctionExports(REPO_CONVEX);

    assert.ok(internals.length > 100, `expected many internals, got ${internals.length}`);
    assert.ok(publics.length > 20, `expected several publics, got ${publics.length}`);

    for (const entry of internals) {
      assert.ok(INTERNAL_FN_TYPES.has(entry.factory), entry.factory);
    }
    for (const entry of publics) {
      assert.ok(PUBLIC_FN_TYPES.has(entry.factory), entry.factory);
      assert.notEqual(entry.factory, 'httpAction');
    }

    const internalKeys = new Set(internals.map((e) => `${e.moduleRef}:${e.name}`));
    const publicKeys = new Set(publics.map((e) => `${e.moduleRef}:${e.name}`));
    for (const key of publicKeys) {
      assert.equal(internalKeys.has(key), false, `overlap on ${key}`);
    }
  });
});

describe('sentry convex probe filter merge', () => {
  it('appends generated patterns without dropping protected incumbents', () => {
    const current = [
      ...LEGACY_TUTORIAL_PROBE_FILTERS,
      ...PROTECTED_ERROR_MESSAGE_FILTERS,
    ];
    const generated = [
      "*Could not find public function for 'users:getCurrentUserInternal'*",
      "*Could not find public function for 'alertRules:setAlertRulesForUser'*",
    ];

    const { merged, appended, removed } = mergeErrorMessageFilters(current, generated);

    for (const line of PROTECTED_ERROR_MESSAGE_FILTERS) {
      assert.ok(merged.includes(line), `missing protected ${line}`);
    }
    for (const line of generated) {
      assert.ok(merged.includes(line), `missing generated ${line}`);
    }
    for (const line of LEGACY_TUTORIAL_PROBE_FILTERS) {
      assert.equal(merged.includes(line), false, `legacy survived: ${line}`);
    }
    assert.deepEqual(appended, generated);
    assert.ok(removed.length >= LEGACY_TUTORIAL_PROBE_FILTERS.length);
  });

  it('preserves unrelated non-Convex-probe filter lines', () => {
    const current = [
      'SomeOtherNoise*',
      ...PROTECTED_ERROR_MESSAGE_FILTERS,
    ];
    const generated = ["*Could not find public function for 'entitlements:getEntitlementsByUserId'*"];
    const { merged, preservedOther } = mergeErrorMessageFilters(current, generated);
    assert.deepEqual(preservedOther, ['SomeOtherNoise*']);
    assert.ok(merged.includes('SomeOtherNoise*'));
  });

  it('split/join round-trips newline-joined Sentry option strings', () => {
    const text = `${PROTECTED_ERROR_MESSAGE_FILTERS.join('\n')}\n`;
    const lines = splitErrorMessageFilters(text);
    assert.deepEqual(lines, [...PROTECTED_ERROR_MESSAGE_FILTERS]);
  });
});

describe('sentry convex probe filter safety invariant', () => {
  it('generated patterns cover every internal* and no public function', () => {
    const patterns = expectedInternalPatternsFromSource(REPO_CONVEX);
    const internals = listInternalConvexFunctionExports(REPO_CONVEX);
    assert.equal(patterns.length, internals.length);

    const patternSet = new Set(patterns);
    for (const entry of internals) {
      const expected = convexMissingPublicFunctionPattern(entry.moduleRef, entry.name);
      assert.ok(patternSet.has(expected), expected);
    }

    // Explicit deploy-skew preservation: a public name must not be filtered,
    // including names that exist today and would stop existing after a rename.
    assert.doesNotThrow(() => assertPublicFunctionsRemainVisible(REPO_CONVEX, patterns));
    for (const entry of listPublicConvexFunctionExports(REPO_CONVEX)) {
      const pattern = convexMissingPublicFunctionPattern(entry.moduleRef, entry.name);
      assert.equal(
        patternSet.has(pattern),
        false,
        `public ${entry.moduleRef}:${entry.name} must remain visible`,
      );
    }
  });

  it('committed list parser ignores header comments', () => {
    const patterns = listInternalMissingPublicFunctionPatterns(REPO_CONVEX).slice(0, 3);
    const text = formatCommittedFilterList(patterns);
    assert.match(text, /^# Generated by/);
    assert.deepEqual(parseCommittedFilterList(text), patterns);
  });

  it('detects drift when a new internal export is added without regenerating', () => {
    const root = mkdtempSync(join(tmpdir(), 'convex-probe-drift-'));
    try {
      mkdirSync(join(root, 'mod'), { recursive: true });
      writeFileSync(
        join(root, 'mod', 'handlers.ts'),
        [
          'export const hidden = internalMutation({',
          '  args: {},',
          '  handler: async () => null,',
          '});',
          'export const visible = mutation({',
          '  args: {},',
          '  handler: async () => null,',
          '});',
          '',
        ].join('\n'),
        'utf8',
      );

      const patterns = listInternalMissingPublicFunctionPatterns(root);
      assert.deepEqual(patterns, [
        "*Could not find public function for 'mod/handlers:hidden'*",
      ]);

      // Simulating "forgot to regenerate": committed list empty → missing pattern.
      const committed = parseCommittedFilterList('# empty\n');
      const missing = patterns.filter((line) => !committed.includes(line));
      assert.deepEqual(missing, patterns);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Relay matches an error-message filter case-insensitively against
// "<type>: <value>"; `*` is any run of characters and `?` one character.
function sentryGlobMatches(pattern, text) {
  const source = pattern
    .split('')
    .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
    .join('');
  return new RegExp(`^${source}$`, 'is').test(text);
}

// The message Convex's exception reporting sends for a thrown ConvexError.
const convexErrorMessage = (data) => `Error: Uncaught ConvexError: ${JSON.stringify(data)}`;

describe('sentry plan-change refusal filters', () => {
  const generated = planChangeRefusalPatterns();
  const everyFilter = [
    ...generated,
    ...expectedInternalPatternsFromSource(REPO_CONVEX),
    ...PROTECTED_ERROR_MESSAGE_FILTERS,
  ];

  it('drops each refusal kind as Convex reports it', () => {
    for (const kind of PLAN_CHANGE_REFUSAL_KINDS) {
      const message = convexErrorMessage({ kind });
      assert.ok(generated.some((p) => sentryGlobMatches(p, message)), `${kind} still reports`);
    }
    // Extra fields on the error data do not escape the filter.
    assert.ok(sentryGlobMatches(
      planChangeRefusalPattern('UPGRADE_IN_PROGRESS'),
      convexErrorMessage({ kind: 'UPGRADE_IN_PROGRESS', subscription: 'sub_x' }),
    ));
  });

  it('keeps real plan-change and billing failures reporting', () => {
    const failures = [
      { kind: 'DODO_PLAN_CHANGE_ERROR' },
      { kind: 'PLAN_CHANGE_QUOTE_REQUIRED' },
      { kind: 'PLAN_CHANGE_TARGET_UNAVAILABLE' },
      { kind: 'INVALID_ACCEPTED_CHARGE' },
      { kind: 'NO_CUSTOMER', reason: 'SHARED_CUSTOMER' },
      { kind: 'DODO_PORTAL_ERROR' },
      // A longer kind that starts with a refusal's name is a different kind.
      { kind: 'UPGRADE_IN_PROGRESS_STUCK' },
    ];
    for (const data of failures) {
      const message = convexErrorMessage(data);
      const hit = everyFilter.find((p) => sentryGlobMatches(p, message));
      assert.equal(hit, undefined, `${message} is filtered by ${hit}`);
    }
  });

  it('lists only kinds the plan-change code produces, and never a Dodo failure', () => {
    const billing = readFileSync(join(REPO_CONVEX, 'payments/billing.ts'), 'utf8');
    for (const kind of PLAN_CHANGE_REFUSAL_KINDS) {
      assert.ok(billing.includes(`"${kind}"`), `${kind} is not produced in convex/payments/billing.ts`);
    }
    assert.equal(PLAN_CHANGE_REFUSAL_KINDS.includes('DODO_PLAN_CHANGE_ERROR'), false);
    assert.equal(PLAN_CHANGE_REFUSAL_KINDS.includes('PLAN_CHANGE_TARGET_UNAVAILABLE'), false);
  });

  it('removes a hand-edited lowercase copy of a refusal filter', () => {
    // Sentry matches case-insensitively, so this line would still drop events.
    const lowered = planChangeRefusalPattern('RETIRED_REFUSAL').toLowerCase();
    const current = [lowered, ...generated, ...PROTECTED_ERROR_MESSAGE_FILTERS];
    const { merged, removed } = mergeErrorMessageFilters(current, generated);
    assert.equal(merged.includes(lowered), false);
    assert.ok(removed.includes(lowered));
  });

  it('removes a live refusal filter whose kind left the list', () => {
    const stale = planChangeRefusalPattern('RETIRED_REFUSAL');
    const current = [stale, generated[0], ...PROTECTED_ERROR_MESSAGE_FILTERS];
    const { merged, removed } = mergeErrorMessageFilters(current, generated);
    assert.equal(merged.includes(stale), false);
    assert.ok(removed.includes(stale));
    for (const line of generated) assert.ok(merged.includes(line), `missing ${line}`);
  });

  it('refuses a kind that would put glob syntax into the filter', () => {
    assert.throws(() => planChangeRefusalPattern('BAD*KIND'), /upper-case identifier/);
  });
});

describe('sentry digest-trial refusal filters', () => {
  const generated = digestTrialRefusalPatterns();
  const everyFilter = generatedFilterPatterns(expectedInternalPatternsFromSource(REPO_CONVEX))
    .concat(PROTECTED_ERROR_MESSAGE_FILTERS);

  it('drops each refusal code as Convex reports it, extra fields included', () => {
    for (const code of DIGEST_TRIAL_REFUSAL_CODES) {
      const message = convexErrorMessage({ code, message: 'shown to the user' });
      assert.ok(generated.some((p) => sentryGlobMatches(p, message)), `${code} still reports`);
    }
    // The shape of WORLDMONITOR-1J9 after this change adds the trial end date.
    assert.ok(sentryGlobMatches(
      digestTrialRefusalPattern('TRIAL_ALREADY_USED'),
      convexErrorMessage({
        code: 'TRIAL_ALREADY_USED',
        message: 'This account has already used its 7-day Pro digest trial.',
        endsAt: 1797508800000,
      }),
    ));
  });

  it('keeps sign-in, email-verification and unknown trial failures reporting', () => {
    const failures = [
      { code: 'UNAUTHENTICATED', message: 'Sign in to start the 7-day Pro digest trial.' },
      { code: 'EMAIL_NOT_VERIFIED', message: 'A verified account email is required.' },
      { code: 'TRIAL_PROVISION_FAILED' },
      // A longer code that starts with a refusal's name is a different code.
      { code: 'TRIAL_ALREADY_USED_BY_OTHER_ACCOUNT' },
      // The refusal name as a message, not as the code, is not a refusal.
      { code: 'UNKNOWN', message: 'TRIAL_ALREADY_USED' },
    ];
    for (const data of failures) {
      const message = convexErrorMessage(data);
      const hit = everyFilter.find((p) => sentryGlobMatches(p, message));
      assert.equal(hit, undefined, `${message} is filtered by ${hit}`);
    }
  });

  it('lists only codes startDigestTrial produces', () => {
    const trials = readFileSync(join(REPO_CONVEX, 'digestTrials.ts'), 'utf8');
    for (const code of DIGEST_TRIAL_REFUSAL_CODES) {
      assert.ok(trials.includes(`"${code}"`), `${code} is not produced in convex/digestTrials.ts`);
    }
    assert.equal(DIGEST_TRIAL_REFUSAL_CODES.includes('UNAUTHENTICATED'), false);
    assert.equal(DIGEST_TRIAL_REFUSAL_CODES.includes('EMAIL_NOT_VERIFIED'), false);
  });

  it('keeps a hand-added filter for another ConvexError code', () => {
    const other = '*Uncaught ConvexError: *"code":"ENTITLEMENT_REQUIRED"*';
    const all = generatedFilterPatterns(expectedInternalPatternsFromSource(REPO_CONVEX));
    const { merged, removed } = mergeErrorMessageFilters([other, ...all], all);
    assert.ok(merged.includes(other));
    assert.equal(removed.includes(other), false);
  });

  it('removes a live refusal filter whose code was retired, keeping the plan-change cohort', () => {
    const stale = digestTrialRefusalPattern('RETIRED_TRIAL_REFUSAL');
    const all = generatedFilterPatterns(expectedInternalPatternsFromSource(REPO_CONVEX));
    const current = [stale, stale.toLowerCase(), ...all, ...PROTECTED_ERROR_MESSAGE_FILTERS];
    const { merged, removed } = mergeErrorMessageFilters(current, all, {
      retiredDigestTrialCodes: ['RETIRED_TRIAL_REFUSAL'],
    });
    assert.equal(merged.includes(stale), false);
    assert.equal(merged.includes(stale.toLowerCase()), false);
    assert.ok(removed.includes(stale));
    for (const line of [...generated, ...planChangeRefusalPatterns()]) {
      assert.ok(merged.includes(line), `missing ${line}`);
    }
  });

  it('commits the digest-trial patterns in the generated list', () => {
    const committed = parseCommittedFilterList(
      readFileSync(join(process.cwd(), 'scripts/data/sentry-convex-internal-probe-filters.txt'), 'utf8'),
    );
    for (const line of generated) assert.ok(committed.includes(line), `missing ${line}`);
  });

  it('refuses a code that would put glob syntax into the filter', () => {
    assert.throws(() => digestTrialRefusalPattern('BAD*CODE'), /upper-case identifier/);
  });
});
