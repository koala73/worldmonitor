import './bootstrap/abort-signal-fallbacks';
import './bootstrap/dom-fallbacks';
import './bootstrap/first-touch-page';
import { createRequestTimeoutSignal } from '@/services/timeout-signal';
import {
  getClerkSessionToken,
  getCurrentClerkUser,
  initClerk,
  isClerkSignInOpen,
  openSignIn,
  signOut,
  subscribeClerk,
} from '@/services/clerk';
import { watchSignInDismissal, type SignInDismissalWatch } from '@/services/sign-in-dismissal';
import { createCheckoutConsentElement } from '@/utils/legal-links';

/**
 * First-party `/mcp-upgrade` page controller.
 *
 * Security & policy invariants:
 * - Zero hardcoded MCP-exclusive pricing or plan identifiers in static assets;
 *   all pricing copy arrives dynamically from `GET /api/internal/mcp-upgrade-context`.
 * - Persists any incoming OAuth `?nonce=<n>` strictly in first-party
 *   `sessionStorage` (never appended to third-party Dodo checkout URLs),
 *   clearing it on activation confirmation or sign-out.
 * - `?checkout=success` runs bounded 30s uncached polling (`?fresh=1`) every 2s,
 *   ignoring transient 503/network errors, honoring `Retry-After` on 429, and
 *   landing on a dedicated still-processing timeout state with manual re-check
 *   (never re-showing the checkout CTA).
 */

const NONCE_STORAGE_KEY = 'wm_mcp_upgrade_nonce';
const CHECKOUT_USER_STORAGE_KEY = 'wm_mcp_upgrade_checkout_user';
const APEX_MCP_GRANT_PREFIX = 'https://worldmonitor.app/mcp-grant?nonce=';
const POLL_INTERVAL_MS = 2_000;
const POLL_DEADLINE_MS = 30_000;
const SIGN_IN_CANCELLED_MESSAGE = 'Sign-in was cancelled. Sign in to continue.';
const SIGN_IN_NOT_OPENED_MESSAGE = 'The sign-in window did not open. Click Sign in to try again.';

interface DynamicOffer {
  planKey: string;
  displayName: string;
  priceCents: number;
  priceUsd: number;
  priceFormatted: string;
  billingPeriod: string;
  standardPriceCents?: number;
  standardPriceFormatted?: string;
  savingsPercent?: number;
}

type UpgradeContextPayload =
  | {
      status: 'eligible';
      proof: string;
      offer: DynamicOffer;
      nonceLive?: boolean;
      nonceReturnUrl?: string;
      clientName?: string;
    }
  | {
      status: 'already_active';
      planKey: string;
      tier: number;
      nonceLive?: boolean;
      nonceReturnUrl?: string;
      clientName?: string;
    }
  | { status: 'payment_failed'; billingPortalUrl: string }
  | { status: 'ineligible_chatgpt' }
  | { status: 'ineligible_no_mcp_connection' }
  | { status: 'ineligible_billing_state'; billingPortalUrl: string }
  | { status: 'billing_verification'; error?: string; retryAfterSeconds?: number }
  | { status: 'service_unavailable'; error?: string };

const VIEWS = [
  'loadingView',
  'signInView',
  'eligibleView',
  'pollingView',
  'timeoutView',
  'activeView',
  'ineligibleView',
  'errorView',
] as const;

type ViewId = (typeof VIEWS)[number];

let activeGeneration = 0;
let signInWatch: SignInDismissalWatch | null = null;
let checkoutInFlight = false;
let checkoutCooldownTimer: number | null = null;
let currentIdempotencyKey: string | null = null;
let pollTimer: number | null = null;

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Element #${id} not found`);
  return el;
}

function setText(id: string, text: string): void {
  $(id).textContent = text;
}

function showOnly(target: ViewId): void {
  for (const id of VIEWS) {
    $(id).hidden = id !== target;
  }
}

function stopSignInWatch(): void {
  signInWatch?.cancel();
  signInWatch = null;
}

