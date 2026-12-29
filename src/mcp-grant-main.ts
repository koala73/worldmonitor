import './bootstrap/abort-signal-fallbacks';
import './bootstrap/dom-fallbacks';
import './bootstrap/first-touch-page';
import { createRequestTimeoutSignal } from '@/services/timeout-signal';
import { SITE_DATA_BLOCKED_MESSAGE } from '../shared/clerk-umd-loader';
import { classifyAuthUnavailableThrown } from '../shared/checkout-unavailable-telemetry';
/**
 * Apex `/mcp-grant` page bootstrap.
 *
 * Clerk-protected consent screen for the MCP OAuth flow. `GET
 * /oauth/authorize` redirects here directly, so this is the only screen a
 * browser sees unless it takes "Use API key instead", which goes back to
 * `/oauth/authorize?nonce=<n>` (the API-key view).
 *
 * Flow on this page:
 *   1. Boot Clerk; if signed-out, name the client from the signed-out
 *      preview, show the sign-in view and open the modal.
 *      On sign-in, the modal closes and we re-enter via subscribeClerk(). A
 *      modal dismissed without a session leaves the sign-in view up with a
 *      "Sign in" button (watchSignInDismissal).
 *   2. Read `?nonce=<n>` from the query string.
 *   3. GET /api/internal/mcp-grant-context?nonce=<n> with Bearer JWT to
 *      load the REAL `client_name` + `redirect_host`.
 *   4. Render the consent card (real metadata so users can spot phishing).
 *   5. On Authorize click: POST /api/internal/mcp-grant-mint {nonce}
 *      with Bearer JWT, navigate to the returned `redirect` URL (always
 *      `https://api.worldmonitor.app/oauth/authorize-pro?...` — the
 *      apex page never controls the host).
 */

import {
  initClerk,
  getClerkSessionToken,
  getCurrentClerkUser,
  isClerkSignInOpen,
  openSignIn,
  openSignUp,
  subscribeClerk,
} from '@/services/clerk';
import {
  classifyGrantDenial,
  describeGrantDelay,
  grantArrivalOpensSignUp,
  grantClientDisplay,
  retryableGrantDelayMs,
  routeGrantContextDenial,
  shouldWaitInline,
  type GrantClientContext,
  type GrantMintPhase,
} from '@/services/mcp-grant-denial';
import { watchSignInDismissal, type SignInDismissalWatch } from '@/services/sign-in-dismissal';
import type { McpAboutYouSection } from '@/services/mcp-grant-about-you';
import { sha256AsciiHex } from '../shared/mcp-refusal-ui';

// Apply user's saved theme preference. Inlined here (not the index.html head)
// because the page's global CSP is hash-allowlisted and adding per-page
// inline-script hashes is brittle. A brief default-theme flash on light-
// preference users is acceptable for this transient consent UI.
try {
  const savedTheme = localStorage.getItem('worldmonitor-theme');
  if (savedTheme === 'light') document.documentElement.dataset.theme = 'light';
} catch {
  // localStorage may be unavailable in privacy modes — proceed with default.
}

const API_BASE = ''; // same-origin (apex)

/** The API-key form lives on the authorize endpoint, which owns the consent POST. */
function apiKeyViewUrl(nonce: string): string {
  return `https://api.worldmonitor.app/oauth/authorize?nonce=${encodeURIComponent(nonce)}`;
}

/** How long the optional About-you questions may take to appear (KTD7). */
const ABOUT_YOU_STATUS_TIMEOUT_MS = 3_000;
/** How long a successful grant waits for the profile write before redirecting. */
const ABOUT_YOU_REDIRECT_WAIT_MS = 1_500;
/** The account the section was started for; a different user restarts it. */
let aboutYouUserId: string | null = null;
let aboutYouGeneration = 0;
let aboutYouSection: McpAboutYouSection | null = null;

/**
 * Add the optional About-you questions under the consent details when the
 * account has not answered or skipped. Loaded lazily and never awaited by the
 * consent flow: the card is already on screen, and a slow or failed read
 * simply renders nothing.
 */
