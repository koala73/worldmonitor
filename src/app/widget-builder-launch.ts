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
}

/** Open the Widget Builder, or the sign-in or upgrade step when the session cannot use it. */
export async function launchWidgetBuilder(
  options: WidgetChatOptions,
  openAuthModal: () => void,
  hooks: LaunchWidgetBuilderHooks = {},
): Promise<void> {
  const reason = evaluateWidgetBuilderGate(getAuthState());
  if (reason !== PanelGateReason.NONE) {
    trackGateHit('widget-builder');
    hooks.onBeforeOpen?.();
    resolveGateAction(reason, { panelKey: 'widget-builder', openAuthModal })();
    return;
  }
  try {
    const { openWidgetChatModal } = await readChunkModule(import('@/components/WidgetChatModal'));
    hooks.onBeforeOpen?.();
    openWidgetChatModal(options);
  } catch (err) {
    console.error('[widget-chat] failed to lazy-load WidgetChatModal', err);
    if (!isPageUnloading()) {
      showToast(t('widgets.loadFailed'));
    }
  }
}
