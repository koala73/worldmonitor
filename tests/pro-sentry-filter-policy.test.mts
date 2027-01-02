import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MARKETING_IGNORE_ERRORS,
  marketingBeforeSend,
  sanitizeMarketingRequestUrl,
  type PolicyEvent,
} from '../pro-test/src/sentry-filter-policy.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const MARKETING_INLINE_SCRIPT_FILES = [
  'pro-test/welcome.html',
  'pro-test/index.html',
  'pro-test/prerender.mjs',
] as const;

let marketingSourceCache: { rel: string; code: string }[] | undefined;

/**
 * Every first-party source file the marketing bundle can execute.
 *
 * `pro-test/src` alone is NOT the bundle's boundary: `App.tsx` and `main.tsx`
 * import leaf modules out of the repo-root `shared/` tree, and the HTML and
 * prerender entrypoints contain inline scripts. The out-of-tree imports are
 * resolved from the source so a new one is covered when it is added.
 *
 * Third-party package code is deliberately out of scope: `node_modules` is
 * neither reviewable nor stable enough to assert on.
 */
function marketingFirstPartySources(): { rel: string; code: string }[] {
  if (marketingSourceCache) return marketingSourceCache;

  const seen = new Map<string, string>();
  for (const f of readdirSync(resolve(root, 'pro-test/src'), { recursive: true, encoding: 'utf-8' })) {
    if (!/\.(ts|tsx)$/.test(f)) continue;
    const rel = `pro-test/src/${f}`;
    seen.set(rel, readFileSync(resolve(root, rel), 'utf-8'));
  }
  // Resolve each `shared/` import from the importing file's own directory, so
  // `../../` from App.tsx and `../../../` from components/ land on the same
  // tree, and accept `.ts` or `.js` leaves. Walked as a queue so a shared
  // module that imports another is covered too.
  const queue = [...seen.keys()];
  while (queue.length > 0) {
    const from = queue.shift()!;
    for (const m of seen.get(from)!.matchAll(/from '(\.\.?\/[\w./-]+)'/g)) {
      const stem = resolve(root, dirname(from), m[1]!).slice(root.length + 1).replace(/\.(?:js|ts)$/, '');
      if (!stem.startsWith('shared/') && !stem.startsWith('scripts/shared/')) continue;
      const rel = [`${stem}.ts`, `${stem}.js`].find((candidate) => existsSync(resolve(root, candidate)));
      if (!rel || seen.has(rel)) continue;
      seen.set(rel, readFileSync(resolve(root, rel), 'utf-8'));
      queue.push(rel);
    }
  }
  for (const rel of MARKETING_INLINE_SCRIPT_FILES) {
    seen.set(rel, readFileSync(resolve(root, rel), 'utf-8'));
  }

  marketingSourceCache = [...seen].map(([rel, code]) => ({ rel, code }));
  return marketingSourceCache;
}

/**
 * The marketing surface (`/` and `/pro`) runs its own `@sentry/react` client,
 * so none of `src/bootstrap/sentry-init.ts` applies to it. Every event below is
 * a real production event pulled from the 2026-08-19 triage; each `sdk` was
 * `sentry.javascript.react` with a null release, which is what distinguishes a
 * marketing-bundle event from a dashboard one.
 *
 * Both halves matter. The suppression cases prove the policy fires; the KEEP
 * cases are positive controls that prove each gate is load-bearing — delete the
 * length bound or the `!hasFirstParty` gate and a KEEP case goes red instead of
 * the suite staying green on absence alone.
 */

/**
 * Sentry's InboundFilters tests a pattern against the exception value AND the
 * combined `"<type>: <value>"` form — which is why entries like
 * `/^TypeError: Load failed/` can anchor on the type prefix.
 */
function isIgnored(type: string, value: string): boolean {
  return MARKETING_IGNORE_ERRORS.some((p) => p.test(value) || p.test(`${type}: ${value}`));
}

function event(value: string, filenames: string[] = []): PolicyEvent {
  return {
    exception: {
      values: [{
        value,
        stacktrace: { frames: filenames.map((filename) => ({ filename })) },
      }],
    },
  };
}

/**
 * The checkout catch on this surface reports with an ownership tag
 * (`kind: 'checkout_request_failed'`). A tag can only be honoured by a filter
 * that runs late enough to read it: `ignoreErrors` is applied as an SDK event
 * processor inside `prepareEvent`, before `marketingBeforeSend` and blind to
 * both tags and frames, so a network-worded entry there silently discards an
 * owned checkout failure. The retry widening shipped to this bundle makes those
 * exact wordings more reachable, so the suppression has to move late enough to
 * see the tag (WORLDMONITOR-Q4).
 */
describe('marketingBeforeSend — owned network failures survive (WORLDMONITOR-Q4)', () => {
  const CHECKOUT_TAGS = {
    surface: 'pro-marketing',
    code: 'service_unavailable',
    kind: 'checkout_request_failed',
  };

  for (const [type, value] of [
    ['TypeError', 'Failed to fetch'],
    ['TypeError', 'Load failed'],
    ['TypeError', 'NetworkError when attempting to fetch resource.'],
  ]) {
    it(`keeps "${type}: ${value}" once checkout has claimed it`, () => {
      assert.equal(
        isIgnored(type, value),
        false,
        `"${value}" must not be dropped by ignoreErrors — that layer cannot see the ownership tag`,
      );
      const owned = { ...event(`${type}: ${value}`), tags: { ...CHECKOUT_TAGS } };
      assert.equal(marketingBeforeSend(owned), owned);
    });

    it(`still drops "${type}: ${value}" with no first-party report`, () => {
      // The counter-fixture. Moving the pattern must not widen it: an untagged
      // network failure stays as suppressed as it was in ignoreErrors.
      assert.equal(marketingBeforeSend(event(`${type}: ${value}`)), null);
    });
  }
});

