/**
 * Marketing-surface Sentry filtering policy.
 *
 * `/` (rewritten to `/pro/welcome.html`) and `/pro` render from this bundle,
 * whose Sentry client is a SEPARATE `@sentry/react` init (`./sentry.ts`). The
 * dashboard's ~250-entry `ignoreErrors` array and its `beforeSend` live in
 * `src/bootstrap/sentry-init.ts` and never run here, so browser/extension noise
 * the dashboard has filtered for months still lands as marketing-surface
 * issues. The 2026-08-19 triage found five, every one sent by
 * `sentry.javascript.react` with a null release (the dashboard SDK reports as
 * `sentry.javascript.browser` and always carries `worldmonitor@<version>`):
 * WORLDMONITOR-ZY, -ZX, -ZZ, -ZW and -15. WORLDMONITOR-15 is named in the
 * dashboard's own suppressor comment in `src/bootstrap/sentry-init.ts` — it has
 * been dropped there since #4005 and leaked here the whole time.
 *
 * Deliberately NOT a copy of the dashboard array. Those entries were vetted
 * against the dashboard bundle (deck.gl / MapLibre / Convex / IndexedDB);
 * copying them wholesale would suppress messages this React bundle genuinely
 * can emit, which is the exact observability blind spot `ignoreErrors` is
 * supposed to avoid. Only patterns impossible from ANY first-party bundle
 * belong here — anything that could come from our own minified output goes in
 * `marketingBeforeSend` behind the first-party-frame gate instead.
 *
 * Kept dependency-free (no `@sentry/react` import) so
 * `tests/pro-sentry-filter-policy.test.mts` can import the real values rather
 * than re-deriving them from source text — same reason as `./sentry-allow-urls.ts`.
 */

/**
 * Mirror of `@sentry/core`'s `Primitive`, restated rather than imported to keep
 * this module dependency-free. It must stay a superset of what the SDK puts in
 * `tags`, or `ErrorEvent` stops satisfying `PolicyEvent` and every
 * `marketingBeforeSend` call site fails to compile.
 */
type PolicyPrimitive = number | string | boolean | bigint | symbol | null | undefined;

/** Minimal structural view of the Sentry event fields this policy reads. */
interface PolicyFrame {
  filename?: string;
  function?: string;
  lineno?: number;
}
interface PolicyException {
  type?: string;
  value?: string;
  stacktrace?: { frames?: PolicyFrame[] };
}
export interface PolicyEvent {
  exception?: { values?: PolicyException[] };
  tags?: { [key: string]: PolicyPrimitive };
  /**
   * Where Sentry parks the rejected value when a promise rejects with a
   * non-Error: `eventFromUnknownInput` synthesises the exception and copies the
   * original object to `extra.__serialized__`. It is the only surviving
   * evidence of what actually rejected, because such an event carries no stack.
   */
  extra?: { __serialized__?: Record<string, unknown> };
}

const SAFE_MARKETING_PATH = /^\/(?:pro\/?)?$/;
const SAFE_MARKETING_HASH = /^#(?:pricing|tiers|api|enterprise|enterprise-contact|plan-proBusiness)$/i;
const MAX_MARKETING_ORIGIN_LENGTH = 200;

/**
 * Strip attribution, checkout, and auth-handoff data from the browser URL that
 * Sentry's default HttpContext integration attaches to every event. Only this
 * bundle's public routes and named in-page sections are useful for diagnosis.
 */
export function sanitizeMarketingRequestUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') ||
        url.origin.length > MAX_MARKETING_ORIGIN_LENGTH ||
        !SAFE_MARKETING_PATH.test(url.pathname)) {
      return undefined;
    }
    const pathname = url.pathname === '/pro/' ? '/pro' : url.pathname;
    const safeHash = SAFE_MARKETING_HASH.test(url.hash) ? url.hash : '';
    return `${url.origin}${pathname}${safeHash}`;
  } catch {
    return undefined;
  }
}

/**
 * The three network wordings that used to live in `MARKETING_IGNORE_ERRORS`:
 * Safari's `Load failed`, Chromium's `Failed to fetch`, Firefox's
 * `NetworkError`. They moved into `marketingBeforeSend` unchanged in reach —
 * see the use site there for why, and for the ownership tag that is now the
 * only thing they let through.
 */
const MARKETING_NETWORK_NOISE = /^(?:Load failed|Failed to fetch|NetworkError)/;

