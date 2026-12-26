import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

const BASE_URL = 'https://worldmonitor.app/dashboard';

interface MutableLocation {
  href: string;
  pathname: string;
  search: string;
  hash: string;
}

interface MutableHistory {
  replaceState: (state: unknown, unused: string, url?: string | URL | null) => void;
}

class MemoryStorage {
  private readonly store = new Map<string, string>();

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }
}

const LAST_CHECKOUT_ATTEMPT_KEY = 'wm-last-checkout-attempt';

let _loc: MutableLocation;
let _history: MutableHistory;
let _sessionStorage: MemoryStorage;
let _localStorage: MemoryStorage;

function setUrl(href: string): void {
  const url = new URL(href);
  _loc.href = url.toString();
  _loc.pathname = url.pathname;
  _loc.search = url.search;
  _loc.hash = url.hash;
}

before(() => {
  _loc = { href: BASE_URL, pathname: '/', search: '', hash: '' };
  _sessionStorage = new MemoryStorage();
  _localStorage = new MemoryStorage();
  _history = {
    replaceState: (_state, _unused, url) => {
      if (url !== undefined && url !== null) setUrl(new URL(String(url), _loc.href).toString());
    },
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { location: _loc, history: _history },
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: _sessionStorage,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: _localStorage,
  });
});

after(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).window;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).sessionStorage;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).localStorage;
});

beforeEach(() => {
  setUrl(BASE_URL);
  _sessionStorage.clear();
  _localStorage.clear();
});

const { handleCheckoutReturn, resolveCheckoutReturnRouting } = await import('../src/services/checkout-return.ts');

describe('resolveCheckoutReturnRouting', () => {
  it('keeps desktop acknowledgements account-agnostic (kind: desktop)', () => {
    // desktop → not account (waitForEntitlement:false, accountAgnostic:true).
    assert.deepEqual(
      resolveCheckoutReturnRouting({ kind: 'success', source: 'desktop' }, true),
      { kind: 'desktop' },
    );
  });

  it('routes a non-desktop URL success to account checkout', () => {
    assert.deepEqual(resolveCheckoutReturnRouting({ kind: 'success', trigger: 'provider-status' }, false), { kind: 'account' });
  });

  it('accepts an overlay flag only when the URL had no checkout outcome', () => {
    assert.deepEqual(resolveCheckoutReturnRouting({ kind: 'none' }, true), { kind: 'overlay' });
    assert.deepEqual(resolveCheckoutReturnRouting({ kind: 'none' }, false), { kind: 'none' });
  });

  it('lets a failed URL result beat a stale overlay flag (kind: none, never overlay)', () => {
    assert.deepEqual(
      resolveCheckoutReturnRouting({ kind: 'failed', rawStatus: 'cancelled' }, true),
      { kind: 'none' },
    );
  });
});

describe('handleCheckoutReturn', () => {
  it('returns { kind: "none" } when no checkout params present', () => {
    setUrl(`${BASE_URL}?foo=bar`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
    assert.equal(_loc.href, `${BASE_URL}?foo=bar`, 'URL is not modified when no checkout params');
  });

  it('returns { kind: "success" } for status=active', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=active`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', trigger: 'provider-status' });
  });

  it('returns { kind: "success" } for status=succeeded', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=succeeded`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', trigger: 'provider-status' });
  });

  it('returns { kind: "failed" } for status=failed with raw status preserved', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=failed`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'failed' });
  });

  it('returns { kind: "failed" } for status=declined', () => {
    setUrl(`${BASE_URL}?payment_id=pay_X&status=declined`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'declined' });
  });

  it('returns { kind: "failed" } for status=cancelled', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=cancelled`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'cancelled' });
  });

  for (const status of ['pending', 'processing', 'requires_customer_action']) {
    it(`returns { kind: "pending" } for status=${status}, which is neither paid nor declined`, () => {
      setUrl(`${BASE_URL}?subscription_id=sub_X&status=${status}`);
      assert.deepEqual(handleCheckoutReturn(), { kind: 'pending' });
      assert.equal(_loc.href, BASE_URL, 'checkout params are removed');
    });
  }

  it('does not promote a pending payment to success through a marker or overlay flag', () => {
    setUrl(`${BASE_URL}?payment_id=pay_X&status=pending&wm_checkout=success`);
    const result = handleCheckoutReturn();
    assert.deepEqual(result, { kind: 'pending' });
    assert.deepEqual(resolveCheckoutReturnRouting(result, true), { kind: 'none' });
  });

  it('ignores a pending status without a Dodo ID', () => {
    setUrl(`${BASE_URL}?status=pending`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
  });

  it('treats unknown status as failed (prefer surfacing over silent success)', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=bogus_new_value`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'bogus_new_value' });
  });

  it('returns { kind: "none" } when checkout params present but status missing', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
  });

  it('cleans checkout params from URL on success', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=active&foo=bar`);
    handleCheckoutReturn();
    assert.equal(_loc.href, `${BASE_URL}?foo=bar`);
  });

  it('cleans checkout params from URL on failure too', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=failed&foo=bar`);
    handleCheckoutReturn();
    assert.equal(_loc.href, `${BASE_URL}?foo=bar`);
  });

  it('strips email and license_key alongside status params', () => {
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=active&email=u@x&license_key=k`);
    handleCheckoutReturn();
    assert.equal(_loc.href, BASE_URL);
  });
});

