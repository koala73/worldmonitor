import { declaredSourceTier } from '@/config/source-provenance';
import { t } from '@/services/i18n';
import {
  TIER_DOCS_HREF,
  type Corroboration,
  type DeclaredTier,
  type PublisherRoster,
} from '@/utils/corroboration-flag';
import { h } from '@/utils/dom-utils';
import { escapeHtml } from '@/utils/sanitize';
import { mostSevereRiskBadge, type SourceProvenanceBadge } from './source-provenance';

export type TierChip = { readonly label: string; readonly title: string; readonly className: string };

export type PublisherRosterRow = {
  readonly name: string;
  readonly chip: TierChip;
  /** Every feed label seen for this publisher with its own declared tier, so the chip traces to a label. */
  readonly feeds: string;
  readonly risk: SourceProvenanceBadge | null;
  /** Set when the row joins outlets that carried the same copy (#9095): they count as one publisher. */
  readonly sameCopy?: string;
};

export type PublisherRosterView = {
  readonly summary: string;
  readonly rows: readonly PublisherRosterRow[];
  readonly legend: string;
  readonly docsLabel: string;
  readonly docsHref: string;
};

const TIER_TITLE_DEFAULTS: Readonly<Record<DeclaredTier, string>> = {
  1: 'Tier 1: Wire services and official bodies',
  2: 'Tier 2: Major outlets',
  3: 'Tier 3: Specialist, regional and think-tank sources',
  4: 'Tier 4: Aggregators and blogs',
};

export function tierChip(tier: DeclaredTier | null): TierChip {
  return tier === null
    ? {
      label: t('components.corroboration.tierChipUndeclared', { defaultValue: 'T?' }),
      title: t('components.corroboration.tierTitleUndeclared', {
        defaultValue: 'Tier not declared: not yet reviewed',
      }),
      className: 'tier-chip tier-none',
    }
    : {
      label: t('components.corroboration.tierChip', { tier, defaultValue: 'T{{tier}}' }),
      title: t(`components.corroboration.tierTitle${tier}`, {
        defaultValue: TIER_TITLE_DEFAULTS[tier],
      }),
      className: `tier-chip tier-${tier}`,
    };
}

/**
 * null when there is nothing to list: unknown, or a single publisher seen under
 * one feed, where the pill and the row already name the source. A single
 * publisher seen under several feeds still lists them, so "one publisher" is checkable.
 */
export function describePublisherRoster(c: Corroboration, roster: PublisherRoster): PublisherRosterView | null {
  if (c.state === 'unknown' || roster.length === 0) return null;
  if (c.state === 'single-publisher' && roster.every((publisher) => publisher.labels.length <= 1)) return null;
  const tier1 = roster.filter((publisher) => publisher.tier === 1).length;
  const publishers = t('components.corroboration.rosterPublishers', {
    count: c.publishers,
    defaultValue: c.publishers === 1 ? '{{count}} publisher' : '{{count}} publishers',
  });
  const reported = tier1 > 0
    ? t('components.corroboration.rosterSummaryTier1', {
      publishers,
      tier1,
      defaultValue: 'Reported by {{publishers}}, including {{tier1}} tier-1',
    })
    : t('components.corroboration.rosterSummary', {
      publishers,
      defaultValue: 'Reported by {{publishers}}',
    });
  const summary = c.publishers > roster.length
    ? `${reported} ${t('components.corroboration.rosterListed', {
      listed: roster.length,
      defaultValue: '({{listed}} listed)',
    })}`
    : reported;
  return {
    summary,
    rows: roster.map((publisher) => ({
      name: publisher.name,
      chip: tierChip(publisher.tier),
      feeds: t('components.corroboration.rosterFeeds', {
        labels: publisher.labels.map((label) => `${label} (${tierChip(declaredSourceTier(label)).label})`).join(', '),
        defaultValue: 'Feeds seen: {{labels}}',
      }),
      risk: mostSevereRiskBadge(publisher.labels),
      ...(publisher.sameCopy
        ? { sameCopy: t('components.corroboration.rosterSameCopy', { defaultValue: 'Same copy, counted once' }) }
        : {}),
    })),
    legend: t('components.corroboration.rosterLegend', {
      defaultValue: 'Tiers rank sources; they do not judge this claim.',
    }),
    docsLabel: t('components.corroboration.tierDocsLink', { defaultValue: 'How tiers are assigned' }),
    docsHref: TIER_DOCS_HREF,
  };
}

const badgeHtml = (badge: { className: string; title: string; label: string }) =>
  `<span class="${escapeHtml(badge.className)}" title="${escapeHtml(badge.title)}">${escapeHtml(badge.label)}</span>`;

export function renderPublisherRosterHtml(view: PublisherRosterView): string {
  const rows = view.rows.map((row) => '<li>'
    + `<span class="publisher-name">${escapeHtml(row.name)}</span>${badgeHtml(row.chip)}${row.risk ? badgeHtml(row.risk) : ''}`
    + `<span class="publisher-feeds">${escapeHtml(row.feeds)}</span>`
    + `${row.sameCopy ? `<span class="publisher-same-copy">${escapeHtml(row.sameCopy)}</span>` : ''}</li>`).join('');
  return `<details class="publisher-roster"><summary>${escapeHtml(view.summary)}</summary><ol>${rows}</ol>`
    + `<p class="tier-legend">${escapeHtml(view.legend)} `
    + `<a href="${escapeHtml(view.docsHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(view.docsLabel)}</a></p></details>`;
}

/** The same markup as renderPublisherRosterHtml, built as nodes for DOM-builder panels. */
export function renderPublisherRosterElement(view: PublisherRosterView): HTMLElement {
  const badge = (b: { className: string; title: string; label: string }) => h('span', { className: b.className, title: b.title }, b.label);
  return h('details', { className: 'publisher-roster' },
    h('summary', null, view.summary),
    h('ol', null, ...view.rows.map((row) => h('li', null,
      h('span', { className: 'publisher-name' }, row.name),
      badge(row.chip),
      row.risk ? badge(row.risk) : null,
      h('span', { className: 'publisher-feeds' }, row.feeds),
      row.sameCopy ? h('span', { className: 'publisher-same-copy' }, row.sameCopy) : null))),
    h('p', { className: 'tier-legend' }, `${view.legend} `,
      h('a', { href: view.docsHref, target: '_blank', rel: 'noopener noreferrer' }, view.docsLabel)));
}