export const MARKETING_IGNORE_ERRORS: RegExp[] = [
  /ResizeObserver loop/,
  // `Load failed` / `Failed to fetch` / `NetworkError` are NOT here any more.
  // `ignoreErrors` runs as an SDK event processor inside `prepareEvent`, so it
  // fires before `marketingBeforeSend` and cannot see tags — an owned checkout
  // failure could never be rescued from it (WORLDMONITOR-Q4). Same drop, moved
  // late enough to read the ownership tag.
  /Non-Error promise rejection captured with value:/,
  // WKWebView host-app JS bridge timeout — Apple WebKit emits this exact phrase
  // when a JS-to-native `postMessage` gets no reply within the host's window.
  // Common in the in-app browsers that open marketing links (DuckDuckGo,
  // Instagram, Reddit). We never postMessage to a WKScriptMessageHandler, so it
  // is browser-native and unactionable. Verbatim from the dashboard array,
  // where it has run since WORLDMONITOR-KJ (WORLDMONITOR-ZY).
  /WKWebView API client did not respond to this postMessage/,
  // Browser-extension messaging API. `chrome.runtime`/`browser.runtime` is only
  // reachable from an extension context; this bundle never calls it, so the
  // rejection always belongs to an extension injected into the page
  // (WORLDMONITOR-ZX).
  /runtime\.sendMessage\(\)/,
  // The no-listener half of the same extension messaging API: Chrome emits
  // this exact sentence when a `runtime`/`tabs` sendMessage reaches a context
  // with no `onMessage` receiver (a content script not yet injected, or a
  // service worker that has shut down). A different sentence from the entry
  // above, so that pattern does not cover it. `pro-test/src` holds no
  // chrome.runtime/tabs.sendMessage call site — the only textual occurrences
  // are the suppressor patterns in this very file, which is what the grep
  // verification covers and what the policy-wiring suite locks in — so the
  // rejection always belongs to
  // an extension injected into the page. Already suppressed on the dashboard
  // in `src/bootstrap/sentry-init.ts`; the two surfaces run separate Sentry
  // clients, so the marketing copy was the gap that let WORLDMONITOR-10N
  // through as an unhandled rejection with zero frames.
  /Could not establish connection\. Receiving end does not exist/,
  // Zalo's in-app browser (Vietnam's dominant messaging app) injects a JS
  // bridge that references `zaloJSV2` before the host app defines it. Same
  // class as the `WeixinJSBridge` entry in the dashboard array: a named
  // in-app-browser global. Our source contains no `zaloJSV2` identifier at
  // all, so this can never come from our own bundle, minified or not
  // (WORLDMONITOR-102).
  /\bzaloJSV2\b/,
  // Twitter's iOS in-app browser injects its own chrome script into the
  // document (`init`, `updateFooterPositions`, `updateGapFiller` — the toolbar
  // inset/gap-filler layout it draws over the page) and that script references
  // `currentInset` / `CONFIG` before the host app defines them. Neither
  // identifier, nor any of those function names, appears anywhere in `src/`,
  // `pro-test/src/`, `api/`, `public/` or `index.html` — the only textual
  // occurrences in the repo are the suppressor patterns here and the
  // dashboard's. Already suppressed on the dashboard since #4005
  // (`src/bootstrap/sentry-init.ts` carries both names in its
  // `Can.t find variable: (CONFIG|currentInset|…)` entry); the two surfaces run
  // separate Sentry clients, so the missing marketing copy is what let
  // WORLDMONITOR-10T and -10V through (browser tag `Twitter 12.18` / `12.19`,
  // frames on the prerendered document itself).
  /Can't find variable: (?:CONFIG|currentInset)\b/,
  // The "Friendly" social-reader iOS app injects a media-player bridge under a
  // per-install GUID-suffixed global (`window.__65829_Friendly`) and its own
  // `setTimeout` callback dereferences `mediaPlayerBridge` before the host
  // registers it. A named in-app-browser global, same class as `zaloJSV2`
  // above: the identifier is absent from both bundles, and the numeric infix
  // rotates per install, so match on the stable `__<digits>_Friendly` shape
  // rather than one observed instance (WORLDMONITOR-10Z).
  /\b__\d+_Friendly\b/,
  // Apple's native WKWebView find-on-page bridge. The host app evaluates
  // `WKWebView_RemoveAllHighlights()` in the page when the user dismisses the
  // in-app find bar, and it is undefined in web content the host never
  // instrumented. `WKWebView_` is Apple's native-bridge prefix and appears in
  // neither bundle — the sibling `WKWebView API client did not respond to this
  // postMessage` entry above covers the same bridge from the other direction
  // (WORLDMONITOR-10W, whose dashboard-side copy is added in the same pass).
  /\bWKWebView_[A-Za-z]\w*/,
  // Android WebView's Java-bridge errors. Chromium's `android_webview` wraps a
  // failed `@JavascriptInterface` call as `Error invoking <method>: <reason>`,
  // where the reason is a `GinJavaBridgeError` member. Two have been observed
  // in production, and both are enumerated here:
  //   WORLDMONITOR-117  `Error invoking enableButtonsClickedMetaDataLogging: Java object is gone`
  //   WORLDMONITOR-126  `Error invoking log: Java bridge method invocation error`
  // The first is an in-app browser's chrome script calling a bridge whose Java
  // object was already collected or detached, typically during `beforeunload`
  // (Instagram 415 on Android 13). The second is an injected `scanForForms`
  // autofill scan on Chrome Mobile 153 / Android 10, reaching Sentry through
  // the SDK's `setTimeout` instrumentation. Neither method name nor either
  // sentence appears anywhere in this bundle, and a pure-web bundle owns no
  // `@JavascriptInterface` object at all, so neither can ever be ours.
  //
  // Already suppressed on the dashboard (`src/bootstrap/sentry-init.ts`, which
  // enumerates both reasons); the two surfaces run separate Sentry clients, so
  // a missing marketing copy is what lets these through with infra-only frames
  // (the `/pro/assets/sentry-*.js` chunk plus `<anonymous>`), which
  // `marketingBeforeSend`'s frame gates cannot act on. That gap produced
  // WORLDMONITOR-117, and again WORLDMONITOR-126 after #7356 copied only the
  // first reason across.
  //
  // The reasons stay ENUMERATED rather than matched by a slot: a Chromium
  // reason we have not seen should surface as a new issue and be added
  // deliberately, which is the safe failure direction — under-suppression
  // announces itself, over-suppression does not.
  //
  // Anchored to the whole sentence, as the dashboard entry has been since
  // #7357. `ignoreErrors` is frame-blind, so an unanchored substring also
  // drops any first-party message that happens to CONTAIN the
  // phrase (`Our Java object is gone`) even when its stack points straight at
  // `/pro/assets/*.js` — the observability blind spot this array exists to
  // avoid. Only the complete Chromium shape is third-party by construction, so
  // only that shape is suppressed; the method name varies per host-app bridge,
  // so it is matched by shape rather than pinned to the one observed
  // (PR #7354 review).
  //
  // The method slot is "anything but whitespace or a colon", NOT `[\w$]+`:
  // Java identifiers are not ASCII-only (`@JavascriptInterface
  // obtenirDonnées()` is legal, and Chromium emits the same sentence for it)
  // while JavaScript's `\w` is, so an ASCII slot silently misses them. Widening
  // it cannot loosen the rule — the envelope is anchored at both ends and the
  // reasons are enumerated, so this matches only if our own bundle emits a
  // whole Chromium sentence. Java method names hold no colon, so excluding
  // one keeps the slot off the reason separator (PR #7356 review).
  /^Error invoking [^\s:]+: (?:Java object is gone|Java bridge method invocation error)$/,
  // iOS in-app WebView native bridge. The host app injects `sendDataToNative` /
  // `sendPageHideMessage` into the document and they dereference
  // `window.webkit.messageHandlers`, which only exists when a WKWebView host
  // registered a script-message handler — so it is undefined in the plain
  // browsers those in-app views also run. Neither identifier appears anywhere
  // in either bundle, and this array's sibling `WKWebView API client did not
  // respond to this postMessage` entry covers the same injected bridge from
  // the other direction. Already suppressed on the dashboard since
  // WORLDMONITOR-KJ (`src/bootstrap/sentry-init.ts`); the two surfaces run
  // separate Sentry clients, so the marketing copy was the gap that let
  // WORLDMONITOR-108 through.
  /webkit\.messageHandlers/,
  // Brave iOS's injected wallet shim. Brave's user script assigns
  // `window.ethereum.selectedAddress = undefined` in every document, and throws
  // when the page has no `window.ethereum` object. WORLDMONITOR-16Z is the
  // shape: Brave / iOS 18.7 on `/pro`, a single frame on the document itself.
  // The dashboard drops it with a bare `/window\.ethereum/`; the two surfaces
  // run separate Sentry clients. Keyed on the full spaced assignment rather
  // than the global, so a first-party message that merely names
  // `window.ethereum` still reports, and minified code never has those spaces.
  // `tests/pro-sentry-filter-policy.test.mts` pins that no first-party source
  // on this surface touches `ethereum.selectedAddress`.
  /evaluating 'window\.ethereum\.selectedAddress = undefined'/,
  // WebKit also reports a missing wallet shim when the injected script calls
  // `window.ethereum.emit`. The dashboard's existing rule covers this expression.
  /\(evaluating 'window\.ethereum\.emit'\)$/,
  // Brave iOS is built on Firefox iOS, which injects reader-mode and helper
  // scripts under `window.__firefox__`. Both observed WebKit shapes land on
  // document line 1 (WORLDMONITOR-16Z regression and WORLDMONITOR-1K0). The
  // dashboard drops `/__firefox__/`; this marketing rule keys on both WebKit
  // phrasings so a first-party message mentioning the word still reports, and
  // `tests/pro-sentry-filter-policy.test.mts` pins the surface as
  // `__firefox__`-free.
  /\(evaluating 'window\.__firefox__\.[\w$]+(?:\.[\w$]+)*'\)$|^(?:ReferenceError: )?Can't find variable: __firefox__$/,
  // Meta's in-app browser (Instagram / Facebook on iOS) injects a script that
  // reads `window._META.<flag>` before its own `_META` namespace exists.
  // WORLDMONITOR-1G0 is the shape: Instagram / iOS on `/`, a TypeError whose
  // two frames are the welcome document itself, which the frame gates cannot
  // attribute (see MARKETING_DOCUMENT_FRAME). No first-party source on this
  // surface names `_META`, and `tests/pro-sentry-filter-policy.test.mts` pins
  // that. Keyed on WebKit's whole `(evaluating 'window._META.<name>')` tail so a
  // first-party message that merely mentions the word still reports.
  /\(evaluating 'window\._META\.[\w$]+'\)$/,
  // A bare `jQuery` global reference from an injected script.
  // WORLDMONITOR-11F is the shape: `ReferenceError: jQuery is not defined` on
  // Firefox 148 / Linux, sent by `sentry.javascript.react` with a null release,
  // whose single frame is the prerendered welcome document itself
  // (`https://www.worldmonitor.app/` line 1, column 445).
  //
  // The licence is the IDENTIFIER, not the frame — deliberately, because on
  // this surface the document frame proves nothing (see
  // MARKETING_DOCUMENT_FRAME: welcome.html's WebMCP bootstrap and
  // prerender.mjs's DEFERRED_STYLES_SCRIPT are executable inline script the
  // browser attributes to the same URL). A `ReferenceError: <name> is not
  // defined` can only be thrown by code that reads `<name>` as a BARE
  // identifier, and no first-party source on this surface — `pro-test/src`, the
  // `shared/` leaves it imports, or either inline script — contains one for
  // `jQuery`. The one `jQuery` token in the shipped marketing output is
  // UAParser's optional-plugin hookup inside the bundled Clerk chunk,
  // `i.jQuery || i.Zepto`: a guarded PROPERTY read on the global object, which
  // evaluates to `undefined` and cannot raise a ReferenceError. So the throw is
  // third-party by construction, which is what makes a frame-blind
  // `ignoreErrors` entry safe here where `marketingBeforeSend`'s frame gates —
  // handed one document frame — could not act at all.
  //
  // Already suppressed on the dashboard (`/jQuery is not defined/` in
  // `src/bootstrap/sentry-init.ts`); the two surfaces run separate Sentry
  // clients, which is the same gap that let WORLDMONITOR-15/-102/-107/-108/
  // -10N/-10T/-117 through.
  //
  // Anchored to the whole message rather than copying the dashboard's bare
  // substring, for the reason the `Error invoking` entry above spells out:
  // `ignoreErrors` is frame-blind, so an unanchored pattern would also drop a
  // first-party message that merely CONTAINS the phrase, even riding a
  // `/pro/assets/*.js` frame. `tests/pro-sentry-filter-policy.test.mts` pins
  // both the suppression and the bare-identifier scan that licenses it.
  /^jQuery is not defined$/,
  // DuckDuckGo's `content-scope-scripts`. The browser injects its own feature
  // registry into every document and rejects when a configured feature name has
  // no registered implementation — the message is that registry's, phrased
  // `feature named \`<name>\` was not found`. WORLDMONITOR-127 is the shape:
  // DuckDuckGo 18.1 / macOS at `/`, an `onunhandledrejection` capture with a
  // NULL stacktrace, so `marketingBeforeSend`'s frame gates have nothing to act
  // on and only a message rule can reach it.
  //
  // The licence is the whole sentence, not the feature name: the registry, its
  // wording and its features all live in the browser, and `feature named`
  // appears in no marketing first-party source (the guard test pins that scan).
  // A pure-web bundle has no DuckDuckGo feature registry to miss a lookup in,
  // so it can never emit this.
  //
  // The name is SLOTTED rather than enumerated — unlike the `Error invoking`
  // reasons above — because it is a third-party identifier, not a fixed
  // vocabulary we want to review one member at a time: DuckDuckGo adds features
  // per release and each new one would otherwise open a fresh issue with the
  // same disposition. The backticks are matched literally, so a re-quoted
  // future wording reports instead of being swallowed, which is the safe
  // failure direction this file keeps: under-suppression announces itself,
  // over-suppression does not.
  //
  // Already suppressed on the dashboard (`/feature named .\w+. was not found/`
  // in `src/bootstrap/sentry-init.ts`); the two surfaces run separate Sentry
  // clients, which is the same gap that let WORLDMONITOR-15/-102/-107/-108/
  // -10N/-10T/-117/-126 through. Anchored here rather than copied bare, for the
  // reason the `jQuery` entry above spells out.
  /^feature named `[\w-]+` was not found$/,
  // A synthetic `unhandledrejection` CustomEvent, dispatched by injected script
  // and swept up by Sentry's global rejection handler. WORLDMONITOR-11S is the
  // shape: Safari 26.6.2 / macOS on `/pro`, zero frames, and
  // `extra.__serialized__` = `{type: 'unhandledrejection', isTrusted: false,
  // target: '[object Window]', currentTarget: '[object Window]', detail: null}`.
  // `isTrusted: false` is the browser saying the Event was constructed and
  // dispatched by script — a browser-fired `unhandledrejection` is always
  // trusted — so the page was handed a fake rejection event.
  //
  // The licence is the CONSTRUCTOR, not the frame: Sentry only writes
  // ``Event `CustomEvent` … captured as promise rejection`` when the rejected
  // value is a real `CustomEvent` instance, and the marketing surface never
  // constructs one — `CustomEvent` appears in neither `pro-test/src`, the
  // `shared/` leaves it imports, nor either inline script (the dashboard DOES
  // construct them, e.g. `WM_SESSION_DEGRADED_EVENT`, which is why its own copy
  // of this entry is separately argued). Frame-blind suppression is the only
  // option available anyway: the event carries `stacktrace: null`, so
  // `marketingBeforeSend`'s `!hasFirstParty` gate has nothing to act on.
  //
  // Anchored to the whole synthetic sentence rather than copying the
  // dashboard's bare `/Event `CustomEvent`.*captured as promise rejection/`,
  // for the reason the `Error invoking` entry above spells out. Sibling of the
  // dashboard's `ProgressEvent` entry (WORLDMONITOR-SQ).
  /^Event `CustomEvent` \(type=[\w-]+\) captured as promise rejection$/,
  // javascript-obfuscator's hex-suffixed identifier scheme. WORLDMONITOR-11P is
  // the shape: `ReferenceError: _0x58c9 is not defined` on Chrome 152 /
  // Windows at `/`, whose only frames are three `<anonymous>:1` — an injected
  // userscript or extension bundle referencing its own obfuscated global before
  // define. Same class as the `mainWorldSdk` / `extDomain` / `crusoe` entries
  // the dashboard carries.
  //
  // Matched on the identifier so BOTH engine phrasings are covered from one
  // entry — Chromium says `<name> is not defined`, WebKit says `Can't find
  // variable: <name>` — and on the SHAPE rather than the one observed name,
  // because the hex suffix is regenerated on every obfuscation run. `_0x`
  // followed by four or more hex digits is javascript-obfuscator's output
  // convention and nothing else: Vite's esbuild/terser minifier emits
  // single-letter and `$`-prefixed names, never a `_0x` prefix, and the literal
  // appears nowhere in `pro-test/src`, `shared/`, or either inline script.
  //
  // The dashboard has carried only the WebKit half (`/Can't find variable:
  // _0x/`) since #4005; this pass adds the same shape there alongside it.
  /\b_0x[0-9a-f]{4,}\b/,
  // A browser extension's main-world SDK referencing its own global before
  // define. WORLDMONITOR-185 is the shape: `ReferenceError: mainWorldSdk is
  // not defined` on Chrome 154 / Windows at `/`, an `onerror` capture whose
  // only frames are two `<anonymous>:1` entries. The dashboard has dropped the
  // same name since WORLDMONITOR-TG; the two surfaces run separate Sentry
  // clients, which is the same gap that let WORLDMONITOR-11P through.
  //
  // Licensed by the identifier, like the `_0x` entry above: `mainWorldSdk`
  // appears nowhere in `pro-test/src`, the `shared/` leaves it imports, or
  // either inline script (tests/pro-sentry-filter-policy.test.mts pins that),
  // so a message naming it can never be ours. Both engine phrasings — Chromium
  // `X is not defined`, WebKit `Can't find variable: X` — are covered by the
  // bare word-bounded name.
  /\bmainWorldSdk\b/,
  // An injected script evaluated twice in the same realm. WORLDMONITOR-10B's
  // 2026-10-12 event is the shape: `SyntaxError: Identifier 'nativeIframe'
  // has already been declared` on Chrome 155 / Windows at `/`, an `onerror`
  // capture whose only frame is the document URL at `1:1` — the slot V8
  // gives an inline script it cannot attribute. Line 1 of every marketing
  // document is `<!doctype html>`, so that frame proves the script was not
  // ours. The dashboard carries the same identifier in its
  // `Identifier '(?:…|nativeIframe)' has already been declared` entry.
  //
  // Frame-blind on purpose: the SAME document frame would sit under a parse
  // failure in our own inline bootstrap, so no frame gate can separate the
  // two — the identifier is the licence. `nativeIframe` appears nowhere in
  // the marketing bundle's first-party sources (same scan as `mainWorldSdk`),
  // and a redeclaration can only name an identifier the colliding script
  // itself declares. The bare `SyntaxError: Unexpected end of input` siblings
  // in that issue are NOT covered here; a parse failure stays reporting
  // unless something names its origin (see PARSE_FAILURE).
  /^Identifier 'nativeIframe' has already been declared$/,
  // WebAuthn on a shell that has no authenticator. WORLDMONITOR-11Q is the
  // shape: `NotSupportedError: The user agent does not support public key
  // credentials.` (`DOMException.code: 9`) on Electron 33.4.11 / Windows at
  // `/pro`, arriving via `onunhandledrejection` with zero frames, breadcrumbs
  // ending at Clerk's `POST /v1/client/sign_ins`.
  //
  // The sentence is emitted by the browser's own `navigator.credentials`
  // implementation, so only a WebAuthn CALLER can raise it — and the marketing
  // surface has none: neither `navigator.credentials` nor
  // `PublicKeyCredential` appears in `pro-test/src`, the `shared/` leaves, or
  // either inline script. The only passkey on this surface is Clerk's own
  // sign-in UI (the `Passkey sign-in` string in `locales/*.json` is marketing
  // copy for it), so the throw belongs to the Clerk SDK on an Electron shell
  // that ships no authenticator — the same disposition as the `ClerkJS:
  // Network error` and `[clerk] failed to load` entries on the dashboard.
  //
  // Anchored to the whole sentence: bare `NotSupportedError` is generic enough
  // that our own bundle could raise it (the dashboard keeps it behind a
  // `!hasFirstParty` gate for exactly that reason), so only the WebAuthn
  // wording — which no first-party call site can reach — is suppressed here.
  /^(?:Error: )?NotSupportedError: The user agent does not support public key credentials\.$/,
  // The same WebAuthn surface failing one step earlier. WORLDMONITOR-12H is the
  // shape: `NotSupportedError: Error connecting to Web Authentication service.`
  // on Chrome 152 / macOS at `/pro`, via `onunhandledrejection` with zero
  // frames, breadcrumbs ending at Clerk's `POST /v1/client/sign_ins` after
  // clicks on its identifier field. Chromium raises it when the platform
  // authenticator service cannot be reached, which only a WebAuthn CALLER can
  // hit. The WebAuthn-free scan that licenses the entry above pins that this
  // surface has none, so the caller is Clerk's sign-in UI. Anchored to the whole
  // sentence for the same reason: bare `NotSupportedError` stays reportable.
  /^(?:Error: )?NotSupportedError: Error connecting to Web Authentication service\.$/,
  // The same WebAuthn surface failing at the OS end. WORLDMONITOR-11B is the
  // shape: `NotReadableError: An unknown error occurred while talking to the
  // credential manager.` on Chrome 149 / Linux and Chrome Mobile 150 / Android
  // 10 at `/pro`, via `onunhandledrejection` with zero frames, breadcrumbs
  // ending at Clerk's `POST /v1/client/sign_ins`. It is Chromium's CredMan
  // bridge wording for an unavailable or wedged OS credential service, so only
  // a WebAuthn CALLER can hit it, and the scan pinned for the entries above
  // shows this surface has none. The dashboard has suppressed it since the
  // first 11B event, but that event came from this surface, so the dashboard
  // rule never applied here. Anchored to the whole sentence: bare
  // `NotReadableError` is also a failed file or media read.
  /^(?:Error: )?NotReadableError: An unknown error occurred while talking to the credential manager\.$/,
  // The same WebAuthn surface as the entry above, reached from the other
  // direction: a SECOND credential request issued while one is still
  // outstanding. WORLDMONITOR-11T is the shape: `Error: OperationError: A
  // request is already pending.` on Chrome 151 / Windows at `/pro`, arriving
  // via `onunhandledrejection` with zero frames, breadcrumbs running Clerk's
  // `GET /v1/environment` -> `GET /v1/client` -> a button click ->
  // `POST /v1/client/sign_ins`.
  //
  // Chrome serialises `navigator.credentials` requests per page and rejects the
  // overlapping one with this exact sentence. The documented triggers are a
  // user double-clicking the sign-in button and a submit issued while a
  // conditional-mediation passkey autofill request is still open
  // (keycloak/keycloak#41037; w3c/webauthn#1790 records that the spec leaves
  // the overlap undefined and that Chrome errors). Clerk's sign-in UI opens
  // exactly that conditional request, so both triggers sit behind the marketing
  // sign-in button and neither is reachable from this bundle to fix.
  //
  // Same licence as the `NotSupportedError` entry above, and it holds twice
  // over. Only a WebAuthn CALLER can raise the sentence, and this surface has
  // none - `navigator.credentials` and `PublicKeyCredential` appear in no
  // `pro-test/src` file, no `shared/` leaf and neither inline script, which the
  // WebAuthn-free scan that licenses that entry already pins. Independently,
  // `OperationError` is a browser-minted DOMException name and the only
  // DOMException this bundle ever constructs is `timeout-signal.ts`'s
  // `TimeoutError`, so the type alone is unreachable from first-party code.
  //
  // Anchored to the whole sentence for the reason the `Error invoking` entry
  // spells out: `ignoreErrors` is frame-blind, so an unanchored `A request is
  // already pending` would also drop a first-party message that merely CONTAINS
  // the phrase while riding a `/pro/assets/*.js` frame.
  /^(?:Error: )?OperationError: A request is already pending\.$/,
  // Clerk's own SDK wrapping a failed fetch to its frontend API. The dashboard
  // has carried `/ClerkJS: Network error/` for months; this surface runs a
  // separate client and never got the entry, so WORLDMONITOR-12W leaked through
  // it: `ClerkJS: Network error at "https://clerk.worldmonitor.app/v1/client/
  // sign_ups/<id>/attempt_verification" - TypeError: Failed to fetch
  // (clerk.worldmonitor.app). Please try again.` on Chrome 152 / Windows at
  // `/pro`, via `onunhandledrejection`, every frame in `/pro/assets/clerk-*.js`.
  // That frame is why the `MARKETING_NETWORK_NOISE` rule in `marketingBeforeSend`
  // cannot catch it either: Clerk's chunk lived under `/pro/assets/`, so it
  // counted as first-party there, and the value is an `Error`, not a `TypeError`.
  // Since #11671 Clerk runs as a UMD script from the Clerk Frontend API, like
  // the dashboard; the entry stays because `ignoreErrors` is frame-blind.
  //
  // `ClerkJS:` is the SDK's own message prefix and appears in no `pro-test/src`
  // file, no `shared/` leaf and neither inline script (pinned by
  // tests/pro-sentry-filter-policy.test.mts), so the anchored prefix can only
  // ever match Clerk. A user's flaky connection to Clerk is not actionable here;
  // Clerk's UI already tells them to retry.
  /^(?:Error: )?ClerkJS: Network error\b/,
  // Android WebView autofill injects `xbrowser` and `swbrowser`, then reads
  // them before the host defines them.
  /^ReferenceError: xbrowser is not defined$/,
  /^ReferenceError: swbrowser is not defined$/,
];