async function startAboutYou(): Promise<void> {
  const userId = getCurrentClerkUser()?.id ?? null;
  if (userId === aboutYouUserId) return;
  // The account changed (or signed out): the old section's callbacks write
  // against the previous user, so drop it before anything else.
  aboutYouSection?.destroy();
  aboutYouSection = null;
  aboutYouUserId = userId;
  const generation = ++aboutYouGeneration;
  if (!userId) return;
  try {
    const [profile, view] = await Promise.all([
      import('@/services/audience-profile'),
      import('@/services/mcp-grant-about-you'),
    ]);
    if (generation !== aboutYouGeneration) return;
    const section = await view.mountMcpAboutYou(
      $('aboutYouMount'),
      {
        loadStatus: () => profile.loadAboutYouStatus(userId),
        recordAnswers: (answers) => profile.recordAboutYouAnswers(userId, 'mcp-connect', answers),
        skip: () => profile.skipAboutYou(userId, 'mcp-connect'),
      },
      ABOUT_YOU_STATUS_TIMEOUT_MS,
    );
    if (generation !== aboutYouGeneration) {
      section?.destroy();
      return;
    }
    aboutYouSection = section;
  } catch (error) {
    console.warn('[mcp-grant] About-you questions unavailable', error);
  }
}

type ContextResponse = GrantClientContext;

interface MintResponse {
  redirect: string;
}

interface ApiError {
  error: string;
  error_description?: string;
}

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Element #${id} not found`);
  return el;
}

function setText(id: string, text: string): void { $(id).textContent = text; }

function show(id: string): void { $(id).hidden = false; }
function hide(id: string): void { $(id).hidden = true; }

/**
 * `title` is REQUIRED, not defaulted. It used to default to "Authorization
 * request expired", which was correct for exactly one of the seven call sites —
 * a caller without Pro read that heading above "a WorldMonitor Pro subscription
 * is required", and the anti-phishing redirect-host refusal was labelled an
 * expiry too. Making it required means a new error path has to state what it is
 * rather than inheriting the wrong answer.
 */
function showErrorView(message: string, title: string): void {
  resetMintPhase();
  stopSignInWatch();
  // A terminal error (expired, another browser, claimed) ends the key path too.
  hide('keyAlt');
  hide('loading');
  hide('consent');
  hide('signInView');
  hide('retryContextBtn');
  setText('errorTitle', title);
  setText('errorBody', message);
  show('errorView');
}

function showRetryableContextView(message: string): void {
  resetMintPhase();
  stopSignInWatch();
  hide('loading');
  hide('consent');
  hide('signInView');
  setText('errorTitle', 'Authorization temporarily unavailable');
  setText('errorBody', message);
  show('retryContextBtn');
  show('errorView');
}

function showContextLoading(): void {
  hide('errorView');
  hide('consent');
  hide('signInView');
  setText('loadingBody', 'Loading authorization request…');
  show('loading');
}

const SIGN_IN_CANCELLED_MESSAGE = 'Sign-in was cancelled. Try again or use your email code.';
const SIGN_IN_NOT_OPENED_MESSAGE = 'The sign-in window did not open. Try again.';

let signInWatch: SignInDismissalWatch | null = null;
/**
 * Set by every prompt, automatic or not. Clerk emits on every client change,
 * including the abandoned attempt a dismissed modal leaves behind and a stale
 * user being cleared after a context 401. Re-opening the modal on those
 * signed-out emissions would override the user's dismissal, so the page opens
 * it unprompted at most once; after that the "Sign in" button is the way back.
 */
let signInPrompted = false;

function stopSignInWatch(): void {
  signInWatch?.cancel();
  signInWatch = null;
}

function showSignInView(message: string | null): void {
  // A context load still in flight belongs to the session that just went away;
  // retire it so its late response cannot paint consent over this view.
  contextLoadGeneration += 1;
  resetMintPhase();
  hide('loading');
  hide('consent');
  hide('errorView');
  setText('signInMessage', message ?? '');
  if (message) show('signInMessage');
  else hide('signInMessage');
  show('signInView');
}

/**
 * Open the Clerk modal over an actionable page. The sign-in view sits behind
 * the modal rather than the spinner, so a dismissal (2026-10-19: an interrupted
 * passkey prompt closed the modal at `needs_first_factor` with no session)
 * returns the user to a "Sign in" button. Clerk has no close callback, so the
 * watcher notices the modal leaving; a completed sign-in moves the page off this
 * view through `reactToAuth` first, which is what tells the two apart.
 */
