import { readChunkModule } from '@/bootstrap/chunk-reload';
import { trackGateHit } from '@/services/analytics';
import { getAuthState } from '@/services/auth-state';
import { evaluateWidgetBuilderGate } from '@/services/gates/widget-builder';
import { PanelGateReason, resolveGateAction } from '@/services/panel-gating';

type WidgetChatOptions = Parameters<typeof import('@/components/WidgetChatModal').openWidgetChatModal>[0];

/** Open the Widget Builder, or the sign-in or upgrade step when the session cannot use it. */
export async function launchWidgetBuilder(options: WidgetChatOptions, openAuthModal: () => void): Promise<void> {
  const reason = evaluateWidgetBuilderGate(getAuthState());
  if (reason !== PanelGateReason.NONE) {
    trackGateHit('widget-builder');
    resolveGateAction(reason, { panelKey: 'widget-builder', openAuthModal })();
    return;
  }
  try {
    const { openWidgetChatModal } = await readChunkModule(import('@/components/WidgetChatModal'));
    openWidgetChatModal(options);
  } catch (err) {
    console.error('[widget-chat] failed to lazy-load WidgetChatModal', err);
  }
}