function stopPollTimer(): void {
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function stopCooldownTimer(): void {
  if (checkoutCooldownTimer !== null) {
    window.clearTimeout(checkoutCooldownTimer);
    checkoutCooldownTimer = null;
  }
}

let inMemoryNonce: string | null = null;

function getStoredNonce(): string | null {
  if (inMemoryNonce && inMemoryNonce.length > 0) return inMemoryNonce;
  try {
    const value = window.sessionStorage.getItem(NONCE_STORAGE_KEY);
    if (value && value.length > 0) {
      inMemoryNonce = value;
      return value;
    }
    return null;
  } catch {
    return null;
  }
}

function setStoredNonce(nonce: string): void {
  inMemoryNonce = nonce;
  try {
    window.sessionStorage.setItem(NONCE_STORAGE_KEY, nonce);
  } catch {
    // Private browsing / restricted storage — in-memory nonce still covers this page session.
  }
}

function clearStoredNonce(): void {
  inMemoryNonce = null;
  try {
    window.sessionStorage.removeItem(NONCE_STORAGE_KEY);
  } catch {
    // Non-fatal.
  }
}

function getStoredCheckoutUserId(): string | null {
  try {
    const value = window.sessionStorage.getItem(CHECKOUT_USER_STORAGE_KEY);
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function setStoredCheckoutUserId(userId: string): void {
  try {
    window.sessionStorage.setItem(CHECKOUT_USER_STORAGE_KEY, userId);
  } catch {
    // Private browsing / restricted storage — non-fatal.
  }
}

function clearStoredCheckoutUserId(): void {
  try {
    window.sessionStorage.removeItem(CHECKOUT_USER_STORAGE_KEY);
  } catch {
    // Non-fatal.
  }
}

function captureIncomingNonce(): string | null {
  const params = new URLSearchParams(window.location.search);
  const queryNonce = params.get('nonce')?.trim() ?? '';
  if (queryNonce.length > 0) {
    setStoredNonce(queryNonce);
    return queryNonce;
  }
  return getStoredNonce();
}

function isCheckoutSuccessReturn(): boolean {
  return new URLSearchParams(window.location.search).get('checkout') === 'success';
}

function getSurfaceFromQuery(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get('utm_content') ?? params.get('surface');
}

function isSafeGrantReturnUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith(APEX_MCP_GRANT_PREFIX)) return false;
  try {
    const parsed = new URL(value);
    return parsed.origin === 'https://worldmonitor.app' && parsed.pathname === '/mcp-grant';
  } catch {
    return false;
  }
}

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function syncAccountEmails(email: string): void {
  for (const id of ['eligibleEmail', 'pollingEmail', 'timeoutEmail', 'activeEmail', 'ineligibleEmail', 'errorEmail']) {
    setText(id, email);
  }
  $('errorAccountBar').hidden = email.length === 0;
}

function parseRetryAfterSeconds(res: Response, fallback: number): number {
  const header = res.headers.get('Retry-After');
  if (header && /^\d{1,5}$/.test(header.trim())) {
    return Math.max(1, Number(header.trim()));
  }
  return fallback;
}

async function fetchWithSessionToken(
  path: string,
  init: RequestInit = {},
  isStale: () => boolean = () => false,
): Promise<{ kind: 'no_token' } | { kind: 'stale' } | { kind: 'response'; response: Response }> {
  if (isStale()) return { kind: 'stale' };
  let token = await getClerkSessionToken();
  if (isStale()) return { kind: 'stale' };
  if (!token && getCurrentClerkUser()) {
    await new Promise((resolve) => window.setTimeout(resolve, 300));
    if (isStale()) return { kind: 'stale' };
    token = await getClerkSessionToken();
    if (isStale()) return { kind: 'stale' };
  }
  if (!token) return { kind: 'no_token' };
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(path, {
    ...init,
    signal: createRequestTimeoutSignal(path, init, 20_000),
    headers,
  });
  return { kind: 'response', response };
}

async function recoverExpiredSession(message: string): Promise<void> {
  const expiredUserId = getCurrentClerkUser()?.id ?? null;
  if (expiredUserId) {
    lastUserId = null;
    try {
      await signOut({ stayOnPage: true });
    } catch {
      // Show sign-in view even if signOut reports already signed out.
    }
  }
  const current = getCurrentClerkUser();
  if (current && current.id !== expiredUserId) return;
  showSignInView(message);
}

function buildContextPath(opts: { fresh?: boolean } = {}): string {
  const params = new URLSearchParams();
  if (opts.fresh) params.set('fresh', '1');
  const nonce = captureIncomingNonce();
  if (nonce) params.set('nonce', nonce);
  const surface = getSurfaceFromQuery();
  if (surface) params.set('utm_content', surface);
  const query = params.toString();
  return query ? `/api/internal/mcp-upgrade-context?${query}` : '/api/internal/mcp-upgrade-context';
}

function showSignInView(message: string | null): void {
  stopPollTimer();
  stopCooldownTimer();
  const isCheckoutReturn = isCheckoutSuccessReturn();
  setText(
    'signInTitle',
    isCheckoutReturn
      ? 'Sign in to confirm your Pro activation'
      : 'Sign in to view your MCP upgrade',
  );
  setText(
    'signInSubtitle',
    isCheckoutReturn
      ? 'Sign in with the World Monitor account you used for checkout to verify your Pro activation.'
      : 'Sign in with the World Monitor account connected to your MCP client to view your eligible Pro plan options and activate instant access.',
  );
  showOnly('signInView');
  const msgEl = $('signInMessage');
  msgEl.textContent = message ?? '';
  msgEl.hidden = !message;
}

function promptSignIn(): void {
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
  openSignIn();
}

function showErrorView(title: string, body: string): void {
  stopPollTimer();
  stopCooldownTimer();
  setText('errorTitle', title);
  setText('errorBody', body);
  showOnly('errorView');
}

function renderEligibleView(payload: Extract<UpgradeContextPayload, { status: 'eligible' }>): void {
  stopPollTimer();
  const { offer } = payload;
  const periodSuffix = offer.billingPeriod === 'annual' ? '/yr' : '/mo';
  setText('offerTitle', `Upgrade to ${offer.displayName}`);
  setText('offerPrice', `$${offer.priceFormatted}`);
  setText('offerPeriod', periodSuffix);

  const standardEl = $('offerStandardPrice');
  const savingsEl = $('offerSavings');
  if (
    typeof offer.standardPriceFormatted === 'string'
    && offer.standardPriceFormatted.length > 0
    && typeof offer.savingsPercent === 'number'
    && offer.savingsPercent > 0
  ) {
    standardEl.textContent = `$${offer.standardPriceFormatted}${periodSuffix}`;
    standardEl.hidden = false;
    savingsEl.textContent = `Save ${offer.savingsPercent}%`;
    savingsEl.hidden = false;
  } else {
    standardEl.textContent = '';
    standardEl.hidden = true;
    savingsEl.textContent = '';
    savingsEl.hidden = true;
  }

  if (payload.clientName) {
    setText(
      'offerCaption',
      `Exclusive MCP rate for ${payload.clientName}. Activates immediately on your account — cancel anytime.`,
    );
  } else {
    setText(
      'offerCaption',
      'Exclusive MCP rate for accounts connected through a supported MCP client. Cancel anytime.',
    );
  }
  const btn = $('checkoutBtn') as HTMLButtonElement;
  btn.textContent = `Upgrade to Pro ($${offer.priceFormatted}${periodSuffix})`;
  btn.disabled = false;
  $('checkoutError').hidden = true;
  showOnly('eligibleView');
}

function renderActiveView(
  payload: Extract<UpgradeContextPayload, { status: 'already_active' }>,
  opts: {
    fromCheckoutReturn: boolean;
    hadStoredNonce: boolean;
    unmatchedCheckoutAccount?: boolean;
    unattributedCheckoutReturn?: boolean;
  },
): void {
  stopPollTimer();
  if (!opts.unmatchedCheckoutAccount) {
    clearStoredNonce();
  }
  setText(
    'activeTitle',
    opts.fromCheckoutReturn
      ? 'WorldMonitor Pro is unlocked'
      : opts.unattributedCheckoutReturn
        ? 'WorldMonitor Pro is active'
        : 'Your account already has paid access',
  );
  setText(
    'activeBody',
    opts.fromCheckoutReturn
      ? 'Your upgrade is confirmed. Return to your MCP client and retry your request — no reconnect or re-authorization is needed.'
      : opts.unmatchedCheckoutAccount
        ? 'This account already has an active paid plan. If you completed checkout under a different account, click Switch account below to check activation on that account.'
        : opts.unattributedCheckoutReturn
          ? 'Your paid access is active. Return to your MCP client and retry your request — no reconnect or re-authorization is needed.'
          : 'This account already has an active paid plan with MCP access. No additional subscription is needed.',
  );

  const finishBtn = $('finishConnectBtn') as HTMLAnchorElement;
  const expiredNotice = $('nonceExpiredNotice');
  if (payload.nonceLive && isSafeGrantReturnUrl(payload.nonceReturnUrl)) {
    finishBtn.href = payload.nonceReturnUrl;
    finishBtn.textContent = payload.clientName
      ? `Finish connecting ${payload.clientName} →`
      : 'Finish connecting your MCP client →';
    finishBtn.hidden = false;
    expiredNotice.hidden = true;
  } else {
    finishBtn.hidden = true;
    expiredNotice.hidden = !opts.hadStoredNonce || Boolean(opts.unmatchedCheckoutAccount);
  }
  showOnly('activeView');
}

function renderIneligibleView(
  title: string,
  body: string,
  primary: { label: string; href: string },
  secondary?: { label: string; href: string },
): void {
  stopPollTimer();
  setText('ineligibleTitle', title);
  setText('ineligibleBody', body);
  const primaryEl = $('ineligiblePrimaryLink') as HTMLAnchorElement;
  primaryEl.textContent = primary.label;
  primaryEl.href = primary.href;
  const secondaryEl = $('ineligibleSecondaryLink') as HTMLAnchorElement;
  if (secondary) {
    secondaryEl.textContent = secondary.label;
    secondaryEl.href = secondary.href;
    secondaryEl.hidden = false;
  } else {
    secondaryEl.hidden = true;
  }
  showOnly('ineligibleView');
}

function applyContextVerdict(
  payload: UpgradeContextPayload,
  opts: { fromCheckoutReturn: boolean; hadStoredNonce: boolean },
): void {
  switch (payload.status) {
    case 'eligible':
      renderEligibleView(payload);
      return;
    case 'already_active':
      renderActiveView(payload, opts);
      return;
    case 'payment_failed':
      renderIneligibleView(
        'Update your payment method',
        'Paid access on this account is paused after a failed renewal payment. Update your payment method in the billing portal to restore access; a new checkout is blocked until then.',
        { label: 'Open Billing Portal', href: payload.billingPortalUrl },
        { label: 'Open WorldMonitor Dashboard', href: 'https://www.worldmonitor.app/dashboard' },
      );
      return;
    case 'ineligible_chatgpt':
      renderIneligibleView(
        'Manage your account on WorldMonitor',
        'This upgrade link is not available for ChatGPT connections.',
        { label: 'Open WorldMonitor Dashboard', href: 'https://www.worldmonitor.app/dashboard' },
      );
      return;
    case 'ineligible_no_mcp_connection':
      renderIneligibleView(
        'Connect an MCP client first',
        'This upgrade route is only available for accounts connected through a supported MCP client (such as Claude, Codex, or Cursor). Connect your MCP client first, or view public plans on our pricing page.',
        { label: 'Connect an MCP client', href: 'https://www.worldmonitor.app/docs/mcp-quickstart' },
        { label: 'View public plans', href: 'https://www.worldmonitor.app/pro' },
      );
      return;
    case 'ineligible_billing_state':
      renderIneligibleView(
        'Manage your existing plan',
        'This account cannot start a new MCP checkout in its current billing state. Manage your subscription from the billing portal.',
        { label: 'Open Billing Portal', href: payload.billingPortalUrl },
        { label: 'Open WorldMonitor Dashboard', href: 'https://www.worldmonitor.app/dashboard' },
      );
      return;
    case 'billing_verification':
      showErrorView(
        'Verifying billing status',
        'Your account billing status is being verified right now. Please try again in a few seconds.',
      );
      return;
    case 'service_unavailable':
    default:
      showErrorView(
        'Temporarily unavailable',
        'Could not verify your MCP account right now. Please try again in a moment.',
      );
  }
}

async function pollPostPaymentActivation(generation: number): Promise<void> {
  stopPollTimer();
  const expectedUserId = getCurrentClerkUser()?.id ?? null;
  const isStale = (): boolean => generation !== activeGeneration || (getCurrentClerkUser()?.id ?? null) !== expectedUserId;
  const hadStoredNonce = getStoredNonce() !== null;
  const deadline = Date.now() + POLL_DEADLINE_MS;
  let sawPendingPoll = false;
  showOnly('pollingView');

  const tick = async (): Promise<void> => {
    if (isStale()) return;
    let nextDelayMs = POLL_INTERVAL_MS;
    try {
      const fetched = await fetchWithSessionToken(buildContextPath({ fresh: true }), {}, isStale);
      if (isStale() || fetched.kind === 'stale') return;
      if (fetched.kind === 'no_token') {
        if (!getCurrentClerkUser()) {
          showSignInView('Your session expired. Sign in to check your activation status.');
          return;
        }
        sawPendingPoll = true;
      } else {
        const res = fetched.response;
        if (res.status === 401) {
          await recoverExpiredSession('Your session expired. Sign in to check your activation status.');
          return;
        }
        if (res.status === 429) {
          sawPendingPoll = true;
          nextDelayMs = parseRetryAfterSeconds(res, 4) * 1_000;
        } else if (res.ok) {
          const payload = (await res.json()) as UpgradeContextPayload;
          if (isStale()) return;
          if (payload.status === 'already_active') {
            const checkoutUserId = getStoredCheckoutUserId();
            const explicitMismatch = checkoutUserId !== null
              && (expectedUserId === null || checkoutUserId !== expectedUserId);
            const confirmedUpgrade = !explicitMismatch && (checkoutUserId !== null || sawPendingPoll);
            if (checkoutUserId !== null && !explicitMismatch) {
              clearStoredCheckoutUserId();
            }
            renderActiveView(payload, {
              fromCheckoutReturn: confirmedUpgrade,
              hadStoredNonce,
              unmatchedCheckoutAccount: explicitMismatch,
              unattributedCheckoutReturn: !explicitMismatch && !confirmedUpgrade,
            });
            return;
          }
          if (payload.status === 'payment_failed' || payload.status === 'ineligible_billing_state') {
            const checkoutUserId = getStoredCheckoutUserId();
            if (checkoutUserId !== null && expectedUserId !== null && checkoutUserId === expectedUserId) {
              clearStoredCheckoutUserId();
            }
            applyContextVerdict(payload, { fromCheckoutReturn: true, hadStoredNonce });
            return;
          }
          sawPendingPoll = true;
        } else {
          sawPendingPoll = true;
        }
      }
      // Transient 503, missing token while hydrating, or still-free while webhook settles: keep polling until deadline.
    } catch {
      sawPendingPoll = true;
      // Transient network error during post-payment polling: keep polling until deadline.
    }

    if (isStale()) return;
    if (Date.now() + nextDelayMs > deadline) {
      showOnly('timeoutView');
      return;
    }
    pollTimer = window.setTimeout(() => { void tick(); }, nextDelayMs);
  };

  await tick();
}

async function loadUpgradeContext(generation: number, opts: { fresh?: boolean } = {}): Promise<void> {
  const expectedUserId = getCurrentClerkUser()?.id ?? null;
  const isStale = (): boolean => generation !== activeGeneration || (getCurrentClerkUser()?.id ?? null) !== expectedUserId;
  const hadStoredNonce = getStoredNonce() !== null;
  setText('loadingText', 'Checking your MCP account…');
  showOnly('loadingView');
  try {
    const fetched = await fetchWithSessionToken(buildContextPath(opts), {}, isStale);
    if (isStale() || fetched.kind === 'stale') return;
    if (fetched.kind === 'no_token') {
      if (getCurrentClerkUser()) {
        showErrorView(
          'Session verification failed',
          'Could not verify your sign-in session right now. Try again or switch accounts.',
        );
      } else {
        showSignInView('Sign in with your World Monitor account to continue.');
      }
      return;
    }
    const res = fetched.response;
    if (res.status === 401) {
      await recoverExpiredSession('Sign in with your World Monitor account to continue.');
      return;
    }
    if (res.status === 429) {
      const wait = parseRetryAfterSeconds(res, 10);
      showErrorView('Too many requests', `Please wait ${wait} seconds and try again.`);
      return;
    }
    const payload = (await res.json().catch(() => null)) as UpgradeContextPayload | null;
    if (isStale()) return;
    if (!payload || typeof payload.status !== 'string') {
      showErrorView('Temporarily unavailable', 'Received an unexpected response. Please try again.');
      return;
    }
    applyContextVerdict(payload, { fromCheckoutReturn: false, hadStoredNonce });
  } catch {
    if (isStale()) return;
    showErrorView('Connection error', 'Could not reach WorldMonitor right now. Check your connection and try again.');
  }
}

function showCheckoutAlert(message: string, portalLink?: string): void {
  const el = $('checkoutError');
  el.textContent = '';
  el.append(document.createTextNode(message));
  if (portalLink && isSafeHttpsUrl(portalLink)) {
    el.append(document.createTextNode(' '));
    const link = document.createElement('a');
    link.href = portalLink;
    link.textContent = 'Open Billing Portal';
    el.append(link);
  }
  el.hidden = false;
}

function startCheckoutCooldown(seconds: number, defaultLabel: string, generation: number): void {
  stopCooldownTimer();
  const btn = $('checkoutBtn') as HTMLButtonElement;
  if (seconds <= 10) {
    let remaining = seconds;
    btn.disabled = true;
    const step = (): void => {
      if (generation !== activeGeneration) return;
      if (remaining <= 0) {
        btn.disabled = false;
        btn.textContent = defaultLabel;
        return;
      }
      btn.textContent = `Retry in ${remaining}s…`;
      remaining -= 1;
      checkoutCooldownTimer = window.setTimeout(step, 1_000);
    };
    step();
    return;
  }
  btn.disabled = false;
  btn.textContent = defaultLabel;
}

async function startCheckout(): Promise<void> {
  if (checkoutInFlight) return;
  const generation = activeGeneration;
  const expectedUserId = getCurrentClerkUser()?.id ?? null;
  const isStale = (): boolean => generation !== activeGeneration || (getCurrentClerkUser()?.id ?? null) !== expectedUserId;
  const btn = $('checkoutBtn') as HTMLButtonElement;
  const defaultLabel = btn.textContent || 'Continue to checkout';
  checkoutInFlight = true;
  stopCooldownTimer();
  $('checkoutError').hidden = true;
  btn.disabled = true;
  btn.textContent = 'Starting checkout…';

  if (!currentIdempotencyKey) {
    currentIdempotencyKey = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  try {
    const nonce = getStoredNonce();
    const surface = getSurfaceFromQuery();
    const bodyPayload: { nonce?: string; surface?: string } = {};
    if (nonce) bodyPayload.nonce = nonce;
    if (surface) bodyPayload.surface = surface;
    const checkoutPath = surface
      ? `/api/internal/mcp-upgrade-checkout?utm_content=${encodeURIComponent(surface)}`
      : '/api/internal/mcp-upgrade-checkout';
    const fetched = await fetchWithSessionToken(checkoutPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': currentIdempotencyKey,
      },
      body: JSON.stringify(bodyPayload),
    }, isStale);

    if (isStale() || fetched.kind === 'stale') return;

    if (fetched.kind === 'no_token') {
      if (getCurrentClerkUser()) {
        showCheckoutAlert('Could not verify your sign-in session. Please try again or switch accounts.');
        btn.disabled = false;
        btn.textContent = defaultLabel;
      } else {
        showSignInView('Your session expired. Sign in again to start checkout.');
      }
      return;
    }

    const res = fetched.response;
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (isStale()) return;

    if (res.ok && isSafeHttpsUrl(data.checkout_url)) {
      if (expectedUserId) setStoredCheckoutUserId(expectedUserId);
      window.location.assign(data.checkout_url);
      return;
    }

    const code = typeof data.error === 'string' ? data.error : '';
    const isIdempotencyInFlight = res.status === 409 && code === 'idempotency_conflict';

    // Rotate idempotency key only on definitive client/business rejections (4xx).
    // Keep the key intact on 409 idempotency_conflict (original request still
    // processing) and 5xx / uncertain outcomes so retries recover the first
    // checkout session instead of consuming another attempt.
    if (res.status >= 400 && res.status < 500 && !isIdempotencyInFlight) {
      currentIdempotencyKey = null;
    }

    if (res.status === 401) {
      await recoverExpiredSession('Your session expired. Sign in again to start checkout.');
      return;
    }
    if (res.status === 429) {
      const wait = parseRetryAfterSeconds(res, 10);
      showCheckoutAlert(`Checkout is temporarily rate limited. Please wait ${wait} seconds and try again.`);
      startCheckoutCooldown(wait, defaultLabel, generation);
      return;
    }
    if (res.status === 409) {
      if (isIdempotencyInFlight) {
        const wait = parseRetryAfterSeconds(res, 2);
        showCheckoutAlert('Your checkout request is still being finalized. Please wait a moment and try again.');
        startCheckoutCooldown(wait, defaultLabel, generation);
        return;
      }
      if (code === 'PAYMENT_FAILED') {
        const portal = typeof data.billingPortalUrl === 'string'
          ? data.billingPortalUrl
          : 'https://www.worldmonitor.app/dashboard?billing=portal';
        showCheckoutAlert('Paid access is paused after a failed renewal payment.', portal);
      } else if (code === 'ACTIVE_SUBSCRIPTION_EXISTS') {
        const hasPortal = data.hasBillingPortal !== false;
        showCheckoutAlert(
          hasPortal
            ? 'This account already has active paid access. Manage or change your plan in the billing portal.'
            : 'This account already has active paid access without a self-serve billing portal subscription. Contact support or your team administrator to change plans.',
          hasPortal ? 'https://www.worldmonitor.app/dashboard?billing=portal' : undefined,
        );
      } else if (code === 'PAYMENT_IN_PROGRESS') {
        showCheckoutAlert('A payment is already in progress for this account. Finish it in your browser or try again after 15 minutes.');
      } else if (code === 'ACCOUNT_DELETION_IN_PROGRESS') {
        showCheckoutAlert('This account is scheduled for deletion and cannot start a new checkout.');
      } else {
        showCheckoutAlert(typeof data.message === 'string' ? data.message : 'Checkout cannot be started for this account.');
      }
      btn.disabled = false;
      btn.textContent = defaultLabel;
      return;
    }
    if (res.status === 403) {
      checkoutInFlight = false;
      void loadUpgradeContext(++activeGeneration);
      return;
    }

    showCheckoutAlert(
      typeof data.message === 'string'
        ? data.message
        : 'Checkout service is temporarily unavailable. Please try again in a moment.',
    );
    btn.disabled = false;
    btn.textContent = defaultLabel;
  } catch {
    if (isStale()) return;
    // Keep currentIdempotencyKey across network/timeout failures so retrying
    // recovers an already-created checkout session instead of spending another attempt.
    showCheckoutAlert('Network error while starting checkout. Please check your connection and try again.');
    btn.disabled = false;
    btn.textContent = defaultLabel;
  } finally {
    if (generation === activeGeneration) {
      checkoutInFlight = false;
    }
  }
}

