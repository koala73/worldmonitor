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

export type SignupLifecycleOverlayMode = 'd0' | 's0-confirm' | 's1-confirm' | 'soft-wall-confirm';

export interface SignupLifecycleOverlayDeps {
  startTrial: (source: 'd0' | 's0' | 's1' | 'soft_wall') => Promise<StartDigestTrialResult>;
  followCountry?: (code: string) => Promise<FollowMutationResult>;
  followBeat?: (beatId: BeatId) => Promise<FollowBeatResult>;
  markAction?: (action: LifecycleD0Action) => Promise<boolean>;
  openNotificationsSettings?: () => void;
}

export interface SignupLifecycleOverlayOptions {
  mode: SignupLifecycleOverlayMode;
  emailVerified: boolean;
  /** Most recently viewed country ISO-2 code; pre-selected for the 1-click trial CTA. */
  recentCountryCode?: string | null;
  /** Most recently interacted horizontal beat; pre-selected when opening on Beats. */
  recentBeatId?: BeatId | null;
  /** The account cannot start a trial: show this instead of the offer. */
  notice?: DigestTrialNotice | null;
  deps: SignupLifecycleOverlayDeps;
  onClose?: () => void;
}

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

export function mountSignupLifecycleOverlay(
  options: SignupLifecycleOverlayOptions,
): SignupLifecycleOverlayHandle {
  const doc = document;
  activeOverlayHandle?.close();
  activeOverlayHandle = null;
  doc.getElementById(SIGNUP_LIFECYCLE_OVERLAY_ID)?.remove();
  ensureStyles(doc);

  const isD0 = options.mode === 'd0';
  const trialSource: 'd0' | 's0' | 's1' | 'soft_wall' = isD0
    ? 'd0'
    : options.mode === 'soft-wall-confirm'
      ? 'soft_wall'
      : options.mode === 's1-confirm'
        ? 's1'
        : 's0';
  const umamiPrefix = isD0
    ? 'lifecycle-d0'
    : options.mode === 'soft-wall-confirm'
      ? 'lifecycle-soft-wall'
      : options.mode === 's1-confirm'
        ? 'lifecycle-s1'
        : 'lifecycle-s0';
  let trialStarted = false;
  let trialInFlight = false;

  const normalizedRecent = toIso2(options.recentCountryCode);
  let selectedCountryCode = normalizedRecent ?? (isD0 ? null : FEATURED_COUNTRIES[0]);
  const normalizedRecentBeat = normalizeBeatId(options.recentBeatId);
  const hasBeatFollow = isD0 && typeof options.deps.followBeat === 'function';
  const softWallBeatId =
    options.mode === 'soft-wall-confirm' && !normalizedRecent ? normalizedRecentBeat : null;
  let selectedBeatId = normalizedRecentBeat;
  // Default to Countries when the user just arrived from a Country Brief;
  // otherwise lead with Horizontal Beats when beat follow is wired.
  let activeFocusTab: 'beats' | 'countries' =
    hasBeatFollow && !normalizedRecent ? 'beats' : 'countries';
  const getCountryLabel = (code: string): string =>
    CURATED_COUNTRIES[code]?.name ?? iso2ToCountryName(code);
  const hasCountryFollow = typeof options.deps.followCountry === 'function';
  const getPrimaryCtaLabel = (): string => {
    if (activeFocusTab === 'beats' || softWallBeatId) {
      const beat = selectedBeatId && getBeat(selectedBeatId);
      if (beat) return `Start 7-day Pro Daily Brief for ${beat.shortLabel}`;
    } else if (hasCountryFollow && selectedCountryCode) {
      return `Start 7-day Pro Daily Brief for ${getCountryLabel(selectedCountryCode)}`;
    }
    return isD0 ? 'Start 7-day Pro Daily Brief (Global)' : 'Start 7-day Pro digest trial';
  };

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
    ? 'Start your 7-day Pro digest trial'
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
    ? 'Daily AI intelligence brief emailed every morning. No card required — it stops cleanly after day 7.'
    : 'Start one free 7-day trial of the daily Pro intelligence brief. No payment method is required and nothing bills after day 7.';

  // Trial section
  const trialSection = doc.createElement('div');
  trialSection.className = 'wm-lifecycle-section';
  const trialLabel = doc.createElement('p');
  trialLabel.className = 'wm-lifecycle-section-label';
  trialLabel.textContent = 'Pro daily brief trial';

  const facts = doc.createElement('ul');
  facts.className = 'wm-lifecycle-facts';
  for (const item of [
    hasBeatFollow || softWallBeatId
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
  if (selectedCountryCode) {
    startBtn.setAttribute('data-lifecycle-selected-country', selectedCountryCode);
  }
  if (selectedBeatId && (hasBeatFollow || softWallBeatId)) {
    startBtn.setAttribute('data-lifecycle-selected-beat', selectedBeatId);
  }
  startBtn.setAttribute(
    'data-umami-event',
    isD0 ? 'lifecycle-d0-start-trial' : `${umamiPrefix}-confirm-trial`,
  );
  startBtn.textContent = getPrimaryCtaLabel();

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
  card.append(header, subtitle, trialSection);

  // Replaces the offer with the account's trial state. Used when the account
  // is known to be ineligible before the overlay opens, and when a start is
  // refused, so the user never sees an offer followed by an error.
  const showNotice = (notice: DigestTrialNotice, moveFocus: boolean): void => {
    const copy = noticeCopy(notice);
    overlay.setAttribute('data-lifecycle-notice', notice.state);
    if (notice.state === 'active') dismissBtn.textContent = 'Go to dashboard';
    title.textContent = copy.title;
    subtitle.textContent = copy.body;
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
    if (moveFocus) subtitle.focus();
  };

  let ensureSelectedFocusFollowed: (() => Promise<FollowMutationResult | null>) | null = null;
  let retryD0BeatFollowAfterTrial: (() => Promise<BeatId | null>) | null = null;

  if (isD0 && options.deps.followCountry) {
    const followCountry = options.deps.followCountry;
    const followSection = doc.createElement('div');
    followSection.className = 'wm-lifecycle-section';
    const followLabel = doc.createElement('p');
    followLabel.className = 'wm-lifecycle-section-label';
    followLabel.textContent = 'Brief focus country (free — up to 3 followed)';

    const chips = doc.createElement('div');
    chips.className = 'wm-lifecycle-chips';
    const followStatus = doc.createElement('p');
    followStatus.className = 'wm-lifecycle-status';
    followStatus.setAttribute('aria-live', 'polite');

    const followedSet = new Set<string>();
    const inFlightCountries = new Map<string, Promise<void>>();
    const chipMap = new Map<string, HTMLButtonElement>();
    let followSeq = 0;

    const updateSelectedCountry = (code: string): void => {
      selectedCountryCode = code;
      startBtn.setAttribute('data-lifecycle-selected-country', code);
      if (!trialStarted && !trialInFlight) {
        startBtn.textContent = getPrimaryCtaLabel();
      }
      for (const [chipCode, btn] of chipMap.entries()) {
        const isSelected = chipCode === code;
        btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
        btn.classList.toggle('wm-lifecycle-chip--active', isSelected || followedSet.has(chipCode));
      }
    };

    const handleFollow = (code: string, name: string): Promise<void> => {
      updateSelectedCountry(code);
      if (closed || followedSet.has(code)) return Promise.resolve();
      const existing = inFlightCountries.get(code);
      if (existing) return existing;
      const seq = ++followSeq;
      const chipBtn = chipMap.get(code);
      if (chipBtn) chipBtn.disabled = true;
      followStatus.className = 'wm-lifecycle-status';
      followStatus.textContent = `Following ${name}...`;
      const promise = (async () => {
        let res: { ok: boolean; reason?: string };
        try {
          res = await followCountry(code);
        } catch {
          res = { ok: false };
        } finally {
          inFlightCountries.delete(code);
        }
        if (closed) return;
        if (res.ok) {
          followedSet.add(code);
          if (chipBtn) {
            chipBtn.classList.add('wm-lifecycle-chip--active');
            chipBtn.textContent = `✓ ${name}`;
            chipBtn.disabled = false;
          }
          if (seq === followSeq) {
            followStatus.className = 'wm-lifecycle-status wm-lifecycle-status--ok';
            followStatus.textContent = `${name} added to your watchlist.`;
          }
          void options.deps.markAction?.('country_followed');
        } else {
          if (chipBtn && !followedSet.has(code)) chipBtn.disabled = false;
          if (seq !== followSeq) return;
          if (res.reason === 'FREE_CAP') {
            followStatus.className = 'wm-lifecycle-status wm-lifecycle-status--warn';
            followStatus.textContent = 'Free accounts can follow up to 3 countries.';
          } else {
            followStatus.className = 'wm-lifecycle-status wm-lifecycle-status--error';
            followStatus.textContent = 'Could not follow that country right now. Try again in a moment.';
          }
        }
      })();
      inFlightCountries.set(code, promise);
      return promise;
    };

    const ensureCountryFollowed = async (): Promise<null> => {
      if (selectedCountryCode) {
        await handleFollow(selectedCountryCode, getCountryLabel(selectedCountryCode));
      }
      return null;
    };
    ensureSelectedFocusFollowed = ensureCountryFollowed;

    const featuredCountries: readonly string[] = FEATURED_COUNTRIES;
    const displayedCountries = selectedCountryCode && !featuredCountries.includes(selectedCountryCode)
      ? [selectedCountryCode, ...featuredCountries.slice(0, -1)]
      : featuredCountries;

    for (const code of displayedCountries) {
      const label = getCountryLabel(code);
      const chip = doc.createElement('button');
      chip.type = 'button';
      const isSelected = code === selectedCountryCode;
      chip.className = isSelected ? 'wm-lifecycle-chip wm-lifecycle-chip--active' : 'wm-lifecycle-chip';
      chip.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      chip.setAttribute('data-lifecycle-country', code);
      chip.setAttribute('data-umami-event', 'lifecycle-d0-follow-country');
      chip.textContent = label;
      chip.addEventListener('click', () => {
        void handleFollow(code, label);
      });
      chipMap.set(code, chip);
      chips.appendChild(chip);
    }

    const select = doc.createElement('select');
    select.className = 'wm-lifecycle-select';
    select.setAttribute('aria-label', 'Choose another country to follow');
    select.setAttribute('data-lifecycle-country-select', '');
    select.setAttribute('data-umami-event', 'lifecycle-d0-follow-country');
    const placeholder = doc.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Or choose any country...';
    select.appendChild(placeholder);

    const sortedCountries = Object.entries(CURATED_COUNTRIES)
      .map(([code, cfg]) => ({ code, name: cfg.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const { code, name } of sortedCountries) {
      const opt = doc.createElement('option');
      opt.value = code;
      opt.textContent = name;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      const code = select.value;
      if (!code) return;
      const name = CURATED_COUNTRIES[code]?.name ?? code;
      select.value = '';
      void handleFollow(code, name);
    });

    if (hasBeatFollow && options.deps.followBeat) {
      const followBeat = options.deps.followBeat;
      const tabsWrap = doc.createElement('div');
      tabsWrap.className = 'wm-lifecycle-focus-tabs';
      tabsWrap.setAttribute('role', 'tablist');

      const beatsTabBtn = doc.createElement('button');
      beatsTabBtn.type = 'button';
      beatsTabBtn.className = 'wm-lifecycle-chip';
      beatsTabBtn.setAttribute('role', 'tab');
      beatsTabBtn.setAttribute('data-lifecycle-focus-tab', 'beats');
      beatsTabBtn.textContent = 'Beats (Global)';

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
      const beatChips = doc.createElement('div');
      beatChips.className = 'wm-lifecycle-chips';
      const beatTagline = doc.createElement('p');
      beatTagline.className = 'wm-lifecycle-focus-tagline';
      beatTagline.textContent = selectedBeatId ? getBeat(selectedBeatId)?.tagline ?? '' : '';

      const followedBeatsSet = new Set<BeatId>();
      const inFlightBeats = new Map<BeatId, Promise<void>>();
      const beatChipMap = new Map<BeatId, HTMLButtonElement>();
      let confirmedBeatId = selectedBeatId;
      let beatSeq = 0;

      const updateSelectedBeat = (id: BeatId | null): void => {
        selectedBeatId = id;
        if (id) {
          startBtn.setAttribute('data-lifecycle-selected-beat', id);
        } else {
          startBtn.removeAttribute('data-lifecycle-selected-beat');
        }
        beatTagline.textContent = id ? getBeat(id)?.tagline ?? '' : '';
        if (!trialStarted && !trialInFlight && activeFocusTab === 'beats') {
          startBtn.textContent = getPrimaryCtaLabel();
        }
        for (const [chipId, btn] of beatChipMap.entries()) {
          const isSelected = chipId === id;
          btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
          btn.classList.toggle('wm-lifecycle-chip--active', isSelected || followedBeatsSet.has(chipId));
        }
      };

      const handleFollowBeat = (id: BeatId): Promise<void> => {
        if (closed || followedBeatsSet.has(id)) {
          confirmedBeatId = id;
          updateSelectedBeat(id);
          return Promise.resolve();
        }
        const existing = inFlightBeats.get(id);
        if (existing) return existing;
        updateSelectedBeat(id);
        const seq = ++beatSeq;
        const beatLabel = getBeat(id)?.label ?? id;
        const chipBtn = beatChipMap.get(id);
        if (chipBtn) chipBtn.disabled = true;
        followStatus.className = 'wm-lifecycle-status';
        followStatus.textContent = `Following ${beatLabel}...`;
        const promise = (async () => {
          let res: FollowBeatResult;
          try {
            res = await followBeat(id);
          } catch {
            res = { ok: false, reason: 'UNAVAILABLE' };
          } finally {
            inFlightBeats.delete(id);
          }
          if (closed) return;
          if (res.ok) {
            followedBeatsSet.add(id);
            confirmedBeatId = id;
            if (chipBtn) {
              chipBtn.classList.add('wm-lifecycle-chip--active');
              chipBtn.textContent = `✓ ${beatLabel}`;
              chipBtn.disabled = false;
            }
            if (seq === beatSeq) {
              followStatus.className = 'wm-lifecycle-status wm-lifecycle-status--ok';
              followStatus.textContent = `${beatLabel} saved to your beats.`;
            }
            void options.deps.markAction?.('beat_followed');
          } else {
            if (chipBtn && !followedBeatsSet.has(id)) chipBtn.disabled = false;
            if (selectedBeatId === id) {
              updateSelectedBeat(confirmedBeatId);
            }
            if (seq !== beatSeq) return;
            if (res.reason === 'FREE_CAP') {
              followStatus.className = 'wm-lifecycle-status wm-lifecycle-status--warn';
              followStatus.textContent = `Free accounts can follow ${FREE_TIER_BEAT_LIMIT} global beat (Pro unlocks all ${FLAGSHIP_BEATS.length}).`;
            } else {
              followStatus.className = 'wm-lifecycle-status wm-lifecycle-status--error';
              followStatus.textContent = 'Could not follow that beat right now. Try again in a moment.';
            }
          }
        })();
        inFlightBeats.set(id, promise);
        return promise;
      };

      for (const beat of FLAGSHIP_BEATS) {
        const chip = doc.createElement('button');
        chip.type = 'button';
        const isSelected = beat.id === selectedBeatId;
        chip.className = isSelected ? 'wm-lifecycle-chip wm-lifecycle-chip--active' : 'wm-lifecycle-chip';
        chip.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
        chip.setAttribute('data-lifecycle-beat', beat.id);
        chip.setAttribute('data-umami-event', 'lifecycle-d0-follow-beat');
        chip.textContent = beat.label;
        chip.addEventListener('click', () => {
          void handleFollowBeat(beat.id);
        });
        beatChipMap.set(beat.id, chip);
        beatChips.appendChild(chip);
      }
      beatsPane.append(beatChips, beatTagline);

      const countriesPane = doc.createElement('div');
      countriesPane.setAttribute('data-lifecycle-pane', 'countries');
      countriesPane.append(chips, select);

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
        activeFocusTab = tab;
        const onBeats = tab === 'beats';
        beatsTabBtn.classList.toggle('wm-lifecycle-chip--active', onBeats);
        beatsTabBtn.setAttribute('aria-selected', onBeats ? 'true' : 'false');
        beatsTabBtn.tabIndex = onBeats ? 0 : -1;
        countriesTabBtn.classList.toggle('wm-lifecycle-chip--active', !onBeats);
        countriesTabBtn.setAttribute('aria-selected', !onBeats ? 'true' : 'false');
        countriesTabBtn.tabIndex = onBeats ? -1 : 0;
        beatsPane.hidden = !onBeats;
        countriesPane.hidden = onBeats;
        followLabel.textContent = onBeats
          ? `Brief focus beat (free — ${FREE_TIER_BEAT_LIMIT} global beat, Pro unlocks all ${FLAGSHIP_BEATS.length})`
          : 'Brief focus country (free — up to 3 followed)';
        if (!trialStarted && !trialInFlight) {
          startBtn.textContent = getPrimaryCtaLabel();
        }
      };

      beatsTabBtn.addEventListener('click', () => applyFocusTab('beats'));
      countriesTabBtn.addEventListener('click', () => applyFocusTab('countries'));
      // Two tabs, so every arrow key moves to the other one; Home/End pick the ends.
      tabsWrap.addEventListener('keydown', (event) => {
        let next: 'beats' | 'countries' | null = null;
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          next = activeFocusTab === 'beats' ? 'countries' : 'beats';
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
      applyFocusTab(activeFocusTab);

      let pendingPostTrialBeatId: BeatId | null = null;
      ensureSelectedFocusFollowed = async () => {
        pendingPostTrialBeatId = null;
        if (activeFocusTab === 'beats') {
          const requestedBeat = selectedBeatId;
          if (!requestedBeat) return null;
          await handleFollowBeat(requestedBeat);
          if (!followedBeatsSet.has(requestedBeat)) {
            pendingPostTrialBeatId = requestedBeat;
          }
          return null;
        }
        return ensureCountryFollowed();
      };
      retryD0BeatFollowAfterTrial = async () => {
        if (!pendingPostTrialBeatId || closed) return null;
        const requestedBeat = pendingPostTrialBeatId;
        pendingPostTrialBeatId = null;
        await handleFollowBeat(requestedBeat);
        return followedBeatsSet.has(requestedBeat) ? null : requestedBeat;
      };

      followSection.append(followLabel, tabsWrap, beatsPane, countriesPane, followStatus);
    } else {
      followSection.append(followLabel, chips, select, followStatus);
    }
    card.appendChild(followSection);
  } else if (!softWallBeatId && options.deps.followCountry) {
    const followCountry = options.deps.followCountry;
    ensureSelectedFocusFollowed = async () => {
      if (closed || !selectedCountryCode) return null;
      return followCountry(selectedCountryCode);
    };
  }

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
  const initialDismissLabel = isD0 ? 'Continue with free account' : 'Go to dashboard';
  dismissBtn.textContent = initialDismissLabel;

  footer.append(settingsBtn, dismissBtn);
  card.appendChild(footer);
  overlay.appendChild(card);

  startBtn.addEventListener('click', async () => {
    if (closed || trialInFlight || startBtn.disabled) return;
    trialInFlight = true;
    startBtn.disabled = true;
    startBtn.textContent = 'Starting trial...';
    dismissBtn.textContent = 'Go to dashboard';
    trialStatus.className = 'wm-lifecycle-status';
    trialStatus.textContent = '';

    let result: StartDigestTrialResult;
    let preFollowFailureReason: string | null = null;
    try {
      try {
        const preFollowResult = await ensureSelectedFocusFollowed?.();
        if (preFollowResult && !preFollowResult.ok) {
          preFollowFailureReason = preFollowResult.reason;
        }
      } catch {
        // Never block trial activation if pre-follow fails.
        if (!isD0 && hasCountryFollow) {
          preFollowFailureReason = 'UNKNOWN';
        }
      }
      if (closed) return;
      result = await options.deps.startTrial(trialSource);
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
      trialStarted = true;
      void options.deps.markAction?.('trial_started');
      let failedBeatId: BeatId | null = null;
      if (softWallBeatId && options.deps.followBeat) {
        try {
          const beatRes = await options.deps.followBeat(softWallBeatId);
          if (!beatRes.ok) failedBeatId = softWallBeatId;
        } catch {
          failedBeatId = softWallBeatId;
        }
      } else if (retryD0BeatFollowAfterTrial) {
        try {
          failedBeatId = await retryD0BeatFollowAfterTrial();
        } catch {
          failedBeatId = selectedBeatId;
        }
      }
      if (closed) return;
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
      } else if (preFollowFailureReason !== null && selectedCountryCode) {
        const countryName = getCountryLabel(selectedCountryCode);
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
    if (closed) return;

    dismissBtn.textContent = initialDismissLabel;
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
      startBtn.textContent = getPrimaryCtaLabel();
    }
  });

  let closed = false;
  if (options.notice) showNotice(options.notice, false);
  const focusTrap = createFocusTrap(overlay, {
    onEscape: () => dismiss(),
    initialFocus: options.notice || startBtn.disabled ? dismissBtn : startBtn,
  });

  let handle!: SignupLifecycleOverlayHandle;
  const closeWithoutDismiss = (): void => {
    if (closed) return;
    closed = true;
    if (activeOverlayHandle === handle) activeOverlayHandle = null;
    focusTrap.deactivate();
    overlay.remove();
    options.onClose?.();
  };

  const dismiss = (): void => {
    if (closed) return;
    void options.deps.markAction?.('dismissed');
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
