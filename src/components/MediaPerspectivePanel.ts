import { Panel } from './Panel';
import { lockSvg } from './gate-icons';
import type { ClusteredEvent } from '@/types';
import { getCurrentLanguageTag, t } from '@/services/i18n';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { getEntitlementVerificationStatus, onEntitlementChange, onEntitlementVerificationChange } from '@/services/entitlements';
import { hasPremiumAccess } from '@/services/panel-gating';
import { subscribeRuntimeConfig } from '@/services/runtime-config';
import { isProTierResolved, subscribeWidgetAccess } from '@/services/widget-store';
import { buildStoryPerspectives, type StoryPerspective } from '@/services/media-perspective-story';
import {
  audienceLabel,
  describeFraming,
  fetchCountryPerspective,
  isFramingUnlabelled,
  type CountryPerspective,
  type CountryPerspectiveResult,
} from '@/services/media-perspective';
import unM49 from '../../shared/un-m49-regions.json';
import { type DomChild, h, setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { validateUrl } from '@/utils/sanitize';

type View = 'stories' | 'countries';

type CountryState =
  | { kind: 'idle' }
  | { kind: 'loading'; country: string }
  | { kind: 'done'; country: string; result: CountryPerspectiveResult };

const HEADLINES_PER_COUNTRY_GROUP = 3;

let regionNames: Intl.DisplayNames | null | undefined;
let regionNamesTag = '';

function countryName(code: string): string {
  const tag = getCurrentLanguageTag();
  if (regionNames === undefined || tag !== regionNamesTag) {
    regionNamesTag = tag;
    try {
      regionNames = new Intl.DisplayNames([tag, 'en'], { type: 'region' });
    } catch {
      regionNames = null;
    }
  }
  if (code === 'INTL') return t('components.mediaPerspective.intlOrganisations');
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}

const OUTLET_REGIONS = Object.entries(unM49.regions)
  .filter(([, region]) => region.level !== 'intermediate-region')
  .map(([id, region]) => ({ id, name: region.name }))
  .sort((a, b) => a.name.localeCompare(b.name));

let subjectCountries: Array<{ code: string; name: string }> | undefined;

function listSubjectCountries(): Array<{ code: string; name: string }> {
  subjectCountries ??= [...new Set(Object.values(unM49.regions).flatMap((region) => region.countries))]
    .map((code) => ({ code, name: countryName(code) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return subjectCountries;
}

function isAccessResolving(): boolean {
  if (isProTierResolved()) return false;
  const status = getEntitlementVerificationStatus();
  return status === 'idle' || status === 'pending';
}

function headlineLink(title: string, link: string): HTMLElement {
  const href = validateUrl(link);
  return href
    ? h('a', { className: 'media-perspective-headline', href, target: '_blank', rel: 'noopener noreferrer' }, title)
    : h('span', { className: 'media-perspective-headline' }, title);
}

export class MediaPerspectivePanel extends Panel {
  private view: View = 'stories';
  private stories: StoryPerspective[] = [];
  private _hasData = false;
  private country: CountryState = { kind: 'idle' };
  private outletRegion = '';
  private countryRequest: AbortController | null = null;
  private premium = hasPremiumAccess(getAuthState());
  private accessResolving = isAccessResolving();
  private readonly unsubscribers: Array<() => void> = [];

  constructor() {
    super({
      id: 'media-perspective',
      title: t('panels.mediaPerspective'),
      infoTooltip: t('components.mediaPerspective.tooltip'),
    });
    const recheck = () => {
      const premium = hasPremiumAccess(getAuthState());
      const accessResolving = isAccessResolving();
      if (premium === this.premium && accessResolving === this.accessResolving) return;
      this.premium = premium;
      this.accessResolving = accessResolving;
      if (!premium) this.resetCountry();
      this.render();
    };
    this.unsubscribers.push(
      subscribeAuthState(recheck),
      onEntitlementChange(recheck),
      onEntitlementVerificationChange(recheck),
      subscribeWidgetAccess(recheck),
      subscribeRuntimeConfig(recheck),
    );
    this.render();
  }

  public hasData(): boolean {
    return this._hasData;
  }

  public updateClusters(clusters: readonly ClusteredEvent[]): void {
    this.stories = buildStoryPerspectives(clusters);
    this._hasData = true;
    this.render();
  }

  public override destroy(): void {
    this.countryRequest?.abort();
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe();
    super.destroy();
  }

  private resetCountry(): void {
    this.countryRequest?.abort();
    this.countryRequest = null;
    this.country = { kind: 'idle' };
  }

  private render(): void {
    const body = this.view === 'stories' ? this.renderStories() : this.renderCountries();
    this.setContentNodes(h('div', { className: 'media-perspective' }, this.renderTabs(), h('div', { className: 'media-perspective-body' }, ...body)));
  }

  private renderTabs(): HTMLElement {
    const tab = (view: View, label: string, ...extra: DomChild[]) => {
      const button = h('button', {
        type: 'button',
        className: `panel-tab ${this.view === view ? 'active' : ''}`,
        'aria-pressed': String(this.view === view),
      }, label, ...extra);
      button.addEventListener('click', () => {
        if (this.view === view) return;
        this.view = view;
        this.render();
      });
      return button;
    };
    return h('div', { className: 'panel-tabs' },
      tab('stories', t('components.mediaPerspective.tabStories')),
      tab('countries', t('components.mediaPerspective.tabCountries'), h('span', { className: 'media-perspective-pro' }, 'PRO')),
    );
  }

  private renderStories(): DomChild[] {
    if (!this._hasData) return [h('div', { className: 'media-perspective-empty' }, t('components.mediaPerspective.loadingStories'))];
    if (this.stories.length === 0) {
      return [h('div', { className: 'media-perspective-empty' }, t('components.mediaPerspective.noStories'))];
    }
    return [
      ...this.stories.map((story) => this.renderStory(story)),
      this.renderMethod([
        t('components.mediaPerspective.storyMethodCluster'),
        t('components.mediaPerspective.storyMethodGroups'),
        t('components.mediaPerspective.storyMethodNoCoverage'),
        t('components.mediaPerspective.storyMethodWording'),
        t('components.mediaPerspective.storyMethodSharedWording'),
      ]),
    ];
  }

  private renderStory(story: StoryPerspective): HTMLElement {
    const rows: DomChild[] = story.covered.map((coverage) =>
      h('li', { className: 'media-perspective-row' },
        h('span', { className: 'media-perspective-label' }, t(`components.mediaPerspective.groups.${coverage.group.id}`)),
        h('span', { className: 'media-perspective-outlets' }, coverage.outlets.join(', ')),
      ),
    );
    return h('article', { className: 'media-perspective-card' },
      h('div', { className: 'media-perspective-card-head' },
        headlineLink(story.title, story.link),
        h('span', { className: 'media-perspective-meta' }, t('components.mediaPerspective.outletCount', { count: story.publisherCount })),
      ),
      h('div', { className: 'media-perspective-subhead' }, t('components.mediaPerspective.coveredBy')),
      h('ul', { className: 'media-perspective-rows' }, ...rows),
      story.notCovered.length > 0
        ? h('div', { className: 'media-perspective-missing' },
          h('span', { className: 'media-perspective-subhead' }, `${t('components.mediaPerspective.noCoverageFrom')} `),
          story.notCovered.map((group) => t(`components.mediaPerspective.groups.${group.id}`)).join(', '))
        : null,
      story.sharedWording.length > 0
        ? h('div', { className: 'media-perspective-shared' },
          h('div', { className: 'media-perspective-subhead' }, t('components.mediaPerspective.sameWording')),
          ...story.sharedWording.map((shared) =>
            h('div', { className: 'media-perspective-shared-item' },
              h('span', { className: 'media-perspective-label' }, t(shared.kind === 'wire'
                ? 'components.mediaPerspective.sameWordingWire'
                : 'components.mediaPerspective.sameWordingUnrelated', { count: shared.outlets.length })),
              h('q', { className: 'media-perspective-phrase' }, shared.phrase),
              h('span', { className: 'media-perspective-outlets' }, shared.outlets.join(', ')),
            ),
          ))
        : null,
      story.divergent.length > 0
        ? h('div', { className: 'media-perspective-divergent' },
          h('div', { className: 'media-perspective-subhead' }, t('components.mediaPerspective.differentWording')),
          ...story.divergent.map((headline) =>
            h('div', { className: 'media-perspective-divergent-item' },
              h('span', { className: 'media-perspective-outlet' }, headline.outlet),
              headlineLink(headline.title, headline.link),
              h('span', { className: 'media-perspective-terms' }, t('components.mediaPerspective.uniqueWords', { terms: headline.terms.join(', ') })),
            ),
          ))
        : null,
    );
  }

  private renderCountries(): DomChild[] {
    if (!this.premium && this.accessResolving) {
      return [h('div', { className: 'media-perspective-empty' }, t('components.mediaPerspective.checkingPlan'))];
    }
    if (!this.premium || (this.country.kind === 'done' && this.country.result.kind === 'locked')) {
      return [this.renderUpgradeGate()];
    }
    const nodes: DomChild[] = [this.renderCountryPicker(), this.renderRegionPicker()];
    const state = this.country;
    if (state.kind === 'idle') {
      nodes.push(h('div', { className: 'media-perspective-empty' }, t('components.mediaPerspective.chooseCountryPrompt')));
    } else if (state.kind === 'loading') {
      nodes.push(h('div', { className: 'media-perspective-empty' }, t('components.mediaPerspective.readingCountry', { country: countryName(state.country) })));
    } else if (state.result.kind === 'ok') {
      nodes.push(...this.renderCountryPerspective(state.result.perspective));
    } else {
      const retry = h('button', { type: 'button', className: 'media-perspective-retry' }, t('components.mediaPerspective.tryAgain'));
      retry.addEventListener('click', () => void this.loadCountry(state.country));
      nodes.push(h('div', { className: 'media-perspective-empty' }, `${t('components.mediaPerspective.countryUnavailable')} `, retry));
    }
    return nodes;
  }

  private renderCountryPicker(): HTMLElement {
    const selected = this.country.kind === 'idle' ? '' : this.country.country;
    const select = h('select', { className: 'media-perspective-select panel-select', 'aria-label': t('components.mediaPerspective.countryCovered') },
      h('option', { value: '' }, t('components.mediaPerspective.chooseCountry')),
      ...listSubjectCountries().map(({ code, name }) => h('option', { value: code }, name)),
    ) as HTMLSelectElement;
    select.value = selected;
    select.addEventListener('change', () => {
      if (select.value) void this.loadCountry(select.value);
      else {
        this.resetCountry();
        this.render();
      }
    });
    return h('label', { className: 'media-perspective-picker' }, h('span', {}, t('components.mediaPerspective.countryCovered')), select);
  }

  private renderRegionPicker(): HTMLElement {
    const select = h('select', { className: 'media-perspective-select panel-select', 'aria-label': t('components.mediaPerspective.outletsFrom') },
      h('option', { value: '' }, t('components.mediaPerspective.allCountries')),
      ...OUTLET_REGIONS.map(({ id, name }) => h('option', { value: id }, name)),
    ) as HTMLSelectElement;
    select.value = this.outletRegion;
    select.addEventListener('change', () => {
      this.outletRegion = select.value;
      if (this.country.kind === 'idle') this.render();
      else void this.loadCountry(this.country.country);
    });
    return h('label', { className: 'media-perspective-picker' }, h('span', {}, t('components.mediaPerspective.outletsFrom')), select);
  }

  private async loadCountry(country: string): Promise<void> {
    this.countryRequest?.abort();
    const request = new AbortController();
    this.countryRequest = request;
    this.country = { kind: 'loading', country };
    this.render();
    let result: CountryPerspectiveResult;
    try {
      result = await fetchCountryPerspective(country, this.outletRegion, request.signal);
    } catch {
      return;
    }
    if (this.countryRequest !== request) return;
    this.countryRequest = null;
    this.country = { kind: 'done', country, result };
    this.render();
  }

  private renderCountryPerspective(perspective: CountryPerspective): DomChild[] {
    const nodes: DomChild[] = [];
    if (perspective.state === 'partial') {
      nodes.push(h('div', { className: 'media-perspective-notice' }, t('components.mediaPerspective.partial')));
    }
    const unlabelled = isFramingUnlabelled(perspective.groups);
    if (perspective.groups.length === 0) {
      const region = OUTLET_REGIONS.find(({ id }) => id === this.outletRegion)?.name;
      nodes.push(h('div', { className: 'media-perspective-empty' }, region
        ? t('components.mediaPerspective.noOutletFromRegion', { region, country: countryName(perspective.subjectCountry) })
        : t('components.mediaPerspective.noOutletCovered', { country: countryName(perspective.subjectCountry) })));
    } else {
      if (unlabelled) nodes.push(h('div', { className: 'media-perspective-note' }, t('components.mediaPerspective.framingNotLabelled')));
      nodes.push(...perspective.groups.map((group) =>
        h('article', { className: 'media-perspective-card' },
          h('div', { className: 'media-perspective-card-head' },
            h('span', { className: 'media-perspective-label' }, t('components.mediaPerspective.outletCountry', { country: group.homeCountry ? countryName(group.homeCountry) : t('components.mediaPerspective.notRecorded') })),
            h('span', { className: 'media-perspective-meta' }, `${t('components.mediaPerspective.outletCount', { count: group.outletCount })} · ${t('components.mediaPerspective.headlineCount', { count: group.headlineCount })}`),
          ),
          h('div', { className: 'media-perspective-subhead' }, audienceLabel(group.audience)),
          unlabelled ? null : h('div', { className: 'media-perspective-framing' }, t('components.mediaPerspective.framing', { counts: describeFraming(group) })),
          h('ul', { className: 'media-perspective-rows' },
            ...group.headlines.slice(0, HEADLINES_PER_COUNTRY_GROUP).map((headline) =>
              h('li', { className: 'media-perspective-row' },
                h('span', { className: 'media-perspective-outlet' }, headline.outlet),
                headlineLink(headline.englishTitle || headline.title, headline.link),
              ),
            ),
          ),
        ),
      ));
    }
    if (perspective.noCoverageCountries.length > 0) {
      nodes.push(h('div', { className: 'media-perspective-missing' },
        h('span', { className: 'media-perspective-subhead' }, `${t('components.mediaPerspective.noCoverageFromCountries')} `),
        perspective.noCoverageCountries.map(countryName).join(', ')));
    }
    if (!this.outletRegion && perspective.groups.length > 0) {
      nodes.push(h('div', { className: 'media-perspective-note' }, t('components.mediaPerspective.chooseRegionHint')));
    }
    if (perspective.unattributedCount > 0) {
      nodes.push(h('div', { className: 'media-perspective-note' },
        t('components.mediaPerspective.unattributed', { count: perspective.unattributedCount })));
    }
    const framingMethod = perspective.groups.find((group) => group.framing?.method)?.framing;
    nodes.push(this.renderMethod([
      t('components.mediaPerspective.countryMethodScope', { hours: perspective.windowHours, country: countryName(perspective.subjectCountry) }),
      t('components.mediaPerspective.countryMethodFeeds', { cached: perspective.feedCached, total: perspective.feedTotal }),
      framingMethod
        ? t('components.mediaPerspective.countryMethodLabels', { method: [framingMethod.method, framingMethod.model, framingMethod.promptVersion].filter(Boolean).join(', ') })
        : t('components.mediaPerspective.countryMethodNoLabels'),
    ]));
    return nodes;
  }

  private renderMethod(lines: string[]): HTMLElement {
    return h('details', { className: 'media-perspective-method' },
      h('summary', {}, t('components.mediaPerspective.howBuilt')),
      ...lines.map((line) => h('p', {}, line)),
    );
  }

  private renderUpgradeGate(): HTMLElement {
    const icon = h('div', { className: 'panel-locked-icon' });
    setTrustedHtml(icon, trustedHtml(lockSvg, 'static lock icon'));
    const cta = h('button', { type: 'button', className: 'panel-locked-cta' }, t('components.mediaPerspective.upgrade'));
    cta.dataset.dashboardInteraction = 'upgrade';
    cta.addEventListener('click', () => {
      import('@/services/upgrade-flow').then((m) => m.openUpgradePlans()).catch(() => {
        window.open('https://worldmonitor.app/pro', '_blank', 'noopener,noreferrer');
      });
    });
    return h('div', { className: 'panel-locked-state media-perspective-gate' },
      icon,
      h('div', { className: 'panel-locked-desc' }, t('components.mediaPerspective.gateDescription')),
      cta,
    );
  }
}
