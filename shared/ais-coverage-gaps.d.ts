export const AIS_COVERAGE_GAPS: Readonly<Record<string, readonly string[]>>;
export const RELAY_CHOKEPOINT_IDS: Readonly<Record<string, string>>;
export function lacksAisCoverage(chokepointId: string, sources: readonly string[] | undefined): boolean;
export function relayChokepointLacksAisCoverage(name: string, sources: readonly string[] | undefined): boolean;