function promptSignIn(): void {
  // Only the first, automatic open for a visitor who arrived signed out
  // honours prompt=create. The Sign in button after a dismissal, and a 401
  // re-prompt for someone already seen signed in, open sign-in: they have an
  // account.
  const signUp = !signInPrompted && !sawSignedInUser && grantArrivalOpensSignUp(window.location.search);
  signInPrompted = true;
  stopSignInWatch();
  showSignInView(null);
  const watch = watchSignInDismissal({
    isOpen: isClerkSignInOpen,
    onDismissed: (reason) => {
      if (signInWatch !== watch) return;
      signInWatch = null;
      if ($('signInView').hidden) return;
      showSignInView(reason === 'closed' ? SIGN_IN_CANCELLED_MESSAGE : SIGN_IN_NOT_OPENED_MESSAGE);
    },
  });
  signInWatch = watch;
  if (signUp) openSignUp();
  else openSignIn();
}

const PAID_SCOPE_ITEMS = [
  'Intelligence data from 1366 attributed providers',
  'Real-time news & events',
  'Live flight tracking & AIS vessel positions',
  'Weather alerts, earthquakes & natural disasters',
  'Geopolitical risk indicators & conflict data',
  'Markets: stocks, commodities, crypto & FX',
] as const;

const FREE_SCOPE_ITEMS_OFFER = [
  'Cached intelligence snapshots (5 calls/day across 3 session windows)',
  'Markets, news, disasters & maritime chokepoint summaries',
  'Live-fetch & interactive tools unlock immediately on Pro',
] as const;

const FREE_SCOPE_ITEMS_INFORM_ONLY = [
  'Cached intelligence snapshots (5 calls/day across 3 session windows)',
  'Markets, news, disasters & maritime chokepoint summaries',
  'Live-fetch & interactive tools require an active paid plan',
] as const;

const EXPECTED_MCP_OFFER_PATH_DIGEST = '0078077e5a5c7e72d782b80de36712f6e8a7fe6a590c54bf5fbd55c265ada700';

function validateGrantOfferUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' || parsed.origin !== 'https://www.worldmonitor.app') return null;
    if (sha256AsciiHex(parsed.pathname) !== EXPECTED_MCP_OFFER_PATH_DIGEST) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function setDataScopeItems(items: readonly string[]): void {
  const list = $('dataScopeList');
  list.replaceChildren(
    ...items.map((text) => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }),
  );
}

// Plan offers start hidden and stay hidden for ChatGPT: OpenAI's app review
// rejects them there (api/oauth/authorize.js adds surface=chatgpt, and
// mcp-grant-context enforces server-side ChatGPT classification even if the
// query parameter is stripped).
function revealPlanOffers(): void {
  if (new URLSearchParams(window.location.search).get('surface') === 'chatgpt') return;
  document.querySelectorAll<HTMLElement>('[data-plan-offer]').forEach((el) => { el.hidden = false; });
}

function hidePlanOffers(): void {
  document.querySelectorAll<HTMLElement>('[data-plan-offer]').forEach((el) => { el.hidden = true; });
}

function getNonceFromQuery(): string | null {
  const p = new URLSearchParams(window.location.search);
  const n = p.get('nonce');
  return typeof n === 'string' && n.length > 0 ? n : null;
}

async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  // Standard session token (carries `sid`): the grant mint confirms the session
  // is live at Clerk, and JWT-template tokens omit that claim.
  const token = await getClerkSessionToken();
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return fetch(`${API_BASE}${path}`, { ...init, signal: createRequestTimeoutSignal(`${API_BASE}${path}`, init, path.startsWith('/api/internal/mcp-grant-context') ? 35_000 : 120_000), headers });
}

/**
 * `subscribeClerk` can re-enter `reactToAuth` -> `loadContext` at any moment.
 * Keep both the in-flight POST and its Retry-After cooldown explicit: a token
 * refresh during either phase must not let a retryable context denial tear down
 * consent. Retaining the timeout identity also lets a terminal transition
 * cancel the pending re-enable instead of mutating a hidden card later.
 */
let mintPhase: GrantMintPhase = 'idle';
let mintRetryTimeout: number | null = null;

function resetMintPhase(): void {
  if (mintRetryTimeout !== null) {
    window.clearTimeout(mintRetryTimeout);
    mintRetryTimeout = null;
  }
  mintPhase = 'idle';
}

