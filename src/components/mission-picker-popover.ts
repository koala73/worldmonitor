import type {
  MissionCountryJumpOption,
  MissionPickerGroups,
  MissionPickerItem,
  MissionPreset,
  MissionPresetId,
} from '@/services/mission-presets';
import type {
  MissionPickerDismissReason,
  MissionPickerTrigger,
} from '@/services/analytics';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { declareOverlay } from '@/utils/open-modal';
import { escapeHtml } from '@/utils/sanitize';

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
  const mobileClasses = mobile
    ? ` mission-preset-popover--mobile${trigger === 'auto' ? ' mission-preset-popover--mobile-auto' : ''}`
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
        ${showReset ? '<button type="button" class="mission-preset-reset" data-mission-reset>Reset</button>' : ''}
        <button type="button" class="mission-preset-close" data-mission-close aria-label="Close mission presets">×</button>
      </div>
    </div>
    <div class="mission-preset-popover__list mission-preset-popover__list--primary">${primaryHtml}</div>
    ${secondarySection}
    ${footerSection}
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