let lastUserId: string | null = null;

async function reactToAuth(): Promise<void> {
  const user = getCurrentClerkUser();
  if (!user) {
    lastUserId = null;
    currentIdempotencyKey = null;
    checkoutInFlight = false;
    activeGeneration += 1;
    syncAccountEmails('');
    showSignInView(null);
    return;
  }

  stopSignInWatch();
  syncAccountEmails(user.email || user.id);

  if (user.id === lastUserId) return;
  lastUserId = user.id;
  currentIdempotencyKey = null;
  checkoutInFlight = false;
  const generation = ++activeGeneration;

  if (isCheckoutSuccessReturn()) {
    await pollPostPaymentActivation(generation);
  } else {
    await loadUpgradeContext(generation);
  }
}

async function handleSwitchAccount(): Promise<void> {
  clearStoredNonce();
  currentIdempotencyKey = null;
  checkoutInFlight = false;
  lastUserId = null;
  activeGeneration += 1;
  stopPollTimer();
  stopCooldownTimer();
  try {
    await signOut({ stayOnPage: true });
  } catch {
    // Proceed to sign-in prompt even if signOut reports already signed out.
  }
  promptSignIn();
}

async function boot(): Promise<void> {
  captureIncomingNonce();
  $('checkoutConsentSlot').replaceChildren(
    createCheckoutConsentElement('https://www.worldmonitor.app'),
  );

  $('signInBtn').addEventListener('click', () => { promptSignIn(); });
  $('checkoutBtn').addEventListener('click', () => { void startCheckout(); });
  $('retryBtn').addEventListener('click', () => {
    const generation = ++activeGeneration;
    if (isCheckoutSuccessReturn()) void pollPostPaymentActivation(generation);
    else void loadUpgradeContext(generation);
  });
  $('recheckStatusBtn').addEventListener('click', () => {
    void pollPostPaymentActivation(++activeGeneration);
  });
  document.querySelectorAll<HTMLButtonElement>('[data-switch-account]').forEach((btn) => {
    btn.addEventListener('click', () => { void handleSwitchAccount(); });
  });

  // A failed load keeps this listener queued for the next in-page sign-in.
  subscribeClerk(() => { void reactToAuth(); });
  try {
    await initClerk();
  } catch {
    showErrorView('Sign-in unavailable', 'Could not load authentication. Refresh the page and try again.');
    return;
  }

  await reactToAuth();
}

void boot();
