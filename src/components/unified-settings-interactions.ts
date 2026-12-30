type SettingsToggleControl = Pick<HTMLElement, 'dataset' | 'focus'>;

export function restoreSettingsToggleFocus(
  shouldRestore: boolean,
  controls: Iterable<SettingsToggleControl>,
  dataKey: 'panel' | 'source',
  value: string,
): void {
  if (!shouldRestore) return;
  for (const control of controls) {
    if (control.dataset[dataKey] === value) {
      control.focus();
      return;
    }
  }
}

export function getPanelToggleA11yState(
  locked: boolean,
  enabled: boolean,
  displayName: string,
): { role: 'switch' | null; ariaChecked: string | null; ariaLabel: string | null } {
  if (locked) {
    return {
      role: null,
      ariaChecked: null,
      ariaLabel: `Upgrade to Pro to use ${displayName}`,
    };
  }
  return {
    role: 'switch',
    ariaChecked: String(enabled),
    ariaLabel: null,
  };
}
