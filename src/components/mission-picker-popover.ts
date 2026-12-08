import { CURATED_COUNTRIES } from '@/config/countries';
import { SITE_VARIANT } from '@/config/variant';
import {
  getMissionPresetsForVariant,
  type MissionPreset,
  type MissionPresetId,
} from '@/services/mission-presets';
import type {
  MissionPickerDismissReason,
  MissionPickerTrigger,
} from '@/services/analytics';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { declareOverlay } from '@/utils/open-modal';
import { escapeHtml } from '@/utils/sanitize';

export interface MissionPickerItem {
  preset: MissionPreset;
  displayLabel: string;
  displayDescription: string;
  primary: boolean;
}

export interface MissionPickerGroups {
  primary: MissionPickerItem[];
  secondary: MissionPickerItem[];
}

export interface MissionCountryJumpOption {
  code: string;
  name: string;
}

const PRIMARY_INTENT_PRESENTATION: ReadonlyArray<{
  id: MissionPresetId;
  displayLabel: string;
  displayDescription: string;
}> = [
  {
    id: 'osint-newsroom',
    displayLabel: 'Breaking World News',
    displayDescription: 'Live headlines, regional feeds, webcams, and world events.',
  },
  {
    id: 'macro-market-watch',
    displayLabel: 'Markets & Macro',
    displayDescription: 'Equities, commodities, macro signals, and market breadth.',
  },
  {
    id: 'crisis-desk',
    displayLabel: 'Crisis & Security',
    displayDescription: 'Active conflicts, military posture, instability, and alerts.',
  },
  {
    id: 'country-watcher',
    displayLabel: 'Track a Country',
    displayDescription: 'Instability, sanctions, advisories, and risk in one view.',
  },
];

const FEATURED_COUNTRY_JUMP_CODES = ['US', 'UA', 'IR', 'IL', 'CN', 'TW'] as const;

export function getMissionPickerGroups(options: {
  variant?: string;
  includeFocusLocked?: boolean;
} = {}): MissionPickerGroups {
  const variant = options.variant ?? SITE_VARIANT;
  const includeFocusLocked = options.includeFocusLocked ?? false;
  const available = getMissionPresetsForVariant(variant).filter(
    (preset) => includeFocusLocked || !preset.requiresFocus,
  );
  const byId = new Map(available.map((preset) => [preset.id, preset]));
  const primary: MissionPickerItem[] = [];
  const primaryIds = new Set<MissionPresetId>();

  for (const spec of PRIMARY_INTENT_PRESENTATION) {
    const preset = byId.get(spec.id);
    if (!preset) continue;
    primaryIds.add(preset.id);
    primary.push({
      preset,
      displayLabel: spec.displayLabel,
      displayDescription: spec.displayDescription,
      primary: true,
    });
  }

  const secondary: MissionPickerItem[] = available
    .filter((preset) => !primaryIds.has(preset.id))
    .map((preset) => ({
      preset,
      displayLabel: preset.label,
      displayDescription: preset.description,
      primary: false,
    }));

  return { primary, secondary };
}

