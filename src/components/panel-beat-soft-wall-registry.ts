export interface PanelBeatSoftWallHandle {
  readonly element: HTMLElement;
  refresh(): void;
  destroy(): void;
}

export type PanelBeatSoftWallFactory = (options: {
  panelId: string;
  contentEl: HTMLElement;
  isPanelSuppressed: () => boolean;
  onRestoreFocus: () => void;
}) => PanelBeatSoftWallHandle | null;

let registeredFactory: PanelBeatSoftWallFactory | null = null;

export function registerPanelBeatSoftWallFactory(factory: PanelBeatSoftWallFactory | null): void {
  registeredFactory = factory;
}

export function unregisterPanelBeatSoftWallFactory(factory: PanelBeatSoftWallFactory): void {
  if (registeredFactory === factory) {
    registeredFactory = null;
  }
}

export function createRegisteredPanelBeatSoftWall(
  options: Parameters<PanelBeatSoftWallFactory>[0],
): PanelBeatSoftWallHandle | null {
  return registeredFactory ? registeredFactory(options) : null;
}
