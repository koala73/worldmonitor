import { resolvePanelDisplayName } from '@/config/panels';
import { SITE_VARIANT } from '@/config/variant';
import { t } from '@/services/i18n';

/**
 * The name a panel shows in its header, the Settings panel list and the
 * search command deck. A variant rename in VARIANT_PANEL_OVERRIDES wins over
 * the generic `panels.<key>` string, so all three surfaces agree.
 */
export function getPanelDisplayName(panelKey: string, fallback: string = panelKey, variant: string = SITE_VARIANT): string {
  if (panelKey === 'runtime-config') return t('modals.runtimeConfig.title');
  return resolvePanelDisplayName(panelKey, variant, t, fallback);
}