const CONTEXT_AUTO_RETRY_BUDGET = 1;
const CONTEXT_LOAD_TIMEOUT_MS = 30_000;
let contextLoadGeneration = 0;
let contextLoadInFlight: { generation: number; userId: string | undefined; promise: Promise<void> } | null = null;

async function loadContext(nonce: string): Promise<void> {
  const userId = getCurrentClerkUser()?.id;
  if (contextLoadInFlight?.generation === contextLoadGeneration && contextLoadInFlight.userId === userId) return contextLoadInFlight.promise;
  const generation = ++contextLoadGeneration;
  let timeout: number | undefined;
  const deadline = new Promise<void>(resolve => {
    timeout = window.setTimeout(() => {
      if (generation === contextLoadGeneration) {
        contextLoadGeneration += 1;
        if (mintPhase === 'idle' || !$('loading').hidden) {
          showRetryableContextView('The authorization service took too long to respond. Try again.');
        }
      }
      resolve();
    }, CONTEXT_LOAD_TIMEOUT_MS);
  });
  const promise = Promise.race([loadContextAttempt(nonce, CONTEXT_AUTO_RETRY_BUDGET, generation), deadline]);
  contextLoadInFlight = { generation, userId, promise };
  try {
    await promise;
  } finally {
    window.clearTimeout(timeout);
    if (contextLoadInFlight?.promise === promise) contextLoadInFlight = null;
  }
}

