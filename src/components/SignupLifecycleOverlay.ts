import productFacts from '../../shared/product-facts.generated.json';
import { CURATED_COUNTRIES } from '@/config/countries';
import {
  FLAGSHIP_BEATS,
  FREE_TIER_BEAT_LIMIT,
  getBeat,
  normalizeBeatId,
  type BeatId,
} from '../../shared/beats';
import { iso2ToCountryName, toIso2 } from '@/utils/country-codes';
import { WEB_APP_ORIGIN } from '@/config/web-origin';
import { getLocale } from '@/services/i18n';
import { getReactivationHref } from '@/services/billing-state';
import { openExternalUrl } from '@/services/external-navigation';
import type { FollowBeatResult } from '@/services/followed-beats';
import type { FollowMutationResult } from '@/services/followed-countries';
import {
  digestTrialNoticeFromResult,
  type DigestTrialNotice,
  type LifecycleD0Action,
  type StartDigestTrialResult,
} from '@/services/signup-lifecycle';
import { createFocusTrap } from '@/utils/focus-trap';
import { declareOverlay } from '@/utils/open-modal';

export const SIGNUP_LIFECYCLE_OVERLAY_ID = 'wm-signup-lifecycle-overlay';
const STYLE_ID = 'wm-signup-lifecycle-style';
const FEATURED_COUNTRIES = ['US', 'UA', 'IR', 'IL', 'CN', 'TW'] as const;

export interface D0FollowDeps {
  followCountry: (code: string) => Promise<FollowMutationResult>;
  followBeat: (beatId: BeatId) => Promise<FollowBeatResult>;
  canShowProOffer?: () => boolean;
  onProOfferShown?: () => void;
  onProOfferVisible?: () => void;
  markAction?: (action: LifecycleD0Action) => Promise<boolean>;
  openNotificationsSettings?: () => void;
}

export interface TrialConfirmDeps {
  startTrial: (source: 's0' | 's1' | 'soft_wall') => Promise<StartDigestTrialResult>;
  followCountry?: (code: string) => Promise<FollowMutationResult>;
  followBeat?: (beatId: BeatId) => Promise<FollowBeatResult>;
  openNotificationsSettings?: () => void;
}

interface OverlayBaseOptions {
  /** Most recently viewed country ISO-2 code, offered as the one-click choice. */
  recentCountryCode?: string | null;
  /** Most recently interacted horizontal beat, offered as the one-click choice. */
  recentBeatId?: BeatId | null;
  onClose?: () => void;
}

/**
 * The Day-0 screen: follow a country or a beat. It has no `startTrial`, because
 * the server refuses a trial for an account under 48 hours old.
 */
export interface D0FollowOptions extends OverlayBaseOptions {
  mode: 'd0';
  /** Countries and beats the account already follows; shown as followed. */
  followedCountryCodes?: readonly string[];
  followedBeatIds?: readonly string[];
  deps: D0FollowDeps;
}

export interface TrialConfirmOptions extends OverlayBaseOptions {
  mode: 's0-confirm' | 's1-confirm' | 'soft-wall-confirm';
  emailVerified: boolean;
  /** The account cannot start a trial: show this instead of the offer. */
  notice?: DigestTrialNotice | null;
  deps: TrialConfirmDeps;
}

export type SignupLifecycleOverlayOptions = D0FollowOptions | TrialConfirmOptions;

export interface SignupLifecycleOverlayHandle {
  readonly element: HTMLElement;
  readonly isConnected: boolean;
  remove(): void;
  close(): void;
}