/**
 * The Clerk UMD scripts (clerk.browser.js, ui.browser.js) were blocked,
 * failed to fetch, or timed out from the Clerk Frontend API: ad blocker,
 * proxy, offline, or stalled CDN. Anchored to Clerk's `/npm/@clerk/` script
 * path so loader misconfiguration errors (bad publishable key, missing globals
 * after load) still report. Checked in `marketingBeforeSend` behind
 * `event.tags?.kind === undefined` so passive loads (`load-clerk-for-nav`)
 * stay suppressed while interactive Sign In / Checkout clicks stamped with
 * `kind: 'auth_surface_failed'` survive.
 */
const CLERK_UMD_LOAD_NOISE = /^(?:(?:Error|TimeoutError): )?\[clerk\] (?:failed to load|timed out loading) https:\/\/[^\s]+\/npm\/@clerk\//;

/** Sentry's own hashed SDK chunk — infrastructure, never evidence of our code. */
const SENTRY_CHUNK_FRAME = /\/assets\/sentry-[A-Za-z0-9_-]+\.js/;
/** Marketing bundle output. `pro-test/vite.config.ts` sets `base: '/pro/'`. */
const MARKETING_ASSET_FRAME = /\/pro\/assets\/[A-Za-z0-9_-]+\.js/;
/**
 * Code evaluated by Puppeteer, which tags it with a `pptr:` source URL. The
 * scheme, not the word `puppeteer`, is the key: a colon cannot occur in a bundle
 * asset path or a function name, so a frame of ours can never carry it.
 */