async function loadContextAttempt(
  nonce: string,
  retriesRemaining: number,
  generation: number,
): Promise<void> {
  let resp: Response;
  try {
    resp = await authedFetch(`/api/internal/mcp-grant-context?nonce=${encodeURIComponent(nonce)}`);
  } catch {
    // Staleness FIRST. subscribeClerk can re-enter loadContext at any moment,
    // and nothing cancels the older fetch — so without this a superseded
    // attempt that fails late would replace a consent card the newer attempt
    // already rendered. Every other exit path in this function is guarded; this
    // one was not.
    if (generation !== contextLoadGeneration) return;
    if (mintPhase !== 'idle') return;
    showRetryableContextView(
      'Could not reach the authorization service. Check your connection and try again.',
    );
    return;
  }

  if (generation !== contextLoadGeneration) return;

  if (!resp.ok) {
    let body: ApiError | null = null;
    try { body = (await resp.json()) as ApiError; } catch { /* ignore */ }
    if (generation !== contextLoadGeneration) return;
    const verdict = classifyGrantDenial(resp.status, body?.error);
    const action = routeGrantContextDenial(verdict.action, mintPhase, retriesRemaining);
    switch (action) {
      case 'sign_in':
        // Token went stale between page load and fetch — re-prompt.
        promptSignIn();
        return;
      case 'preserve_consent':
        return;
      case 'retry': {
        const waitMs = retryableGrantDelayMs(resp.headers.get('Retry-After'));
        // A long server-requested delay (up to the 60s renewal cooldown) is not
        // worth blocking the page on — surface the manual retry instead of a
        // minute-long spinner. Same threshold the notification client uses.
        if (!shouldWaitInline(waitMs)) {
          showRetryableContextView(
            `${verdict.message} Try again in ${describeGrantDelay(waitMs)}.`,
          );
          return;
        }
        setText('loadingBody', 'Authorization service is temporarily unavailable. Retrying…');
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, waitMs);
        });
        if (generation !== contextLoadGeneration) return;
        await loadContextAttempt(nonce, retriesRemaining - 1, generation);
        return;
      }
      case 'show_retry':
        showRetryableContextView(verdict.message);
        return;
      case 'terminal':
        showErrorView(verdict.message, verdict.title);
        return;
    }
  }

  let ctx: ContextResponse;
  try {
    ctx = (await resp.json()) as ContextResponse;
  } catch {
    if (generation !== contextLoadGeneration) return;
    showErrorView('The authorization service returned an unexpected response.', 'Unexpected response');
    return;
  }

  // `resp.json()` is a third suspension point — re-check before painting, so a
  // superseded attempt cannot render another nonce's client metadata.
  if (generation !== contextLoadGeneration) return;

  setText('clientName', ctx.client_name);
  setText('clientHost', ctx.redirect_host);
  const display = grantClientDisplay(ctx);
  if (display.clientIdHost) {
    setText('clientIdHost', display.clientIdHost);
    show('clientIdHostLine');
  } else {
    hide('clientIdHostLine');
  }
  const writeCheckbox = document.getElementById('approveWriteScope') as HTMLInputElement | null;
  // Enterprise Managed Auth express setup replaces the data-access card: it
  // names the workspace and what approval turns on. The context endpoint
  // refuses non-admins, so this card only ever renders for an admin.
  const emaSetup = ctx.requests_ema_setup === true;
  const isFreeAccount = !emaSetup && ctx.account_tier === 'free';
  const isChatGptQuery = new URLSearchParams(window.location.search).get('surface') === 'chatgpt';
  const isChatGpt = ctx.is_chatgpt_surface === true || isChatGptQuery;
  const safeOfferUrl = !isChatGpt && ctx.mcp_offer_eligible === true
    ? validateGrantOfferUrl(ctx.mcp_offer?.url)
    : null;
  const offerEligible = Boolean(
    isFreeAccount
    && !isChatGpt
    && ctx.mcp_offer_eligible === true
    && safeOfferUrl
    && typeof ctx.mcp_offer?.label === 'string'
    && ctx.mcp_offer.label.trim().length > 0,
  );
  // Signed-in consent never shows the generic /pro footer link when the
  // MCP-specific offer is shown, nor for paid or ChatGPT accounts.
  hidePlanOffers();

  setText('consentAction', emaSetup ? ' wants to set up Enterprise Managed Auth' : ' wants access');
  setText('emaWorkspaceName', emaSetup ? ctx.workspace_name ?? 'your Enterprise account' : '');
  const freeOfferLink = $('freeTierOfferLink') as HTMLAnchorElement;
  if (emaSetup) {
    // An API key proves no admin role, so setup has no key path.
    hide('keyAlt');
    setText('scopeLabel', 'Enterprise admin setup');
    hide('dataScopeList');
    show('emaSetupBlock');
    hide('writeScopeBlock');
    hide('freeTierBox');
    freeOfferLink.hidden = true;
    freeOfferLink.href = '#';
    if (writeCheckbox) writeCheckbox.checked = false;
  } else if (isFreeAccount) {
    show('keyAlt');
    show('dataScopeList');
    hide('emaSetupBlock');
    setText('scopeLabel', ctx.requests_write_scope === true ? 'Free account read access' : 'Free account read-only access');
    setDataScopeItems(offerEligible ? FREE_SCOPE_ITEMS_OFFER : FREE_SCOPE_ITEMS_INFORM_ONLY);
    if (ctx.requests_write_scope === true) show('writeScopeBlock');
    else hide('writeScopeBlock');
    if (writeCheckbox) writeCheckbox.checked = false;
    setText(
      'freeTierCopy',
      offerEligible
        ? 'Free account: 5 cached-data calls/day; live & interactive tools require Pro.'
        : 'Free account: 5 cached-data calls/day; live & interactive tools require a paid plan.',
    );
    if (offerEligible && safeOfferUrl && ctx.mcp_offer?.label) {
      freeOfferLink.href = safeOfferUrl;
      freeOfferLink.textContent = ctx.mcp_offer.label;
      freeOfferLink.hidden = false;
    } else {
      freeOfferLink.href = '#';
      freeOfferLink.textContent = '';
      freeOfferLink.hidden = true;
    }
    show('freeTierBox');
  } else if (ctx.requests_write_scope === true) {
    show('keyAlt');
    show('dataScopeList');
    hide('emaSetupBlock');
    setText('scopeLabel', 'Read access to');
    setDataScopeItems(PAID_SCOPE_ITEMS);
    show('writeScopeBlock');
    hide('freeTierBox');
    freeOfferLink.hidden = true;
    freeOfferLink.href = '#';
    if (writeCheckbox) writeCheckbox.checked = false;
  } else {
    show('keyAlt');
    show('dataScopeList');
    hide('emaSetupBlock');
    setText('scopeLabel', 'Read-only access to');
    setDataScopeItems(PAID_SCOPE_ITEMS);
    hide('writeScopeBlock');
    hide('freeTierBox');
    freeOfferLink.hidden = true;
    freeOfferLink.href = '#';
    if (writeCheckbox) writeCheckbox.checked = false;
  }
  const u = getCurrentClerkUser();
  setText('userEmail', u?.email ?? 'your account');
  hide('loading');
  hide('signInView');
  show('consent');
  void startAboutYou();
}