const OVERLAY_CSS = `
.wm-lifecycle-overlay {
  position: fixed;
  inset: 0;
  z-index: 10050;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(5, 8, 12, 0.78);
  backdrop-filter: blur(4px);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
}
.wm-lifecycle-card {
  width: 100%;
  max-width: 480px;
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
  background: var(--bg-panel, #0f1318);
  border: 1px solid var(--border-subtle, #232a35);
  border-top: 3px solid #4ade80;
  border-radius: 6px;
  color: var(--text-primary, #e6edf3);
  box-shadow: 0 20px 56px rgba(0, 0, 0, 0.6);
  padding: 22px 24px 20px;
}
.wm-lifecycle-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}
.wm-lifecycle-kicker {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: #4ade80;
  margin: 0 0 6px;
}
.wm-lifecycle-title {
  font-size: 19px;
  font-weight: 700;
  line-height: 1.25;
  margin: 0;
  color: #ffffff;
}
.wm-lifecycle-close {
  flex: none;
  background: transparent;
  border: 1px solid #2a3340;
  border-radius: 4px;
  color: #9ba7b4;
  width: 30px;
  height: 30px;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.wm-lifecycle-close:hover,
.wm-lifecycle-close:focus-visible {
  color: #ffffff;
  border-color: #4b5a6e;
  outline: none;
}
.wm-lifecycle-subtitle:focus {
  outline: none;
}
.wm-lifecycle-subtitle {
  font-size: 13px;
  line-height: 1.5;
  color: #9ba7b4;
  margin: 0 0 16px;
}
.wm-lifecycle-section {
  background: #141921;
  border: 1px solid #1f2732;
  border-radius: 5px;
  padding: 14px 16px;
  margin-bottom: 12px;
}
.wm-lifecycle-section-label {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: #7d8998;
  margin: 0 0 8px;
}
.wm-lifecycle-example {
  border-top: 1px solid #34404f;
  padding-top: 14px;
  margin-top: 12px;
}
.wm-lifecycle-example p {
  margin: 6px 0 12px;
  font-size: var(--fs-body);
  line-height: 1.45;
  color: #e6edf3;
}
.wm-lifecycle-facts {
  margin: 0 0 12px;
  padding-left: 16px;
  font-size: 13px;
  line-height: 1.5;
  color: #cdd6df;
}
.wm-lifecycle-facts li {
  margin-bottom: 4px;
}
a.wm-lifecycle-primary {
  display: block;
  box-sizing: border-box;
  text-align: center;
  text-decoration: none;
}
.wm-lifecycle-primary {
  width: 100%;
  background: #4ade80;
  color: #08100b;
  border: none;
  border-radius: 4px;
  padding: 10px 14px;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.03em;
  cursor: pointer;
}
.wm-lifecycle-primary:hover:not(:disabled) {
  background: #6ee79a;
}
.wm-lifecycle-primary[hidden] {
  display: none;
}
.wm-lifecycle-primary[data-lifecycle-follow] {
  margin-top: 10px;
}
.wm-lifecycle-primary:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.wm-lifecycle-cta-note {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 8px 0 0;
  font-size: calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));
  line-height: 1.45;
  color: #9ba7b4;
}
.wm-lifecycle-cta-note[hidden] {
  display: none;
}
.wm-lifecycle-cta-tag {
  flex: none;
  padding: 1px 5px;
  border: 1px solid rgba(74, 222, 128, 0.4);
  border-radius: var(--radius-sm);
  background: rgba(74, 222, 128, 0.12);
  color: #4ade80;
  font-size: calc(var(--fs-2xs) * var(--wm-panel-effective-scale, 1));
  font-weight: var(--fw-strong);
  line-height: 1.34;
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
}
.wm-lifecycle-status {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.45;
  color: #9ba7b4;
  min-height: 16px;
}
.wm-lifecycle-status--ok {
  color: #4ade80;
}
.wm-lifecycle-status--warn {
  color: #f59e0b;
}
.wm-lifecycle-status--error {
  color: #f87171;
}
.wm-lifecycle-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}
.wm-lifecycle-focus-tabs {
  display: inline-flex;
  gap: 4px;
  margin-bottom: 10px;
}
.wm-lifecycle-focus-tagline {
  margin: 0 0 8px;
  font-size: var(--fs-sm);
  line-height: 1.4;
  color: var(--text-muted);
}
.wm-lifecycle-focus-tagline:empty {
  display: none;
}
.wm-lifecycle-chip {
  background: #1b222d;
  border: 1px solid #2b3544;
  border-radius: 4px;
  color: #d6dfe8;
  padding: 6px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.wm-lifecycle-chip:hover:not(:disabled),
.wm-lifecycle-chip:focus-visible {
  border-color: #4ade80;
  color: #ffffff;
  outline: none;
}
.wm-lifecycle-chip--active {
  background: rgba(74, 222, 128, 0.14);
  border-color: #4ade80;
  color: #4ade80;
}
.wm-lifecycle-select {
  width: 100%;
  background: #0d1117;
  color: #e6edf3;
  border: 1px solid #2b3544;
  border-radius: 4px;
  padding: 8px 10px;
  font-size: 12px;
}
.wm-lifecycle-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 14px;
}
.wm-lifecycle-link {
  background: transparent;
  border: none;
  color: #8b97a6;
  font-size: 12px;
  padding: 6px 0;
  cursor: pointer;
  text-decoration: underline;
}
.wm-lifecycle-link:hover {
  color: #ffffff;
}
.wm-lifecycle-dismiss {
  background: #202a37;
  border: 1px solid #7c8b9d;
  border-radius: 4px;
  color: #f0f4f8;
  font-size: 12px;
  font-weight: 600;
  padding: 9px 14px;
  cursor: pointer;
}
.wm-lifecycle-dismiss:hover {
  background: #303d4e;
  color: #ffffff;
}
.wm-lifecycle-dismiss:focus-visible {
  outline: 2px solid var(--text-primary, #e6edf3);
  outline-offset: 2px;
}
@media (max-width: 520px) {
  .wm-lifecycle-overlay {
    align-items: flex-end;
    padding: 0;
  }
  .wm-lifecycle-card {
    max-width: 100%;
    border-radius: 10px 10px 0 0;
    padding: 18px 16px 20px;
  }
}
`;

function ensureStyles(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = OVERLAY_CSS;
  doc.head.appendChild(style);
}

