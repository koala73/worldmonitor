import { readChunkModule } from '@/bootstrap/chunk-reload';
import { isPageUnloading } from '@/bootstrap/page-unload-signal';
import { trackGateHit } from '@/services/analytics';
import { getAuthState } from '@/services/auth-state';
import { evaluateWidgetBuilderGate } from '@/services/gates/widget-builder';
import { t } from '@/services/i18n';
import { PanelGateReason, resolveGateAction } from '@/services/panel-gating';
import { showToast } from '@/utils/toast';

type WidgetChatOptions = Parameters<typeof import('@/components/WidgetChatModal').openWidgetChatModal>[0];

export interface LaunchWidgetBuilderHooks {
  /** Called right before opening the modal or gate action, never when chunk loading fails. */
  onBeforeOpen?: () => void;
  /** Optional guard checked after async chunk import; return false to abort a stale launch. */
  shouldOpen?: () => boolean;
}

export type WidgetBuilderLaunchOutcome = 'opened' | 'gated' | 'stale' | 'failed';

let launchSeq = 0;

/** Open the Widget Builder, or the sign-in or upgrade step when the session cannot use it. */
export async function launchWidgetBuilder(
  options: WidgetChatOptions,
  openAuthModal: () => void,
  hooks: LaunchWidgetBuilderHooks = {},
): Promise<WidgetBuilderLaunchOutcome> {
  const seq = ++launchSeq;
  const initialAuth = getAuthState();
  const reason = evaluateWidgetBuilderGate(initialAuth);
  if (reason !== PanelGateReason.NONE) {
    trackGateHit('widget-builder');
    hooks.onBeforeOpen?.();
    resolveGateAction(reason, { panelKey: 'widget-builder', openAuthModal })();
    return 'gated';
  }
  const isStaleOrSignedOut = (): boolean => {
    if (seq !== launchSeq || (hooks.shouldOpen && !hooks.shouldOpen())) return true;
    const postAuth = getAuthState();
    return Boolean(initialAuth.user && postAuth.user?.id !== initialAuth.user.id);
  };
  try {
    const { openWidgetChatModal } = await readChunkModule(import('@/components/WidgetChatModal'));
    if (isStaleOrSignedOut()) return 'stale';
    if (typeof openWidgetChatModal !== 'function') {
      throw new Error('WidgetChatModal missing openWidgetChatModal export');
    }
    const postReason = evaluateWidgetBuilderGate(getAuthState());
    if (postReason !== PanelGateReason.NONE) {
      trackGateHit('widget-builder');
      hooks.onBeforeOpen?.();
      resolveGateAction(postReason, { panelKey: 'widget-builder', openAuthModal })();
      return 'gated';
    }
    hooks.onBeforeOpen?.();
    openWidgetChatModal(options);
    return 'opened';
  } catch (err) {
    console.error('[widget-chat] failed to lazy-load WidgetChatModal', err);
    if (isStaleOrSignedOut()) return 'stale';
    if (evaluateWidgetBuilderGate(getAuthState()) !== PanelGateReason.NONE) return 'failed';
    if (!isPageUnloading()) {
      showToast(t('components.widgetBuilder.loadFailed'));
    }
    return 'failed';
  }
}