async function onAuthorizeClick(nonce: string): Promise<void> {
  const btn = $('authorizeBtn') as HTMLButtonElement;
  const errEl = $('mintError');
  const reenable = (): void => {
    resetMintPhase();
    btn.disabled = false;
    btn.textContent = 'Authorize';
  };
  resetMintPhase();
  btn.disabled = true;
  btn.textContent = 'Authorizing…';
  hide('mintError');
  // Separate write: the mint below never waits on it (KTD7). Only the final
  // redirect waits, bounded, for it to settle.
  aboutYouSection?.submit();

  let resp: Response;
  mintPhase = 'in_flight';
  const writeCheckbox = document.getElementById('approveWriteScope') as HTMLInputElement | null;
  const approveWriteScope = Boolean(
    writeCheckbox && !($('writeScopeBlock').hidden) && writeCheckbox.checked,
  );
  // The setup approval travels only from the card that described it.
  const approveEmaSetup = !($('emaSetupBlock').hidden);
  try {
    resp = await authedFetch('/api/internal/mcp-grant-mint', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nonce,
        ...(approveWriteScope ? { approve_write_scope: true } : {}),
        ...(approveEmaSetup ? { approve_ema_setup: true } : {}),
      }),
    });
  } catch {
    reenable();
    errEl.textContent = 'Network error. Please try again.';
    show('mintError');
    return;
  }

  if (!resp.ok) {
    let body: ApiError | null = null;
    try { body = (await resp.json()) as ApiError; } catch { /* ignore */ }
    const verdict = classifyGrantDenial(resp.status, body?.error);
    if (verdict.action === 'sign_in') {
      openSignIn();
      reenable();
      return;
    }
    if (verdict.action === 'retryable') {
      // #5622: a transient entitlement-verification failure used to replace the
      // consent card with a terminal "start over from your MCP client" — the
      // nonce is still valid and the SAME click would succeed a moment later, so
      // keep the card and hand the button back.
      //
      // But hand it back only AFTER the delay the server asked for. An immediate
      // re-click is answered from the server's own few-second negative cache
      // (UNAVAILABLE_NEGATIVE_CACHE_TTL_MS in
      // server/_shared/entitlement-check.ts), so re-enabling instantly would
      // invite the user to reproduce the same failure by hand. Same-origin
      // request, so Retry-After is readable without CORS exposure.
      const waitMs = retryableGrantDelayMs(resp.headers.get('Retry-After'));
      // Only hold the button when the wait is short enough to be worth holding.
      // The 60s renewal cooldown is not: parking Authorize on "Retry shortly…"
      // for a minute reads as a hung page. Above the threshold, name the delay
      // and hand the button back — the user waits, not a timer.
      if (!shouldWaitInline(waitMs)) {
        errEl.textContent = `${verdict.message} Try again in ${describeGrantDelay(waitMs)}.`;
        show('mintError');
        reenable();
        return;
      }
      errEl.textContent = verdict.message;
      show('mintError');
      btn.textContent = 'Retry shortly…';
      mintPhase = 'retry_cooldown';
      mintRetryTimeout = window.setTimeout(reenable, waitMs);
      return;
    }
    resetMintPhase();
    showErrorView(verdict.message, verdict.title);
    return;
  }

  let mint: MintResponse;
  try {
    mint = (await resp.json()) as MintResponse;
  } catch {
    reenable();
    errEl.textContent = 'Unexpected response from the authorization service.';
    show('mintError');
    return;
  }

  // Defense-in-depth: the apex page MUST navigate only to api.worldmonitor.app.
  // The server-returned URL is hard-coded to that host, but check anyway so a
  // future server bug (or an XSS that swaps the response) cannot bounce to
  // an attacker-controlled host.
  let target: URL;
  try {
    target = new URL(mint.redirect);
  } catch {
    showErrorView('The authorization service returned an invalid redirect.', 'Invalid redirect');
    return;
  }
  if (target.origin !== 'https://api.worldmonitor.app') {
    showErrorView('The authorization service returned an unexpected redirect host.', 'Unexpected redirect host');
    return;
  }

  // The profile write runs beside the mint; give it a bounded moment so the
  // navigation does not cut it off.
  await aboutYouSection?.settle(ABOUT_YOU_REDIRECT_WAIT_MS);
  window.location.assign(target.toString());
}