function formatExpiryDate(ms: number): string {
  const d = new Date(ms);
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function noticeCopy(notice: DigestTrialNotice): { title: string; body: string } {
  switch (notice.state) {
    case 'active':
      return {
        title: 'Your Pro digest trial is already active',
        body: `Daily briefs go to your verified account email until ${formatExpiryDate(notice.endsAt)}.`,
      };
    case 'ended':
      return {
        title: 'Your Pro digest trial has ended',
        body: `It ended on ${formatExpiryDate(notice.endsAt)}. Each account gets one trial. Upgrade to Pro to keep the daily brief.`,
      };
    case 'used':
      return {
        title: 'You have already used your Pro digest trial',
        body: 'Each account gets one 7-day trial.',
      };
    case 'ineligible':
      return {
        title: 'The Pro digest trial is not available for this account',
        body: notice.message,
      };
  }
}

let activeOverlayHandle: SignupLifecycleOverlayHandle | null = null;
let focusTabsInstance = 0;

const getCountryLabel = (code: string): string =>
  CURATED_COUNTRIES[code]?.name ?? iso2ToCountryName(code);

/** The parts of the dialog frame that a mode's own section changes. */
interface OverlayShell {
  readonly overlay: HTMLElement;
  readonly card: HTMLElement;
  readonly title: HTMLElement;
  readonly subtitle: HTMLElement;
  readonly dismissBtn: HTMLButtonElement;
  stopObservingOffer?: () => void;
  isClosed(): boolean;
}

const BEAT_QUESTIONS: Record<BeatId, string> = {
  energy: 'Which oil supply disruptions this week could push prices higher?',
  shipping: 'Which shipping routes face delays this week? Show me the sources.',
  commodities: 'Which supply disruptions could affect critical mineral prices?',
  conflict: 'Which airspace closures could force airlines to reroute today?',
  cyber: 'Which recent internet outages affected more than one country?',
  macro: 'Which currencies moved most this week, and what drove the moves?',
};

interface FollowPickerConfig<Id extends string> {
  kind: 'country' | 'beat';
  items: ReadonlyArray<{ id: Id; label: string }>;
  followed: Set<Id>;
  /** Offered by the follow button before anything is clicked. */
  initialChoice: Id | null;
  labelOf: (id: Id) => string;
  question: (id: Id) => string;
  follow: (id: Id) => Promise<{ ok: boolean; reason?: string }>;
  action: LifecycleD0Action;
  capMessage: string;
  /** Called on each render with the choice on offer, or the one followed last. */
  onRender?: (current: Id | null) => void;
}

/**
 * Appends the Day-0 follow section and returns the element to focus first. A chip follows on click. When the visitor arrived
 * from a Country Brief or a beat panel, that choice is preselected and the
 * follow button takes it in one click; otherwise the button stays hidden.
 */
function createD0FollowSection(options: D0FollowOptions, shell: OverlayShell): HTMLElement {
  const doc = document;
  const { deps } = options;
  const recentCountry = toIso2(options.recentCountryCode);
  const recentBeat = normalizeBeatId(options.recentBeatId);
  const followedCountries = new Set(options.followedCountryCodes ?? []);
  const followedBeats = new Set<BeatId>();
  for (const raw of options.followedBeatIds ?? []) {
    const id = normalizeBeatId(raw);
    if (id) followedBeats.add(id);
  }

  const section = doc.createElement('div');
  section.className = 'wm-lifecycle-section';
  const label = doc.createElement('p');
  label.className = 'wm-lifecycle-section-label';
  const status = doc.createElement('p');
  status.className = 'wm-lifecycle-status';
  status.setAttribute('aria-live', 'polite');
  const followBtn = doc.createElement('button');
  followBtn.type = 'button';
  followBtn.className = 'wm-lifecycle-primary';
  followBtn.setAttribute('data-lifecycle-follow', '');

  // The line under the chips reports the latest click, whichever tab it was on.
  let statusSeq = 0;
  const setStatus = (text: string, tone = ''): void => {
    status.className = tone ? `wm-lifecycle-status wm-lifecycle-status--${tone}` : 'wm-lifecycle-status';
    status.textContent = text;
  };

  let offerShown = false;
  const showProOffer = (question: string): void => {
    if (offerShown || !deps.canShowProOffer?.()) return;
    const plan = productFacts.plans.find((p) => p.planKey === 'pro_monthly' && p.currentForCheckout && p.billingPeriod === 'monthly');
    if (!plan?.price) return;
    const price = new Intl.NumberFormat(getLocale(), { style: 'currency', currency: plan.priceCurrency }).format(plan.price);
    const example = doc.createElement('div');
    example.className = 'wm-lifecycle-example';
    const heading = doc.createElement('strong');
    heading.className = 'wm-lifecycle-kicker';
    heading.textContent = 'Ask WM Analyst with Pro';
    const prompt = doc.createElement('p');
    prompt.textContent = `“${question}”`;
    const link = doc.createElement('a');
    link.className = 'wm-lifecycle-primary';
    link.href = new URL(getReactivationHref(plan.planKey), plan.url).href;
    link.textContent = `View Pro · ${price}/month`;
    link.setAttribute('data-umami-event', 'lifecycle-d0-follow-pro-click');
    example.append(heading, prompt, link);
    section.append(example);
    shell.dismissBtn.textContent = 'Continue for free';
    offerShown = true;
    deps.onProOfferShown?.();
    // Keep the historical render count separate from actual viewport reach.
    if (!deps.onProOfferVisible || typeof IntersectionObserver === 'undefined') return;
    const observe = (): void => {
      observer.disconnect();
      if (!doc.hidden) observer.observe(link);
    };
    const observer = new IntersectionObserver((entries) => {
      if (!shell.stopObservingOffer || doc.hidden || shell.isClosed() || !entries.some(e => e.intersectionRatio >= 0.5)) return;
      shell.stopObservingOffer();
      shell.stopObservingOffer = undefined;
      if (deps.canShowProOffer?.()) deps.onProOfferVisible?.();
    }, { threshold: 0.5 });
    shell.stopObservingOffer = () => {
      observer.disconnect();
      doc.removeEventListener('visibilitychange', observe);
    };
    doc.addEventListener('visibilitychange', observe);
    observe();
  };

  const createPicker = <Id extends string>(config: FollowPickerConfig<Id>) => {
    const { followed, labelOf } = config;
    const inFlight = new Set<Id>();
    const chips = new Map<Id, HTMLButtonElement>();
    const chipsEl = doc.createElement('div');
    chipsEl.className = 'wm-lifecycle-chips';
    let choice = config.initialChoice && !followed.has(config.initialChoice) ? config.initialChoice : null;
    let lastFollowed: Id | null = null;

    const render = (): void => {
      for (const [id, chip] of chips) {
        const on = followed.has(id) || id === choice;
        chip.setAttribute('aria-pressed', on ? 'true' : 'false');
        chip.classList.toggle('wm-lifecycle-chip--active', on);
        chip.disabled = inFlight.has(id);
        if (followed.has(id)) chip.textContent = `✓ ${labelOf(id)}`;
      }
      config.onRender?.(choice ?? lastFollowed);
      renderFollowButton();
    };

    const follow = async (id: Id): Promise<void> => {
      if (shell.isClosed() || followed.has(id) || inFlight.has(id)) return;
      const name = labelOf(id);
      const seq = ++statusSeq;
      choice = id;
      inFlight.add(id);
      setStatus(`Following ${name}...`);
      render();
      let res: { ok: boolean; reason?: string };
      try {
        res = await config.follow(id);
      } catch {
        res = { ok: false };
      }
      inFlight.delete(id);
      if (shell.isClosed()) return;
      if (res.ok) {
        followed.add(id);
        lastFollowed = id;
        if (!offerShown) shell.dismissBtn.textContent = 'Go to dashboard';
        void deps.markAction?.(config.action);
        try {
          showProOffer(config.question(id));
        } catch {
          // Offer eligibility and analytics must never block a saved follow.
        }
      }
      // A refusal by the free limit cannot be retried, so it is not left selected.
      if (choice === id && (res.ok || res.reason === 'FREE_CAP')) choice = null;
      render();
      if (seq !== statusSeq) return;
      if (res.ok) {
        setStatus(`You now follow ${name}.`, 'ok');
      } else if (res.reason === 'FREE_CAP') {
        setStatus(config.capMessage, 'warn');
      } else {
        setStatus(`Could not follow that ${config.kind} right now. Try again in a moment.`, 'error');
      }
    };

    for (const { id, label: text } of config.items) {
      const chip = doc.createElement('button');
      chip.type = 'button';
      chip.className = 'wm-lifecycle-chip';
      chip.setAttribute(`data-lifecycle-${config.kind}`, id);
      chip.setAttribute('data-umami-event', `lifecycle-d0-follow-${config.kind}`);
      chip.textContent = text;
      chip.addEventListener('click', () => {
        void follow(id);
      });
      chips.set(id, chip);
      chipsEl.appendChild(chip);
    }

    return {
      chipsEl,
      render,
      follow,
      followChoice: () => (choice ? follow(choice) : Promise.resolve()),
      getChoice: () => (choice ? { id: choice as string, busy: inFlight.has(choice) } : null),
    };
  };

  const featured: readonly string[] = FEATURED_COUNTRIES;
  const countryCodes =
    recentCountry && !featured.includes(recentCountry)
      ? [recentCountry, ...featured.slice(0, -1)]
      : featured;
  const countryOptions = new Map<string, HTMLOptionElement>();
  const countries = createPicker<string>({
    kind: 'country',
    items: countryCodes.map((id) => ({ id, label: getCountryLabel(id) })),
    followed: followedCountries,
    initialChoice: recentCountry,
    labelOf: getCountryLabel,
    question: (id) => `What changed in ${getCountryLabel(id)} in the last 24 hours? Show me the sources.`,
    follow: deps.followCountry,
    action: 'country_followed',
    capMessage: 'Free accounts can follow up to 3 countries.',
    onRender: () => {
      for (const [code, opt] of countryOptions) {
        const on = followedCountries.has(code);
        opt.disabled = on;
        opt.textContent = on ? `✓ ${getCountryLabel(code)}` : getCountryLabel(code);
      }
    },
  });
  const beatTagline = doc.createElement('p');
  beatTagline.className = 'wm-lifecycle-focus-tagline';
  const beats = createPicker<BeatId>({
    kind: 'beat',
    items: FLAGSHIP_BEATS,
    followed: followedBeats,
    initialChoice: recentBeat,
    labelOf: (id) => getBeat(id)?.label ?? id,
    question: (id) => BEAT_QUESTIONS[id],
    follow: deps.followBeat,
    action: 'beat_followed',
    capMessage: `Free accounts can follow ${FREE_TIER_BEAT_LIMIT} beat (Pro unlocks all ${FLAGSHIP_BEATS.length}).`,
    onRender: (id) => {
      beatTagline.textContent = (id && getBeat(id)?.tagline) ?? '';
    },
  });

  // Countries first for someone who arrived from a Country Brief, else Beats.
  let activeTab: 'beats' | 'countries' = recentCountry ? 'countries' : 'beats';
  // Tabs whose follow was started from the follow button and is in flight, so a
  // chip click does not flash the button in and out.
  const followingFromButton = new Set<typeof activeTab>();

  function renderFollowButton(): void {
    const onBeats = activeTab === 'beats';
    const current = (onBeats ? beats : countries).getChoice();
    const show = current !== null && (!current.busy || followingFromButton.has(activeTab));
    followBtn.hidden = !show;
    if (!current) return;
    const name = onBeats
      ? getBeat(current.id)?.shortLabel ?? current.id
      : getCountryLabel(current.id);
    followBtn.disabled = current.busy;
    followBtn.textContent = current.busy ? `Following ${name}...` : `Follow ${name}`;
    followBtn.setAttribute('data-umami-event', `lifecycle-d0-follow-${onBeats ? 'beat' : 'country'}`);
  }

  followBtn.addEventListener('click', async () => {
    const tab = activeTab;
    if (followingFromButton.has(tab)) return;
    followingFromButton.add(tab);
    try {
      await (tab === 'beats' ? beats : countries).followChoice();
    } finally {
      followingFromButton.delete(tab);
    }
    if (shell.isClosed()) return;
    renderFollowButton();
    // Disabling or hiding the button drops its focus to the page.
    if (doc.activeElement === doc.body || doc.activeElement === followBtn) {
      (followBtn.hidden ? shell.dismissBtn : followBtn).focus();
    }
  });

  const select = doc.createElement('select');
  select.className = 'wm-lifecycle-select';
  select.setAttribute('aria-label', 'Choose another country to follow');
  select.setAttribute('data-lifecycle-country-select', '');
  select.setAttribute('data-umami-event', 'lifecycle-d0-follow-country');
  const placeholder = doc.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Or choose another country...';
  select.appendChild(placeholder);

  const sortedCountries = Object.entries(CURATED_COUNTRIES)
    .map(([code, cfg]) => ({ code, name: cfg.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const { code, name } of sortedCountries) {
    const opt = doc.createElement('option');
    opt.value = code;
    opt.textContent = name;
    countryOptions.set(code, opt);
    select.appendChild(opt);
  }
  select.addEventListener('change', () => {
    const code = select.value;
    if (!code) return;
    select.value = '';
    void countries.follow(code);
  });

  const tabsWrap = doc.createElement('div');
  tabsWrap.className = 'wm-lifecycle-focus-tabs';
  tabsWrap.setAttribute('role', 'tablist');

  const beatsTabBtn = doc.createElement('button');
  beatsTabBtn.type = 'button';
  beatsTabBtn.className = 'wm-lifecycle-chip';
  beatsTabBtn.setAttribute('role', 'tab');
  beatsTabBtn.setAttribute('data-lifecycle-focus-tab', 'beats');
  beatsTabBtn.textContent = 'Beats';

  const countriesTabBtn = doc.createElement('button');
  countriesTabBtn.type = 'button';
  countriesTabBtn.className = 'wm-lifecycle-chip';
  countriesTabBtn.setAttribute('role', 'tab');
  countriesTabBtn.setAttribute('data-lifecycle-focus-tab', 'countries');
  countriesTabBtn.textContent = 'Countries';

  tabsWrap.append(beatsTabBtn, countriesTabBtn);

  const beatsPane = doc.createElement('div');
  beatsPane.setAttribute('data-lifecycle-pane', 'beats');
  const tabIdBase = `wm-lifecycle-focus-${++focusTabsInstance}`;
  beatsTabBtn.id = `${tabIdBase}-beats-tab`;
  countriesTabBtn.id = `${tabIdBase}-countries-tab`;
  beatsPane.append(beats.chipsEl, beatTagline);

  const countriesPane = doc.createElement('div');
  countriesPane.setAttribute('data-lifecycle-pane', 'countries');
  countriesPane.append(countries.chipsEl, select);

  for (const [tabBtn, pane, name] of [
    [beatsTabBtn, beatsPane, 'beats'],
    [countriesTabBtn, countriesPane, 'countries'],
  ] as const) {
    pane.id = `${tabIdBase}-${name}-panel`;
    pane.setAttribute('role', 'tabpanel');
    pane.setAttribute('aria-labelledby', tabBtn.id);
    tabBtn.setAttribute('aria-controls', pane.id);
  }

  const applyFocusTab = (tab: 'beats' | 'countries'): void => {
    activeTab = tab;
    const onBeats = tab === 'beats';
    beatsTabBtn.classList.toggle('wm-lifecycle-chip--active', onBeats);
    beatsTabBtn.setAttribute('aria-selected', onBeats ? 'true' : 'false');
    beatsTabBtn.tabIndex = onBeats ? 0 : -1;
    countriesTabBtn.classList.toggle('wm-lifecycle-chip--active', !onBeats);
    countriesTabBtn.setAttribute('aria-selected', !onBeats ? 'true' : 'false');
    countriesTabBtn.tabIndex = onBeats ? -1 : 0;
    beatsPane.hidden = !onBeats;
    countriesPane.hidden = onBeats;
    label.textContent = onBeats
      ? `Beats (free: ${FREE_TIER_BEAT_LIMIT}, Pro unlocks all ${FLAGSHIP_BEATS.length})`
      : 'Countries (free: up to 3)';
    renderFollowButton();
  };

  beatsTabBtn.addEventListener('click', () => applyFocusTab('beats'));
  countriesTabBtn.addEventListener('click', () => applyFocusTab('countries'));
  // Two tabs, so every arrow key moves to the other one; Home/End pick the ends.
  tabsWrap.addEventListener('keydown', (event) => {
    let next: 'beats' | 'countries' | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      next = activeTab === 'beats' ? 'countries' : 'beats';
    } else if (event.key === 'Home') {
      next = 'beats';
    } else if (event.key === 'End') {
      next = 'countries';
    }
    if (!next) return;
    event.preventDefault();
    applyFocusTab(next);
    (next === 'beats' ? beatsTabBtn : countriesTabBtn).focus();
  });
  countries.render();
  beats.render();
  applyFocusTab(activeTab);

  section.append(label, tabsWrap, beatsPane, countriesPane, followBtn, status);
  shell.card.appendChild(section);
  // With nothing preselected there is no default action: focus the text, not
  // the exit, so Enter does not dismiss the screen.
  return followBtn.hidden ? shell.subtitle : followBtn;
}

const TRIAL_CONFIRM_SOURCES = {
  's0-confirm': { source: 's0', umamiPrefix: 'lifecycle-s0' },
  's1-confirm': { source: 's1', umamiPrefix: 'lifecycle-s1' },
  'soft-wall-confirm': { source: 'soft_wall', umamiPrefix: 'lifecycle-soft-wall' },
} as const;

/**
 * Appends the trial offer behind the S0/S1 email links and the soft-wall
 * prompts, and returns the element to focus first.
 */
function createTrialConfirmSection(options: TrialConfirmOptions, shell: OverlayShell): HTMLElement {
  const doc = document;
  const { deps } = options;
  const { source: trialSource, umamiPrefix } = TRIAL_CONFIRM_SOURCES[options.mode];
  const recentCountry = toIso2(options.recentCountryCode);
  const countryCode = recentCountry ?? FEATURED_COUNTRIES[0];
  const softWallBeatId =
    options.mode === 'soft-wall-confirm' && !recentCountry
      ? normalizeBeatId(options.recentBeatId)
      : null;
  let startLabel = 'Start 7-day Pro digest trial';
  if (softWallBeatId) {
    startLabel = `Start 7-day Pro Daily Brief for ${getBeat(softWallBeatId)?.shortLabel ?? softWallBeatId}`;
  } else if (deps.followCountry) {
    startLabel = `Start 7-day Pro Daily Brief for ${getCountryLabel(countryCode)}`;
  }
  let trialInFlight = false;

  const trialSection = doc.createElement('div');
  trialSection.className = 'wm-lifecycle-section';
  const trialLabel = doc.createElement('p');
  trialLabel.className = 'wm-lifecycle-section-label';
  trialLabel.textContent = 'Pro daily brief trial';

  const facts = doc.createElement('ul');
  facts.className = 'wm-lifecycle-facts';
  for (const item of [
    softWallBeatId
      ? 'Morning AI brief synthesized across global events and your followed beats & countries'
      : 'Morning AI brief synthesized across global events and your followed countries',
    'Sent to your verified account email automatically — no extra setup',
    'Locks back to the free plan after 7 days unless you choose Pro',
  ]) {
    const li = doc.createElement('li');
    li.textContent = item;
    facts.appendChild(li);
  }

  const startBtn = doc.createElement('button');
  startBtn.type = 'button';
  startBtn.className = 'wm-lifecycle-primary';
  startBtn.setAttribute('data-lifecycle-start-trial', '');
  startBtn.setAttribute('data-lifecycle-selected-country', countryCode);
  if (softWallBeatId) {
    startBtn.setAttribute('data-lifecycle-selected-beat', softWallBeatId);
  }
  startBtn.setAttribute('data-umami-event', `${umamiPrefix}-confirm-trial`);
  startBtn.textContent = startLabel;

  // The price terms sit under the button as their own line instead of a
  // parenthetical at the end of the label; aria-describedby keeps them in
  // what a screen reader announces for the button.
  const ctaNote = doc.createElement('p');
  ctaNote.id = 'wm-lifecycle-cta-note';
  ctaNote.className = 'wm-lifecycle-cta-note';
  const ctaNoteTag = doc.createElement('span');
  ctaNoteTag.className = 'wm-lifecycle-cta-tag';
  ctaNoteTag.textContent = 'Free';
  ctaNote.append(ctaNoteTag, doc.createTextNode('No card · stops by itself after 7 days'));
  startBtn.setAttribute('aria-describedby', ctaNote.id);

  const trialStatus = doc.createElement('p');
  trialStatus.className = 'wm-lifecycle-status';
  trialStatus.setAttribute('aria-live', 'polite');

  if (!options.emailVerified) {
    startBtn.disabled = true;
    trialStatus.className = 'wm-lifecycle-status wm-lifecycle-status--warn';
    trialStatus.textContent = 'Verify your account email address first to start the 7-day digest trial.';
  }

  trialSection.append(trialLabel, facts, startBtn, ctaNote, trialStatus);
  shell.card.appendChild(trialSection);

  // Replaces the offer with the account's trial state. Used when the account
  // is known to be ineligible before the overlay opens, and when a start is
  // refused, so the user never sees an offer followed by an error.
  const showNotice = (notice: DigestTrialNotice, moveFocus: boolean): void => {
    const copy = noticeCopy(notice);
    shell.overlay.setAttribute('data-lifecycle-notice', notice.state);
    shell.title.textContent = copy.title;
    shell.subtitle.textContent = copy.body;
    if (notice.state === 'ended') {
      const proLink = doc.createElement('a');
      proLink.className = 'wm-lifecycle-primary';
      // Absolute, and opened like the other upgrade links, so the desktop
      // app (tauri://localhost) reaches the public plans page.
      proLink.href = `${WEB_APP_ORIGIN}/pro#pricing`;
      proLink.addEventListener('click', (event) => {
        event.preventDefault();
        void openExternalUrl(proLink.href);
      });
      proLink.setAttribute('data-lifecycle-pro-plans', '');
      proLink.setAttribute('data-umami-event', `${umamiPrefix}-trial-ended-pro`);
      proLink.textContent = 'See Pro plans';
      trialSection.replaceWith(proLink);
    } else {
      trialSection.remove();
    }
    // After a refused start the clicked button is gone (and a disabled button
    // may already have dropped focus): move focus to the explanation so a
    // screen reader says why the offer went away.
    if (moveFocus) shell.subtitle.focus();
  };

  startBtn.addEventListener('click', async () => {
    if (shell.isClosed() || trialInFlight || startBtn.disabled) return;
    trialInFlight = true;
    startBtn.disabled = true;
    startBtn.textContent = 'Starting trial...';
    trialStatus.className = 'wm-lifecycle-status';
    trialStatus.textContent = '';

    let result: StartDigestTrialResult;
    let preFollowFailureReason: string | null = null;
    try {
      try {
        if (!softWallBeatId && deps.followCountry) {
          const preFollowResult = await deps.followCountry(countryCode);
          if (!preFollowResult.ok) preFollowFailureReason = preFollowResult.reason;
        }
      } catch {
        // Never block trial activation if pre-follow fails.
        preFollowFailureReason = 'UNKNOWN';
      }
      if (shell.isClosed()) return;
      result = await deps.startTrial(trialSource);
    } catch {
      result = {
        ok: false,
        code: 'UNKNOWN',
        message: 'Could not start the digest trial right now. Please try again.',
        terminal: false,
      };
    } finally {
      trialInFlight = false;
    }

    if (result.ok) {
      let failedBeatId: BeatId | null = null;
      if (softWallBeatId && deps.followBeat) {
        try {
          const beatRes = await deps.followBeat(softWallBeatId);
          if (!beatRes.ok) failedBeatId = softWallBeatId;
        } catch {
          failedBeatId = softWallBeatId;
        }
      }
      if (shell.isClosed()) return;
      startBtn.textContent = '7-day Pro digest trial active';
      ctaNote.hidden = true;
      trialStatus.className = 'wm-lifecycle-status wm-lifecycle-status--ok';
      const expiry = formatExpiryDate(result.endsAt);
      const baseText = result.pausedRealtimeAlerts
        ? `Trial active through ${expiry}. Daily digests are enabled and your existing real-time alerts are paused until the trial ends.`
        : `Trial active through ${expiry}. Your first daily Pro brief will arrive to your verified account email.`;
      if (failedBeatId !== null) {
        const beatLabel = getBeat(failedBeatId)?.label ?? getBeat(failedBeatId)?.shortLabel ?? failedBeatId;
        trialStatus.textContent = `${baseText} ${beatLabel} could not be added right now — you can follow it in Notification Settings.`;
      } else if (preFollowFailureReason !== null) {
        const countryName = getCountryLabel(countryCode);
        const followNote =
          preFollowFailureReason === 'FREE_CAP'
            ? ` ${countryName} was not added because your watchlist is full — unfollow a country in its Country Brief to make room.`
            : ` ${countryName} could not be added to your watchlist right now — you can follow it from its Country Brief.`;
        trialStatus.textContent = `${baseText}${followNote}`;
      } else {
        trialStatus.textContent = baseText;
      }
      return;
    }
    if (shell.isClosed()) return;

    const notice = digestTrialNoticeFromResult(result);
    if (notice) {
      showNotice(notice, true);
      return;
    }
    trialStatus.className = 'wm-lifecycle-status wm-lifecycle-status--error';
    trialStatus.textContent = result.message;
    if (result.terminal) {
      startBtn.disabled = true;
      startBtn.textContent = 'Trial unavailable';
      ctaNote.hidden = true;
    } else {
      startBtn.disabled = false;
      startBtn.textContent = startLabel;
    }
  });

  if (options.notice) showNotice(options.notice, false);
  return options.notice || startBtn.disabled ? shell.dismissBtn : startBtn;
}

export function mountSignupLifecycleOverlay(
  options: SignupLifecycleOverlayOptions,
): SignupLifecycleOverlayHandle {
  const doc = document;
  activeOverlayHandle?.close();
  activeOverlayHandle = null;
  doc.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
  ensureStyles(doc);

  const isD0 = options.mode === 'd0';
  const umamiPrefix = options.mode === 'd0' ? 'lifecycle-d0' : TRIAL_CONFIRM_SOURCES[options.mode].umamiPrefix;

  const overlay = doc.createElement('div');
  overlay.id = SIGNUP_LIFECYCLE_OVERLAY_ID;
  overlay.className = 'wm-lifecycle-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'wm-lifecycle-title');
  declareOverlay(overlay, { reload: 'blocking' });

  const card = doc.createElement('div');
  card.className = 'wm-lifecycle-card';

  const header = doc.createElement('div');
  header.className = 'wm-lifecycle-header';
  const headingWrap = doc.createElement('div');
  const kicker = doc.createElement('p');
  kicker.className = 'wm-lifecycle-kicker';
  kicker.textContent = isD0 ? 'Account ready' : '7-day Pro digest trial';
  const title = doc.createElement('h2');
  title.id = 'wm-lifecycle-title';
  title.className = 'wm-lifecycle-title';
  title.textContent = isD0
    ? 'Follow a country or a beat'
    : 'Confirm your 7-day Pro digest trial';
  headingWrap.append(kicker, title);

  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wm-lifecycle-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.setAttribute('data-umami-event', `${umamiPrefix}-close`);
  closeBtn.textContent = '×';
  header.append(headingWrap, closeBtn);

  const subtitle = doc.createElement('p');
  subtitle.id = 'wm-lifecycle-subtitle';
  subtitle.className = 'wm-lifecycle-subtitle';
  subtitle.tabIndex = -1;
  overlay.setAttribute('aria-describedby', subtitle.id);
  subtitle.textContent = isD0
    ? 'A beat is a topic, such as shipping or energy. To get alerts for what you follow, open Notification settings.'
    : 'Start one free 7-day trial of the daily Pro intelligence brief. No payment method is required and nothing bills after day 7.';

  // Footer
  const footer = doc.createElement('div');
  footer.className = 'wm-lifecycle-footer';
  const settingsBtn = doc.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'wm-lifecycle-link';
  settingsBtn.setAttribute('data-umami-event', `${umamiPrefix}-open-notifications`);
  settingsBtn.textContent = 'Notification settings';
  settingsBtn.addEventListener('click', () => {
    closeWithoutDismiss();
    options.deps.openNotificationsSettings?.();
  });

  const dismissBtn = doc.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'wm-lifecycle-dismiss';
  dismissBtn.setAttribute('data-lifecycle-dismiss', '');
  dismissBtn.setAttribute('data-umami-event', `${umamiPrefix}-dismiss`);
  dismissBtn.textContent = isD0 ? 'Continue with free account' : 'Go to dashboard';

  footer.append(settingsBtn, dismissBtn);

  let closed = false;
  const shell: OverlayShell = { overlay, card, title, subtitle, dismissBtn, isClosed: () => closed };
  card.append(header, subtitle);
  overlay.appendChild(card);
  const initialFocus = options.mode === 'd0'
    ? createD0FollowSection(options, shell)
    : createTrialConfirmSection(options, shell);
  card.appendChild(footer);

  const focusTrap = createFocusTrap(overlay, {
    onEscape: () => dismiss(),
    initialFocus,
  });

  let handle!: SignupLifecycleOverlayHandle;
  const closeWithoutDismiss = (): void => {
    if (closed) return;
    closed = true;
    shell.stopObservingOffer?.();
    if (activeOverlayHandle === handle) activeOverlayHandle = null;
    focusTrap.deactivate();
    overlay.remove();
    options.onClose?.();
  };

  const dismiss = (): void => {
    if (closed) return;
    if (options.mode === 'd0') void options.deps.markAction?.('dismissed');
    closeWithoutDismiss();
  };

  closeBtn.addEventListener('click', dismiss);
  dismissBtn.addEventListener('click', dismiss);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) dismiss();
  });

  doc.body.appendChild(overlay);
  focusTrap.activate();

  handle = {
    element: overlay,
    get isConnected() {
      return overlay.isConnected;
    },
    remove: closeWithoutDismiss,
    close: closeWithoutDismiss,
  };
  activeOverlayHandle = handle;
  return handle;
}
