import type { AppContext, AppModule } from '@/app/app-context';
import type { ProActivationControllerOptions } from '@/app/pro-activation-controller';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import {
  computePendingMarker,
  deriveActivationAccountKey,
  PENDING_MARKER_KEY,
} from '@/services/pro-activation-pending';
import { safeStorageGet, safeStorageSet } from '@/utils/safe-storage';

/** Write the durable checkout-return marker without persisting a Clerk user id. */
export function markProActivationPending(productId: string | null, now = Date.now()): void {
  const accountKey = deriveActivationAccountKey(getAuthState().user?.id);
  safeStorageSet(
    PENDING_MARKER_KEY,
    JSON.stringify(computePendingMarker(productId, accountKey, now)),
  );
}

function hasPendingMarker(): boolean {
  return safeStorageGet(PENDING_MARKER_KEY) !== null;
}

/**
 * Eager boot shim for Pro Activation Onboarding (mirrors PasskeyOfferBoot).
 * Keeps ProActivationController + pro-activation-state (~30 KB) out of the
 * anonymous App bundle and loads them only once a signed-in user or pending
 * checkout-return marker is present.
 */
export class ProActivationBoot implements AppModule {
  private destroyed = false;
  private loading = false;
  private authUnsubscribe: (() => void) | null = null;
  private delegate: AppModule | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly options: ProActivationControllerOptions,
  ) {}

  init(): void {
    if (typeof window === 'undefined' || this.options.reloadPending || this.destroyed) return;

    const maybeLoad = (): void => {
      if (this.destroyed || this.loading || this.delegate) return;
      if (!getAuthState().user && !hasPendingMarker()) return;
      this.loading = true;
      this.authUnsubscribe?.();
      this.authUnsubscribe = null;
      void import('@/app/pro-activation-controller')
        .then(({ ProActivationController }) => {
          if (this.destroyed || this.ctx.isDestroyed) return;
          const controller = new ProActivationController(this.ctx, this.options);
          this.delegate = controller;
          controller.init();
        })
        .catch(() => {
          this.loading = false;
        });
    };

    if (getAuthState().user || hasPendingMarker()) {
      maybeLoad();
      return;
    }

    this.authUnsubscribe = subscribeAuthState(() => {
      maybeLoad();
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.authUnsubscribe?.();
    this.authUnsubscribe = null;
    this.delegate?.destroy();
    this.delegate = null;
  }
}
