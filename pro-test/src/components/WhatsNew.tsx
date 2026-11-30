import { t } from '../i18n';

/**
 * Monthly shipping recap: the most interesting features from the last ~30
 * days, product-wide, with paid items tagged PRO inline. Content lives in the
 * whatsNew.* locale keys; ITEMS pins which entries exist and which carry the
 * PRO tag, so the tag can't drift in translation. Rotate the list when the
 * next month's features ship and move LAST_ROTATED to that day:
 * tests/whats-new-freshness.test.mjs fails once it is over 35 days old,
 * because the subtitle promises "the last 30 days".
 */
const LAST_ROTATED = '2026-10-29';

const ITEMS: ReadonlyArray<{ key: string; pro: boolean }> = [
  { key: 'm1', pro: true },
  { key: 'm2', pro: false },
  { key: 'm3', pro: false },
  { key: 'm4', pro: false },
  { key: 'm5', pro: false },
  { key: 'm6', pro: false },
  { key: 'm7', pro: false },
  { key: 'm8', pro: false },
];

export function WhatsNew() {
  return (
    <section aria-labelledby="whats-new-title" data-last-rotated={LAST_ROTATED} className="max-w-5xl mx-auto px-6 py-16 border-t border-wm-border">
      <p className="font-mono text-xs text-wm-muted mb-2">
        {t('whatsNew.eyebrow')}
      </p>
      <h2 id="whats-new-title" className="text-2xl md:text-3xl font-display font-medium tracking-tight mb-2">
        {t('whatsNew.title')}
      </h2>
      <p className="text-sm text-wm-muted mb-8">{t('whatsNew.subtitle')}</p>
      <ul className="grid gap-3 sm:grid-cols-2 rounded-xl border border-wm-border bg-wm-card p-6">
        {ITEMS.map(({ key, pro }) => (
          <li key={key} className="flex items-start gap-3 text-sm text-wm-text leading-relaxed">
            <span
              className={`mt-2 h-1.5 w-1.5 shrink-0 rounded-full ${pro ? 'bg-wm-green' : 'bg-wm-muted/60'}`}
              aria-hidden="true"
            />
            <span>
              {t(`whatsNew.${key}`)}
              {pro && (
                <span className="ml-2 font-mono text-xs text-wm-green">
                  {t('whatsNew.proTag')}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