describe('marketing ignoreErrors', () => {
  it('drops the WKWebView host-bridge timeout (WORLDMONITOR-ZY)', () => {
    assert.equal(
      isIgnored('Error', 'WKWebView API client did not respond to this postMessage'),
      true,
    );
  });

  it('drops the extension runtime.sendMessage rejection (WORLDMONITOR-ZX)', () => {
    assert.equal(isIgnored('Error', 'Invalid call to runtime.sendMessage(). Tab not found.'), true);
  });

  it('drops the extension no-listener messaging rejection (WORLDMONITOR-10N)', () => {
    // Verbatim production value. Chrome emits this exact sentence when a
    // `chrome.runtime`/`chrome.tabs` sendMessage finds no receiver — the
    // no-listener half of the `runtime.sendMessage()` entry above, and a
    // different sentence, so that pattern does not cover it.
    assert.equal(
      isIgnored('Error', 'Could not establish connection. Receiving end does not exist.'),
      true,
    );
  });

  // Positive control: the match is substring-based, so phrasing that shares
  // only the opening clause must stay reportable.
  it('keeps near-miss connection errors lacking the no-listener sentence', () => {
    assert.equal(isIgnored('Error', 'Could not establish connection to Dodo'), false);
  });

  it('drops the Zalo in-app-browser bridge global (WORLDMONITOR-102)', () => {
    // Verbatim production value; Safari phrases a missing global this way.
    assert.equal(isIgnored('ReferenceError', "Can't find variable: zaloJSV2"), true);
    // Chrome/Edge phrasing for the same missing global.
    assert.equal(isIgnored('ReferenceError', 'zaloJSV2 is not defined'), true);
  });

  it('drops the iOS in-app WebView native bridge (WORLDMONITOR-108)', () => {
    // Verbatim production value: Safari phrases the missing bridge this way,
    // thrown from the host app's injected `sendDataToNative`.
    assert.equal(
      isIgnored('TypeError', "undefined is not an object (evaluating 'window.webkit.messageHandlers')"),
      true,
    );
    // Chrome/Android in-app views phrase the same dereference differently.
    assert.equal(
      isIgnored('TypeError', "Cannot read properties of undefined (reading 'messageHandlers')"),
      false,
      'the pattern keys on the webkit-qualified path, not a bare `messageHandlers` read',
    );
  });

  it('drops the Brave iOS injected wallet shim (WORLDMONITOR-16Z)', () => {
    // Verbatim production value: Brave / iOS 18.7 on /pro, one frame on the
    // document itself (the browser's injected user script).
    assert.equal(
      isIgnored('TypeError', "undefined is not an object (evaluating 'window.ethereum.selectedAddress = undefined')"),
      true,
    );
    // A first-party message that merely names the wallet global survives.
    assert.equal(isIgnored('Error', 'Checkout failed: window.ethereum unavailable'), false);
  });

  it('drops the WebKit error from the injected wallet shim calling window.ethereum.emit', () => {
    // Synthetic equivalent of the TypeError reported on /pro by the injected script.
    const value = "undefined is not an object (evaluating 'window.ethereum.emit')";
    assert.equal(isIgnored('TypeError', value), true);
  });

  it('keeps a WebKit property access error from the first-party marketing bundle', () => {
    const value = "undefined is not an object (evaluating 'x.y')";
    const kept: PolicyEvent = {
      exception: {
        values: [{
          type: 'TypeError',
          value,
          stacktrace: { frames: [{ filename: 'https://www.worldmonitor.app/pro/assets/index-a1b2c3.js' }] },
        }],
      },
    };
    assert.equal(isIgnored('TypeError', value), false);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('pins the marketing surface as free of the injected wallet shim expressions', () => {
    const hits = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\bethereum\.(?:selectedAddress|emit)\b/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(hits, [], 'the marketing surface now touches ethereum.selectedAddress or ethereum.emit — re-derive the WORLDMONITOR-16Z rules');
  });

  it('drops Brave iOS injected __firefox__ script errors (WORLDMONITOR-16Z, WORLDMONITOR-1K0)', () => {
    // Verbatim production values: Brave / iOS 18.7 on `/`, one frame on the
    // welcome document (line 1) from Brave iOS's Firefox-derived user scripts.
    assert.equal(
      isIgnored('TypeError', "undefined is not an object (evaluating 'window.__firefox__.reader')"),
      true,
    );
    assert.equal(
      isIgnored('TypeError', "undefined is not an object (evaluating 'window.__firefox__.reader.checkReadability')"),
      true,
    );
    assert.equal(
      isIgnored('ReferenceError', "Can't find variable: __firefox__"),
      true,
    );
    // Counter-fixtures: a first-party message that merely mentions the word
    // survives, as do non-matching identifiers and unrelated globals.
    assert.equal(isIgnored('Error', 'Pricing load failed: window.__firefox__ missing'), false);
    assert.equal(isIgnored('Error', "Telemetry failed: Can't find variable: __firefox__"), false);
    assert.equal(isIgnored('ReferenceError', "Can't find variable: __firefox__Helper"), false);
    assert.equal(
      isIgnored('TypeError', "undefined is not an object (evaluating 'window.firefox.reader')"),
      false,
    );
    assert.equal(
      isIgnored('TypeError', "undefined is not an object (evaluating 'window.wmPricing.plans')"),
      false,
    );
  });

  it('pins the marketing surface as __firefox__-free, which is what licenses the rule', () => {
    const hits = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\b__firefox__\b/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(hits, [], 'the marketing surface now references __firefox__; re-derive the WORLDMONITOR-16Z / WORLDMONITOR-1K0 rule');
  });

  it("drops Meta's in-app browser _META namespace read (WORLDMONITOR-1G0)", () => {
    // Synthetic value in WebKit's shape: Instagram / iOS on `/`, frames on the
    // welcome document only.
    assert.equal(isIgnored('TypeError', "undefined is not an object (evaluating 'window._META.SomeFlag')"), true);
    // A first-party message that merely names the word survives, as does a
    // different global read in the same envelope.
    assert.equal(isIgnored('Error', 'Pricing load failed: window._META missing'), false);
    assert.equal(isIgnored('TypeError', "undefined is not an object (evaluating 'window.META.SomeFlag')"), false);
    assert.equal(isIgnored('TypeError', "undefined is not an object (evaluating 'window.wmPricing.plans')"), false);
  });

  it('pins the marketing surface as _META-free, which is what licenses the rule', () => {
    const hits = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\b_META\b/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(hits, [], 'the marketing surface now names _META — re-derive the WORLDMONITOR-1G0 rule');
  });

  // Positive control for the `\b` bounds on the Zalo entry: the pattern must
  // key on the identifier, not on a substring that a longer word contains.
  it('keeps an error that merely mentions a similar word', () => {
    assert.equal(isIgnored('ReferenceError', "Can't find variable: zaloJSV2Extended"), false);
  });

  it('drops the injected bare-jQuery ReferenceError (WORLDMONITOR-11F)', () => {
    // Verbatim production value. Firefox 148 / Linux, single frame on the
    // prerendered welcome document, `sentry.javascript.react` with a null
    // release — a marketing-bundle event, so the dashboard's own
    // `/jQuery is not defined/` entry never ran on it.
    assert.equal(isIgnored('ReferenceError', 'jQuery is not defined'), true);
  });

  // Positive control for the anchors. `ignoreErrors` is frame-blind, so an
  // unanchored copy of the dashboard's pattern would also swallow a
  // first-party message that merely contains the phrase. Drop the `^`/`$` and
  // this goes red.
  it('keeps a first-party message that merely contains the jQuery phrase', () => {
    assert.equal(
      isIgnored('Error', 'Checkout aborted: jQuery is not defined on the host page'),
      false,
    );
    assert.equal(isIgnored('ReferenceError', 'jQueryUI is not defined'), false);
  });

  it('pins the marketing surface as bare-jQuery-free, which is what licenses the rule', () => {
    // The WORLDMONITOR-11F suppression is licensed by the identifier, not by
    // the frame: a `ReferenceError: jQuery is not defined` can only come from
    // code that reads `jQuery` as a bare identifier, and no first-party source
    // on this surface holds one. If that changes, the entry must move behind a
    // frame gate — fail loudly here rather than silently hide a real bug.
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\bjQuery\b/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now references jQuery — re-derive the WORLDMONITOR-11F rule');
  });

  // Positive control: the array must not have grown a pattern broad enough to
  // swallow an ordinary marketing-bundle bug.
  it('keeps a genuine first-party error message', () => {
    assert.equal(
      isIgnored('TypeError', "Cannot read properties of undefined (reading 'entitlement')"),
      false,
    );
    assert.equal(isIgnored('Error', 'Dodo checkout session could not be created'), false);
  });
});

describe('marketing Sentry request URL privacy', () => {
  it('removes query strings and unsafe auth fragments from production event URLs', () => {
    assert.equal(
      sanitizeMarketingRequestUrl(
        'https://www.worldmonitor.app/pro?wm_referral=private#access_token=private',
      ),
      'https://www.worldmonitor.app/pro',
    );
  });

  it('retains only approved public marketing routes and section hashes', () => {
    assert.equal(
      sanitizeMarketingRequestUrl(
        'https://www.worldmonitor.app/pro/?checkout_session=private#pricing',
      ),
      'https://www.worldmonitor.app/pro#pricing',
    );
    assert.equal(
      sanitizeMarketingRequestUrl('https://www.worldmonitor.app/?ref=private#enterprise-contact'),
      'https://www.worldmonitor.app/#enterprise-contact',
    );
    assert.equal(
      sanitizeMarketingRequestUrl('https://www.worldmonitor.app/pro?utm_source=mcp#plan-proBusiness'),
      'https://www.worldmonitor.app/pro#plan-proBusiness',
    );
    assert.equal(
      sanitizeMarketingRequestUrl('https://www.worldmonitor.app/dashboard?token=private'),
      undefined,
    );
    assert.equal(sanitizeMarketingRequestUrl('not a URL?token=private'), undefined);
  });
});

describe('marketingBeforeSend — bare minified symbol', () => {
  it('drops a whole-message minified symbol (WORLDMONITOR-ZZ "ga", -ZW "Ba")', () => {
    // Real frames: the prerendered welcome document itself, from an iOS
    // Google-app in-app browser injecting its own script.
    assert.equal(marketingBeforeSend(event('ga', ['https://www.worldmonitor.app/'])), null);
    assert.equal(marketingBeforeSend(event('Ba', ['https://www.worldmonitor.app/'])), null);
  });

  // Positive control for the length bound. `plan` is 4 characters, so the gate
  // must let it through; without this, widening `<= 3` to `<= 8` would go
  // unnoticed and start hiding real errors.
  it('keeps a 4-character message', () => {
    const kept = event('plan');
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // Positive control for the "identifier only" shape.
  it('keeps a short message that is not a bare identifier', () => {
    for (const value of ['404', 'a b', '']) {
      const kept = event(value);
      assert.equal(marketingBeforeSend(kept), kept, `expected ${JSON.stringify(value)} kept`);
    }
  });
});

describe('marketingBeforeSend — stale chunk after deploy', () => {
  it('drops the zero-frame Safari phrasing (WORLDMONITOR-15)', () => {
    // The real event carried no stacktrace at all.
    assert.equal(marketingBeforeSend(event('Importing a module script failed.')), null);
  });

  it('drops the Chrome and Firefox phrasings and the link-time counterpart', () => {
    for (const value of [
      'Failed to fetch dynamically imported module: https://www.worldmonitor.app/pro/assets/index-a1b2c3.js',
      'error loading dynamically imported module',
      "Importing binding name 'WelcomeApp' is not found.",
    ]) {
      assert.equal(marketingBeforeSend(event(value)), null, `expected ${value} dropped`);
    }
  });

  // One runtime condition — a chunk imports a named export a sibling no longer
  // provides after a deploy — spelled three ways. The dashboard covered WebKit's
  // and Gecko's and still reported V8's for months on `does not` vs `doesn't`
  // (WORLDMONITOR-149); this surface covered neither `requested module` wording.
  // Pinned as a set so the next engine variant is a decision, not a silent gap.
  const MODULE_LINK_SPELLINGS = [
    "The requested module './feeds-BoXv5LqL.js' does not provide an export named 's'",
    "The requested module './feeds-BoXv5LqL.js' doesn't provide an export named: 's'",
    "Importing binding name 's' is not found.",
  ];

  it('drops every engine spelling of the module-LINK failure', () => {
    for (const value of MODULE_LINK_SPELLINGS) {
      assert.equal(marketingBeforeSend(event(value)), null, `expected ${value} dropped`);
    }
  });

  // Preservation counterpart for the spellings added above: the `!hasFirstParty`
  // gate must still hand back a link failure attributable to this bundle.
  it('keeps every engine spelling of the module-LINK failure on a marketing frame', () => {
    for (const value of MODULE_LINK_SPELLINGS) {
      const kept = event(value, ['/pro/assets/index-a1b2c3.js']);
      assert.equal(marketingBeforeSend(kept), kept, `expected ${value} kept`);
    }
  });

  // The rule keys on the runtime sentence, not on the phrase appearing anywhere
  // in a message this bundle produced itself.
  it('keeps a first-party error that merely mentions the export wording', () => {
    const kept = event(
      "Config validation failed: './plans.ts' does not provide an export named 'PLANS'",
      ['pro-test/src/WelcomeApp.tsx'],
    );
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('ignores the Sentry SDK chunk when deciding first-partyness', () => {
    // Only frame is Sentry's own hashed chunk → still no first-party evidence.
    assert.equal(
      marketingBeforeSend(event('Importing a module script failed.', [
        '/pro/assets/sentry-DMxp_zBn.js',
      ])),
      null,
    );
  });

  // Positive control for the `!hasFirstParty` gate. A module-load failure that
  // DOES ride one of our own chunks is a real `import()` regression and must
  // survive; drop the gate and this goes red.
  it('keeps a module-load failure that carries a marketing-bundle frame', () => {
    const kept = event('Failed to fetch dynamically imported module', [
      '/pro/assets/index-a1b2c3.js',
    ]);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps a module-load failure that carries a source-mapped frame', () => {
    const kept = event('Importing a module script failed.', ['pro-test/src/WelcomeApp.tsx']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // Positive control: an ordinary crash must pass straight through.
  it('keeps an ordinary first-party crash', () => {
    const kept = event("Cannot read properties of undefined (reading 'plan')", [
      '/pro/assets/index-a1b2c3.js',
    ]);
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('marketingBeforeSend — Puppeteer crawler and page-evaluated /sw.js', () => {
  const inNull = "Cannot use 'in' operator to search for 'data' in null";

  it('drops an error whose stack runs through a Puppeteer evaluate frame (WORLDMONITOR-169)', () => {
    // The crawler fired a synthetic compositionend into Clerk's React handler.
    const dropped: PolicyEvent = {
      exception: {
        values: [{
          type: 'TypeError',
          value: inNull,
          stacktrace: {
            frames: [
              {
                filename: 'file:///C:/snapshot/common-browser-driver/common/browser/adapters/puppeteer-adapter.js',
                function: 'async pptr:evaluate;PuppeteerPage.evaluate%20',
              },
              { filename: '/pro/assets/clerk-a1b2c3.js', function: 'rb' },
            ],
          },
        }],
      },
    };
    assert.equal(marketingBeforeSend(dropped), null);
  });

  it('keeps a "puppeteer"-named frame that lacks the pptr: source URL', () => {
    const kept: PolicyEvent = {
      exception: {
        values: [{
          type: 'TypeError',
          value: inNull,
          stacktrace: {
            frames: [
              { filename: '/pro/assets/puppeteer-helpers-a1b2c3.js', function: 'puppeteerLikeDriver' },
              { filename: '/pro/assets/index-a1b2c3.js', function: 'rb' },
            ],
          },
        }],
      },
    };
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps the same error when no Puppeteer frame is in the stack', () => {
    const kept = event(inNull, ['/pro/assets/clerk-a1b2c3.js', '/pro/assets/index-a1b2c3.js']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('drops an error whose only frames are the root /sw.js (WORLDMONITOR-168)', () => {
    assert.equal(
      marketingBeforeSend(event("Cannot read properties of null (reading 'src')", [
        'https://www.worldmonitor.app/sw.js',
        'https://www.worldmonitor.app/sw.js',
      ])),
      null,
    );
  });

  it('keeps a /sw.js frame that shares the stack with marketing code', () => {
    const kept = event("Cannot read properties of null (reading 'src')", [
      'https://www.worldmonitor.app/sw.js',
      '/pro/assets/index-a1b2c3.js',
    ]);
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('marketingBeforeSend — injected-script recursion', () => {
  it('drops the document-framed stack overflow (WORLDMONITOR-103)', () => {
    // Verbatim production event: Chrome Mobile iOS, every frame on the
    // prerendered document, whose reported lines sit inside inert JSON-LD.
    assert.equal(
      marketingBeforeSend(event('Maximum call stack size exceeded.', [
        'https://www.worldmonitor.app/',
        'https://www.worldmonitor.app/',
      ])),
      null,
    );
  });

  it('drops the Chrome and Firefox phrasings', () => {
    for (const value of ['Maximum call stack size exceeded', 'too much recursion']) {
      assert.equal(
        marketingBeforeSend(event(value, ['https://www.worldmonitor.app/'])),
        null,
        `expected ${value} dropped`,
      );
    }
  });

  // Positive control for the `!hasFirstParty` gate. A render loop inside our
  // own bundle is the realistic first-party cause of this exact message and
  // must still page; delete the gate and this goes red.
  it('keeps a stack overflow that carries a marketing-bundle frame', () => {
    const kept = event('Maximum call stack size exceeded.', [
      '/pro/assets/index-a1b2c3.js',
    ]);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps a stack overflow that carries a source-mapped frame', () => {
    const kept = event('too much recursion', ['pro-test/src/WelcomeApp.tsx']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // Positive control that the recursion pattern is not broad enough to swallow
  // an ordinary frameless crash from this bundle.
  it('keeps an unrelated frameless error', () => {
    const kept = event('Dodo checkout session could not be created');
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('marketing ignoreErrors — in-app-browser injected globals (2026-08-27 triage)', () => {
  it("drops Twitter's in-app browser chrome script (WORLDMONITOR-10T, -10V)", () => {
    // Verbatim production values. The Twitter iOS in-app browser draws its own
    // toolbar over the page and its layout script (`init`,
    // `updateFooterPositions`, `updateGapFiller`) reads these before the host
    // defines them.
    assert.equal(isIgnored('ReferenceError', "Can't find variable: currentInset"), true);
    assert.equal(isIgnored('ReferenceError', "Can't find variable: CONFIG"), true);
  });

  // Positive control for the `\b` bound: the pattern must key on the whole
  // identifier, not a prefix a first-party name could share.
  it('keeps a longer identifier that merely starts with a suppressed name', () => {
    assert.equal(isIgnored('ReferenceError', "Can't find variable: CONFIGURATION"), false);
    assert.equal(isIgnored('ReferenceError', "Can't find variable: currentInsetTop"), false);
  });

  it("drops the Friendly app's media-player bridge (WORLDMONITOR-10Z)", () => {
    assert.equal(
      isIgnored(
        'TypeError',
        "undefined is not an object (evaluating 'window.__65829_Friendly.mediaPlayerBridge.resumePlayingInBackground')",
      ),
      true,
    );
    // The numeric infix rotates per install, so the pattern must match the
    // shape, not the one instance observed.
    assert.equal(
      isIgnored('TypeError', "undefined is not an object (evaluating 'window.__41_Friendly.x')"),
      true,
    );
  });

  it('keeps a Friendly-like name that is not the GUID-suffixed global', () => {
    assert.equal(isIgnored('ReferenceError', "Can't find variable: FriendlyHelper"), false);
  });

  it("drops Apple's WKWebView find-on-page bridge (WORLDMONITOR-10W)", () => {
    assert.equal(
      isIgnored('ReferenceError', "Can't find variable: WKWebView_RemoveAllHighlights"),
      true,
    );
    // Chrome/Android phrasing of the same missing global.
    assert.equal(isIgnored('ReferenceError', 'WKWebView_SetHighlight is not defined'), true);
  });

  it('keeps the unprefixed WKWebView word so a real message still reports', () => {
    assert.equal(isIgnored('Error', 'WKWebView failed to render our checkout frame'), false);
  });

  it("drops Android WebView's Java-bridge teardown error (WORLDMONITOR-117)", () => {
    // Verbatim production value: Instagram 415 on Android 13, fired from a
    // `beforeunload` listener, with only infra frames (the `/pro/assets/
    // sentry-*.js` chunk and two `<anonymous>`) — so `marketingBeforeSend`'s
    // frame gates have nothing to act on and this must be message-level.
    assert.equal(
      isIgnored('Error', 'Error invoking enableButtonsClickedMetaDataLogging: Java object is gone'),
      true,
    );
    // The method name in the sentence is whatever bridge the host app called,
    // so the pattern keys on Chromium's fixed suffix, not the one observed
    // method.
    assert.equal(isIgnored('Error', 'Error invoking getDeviceInfo: Java object is gone'), true);
  });

  it('drops the envelope with a non-ASCII bridge method name', () => {
    // Java identifiers are not ASCII-only — `@JavascriptInterface
    // obtenirDonnées()` is legal and Chromium emits the same sentence for it.
    // An `[\w$]+` slot silently misses these because JavaScript's `\w` is
    // ASCII-only, which is what these controls exist to catch (PR #7356
    // review).
    assert.equal(isIgnored('Error', 'Error invoking obtenirDonnées: Java object is gone'), true);
    assert.equal(isIgnored('Error', 'Error invoking 获取设备信息: Java object is gone'), true);
    assert.equal(isIgnored('Error', 'Error invoking процесс: Java object is gone'), true);
  });

  it('keeps a first-party message that merely CONTAINS the phrase', () => {
    // The control that matters, and the one an unanchored `/Java object is
    // gone/` fails: `ignoreErrors` is frame-blind, so a substring pattern drops
    // this even with a `/pro/assets/*.js` frame on the stack. Changing a word
    // the pattern requires (`gateway` for `object`) does NOT exercise this —
    // that control passes against the unanchored pattern too, so it can never
    // fail (PR #7354 review).
    assert.equal(isIgnored('Error', 'Our Java object is gone'), false);
    assert.equal(isIgnored('Error', 'Session expired: Java object is gone'), false);
    assert.equal(
      isIgnored('Error', 'Error invoking foo: Java object is gone (retrying)'),
      false,
    );
  });

  it('keeps other Java-flavoured messages so a real one still reports', () => {
    assert.equal(isIgnored('Error', 'Java object is missing'), false);
    assert.equal(isIgnored('Error', 'Our Java gateway is gone'), false);
  });

  it("drops the Java bridge's other Chromium reason (WORLDMONITOR-126)", () => {
    // Verbatim production value: Chrome Mobile 153 on Android 10 at `/`, fired
    // through Sentry's `setTimeout` instrumentation from an injected
    // `scanForForms` autofill scan, with only the `/pro/assets/sentry-*.js`
    // chunk and one `<anonymous>` on the stack.
    //
    // `GinJavaBridgeError` has more than one member, and the dashboard array
    // enumerates two of them (`src/bootstrap/sentry-init.ts`). #7356 copied
    // only `Java object is gone` to this surface, so the second reason fell
    // through to a separate issue on the marketing client. The reasons stay
    // ENUMERATED rather than slotted: a Chromium reason we have not seen should
    // surface as a new issue and be added deliberately, because
    // under-suppression announces itself and over-suppression does not.
    assert.equal(
      isIgnored('Error', 'Error invoking log: Java bridge method invocation error'),
      true,
    );
    // The method slot is shape-matched here too, per the entry above.
    assert.equal(
      isIgnored('Error', 'Error invoking 获取设备信息: Java bridge method invocation error'),
      true,
    );
  });

  it('keeps a first-party message that merely CONTAINS the second reason', () => {
    // Same control as the `Java object is gone` half: `ignoreErrors` is
    // frame-blind, so only the complete anchored Chromium sentence may match.
    assert.equal(isIgnored('Error', 'Java bridge method invocation error'), false);
    assert.equal(
      isIgnored('Error', 'Relay failed: Java bridge method invocation error'),
      false,
    );
    assert.equal(
      isIgnored('Error', 'Error invoking log: Java bridge method invocation error (retrying)'),
      false,
    );
  });

  it('keeps an unenumerated Chromium reason so it surfaces as a new issue', () => {
    // The safe failure direction the entry documents: a reason we have never
    // observed must still report rather than be swallowed by a widened slot.
    assert.equal(isIgnored('Error', 'Error invoking log: Java exception was raised'), false);
  });

  it('pins the marketing surface as `Error invoking`-free, which is what licenses the rule', () => {
    // What licenses matching the envelope at all: a pure-web bundle owns no
    // `@JavascriptInterface` object, so it can never emit Chromium's sentence.
    // The dashboard test pins the same scan for its own copy.
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /Error invoking/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now emits `Error invoking` — re-derive the WORLDMONITOR-117/-126 rule');
  });
});

describe("MARKETING_IGNORE_ERRORS — DuckDuckGo's feature registry (WORLDMONITOR-127)", () => {
  it('drops the registry miss the dashboard has always dropped', () => {
    // Verbatim production value: DuckDuckGo 18.1 / macOS at `/`, captured
    // through `onunhandledrejection` with a NULL stacktrace — zero frames, so
    // `marketingBeforeSend`'s frame gates cannot reach it and only a message
    // rule can. The dashboard has suppressed the same sentence since
    // `/feature named .\w+. was not found/` landed in
    // `src/bootstrap/sentry-init.ts`; the marketing client is a separate init,
    // which is the gap this closes.
    assert.equal(isIgnored('Error', 'feature named `pageContext` was not found'), true);
  });

  it('slots the feature name, because DuckDuckGo adds features per release', () => {
    // Deliberately NOT enumerated like the `Error invoking` reasons above: the
    // name is a third-party identifier, not a vocabulary we review member by
    // member, so every future feature shares the one disposition.
    assert.equal(isIgnored('Error', 'feature named `duckPlayer` was not found'), true);
    assert.equal(isIgnored('Error', 'feature named `click-to-load` was not found'), true);
  });

  it('keeps a first-party message that merely CONTAINS the phrase', () => {
    // `ignoreErrors` is frame-blind, so only the complete anchored sentence may
    // match — an unanchored copy of the dashboard's entry would also swallow
    // our own wording riding a `/pro/assets/*.js` frame.
    assert.equal(isIgnored('Error', 'feature named `pageContext` was not found'.toUpperCase()), false);
    assert.equal(
      isIgnored('Error', 'Config load failed: feature named `pageContext` was not found'),
      false,
    );
    assert.equal(
      isIgnored('Error', 'feature named `pageContext` was not found (retrying)'),
      false,
    );
  });

  it('keeps a re-quoted future wording so it surfaces as a new issue', () => {
    // The backticks are matched literally. If DuckDuckGo re-quotes the message
    // it must report rather than be swallowed by a loosened delimiter — the
    // safe failure direction this policy keeps.
    assert.equal(isIgnored('Error', "feature named 'pageContext' was not found"), false);
    assert.equal(isIgnored('Error', 'feature named "pageContext" was not found'), false);
  });

  it('pins the marketing surface as `feature named`-free, which is what licenses the rule', () => {
    // What licenses a frame-blind rule at all: the registry, its wording and
    // its features are all DuckDuckGo's, and a pure-web bundle has no such
    // registry to miss a lookup in.
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /feature named/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now emits `feature named` — re-derive the WORLDMONITOR-127 rule');
  });
});

describe('marketingBeforeSend — Safari-masked injected script (WORLDMONITOR-110)', () => {
  it('drops a readonly-property write whose only executable frames are masked', () => {
    // Verbatim production stack: iOS 18.7 / Mobile Safari 26.6, four
    // `webkit-masked-url://hidden/` frames plus the prerendered document.
    assert.equal(
      marketingBeforeSend(event('Attempting to change value of a readonly property.', [
        'webkit-masked-url://hidden/',
        'webkit-masked-url://hidden/',
        '[native code]',
        'https://www.worldmonitor.app/',
      ])),
      null,
    );
  });

  // Positive control for the `!hasFirstParty` half: a strict-mode write to a
  // frozen object inside our own bundle raises this exact message and must
  // still page. Delete the gate and this goes red.
  it('keeps the same message when a marketing-bundle frame is present', () => {
    const kept = event('Attempting to change value of a readonly property.', [
      'webkit-masked-url://hidden/',
      '/pro/assets/index-a1b2c3.js',
    ]);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // Positive control for the masked-frame half: absence of first-party frames
  // alone must not suppress — the masked frame is what licenses the drop.
  it('keeps the same message when no frame is masked', () => {
    const kept = event('Attempting to change value of a readonly property.', [
      'https://www.worldmonitor.app/',
    ]);
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('marketingBeforeSend — injected screen capture blocked by permission policy (WORLDMONITOR-121)', () => {
  // Verbatim production event: Chrome 124 / Windows on `/`, an unhandled
  // rejection whose only frames are `<anonymous>:1` and an injected
  // `window.__wpxTakeSnapshot` at `<anonymous>:183`. No first-party code calls
  // getDisplayMedia, and the page's permission policy refuses display-capture.
  const DISPLAY_CAPTURE_MESSAGE = 'Failed to execute \'getDisplayMedia\' on \'MediaDevices\': Access to the feature "display-capture" is disallowed by permission policy.';
  const captureEvent = (value: string, frames: { filename?: string; function?: string }[]): PolicyEvent => ({
    exception: { values: [{ type: 'NotAllowedError', value, stacktrace: { frames } }] },
  });

  it('drops the refusal raised from an injected snapshot script', () => {
    const event = captureEvent(DISPLAY_CAPTURE_MESSAGE, [
      { filename: '<anonymous>' },
      { filename: '<anonymous>', function: 'window.__wpxTakeSnapshot' },
    ]);
    assert.equal(marketingBeforeSend(event), null);
    // Some captures carry the DOMException name inside the value.
    const prefixed = captureEvent(`NotAllowedError: ${DISPLAY_CAPTURE_MESSAGE}`, [{ filename: '<anonymous>' }]);
    assert.equal(marketingBeforeSend(prefixed), null);
  });

  // Positive control: if this bundle ever asks for screen capture, a refusal
  // breaks that feature and must page. It would ride a `/pro/assets/*.js` frame.
  it('keeps the refusal when a marketing-bundle frame is on the stack', () => {
    const kept = captureEvent(DISPLAY_CAPTURE_MESSAGE, [{ filename: '<anonymous>' }, { filename: '/pro/assets/index-a1b2c3.js' }]);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps the refusal when the caller is an inline script on the marketing document', () => {
    const kept = captureEvent(DISPLAY_CAPTURE_MESSAGE, [{ filename: '<anonymous>' }, { filename: 'https://www.worldmonitor.app/' }]);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps a frameless refusal', () => {
    const kept = captureEvent(DISPLAY_CAPTURE_MESSAGE, []);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // A frame with no filename could be the one that attributes the call to us,
  // so an otherwise-anonymous stack containing one still reports.
  it('keeps a refusal when a frame has no usable filename', () => {
    for (const unnamed of [{}, { filename: '' }, { filename: '   ' }]) {
      const kept = captureEvent(DISPLAY_CAPTURE_MESSAGE, [{ filename: '<anonymous>' }, unnamed]);
      assert.equal(marketingBeforeSend(kept), kept, JSON.stringify(unnamed));
    }
  });

  it('keeps an unrelated permission-policy refusal from an evaluated script', () => {
    const kept = captureEvent('Failed to execute \'getUserMedia\' on \'MediaDevices\': Access to the feature "camera" is disallowed by permission policy.', [{ filename: '<anonymous>' }]);
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('marketingBeforeSend — injected eval blocked by CSP (WORLDMONITOR-129)', () => {
  // Verbatim production event: Edge 150 / Windows on `/pro`, an `onerror`
  // capture whose only frames are two `<anonymous>:1` entries — a script
  // evaluated by an extension, which our `script-src` (no 'unsafe-eval') refused.
  const CSP_EVAL_MESSAGE = "Evaluating a string as JavaScript violates the following Content Security Policy directive because 'unsafe-eval' is not an allowed source of script: script-src 'self' 'strict-dynamic' 'nonce-wm-static-bootstrap'";
  const evalEvent = (value: string, filenames: string[]): PolicyEvent => ({
    exception: {
      values: [{
        type: 'EvalError',
        value,
        stacktrace: { frames: filenames.map((filename) => ({ filename })) },
      }],
    },
  });

  it('drops the CSP eval block raised from an evaluated script', () => {
    assert.equal(marketingBeforeSend(evalEvent(CSP_EVAL_MESSAGE, ['<anonymous>', '<anonymous>'])), null);
  });

  it("drops Safari's phrasing of the same block", () => {
    const safari = "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: \"script-src 'self'\".";
    assert.equal(marketingBeforeSend(evalEvent(safari, ['<anonymous>'])), null);
  });

  // Positive control for `!hasFirstParty`: if our own bundle ever reaches for
  // eval or `new Function`, the CSP breaks that code path and it must page. It
  // would ride a `/pro/assets/*.js` frame. Delete the gate and this goes red.
  it('keeps the block when a marketing-bundle frame is on the stack', () => {
    const kept = evalEvent(CSP_EVAL_MESSAGE, ['<anonymous>', '/pro/assets/index-a1b2c3.js']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // The same control for our INLINE first-party scripts (welcome.html's WebMCP
  // bootstrap, prerender.mjs's DEFERRED_STYLES_SCRIPT): an eval they issue puts
  // the document URL on the stack below the `<anonymous>` frame, and
  // `hasFirstParty` does not count document frames (PR #8022 review).
  it('keeps the block when the caller is an inline script on the marketing document', () => {
    for (const doc of ['https://www.worldmonitor.app/', 'https://www.worldmonitor.app/pro']) {
      const kept = evalEvent(CSP_EVAL_MESSAGE, ['<anonymous>', doc]);
      assert.equal(marketingBeforeSend(kept), kept);
    }
  });

  // Positive control for the evaluated-frame requirement: no frames at all is
  // absence of evidence, not proof of injection.
  it('keeps a frameless block', () => {
    const kept = evalEvent(CSP_EVAL_MESSAGE, []);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps an unrelated error from an evaluated script', () => {
    const kept = evalEvent('Invalid array length', ['<anonymous>']);
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('marketingBeforeSend — injected script inserted with unparseable source (WORLDMONITOR-12D)', () => {
  // Verbatim production event: Chrome 152 / Windows at `/`, an `onerror`
  // capture whose eight frames are all `<anonymous>`, next to breadcrumbs from
  // a third-party RUM beacon this surface never loads.
  const APPEND_PARSE_MESSAGE = "Failed to execute 'appendChild' on 'Node': Invalid regular expression: missing /";
  const PRODUCTION_FRAMES = Array.from({ length: 8 }, () => '<anonymous>');
  const parseEvent = (type: string, value: string, filenames: string[]): PolicyEvent => ({
    exception: {
      values: [{
        type,
        value,
        stacktrace: { frames: filenames.map((filename) => ({ filename })) },
      }],
    },
  });

  it('drops the parse failure raised while an evaluated script inserts its own <script>', () => {
    assert.equal(marketingBeforeSend(parseEvent('SyntaxError', APPEND_PARSE_MESSAGE, PRODUCTION_FRAMES)), null);
  });

  it('drops the other parse wordings behind the same DOM prefix', () => {
    const tokenMessage = "Failed to execute 'appendChild' on 'Node': Unexpected token '<'";
    assert.equal(marketingBeforeSend(parseEvent('SyntaxError', tokenMessage, ['<anonymous>'])), null);
  });

  // Positive control for the evaluated-stack gate: turnstile.ts and
  // debugbear-rum.ts append scripts from this bundle, and a parse failure
  // attributable to them would ride a `/pro/assets/*.js` frame.
  it('keeps the failure when a marketing-bundle frame is on the stack', () => {
    const kept = parseEvent('SyntaxError', APPEND_PARSE_MESSAGE, ['<anonymous>', '/pro/assets/index-a1b2c3.js']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // The same control for the inline scripts this surface ships, which Chrome
  // attributes to the document URL rather than `<anonymous>`.
  it('keeps the failure when the caller is an inline script on the marketing document', () => {
    for (const doc of ['https://www.worldmonitor.app/', 'https://www.worldmonitor.app/pro']) {
      const kept = parseEvent('SyntaxError', APPEND_PARSE_MESSAGE, ['<anonymous>', doc]);
      assert.equal(marketingBeforeSend(kept), kept);
    }
  });

  it('keeps a frameless failure', () => {
    const kept = parseEvent('SyntaxError', APPEND_PARSE_MESSAGE, []);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // A frame with no filename is dropped from `nonInfraFrames`, so it cannot
  // count toward the evaluated-stack proof: it may be the one frame that would
  // have named our bundle (PR #8174 review).
  it('keeps the failure when any frame has no filename', () => {
    for (const unattributed of [{}, { filename: '' }, { filename: '   ' }]) {
      const kept: PolicyEvent = {
        exception: {
          values: [{
            type: 'SyntaxError',
            value: APPEND_PARSE_MESSAGE,
            stacktrace: { frames: [{ filename: '<anonymous>' }, unattributed] },
          }],
        },
      };
      assert.equal(marketingBeforeSend(kept), kept, JSON.stringify(unattributed));
    }
  });

  // Positive control for the type gate: a script that parsed and then threw at
  // runtime is not a parse failure, whatever its message says.
  it('keeps the same message under a non-SyntaxError type', () => {
    const kept = parseEvent('TypeError', APPEND_PARSE_MESSAGE, PRODUCTION_FRAMES);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // Positive control for the DOM prefix: without it the message is just a
  // regex SyntaxError, which a `new RegExp(userInput)` in this bundle can raise.
  it('keeps a SyntaxError from evaluated code that lacks the appendChild prefix', () => {
    const kept = parseEvent('SyntaxError', 'Invalid regular expression: missing /', PRODUCTION_FRAMES);
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('marketingBeforeSend — unparseable module (WORLDMONITOR-TS)', () => {
  // `action: null` means "no tags on the event at all". It must NOT be spelled
  // `undefined`: a default parameter fires on an explicit `undefined` argument,
  // so the no-tag case would silently get `load-clerk` and the gate's positive
  // control would assert nothing.
  const typedEvent = (
    type: string,
    value: string,
    filenames: string[] = [],
    action: string | null = 'load-clerk',
  ): PolicyEvent => ({
    exception: {
      values: [{
        type,
        value,
        stacktrace: { frames: filenames.map((filename) => ({ filename })) },
      }],
    },
    ...(action === null ? {} : { tags: { action } }),
  });

  it("drops the zero-frame Clerk parse failure on a 2020 browser", () => {
    // Verbatim production event: Chrome Mobile 80 / Android 10 (TECNO KE5k),
    // `action: load-clerk`, no frames — the throw happens at parse time.
    assert.equal(marketingBeforeSend(typedEvent('SyntaxError', "Unexpected token '('")), null);
    assert.equal(marketingBeforeSend(typedEvent('SyntaxError', 'Invalid or unexpected token')), null);
  });

  it('drops the same failure from the other two Clerk loader catches', () => {
    for (const action of ['load-clerk-for-nav', 'open-sign-in']) {
      assert.equal(
        marketingBeforeSend(typedEvent('SyntaxError', "Unexpected token '('", [], action)),
        null,
        `expected ${action} dropped`,
      );
    }
  });

  // Positive control for the action gate — the whole point of PR #7218's review
  // round. An identically-shaped parse rejection that did NOT come from a named
  // SDK-loader catch (an unhandled `import()` rejection, or a loader added
  // later without being allowlisted) must still report: that shape is how a
  // genuinely broken chunk would arrive, and swallowing it would hide it.
  it('keeps an identically-shaped parse failure with no action tag', () => {
    const kept = typedEvent('SyntaxError', "Unexpected token '('", [], null);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps a parse failure from an action that is not an SDK loader', () => {
    const kept = typedEvent('SyntaxError', "Unexpected token '('", [], 'check-entitlement');
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // Positive control for the type gate: a first-party bug raises TypeError, not
  // SyntaxError, and must survive even with an identical message and no frames.
  it('keeps the same frameless message under a non-SyntaxError type', () => {
    const kept = typedEvent('TypeError', "Unexpected token '('");
    assert.equal(marketingBeforeSend(kept), kept);
  });

  // Positive control for the empty-stack gate: an in-bundle `JSON.parse` on a
  // malformed API body throws exactly this and carries the calling frame.
  it('keeps a SyntaxError that carries a marketing-bundle frame', () => {
    const kept = typedEvent('SyntaxError', "Unexpected token '<'", ['/pro/assets/index-a1b2c3.js']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps a SyntaxError whose message is not a parse failure', () => {
    const kept = typedEvent('SyntaxError', 'Invalid regular expression: missing /');
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('third-party SDK loader allowlist stays true to the call sites', () => {
  // The parse rule's safety argument is "these are the only catches that stamp
  // an SDK-load action". Pin it to the source so a new loader tag added without
  // updating THIRD_PARTY_SDK_LOAD_ACTIONS is caught here rather than silently
  // widening (or narrowing) the suppression.
  it('every allowlisted action exists as a capture tag under pro-test/src', () => {
    const files = ['App.tsx', 'services/checkout.ts', 'services/clerk.ts']
      .map((f) => readFileSync(resolve(root, 'pro-test/src', f), 'utf8'))
      .join('\n');
    for (const action of ['load-clerk', 'load-clerk-for-nav', 'open-sign-in']) {
      assert.ok(
        files.includes(`action: '${action}'`),
        `allowlisted action ${action} has no capture call site`,
      );
    }
  });
});

describe('policy wiring', () => {
  // A perfect policy that nothing calls filters nothing. The values themselves
  // are exercised above; this only proves `Sentry.init` actually receives them.
  it('initSentry passes both halves of the policy to Sentry.init', () => {
    const source = readFileSync(resolve(root, 'pro-test/src/sentry.ts'), 'utf8');
    assert.match(source, /from '\.\/sentry-filter-policy'/);
    assert.match(source, /ignoreErrors:\s*MARKETING_IGNORE_ERRORS/);
    assert.match(
      source,
      /beforeSend:\s*\(event\)\s*=>\s*\{\s*const filteredEvent = marketingBeforeSend\(event\);/,
    );
    assert.match(source, /sanitizeMarketingRequestUrl\(filteredEvent\.request\.url\)/);
  });

  it('does not copy the dashboard array wholesale', () => {
    // The dashboard list is vetted against a different bundle (deck.gl /
    // MapLibre / Convex). If someone bulk-copies it here, the marketing surface
    // silently inherits suppressors for messages this bundle can emit.
    const dashboard = readFileSync(resolve(root, 'src/bootstrap/sentry-init.ts'), 'utf8');
    const dashboardCount = (dashboard.match(/^\s{6}\/.*\/,\s*(\/\/.*)?$/gm) ?? []).length;
    assert.ok(dashboardCount > 100, `sanity: expected a large dashboard array, got ${dashboardCount}`);
    // The bound is a RATCHET against bulk-copying, not a budget to spend: it
    // moves by one, in the same commit as the entry that needs the slot, and
    // only once that entry carries its own licence scan and suppression tests
    // (WORLDMONITOR-127 took it from 19 to 20, WORLDMONITOR-11B from 20 to 21,
    // WORLDMONITOR-185 from 21 to 22, WORLDMONITOR-10B from 22 to 23,
    // WORLDMONITOR-1G0 from 26 to 27, the #11671 Clerk UMD load failure from
    // 27 to 28, and the injected wallet shim's emit error from 28 to 29).
    // Raising it by more than one per entry, or ahead of an entry, defeats
    // the deliberation this red is here to force.
    assert.ok(
      MARKETING_IGNORE_ERRORS.length < 29,
      `marketing array must stay a vetted subset, got ${MARKETING_IGNORE_ERRORS.length}`,
    );
  });

  // The WORLDMONITOR-10N no-listener entry is frame-blind (ignoreErrors runs
  // before marketingBeforeSend, and the observed event carried zero frames),
  // so its only safety argument is that this surface can never itself produce
  // a runtime-messaging rejection. That premise lives in the array's comments;
  // this test turns it into a failing check. If it goes red, either move the
  // suppression behind marketingBeforeSend's first-party-frame gate or
  // re-justify message-level suppression for the new call site. Note the same
  // limit the comment carries: this covers pro-test sources, not bundled
  // vendor chunks.
  it('keeps the no-listener admission true: no runtime-messaging call site under pro-test/src', () => {
    const files = readdirSync(resolve(root, 'pro-test/src'), { recursive: true })
      .map((entry) => String(entry))
      .filter((file) => /\.(ts|tsx)$/.test(file) && !file.endsWith('sentry-filter-policy.ts'));
    assert.ok(files.length > 0, 'sanity: expected to scan pro-test sources');
    const offenders = files.filter((file) =>
      /chrome\.runtime|browser\.runtime|\bsendMessage\b/.test(
        readFileSync(resolve(root, 'pro-test/src', file), 'utf8'),
      ),
    );
    assert.deepEqual(offenders, []);
  });
});

// ─── WORLDMONITOR-107: wallet-extension JSON-RPC rejection ────────────────────
//
// `{code: -32603, message: "Internal JSON-RPC error."}` rejected into
// `onunhandledrejection` on `https://www.worldmonitor.app/`. Sentry has no
// Error to work with, so it synthesises
// `UnhandledRejection: Object captured as promise rejection with keys: code, message`
// with `stacktrace: null` and stores the object at `extra.__serialized__`.
//
// The dashboard has dropped this shape since #4005 via a bare
// `/^Object captured as promise rejection with keys:/` in `ignoreErrors`. The
// marketing bundle runs a separate client, which is the same gap that let
// WORLDMONITOR-15/-102/-108/-10N/-10T through — but the dashboard's wording-only
// entry is NOT safe to copy here: this React bundle can itself reject with a
// plain object, and a synthetic rejection has no stack, so `!hasFirstParty`
// cannot tell ours from an extension's.
//
// The JSON-RPC reserved error range is the discriminator instead, and it is
// structural rather than a wording heuristic: `pro-test/src` holds no JSON-RPC
// client at all (it speaks REST to our API and to Clerk), so a payload carrying
// a −32768..−32000 `code` can only come from an injected EIP-1193 wallet
// provider. Same design as THIRD_PARTY_SDK_LOAD_ACTIONS above — name the thing
// that proves third-party origin, don't pattern-match the prose.
describe('marketing beforeSend — wallet JSON-RPC rejection (WORLDMONITOR-107)', () => {
  const rejection = (code: unknown): PolicyEvent => ({
    exception: {
      values: [{
        type: 'UnhandledRejection',
        value: 'Object captured as promise rejection with keys: code, message',
      }],
    },
    extra: { __serialized__: { code, message: 'Internal JSON-RPC error.' } },
  });

  it('drops the verbatim production event', () => {
    assert.equal(marketingBeforeSend(rejection(-32603)), null);
  });

  it('drops the rest of the JSON-RPC reserved range', () => {
    // -32000 (server error) and -32700 (parse error) bound the reserved block;
    // wallets use several of them.
    for (const code of [-32000, -32700, -32768]) {
      assert.equal(marketingBeforeSend(rejection(code)), null, `code ${code}`);
    }
  });

  it('drops the dominant production shape: an EIP-1193 4001 from the wallet', () => {
    // 8 of the issue's 9 events, including its first, were this payload. The
    // original rule matched only the one -32603 event, so the issue kept
    // regressing after every resolve.
    assert.equal(marketingBeforeSend({
      exception: {
        values: [{
          type: 'UnhandledRejection',
          value: 'Object captured as promise rejection with keys: code, message',
        }],
      },
      extra: { __serialized__: { code: 4001, message: 'synthetic wallet account error' } },
    }), null);
  });

  it('drops every EIP-1193 provider error code', () => {
    // EIP-1193 §Provider Errors: 4001 user rejected, 4100 unauthorized,
    // 4200 unsupported method, 4900 disconnected, 4901 chain disconnected.
    for (const code of [4001, 4100, 4200, 4900, 4901]) {
      assert.equal(marketingBeforeSend(rejection(code)), null, `code ${code}`);
    }
  });

  it('KEEPS a plain-object rejection whose code is not protocol-defined', () => {
    // Positive control: our own bundle rejecting with `{code, message}` — an
    // HTTP status or an app error code — must still report. The neighbours of
    // every EIP-1193 code pin the set as exact values, not a 4000-4999 range.
    for (const code of [500, 4000, 4002, 4099, 4101, 4199, 4201, 4899, 4902, -1, 0, -31999, -32769]) {
      assert.ok(marketingBeforeSend(rejection(code)) !== null, `code ${code}`);
    }
  });

  it('KEEPS the rejection when no serialized code is present at all', () => {
    // Absence of evidence is not evidence of an extension.
    assert.ok(marketingBeforeSend(rejection(undefined)) !== null);
    assert.ok(marketingBeforeSend(rejection('-32603')) !== null, 'string code is not proof');
    assert.ok(marketingBeforeSend(rejection('4001')) !== null, 'string EIP-1193 code is not proof');
    assert.ok(marketingBeforeSend(rejection(4001.5)) !== null, 'non-integer code is not proof');
    assert.ok(marketingBeforeSend({
      exception: { values: [{ type: 'UnhandledRejection', value: 'Object captured as promise rejection with keys: code, message' }] },
    }) !== null, 'no extra at all');
  });

  it('KEEPS an unrelated EXCEPTION VALUE even with a reserved-range code', () => {
    // The rule needs BOTH halves; a real first-party error that happens to
    // carry a JSON-RPC-shaped code must not be swallowed by the range alone.
    // "Message" here means the synthetic exception value Sentry built — NOT the
    // rejected payload's own `message`, which the next test pins separately.
    assert.ok(marketingBeforeSend({
      exception: { values: [{ type: 'TypeError', value: 'Cannot read properties of undefined (reading "plan")' }] },
      extra: { __serialized__: { code: -32603, message: 'Internal JSON-RPC error.' } },
    }) !== null);
  });

  it('ignores the PAYLOAD message entirely — the code is the whole discriminator', () => {
    // Asked for in review (PR #7241): `{code: -32603, message: 'checkout
    // failed'}` IS dropped, and that is deliberate. Requiring the literal
    // "Internal JSON-RPC error." would reintroduce exactly the wording
    // heuristic this rule was designed to avoid — wallets emit many different
    // strings inside the reserved block (-32002 "Request already pending", and
    // provider-specific texts), so a message match would shrink coverage and
    // break on the next wallet. The reserved range is protocol-defined; the
    // message is free text.
    //
    // What licenses ignoring it is the JSON-RPC-free invariant below: no
    // first-party code on this surface can mint a -32768..-32000 code at all,
    // whatever message it pairs with. Pinned so a later "fix" toward
    // message-matching has to argue with a red test.
    for (const message of ['checkout failed', '', 'Internal JSON-RPC error.', 'user rejected']) {
      assert.equal(
        marketingBeforeSend({
          exception: {
            values: [{
              type: 'UnhandledRejection',
              value: 'Object captured as promise rejection with keys: code, message',
            }],
          },
          extra: { __serialized__: { code: -32603, message } },
        }),
        null,
        `payload message ${JSON.stringify(message)} must not change the verdict`,
      );
    }
  });

  it('pins the marketing bundle as JSON-RPC-free, which is what licenses the rule', () => {
    // If a JSON-RPC client is ever added to this surface, the reserved-range
    // discriminator stops proving third-party origin and this suppression must
    // be re-derived. Fails loudly instead of silently widening.
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /jsonrpc|JSON-RPC|json_rpc/i.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'a JSON-RPC client on the marketing surface invalidates the WORLDMONITOR-107 rule');
  });

  // Wallet-provider access, a Clerk Web3 sign-in call, or a literal EIP-1193
  // code. Bare `ethereum` is not enough: the teaser strip quotes the coin by
  // that id. The lookarounds skip decimals such as a coordinate ending in
  // `.4100`.
  //
  // The Clerk half matters because `@clerk/clerk-js` bundles wallet SDKs and
  // its Web3 helpers rethrow provider errors. That path is reachable only when
  // our code calls those helpers (scanned here) or Web3 sign-in is enabled on
  // the Clerk instance, which no repo test can see.
  const WALLET_PROVIDER_CODE =
    /\bwindow\.ethereum\b|\bethereum\.(?:request|enable|send|on)\b|\beth_[a-z]\w*|eip-?1193|\bauthenticateWith(?:Metamask|CoinbaseWallet|OKXWallet|Base|Solana|Web3)\b|\bweb3_?wallet\b|(?<![\d.])(?:4001|4100|4200|4900|4901)(?![\d.])/i;

  it('pins the marketing bundle as wallet-free, which is what licenses the EIP-1193 codes', () => {
    // The EIP-1193 codes prove third-party origin only while no first-party code
    // here talks to a wallet provider or mints one of those codes itself.
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => WALLET_PROVIDER_CODE.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'wallet-provider code on the marketing surface invalidates the WORLDMONITOR-107 EIP-1193 rule');
  });

  it('the wallet-free scan flags real provider code and ignores coin ids and decimals', () => {
    for (const code of [
      "await window.ethereum.request({ method: 'eth_requestAccounts' })",
      'provider.ethereum.on("accountsChanged", fn)',
      'reject({ code: 4001, message: "User rejected" })',
      'if (err.code === 4900) retry()',
      '// EIP-1193 provider',
      'await clerk.authenticateWithMetamask({ redirectUrl })',
      'await signIn.authenticateWithCoinbaseWallet()',
      "strategy: 'web3_wallet'",
    ]) {
      assert.ok(WALLET_PROVIDER_CODE.test(code), `must flag: ${code}`);
    }
    for (const code of [
      "const CRYPTO_QUOTE_IDS = ['bitcoin', 'ethereum'];",
      "ETH: 'Ethereum',",
      "node('khorgos', 'Khorgos', 'crossing', 44.2140, 80.4100)",
      'const port = 40010;',
    ]) {
      assert.ok(!WALLET_PROVIDER_CODE.test(code), `must not flag: ${code}`);
    }
  });

  it('the JSON-RPC scan reaches the whole bundle, shared/ included', () => {
    // Two ways the invariant above could pass vacuously: a walk that returns
    // nothing, and a walk that stops at `pro-test/src` — the exact hole this
    // pass closed. Both are pinned here, so the scan is known to have teeth.
    const files = marketingFirstPartySources().map((f) => f.rel);
    assert.ok(files.length > 20, `walk must reach the real tree, got ${files.length} files`);
    assert.ok(files.includes('pro-test/src/App.tsx'), 'walk must include the app root');
    for (const rel of MARKETING_INLINE_SCRIPT_FILES) {
      assert.ok(files.includes(rel), `walk must include ${rel}`);
    }
    const shared = files.filter((f) => f.startsWith('shared/'));
    assert.ok(shared.length >= 3,
      `walk must follow the out-of-tree imports, got ${JSON.stringify(shared)}`);
    for (const { rel, code } of marketingFirstPartySources()) {
      if (!rel.startsWith('shared/')) continue;
      for (const [, spec] of code.matchAll(/(?:import|export).*from ['"](\.[^'"]+)['"]/g)) {
        const stem = resolve(root, dirname(rel), spec!).slice(root.length + 1).replace(/\.js$/, '');
        assert.ok(files.includes(`${stem}.ts`) || files.includes(`${stem}.js`),
          `source inventory missed ${spec} imported by ${rel}`);
      }
    }
  });
});

describe('marketing beforeSend — document-URL frames (WORLDMONITOR-115)', () => {
  const instagramFrames = [
    { filename: '/pro' },
    { filename: '/pro' },
    { filename: '/pro' },
    { filename: '/pro' },
    { filename: '[native code]' },
    { filename: '/pro' },
    { filename: '/pro' },
  ];

  const injected = (value: string, frames = instagramFrames): PolicyEvent => ({
    exception: { values: [{ type: 'TypeError', value, stacktrace: { frames } }] },
  });

  it('drops the verbatim production event', () => {
    assert.equal(
      marketingBeforeSend(injected("null is not an object (evaluating 'e.contentWindow.postMessage')")),
      null,
    );
  });

  it('drops the same shape served from the absolute document URL', () => {
    const abs = instagramFrames.map((f) =>
      f.filename === '/pro' ? { filename: 'https://www.worldmonitor.app/pro' } : f);
    assert.equal(
      marketingBeforeSend(injected("undefined is not an object (evaluating 'e.contentWindow')", abs)),
      null,
    );
  });

  it('drops the same shape on every marketing document route variant', () => {
    for (const filename of [
      '/',
      '/?utm_source=test',
      '/pro/',
      '/pro#pricing',
      'https://preview.example.com/',
      'https://custom.example.com/pro/?utm_source=test#pricing',
    ]) {
      assert.equal(marketingBeforeSend(injected(
        "null is not an object (evaluating 'e.contentWindow.postMessage')",
        [{ filename }],
      )), null, filename);
    }
  });

  it('drops a TypeError-prefixed value when Sentry omits the exception type', () => {
    const ev: PolicyEvent = {
      exception: {
        values: [{
          value: "TypeError: null is not an object (evaluating 'e.contentWindow.postMessage')",
          stacktrace: { frames: instagramFrames },
        }],
      },
    };
    assert.equal(marketingBeforeSend(ev), null);
  });

  it('KEEPS the same message when a marketing bundle chunk is on the stack', () => {
    const withOurs = [...instagramFrames, { filename: '/pro/assets/index-A1b2C3.js' }];
    assert.ok(marketingBeforeSend(injected('null is not an object (evaluating \'e.contentWindow.postMessage\')', withOurs)) !== null);
  });

  it('KEEPS a linked event with a first-party parent exception', () => {
    const ev: PolicyEvent = {
      exception: {
        values: [
          {
            type: 'TypeError',
            value: "null is not an object (evaluating 'e.contentWindow.postMessage')",
            stacktrace: { frames: instagramFrames },
          },
          {
            type: 'Error',
            value: 'checkout failed',
            stacktrace: { frames: [{ filename: '/pro/assets/index-A1b2C3.js' }] },
          },
        ],
      },
    };
    assert.ok(marketingBeforeSend(ev) !== null);
  });

  it('KEEPS a first-party inline-script TypeError on the same frames', () => {
    for (const value of [
      "null is not an object (evaluating 'l.rel')",
      "undefined is not an object (evaluating 'MONITORS.world')",
      'links.querySelectorAll is not a function',
    ]) {
      assert.ok(
        marketingBeforeSend(injected(value)) !== null,
        `first-party inline-script error must survive: ${value}`,
      );
    }
  });

  it('KEEPS a non-TypeError with the same frames', () => {
    const ev: PolicyEvent = {
      exception: {
        values: [{
          type: 'Error',
          value: "null is not an object (evaluating 'e.contentWindow.postMessage')",
          stacktrace: { frames: instagramFrames },
        }],
      },
    };
    assert.ok(marketingBeforeSend(ev) !== null);
  });

  it('KEEPS a TypeError whose frames are real script files', () => {
    const scripts = [{ filename: 'https://cdn.example.com/widget.js' }, { filename: '/pro/assets/x-Ab12Cd.js' }];
    assert.ok(marketingBeforeSend(injected(
      "null is not an object (evaluating 'e.contentWindow.postMessage')",
      scripts,
    )) !== null);
  });

  it('KEEPS the same message on extensionless non-document script URLs', () => {
    for (const filename of ['/widget', 'https://cdn.example.com/widget']) {
      assert.ok(marketingBeforeSend(injected(
        "null is not an object (evaluating 'e.contentWindow.postMessage')",
        [{ filename }],
      )) !== null, filename);
    }
  });

  it('KEEPS a TypeError with no frames at all', () => {
    assert.ok(marketingBeforeSend(injected(
      "null is not an object (evaluating 'e.contentWindow.postMessage')",
      [],
    )) !== null);
  });

  it('pins the whole surface as contentWindow-free, inline scripts included', () => {
    const sources = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'));
    const offenders = sources.filter((f) => /contentWindow/.test(f.code)).map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now touches an iframe contentWindow — re-derive the WORLDMONITOR-115 rule');

    for (const rel of ['pro-test/welcome.html', 'pro-test/prerender.mjs']) {
      const body = sources.find((f) => f.rel === rel)?.code ?? '';
      assert.ok(body.length > 500, `${rel} did not resolve`);
      assert.match(body, /<script|SCRIPT =/, `${rel} is expected to carry inline script`);
    }
  });
});

// ─── 2026-09-02 triage: marketing-surface gaps the dashboard has covered ──────
//
// Four production issues, all `sentry.javascript.react` with a null release and
// all fired by the browser's own global handlers (`onunhandledrejection` /
// `onerror`), so no first-party catch was involved and no frame gate had
// anything to act on. Each is a class `src/bootstrap/sentry-init.ts` has
// suppressed for months; the two surfaces run separate Sentry clients, which is
// the same gap that let WORLDMONITOR-15/-102/-107/-108/-10N/-10T/-117/-11F
// through before it.

describe('marketing ignoreErrors — injected-script classes (2026-09-02 triage)', () => {
  it('drops a synthetic CustomEvent rejected into onunhandledrejection (WORLDMONITOR-11S)', () => {
    // Verbatim production value: Safari 26.6.2 / macOS on `/pro`, whose
    // `extra.__serialized__` was `{type: 'unhandledrejection', isTrusted: false,
    // target: '[object Window]', …}` — a script-dispatched Event object, not a
    // browser-fired one.
    assert.equal(
      isIgnored('CustomEvent', 'Event `CustomEvent` (type=unhandledrejection) captured as promise rejection'),
      true,
    );
  });

  it('keeps a first-party message that merely mentions CustomEvent', () => {
    assert.equal(isIgnored('Error', 'CustomEvent listener for wm-session-degraded threw'), false);
  });

  it('pins the marketing surface as CustomEvent-free, which is what licenses the rule', () => {
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\bCustomEvent\b/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now constructs a CustomEvent — re-derive the WORLDMONITOR-11S rule');
  });

  it('drops a javascript-obfuscator `_0x` identifier in both engine phrasings (WORLDMONITOR-11P)', () => {
    // Verbatim production value: Chrome 152 / Windows on `/`, three
    // `<anonymous>:1` frames and nothing else.
    assert.equal(isIgnored('ReferenceError', '_0x58c9 is not defined'), true);
    // WebKit phrasing of the same missing global — the dashboard has carried
    // only this half since #4005.
    assert.equal(isIgnored('ReferenceError', "Can't find variable: _0x4f2a1b"), true);
  });

  it('keeps a name that merely starts with an underscore-zero-ex prefix', () => {
    assert.equal(isIgnored('ReferenceError', '_0xy is not defined'), false);
    assert.equal(isIgnored('ReferenceError', '_0 is not defined'), false);
  });

  it('pins the marketing surface as `_0x`-free, which is what licenses the rule', () => {
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /_0x[0-9a-f]{4,}/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, []);
  });

  it('drops an extension main-world SDK global in both engine phrasings (WORLDMONITOR-185)', () => {
    // Verbatim production value: Chrome 154 / Windows on `/`, two
    // `<anonymous>:1` frames and nothing else.
    assert.equal(isIgnored('ReferenceError', 'mainWorldSdk is not defined'), true);
    assert.equal(isIgnored('ReferenceError', "Can't find variable: mainWorldSdk"), true);
  });

  it('keeps a name that merely contains the main-world SDK name', () => {
    assert.equal(isIgnored('ReferenceError', 'mainWorldSdkLoader is not defined'), false);
    assert.equal(isIgnored('ReferenceError', 'myMainWorldSdk is not defined'), false);
  });

  it('drops the injected `nativeIframe` redeclaration (WORLDMONITOR-10B)', () => {
    // Verbatim production value: Chrome 155 / Windows on `/`, one frame on
    // the document URL at `1:1`.
    assert.equal(isIgnored('SyntaxError', "Identifier 'nativeIframe' has already been declared"), true);
  });

  it('keeps every other parse failure attributed to the document', () => {
    // The redeclaration rule is licensed by the identifier, not by the
    // SyntaxError shape: the same issue's bare parse failures stay reporting.
    assert.equal(isIgnored('SyntaxError', 'Unexpected end of input'), false);
    assert.equal(isIgnored('SyntaxError', "Identifier 'welcomeBootstrap' has already been declared"), false);
    assert.equal(isIgnored('SyntaxError', 'Return statements are only valid inside functions.'), false);
  });

  it('pins the marketing surface free of both injected identifiers, which is what licenses the rules', () => {
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\b(?:mainWorldSdk|nativeIframe)\b/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, []);
  });

  it('drops the WebAuthn unsupported-agent rejection (WORLDMONITOR-11Q)', () => {
    // Verbatim production value: Electron 33.4.11 / Windows on `/pro`,
    // `DOMException.code: 9`, breadcrumbs ending at Clerk's
    // `POST /v1/client/sign_ins`. Clerk's own sign-in UI offers passkeys; the
    // Electron shell ships no `PublicKeyCredential`.
    assert.equal(
      isIgnored('Error', 'NotSupportedError: The user agent does not support public key credentials.'),
      true,
    );
  });

  it('drops the WebAuthn service-connection rejection (WORLDMONITOR-12H)', () => {
    // Verbatim production value: Chrome 152 / macOS on `/pro`, zero frames,
    // `onunhandledrejection`, breadcrumbs ending at Clerk's
    // `POST /v1/client/sign_ins` after clicks on the identifier field.
    // Chromium raises it when the platform authenticator service cannot be
    // reached, from the same WebAuthn surface as WORLDMONITOR-11Q.
    assert.equal(
      isIgnored('Error', 'NotSupportedError: Error connecting to Web Authentication service.'),
      true,
    );
    assert.equal(
      isIgnored('Error', 'Error: NotSupportedError: Error connecting to Web Authentication service.'),
      true,
    );
  });

  it('drops the WebAuthn credential-manager rejection (WORLDMONITOR-11B)', () => {
    // Verbatim production value: Chrome 149 / Linux and Chrome Mobile 150 /
    // Android 10 on `/pro`, zero frames, `onunhandledrejection`, breadcrumbs
    // ending at Clerk's `POST /v1/client/sign_ins`. Chromium's CredMan bridge
    // raises it when the OS credential service is unavailable, from the same
    // Clerk passkey sign-in as WORLDMONITOR-11Q.
    assert.equal(
      isIgnored('Error', 'NotReadableError: An unknown error occurred while talking to the credential manager.'),
      true,
    );
    assert.equal(
      isIgnored('Error', 'Error: NotReadableError: An unknown error occurred while talking to the credential manager.'),
      true,
    );
  });

  it('keeps other NotReadableError messages so a real one still reports', () => {
    // NotReadableError is also what a failed file or media read raises, so only
    // the CredMan sentence is suppressed.
    assert.equal(isIgnored('Error', 'NotReadableError: Could not start video source'), false);
    assert.equal(
      isIgnored('Error', 'NotReadableError: An unknown error occurred while talking to the credential manager. Retrying'),
      false,
    );
  });

  it('scans every repo-root shared module the marketing sources import, at any depth', () => {
    // The licence scans above are only as wide as this inventory. Components
    // and services sit one directory deeper than App.tsx, so they reach
    // `shared/` through `../../../`, and one import names a `.js` leaf.
    const inventory = new Set(marketingFirstPartySources().map((f) => f.rel));
    const missing: string[] = [];
    for (const f of readdirSync(resolve(root, 'pro-test/src'), { recursive: true, encoding: 'utf-8' })) {
      if (!/\.(ts|tsx)$/.test(f)) continue;
      const code = readFileSync(resolve(root, 'pro-test/src', f), 'utf-8');
      for (const m of code.matchAll(/from '((?:\.\.\/)+shared\/[\w./-]+)'/g)) {
        const target = resolve(root, 'pro-test/src', dirname(f), m[1]!).slice(root.length + 1);
        const stem = target.replace(/\.(?:js|ts)$/, '');
        if (![`${stem}.ts`, `${stem}.js`].some((rel) => inventory.has(rel))) missing.push(`${f} -> ${m[1]}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('pins the marketing surface as credential-manager-free, the 11B rule\'s own licence', () => {
    // The WebAuthn-free scan below already rules out a caller. This one also
    // rules out first-party code minting the sentence itself, so the
    // frame-blind entry can only ever match the browser's CredMan rejection.
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /NotReadableError|talking to the credential manager/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now mentions NotReadableError — re-derive the WORLDMONITOR-11B rule');
  });

  it('keeps other NotSupportedError messages so a real one still reports', () => {
    for (const prefix of ['', 'Error: ']) {
      for (const suffix of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
        assert.equal(
          isIgnored('Error', `${prefix}NotSupportedError: Error connecting to Web Authentication service.${suffix}`),
          false,
        );
      }
    }
    assert.equal(isIgnored('Error', 'NotSupportedError: The operation is not supported.'), false);
    assert.equal(
      isIgnored('Error', 'NotSupportedError: Error connecting to Web Authentication service. Retrying checkout'),
      false,
    );
  });

  it('pins the marketing surface as WebAuthn-free, which is what licenses the rule', () => {
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /navigator\.credentials|PublicKeyCredential/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now calls WebAuthn — re-derive the WORLDMONITOR-11Q rule');
  });

  it('drops the overlapping WebAuthn request rejection (WORLDMONITOR-11T)', () => {
    // Verbatim production value: Chrome 151 / Windows on `/pro`, zero frames,
    // breadcrumbs running Clerk's `GET /v1/environment` -> `GET /v1/client` ->
    // a button click -> `POST /v1/client/sign_ins`. Chrome rejects a second
    // `navigator.credentials` request while one is outstanding, which is what a
    // double-clicked sign-in button (or a submit over Clerk's conditional
    // passkey autofill) produces.
    assert.equal(isIgnored('Error', 'OperationError: A request is already pending.'), true);
    // Some engines fold the type into the value.
    assert.equal(isIgnored('Error', 'Error: OperationError: A request is already pending.'), true);
  });

  it('keeps other OperationError messages so a real one still reports', () => {
    assert.equal(isIgnored('Error', 'OperationError: The operation failed.'), false);
  });

  it('keeps a message that merely contains the pending-request phrase', () => {
    // The entry is anchored at both ends for the reason the `Error invoking`
    // entry spells out: `ignoreErrors` is frame-blind, so an unanchored pattern
    // would drop this even riding a `/pro/assets/*.js` frame.
    assert.equal(
      isIgnored('Error', 'Checkout aborted: a request is already pending. Retry in 5s'),
      false,
    );
  });

  it('pins the marketing surface as OperationError-free, the rule\'s second licence', () => {
    // Independent of the WebAuthn-free scan above: `OperationError` is a
    // browser-minted DOMException name, and `timeout-signal.ts`'s `TimeoutError`
    // is the only DOMException this bundle constructs. If first-party code ever
    // mints an `OperationError`, the frame-blind entry has to be re-derived.
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /OperationError|A request is already pending/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [],
      'the marketing surface now mints OperationError — re-derive the WORLDMONITOR-11T rule');
  });
});

describe('marketingBeforeSend — leaked fetch abort (WORLDMONITOR-11M)', () => {
  const ABORTED = 'AbortError: The user aborted a request.';

  it('drops the zero-frame abort rejection', () => {
    assert.equal(marketingBeforeSend(event(ABORTED)), null);
    // Chrome also reports it without the type prefix in `value`.
    assert.equal(marketingBeforeSend(event('The user aborted a request.')), null);
  });

  it('keeps the same message when a marketing-bundle frame is present', () => {
    const kept = event(ABORTED, ['/pro/assets/main-Ab12Cd.js']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps the same message when a source-mapped frame is present', () => {
    const kept = event(ABORTED, ['src/services/checkout.ts']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps an unrelated abort-flavoured message', () => {
    const kept = event('Checkout aborted a request to Dodo');
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

/**
 * The deadline shape stays visible on purpose (WORLDMONITOR-11Y).
 *
 * It reads as an obvious sibling of the leaked-abort rule above, and a
 * suppression was written and reverted before this test existed. The reason it
 * cannot ship: `AbortSignal.timeout` constructs its DOMException at the timer
 * boundary, so the reason's stack carries only engine-internal frames.
 * Confirmed directly, the reason's own stack reads
 * `at new DOMException (node:internal/per_context/domexception)` then
 * `at Timeout._onTimeout (node:internal/abort_controller)`, with no caller.
 *
 * So a marketing fetch that loses its catch arrives frameless, exactly like
 * third-party noise, and `!hasFirstParty` cannot separate them. Six call sites
 * on this surface carry a timeout signal, `checkout.ts` and
 * `checkout-transport.ts` among them.
 *
 * Same disposition as the zero-frame stack overflow in WORLDMONITOR-WK: an
 * ambiguous frameless error at low volume stays reportable. If this shape ever
 * earns suppression it needs positive third-party provenance, not a frame gate.
 */
describe('marketingBeforeSend — leaked fetch deadline stays visible (WORLDMONITOR-11Y)', () => {
  const TIMED_OUT = 'TimeoutError: signal timed out';

  it('keeps the zero-frame deadline rejection', () => {
    const kept = event(TIMED_OUT);
    assert.equal(marketingBeforeSend(kept), kept,
      'a frameless deadline is indistinguishable from a first-party leak — see the block comment');
    const bare = event('signal timed out');
    assert.equal(marketingBeforeSend(bare), bare);
  });

  it('keeps it when a marketing-bundle frame is present', () => {
    const kept = event(TIMED_OUT, ['/pro/assets/main-Ab12Cd.js']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps an unrelated timeout-flavoured message', () => {
    const kept = event('Entitlement poll signal timed out after 8s');
    assert.equal(marketingBeforeSend(kept), kept);
  });
});

describe('MARKETING_IGNORE_ERRORS — Clerk SDK network failure (WORLDMONITOR-12W)', () => {
  const VALUE = 'ClerkJS: Network error at "https://clerk.worldmonitor.app/v1/client/sign_ups/sua_3JOrGrIdgb1q4iGoehhFRkIKkFL/attempt_verification" - TypeError: Failed to fetch (clerk.worldmonitor.app). Please try again.';

  it('drops the verbatim production value', () => {
    assert.equal(isIgnored('Error', VALUE), true);
    // Some engines fold the type into the value.
    assert.equal(isIgnored('Error', `Error: ${VALUE}`), true);
  });

  it('is not reachable through marketingBeforeSend, which is why it needs an entry', () => {
    // The 12W event's frame was the bundled Clerk chunk under /pro/assets/
    // (before #11671), so it counted as first-party, and the value is an
    // `Error`, not a `TypeError`.
    const kept = event(VALUE, ['https://www.worldmonitor.app/pro/assets/clerk-Dl1fSlM7.js']);
    assert.equal(marketingBeforeSend(kept), kept);
  });

  it('keeps a message that merely mentions ClerkJS mid-sentence', () => {
    assert.equal(isIgnored('Error', 'Checkout aborted after ClerkJS: Network error'), false);
  });

  it('keeps other ClerkJS failures so a misconfiguration still reports', () => {
    assert.equal(isIgnored('Error', 'ClerkJS: Response: invalid redirect_url'), false);
  });

  it('pins the marketing surface as ClerkJS-free, the rule\'s licence', () => {
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /ClerkJS/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [], 'the marketing surface now mints a ClerkJS-prefixed message — re-derive the WORLDMONITOR-12W rule');
  });
});

describe('marketingBeforeSend — Clerk UMD script blocked or timed out (#11671 + ownership tag)', () => {
  const UI = '[clerk] failed to load https://clerk.worldmonitor.app/npm/@clerk/ui@1.42.4/dist/ui.browser.js';
  const JS = '[clerk] failed to load https://clerk.worldmonitor.app/npm/@clerk/clerk-js@6.13.0/dist/clerk.browser.js';
  const UI_TIMEOUT = '[clerk] timed out loading https://clerk.worldmonitor.app/npm/@clerk/ui@1.42.4/dist/ui.browser.js';
  const JS_TIMEOUT = '[clerk] timed out loading https://clerk.worldmonitor.app/npm/@clerk/clerk-js@6.13.0/dist/clerk.browser.js';

  it('keeps Clerk UMD load failures and timeouts out of MARKETING_IGNORE_ERRORS so tags.kind can rescue interactive clicks', () => {
    for (const value of [UI, JS, `Error: ${UI}`]) assert.equal(isIgnored('Error', value), false, value);
    for (const value of [UI_TIMEOUT, JS_TIMEOUT, `TimeoutError: ${UI_TIMEOUT}`]) {
      assert.equal(isIgnored('TimeoutError', value), false, value);
    }
  });

  it('drops unowned/passive blocked or timed-out Clerk UMD scripts in marketingBeforeSend', () => {
    for (const value of [UI, JS, `Error: ${UI}`]) {
      const passive = event(value, ['https://www.worldmonitor.app/pro/assets/index-Ab12Cd.js']);
      assert.equal(marketingBeforeSend(passive), null, value);
    }
    for (const value of [UI_TIMEOUT, JS_TIMEOUT, `TimeoutError: ${UI_TIMEOUT}`]) {
      const passive: PolicyEvent = {
        exception: {
          values: [{
            type: 'TimeoutError',
            value,
            stacktrace: { frames: [{ filename: 'https://www.worldmonitor.app/pro/assets/index-Ab12Cd.js' }] },
          }],
        },
        tags: { surface: 'pro-marketing', action: 'load-clerk-for-nav' },
      };
      assert.equal(marketingBeforeSend(passive), null, value);
    }
  });

  it('keeps interactive auth failures and timeouts tagged with kind=auth_surface_failed', () => {
    for (const value of [UI, JS]) {
      const owned = {
        ...event(value, ['https://www.worldmonitor.app/pro/assets/index-Ab12Cd.js']),
        tags: { surface: 'pro-marketing', action: 'load-clerk', kind: 'auth_surface_failed' },
      };
      assert.equal(marketingBeforeSend(owned), owned, value);
    }
    for (const value of [UI_TIMEOUT, JS_TIMEOUT]) {
      const owned: PolicyEvent = {
        exception: {
          values: [{
            type: 'TimeoutError',
            value,
            stacktrace: { frames: [{ filename: 'https://www.worldmonitor.app/pro/assets/index-Ab12Cd.js' }] },
          }],
        },
        tags: { surface: 'pro-marketing', action: 'load-clerk', kind: 'auth_surface_failed' },
      };
      assert.equal(marketingBeforeSend(owned), owned, value);
    }
  });

  it('keeps the loader misconfiguration errors even without tags.kind', () => {
    for (const value of [
      '[clerk] cannot derive Frontend API host from publishable key',
      '[clerk] clerk.browser.js loaded but window.Clerk instance missing',
      '[clerk] ui.browser.js loaded but window.__internal_ClerkUICtor missing',
      '[clerk] failed to load https://example.com/not-clerk.js',
      '[clerk] timed out loading https://example.com/not-clerk.js',
    ]) {
      assert.equal(isIgnored('Error', value), false, value);
      const ev = event(value, ['https://www.worldmonitor.app/pro/assets/index-Ab12Cd.js']);
      assert.equal(marketingBeforeSend(ev), ev, value);
    }
  });

  it('drops passive check-entitlement network TypeErrors that carry no kind tag', () => {
    for (const value of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']) {
      const ev: PolicyEvent = {
        exception: {
          values: [{
            type: 'TypeError',
            value,
            stacktrace: { frames: [{ filename: 'https://www.worldmonitor.app/pro/assets/index-Ab12Cd.js' }] },
          }],
        },
        tags: { surface: 'pro-marketing', action: 'check-entitlement' },
      };
      assert.equal(marketingBeforeSend(ev), null, value);
    }
  });

  it('pins the message to the one loader that mints it', () => {
    const producers = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\[clerk\] (?:failed to load|timed out loading)/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(producers, ['shared/clerk-umd-loader.ts'], 'a new producer of "[clerk] failed to load" / "[clerk] timed out loading" — re-derive the #11671 rule');
  });
});

describe('MARKETING_IGNORE_ERRORS — Android WebView autofill globals (WORLDMONITOR-18D, -18F, -18G)', () => {
  it('drops ReferenceError: xbrowser is not defined (WORLDMONITOR-18D, WORLDMONITOR-18G)', () => {
    assert.equal(isIgnored('ReferenceError', 'xbrowser is not defined'), true);
  });

  it('drops ReferenceError: swbrowser is not defined (WORLDMONITOR-18F)', () => {
    assert.equal(isIgnored('ReferenceError', 'swbrowser is not defined'), true);
  });

  it('keeps an unrelated first-party ReferenceError', () => {
    assert.equal(isIgnored('ReferenceError', 'checkoutSession is not defined'), false);
    assert.equal(
      isIgnored('Error', 'Checkout aborted: xbrowser is not defined on the host page'),
      false,
    );
    assert.equal(isIgnored('TypeError', 'xbrowser is not defined'), false);
  });

  it('pins the marketing surface free of both autofill globals, which is what licenses the rules', () => {
    const offenders = marketingFirstPartySources()
      .filter((f) => !f.rel.includes('sentry-filter-policy'))
      .filter((f) => /\b(?:xbrowser|swbrowser)\b/.test(f.code))
      .map((f) => f.rel);
    assert.deepEqual(offenders, []);
  });
});

describe('marketingBeforeSend — Firefox bare-primitive throw (WORLDMONITOR-1CH)', () => {
  // The production shape: one synthesized frame on the document URL, line 0.
  const docOnly = (value: string): PolicyEvent => ({
    exception: {
      values: [{
        type: 'Error',
        value,
        stacktrace: { frames: [{ filename: 'https://www.worldmonitor.app/pro', lineno: 0 }] },
      }],
    },
  });

  it('drops "uncaught exception: undefined" with only the document frame', () => {
    assert.equal(marketingBeforeSend(docOnly('uncaught exception: undefined')), null);
  });

  it('drops the null variant', () => {
    assert.equal(marketingBeforeSend(docOnly('uncaught exception: null')), null);
  });

  it('keeps the same message when a first-party asset frame is on the stack', () => {
    const ev = event('uncaught exception: undefined', [
      'https://www.worldmonitor.app/pro',
      'https://www.worldmonitor.app/pro/assets/index-abc123.js',
    ]);
    assert.notEqual(marketingBeforeSend(ev), null);
  });

  it('keeps a thrown object', () => {
    assert.notEqual(marketingBeforeSend(docOnly('uncaught exception: [object Object]')), null);
  });

  // Parenthesised and `void(...)` spellings throw the same primitives.
  const BARE_PRIMITIVE_THROW_SOURCE = /\bthrow[\s(]*(?:undefined|null|void[\s(]*0)(?![\w$])/;

  it('the source scan catches every spelling of a bare-primitive throw', () => {
    for (const src of ['throw undefined;', 'throw null', 'throw void 0;', 'throw (undefined);',
      'throw(null)', 'throw void(0);', 'throw ( void 0 )']) {
      assert.ok(BARE_PRIMITIVE_THROW_SOURCE.test(src), src);
    }
    for (const src of ['throw nullValue;', 'throw undefinedThing', 'throw new Error("null")', 'rethrow null']) {
      assert.ok(!BARE_PRIMITIVE_THROW_SOURCE.test(src), src);
    }
  });

  it('pins the marketing surface free of bare-primitive throws, which is what licenses the rule', () => {
    const stripComments = (src: string) => src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^[ \t]*\/\/.*$/gm, '');
    const offenders = marketingFirstPartySources()
      .filter((f) => BARE_PRIMITIVE_THROW_SOURCE.test(stripComments(f.code)))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [], 'a first-party bare-primitive throw — re-derive the WORLDMONITOR-1CH rule');
  });
});

describe('marketingBeforeSend — injected numeric-literal parse failure on document line 1 (WORLDMONITOR-10B)', () => {
  const MSG = 'No identifiers allowed directly after numeric literal';
  const parseEvent = (
    frames: { filename: string; lineno?: number }[],
    value = MSG,
    type: string | undefined = 'SyntaxError',
  ): PolicyEvent => ({
    exception: { values: [{ type, value, stacktrace: { frames } }] },
  });

  it('drops the production shape: one frame, the document URL at line 1', () => {
    assert.equal(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }])), null);
  });

  it('drops the same shape on /pro', () => {
    assert.equal(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/pro', lineno: 1 }])), null);
  });

  it('uses the message prefix when Sentry omits the type', () => {
    const missingTypeEvent = {
      exception: { values: [{
        value: `SyntaxError: ${MSG}`,
        stacktrace: { frames: [{ filename: 'https://www.worldmonitor.app/', lineno: 1 }] },
      }] },
    } satisfies PolicyEvent;
    assert.equal(Object.hasOwn(missingTypeEvent.exception.values[0]!, 'type'), false);
    assert.equal(marketingBeforeSend(missingTypeEvent), null);
  });

  it('keeps the parse failure when it sits below line 1, where our inline scripts live', () => {
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 40 }])), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/' }])), null);
  });

  it('keeps it with a first-party asset frame, an unnamed frame, an empty stack, or another message', () => {
    assert.notEqual(marketingBeforeSend(parseEvent([
      { filename: 'https://www.worldmonitor.app/', lineno: 1 },
      { filename: 'https://www.worldmonitor.app/pro/assets/index-a1b2c3.js', lineno: 1 },
    ])), null);
    assert.notEqual(marketingBeforeSend(parseEvent([])), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }, {} as { filename: string }])), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }], `${MSG} in config`)), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }], 'Unexpected end of input')), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }], MSG, 'TypeError')), null);
  });

  it('drops the V8 quoted-token shapes at document line 1', () => {
    for (const value of ["Unexpected identifier 'href'", "Unexpected token 'else'", "SyntaxError: Unexpected token 'for'"]) {
      assert.equal(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }], value)), null, value);
    }
  });

  it('keeps the quoted-token shapes below line 1, beside a first-party frame, or with extra text', () => {
    const value = "Unexpected identifier 'href'";
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 40 }], value)), null);
    assert.notEqual(marketingBeforeSend(parseEvent([
      { filename: 'https://www.worldmonitor.app/', lineno: 1 },
      { filename: 'https://www.worldmonitor.app/pro/assets/index-a1b2c3.js', lineno: 1 },
    ], value)), null);
    assert.notEqual(marketingBeforeSend(parseEvent([], value)), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }], `${value}. Expected ';'`)), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }], 'Unexpected token')), null);
    assert.notEqual(marketingBeforeSend(parseEvent([{ filename: 'https://www.worldmonitor.app/', lineno: 1 }], value, 'TypeError')), null);
  });

  it('pins line 1 of every marketing document to the doctype alone, which is what licenses the rule', () => {
    for (const rel of ['pro-test/welcome.html', 'pro-test/index.html']) {
      const firstLine = readFileSync(resolve(root, rel), 'utf-8').split('\n', 1)[0]!.trim();
      assert.equal(firstLine.toLowerCase(), '<!doctype html>', rel);
    }
  });
});

describe('marketingBeforeSend — ReferenceError with only <anonymous> frames (WORLDMONITOR-1E7, -1E8)', () => {
  // The production shape: an `onerror` capture whose only frame is the
  // `<anonymous>:1:1` slot an engine gives code evaluated from a string.
  const anon = () => ({ filename: '<anonymous>', lineno: 1, colno: 1, function: '?' });
  const refError = (frames: Record<string, unknown>[], type = 'ReferenceError'): PolicyEvent => ({
    exception: { values: [{ type, value: 'injectedGlobal is not defined', stacktrace: { frames } }] },
  });

  it('drops the single <anonymous> frame shape', () => {
    assert.equal(marketingBeforeSend(refError([anon()])), null);
  });

  it('drops several <anonymous> frames', () => {
    assert.equal(marketingBeforeSend(refError([anon(), anon()])), null);
  });

  it('keeps a ReferenceError raised beside a first-party asset frame', () => {
    assert.notEqual(marketingBeforeSend(refError([anon(), { filename: 'https://www.worldmonitor.app/pro/assets/index-a1b2c3.js', lineno: 1 }])), null);
  });

  it('keeps a ReferenceError from an inline document script', () => {
    assert.notEqual(marketingBeforeSend(refError([{ filename: 'https://www.worldmonitor.app/', lineno: 12 }])), null);
  });

  it('keeps a ReferenceError with a blob: frame beside an <anonymous> one', () => {
    assert.notEqual(marketingBeforeSend(refError([anon(), { filename: 'blob:https://www.worldmonitor.app/3f2a', lineno: 1 }])), null);
  });

  it('keeps a ReferenceError with a filename-less frame beside an <anonymous> one', () => {
    assert.notEqual(marketingBeforeSend(refError([anon(), { lineno: 1 }])), null);
  });

  it('keeps a ReferenceError with no frames at all', () => {
    assert.notEqual(marketingBeforeSend(refError([])), null);
  });

  it('keeps an anonymous-only error that is not a ReferenceError', () => {
    assert.notEqual(marketingBeforeSend(refError([anon()], 'Error')), null);
  });

  // Code evaluated from a string is what produces an `<anonymous>` frame.
  const STRING_EVAL_SOURCE = /(?<![\w$.])(?:(?:(?:window|globalThis)\s*\.\s*)?eval|Function)\s*\(|\bset(?:Timeout|Interval)\s*\(\s*['"`]/;

  it('the source scan catches common string-evaluation spellings', () => {
    for (const src of [
      'eval(code)', 'eval (x)', 'new Function("a", body)',
      'Function(body)', 'Function ("a", body)',
      'window.eval(code)', 'globalThis.eval(code)',
      'window . eval (code)', 'globalThis\n. eval(code)',
      "setTimeout('run()', 10)", 'setInterval(`tick()`, 5)',
    ]) {
      assert.ok(STRING_EVAL_SOURCE.test(src), src);
    }
    for (const src of [
      'setTimeout(run, 10)', 'evaluate(x)', 'retrieval(x)', 'node.eval(x)', 'typeof Function',
      'node.Function(body)', 'makeFunction(body)', '$Function(body)',
      'mywindow.eval(code)', 'object.window.eval(code)', '$globalThis.eval(code)',
    ]) {
      assert.ok(!STRING_EVAL_SOURCE.test(src), src);
    }
  });

  it('pins the marketing surface free of string evaluation, which is what licenses the rule', () => {
    const stripComments = (src: string) => src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^[ \t]*\/\/.*$/gm, '');
    const offenders = marketingFirstPartySources()
      .filter((f) => STRING_EVAL_SOURCE.test(stripComments(f.code)))
      .map((f) => f.rel);
    assert.deepEqual(offenders, [], 'first-party string evaluation — re-derive the WORLDMONITOR-1E7 rule');
  });
});
