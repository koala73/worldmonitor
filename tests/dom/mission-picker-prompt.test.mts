import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createMissionPickerPopover,
  getMissionCountryJumpOptions,
  getMissionPickerGroups,
} from '@/components/mission-picker-popover';
import {
  getMissionPreset,
} from '@/services/mission-presets';

describe('createMissionPickerPopover (DOM)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders plain-language first-visit intents, quick country jump, collapsed More views, and Keep default view on auto-open', () => {
    const onSelectPreset = vi.fn();
    const onSelectCountry = vi.fn();
    const onReset = vi.fn();
    const onDismiss = vi.fn();

    const groups = getMissionPickerGroups({ variant: 'full', includeFocusLocked: false });
    const countryJump = getMissionCountryJumpOptions();

    const handle = createMissionPickerPopover({
      activePreset: null,
      groups,
      countryJump,
      mobile: true,
      trigger: 'auto',
      onSelectPreset,
      onSelectCountry,
      onReset,
      onDismiss,
    });
    document.body.appendChild(handle.element);

    expect(handle.element.getAttribute('role')).toBe('dialog');
    expect(handle.element.getAttribute('aria-label')).toBe('Mission presets');
    expect(handle.element.getAttribute('data-reload-policy')).toBe('safe');
    expect(handle.element.classList.contains('mission-preset-popover--mobile')).toBe(true);
    expect(handle.element.classList.contains('mission-preset-popover--mobile-auto')).toBe(true);
    expect(handle.element.textContent).toContain('What do you want to watch?');

    const primaryCards = handle.element.querySelectorAll('.mission-preset-popover__list--primary .mission-preset-card');
    expect(Array.from(primaryCards).map((el) => el.getAttribute('data-mission-id'))).toEqual([
      'osint-newsroom',
      'macro-market-watch',
      'crisis-desk',
      'country-watcher',
    ]);
    expect(primaryCards[0]?.textContent).toContain('Breaking World News');
    expect(primaryCards[1]?.textContent).toContain('Markets & Macro');
    expect(primaryCards[2]?.textContent).toContain('Crisis & Security');
    expect(primaryCards[3]?.textContent).toContain('Track a Country');

    // Pro-locked protective-travel is excluded for free/signed-out first-timers.
    expect(handle.element.querySelector('[data-mission-id="protective-travel"]')).toBeNull();

    // Secondary views start collapsed on auto-open and expand on click.
    const moreToggle = handle.element.querySelector<HTMLButtonElement>('[data-mission-more-toggle]');
    const moreList = handle.element.querySelector<HTMLElement>('[data-mission-more-list]');
    expect(moreToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(moreList?.hidden).toBe(true);
    moreToggle?.click();
    expect(moreToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(moreList?.hidden).toBe(false);

    // Inline quick country jump opens a Country Brief in one tap.
    const uaChip = handle.element.querySelector<HTMLButtonElement>('[data-mission-country="UA"]');
    expect(uaChip).not.toBeNull();
    uaChip?.click();
    expect(onSelectCountry).toHaveBeenCalledWith('UA', 'Ukraine');

    // Select dropdown opens any curated country.
    const select = handle.element.querySelector<HTMLSelectElement>('[data-mission-country-select]');
    expect(select).not.toBeNull();
    select!.value = 'JP';
    select!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(onSelectCountry).toHaveBeenCalledWith('JP', 'Japan');

    // Explicit dismissals report their exact reason.
    handle.element.querySelector<HTMLButtonElement>('[data-mission-keep-default]')?.click();
    expect(onDismiss).toHaveBeenLastCalledWith('keep-default');

    handle.element.querySelector<HTMLButtonElement>('[data-mission-close]')?.click();
    expect(onDismiss).toHaveBeenLastCalledWith('close');

    handle.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onDismiss).toHaveBeenLastCalledWith('escape');

    handle.destroy();
  });

  it('expands More views by default on manual open and exposes Reset when active or manual', () => {
    const groups = getMissionPickerGroups({ variant: 'full', includeFocusLocked: true });
    const countryJump = getMissionCountryJumpOptions();
    const onSelectPreset = vi.fn();
    const onReset = vi.fn();

    const handle = createMissionPickerPopover({
      activePreset: getMissionPreset('supply-chain-risk'),
      groups,
      countryJump,
      mobile: false,
      trigger: 'manual',
      onSelectPreset,
      onSelectCountry: vi.fn(),
      onReset,
      onDismiss: vi.fn(),
    });
    document.body.appendChild(handle.element);

    const moreToggle = handle.element.querySelector<HTMLButtonElement>('[data-mission-more-toggle]');
    const moreList = handle.element.querySelector<HTMLElement>('[data-mission-more-list]');
    expect(moreToggle?.getAttribute('aria-expanded')).toBe('true');
    expect(moreList?.hidden).toBe(false);
    expect(handle.element.querySelector('[data-mission-id="protective-travel"]')).not.toBeNull();
    expect(handle.element.querySelector('[data-mission-keep-default]')).toBeNull();

    handle.element.querySelector<HTMLButtonElement>('[data-mission-id="supply-chain-risk"]')?.click();
    expect(onSelectPreset).toHaveBeenCalledWith('supply-chain-risk');

    handle.element.querySelector<HTMLButtonElement>('[data-mission-reset]')?.click();
    expect(onReset).toHaveBeenCalledTimes(1);

    handle.destroy();
  });

  it('does not hijack Escape dispatched on another open modal outside the popover', () => {
    const groups = getMissionPickerGroups({ variant: 'full', includeFocusLocked: false });
    const countryJump = getMissionCountryJumpOptions();
    const onDismiss = vi.fn();

    const handle = createMissionPickerPopover({
      activePreset: null,
      groups,
      countryJump,
      mobile: false,
      trigger: 'auto',
      onSelectPreset: vi.fn(),
      onSelectCountry: vi.fn(),
      onReset: vi.fn(),
      onDismiss,
    });
    document.body.appendChild(handle.element);

    const otherModal = document.createElement('div');
    otherModal.setAttribute('role', 'dialog');
    const modalEscapeSeen = vi.fn();
    document.addEventListener('keydown', modalEscapeSeen);
    document.body.appendChild(otherModal);

    otherModal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(modalEscapeSeen).toHaveBeenCalledTimes(1);

    document.removeEventListener('keydown', modalEscapeSeen);
    handle.destroy();
  });

  it('starts collapsed as a compact bar on mobile auto-open and expands on click (#12093)', () => {
    const groups = getMissionPickerGroups({ variant: 'full', includeFocusLocked: false });
    const countryJump = getMissionCountryJumpOptions();
    const onLayoutChange = vi.fn();
    const onDismiss = vi.fn();

    const handle = createMissionPickerPopover({
      activePreset: null,
      groups,
      countryJump,
      mobile: true,
      trigger: 'auto',
      onSelectPreset: vi.fn(),
      onSelectCountry: vi.fn(),
      onReset: vi.fn(),
      onDismiss,
      onLayoutChange,
    });
    document.body.appendChild(handle.element);

    const expandBtn = handle.element.querySelector<HTMLButtonElement>('[data-mission-expand]');
    const body = handle.element.querySelector<HTMLElement>('[data-mission-body]');
    expect(handle.element.classList.contains('mission-preset-popover--mobile-collapsed')).toBe(true);
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.getAttribute('aria-expanded')).toBe('false');
    expect(body?.hidden).toBe(true);

    expandBtn?.focus();
    expandBtn?.click();
    expect(handle.element.classList.contains('mission-preset-popover--mobile-collapsed')).toBe(false);
    expect(expandBtn?.getAttribute('aria-expanded')).toBe('true');
    expect(expandBtn?.hidden).toBe(true);
    expect(body?.hidden).toBe(false);
    expect(handle.element.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(expandBtn);
    expect(onLayoutChange).toHaveBeenCalledTimes(1);

    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onDismiss).toHaveBeenCalledWith('escape');

    handle.destroy();
  });

  it('does not start collapsed on manual mobile open or desktop auto-open (#12093)', () => {
    const groups = getMissionPickerGroups({ variant: 'full', includeFocusLocked: false });
    const countryJump = getMissionCountryJumpOptions();

    const manualMobile = createMissionPickerPopover({
      activePreset: null,
      groups,
      countryJump,
      mobile: true,
      trigger: 'manual',
      onSelectPreset: vi.fn(),
      onSelectCountry: vi.fn(),
      onReset: vi.fn(),
      onDismiss: vi.fn(),
    });
    expect(manualMobile.element.classList.contains('mission-preset-popover--mobile-collapsed')).toBe(false);
    expect(manualMobile.element.querySelector('[data-mission-expand]')).toBeNull();
    expect(manualMobile.element.querySelector<HTMLElement>('[data-mission-body]')?.hidden).toBe(false);
    manualMobile.destroy();

    const autoDesktop = createMissionPickerPopover({
      activePreset: null,
      groups,
      countryJump,
      mobile: false,
      trigger: 'auto',
      onSelectPreset: vi.fn(),
      onSelectCountry: vi.fn(),
      onReset: vi.fn(),
      onDismiss: vi.fn(),
    });
    expect(autoDesktop.element.classList.contains('mission-preset-popover--mobile-collapsed')).toBe(false);
    expect(autoDesktop.element.querySelector('[data-mission-expand]')).toBeNull();
    expect(autoDesktop.element.querySelector<HTMLElement>('[data-mission-body]')?.hidden).toBe(false);
    autoDesktop.destroy();
  });
});