export function getMissionCountryJumpOptions(): {
  featured: MissionCountryJumpOption[];
  all: MissionCountryJumpOption[];
} {
  const featured: MissionCountryJumpOption[] = [];
  for (const code of FEATURED_COUNTRY_JUMP_CODES) {
    const config = CURATED_COUNTRIES[code];
    if (config) featured.push({ code, name: config.name });
  }
  const all: MissionCountryJumpOption[] = Object.entries(CURATED_COUNTRIES)
    .map(([code, config]) => ({ code, name: config.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { featured, all };
}

export interface MissionPickerPopoverOptions {
  activePreset: MissionPreset | null;
  groups: MissionPickerGroups;
  countryJump: {
    featured: MissionCountryJumpOption[];
    all: MissionCountryJumpOption[];
  };
  mobile: boolean;
  trigger: MissionPickerTrigger;
  onSelectPreset: (presetId: MissionPresetId) => void;
  onSelectCountry: (code: string, name: string) => void;
  onReset: () => void;
  onDismiss: (reason: MissionPickerDismissReason) => void;
  onLayoutChange?: () => void;
}

export interface MissionPickerPopoverHandle {
  element: HTMLDivElement;
  destroy: () => void;
}

const SHORT_CHIP_LABELS: Record<string, string> = {
  US: 'US',
};

function renderPresetCard(item: MissionPickerItem, activeId: MissionPresetId | null): string {
  const selected = activeId === item.preset.id;
  return `
    <button
      type="button"
      class="mission-preset-card${selected ? ' selected' : ''}"
      data-mission-id="${escapeHtml(item.preset.id)}"
      aria-pressed="${selected ? 'true' : 'false'}"
    >
      <span class="mission-preset-card__icon" aria-hidden="true">${escapeHtml(item.preset.icon)}</span>
      <span class="mission-preset-card__body">
        <strong>${escapeHtml(item.displayLabel)}</strong>
        <small>${escapeHtml(item.displayDescription)}</small>
      </span>
      <span class="mission-preset-card__check" aria-hidden="true">${selected ? '✓' : ''}</span>
    </button>
  `;
}

function renderCountryJump(countryJump: MissionPickerPopoverOptions['countryJump']): string {
  const chips = countryJump.featured.map((country) => {
    const chipLabel = SHORT_CHIP_LABELS[country.code] ?? country.name;
    return `
      <button
        type="button"
        class="mission-country-jump__chip"
        data-mission-country="${escapeHtml(country.code)}"
        data-mission-country-name="${escapeHtml(country.name)}"
        aria-label="Open ${escapeHtml(country.name)} Country Brief"
      >${escapeHtml(chipLabel)}</button>
    `;
  }).join('');

  const options = countryJump.all.map((country) => (
    `<option value="${escapeHtml(country.code)}">${escapeHtml(country.name)}</option>`
  )).join('');

  return `
    <div class="mission-country-jump" role="group" aria-label="Quick Country Brief">
      <div class="mission-country-jump__row">
        <span class="mission-country-jump__label">Quick Country Brief</span>
        <select
          class="mission-country-jump__select"
          data-mission-country-select
          aria-label="Jump to any country brief"
        >
          <option value="">More countries…</option>
          ${options}
        </select>
      </div>
      <div class="mission-country-jump__chips">${chips}</div>
    </div>
  `;
}

export function createMissionPickerPopover(
  options: MissionPickerPopoverOptions,
): MissionPickerPopoverHandle {
  const {
    activePreset,
    groups,
    countryJump,
    mobile,
    trigger,
    onSelectPreset,
    onSelectCountry,
    onReset,
    onDismiss,
    onLayoutChange,
  } = options;

  const popover = document.createElement('div');
  const initiallyCollapsed = mobile && trigger === 'auto' && !activePreset;
  const mobileClasses = mobile
    ? ` mission-preset-popover--mobile${trigger === 'auto' ? ' mission-preset-popover--mobile-auto' : ''}${initiallyCollapsed ? ' mission-preset-popover--mobile-collapsed' : ''}`
    : '';
  popover.className = `mission-preset-popover${mobileClasses}`;
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', 'Mission presets');
  // Auto-opens after first paint for preset-less visitors and holds no
  // unsaved input — reload guards may safely refresh the page.
  declareOverlay(popover, { reload: 'safe' });
  popover.tabIndex = -1;

  const activeId = activePreset?.id ?? null;
  const activeInSecondary = groups.secondary.some((item) => item.preset.id === activeId);
  const initiallyExpanded = trigger !== 'auto' || activeInSecondary;
  const showReset = Boolean(activePreset) || trigger !== 'auto';
  const showKeepDefault = !activePreset;

  const primaryHtml = groups.primary.map((item) => {
    const card = renderPresetCard(item, activeId);
    if (item.preset.id === 'country-watcher') {
      return `${card}${renderCountryJump(countryJump)}`;
    }
    return card;
  }).join('');

  const secondarySection = groups.secondary.length > 0
    ? `
      <div class="mission-preset-more">
        <button
          type="button"
          class="mission-preset-more-toggle"
          data-mission-more-toggle
          aria-expanded="${initiallyExpanded ? 'true' : 'false'}"
          aria-controls="missionMoreViewsList"
        >
          <span>More views (${groups.secondary.length})</span>
          <span class="mission-preset-more-toggle__chevron" aria-hidden="true">${initiallyExpanded ? '▾' : '▸'}</span>
        </button>
        <div
          id="missionMoreViewsList"
          class="mission-preset-popover__list mission-preset-popover__list--secondary"
          data-mission-more-list
          ${initiallyExpanded ? '' : 'hidden'}
        >${groups.secondary.map((item) => renderPresetCard(item, activeId)).join('')}</div>
      </div>
    `
    : '';

  const footerSection = showKeepDefault
    ? `
      <div class="mission-preset-popover__footer">
        <button type="button" class="mission-preset-keep-default" data-mission-keep-default>
          Keep default view
        </button>
      </div>
    `
    : '';

  const eyebrow = activePreset ? 'Active view' : 'Start with a view';
  const heading = activePreset ? activePreset.label : 'What do you want to watch?';

  setTrustedHtml(popover, trustedHtml(`
    <div class="mission-preset-popover__header">
      <div>
        <span>${escapeHtml(eyebrow)}</span>
        <strong>${escapeHtml(heading)}</strong>
      </div>
      <div class="mission-preset-popover__actions">
        ${initiallyCollapsed ? '<button type="button" class="mission-preset-expand" data-mission-expand aria-expanded="false" aria-controls="missionPresetBody">Choose</button>' : ''}
        ${showReset ? '<button type="button" class="mission-preset-reset" data-mission-reset>Reset</button>' : ''}
        <button type="button" class="mission-preset-close" data-mission-close aria-label="Close mission presets">×</button>
      </div>
    </div>
    <div id="missionPresetBody" class="mission-preset-popover__body" data-mission-body ${initiallyCollapsed ? 'hidden' : ''}>
      <div class="mission-preset-popover__list mission-preset-popover__list--primary">${primaryHtml}</div>
      ${secondarySection}
      ${footerSection}
    </div>
  `, 'Mission preset popover renders static preset metadata and curated country names with escaped values'));

  const countryNameByCode = new Map(countryJump.all.map((entry) => [entry.code, entry.name]));

  const handleClose = () => onDismiss('close');
  const handleKeepDefault = () => onDismiss('keep-default');
  const handleKeydown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    onDismiss('escape');
  };

  popover.querySelector('[data-mission-close]')?.addEventListener('click', handleClose);
  popover.querySelector('[data-mission-keep-default]')?.addEventListener('click', handleKeepDefault);
  popover.querySelector('[data-mission-reset]')?.addEventListener('click', onReset);
  popover.addEventListener('keydown', handleKeydown);

  popover.querySelectorAll<HTMLButtonElement>('[data-mission-id]').forEach((button) => {
    button.addEventListener('click', () => {
      const presetId = button.dataset.missionId as MissionPresetId | undefined;
      if (presetId) onSelectPreset(presetId);
    });
  });

  popover.querySelectorAll<HTMLButtonElement>('[data-mission-country]').forEach((button) => {
    button.addEventListener('click', () => {
      const code = button.dataset.missionCountry;
      if (!code) return;
      const name = button.dataset.missionCountryName || countryNameByCode.get(code) || code;
      onSelectCountry(code, name);
    });
  });

  const countrySelect = popover.querySelector<HTMLSelectElement>('[data-mission-country-select]');
  countrySelect?.addEventListener('change', () => {
    const code = countrySelect.value;
    if (!code) return;
    const name = countryNameByCode.get(code) ?? code;
    onSelectCountry(code, name);
  });

  const expandBtn = popover.querySelector<HTMLButtonElement>('[data-mission-expand]');
  const bodyEl = popover.querySelector<HTMLElement>('[data-mission-body]');
  expandBtn?.addEventListener('click', () => {
    if (!bodyEl) return;
    popover.classList.remove('mission-preset-popover--mobile-collapsed');
    bodyEl.hidden = false;
    expandBtn.setAttribute('aria-expanded', 'true');
    if (document.activeElement === expandBtn) {
      const nextFocus = bodyEl.querySelector<HTMLElement>('button:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')
        ?? popover.querySelector<HTMLElement>('[data-mission-close]');
      nextFocus?.focus();
    }
    expandBtn.hidden = true;
    onLayoutChange?.();
  });

  const moreToggle = popover.querySelector<HTMLButtonElement>('[data-mission-more-toggle]');
  const moreList = popover.querySelector<HTMLElement>('[data-mission-more-list]');
  moreToggle?.addEventListener('click', () => {
    if (!moreList) return;
    const nextExpanded = moreList.hidden;
    moreList.hidden = !nextExpanded;
    moreToggle.setAttribute('aria-expanded', nextExpanded ? 'true' : 'false');
    const chevron = moreToggle.querySelector('.mission-preset-more-toggle__chevron');
    if (chevron) chevron.textContent = nextExpanded ? '▾' : '▸';
    onLayoutChange?.();
  });

  return {
    element: popover,
    destroy: () => {
      popover.removeEventListener('keydown', handleKeydown);
      popover.remove();
    },
  };
}