let previewRequested = false;
let sawSignedInUser = false;

/**
 * Name the client on the sign-in view. The context endpoint answers this
 * signed-out read only for the browser that started the flow; any failure just
 * leaves the generic "Sign in to continue" heading.
 */
async function loadSignInPreview(nonce: string): Promise<void> {
  if (previewRequested) return;
  previewRequested = true;
  try {
    const path = `/api/internal/mcp-grant-context?nonce=${encodeURIComponent(nonce)}&preview=1`;
    const resp = await fetch(`${API_BASE}${path}`, { signal: createRequestTimeoutSignal(path, {}, 10_000) });
    if (!resp.ok) return;
    const ctx = (await resp.json()) as GrantClientContext;
    if (typeof ctx.client_name !== 'string' || typeof ctx.redirect_host !== 'string') return;
    setText('signInClientName', ctx.client_name);
    setText('signInClientHost', ctx.redirect_host);
    const display = grantClientDisplay(ctx);
    if (display.clientIdHost) {
      setText('signInClientIdHost', display.clientIdHost);
      show('signInClientIdHostLine');
    }
    hide('signInTitle');
    show('signInClient');
    if (ctx.is_chatgpt_surface === true) hidePlanOffers();
    else revealPlanOffers();
  } catch {
    // The generic heading stays.
  }
}

async function bootstrap(): Promise<void> {
  const nonce = getNonceFromQuery();
  if (!nonce) {
    showErrorView('Missing authorization parameter. Start over from your MCP client.', 'Missing authorization parameter');
    return;
  }

  // Set before Clerk boots: the API-key path must work when sign-in cannot.
  const keyUrl = apiKeyViewUrl(nonce);
  ($('keyAltLink') as HTMLAnchorElement).href = keyUrl;
  // `/oauth/authorize?…#api-key` bookmarks used to open the key form; the
  // redirect carries the fragment here, so forward it.
  if (window.location.hash === '#api-key') {
    window.location.replace(keyUrl);
    return;
  }
  show('keyAlt');
  await startGrantSignIn(nonce);
}

async function startGrantSignIn(nonce: string): Promise<void> {
  try {
    await initClerk();
  } catch (error) {
    const blocked = classifyAuthUnavailableThrown(error) === 'site_data_blocked';
    showRetryableContextView(blocked ? SITE_DATA_BLOCKED_MESSAGE : 'Sign-in is unavailable. Please try again later.');
    setText('errorTitle', 'Sign-in unavailable');
    // After initialization, the same button retries only the grant context.
    $('retryContextBtn').addEventListener('click', () => {
      showContextLoading();
      void startGrantSignIn(nonce);
    }, { once: true });
    return;
  }

  const reactToAuth = async (): Promise<void> => {
    if (!getCurrentClerkUser()) {
      // Only an arrival signed out needs the preview; after a sign-out the
      // consent card already named the client.
      if (!sawSignedInUser) void loadSignInPreview(nonce);
      if (!signInPrompted) {
        // On success subscribeClerk() fires reactToAuth again with a user.
        promptSignIn();
        return;
      }
      if ($('signInView').hidden) showSignInView(null);
      return;
    }
    sawSignedInUser = true;
    stopSignInWatch();
    if (!$('signInView').hidden) showContextLoading();
    await loadContext(nonce);
  };

  // Wire the controls BEFORE the first load. `bootstrap()` is fire-and-forget
  // (`void bootstrap()`), so anything that rejects inside `reactToAuth` —
  // `openSignIn()` throwing, say — would skip the rest of this function and
  // leave both buttons inert. That is survivable for Authorize, but the error
  // view now *offers* a "Try again" button, and a visible control that does
  // nothing is worse than no control. Attaching first costs nothing: neither
  // handler can fire before the user sees a rendered view.
  $('retryContextBtn').addEventListener('click', () => {
    showContextLoading();
    void loadContext(nonce);
  });
  $('authorizeBtn').addEventListener('click', () => { void onAuthorizeClick(nonce); });
  $('signInBtn').addEventListener('click', () => { promptSignIn(); });

  subscribeClerk(() => { void reactToAuth(); });
  await reactToAuth();
}

void bootstrap();