const PUPPETEER_FRAME = /\bpptr:/;
/** The root service-worker script, which only a worker should ever run. */
const SERVICE_WORKER_SCRIPT_FRAME = /^(?:https?:\/\/[^/]+)?\/sw\.js$/;
/** A whole message that is nothing but a short identifier. */
const BARE_SYMBOL_MESSAGE = /^[a-zA-Z_$]+$/;
/**
 * Every browser phrasing for "a module failed to load or link". Chrome/Edge
 * `Failed to fetch dynamically imported module`, Safari `Importing a module
 * script failed.`, Firefox `error loading dynamically imported module`, and the
 * link-time counterpart in all three of its engine spellings: WebKit
 * `Importing binding name '<x>' is not found.`, plus Gecko's and V8's
 * `The requested module '<url>' does(n't| not) provide an export named …`.
 *
 * The dashboard carried only the WebKit spelling of that link failure and so
 * reported V8's for months on a one-word difference (WORLDMONITOR-149); this
 * surface never covered either wording. Bound by the runtime condition — a
 * chunk importing a named export a sibling no longer provides after a deploy —
 * rather than by one engine's wording, and stack-gated by its callers so a link
 * failure attributable to this bundle still surfaces.
 */
const MODULE_LOAD_FAILURE =
  /(?:Failed to fetch|error loading) dynamically imported module|Importing a module script failed|Importing binding name '[^']*' is not found|The requested module '[^']*' does(?: not|n't) provide an export named/i;
/**
 * Runaway recursion, in every browser phrasing (Chrome/Safari "Maximum call
 * stack size exceeded", Firefox "too much recursion"). Deliberately NOT in
 * `MARKETING_IGNORE_ERRORS`: our own React bundle can absolutely recurse
 * infinitely, and suppressing this by message alone would hide it.
 */
const STACK_OVERFLOW = /Maximum call stack size exceeded|too much recursion/i;
/** Firefox's `onerror` message for `throw undefined` / `throw null`. */
const BARE_PRIMITIVE_THROW = /^(?:Error: )?uncaught exception: (?:undefined|null)$/;
/**
 * A fetch cancelled by a bare `AbortController.abort()`, in the engine's own
 * default wording. Deliberately NOT in `MARKETING_IGNORE_ERRORS`: this bundle
 * aborts fetches itself (`createTimeoutSignal`, the checkout transport, the
 * entitlement poll), so suppressing the message alone would hide a first-party
 * abort that genuinely escaped a `.catch`.
 */
const LEAKED_ABORT = /^(?:AbortError: )?The user aborted a request\.?$/;
/**
 * A marketing document frame: `/`, `/pro`, or an absolute URL on any production,
 * preview, or custom host with one of those paths. Query strings, hashes, and a
 * trailing slash do not change the document identity.
 *
 * WebKit attributes a MAIN-world injected script — in-app-browser chrome,
 * WKUserScript content scripts, bookmarklets — to the DOCUMENT URL rather than
 * to a distinct `.js` URL.
 *
 * On the DASHBOARD that shape alone proves injection, because its entry is
 * always a hashed `/assets/*.js` chunk (WORLDMONITOR-V8). It does NOT prove it
 * here: these pages ship executable inline script (welcome.html's WebMCP
 * bootstrap, prerender.mjs's DEFERRED_STYLES_SCRIPT), which lands on the
 * document URL too. So this is one necessary signal among several at the call
 * site, never the whole licence on its own.
 */
const MARKETING_DOCUMENT_FRAME =
  /^(?:https?:\/\/[^/?#]+)?\/(?:pro\/?)?(?:[?#]|$)/;

/**
 * Safari's placeholder for a script it refuses to attribute to a real document
 * URL — extension content scripts and injected `eval`/blob contexts. Every
 * frame of this bundle is served from an ordinary `https://` URL, so a masked
 * frame is positive evidence of injection, not merely the absence of
 * first-party evidence.
 */
const MASKED_URL_FRAME = /^webkit-masked-url:/;
/**
 * The browser refusing `eval`/`new Function` under our `script-src`, which
 * omits 'unsafe-eval'. Chrome says "Evaluating a string as JavaScript violates
 * the following Content Security Policy directive because 'unsafe-eval'…";
 * Safari says "Refused to evaluate … 'unsafe-eval' … Content Security Policy
 * directive". Deliberately NOT in `MARKETING_IGNORE_ERRORS`: if our own bundle
 * or a dependency ever evaluates a string, the CSP breaks that code path, and
 * that must page.
 */
const CSP_EVAL_BLOCK = /unsafe-eval.*Content Security Policy|Content Security Policy.*unsafe-eval/;
/**
 * Chrome's refusal of a screen-capture request under the page's permission
 * policy. No first-party code on either surface calls `getDisplayMedia`.
 * Deliberately NOT in `MARKETING_IGNORE_ERRORS`: if this bundle ever adds
 * screen capture, a refusal breaks that feature and must page, so only a frame
 * gate may drop it.
 */
const DISPLAY_CAPTURE_BLOCKED = /^(?:NotAllowedError: )?Failed to execute 'getDisplayMedia' on 'MediaDevices': Access to the feature "display-capture" is disallowed by permission policy/;
/**
 * Chrome's wording for a `<script>` whose inline source failed to parse when it
 * was inserted: the DOM call is prefixed onto the parse error. Deliberately NOT
 * in `MARKETING_IGNORE_ERRORS`: this bundle appends scripts too (turnstile.ts,
 * debugbear-rum.ts), so only a frame gate can tell an injected script from ours.
 */
const APPEND_CHILD_PARSE_FAILURE = /^Failed to execute 'appendChild' on 'Node': /;
/**
 * A script the browser fetched but could not PARSE. Deliberately NOT in
 * `MARKETING_IGNORE_ERRORS`: a `SyntaxError` message is generic enough that our
 * own bundle could in principle produce one (a `JSON.parse` on a malformed API
 * body throws exactly these phrasings), so it must stay behind the frame gate.
 */
/** JavaScriptCore's and SpiderMonkey's wording for a malformed numeric literal (`3foo`). */
const NUMERIC_LITERAL_PARSE_FAILURE = /^(?:SyntaxError: )?No identifiers allowed directly after numeric literal$/;
/** V8's wording for a script that breaks on one quoted token: `Unexpected identifier 'https'`, `Unexpected token 'else'`. */
const QUOTED_TOKEN_PARSE_FAILURE = /^(?:SyntaxError: )?Unexpected (?:identifier|token) '[^']+'$/;
const PARSE_FAILURE = /^(?:Unexpected token|Unexpected identifier|Invalid or unexpected token|Unexpected end of (?:script|input))\b/;
/**
 * The `action` tags our third-party-SDK loader call sites stamp on a capture.
 *
 * This is the load-bearing gate on the parse rule below, and it is a call-site
 * allowlist rather than a message/shape heuristic on purpose. Keying the
 * suppression on the exception's SHAPE alone would stay correct only while the
 * marketing bundle happens to have no other dynamic import whose rejection
 * reaches Sentry — an invariant nothing enforces, which a future `import()`
 * (or a removed `.catch`) would silently break, widening the rule to swallow a
 * real broken-chunk report. Naming the call sites makes it structural: a new
 * SDK loader has to be added here deliberately.
 *
 * All three are Clerk: `ensureClerk` (`services/clerk.ts`) is the only live
 * dynamic import on this surface, awaited by these three catches.
 */
const THIRD_PARTY_SDK_LOAD_ACTIONS = new Set(['load-clerk', 'load-clerk-for-nav', 'open-sign-in']);

/**
 * Sentry's synthetic message for a promise that rejected with a plain object.
 * There is no Error, so the event carries `stacktrace: null` — which is why the
 * `!hasFirstParty` gate every other rule leans on is useless here: OUR plain
 * object and an extension's both arrive frameless.
 */
const PLAIN_OBJECT_REJECTION = /^Object captured as promise rejection with keys:/;
/**
 * JSON-RPC 2.0's reserved error block (§5.1). An injected EIP-1193 wallet
 * provider (MetaMask et al.) rejects with `{code: -32603, message: "Internal
 * JSON-RPC error."}` straight into `onunhandledrejection`.
 */
const JSON_RPC_RESERVED_MIN = -32768;
const JSON_RPC_RESERVED_MAX = -32000;
/**
 * EIP-1193 provider error codes: 4001 user rejected, 4100 unauthorized, 4200
 * unsupported method, 4900 disconnected, 4901 chain disconnected. Exact values,
 * not a range — the protocol defines these five and nothing between them.
 */
const EIP1193_PROVIDER_CODES: ReadonlySet<number> = new Set([4001, 4100, 4200, 4900, 4901]);

/**
 * Stack-gated suppressors for messages that our own minified bundle COULD
 * produce, so they must not go in `MARKETING_IGNORE_ERRORS` (which matches on
 * message text alone, with no access to frames).
 */
export function marketingBeforeSend<T extends PolicyEvent>(event: T): T | null {
  const exceptionValues = event.exception?.values ?? [];
  const msg = exceptionValues[0]?.value ?? '';

  // A message that is nothing but a 1-3 character identifier (`ga`, `Ba`) is an
  // injected in-app-browser/extension script rethrowing its own minified
  // symbol. Our bundles throw `Error` objects built from written-out strings;
  // even minified, the *message* text survives verbatim, so a bare short
  // identifier can never be ours. Unconditional (no frame gate) exactly as in
  // the dashboard's `beforeSend`, where it is the first statement
  // (WORLDMONITOR-ZZ, -ZW).
  if (msg.length <= 3 && BARE_SYMBOL_MESSAGE.test(msg)) return null;

  // Network failures, relocated verbatim from `MARKETING_IGNORE_ERRORS`.
  //
  // Reach is deliberately unchanged: still every `TypeError` whose message
  // opens with one of the three engine wordings, still no frame gate, so an
  // ordinary marketing network failure is exactly as suppressed as it was.
  // The single difference is the escape hatch — an event a first-party call
  // site has claimed with a `kind` tag now survives.
  //
  // It had to move because `ignoreErrors` is an SDK event processor running
  // inside `prepareEvent`: it fires before this function and reads only the
  // message, so no tag could ever reach it. The checkout catch on this surface
  // reports precisely these wordings, and the Cloudflare 52x retry widening
  // made them more reachable here, so leaving them there would have kept the
  // paid funnel's own failures invisible (WORLDMONITOR-Q4).
  const exceptionType = exceptionValues[0]?.type ?? '';
  if (
    event.tags?.kind === undefined
    && (exceptionType === 'TypeError' || msg.startsWith('TypeError: '))
    && MARKETING_NETWORK_NOISE.test(msg.replace(/^TypeError: /, ''))
  ) return null;

  // Clerk UMD script load failure, relocated verbatim from `MARKETING_IGNORE_ERRORS`
  // so unowned/passive loads stay suppressed while interactive Sign In / Checkout
  // clicks claimed with `tags.kind` (`auth_surface_failed`) survive.
  if (
    event.tags?.kind === undefined
    && CLERK_UMD_LOAD_NOISE.test(msg)
  ) return null;

  const frames = exceptionValues[0]?.stacktrace?.frames ?? [];
  const nonInfraFrames = frames.filter(
    (f) =>
      f.filename &&
      f.filename !== '<anonymous>' &&
      f.filename !== '[native code]' &&
      !SENTRY_CHUNK_FRAME.test(f.filename),
  );
  const hasFirstParty = nonInfraFrames.some(
    (f) => /\.(ts|tsx)$/.test(f.filename ?? '') || MARKETING_ASSET_FRAME.test(f.filename ?? ''),
  );

  // A Puppeteer-driven crawler dispatching synthetic events. Puppeteer tags the
  // code it evaluates with a `pptr:` source URL, so its frame sits in the stack
  // of everything that script sets off, including Clerk handlers it fires with
  // `isTrusted: false` events. No real user runs Puppeteer, so no frame gate
  // applies (WORLDMONITOR-169). Mirrors the dashboard's `beforeSend`.
  if (frames.some((f) => PUPPETEER_FRAME.test(`${f.function ?? ''} ${f.filename ?? ''}`))) return null;

  // The service worker's own script evaluated in a page. `/sw.js` is only ever
  // registered as a worker, where this client cannot see it, so an all-`/sw.js`
  // stack comes from a client that loaded it as a page script
  // (WORLDMONITOR-168). Mirrors the dashboard's `beforeSend`.
  if (nonInfraFrames.length > 0 && nonInfraFrames.every((f) => SERVICE_WORKER_SCRIPT_FRAME.test(f.filename ?? ''))) {
    return null;
  }

  // Stale-chunk-after-deploy: the browser fires these as synthetic TypeErrors
  // at fetch/link time, not at any first-party call site, so they arrive with
  // zero frames. A built bundle always links consistently, so at runtime this
  // is version skew (a hashed filename that 404s after a deploy), never a code
  // defect. Gated on `!hasFirstParty` so a genuine `import()` regression inside
  // our own code — which rides a `/pro/assets/*.js` frame — still surfaces
  // (WORLDMONITOR-15).
  if (!hasFirstParty && MODULE_LOAD_FAILURE.test(msg)) return null;

  // Injected-script recursion. The observed events (Chrome Mobile iOS) report
  // frames on the prerendered document itself — `https://www.worldmonitor.app/`
  // at lines that fall inside `<script type="application/ld+json">` blocks,
  // which are inert data and cannot execute. The document therefore holds no
  // executable inline JS at those offsets, so the recursion belongs to a script
  // an in-app browser injected, not to us; our own code always rides a
  // `/pro/assets/*.js` frame. Gated on `!hasFirstParty` so a genuine render
  // loop in this bundle — the realistic first-party cause — still pages
  // (WORLDMONITOR-103).
  if (!hasFirstParty && STACK_OVERFLOW.test(msg)) return null;

  // Firefox's `onerror` wording for a script that throws a bare primitive
  // (`throw undefined` / `throw null`). WORLDMONITOR-1CH is the shape: Firefox
  // 159 / Windows at `/pro`, one synthesized frame on the document URL at line
  // 0, no breadcrumbs. A primitive carries no stack, so the frame names no
  // script at all. The dashboard drops the same signature (WORLDMONITOR-106);
  // the two surfaces run separate Sentry clients.
  //
  // Licensed by a source invariant, not by the frame shape: no first-party
  // source on this surface, inline HTML scripts included, throws a bare
  // primitive, and `tests/pro-sentry-filter-policy.test.mts` pins that. Gated
  // on `!hasFirstParty` so a stack that does name `/pro/assets/*.js` still
  // reports, and `[object Object]` (a thrown object) is not matched.
  if (!hasFirstParty && BARE_PRIMITIVE_THROW.test(msg)) return null;

  // A leaked fetch cancellation. WORLDMONITOR-11M is the shape: `AbortError:
  // The user aborted a request.` (`DOMException.code: 20`) on Chrome 151 /
  // macOS at `/`, via `onunhandledrejection` with zero frames.
  //
  // The wording is what a bare `controller.abort()` produces — no reason
  // argument. This bundle's own aborts do not look like that and do not escape:
  // `createTimeoutSignal` aborts with an explicit `TimeoutError` DOMException
  // (see `./timeout-signal.ts`, and Chrome's native `AbortSignal.timeout` says
  // `signal timed out`), and every fetch that carries one — the pricing
  // catalog, the teaser loaders, the entitlement poll, the checkout transport —
  // sits inside a `catch`. So on this surface a bare-abort rejection reaching
  // the global handler comes from the Clerk SDK or an injected script.
  //
  // Gated on `!hasFirstParty` rather than suppressed by message, because that
  // census is a fact about today's call sites, not an invariant: a future
  // first-party `controller.abort()` that escapes its chain must still page,
  // and it would ride a `/pro/assets/*.js` frame. Dashboard-side this class is
  // covered by the standing `(?:AbortError: )?The user aborted a request` entry
  // in `src/bootstrap/sentry-init.ts`.
  if (!hasFirstParty && LEAKED_ABORT.test(msg)) return null;

  // No deadline sibling here, deliberately. `TimeoutError: signal timed out`
  // (WORLDMONITOR-11Y) looks like an obvious companion to the abort rule above,
  // and it is not: the `!hasFirstParty` gate cannot carry it.
  //
  // `AbortSignal.timeout` builds its DOMException at the timer boundary, so the
  // reason's stack holds only engine-internal frames and never the caller's.
  // A marketing fetch that loses its own catch therefore reaches
  // `unhandledrejection` with the SAME zero-frame shape as third-party noise;
  // ownership adds no `/pro/assets/*.js` frame to distinguish them. Six call
  // sites here carry a timeout signal, so suppressing the shape would blind a
  // revenue path to silence one event. Same keep-visible reasoning as the
  // zero-frame stack overflow in WORLDMONITOR-WK.
  //
  // Two of those six, `checkout.ts` and `checkout-transport.ts`, were once
  // cited as the reason this rule stays absent. They are the wrong witnesses:
  // the checkout catch at `services/checkout.ts` logs to the console and
  // returns false without capturing, and the non-ok branch captures only for
  // 429 and the two 409 envelopes. So a checkout timeout on THIS surface is
  // invisible whatever this policy does — a real gap, tracked separately, not
  // an argument about the filter. The rule stays absent on the strength of the
  // other four call sites.
  //
  // The dashboard's gate in `src/bootstrap/sentry-init.ts` (WORLDMONITOR-66/-62)
  // is still not a precedent to copy, though the old reason given here — that
  // the dashboard bundle mints its own DOMException carrying caller frames —
  // was wrong, and cost WORLDMONITOR-Q4. `createTimeoutSignal` only mints one
  // on the pre-Baseline-2024 fallback path, and stamps it with the native
  // header-only stack; every current engine takes the native
  // `AbortSignal.timeout` branch instead. Both produce the same frameless
  // rejection seen here (Chromium 141: `stack` is the header line alone).
  // What separates the two surfaces is that the dashboard gate exempts any
  // event carrying a first-party `kind` tag, which its checkout and panel
  // reports set. No call site on THIS surface sets one, so the gate would go
  // back to suppressing owned failures. Adding it here means tagging the six
  // timeout call sites first. `tests/pro-sentry-filter-policy.test.mts` locks
  // this absence in.

  // Safari-masked injected script. The observed event (WORLDMONITOR-110,
  // `TypeError: Attempting to change value of a readonly property.` on iOS
  // 18.7) runs four `webkit-masked-url://hidden/` frames through `appendChild`
  // and `defineProperty` on the prerendered document. The message itself is a
  // plain strict-mode assignment failure our own bundle could raise, which is
  // why this is a frame rule and not an `ignoreErrors` entry: the suppression
  // is licensed by the masked frame, not by the wording. Requiring BOTH a
  // masked frame and no first-party frame keeps a genuine readonly-write bug in
  // our own code reporting — it would ride a `/pro/assets/*.js` frame.
  // Dashboard-side this class is covered by the standing
  // `Attempting to change value of a readonly property` entry in
  // `src/bootstrap/sentry-init.ts`.
  if (!hasFirstParty && nonInfraFrames.some((f) => MASKED_URL_FRAME.test(f.filename ?? ''))) return null;

  // A ReferenceError whose every frame is `<anonymous>`: an injected script
  // naming a bare global it never defined. Sentry WORLDMONITOR-1E7 and -1E8
  // are the shape: two sibling `is not defined` errors from one VivoBrowser /
  // Android page load at `/`, each with a single `<anonymous>:1:1` frame.
  // `<anonymous>` is the filename an engine gives code evaluated from a
  // string, and no first-party source on this surface does that (no `eval`,
  // `new Function`, or string-bodied timer; tests/pro-sentry-filter-policy
  // .test.mts pins it across `pro-test/src`, its `shared/` leaves and the
  // inline scripts). So a first-party ReferenceError always carries an asset
  // or document frame. Keyed on that stack invariant rather than on the
  // identifier, so the next injected global needs no entry of its own. Ports
  // the dashboard's WORLDMONITOR-1A2 gate (`src/bootstrap/sentry-init.ts`),
  // including its strictness: a blob:, filename-less or empty stack reports.
  if (exceptionType === 'ReferenceError'
      && frames.length > 0
      && frames.every((f) => f.filename === '<anonymous>')) return null;

  // An injected script's `eval` refused by our CSP. WORLDMONITOR-129 is the
  // shape: `EvalError` on Edge 150 / Windows at `/pro`, an `onerror` capture
  // whose only frames are two `<anonymous>:1` entries, the filename V8 gives
  // code evaluated from a string. The dashboard drops this message outright in
  // its `ignoreErrors`; the two surfaces run separate Sentry clients, which is
  // the same gap that let WORLDMONITOR-15/-102/-108/-117 through.
  //
  // Frame-gated rather than copied into `MARKETING_IGNORE_ERRORS` (see
  // CSP_EVAL_BLOCK), and gated on the WHOLE stack being `<anonymous>` or infra
  // rather than on `!hasFirstParty`. `hasFirstParty` does not count document
  // frames, and this surface ships executable inline script (see
  // MARKETING_DOCUMENT_FRAME): an eval issued by welcome.html's bootstrap puts
  // the document URL below the `<anonymous>` frame, and that first-party CSP
  // break must page (PR #8022 review). Requiring an `<anonymous>` frame keeps a
  // frameless event reporting, since an empty stack is not evidence of
  // injection.
  if (nonInfraFrames.length === 0
      && CSP_EVAL_BLOCK.test(msg)
      && frames.some((f) => f.filename === '<anonymous>')) return null;

  // An injected snapshot script asking for screen capture. WORLDMONITOR-121 is
  // the shape: Chrome 124 / Windows at `/`, an unhandled rejection whose only
  // frames are `<anonymous>:1` and `window.__wpxTakeSnapshot` at
  // `<anonymous>:183`, refused by our permission policy. It came back after
  // five plain resolves: this bundle runs its own Sentry client, so the
  // dashboard's filters never applied. Gated like the eval rule above, on the
  // WHOLE stack being `<anonymous>` or infra, so a first-party caller (an asset
  // frame, or the document URL for an inline script) still reports, and a
  // frame with no filename keeps the event reporting.
  if (nonInfraFrames.length === 0
      && frames.every((f) => Boolean(f.filename?.trim()))
      && DISPLAY_CAPTURE_BLOCKED.test(msg)
      && frames.some((f) => f.filename === '<anonymous>')) return null;

  // An injected script inserting a `<script>` whose inline source fails to
  // parse. WORLDMONITOR-12D is the shape: `SyntaxError: Failed to execute
  // 'appendChild' on 'Node': Invalid regular expression: missing /` on Chrome
  // 152 / Windows at `/`, an `onerror` capture whose eight frames are all
  // `<anonymous>`, beside breadcrumbs from a third-party RUM beacon this surface
  // never loads. The dashboard drops the same class through its
  // `/Invalid regular expression: missing/` entry and `appendChild.*Unexpected`
  // gate; the two surfaces run separate Sentry clients.
  //
  // Gated like the eval rule above, on the WHOLE stack being `<anonymous>` or
  // infra: a parse failure attributable to this bundle's own script loaders
  // would ride a `/pro/assets/*.js` frame, and one from an inline first-party
  // script would put the document URL on the stack. A frame with no filename
  // is dropped from `nonInfraFrames` yet could be that attributing frame, so
  // it keeps the event reporting (PR #8174 review). The `SyntaxError` type
  // keeps a script that parsed and then threw reporting.
  if (nonInfraFrames.length === 0
      && frames.every((f) => Boolean(f.filename?.trim()))
      && exceptionType === 'SyntaxError'
      && APPEND_CHILD_PARSE_FAILURE.test(msg)
      && frames.some((f) => f.filename === '<anonymous>')) return null;

  // A module the browser fetched but could not parse. WORLDMONITOR-TS is the
  // shape: `action: load-clerk` on Chrome Mobile 80 / Android 10 (a 2020
  // browser on a TECNO KE5k), where `import()`-ing Clerk's SDK throws
  // `SyntaxError: Unexpected token '('` because the chunk uses syntax that
  // engine cannot parse. It arrives with zero frames — the throw happens at
  // parse time, at no call site of ours — and no first-party frame, so it is
  // the parse-time twin of the `MODULE_LOAD_FAILURE` fetch/link rule above.
  // Unactionable: the third-party SDK targets modern engines and the user's
  // browser predates them by six years.
  //
  // Gated four ways so a real defect still surfaces. The `action` tag is the
  // load-bearing one: it proves the throw came from one of our own named
  // third-party-SDK loader catches, so an unhandled parse rejection from
  // anywhere else on this surface is never eligible (see
  // THIRD_PARTY_SDK_LOAD_ACTIONS for why a shape-only rule was not enough).
  // The other three narrow within that: `SyntaxError` excludes the
  // `TypeError`/`Error` families a first-party bug would raise, the empty stack
  // excludes every in-bundle `JSON.parse` (those carry the calling frame), and
  // `!hasFirstParty` excludes anything attributable to `/pro/assets/*.js`.
  const excType = exceptionValues[0]?.type ?? '';
  const action = event.tags?.action;
  if (!hasFirstParty
      && frames.length === 0
      && excType === 'SyntaxError'
      && PARSE_FAILURE.test(msg)
      && typeof action === 'string'
      && THIRD_PARTY_SDK_LOAD_ACTIONS.has(action)) return null;

  // A browser wallet extension rejecting an EIP-1193 call into the page's
  // `onunhandledrejection`. The dashboard has dropped this shape since #4005
  // with a bare `/^Object captured as promise rejection with keys:/` in
  // `ignoreErrors`; the marketing bundle runs a separate client, which is the
  // same gap that let WORLDMONITOR-15/-102/-108/-10N/-10T through
  // (WORLDMONITOR-107).
  //
  // The dashboard's wording-only entry is NOT safe to copy here. This React
  // bundle can itself reject with a plain object, and a synthetic rejection has
  // no stack, so `!hasFirstParty` — load-bearing for every rule above — cannot
  // separate ours from an extension's. The JSON-RPC reserved code range is the
  // discriminator instead, and it is structural rather than a wording
  // heuristic: `pro-test/src` contains no JSON-RPC client at all (it speaks
  // REST to our API and to Clerk), so a `-32768..-32000` code can only have
  // come from an injected provider. Same shape of argument as
  // THIRD_PARTY_SDK_LOAD_ACTIONS above — name what proves third-party origin
  // rather than pattern-matching prose — and
  // `tests/pro-sentry-filter-policy.test.mts` fails if a JSON-RPC client is
  // ever added to this surface, rather than letting the rule silently widen.
  //
  // EIP-1193's own provider codes (4001, 4100, 4200, 4900, 4901) are dropped
  // on the same argument. They were first left reporting in case our bundle
  // ever minted one, but no first-party code here talks to a wallet provider,
  // and 8 of the issue's 9 events were a wallet extension's `{code: 4001,
  // message}` — the rule had matched only the minority -32603 event.
  // `tests/pro-sentry-filter-policy.test.mts` pins the bundle as wallet-free so
  // the codes stay proof of origin. Any other number, a non-integer, a string,
  // or an absent code keeps reporting.
  //
  // One dependency no test can pin: `@clerk/clerk-js` bundles wallet SDKs, and
  // its Web3 sign-in helpers rethrow provider errors. They are unreachable
  // while this bundle never calls them (scanned) and Web3 sign-in stays
  // disabled on the Clerk instance (disabled as of 2026-09-14). Enabling it
  // there makes a wallet code possible from our own sign-in path, so BOTH
  // halves of this rule — the reserved range and these codes — must be
  // re-derived first.
  //
  // The payload's own `message` is deliberately NOT consulted, so
  // `{code: -32603, message: 'checkout failed'}` is dropped too (raised in
  // review, PR #7241). Requiring the literal "Internal JSON-RPC error." would
  // reintroduce the wording heuristic this rule exists to avoid: wallets emit
  // many different strings inside the reserved block (-32002 "Request already
  // pending", provider-specific texts), so matching on message would shrink
  // coverage and break on the next wallet. The reserved range is
  // protocol-defined; the message is free text. What licenses ignoring it is
  // the JSON-RPC-free invariant above — no first-party code on this surface can
  // mint a -32768..-32000 code at all, whatever message it pairs with.
  const rejected = event.extra?.__serialized__;
  const rejectedCode = rejected?.code;
  if (PLAIN_OBJECT_REJECTION.test(msg)
      && typeof rejectedCode === 'number'
      && Number.isInteger(rejectedCode)
      && ((rejectedCode >= JSON_RPC_RESERVED_MIN && rejectedCode <= JSON_RPC_RESERVED_MAX)
        || EIP1193_PROVIDER_CODES.has(rejectedCode))) return null;

  // An injected script attributed to the document URL, dereferencing an iframe
  // this bundle does not have. Instagram's in-app browser was the observed case
  // (WORLDMONITOR-115): its own chrome script threw `null is not an object
  // (evaluating 'e.contentWindow.postMessage')` on `/pro`, with every frame
  // reading `/pro:1` / `/pro:37` and minified names (`T`, `w`, `i`,
  // `sendMessageToIFrames`), plus breadcrumbs naming its bridge
  // (`hxp-chat-suppression`, `IAB unified bridge`).
  //
  // Scoped to `contentWindow`, NOT to the frame shape alone. The first draft of
  // this rule suppressed ANY TypeError whose frames were all non-script URLs —
  // a straight port of the dashboard's WORLDMONITOR-V8 rule. Review showed that
  // port is unsound HERE, because the premise it rests on does not hold on this
  // surface: the dashboard's entry really is always a hashed chunk, but the
  // marketing pages ship executable INLINE script, which WebKit also attributes
  // to the document URL —
  //
  //   - `pro-test/welcome.html` — the WebMCP bootstrap IIFE
  //   - `pro-test/prerender.mjs` — DEFERRED_STYLES_SCRIPT, whose
  //     `setTimeout(a, 3000)` arm runs long after Sentry has initialised
  //
  // A TypeError thrown in either is first-party and indistinguishable from an
  // injected one by frame shape, so the broad rule would have silently hidden
  // real bugs. `contentWindow` is the discriminator instead: it appears nowhere
  // on this surface — not in `pro-test/src`, and not in the inline scripts the
  // original source scan did not read — so an error dereferencing one can only
  // have come from injected code. `tests/pro-sentry-filter-policy.test.mts`
  // pins that across all three file kinds, so the licence cannot rot.
  if ((excType === 'TypeError' || /^TypeError:/.test(msg))
      && exceptionValues.length === 1
      && !hasFirstParty
      && /\bcontentWindow\b/.test(msg)
      && nonInfraFrames.length > 0
      && nonInfraFrames.every((f) => MARKETING_DOCUMENT_FRAME.test(f.filename ?? ''))) return null;

  // An injected script that does not parse, attributed to line 1 of the
  // document. Sentry WORLDMONITOR-10B's 2026-11-13 event is the shape:
  // `SyntaxError: No identifiers allowed directly after numeric literal` on
  // Firefox iOS 159 / iOS 18.7 at `/`, an `onerror` capture whose only frame
  // is the document URL at line 1. The dashboard drops the same sentence
  // behind its `!hasFirstParty` gate; that gate alone is not enough here,
  // because this surface ships inline script that WebKit also attributes to
  // the document URL. Line 1 is the licence: every marketing document opens
  // with `<!doctype html>` on its own line (pinned by the test suite), so no
  // inline script of ours can sit there. An inline parse failure of ours
  // would also fire for every visitor on that engine, not as a one-off.
  // V8 reports the same injected-script class as a quoted-token failure:
  // `Unexpected identifier 'https'` (Chrome WebView 138 / Android 15) and
  // `Unexpected token 'else'` (Chrome WebView 88 / Android 11), each at
  // document line 1 on `/` (WORLDMONITOR-10B, 2026-11-18). Bare
  // `Unexpected end of input` stays reporting: it names no token.
  if ((excType === 'SyntaxError' || /^SyntaxError: /.test(msg))
      && exceptionValues.length === 1
      && !hasFirstParty
      && (NUMERIC_LITERAL_PARSE_FAILURE.test(msg) || QUOTED_TOKEN_PARSE_FAILURE.test(msg))
      && frames.every((f) => Boolean(f.filename?.trim()))
      && nonInfraFrames.length > 0
      && nonInfraFrames.every((f) => MARKETING_DOCUMENT_FRAME.test(f.filename ?? '') && f.lineno === 1)) return null;

  return event;
}
