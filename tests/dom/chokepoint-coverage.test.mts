import { describe, expect, it, vi } from 'vitest';

vi.mock('@/services/i18n', () => ({ t: (key: string) => key }));

const { onlyNavigationWarningsMissing, chokepointCoverageWarning } = await import(
  '../../src/services/supply-chain/chokepoint-coverage'
);

type Row = Parameters<typeof onlyNavigationWarningsMissing>[0][number];

function row(overrides: Partial<Row>): Row {
  return {
    id: 'malacca_strait',
    name: 'Strait of Malacca',
    navigationalWarningsAvailable: false,
    aisSnapshotAvailable: true,
    aisCoverageGap: false,
    transitSummary: { dataAvailable: true },
    ...overrides,
  } as Row;
}

describe('chokepoint coverage with a known AIS coverage gap', () => {
  // A strait no active feed covers withholds AIS on purpose; that is not an AIS outage.
  const gap = row({ id: 'hormuz_strait', name: 'Strait of Hormuz', aisSnapshotAvailable: false, aisCoverageGap: true });

  it('still reads a warnings-only outage as one, so the response stays cacheable', () => {
    expect(onlyNavigationWarningsMissing([row({}), gap])).toBe(true);
  });

  it('names the warnings outage without claiming AIS data for every strait while one has a gap', () => {
    expect(chokepointCoverageWarning({ chokepoints: [row({}), gap], upstreamUnavailable: true }))
      .toBe('components.supplyChain.warningsUnavailable');
    expect(chokepointCoverageWarning({ chokepoints: [row({}), row({ id: 'suez' })], upstreamUnavailable: true }))
      .toBe('components.supplyChain.navigationWarningsUnavailable');
  });

  it('names missing transit data while warnings and AIS are up apart from the gap', () => {
    const rows = [
      row({ navigationalWarningsAvailable: true }),
      row({ id: 'suez', name: 'Suez Canal', navigationalWarningsAvailable: true, aisSnapshotAvailable: false, aisCoverageGap: true, transitSummary: { dataAvailable: false } as Row['transitSummary'] }),
    ];
    expect(chokepointCoverageWarning({ chokepoints: rows, upstreamUnavailable: true }))
      .toBe('components.supplyChain.partialTransitCoverage');
  });

  it('still treats a real AIS outage as one', () => {
    const outage = row({ aisSnapshotAvailable: false, aisCoverageGap: false });
    expect(onlyNavigationWarningsMissing([row({}), outage])).toBe(false);
  });
});