describe('handleCheckoutReturn — /pro overlay-success marker (?wm_checkout=)', () => {
  it('returns { kind: "success" } for ?wm_checkout=success alone (no Dodo params)', () => {
    setUrl(`${BASE_URL}?wm_checkout=success`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', trigger: 'success-marker' });
  });

  it('cleans the wm_checkout param from URL after handling', () => {
    setUrl(`${BASE_URL}?wm_checkout=success&foo=bar`);
    handleCheckoutReturn();
    assert.equal(_loc.href, `${BASE_URL}?foo=bar`);
  });

  it('ignores unknown wm_checkout values without triggering success', () => {
    setUrl(`${BASE_URL}?wm_checkout=weird_new_value`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
    // URL still cleans defensively — we don't want a garbage marker
    // lingering visible.
    assert.equal(_loc.href, BASE_URL);
  });

  it('Dodo success status wins over wm_checkout marker when both present', () => {
    // Defensive: if both signals arrive together (unlikely but possible
    // via a manually-constructed URL), the Dodo status carries the
    // richer information and should be honored.
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=active&wm_checkout=success`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', trigger: 'provider-status' });
  });

  it('Dodo success status wins over the dashboard return marker used by 3DS redirects', () => {
    _sessionStorage.setItem(LAST_CHECKOUT_ATTEMPT_KEY, JSON.stringify({
      productId: 'api', startedAt: Date.now(), buyerKey: 'buyer', returnId: 'matched',
    }));
    setUrl(`${BASE_URL}?wm_checkout=return&wm_checkout_attempt=matched&subscription_id=sub_X&status=active`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', trigger: 'provider-status' });
    assert.equal(_loc.href, BASE_URL);
  });

  it('Dodo failure status wins over the dashboard return marker used by 3DS redirects', () => {
    setUrl(`${BASE_URL}?wm_checkout=return&payment_id=pay_X&status=failed`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'failed' });
    assert.equal(_loc.href, BASE_URL);
  });

  it('does not use an unrelated paid plan for a hosted success with lost context', () => {
    setUrl(`${BASE_URL}?wm_checkout=return&subscription_id=sub_X&status=active`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'pending', unmatchedAttempt: true });
  });

  it('keeps a decline visible when the saved retry belongs to another attempt', () => {
    setUrl(`${BASE_URL}?wm_checkout=return&wm_checkout_attempt=older&payment_id=p&status=declined`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'declined', unmatchedAttempt: true });
  });

  it('uses the hosted return when it matches the saved checkout attempt', () => {
    _sessionStorage.setItem(
      LAST_CHECKOUT_ATTEMPT_KEY,
      JSON.stringify({ productId: 'prod_monthly', startedAt: Date.now(), buyerKey: 'buyer', returnId: 'latest' }),
    );
    setUrl(`${BASE_URL}?wm_checkout=return&wm_checkout_attempt=latest`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', trigger: 'saved-attempt' });
    assert.equal(_loc.href, BASE_URL);
  });

  for (const params of ['', '&wm_checkout_attempt=older', '&wm_checkout_attempt=latest&wm_checkout_attempt=older']) {
    it(`does not confirm a different or ambiguous checkout (${params || 'missing ID'})`, () => {
      const saved = JSON.stringify({ productId: 'api', startedAt: Date.now(), buyerKey: 'buyer', returnId: 'latest' });
      _sessionStorage.setItem(LAST_CHECKOUT_ATTEMPT_KEY, saved);
      setUrl(`${BASE_URL}?wm_checkout=return&payment_id=p&status=succeeded${params}`);
      const result = handleCheckoutReturn();
      assert.deepEqual(result, { kind: 'pending', unmatchedAttempt: true });
      assert.deepEqual(resolveCheckoutReturnRouting(result, true), { kind: 'none' });
      assert.equal(_sessionStorage.getItem(LAST_CHECKOUT_ATTEMPT_KEY), saved);
      assert.equal(_localStorage.getItem('wm-entitlement-hint'), null);
      assert.equal(_loc.href, BASE_URL);
    });
  }

  it('strips wm_checkout=return alone without a saved attempt but does not trigger success', () => {
    setUrl(`${BASE_URL}?wm_checkout=return`);
    const result = handleCheckoutReturn();
    assert.deepEqual(result, { kind: 'pending', missingAttempt: true });
    assert.deepEqual(resolveCheckoutReturnRouting(result, false), { kind: 'none' });
    assert.deepEqual(resolveCheckoutReturnRouting(result, true), { kind: 'overlay' });
    assert.equal(_loc.href, BASE_URL);
  });

  it('acknowledges a desktop return without requiring browser session storage', () => {
    setUrl(`${BASE_URL}?wm_checkout=return&wm_src=desktop`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', source: 'desktop' });
    assert.equal(_loc.href, BASE_URL);
    assert.equal(
      _localStorage.getItem('wm-entitlement-hint'),
      null,
      'an account-agnostic desktop return must not seed the browser entitlement hint',
    );
  });

  it('keeps the desktop source and hint policy when Dodo includes a success ID', () => {
    setUrl(`${BASE_URL}?wm_checkout=return&wm_src=desktop&subscription_id=sub_X&status=active`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'success', source: 'desktop' });
    assert.equal(_loc.href, BASE_URL);
    assert.equal(_localStorage.getItem('wm-entitlement-hint'), null);
  });

  it('cleans an unknown return source without acknowledging it', () => {
    setUrl(`${BASE_URL}?wm_checkout=return&wm_src=mobile`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
    assert.equal(_loc.href, BASE_URL);
  });

  it('preserves Dodo cancellation over the desktop acknowledgement marker', () => {
    setUrl(`${BASE_URL}?wm_checkout=return&wm_src=desktop&payment_id=pay_X&status=cancelled`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'cancelled' });
    assert.equal(_loc.href, BASE_URL);
  });

  it('does not honor status with wm_checkout=return unless Dodo IDs are present', () => {
    _sessionStorage.setItem(
      LAST_CHECKOUT_ATTEMPT_KEY,
      JSON.stringify({ productId: 'prod_monthly', startedAt: Date.now() }),
    );
    setUrl(`${BASE_URL}?wm_checkout=return&status=active`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
    assert.equal(_loc.href, BASE_URL);
  });

  it('does not treat Dodo IDs without status as success via wm_checkout=return', () => {
    _sessionStorage.setItem(
      LAST_CHECKOUT_ATTEMPT_KEY,
      JSON.stringify({ productId: 'prod_monthly', startedAt: Date.now() }),
    );
    setUrl(`${BASE_URL}?wm_checkout=return&subscription_id=sub_X`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
    assert.equal(_loc.href, BASE_URL);
  });

  it('Dodo failure status wins over wm_checkout=success (surface actual failure)', () => {
    // If Dodo says failed but the URL also carries our success marker,
    // prefer the failure so the user isn't falsely congratulated.
    setUrl(`${BASE_URL}?subscription_id=sub_X&status=failed&wm_checkout=success`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'failed', rawStatus: 'failed' });
  });

  it('a second call after cleanup returns kind:"none" (no repeat trigger)', () => {
    setUrl(`${BASE_URL}?wm_checkout=success`);
    assert.equal(handleCheckoutReturn().kind, 'success');
    // URL is now clean; the next call must NOT re-fire the success path.
    assert.equal(handleCheckoutReturn().kind, 'none');
  });

  it('rejects ?status=active without Dodo IDs — cannot spoof success via wm_checkout presence', () => {
    // Regression guard: before the priority-order tightening, any URL
    // with a wm_checkout value would unlock Dodo-status evaluation even
    // without subscription_id/payment_id, meaning an attacker could
    // craft `?status=active&wm_checkout=x` to fire a success banner.
    // Now the Dodo status is only honored when Dodo IDs are present.
    setUrl(`${BASE_URL}?status=active&wm_checkout=garbage`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
  });

  it('rejects ?status=failed without Dodo IDs (symmetric with success guard)', () => {
    setUrl(`${BASE_URL}?status=failed&wm_checkout=garbage`);
    assert.deepEqual(handleCheckoutReturn(), { kind: 'none' });
  });
});
