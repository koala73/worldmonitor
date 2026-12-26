import assert from 'node:assert/strict';
import { deriveActivationAccountKey } from '../shared/activation-account-key';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

import { createEntitlementReloadController } from '@/services/entitlement-reload-controller';

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

class BlockedStorage {
  getItem(): string | null {
    throw new DOMException('storage blocked', 'SecurityError');
  }

  setItem(): void {
    throw new DOMException('storage blocked', 'SecurityError');
  }
}

class ExistingGuardWithTransientReadFailureStorage {
  reads = 0;
  writes = 0;

  getItem(): string | null {
    this.reads += 1;
    if (this.reads === 1) {
      throw new DOMException('transient storage read failure', 'UnknownError');
    }
    return '1';
  }

  setItem(): void {
    this.writes += 1;
    throw new Error('an existing guard must never be rewritten');
  }
}

class DroppedWriteStorage {
  getItem(): string | null {
    return null;
  }

  setItem(): void {
    // Some storage shims accept writes without actually persisting them.
  }
}

describe('entitlement reload controller', () => {
  it('reproduces daypesta cadence without a page reload loop', () => {
    const storage = new MemoryStorage();
    let reloads = 0;
    let gatingPasses = 0;
    const order: string[] = [];
    const options = {
      storage,
      reload: () => {
        order.push('reload');
        reloads += 1;
      },
      onSnapshot: () => {
        order.push('gating');
        gatingPasses += 1;
      },
    };

    // First page boot: the authenticated snapshot changes free → Pro.
    const firstBoot = createEntitlementReloadController(options);
    firstBoot.handleSnapshot(false, 'daypesta');
    firstBoot.handleSnapshot(true, 'daypesta');
    assert.equal(reloads, 1);
    assert.deepEqual(order.slice(-2), ['gating', 'reload']);

    // New JS realm after that navigation. The customer's recording shows
    // this free/Pro sequence recurring roughly every half-second. The
    // persisted one-shot guard must stop every later navigation while
    // gating still follows every snapshot in place.
    const secondBoot = createEntitlementReloadController(options);
    for (const entitled of [false, true, false, true, false, true]) {
      secondBoot.handleSnapshot(entitled, 'daypesta');
    }

    assert.equal(reloads, 1, 'an activation episode may navigate only once across page boots');
    assert.equal(gatingPasses, 8, 'suppressed navigations must still update panel gating');
  });

  it('allows the seeded checkout-return activation to navigate once', () => {
    const storage = new MemoryStorage();
    let reloads = 0;
    const options = {
      storage,
      reload: () => { reloads += 1; },
    };

    const checkoutBoot = createEntitlementReloadController({
      ...options,
      returnedFromCheckout: true,
    });
    checkoutBoot.handleSnapshot(true, 'daypesta');

    const nextBoot = createEntitlementReloadController(options);
    nextBoot.handleSnapshot(false, 'daypesta');
    nextBoot.handleSnapshot(true, 'daypesta');

    assert.equal(reloads, 1);
  });

  it('reloads once when a pending payment settles after an unseeded boot', () => {
    let reloads = 0;
    const controller = createEntitlementReloadController({
      storage: new MemoryStorage(),
      reload: () => { reloads += 1; },
    });

    controller.handleSnapshot(false, 'pending-buyer');
    controller.handleSnapshot(false, 'pending-buyer');
    assert.equal(reloads, 0);
    controller.handleSnapshot(true, 'pending-buyer');
    controller.handleSnapshot(true, 'pending-buyer');

    assert.equal(reloads, 1);
  });

  it('does not let one account suppress another account activation', () => {
    const storage = new MemoryStorage();
    let reloads = 0;
    const options = {
      storage,
      reload: () => { reloads += 1; },
    };

    const firstAccount = createEntitlementReloadController(options);
    firstAccount.handleSnapshot(false, 'daypesta');
    firstAccount.handleSnapshot(true, 'daypesta');

    const secondAccount = createEntitlementReloadController(options);
    secondAccount.handleSnapshot(false, 'another-user');
    secondAccount.handleSnapshot(true, 'another-user');

    const firstAccountAgain = createEntitlementReloadController(options);
    firstAccountAgain.handleSnapshot(false, 'daypesta');
    firstAccountAgain.handleSnapshot(true, 'daypesta');

    assert.equal(reloads, 2);
  });

  it('fails closed to in-place gating when a cross-reload guard cannot persist', () => {
    let reloads = 0;
    let gatingPasses = 0;
    const controller = createEntitlementReloadController({
      storage: new BlockedStorage(),
      reload: () => { reloads += 1; },
      onSnapshot: () => { gatingPasses += 1; },
    });

    controller.handleSnapshot(false, 'daypesta');
    controller.handleSnapshot(true, 'daypesta');

    assert.equal(reloads, 0, 'never navigate when the loop guard cannot survive navigation');
    assert.equal(gatingPasses, 2, 'Pro access must still unlock in place');
  });

  it('fails closed when the first read of an existing guard is unavailable', () => {
    const storage = new ExistingGuardWithTransientReadFailureStorage();
    let reloads = 0;
    let gatingPasses = 0;
    const controller = createEntitlementReloadController({
      storage,
      reload: () => { reloads += 1; },
      onSnapshot: () => { gatingPasses += 1; },
    });

    controller.handleSnapshot(false, 'daypesta');
    controller.handleSnapshot(true, 'daypesta');

    assert.equal(reloads, 0, 'an unavailable guard read must never be retried into a reload');
    assert.equal(storage.reads, 1, 'a failed guard read must end the navigation attempt');
    assert.equal(storage.writes, 0, 'a failed guard read must not rewrite an existing marker');
    assert.equal(gatingPasses, 2, 'Pro access must still unlock in place');
  });

  it('fails closed when a guard write is accepted but not persisted', () => {
    let reloads = 0;
    let gatingPasses = 0;
    const controller = createEntitlementReloadController({
      storage: new DroppedWriteStorage(),
      reload: () => { reloads += 1; },
      onSnapshot: () => { gatingPasses += 1; },
    });

    controller.handleSnapshot(false, 'daypesta');
    controller.handleSnapshot(true, 'daypesta');

    assert.equal(reloads, 0, 'navigation requires a verified persisted guard');
    assert.equal(gatingPasses, 2, 'Pro access must still unlock in place');
  });

  it('fails closed to in-place gating when the activation cannot be account-scoped', () => {
    let reloads = 0;
    let gatingPasses = 0;
    const controller = createEntitlementReloadController({
      storage: new MemoryStorage(),
      reload: () => { reloads += 1; },
      onSnapshot: () => { gatingPasses += 1; },
    });

    controller.handleSnapshot(false, null);
    controller.handleSnapshot(true, null);

    assert.equal(reloads, 0);
    assert.equal(gatingPasses, 2);
  });

  it('never navigates for an already-Pro first snapshot', () => {
    let reloads = 0;
    const controller = createEntitlementReloadController({
      storage: new MemoryStorage(),
      reload: () => { reloads += 1; },
    });

    controller.handleSnapshot(true, 'daypesta');

    assert.equal(reloads, 0);
  });

  it('does not turn an unavailable auth-handoff snapshot into a free state', () => {
    const storage = new MemoryStorage();
    let reloads = 0;
    const existingPro = createEntitlementReloadController({
      storage,
      reload: () => { reloads += 1; },
    });

    existingPro.handleSnapshot(null, 'daypesta');
    existingPro.handleSnapshot(true, 'daypesta');
    assert.equal(reloads, 0, 'an existing Pro first snapshot must not look like a free-to-Pro transition');

    const checkoutReturn = createEntitlementReloadController({
      returnedFromCheckout: true,
      storage,
      reload: () => { reloads += 1; },
    });
    checkoutReturn.handleSnapshot(null, 'another-user');
    checkoutReturn.handleSnapshot(true, 'another-user');
    assert.equal(reloads, 1, 'an unavailable snapshot must preserve the checkout-return activation seed');
  });

  it('does not carry a free transition state into an existing Pro account', () => {
    let reloads = 0;
    const controller = createEntitlementReloadController({
      storage: new MemoryStorage(),
      reload: () => { reloads += 1; },
    });

    controller.handleSnapshot(false, 'free-user');
    controller.handleSnapshot(null, 'daypesta');
    controller.handleSnapshot(true, 'daypesta');

    assert.equal(reloads, 0, 'each account must establish its own first real entitlement snapshot');
  });

  it('reserves a checkout reload for the buyer even when another paid session hydrates first', () => {
    let reloads = 0;
    const controller = createEntitlementReloadController({
      storage: new MemoryStorage(),
      returnedFromCheckout: true,
      checkoutAccountKey: deriveActivationAccountKey('buyer')!,
      purchaseActive: () => true,
      reload: () => { reloads++; },
    });
    assert.equal(controller.handleSnapshot(true, 'other'), false);
    assert.equal(controller.handleSnapshot(true, 'buyer'), true);
    assert.equal(reloads, 1);
  });

  it('preserves the checkout wait until the purchased add-on arrives', () => {
    let apiAccess = false;
    let reloads = 0;
    let gates = 0;
    const controller = createEntitlementReloadController({
      returnedFromCheckout: true,
      purchaseActive: () => apiAccess,
      storage: new MemoryStorage(),
      reload: () => { reloads++; },
      onSnapshot: () => { gates++; },
    });
    controller.handleSnapshot(true, 'buyer');
    controller.handleSnapshot(null, 'buyer');
    controller.handleSnapshot(true, 'buyer');
    assert.equal(reloads, 0);
    apiAccess = true;
    controller.handleSnapshot(true, 'buyer');
    controller.handleSnapshot(true, 'buyer');
    assert.equal(reloads, 1);
    assert.equal(gates, 5);
  });

  it('wires the guarded controller into the live panel entitlement watcher', async () => {
    const panelLayout = await readFile(
      new URL('../src/app/panel-layout.ts', import.meta.url),
      'utf8',
    );

    assert.match(
      panelLayout,
      /createEntitlementReloadController\(\{\s*returnedFromCheckout:\s*returnedFromAccountCheckout,/,
      'checkout-return seeding must flow into the guarded controller',
    );
    assert.match(
      panelLayout,
      /const returnedFromOverlayFlag = consumePostCheckoutFlag\(\)[\s\S]*?resolveCheckoutReturnRouting\(returnResult, returnedFromOverlayFlag\)/,
      'checkout routing must consume the overlay flag through the guarded return classifier',
    );
    assert.match(
      panelLayout,
      /if\s*\(returnedFromAccountCheckout\)\s*\{[\s\S]*?markProActivationPending\([\s\S]*?clearCheckoutAttempt\('success'\)/,
      'desktop acknowledgements must not seed onboarding or clear browser-local state',
    );
    assert.match(
      panelLayout,
      /waitForEntitlement:\s*!returnedFromDesktopBrowser,[\s\S]*?accountAgnostic:\s*returnedFromDesktopBrowser,[\s\S]*?email:\s*returnedFromDesktopBrowser\s*\?\s*null\s*:/,
      'desktop acknowledgements must not wait on or identify an arbitrary browser account',
    );
    assert.match(
      panelLayout,
      /const attempt = loadCheckoutAttempt\(\);[\s\S]*?markProActivationPending\([\s\S]*?clearCheckoutAttempt\('success'\)[\s\S]*?returnTrigger:\s*returnResult\.kind === 'success' \? returnResult\.trigger : 'overlay-flag',\s*hadCheckoutAttempt:\s*attempt !== null,/,
      'the success banner must learn which return signal opened it, read before the attempt is cleared',
    );
    assert.match(
      panelLayout,
      /const entitlementActive =\s*state === null \? null : isEntitlementActive\(state, Date\.now\(\)\)[\s\S]*?this\.ctx\.isDesktopApp[\s\S]*?entitlementActive === true[\s\S]*?loadCheckoutAttempt\(\)[\s\S]*?clearCheckoutAttempt\('success'\)/,
      'the desktop app must retire its own attempt/referral state when entitlement activates',
    );
    assert.match(
      panelLayout,
      /onSnapshot:\s*\(\)\s*=>\s*this\.updatePanelGating\(getAuthState\(\)\)/,
      'every entitlement snapshot must continue to update gating in place',
    );
    assert.match(
      panelLayout,
      /onEntitlementChange\(\(state\) => \{[\s\S]*?const entitlementActive =\s*state === null \? null : isEntitlementActive\(state, Date\.now\(\)\)[\s\S]*?entitlementReloadController\.handleSnapshot\(\s*entitlementActive,\s*getAuthState\(\)\.user\?\.id \?\? null,/,
      'the live watcher must preserve unavailable snapshots and scope the guard to the authenticated account',
    );
  });
});
