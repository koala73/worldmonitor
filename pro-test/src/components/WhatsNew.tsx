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
    <section aria-labelledby="whats-new-title" data-last-rotated={LAST_ROTATED} className="py-24 px-4 sm:px-6 border-t border-wm-border">
      <div className="max-w-6xl mx-auto">
        <p className="font-mono text-xs text-wm-muted mb-2">{t('whatsNew.eyebrow')}</p>
        <h2 id="whats-new-title" className="text-2xl md:text-3xl font-display font-medium">
          {t('whatsNew.title')}
        </h2>
        <p className="mt-3 text-sm text-wm-muted mb-8">{t('whatsNew.subtitle')}</p>
        <ul className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
          {ITEMS.map(({ key, pro }) => (
            <li key={key} className="flex items-start gap-2 text-sm">
              <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-wm-muted" aria-hidden="true" />
              <span>
                {t(`whatsNew.${key}`)}
                {pro && ' '}
                {pro && (
                  <span className="ms-1 inline-block align-middle font-mono text-xs text-wm-green border border-wm-green/40 rounded px-1 py-px">
                    {t('whatsNew.proTag')}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
