export type ThreatLevelLabel = 'critical' | 'high' | 'medium' | 'low' | 'info';

export const PROTO_TO_THREAT_LEVEL: Record<string, ThreatLevelLabel>;
export function protoThreatLevelToLabel(value: string | undefined | null): ThreatLevelLabel;
export function effectivePubDateMs(item: { pubDate?: Date | number | string; pubDateMissing?: boolean }): number;
