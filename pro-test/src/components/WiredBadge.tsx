import { ExternalLink } from 'lucide-react';
import { t } from '../i18n';

export const WiredBadge = () => (
  <a
    href="https://www.wired.com/story/world-monitor-elie-habib/"
    target="_blank"
    rel="noreferrer"
    className="inline-flex items-center gap-1.5 text-xs font-mono text-wm-muted hover:text-wm-text transition-colors"
  >
    {t('wired.asFeaturedIn')} <span className="text-wm-text font-medium">WIRED</span> <ExternalLink className="w-3 h-3" strokeWidth={1.5} aria-hidden="true" />
  </a>
);
