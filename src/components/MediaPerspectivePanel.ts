import { Panel } from './Panel';
import { lockSvg } from './gate-icons';
import type { ClusteredEvent } from '@/types';
import { t } from '@/services/i18n';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { onEntitlementChange } from '@/services/entitlements';
import { hasPremiumAccess } from '@/services/panel-gating';
import { subscribeRuntimeConfig } from '@/services/runtime-config';
import { subscribeWidgetAccess } from '@/services/widget-store';
import { buildStoryPerspectives, type StoryPerspective } from '@/services/media-perspective-story';
import {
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

function countryName(code: string): string {
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
    } catch {
      regionNames = null;
    }
  }
  if (code === 'INTL') return 'International organisations';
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

function audienceLabel(audience: string): string {
  return audience ? `${audience.charAt(0).toUpperCase()}${audience.slice(1)} audience` : 'Audience not recorded';
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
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
  private readonly unsubscribers: Array<() => void> = [];

  constructor() {
    super({
      id: 'media-perspective',
      title: t('panels.mediaPerspective'),
      infoTooltip: 'Which kinds of outlets covered each story, which did not, and how outlets in each country covered a chosen country.',
    });
    const recheck = () => {
      const premium = hasPremiumAccess(getAuthState());
      if (premium === this.premium) return;
      this.premium = premium;
      if (!premium) this.resetCountry();
      this.render();
    };
    this.unsubscribers.push(
      subscribeAuthState(recheck),
      onEntitlementChange(recheck),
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
      tab('stories', 'Stories'),
      tab('countries', 'Countries', h('span', { className: 'media-perspective-pro' }, 'PRO')),
    );
  }

  private renderStories(): DomChild[] {
    if (!this._hasData) return [h('div', { className: 'media-perspective-empty' }, 'Loading coverage from the news feeds…')];
    if (this.stories.length === 0) {
      return [h('div', { className: 'media-perspective-empty' }, 'No story has coverage from 3 or more outlets yet.')];
    }
    return [
      ...this.stories.map((story) => this.renderStory(story)),
      this.renderMethod([
        'Each story groups the headlines in one news cluster. Only stories covered by 3 or more different outlets appear.',
        'Outlet groups come from WorldMonitor\'s reviewed source list: state affiliation first, then the outlet type.',
        '"No coverage" lists groups that covered other current stories but not this one.',
        '"Different wording" marks a headline that uses several words no other outlet used for the same story. Only headlines in the story\'s main language are compared.',
      ]),
    ];
  }

  private renderStory(story: StoryPerspective): HTMLElement {
    const rows: DomChild[] = story.covered.map((coverage) =>
      h('li', { className: 'media-perspective-row' },
        h('span', { className: 'media-perspective-label' }, coverage.group.label),
        h('span', { className: 'media-perspective-outlets' }, coverage.outlets.join(', ')),
      ),
    );
    return h('article', { className: 'media-perspective-card' },
      h('div', { className: 'media-perspective-card-head' },
        headlineLink(story.title, story.link),
        h('span', { className: 'media-perspective-meta' }, plural(story.publisherCount, 'outlet')),
      ),
      h('div', { className: 'media-perspective-subhead' }, 'Covered by'),
      h('ul', { className: 'media-perspective-rows' }, ...rows),
      story.notCovered.length > 0
        ? h('div', { className: 'media-perspective-missing' },
          h('span', { className: 'media-perspective-subhead' }, 'No coverage from '),
          story.notCovered.map((group) => group.label).join(', '))
        : null,
      story.divergent.length > 0
        ? h('div', { className: 'media-perspective-divergent' },
          h('div', { className: 'media-perspective-subhead' }, 'Different wording'),
          ...story.divergent.map((headline) =>
            h('div', { className: 'media-perspective-divergent-item' },
              h('span', { className: 'media-perspective-outlet' }, headline.outlet),
              headlineLink(headline.title, headline.link),
              h('span', { className: 'media-perspective-terms' }, `Words only this outlet used: ${headline.terms.join(', ')}`),
            ),
          ))
        : null,
    );
  }

  private renderCountries(): DomChild[] {
    if (!this.premium || (this.country.kind === 'done' && this.country.result.kind === 'locked')) {
      return [this.renderUpgradeGate()];
    }
    const nodes: DomChild[] = [this.renderCountryPicker(), this.renderRegionPicker()];
    const state = this.country;
    if (state.kind === 'idle') {
      nodes.push(h('div', { className: 'media-perspective-empty' }, 'Choose a country to see how outlets in each country covered it.'));
    } else if (state.kind === 'loading') {
      nodes.push(h('div', { className: 'media-perspective-empty' }, `Reading coverage of ${countryName(state.country)}…`));
    } else if (state.result.kind === 'ok') {
      nodes.push(...this.renderCountryPerspective(state.result.perspective));
    } else {
      const retry = h('button', { type: 'button', className: 'media-perspective-retry' }, 'Try again');
      retry.addEventListener('click', () => void this.loadCountry(state.country));
      nodes.push(h('div', { className: 'media-perspective-empty' }, 'Coverage for this country could not be read right now. ', retry));
    }
    return nodes;
  }

  private renderCountryPicker(): HTMLElement {
    const selected = this.country.kind === 'idle' ? '' : this.country.country;
    const select = h('select', { className: 'media-perspective-select', 'aria-label': 'Country covered' },
      h('option', { value: '' }, 'Choose a country'),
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
    return h('label', { className: 'media-perspective-picker' }, h('span', {}, 'Country covered'), select);
  }

  private renderRegionPicker(): HTMLElement {
    const select = h('select', { className: 'media-perspective-select', 'aria-label': 'Outlets from' },
      h('option', { value: '' }, 'All countries'),
      ...OUTLET_REGIONS.map(({ id, name }) => h('option', { value: id }, name)),
    ) as HTMLSelectElement;
    select.value = this.outletRegion;
    select.addEventListener('change', () => {
      this.outletRegion = select.value;
      if (this.country.kind === 'idle') this.render();
      else void this.loadCountry(this.country.country);
    });
    return h('label', { className: 'media-perspective-picker' }, h('span', {}, 'Outlets from'), select);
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
      nodes.push(h('div', { className: 'media-perspective-notice' }, 'Some feeds did not load. This view is partial.'));
    }
    const unlabelled = isFramingUnlabelled(perspective.groups);
    if (perspective.groups.length === 0) {
      const region = OUTLET_REGIONS.find(({ id }) => id === this.outletRegion)?.name;
      nodes.push(h('div', { className: 'media-perspective-empty' }, region
        ? `No outlet from ${region} covered ${countryName(perspective.subjectCountry)} in this window.`
        : `No outlet covered ${countryName(perspective.subjectCountry)} in this window.`));
    } else {
      if (unlabelled) nodes.push(h('div', { className: 'media-perspective-note' }, 'Framing is not labelled yet.'));
      nodes.push(...perspective.groups.map((group) =>
        h('article', { className: 'media-perspective-card' },
          h('div', { className: 'media-perspective-card-head' },
            h('span', { className: 'media-perspective-label' }, `Outlet country: ${group.homeCountry ? countryName(group.homeCountry) : 'Not recorded'}`),
            h('span', { className: 'media-perspective-meta' }, `${plural(group.outletCount, 'outlet')} · ${plural(group.headlineCount, 'headline')}`),
          ),
          h('div', { className: 'media-perspective-subhead' }, audienceLabel(group.audience)),
          unlabelled ? null : h('div', { className: 'media-perspective-framing' }, `Framing: ${describeFraming(group)}`),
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
        h('span', { className: 'media-perspective-subhead' }, 'No coverage from outlets in '),
        perspective.noCoverageCountries.map(countryName).join(', ')));
    }
    if (!this.outletRegion && perspective.groups.length > 0) {
      nodes.push(h('div', { className: 'media-perspective-note' }, 'Choose where outlets are from to see which countries had no coverage.'));
    }
    if (perspective.unattributedCount > 0) {
      nodes.push(h('div', { className: 'media-perspective-note' },
        `${plural(perspective.unattributedCount, 'headline')} came from outlets with no recorded home country.`));
    }
    const framingMethod = perspective.groups.find((group) => group.framing?.method)?.framing;
    nodes.push(this.renderMethod([
      `Headlines from the last ${perspective.windowHours} hours that mention ${countryName(perspective.subjectCountry)}, grouped by the outlet's home country and the audience it writes for.`,
      `Feeds read: ${perspective.feedCached} of ${perspective.feedTotal}.`,
      framingMethod
        ? `Framing labels: ${framingMethod.method}${framingMethod.model ? `, ${framingMethod.model}` : ''}${framingMethod.promptVersion ? `, prompt ${framingMethod.promptVersion}` : ''}.`
        : 'Framing labels: none yet.',
    ]));
    return nodes;
  }

  private renderMethod(lines: string[]): HTMLElement {
    return h('details', { className: 'media-perspective-method' },
      h('summary', {}, 'How this is built'),
      ...lines.map((line) => h('p', {}, line)),
    );
  }

  private renderUpgradeGate(): HTMLElement {
    const icon = h('div', { className: 'panel-locked-icon' });
    setTrustedHtml(icon, trustedHtml(lockSvg, 'static lock icon'));
    const cta = h('button', { type: 'button', className: 'panel-locked-cta' }, 'Upgrade to Pro');
    cta.dataset.dashboardInteraction = 'upgrade';
    cta.addEventListener('click', () => {
      import('@/services/upgrade-flow').then((m) => m.openUpgradePlans()).catch(() => {
        window.open('https://worldmonitor.app/pro', '_blank', 'noopener,noreferrer');
      });
    });
    return h('div', { className: 'panel-locked-state media-perspective-gate' },
      icon,
      h('div', { className: 'panel-locked-desc' }, 'Country coverage is part of Pro. See how outlets in each country covered any country, and where it had no coverage.'),
      cta,
    );
  }
}
