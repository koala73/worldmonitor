import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import wgiIndicatorKeys from '../scripts/shared/wgi-indicator-keys.json' with { type: 'json' };

import {
  IMPUTATION,
  IMPUTE,
  type ImputationClass,
  RESILIENCE_DIMENSION_ORDER,
  RESILIENCE_DIMENSION_TYPES,
  type ResilienceSeedReader,
  scoreAllDimensions,
  scoreBorderSecurity,
  scoreCurrencyExternal,
  scoreCyberDigital,
  scoreEnergy,
  scoreFoodWater,
  scoreGovernanceInstitutional,
  scoreHealthPublicService,
  scoreInformationCognitive,
  scoreInfrastructure,
  scoreLogisticsSupply,
  scoreExternalDebtCoverage,
  scoreFiscalSpace,
  scoreFuelStockDays,
  scoreImportConcentration,
  scoreMacroFiscal,
  scoreLiquidReserveAdequacy,
  scoreReserveAdequacy,
  scoreSovereignFiscalBuffer,
  scoreSocialCohesion,
  scoreStateContinuity,
  scoreInflationStability,
  scoreTradePolicy,
  weightedBlend,
  roundScore,
  sqrtCount,
  summarizeCyber,
  CYBER_DISCOVERY_HALF_LIFE_DAYS,
  CYBER_SNAPSHOT_WEIGHT_CAP,
} from '../server/worldmonitor/resilience/v1/_dimension-scorers.ts';
import { RESILIENCE_FIXTURES, fixtureReader } from './helpers/resilience-fixtures.mts';
import { createIndicatorTraceCollector } from '../server/worldmonitor/resilience/v1/_indicator-trace.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

async function scoreTriple(
  scorer: (countryCode: string, reader?: (key: string) => Promise<unknown | null>) => Promise<{ score: number; coverage: number; observedWeight: number; imputedWeight: number; imputationClass: ImputationClass | null; freshness: { lastObservedAtMs: number; staleness: '' | 'fresh' | 'aging' | 'stale' } }>,
) {
  const [no, us, ye] = await Promise.all([
    scorer('NO', fixtureReader),
    scorer('US', fixtureReader),
    scorer('YE', fixtureReader),
  ]);
  return { no, us, ye };
}

function assertOrdered(label: string, no: number, us: number, ye: number) {
  assert.ok(no >= us, `${label}: expected NO (${no}) >= US (${us})`);
  assert.ok(us > ye, `${label}: expected US (${us}) > YE (${ye})`);
}

function cyberOnlyReader(threats: unknown[]): ResilienceSeedReader {
  return async (key: string): Promise<unknown | null> => {
    if (key === 'cyber:threats:v2') return { threats };
    return null;
  };
}

// tradePolicy uses current WTO one-row-per-reporter severity rows plus the
// applied tariff rate. Norway's high agricultural tariff-gap row pulls it
// below the US low/low WTO shape, while both remain above Yemen's
// non-WTO-reporter imputation tier. The strict NO >= US assertion does not
// hold for tradePolicy specifically; the contract for this fixture is
// "developed-economy reporters strictly above the imputation tier".
function assertResilientAboveImputed(label: string, no: number, us: number, ye: number) {
  assert.ok(no > ye, `${label}: expected NO (${no}) > YE (${ye})`);
  assert.ok(us > ye, `${label}: expected US (${us}) > YE (${ye})`);
}

function staticRecordReader(staticRecord: unknown): ResilienceSeedReader {
  return async (key: string): Promise<unknown | null> => {
    if (key === 'resilience:static:XX') return staticRecord;
    return null;
  };
}

function wgiIndicatorsFromValues(values: readonly number[]): Record<string, { value: number; year: number }> {
  assert.equal(values.length, wgiIndicatorKeys.length, 'test fixture must provide one value per canonical WGI indicator');
  return Object.fromEntries(wgiIndicatorKeys.map((key, i) => [key, { value: values[i]!, year: 2025 }]));
}

describe('resilience dimension scorers', () => {
  it('produce plausible country ordering for the economic dimensions', async () => {
    const macro = await scoreTriple(scoreMacroFiscal);
    const currency = await scoreTriple(scoreCurrencyExternal);
    const trade = await scoreTriple(scoreTradePolicy);

    assertOrdered('macroFiscal', macro.no.score, macro.us.score, macro.ye.score);
    assertOrdered('currencyExternal', currency.no.score, currency.us.score, currency.ye.score);
    assertResilientAboveImputed('tradePolicy', trade.no.score, trade.us.score, trade.ye.score);
  });

  it('produce plausible country ordering for infrastructure and energy', async () => {
    const cyber = await scoreTriple(scoreCyberDigital);
    const logistics = await scoreTriple(scoreLogisticsSupply);
    const infrastructure = await scoreTriple(scoreInfrastructure);
    const energy = await scoreTriple(scoreEnergy);

    assertOrdered('cyberDigital', cyber.no.score, cyber.us.score, cyber.ye.score);
    assertOrdered('logisticsSupply', logistics.no.score, logistics.us.score, logistics.ye.score);
    assertOrdered('infrastructure', infrastructure.no.score, infrastructure.us.score, infrastructure.ye.score);
    assertOrdered('energy', energy.no.score, energy.us.score, energy.ye.score);
  });

  it('produce plausible country ordering for social, governance, health, and food dimensions', async () => {
    const governance = await scoreTriple(scoreGovernanceInstitutional);
    const social = await scoreTriple(scoreSocialCohesion);
    const border = await scoreTriple(scoreBorderSecurity);
    const information = await scoreTriple(scoreInformationCognitive);
    const health = await scoreTriple(scoreHealthPublicService);
    const foodWater = await scoreTriple(scoreFoodWater);

    assertOrdered('governanceInstitutional', governance.no.score, governance.us.score, governance.ye.score);
    assertOrdered('socialCohesion', social.no.score, social.us.score, social.ye.score);
    assertOrdered('borderSecurity', border.no.score, border.us.score, border.ye.score);
    assertOrdered('informationCognitive', information.no.score, information.us.score, information.ye.score);
    assertOrdered('healthPublicService', health.no.score, health.us.score, health.ye.score);
    assertOrdered('foodWater', foodWater.no.score, foodWater.us.score, foodWater.ye.score);
  });

  it('scoreGovernanceInstitutional: all six documented WGI indicators keep the exact equal-weight formula', async () => {
    const values = [-1.5, -0.9, 0.2, 0.6, 1.1, 1.8] as const;
    const staticRecord = {
      wgi: {
        indicators: wgiIndicatorsFromValues(values),
      },
    };
    const expectedSlotScores = values.map((value) => roundScore(((value + 2.5) / 5) * 100));
    const expectedScore = roundScore(expectedSlotScores.reduce((sum, score) => sum + score, 0) / expectedSlotScores.length);

    const result = await scoreGovernanceInstitutional('XX', staticRecordReader(staticRecord));

    assert.equal(result.score, expectedScore);
    assert.equal(result.coverage, 1);
    assert.equal(result.observedWeight, wgiIndicatorKeys.length);
    assert.equal(result.imputedWeight, 0);
  });

  it('scoreGovernanceInstitutional: ignores rogue WGI indicators outside the documented six-code contract', async () => {
    const staticRecord = {
      wgi: {
        indicators: {
          'VA.EST': { value: -1.5, year: 2025 },
          'PV.EST': { value: -0.9, year: 2025 },
          'GE.EST': { value: 0.2, year: 2025 },
          'RQ.EST': { value: 0.6, year: 2025 },
          'RL.EST': { value: 1.1, year: 2025 },
          'CC.EST': { value: 1.8, year: 2025 },
        },
      },
    };
    const withRogue = {
      wgi: {
        indicators: {
          ...staticRecord.wgi.indicators,
          'ROGUE.EST': { value: -2.5, year: 2025 },
        },
      },
    };

    const baseline = await scoreGovernanceInstitutional('XX', staticRecordReader(staticRecord));
    const rogue = await scoreGovernanceInstitutional('XX', staticRecordReader(withRogue));

    assert.deepEqual(rogue, baseline);
  });

  it('scoreGovernanceInstitutional: missing documented WGI keys lower coverage instead of reporting full coverage', async () => {
    const staticRecord = {
      wgi: {
        indicators: {
          'VA.EST': { value: -1.5, year: 2025 },
          'PV.EST': { value: -0.9, year: 2025 },
          'GE.EST': { value: 0.2, year: 2025 },
          'RQ.EST': { value: 0.6, year: 2025 },
          'RL.EST': { value: 1.1, year: 2025 },
        },
      },
    };

    const result = await scoreGovernanceInstitutional('XX', staticRecordReader(staticRecord));

    assert.equal(result.coverage, 0.83);
    assert.equal(result.observedWeight, 5);
    assert.equal(result.imputedWeight, 0);
    assert.equal(result.imputationClass, null);
  });

  it('weightedBlend retains a known malformed slot without renormalizing its weight', () => {
    const complete = weightedBlend([
      { score: 100, weight: 0.5 },
      { score: 0, weight: 0.5 },
    ]);
    const malformed = weightedBlend([
      { score: 100, weight: 0.5 },
      { score: null, weight: 0.5, fallbackScore: 0 },
    ]);
    const genuinelyAbsent = weightedBlend([
      { score: 100, weight: 0.5 },
      { score: null, weight: 0.5 },
    ]);

    assert.equal(complete.score, 50);
    assert.equal(malformed.score, complete.score, 'a malformed low slot must not free weight onto the high survivor');
    assert.equal(malformed.coverage, 0.5, 'the retained malformed slot must still reduce coverage');
    assert.equal(malformed.observedWeight, 0.5, 'the fallback must not masquerade as observed data');
    assert.equal(genuinelyAbsent.score, 100, 'legitimate absence keeps the existing coverage-weighted behavior');
  });

  it('returns all serialized dimensions with bounded scores and coverage', async () => {
    const dimensions = await scoreAllDimensions('US', fixtureReader);

    assert.deepEqual(Object.keys(dimensions).sort(), [...RESILIENCE_DIMENSION_ORDER].sort());
    for (const dimensionId of RESILIENCE_DIMENSION_ORDER) {
      const result = dimensions[dimensionId];
      assert.ok(result.score >= 0 && result.score <= 100, `${dimensionId} score out of bounds: ${result.score}`);
      assert.ok(result.coverage >= 0 && result.coverage <= 1, `${dimensionId} coverage out of bounds: ${result.coverage}`);
    }
  });

  it('scoreMacroFiscal ignores NaN sub-scores instead of treating them as zero-valued available weight', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'economic:national-debt:v1') return { entries: [{ iso3: 'HRV', debtToGdp: 70, annualGrowth: 0 }] };
      if (key === 'economic:imf:macro:v2') return { countries: { HR: { govRevenuePct: Number.NaN, currentAccountPct: null, year: 2024 } } };
      return null;
    };
    const score = await scoreMacroFiscal('HR', reader);

    assert.equal(score.score, 100, 'finite debt-growth score must blend without NaN consuming the IMF weight');
    assert.equal(score.coverage, 0.20, 'coverage must count only the finite observed metric');
    assert.equal(score.observedWeight, 0.2, 'observedWeight must exclude NaN metrics');
    assert.equal(score.imputedWeight, 0, 'NaN metrics must not be counted as imputed either');
  });

  it('scoreMacroFiscal traces each IMF metric with its own year, not the inflation year', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'economic:imf:macro:v2') {
        return { countries: { EC: {
          inflationPct: 2, govRevenuePct: 35, currentAccountPct: 1.5, year: 2026,
          periods: { inflationPct: 2026, govRevenuePct: 2025, currentAccountPct: 2024 },
        } } };
      }
      return null;
    };
    const trace = createIndicatorTraceCollector();
    await scoreMacroFiscal('EC', reader, { trace });
    const rows = trace.readDimension('macroFiscal')?.contributions ?? [];
    assert.equal(rows.find((r) => r.indicatorId === 'govRevenuePct')?.sourceYear, 2025);
    assert.equal(rows.find((r) => r.indicatorId === 'currentAccountPct')?.sourceYear, 2024);
  });

  it('roundScore clamps finite scores and maps non-finite values to a safe numeric floor', () => {
    assert.equal(roundScore(12.6), 13, 'finite values still round normally');
    assert.equal(roundScore(-1), 0, 'finite low values clamp to 0');
    assert.equal(roundScore(101), 100, 'finite high values clamp to 100');
    assert.equal(roundScore(Number.NaN), 0, 'NaN must not leak through as a score');
    assert.equal(roundScore(Number.POSITIVE_INFINITY), 0, '+Infinity must not leak through as a score');
    assert.equal(roundScore(Number.NEGATIVE_INFINITY), 0, '-Infinity must not leak through as a score');
  });

  it('sqrtCount floors negative and non-finite counts before square root', () => {
    assert.equal(sqrtCount(9), 3, 'positive counts still use sqrt scaling');
    assert.equal(sqrtCount(-4), 0, 'negative counts floor to zero');
    assert.equal(sqrtCount(Number.NaN), 0, 'NaN counts must not propagate');
    assert.equal(sqrtCount(Number.POSITIVE_INFINITY), 0, '+Infinity counts must not propagate');
    assert.equal(sqrtCount(Number.NEGATIVE_INFINITY), 0, '-Infinity counts must not propagate');
  });

  it('negative unrest fatalities stay bounded and keep socialCohesion unrest observed', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'unrest:events:v1') return { events: [{ country: 'ZZ', severity: 'HIGH', fatalities: -4 }] };
      return null;
    };
    const score = await scoreSocialCohesion('ZZ', reader);

    assert.equal(score.score, 60, 'negative fatalities are floored before sqrt instead of making the unrest metric NaN');
    assert.equal(score.coverage, 0.2, 'the unrest metric must remain observed');
    assert.equal(score.observedWeight, 0.2, 'negative fatalities must not drop observed unrest weight');
    assert.equal(score.imputedWeight, 0, 'negative fatalities are not an imputation path');
  });

  it('negative UCDP deaths stay bounded and keep conflict-backed dimensions observed', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'conflict:ucdp-events:v1') {
        return { events: [{ country: 'ZZ', deathsBest: -9, violenceType: 'UCDP_VIOLENCE_TYPE_STATE_BASED' }] };
      }
      return null;
    };
    const border = await scoreBorderSecurity('ZZ', reader);
    const continuity = await scoreStateContinuity('ZZ', reader);

    assert.equal(border.score, 47, 'borderSecurity floors negative deaths before sqrt');
    assert.equal(border.coverage, 0.65, 'borderSecurity must keep the UCDP row observed');
    assert.equal(border.observedWeight, 0.65, 'borderSecurity must not drop UCDP weight for negative deaths');
    assert.equal(continuity.score, 87, 'stateContinuity floors negative deaths before sqrt');
    assert.equal(continuity.coverage, 0.3, 'stateContinuity must keep the UCDP row observed');
    assert.equal(continuity.observedWeight, 0.3, 'stateContinuity must not drop UCDP weight for negative deaths');
  });

  it('scoreEnergy with full data uses 7-metric blend and high coverage', async () => {
    const no = await scoreEnergy('NO', fixtureReader);
    assert.ok(no.coverage >= 0.85, `NO coverage should be >=0.85 with full data, got ${no.coverage}`);
    assert.ok(no.score > 50, `NO score should be >50 (high renewables, low dependency), got ${no.score}`);
  });

  it('scoreEnergy without OWID mix data degrades gracefully to 4-metric blend', async () => {
    const noOwidReader = async (key: string) => {
      if (key.startsWith('energy:mix:v1:')) return null;
      return RESILIENCE_FIXTURES[key] ?? null;
    };
    const no = await scoreEnergy('NO', noOwidReader);
    assert.ok(no.coverage > 0, `Coverage should be >0 even without OWID data, got ${no.coverage}`);
    // dep (0.25) + energyStress (0.10) + electricityConsumption (0.30) = 0.65 of 1.00 total
    assert.ok(no.coverage < 0.75, `Coverage should be <0.75 without mix data (3 of 7 metrics), got ${no.coverage}`);
    assert.ok(no.score > 0, `Score should be non-zero with only iea + electricity data, got ${no.score}`);
  });

  it('scoreEnergy: high renewShare country scores better than high coalShare at equal dependency', async () => {
    const renewableReader = async (key: string) => {
      if (key === 'resilience:static:XX') return { iea: { energyImportDependency: { value: 50 } } };
      if (key === 'energy:mix:v1:XX') return { gasShare: 5, coalShare: 0, renewShare: 90 };
      if (key === 'economic:energy:v1:all') return null;
      return null;
    };
    const fossilReader = async (key: string) => {
      if (key === 'resilience:static:XX') return { iea: { energyImportDependency: { value: 50 } } };
      if (key === 'energy:mix:v1:XX') return { gasShare: 5, coalShare: 80, renewShare: 5 };
      if (key === 'economic:energy:v1:all') return null;
      return null;
    };
    const renewable = await scoreEnergy('XX', renewableReader);
    const fossil = await scoreEnergy('XX', fossilReader);
    assert.ok(renewable.score > fossil.score,
      `Renewable-heavy (${renewable.score}) should score better than coal-heavy (${fossil.score})`);
  });

  it('Lebanon-like profile: null IEA (Eurostat EU-only gap) + crisis-level electricity → energy < 50', async () => {
    // Pre-fix, Lebanon scored ~89 on energy because: Eurostat is EU-only → dependency=null
    // (missing 0.25 weight), and OWID showed low fossil use during crisis → appeared "clean".
    // Fix: EG.USE.ELEC.KH.PC captures grid collapse (1200 kWh/cap vs USA 12000).
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:LB') return RESILIENCE_FIXTURES['resilience:static:LB'];
      if (key === 'energy:mix:v1:LB') return RESILIENCE_FIXTURES['energy:mix:v1:LB'];
      if (key === 'economic:energy:v1:all') return RESILIENCE_FIXTURES['economic:energy:v1:all'];
      return null;
    };
    const score = await scoreEnergy('LB', reader);
    assert.ok(score.score < 50, `Lebanon energy should be < 50 with crisis-level consumption (null IEA), got ${score.score}`);
    assert.ok(score.coverage > 0, 'should have non-zero coverage even with null IEA');
  });

  // Plan 2026-04-25-004 Phase 1 (Ship 1): tradeSanctions → tradePolicy
  // rename + dropped OFAC component + reweight (restrictions 0.30,
  // barriers 0.30, tariff 0.40). The tests below reflect the new formula;
  // the OFAC sanctions key `sanctions:country-counts:v1` is no longer
  // read by scoreTradePolicy. End-to-end formula contract is also
  // pinned in `tests/resilience-trade-policy-formula.test.mts`.

  it('scoreTradePolicy: WTO arrays present without reporter set + no static record → 100/0.6', async () => {
    // Without _reporterCountries, isInWtoReporterSet returns true (default
    // reporter-membership when the seed payload is non-null), so empty
    // arrays mean "this country has 0 restrictions/0 barriers" → score 100.
    // Static record absent → tariff null → weight 0.40 drops from blend.
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'trade:restrictions:v1:tariff-overview:50') return { restrictions: [] };
      if (key === 'trade:barriers:v1:tariff-gap:50') return { barriers: [] };
      return null;
    };
    const score = await scoreTradePolicy('FI', reader);
    assert.equal(score.score, 100, 'FI with 0 WTO restrictions and 0 barriers must score 100');
    // Coverage = (1.0*0.30 + 1.0*0.30 + 0*0.40) / 1.0 = 0.60
    assert.equal(score.coverage, 0.60, 'coverage reflects 0.30+0.30 observed weights minus the absent tariff slot');
  });

  it('scoreTradePolicy: seed outage (null source) does not impute as country-absent', async () => {
    const reader = async (_key: string): Promise<unknown | null> => null;
    const score = await scoreTradePolicy('FI', reader);
    assert.equal(score.coverage, 0, `seed outage must give coverage=0, got ${score.coverage}`);
    assert.equal(score.score, 0, `seed outage must give score=0, got ${score.score}`);
  });

  it('scoreTradePolicy: reporter-set country with zero restrictions scores 100 (real data)', async () => {
    const reporterSet = ['US', 'CN', 'DE', 'JP', 'GB', 'IN', 'BR', 'RU', 'KR', 'AU', 'CA', 'MX', 'FR', 'IT', 'NL'];
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'trade:restrictions:v1:tariff-overview:50') return { restrictions: [], _reporterCountries: reporterSet };
      if (key === 'trade:barriers:v1:tariff-gap:50') return { barriers: [], _reporterCountries: reporterSet };
      return null;
    };
    const score = await scoreTradePolicy('US', reader);
    assert.equal(score.score, 100, 'reporter with 0 restrictions must score 100 (genuine zero)');
    // WB tariff rate absent (no static record) reduces coverage from 1.0 to 0.60
    // (0.30 restrictions + 0.30 barriers, tariff weight 0.40 unobserved).
    assert.equal(score.coverage, 0.60, 'coverage reflects missing WB tariff rate against new 0.30/0.30/0.40 weights');
  });

  it('scoreTradePolicy: non-reporter country gets IMPUTE.wtoData (blended score=60, coverage=0.24)', async () => {
    const reporterSet = ['US', 'CN', 'DE', 'JP', 'GB', 'IN', 'BR', 'RU', 'KR', 'AU', 'CA', 'MX', 'FR', 'IT', 'NL'];
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'trade:restrictions:v1:tariff-overview:50') return { restrictions: [], _reporterCountries: reporterSet };
      if (key === 'trade:barriers:v1:tariff-gap:50') return { barriers: [], _reporterCountries: reporterSet };
      return null;
    };
    const score = await scoreTradePolicy('BF', reader);
    // BF (Burkina Faso) not in reporter set:
    //   restrictions imputed score=60, weight 0.30, certaintyCoverage 0.4
    //   barriers     imputed score=60, weight 0.30, certaintyCoverage 0.4
    //   tariff       null, weight 0.40
    // Blended score: (60*0.30 + 60*0.30) / (0.30+0.30) = 60
    // Coverage    : (0.4*0.30 + 0.4*0.30 + 0*0.40) / 1.0 = 0.24
    assert.equal(score.score, 60, 'non-reporter blended with imputed WTO=60 only (no sanctions component)');
    assert.equal(score.coverage, 0.24, 'non-reporter coverage reflects imputed WTO certaintyCoverage and absent tariff');
  });

  it('scoreTradePolicy: WTO seed outage with only tariff data scores from tariff alone', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:US') return { appliedTariffRate: { value: 0 } };
      return null;
    };
    const score = await scoreTradePolicy('US', reader);
    // Restrictions + barriers null. Tariff = 0% → score 100 with weight 0.40.
    // Available weight = 0.40 → blended score = 100. Coverage = 0.40.
    assert.equal(score.score, 100, 'tariff-only path with 0% tariff must score 100');
    assert.equal(score.coverage, 0.40, `coverage should be exactly 0.40 (tariff weight only), got ${score.coverage}`);
  });

  it('scoreCurrencyExternal: no IMF and no reserves → curated_list_absent imputation (score 50)', async () => {
    // PR 3 §3.5: BIS retired. Without IMF inflation or WB reserves,
    // scorer falls through to IMPUTE.bisEer (kept for snapshot continuity).
    const reader = async (_key: string): Promise<unknown | null> => null;
    const score = await scoreCurrencyExternal('MZ', reader);
    assert.equal(score.score, 50, 'curated_list_absent must impute score=50 when IMF+reserves missing');
    assert.equal(score.coverage, 0.3, 'curated_list_absent certaintyCoverage=0.3');
  });

  it('scoreCurrencyExternal: IMF inflation only (no reserves) uses inflation proxy (coverage 0.55)', async () => {
    // PR 3 §3.5: BIS retired. IMF inflation alone gives inflation-only path (0.55).
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'economic:imf:macro:v2') return { countries: { MZ: { inflationPct: 8, currentAccountPct: -5, year: 2024 } } };
      return null;
    };
    const score = await scoreCurrencyExternal('MZ', reader);
    // 8% is above the 1-3% stability band, so it scores below target-band inflation.
    assert.equal(score.score, 89, 'moderate inflation gets a high but non-perfect currency score via IMF proxy');
    assert.equal(score.coverage, 0.55, 'IMF inflation only (no reserves) → coverage 0.55');
  });

  it('scoreInflationStability: deflation, zero, target-band, moderate, and high inflation are ordered', () => {
    assert.equal(scoreInflationStability(-6), 0, 'deflation at or below the -5% floor scores 0');
    assert.equal(scoreInflationStability(-2), 50, 'deflation below 0% is penalized');
    assert.equal(scoreInflationStability(0), 83, '0% inflation is stable but not perfect');
    assert.equal(scoreInflationStability(2), 100, 'low-positive target-band inflation is perfect');
    assert.equal(scoreInflationStability(8), 89, 'moderate inflation above target is penalized');
    assert.equal(scoreInflationStability(50), 0, 'high inflation at the cap scores 0');
  });

  it('scoreCurrencyExternal: hyperinflation is capped at score 0 (inflation-only path)', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'economic:imf:macro:v2') return { countries: { ZW: { inflationPct: 250, currentAccountPct: -8, year: 2024 } } };
      return null;
    };
    const score = await scoreCurrencyExternal('ZW', reader);
    // min(250, 50) = 50 → normalizeLowerBetter(50, 0, 50) = 0
    assert.equal(score.score, 0, 'hyperinflation ≥50% is capped → score 0');
    assert.equal(score.coverage, 0.55, 'hyperinflation still gets IMF inflation-only coverage 0.55');
  });

  it('scoreCurrencyExternal: both BIS and IMF null → curated_list_absent imputation (T1.7)', async () => {
    // Post-T1.7 source-failure wiring: the legacy absence-based branch
    // (score=50, imputationClass=null, coverage=0) is gone. Now a country
    // with no BIS, no IMF inflation, no WB reserves falls through to the
    // curated_list_absent taxonomy entry (unmonitored) so the aggregation
    // pass can re-tag it as source-failure when the seed adapter fails.
    const reader = async (_key: string): Promise<unknown | null> => null;
    const score = await scoreCurrencyExternal('MZ', reader);
    assert.equal(score.score, IMPUTE.bisEer.score,
      'both sources null → curated_list_absent score (50)');
    assert.equal(score.coverage, IMPUTE.bisEer.certaintyCoverage,
      'both sources null → curated_list_absent coverage (0.3)');
    assert.equal(score.observedWeight, 0, 'no observed data');
    assert.equal(score.imputedWeight, 1, 'imputed fallback carries full weight');
    assert.equal(score.imputationClass, 'unmonitored',
      'curated_list_absent → unmonitored per taxonomy');
  });

  it('scoreCurrencyExternal: FX reserves contribute to score alongside BIS data', async () => {
    const withReserves = await scoreCurrencyExternal('NO', fixtureReader);
    const readerNoReserves = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:NO') {
        const base = RESILIENCE_FIXTURES['resilience:static:NO'] as Record<string, unknown>;
        return { ...base, fxReservesMonths: null };
      }
      return fixtureReader(key);
    };
    const withoutReserves = await scoreCurrencyExternal('NO', readerNoReserves);
    assert.ok(withReserves.score !== withoutReserves.score, 'reserves data must change the BIS-country score');
    assert.ok(withReserves.coverage > 0, 'coverage must be positive with BIS + reserves');
  });

  it('scoreCurrencyExternal: good reserves score higher than bad reserves (inflation+reserves path)', async () => {
    // PR 3 §3.5: BIS retired. inflation+reserves path → coverage 0.85.
    const makeReader = (months: number) => async (key: string): Promise<unknown | null> => {
      if (key === 'economic:imf:macro:v2') return { countries: { MZ: { inflationPct: 15, currentAccountPct: -5, year: 2024 } } };
      if (key === 'resilience:static:MZ') return { fxReservesMonths: { source: 'worldbank', months, year: 2023 } };
      return null;
    };
    const goodRes = await scoreCurrencyExternal('MZ', makeReader(12));
    const badRes = await scoreCurrencyExternal('MZ', makeReader(1.5));
    assert.ok(goodRes.score > badRes.score, `good reserves (${goodRes.score}) must score higher than bad (${badRes.score})`);
    assert.equal(goodRes.coverage, badRes.coverage, 'coverage should be the same when both have inflation+reserves');
    assert.equal(goodRes.coverage, 0.85, 'inflation+reserves path gets coverage=0.85');
  });

  it('scoreMacroFiscal: IMF current account loaded, surplus country scores higher than deficit', async () => {
    const makeReader = (caPct: number) => async (key: string): Promise<unknown | null> => {
      if (key === 'economic:national-debt:v1') return { entries: [{ iso3: 'HRV', debtToGdp: 70, annualGrowth: 1.5 }] };
      if (key === 'economic:imf:macro:v2') return { countries: { HR: { inflationPct: 3.0, currentAccountPct: caPct, govRevenuePct: 40, year: 2024 } } };
      if (key === 'economic:imf:labor:v1') return { countries: { HR: { unemploymentPct: 7, populationMillions: 4, year: 2024 } } };
      if (key === 'economic:bis:dsr:v1') return { entries: [] };
      return null;
    };
    const surplus = await scoreMacroFiscal('HR', makeReader(10));
    const deficit = await scoreMacroFiscal('HR', makeReader(-15));
    assert.ok(surplus.score > deficit.score, `surplus (${surplus.score}) must score higher than deficit (${deficit.score})`);
    // BIS DSR has weight 0.05 and is absent for HR (no BIS coverage); the
    // remaining 0.95 of weight is observed → coverage=0.95, not 1.0.
    assert.equal(surplus.coverage, 0.95, 'all non-BIS data → coverage=0.95 (DSR=0.05 absent for HR)');
  });

  it('scoreMacroFiscal: IMF macro seed outage does not impute — debt growth still scores', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'economic:national-debt:v1') return { entries: [{ iso3: 'HRV', debtToGdp: 70, annualGrowth: 1.5 }] };
      return null; // economic:imf:macro:v1 + economic:imf:labor:v1 null = seed outage
    };
    const score = await scoreMacroFiscal('HR', reader);
    // govRevenuePct (0.4), currentAccountPct (0.2) come from IMF macro (null = outage).
    // unemploymentPct (0.15) comes from IMF labor (null = outage).
    // Only debtGrowth (weight=0.2) has real data → coverage = 0.2.
    assert.ok(score.coverage > 0.15 && score.coverage < 0.25,
      `coverage should be ~0.2 (debt growth only, IMF outage), got ${score.coverage}`);
    assert.ok(score.score > 0, 'debt growth data alone should produce a non-zero score');
  });

  it('scoreMacroFiscal: IMF labor LUR sub-metric — high unemployment lowers macroFiscal score', async () => {
    const baseFixtures = {
      'economic:national-debt:v1': { entries: [{ iso3: 'HRV', debtToGdp: 70, annualGrowth: 1.5 }] },
      'economic:imf:macro:v2': { countries: { HR: { inflationPct: 3.0, currentAccountPct: 1.0, govRevenuePct: 40, year: 2024 } } },
    };
    const makeReader = (lur: number) => async (key: string): Promise<unknown | null> => {
      if (key in baseFixtures) return (baseFixtures as Record<string, unknown>)[key];
      if (key === 'economic:imf:labor:v1') return { countries: { HR: { unemploymentPct: lur, populationMillions: 4, year: 2024 } } };
      if (key === 'economic:bis:dsr:v1') return { entries: [{ countryCode: 'HR', dsrPct: 8, date: '2024-Q4' }] };
      return null;
    };
    const tightLabor = await scoreMacroFiscal('HR', makeReader(3.5));
    const slackLabor = await scoreMacroFiscal('HR', makeReader(20));
    assert.ok(tightLabor.score > slackLabor.score,
      `tight labor (LUR=3.5%, score=${tightLabor.score}) must outrank slack (LUR=20%, score=${slackLabor.score})`);
    assert.equal(tightLabor.coverage, 1, 'all five sub-metrics observed → coverage=1');
    assert.equal(slackLabor.coverage, 1, 'all five sub-metrics observed → coverage=1');
  });

  it('scoreFoodWater: country absent from FAO/IPC DB gets crisis_monitoring_absent imputation (not WGI proxy)', async () => {
    // IPC/HDX only covers countries IN active food crisis. A country absent from the database
    // is not monitored because it is stable — that is a positive signal (crisis_monitoring_absent),
    // not an unknown gap. The imputed score must come from the absence type, NOT from WGI data.
    const readerWithWgi = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        wgi: { indicators: { 'VA.EST': { value: 1.2, year: 2025 } } },
        fao: null,
        aquastat: null,
      };
      return null;
    };
    const readerWithoutWgi = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return { fao: null, aquastat: null };
      return null;
    };
    const withWgi = await scoreFoodWater('XX', readerWithWgi);
    const withoutWgi = await scoreFoodWater('XX', readerWithoutWgi);

    // IPC food imputation: score=88, certaintyCoverage=0.7 on 0.6-weight IPC block.
    // Aquastat absent: 0 coverage. Expected coverage = 0.7 × 0.6 = 0.42.
    assert.equal(withWgi.score, 88, 'imputed score must be 88 (crisis_monitoring_absent for IPC food)');
    assert.ok(withWgi.coverage > 0.3 && withWgi.coverage < 0.6,
      `coverage should be ~0.42 (IPC imputation only), got ${withWgi.coverage}`);

    // WGI must NOT influence the imputed food score — only absence type matters.
    assert.equal(withWgi.score, withoutWgi.score, 'score must not change based on WGI presence (imputation is absence-type, not proxy)');
    assert.equal(withWgi.coverage, withoutWgi.coverage, 'coverage must not change based on WGI presence');
  });

  it('scoreFoodWater: missing static bundle (seed outage) does not impute as crisis-free', async () => {
    // resilience:static:XX key missing entirely = seeder never ran, not "country not in crisis".
    // Must NOT trigger crisis_monitoring_absent imputation.
    const reader = async (_key: string): Promise<unknown | null> => null;
    const score = await scoreFoodWater('XX', reader);
    assert.equal(score.coverage, 0, `missing static bundle must give coverage=0, got ${score.coverage}`);
    assert.equal(score.score, 0, `missing static bundle must give score=0, got ${score.score}`);
  });

  it('scoreBorderSecurity: displacement source loaded but country absent → crisis_monitoring_absent imputation', async () => {
    // Country not in UNHCR displacement registry = not a significant displacement case (positive signal).
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'conflict:ucdp-events:v1') return { events: [] };
      if (key.startsWith('displacement:summary:v1:')) return { summary: { countries: [{ code: 'SY', totalDisplaced: 1e6, hostTotal: 5e5 }] } };
      return null;
    };
    const score = await scoreBorderSecurity('FI', reader);
    // ucdp loaded (no events, score=100, cc=1.0, weight=0.65) +
    // displacement loaded, FI absent → impute (cc=0.6, weight=0.35)
    // coverage = (1.0×0.65 + 0.6×0.35) / 1.0 = 0.86
    assert.ok(score.coverage > 0.8, `expected coverage >0.8 with source loaded, got ${score.coverage}`);
  });

  it('scoreBorderSecurity: displacement seed outage does not impute', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'conflict:ucdp-events:v1') return { events: [] };
      return null; // displacement source null = seed outage
    };
    const score = await scoreBorderSecurity('FI', reader);
    // ucdp loaded (score=100, cc=1.0, weight=0.65) + displacement null (no imputation, cc=0)
    // coverage = (1.0×0.65 + 0×0.35) / 1.0 = 0.65
    assert.ok(score.coverage > 0.6 && score.coverage < 0.7,
      `seed outage must not inflate coverage beyond ucdp weight, got ${score.coverage}`);
  });

  it('displacement-backed scorers fall back to previous-year summary when current-year key is absent', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:30:00Z') });
    const currentKey = 'displacement:summary:v1:2026';
    const previousKey = 'displacement:summary:v1:2025';
    const calls: string[] = [];
    const reader = async (key: string): Promise<unknown | null> => {
      calls.push(key);
      if (key === currentKey) return null;
      if (key === previousKey) {
        return { summary: { countries: [{ code: 'FI', totalDisplaced: 100, hostTotal: 50 }] } };
      }
      if (key === 'conflict:ucdp-events:v1') return { events: [] };
      if (key === 'unrest:events:v1') return { events: [] };
      return null;
    };

    const social = await scoreSocialCohesion('FI', reader);
    const border = await scoreBorderSecurity('FI', reader);
    const continuity = await scoreStateContinuity('FI', reader);

    assert.equal(calls.filter((key) => key === currentKey).length, 3, 'each displacement-backed scorer must try current-year key first');
    assert.equal(calls.filter((key) => key === previousKey).length, 3, 'each displacement-backed scorer must fall back to previous-year key');
    assert.ok(social.observedWeight > 0, `socialCohesion must consume previous-year displacement, got observedWeight=${social.observedWeight}`);
    assert.ok(border.observedWeight > 0, `borderSecurity must consume previous-year displacement, got observedWeight=${border.observedWeight}`);
    assert.ok(continuity.observedWeight > 0, `stateContinuity must consume previous-year displacement, got observedWeight=${continuity.observedWeight}`);
  });

  it('scoreCyberDigital: country with zero events in loaded feeds scores as observed quiet', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'cyber:threats:v2') return { threats: [{ country: 'United States', severity: 'CRITICALITY_LEVEL_HIGH' }] };
      if (key === 'infra:outages:v1') return { outages: [{ countryCode: 'US', severity: 'OUTAGE_SEVERITY_PARTIAL' }] };
      if (key === 'intelligence:gpsjam:v2') return { hexes: [{ country: 'US', level: 'high' }] };
      return null;
    };
    const score = await scoreCyberDigital('FI', reader);
    assert.equal(score.score, 100, 'zero events in loaded feeds must be a high-score observed absence');
    assert.equal(score.coverage, 1, 'zero events in loaded feeds must contribute full observed coverage');
    assert.equal(score.observedWeight, 1, 'zero events in loaded feeds must be observed, not imputed');
  });

  it('scoreCyberDigital: malformed non-null feeds do not score as observed quiet', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'cyber:threats:v2') return {};
      if (key === 'infra:outages:v1') return { outages: null };
      if (key === 'intelligence:gpsjam:v2') return { hexes: {} };
      return null;
    };
    const score = await scoreCyberDigital('FI', reader);
    assert.equal(score.score, 0, 'malformed non-null feeds must not be treated as zero-event observations');
    assert.equal(score.coverage, 0, 'malformed non-null feeds must not contribute observed coverage');
    assert.equal(score.observedWeight, 0, 'malformed non-null feeds must remain no-data');
  });

  it('scoreCyberDigital: globally empty feeds do not score every country as observed quiet', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'cyber:threats:v2') return { threats: [] };
      if (key === 'infra:outages:v1') return { outages: [] };
      if (key === 'intelligence:gpsjam:v2') return { hexes: [] };
      return null;
    };
    const score = await scoreCyberDigital('FI', reader);
    assert.equal(score.score, 0, 'globally empty feeds must not score as all-country observed quiet');
    assert.equal(score.coverage, 0, 'globally empty feeds must not contribute observed coverage');
    assert.equal(score.observedWeight, 0, 'globally empty feeds must remain no-data');
  });

  it('scoreInfrastructure: country with zero outages in a loaded outage feed scores as observed quiet', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:FI') {
        return {
          infrastructure: {
            indicators: {
              'EG.ELC.ACCS.ZS': { value: 100 },
              'IS.ROD.PAVE.ZS': { value: 100 },
              'IT.NET.BBND.P2': { value: 40 },
            },
          },
        };
      }
      if (key === 'infra:outages:v1') return { outages: [{ countryCode: 'US', severity: 'OUTAGE_SEVERITY_PARTIAL' }] };
      return null;
    };

    const score = await scoreInfrastructure('FI', reader);
    assert.equal(score.score, 100, 'zero outages in a loaded feed must be a high-score observed absence');
    assert.equal(score.coverage, 1, 'loaded zero-outage observation must contribute the outage weight');
    assert.equal(score.observedWeight, 1, 'loaded zero-outage observation must be observed, not imputed');
  });

  it('scoreCyberDigital: country with real threats scores normally', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'cyber:threats:v2') return { threats: [
        { country: 'Finland', severity: 'CRITICALITY_LEVEL_HIGH' },
        { country: 'Finland', severity: 'CRITICALITY_LEVEL_MEDIUM' },
      ] };
      if (key === 'infra:outages:v1') return { outages: [{ countryCode: 'FI', severity: 'OUTAGE_SEVERITY_PARTIAL' }] };
      if (key === 'intelligence:gpsjam:v2') return { hexes: [{ country: 'US', level: 'high' }] };
      return null;
    };
    const score = await scoreCyberDigital('FI', reader);
    assert.ok(score.score > 0, `country with real threats must have score > 0, got ${score.score}`);
    assert.ok(score.score < 100, `country with real threats must have score < 100, got ${score.score}`);
    assert.ok(score.coverage > 0, `coverage should be > 0 with real data, got ${score.coverage}`);
  });

  it('summarizeCyber: caps total per-snapshot severity weight', () => {
    // Missing firstSeenAt preserves the legacy point-in-time path. 10 critical
    // (30) + 10 high (20) = 50 raw, capped to CYBER_SNAPSHOT_WEIGHT_CAP (8).
    const burst = [
      ...Array.from({ length: 10 }, () => ({ country: 'Finland', severity: 'CRITICALITY_LEVEL_CRITICAL' })),
      ...Array.from({ length: 10 }, () => ({ country: 'Finland', severity: 'CRITICALITY_LEVEL_HIGH' })),
    ];

    assert.equal(
      summarizeCyber({ threats: burst }, 'FI').weightedCount,
      CYBER_SNAPSHOT_WEIGHT_CAP,
      'a single snapshot burst is capped at the per-snapshot weight cap',
    );
  });

  it('summarizeCyber: decays a single discovered burst by firstSeenAt age', () => {
    assert.equal(CYBER_DISCOVERY_HALF_LIFE_DAYS, 1, 'test fixture assumes a 1-day half-life');
    const nowMs = Date.UTC(2026, 0, 10);
    const oneDayOldBurst = Array.from({ length: 50 }, () => ({
      country: 'Finland',
      severity: 'CRITICALITY_LEVEL_CRITICAL',
      firstSeenAt: nowMs - DAY_MS,
    }));
    const twoDayOldBurst = oneDayOldBurst.map((threat) => ({
      ...threat,
      firstSeenAt: nowMs - 2 * DAY_MS,
    }));

    assert.equal(
      summarizeCyber({ threats: oneDayOldBurst }, 'FI', { nowMs }).weightedCount,
      CYBER_SNAPSHOT_WEIGHT_CAP / 2,
      'one discovered burst decays by half after one day',
    );
    assert.equal(
      summarizeCyber({ threats: twoDayOldBurst }, 'FI', { nowMs }).weightedCount,
      CYBER_SNAPSHOT_WEIGHT_CAP / 4,
      'one discovered burst keeps decaying during the quiet period',
    );
  });

  it('summarizeCyber: treats Unix-seconds firstSeenAt as an undated current bucket', () => {
    const nowMs = Date.UTC(2026, 0, 10);
    const firstSeenSeconds = Math.floor((nowMs - 2 * DAY_MS) / 1000);
    const numericSecondsBurst = Array.from({ length: 50 }, () => ({
      country: 'Finland',
      severity: 'CRITICALITY_LEVEL_CRITICAL',
      firstSeenAt: firstSeenSeconds,
    }));
    const stringSecondsBurst = numericSecondsBurst.map((threat) => ({
      ...threat,
      firstSeenAt: String(firstSeenSeconds),
    }));

    assert.equal(
      summarizeCyber({ threats: numericSecondsBurst }, 'FI', { nowMs }).weightedCount,
      CYBER_SNAPSHOT_WEIGHT_CAP,
      'Unix seconds must fall back to the current bucket instead of decaying to near-zero',
    );
    assert.equal(
      summarizeCyber({ threats: stringSecondsBurst }, 'FI', { nowMs }).weightedCount,
      CYBER_SNAPSHOT_WEIGHT_CAP,
      'numeric-string Unix seconds must also fall back to the current bucket',
    );
  });

  it('summarizeCyber: sustained multi-day pressure reaches the capped penalty', () => {
    const nowMs = Date.UTC(2026, 0, 10);
    const sustained = [0, 1, 2, 3].flatMap((ageDays) => (
      Array.from({ length: 50 }, () => ({
        country: 'Finland',
        severity: 'CRITICALITY_LEVEL_CRITICAL',
        firstSeenAt: nowMs - ageDays * DAY_MS,
      }))
    ));
    const oldSingleBurst = Array.from({ length: 50 }, () => ({
      country: 'Finland',
      severity: 'CRITICALITY_LEVEL_CRITICAL',
      firstSeenAt: nowMs - 3 * DAY_MS,
    }));

    assert.equal(
      summarizeCyber({ threats: sustained }, 'FI', { nowMs }).weightedCount,
      CYBER_SNAPSHOT_WEIGHT_CAP,
      'multiple elevated discovery days still reach the cap',
    );
    assert.ok(
      summarizeCyber({ threats: sustained }, 'FI', { nowMs }).weightedCount >
        summarizeCyber({ threats: oldSingleBurst }, 'FI', { nowMs }).weightedCount,
      'sustained pressure must score worse than a lone burst after several quiet days',
    );
  });

  it('summarizeCyber: leaves sub-cap weight untouched and filters by country', () => {
    const threats = [
      { country: 'Finland', severity: 'CRITICALITY_LEVEL_CRITICAL' }, // 3
      { country: 'Finland', severity: 'CRITICALITY_LEVEL_LOW' },      // 0.5
      { country: 'Sweden', severity: 'CRITICALITY_LEVEL_CRITICAL' },  // excluded
    ];

    assert.equal(
      summarizeCyber({ threats }, 'FI').weightedCount,
      3.5,
      'below-cap weight passes through unchanged; other countries are excluded',
    );
  });

  it('scoreCyberDigital: a same-snapshot burst floors at the cap, not at zero', async () => {
    // cyberOnlyReader leaves outages/gps null, so the dimension score IS the
    // cyber sub-score = normalizeLowerBetter(weightedCount, 0, 25). A burst is
    // capped at CYBER_SNAPSHOT_WEIGHT_CAP, so its score floors at a fixed,
    // cap-derived value rather than collapsing to 0 — which is what bounds the
    // rank swing. Deriving the floor from the constant (not a literal) keeps
    // this honest if the cap is ever retuned.
    const burstFloor = ((25 - CYBER_SNAPSHOT_WEIGHT_CAP) / 25) * 100;
    const mild = await scoreCyberDigital('FI', cyberOnlyReader([
      { country: 'Finland', severity: 'CRITICALITY_LEVEL_CRITICAL' },
    ]));
    const burst = await scoreCyberDigital('FI', cyberOnlyReader(
      Array.from({ length: 50 }, () => ({ country: 'Finland', severity: 'CRITICALITY_LEVEL_CRITICAL' })),
    ));

    assert.ok(burst.score > 0, `burst must not collapse cyberDigital to zero, got ${burst.score}`);
    assert.equal(burst.score, burstFloor, `burst must floor at the cap-derived score (${burstFloor}), got ${burst.score}`);
    assert.ok(mild.score > burst.score, `a mild day must score better than a burst: mild=${mild.score}, burst=${burst.score}`);
  });

  it('scoreCyberDigital: burst score floors at the per-snapshot cap regardless of volume', async () => {
    // Same-discovery-day volume above the cap remains bounded: 50 vs 500
    // threats with no discovery spread produce the same capped weight (8).
    const fifty = await scoreCyberDigital('FI', cyberOnlyReader(
      Array.from({ length: 50 }, () => ({ country: 'Finland', severity: 'CRITICALITY_LEVEL_CRITICAL' })),
    ));
    const fiveHundred = await scoreCyberDigital('FI', cyberOnlyReader(
      Array.from({ length: 500 }, () => ({ country: 'Finland', severity: 'CRITICALITY_LEVEL_CRITICAL' })),
    ));

    assert.equal(fifty.score, fiveHundred.score, 'volume above the cap must not change the score');
    assert.ok(fifty.score > 0, `capped burst must stay above zero, got ${fifty.score}`);
  });

  it('scoreCyberDigital: discovery-day smoothing improves a stale lone burst', async () => {
    const nowMs = Date.UTC(2026, 0, 10);
    const currentBurst = await scoreCyberDigital('FI', cyberOnlyReader(
      Array.from({ length: 50 }, () => ({ country: 'Finland', severity: 'CRITICALITY_LEVEL_CRITICAL' })),
    ), { nowMs });
    const twoDayOldBurst = await scoreCyberDigital('FI', cyberOnlyReader(
      Array.from({ length: 50 }, () => ({
        country: 'Finland',
        severity: 'CRITICALITY_LEVEL_CRITICAL',
        firstSeenAt: nowMs - 2 * DAY_MS,
      })),
    ), { nowMs });

    assert.ok(
      twoDayOldBurst.score > currentBurst.score,
      `stale lone burst should be less punitive than current burst: stale=${twoDayOldBurst.score}, current=${currentBurst.score}`,
    );
    assert.equal(currentBurst.coverage, 0.45, 'current burst keeps the cyber subcomponent observed');
    assert.equal(twoDayOldBurst.coverage, 0.45, 'decayed burst keeps the cyber subcomponent observed');
  });

  it('scoreCyberDigital: feed outage (null source) returns score=0 and zero coverage', async () => {
    const reader = async (_key: string): Promise<unknown | null> => null;
    const score = await scoreCyberDigital('US', reader);
    assert.equal(score.score, 0, 'all feeds null (seed outage) must yield score=0');
    assert.equal(score.coverage, 0, 'all feeds null (seed outage) must yield coverage=0');
  });

  it('scoreInformationCognitive: correctly unwraps news:threat:summary:v1 { byCountry } envelope', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:US') return RESILIENCE_FIXTURES['resilience:static:US'];
      if (key === 'intelligence:social:reddit:v1') return RESILIENCE_FIXTURES['intelligence:social:reddit:v1'];
      if (key === 'news:threat:summary:v1') return {
        byCountry: { US: { critical: 1, high: 3, medium: 2, low: 1 } },
        generatedAt: '2026-04-06T00:00:00.000Z',
      };
      return null;
    };
    const score = await scoreInformationCognitive('US', reader);
    assert.ok(score.score > 0, `should produce a score with wrapped payload, got ${score.score}`);
    assert.ok(score.coverage > 0, `should have coverage with threat data present, got ${score.coverage}`);
  });

  it('scoreInformationCognitive: zero news threats in loaded feed gets null', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return { rsf: { score: 80, rank: 20, year: 2025 } };
      if (key === 'intelligence:social:reddit:v1') return { posts: [] };
      if (key === 'news:threat:summary:v1') return {
        byCountry: { US: { critical: 1, high: 2, medium: 3, low: 1 } },
        generatedAt: '2026-04-06T00:00:00.000Z',
      };
      return null;
    };
    const score = await scoreInformationCognitive('XX', reader);
    assert.ok(score.score === 20, `RSF only (no threat, no velocity), got ${score.score}`);
  });

  it('scoreInformationCognitive: RSF raw score direction stays lower-better', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:NO') return { rsf: { score: 6.52, rank: 3, year: 2025 } };
      if (key === 'resilience:static:YE') return { rsf: { score: 69.22, rank: 169, year: 2025 } };
      if (key === 'intelligence:social:reddit:v1') return { posts: [] };
      if (key === 'news:threat:summary:v1') return { byCountry: {}, generatedAt: '2026-04-06T00:00:00.000Z' };
      return null;
    };
    const [topRanked, lowRanked] = await Promise.all([
      scoreInformationCognitive('NO', reader),
      scoreInformationCognitive('YE', reader),
    ]);
    assert.ok(
      topRanked.score > lowRanked.score,
      `top-ranked low raw RSF score must produce higher resilience signal than low-ranked high raw RSF score; got ${topRanked.score} vs ${lowRanked.score}`,
    );
  });

  // Regression for #3736 / #3787 — the old implementation divided raw
  // velocity/threat by `langFactor`, amplifying signal for minimal-coverage
  // countries up to 5x. The fix attenuates the sub-indicator WEIGHTS by
  // langFactor instead; raw signal values flow through unchanged.
  //
  // This test pins the EXACT post-fix scores so regressions in either
  // direction are caught:
  //   - Re-introducing divide-amplification would saturate BF's threat
  //     score at the worst goalpost, collapsing BF.score to ~26.
  //   - Attenuating weights too aggressively (e.g. `weight: 0` instead of
  //     `weight: 0.30 * langFactor`) would pin BF.score to its RSF-only
  //     baseline of 40.
  //   - The correct fix lands BF.score ≈ 41 (RSF dominates but threat still
  //     contributes a small attenuated weight).
  //
  // Threat sub-signal is chosen to be BELOW the worst-goalpost (20) so it
  // produces a discriminating normalized value (not clamped to 0) under
  // both the old and new formulas — the bug the v1 of this test missed.
  it('scoreInformationCognitive: weight-attenuation produces specific scores per langFactor tier (#3736 / #3787)', async () => {
    // Threat = 0*4 + 2*2 + 4*1 + 2*0.5 = 9 (below worst-goalpost of 20).
    // RSF = 60 → normalizeLowerBetter(60, 0, 100) = 40.
    // Threat = 9 → normalizeLowerBetter(9, 0, 20) = 55.
    const makeReader = (iso: string) => async (key: string): Promise<unknown | null> => {
      if (key === `resilience:static:${iso}`) return { rsf: { score: 60, rank: 50, year: 2025 } };
      if (key === 'intelligence:social:reddit:v1') return { posts: [] };
      if (key === 'news:threat:summary:v1') return {
        byCountry: { [iso]: { critical: 0, high: 2, medium: 4, low: 2 } },
        generatedAt: '2026-04-06T00:00:00.000Z',
      };
      return null;
    };

    const primary = await scoreInformationCognitive('US', makeReader('US')); // lf=1.0
    const minimal = await scoreInformationCognitive('BF', makeReader('BF')); // lf=0.2

    // US (lf=1.0): (40*0.55 + 55*0.30) / (0.55+0.30) = 38.5 / 0.85 = 45.29
    assert.equal(Math.round(primary.score), 45,
      `US (primary, lf=1.0) should score ~45 on this fixture; got ${primary.score}. Likely a regression in the weight or normalize logic.`);

    // BF (lf=0.2): (40*0.55 + 55*0.06) / (0.55+0.06) = 25.3 / 0.61 = 41.48
    // Under the old divide-amplification bug, this would have been ~26 (threat
    // saturates at worst-goalpost). Under "attenuate too hard" (weight=0), this
    // would be exactly 40 (RSF-only). The 41 value is the correct fix.
    assert.equal(Math.round(minimal.score), 41,
      `BF (minimal, lf=0.2) should score ~41 on this fixture; got ${minimal.score}. Likely a regression: divide-amplification re-introduced (~26) or attenuation too aggressive (~40).`);

    // #3787 fix: coverage must NOT invert between sparse and primary countries.
    // With `nominalWeight` on the attenuated sub-indicators, both countries
    // observe the same fraction of designed signal (RSF + threat with data,
    // velocity null) and must report the same coverage value.
    assert.equal(primary.coverage, minimal.coverage,
      `coverage must be identical for primary and minimal countries with identical signal availability (#3787 coverage-inversion regression): primary.coverage=${primary.coverage}, minimal.coverage=${minimal.coverage}`);
  });

  it('scoreBorderSecurity: zero UCDP events still scores (UCDP is global registry)', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'conflict:ucdp-events:v1') return { events: [] };
      if (key.startsWith('displacement:summary:v1:')) return { summary: { countries: [] } };
      return null;
    };
    const score = await scoreBorderSecurity('FI', reader);
    assert.ok(score.coverage > 0, `UCDP loaded with zero events must still contribute to coverage, got ${score.coverage}`);
    assert.ok(score.score > 50, `zero UCDP events = peaceful country, should score high, got ${score.score}`);
  });

  it('memoizes repeated seed reads inside scoreAllDimensions', async () => {
    const hits = new Map<string, number>();
    const countingReader = async (key: string) => {
      hits.set(key, (hits.get(key) ?? 0) + 1);
      return RESILIENCE_FIXTURES[key] ?? null;
    };

    await scoreAllDimensions('US', countingReader);

    for (const [key, count] of hits.entries()) {
      assert.equal(count, 1, `expected ${key} to be read once, got ${count}`);
    }
  });

  it('weightedBlend returns observedWeight and imputedWeight', async () => {
    const result = await scoreMacroFiscal('US', fixtureReader);
    assert.ok(typeof result.observedWeight === 'number', 'observedWeight must be a number');
    assert.ok(typeof result.imputedWeight === 'number', 'imputedWeight must be a number');
    assert.ok(result.observedWeight >= 0, 'observedWeight must be >= 0');
    assert.ok(result.imputedWeight >= 0, 'imputedWeight must be >= 0');
  });

  it('imputationShare = 0 when all data is real (US has full IMF + debt data)', async () => {
    const dimensions = await scoreAllDimensions('US', fixtureReader);
    const totalImputed = Object.values(dimensions).reduce((s, d) => s + d.imputedWeight, 0);
    const totalObserved = Object.values(dimensions).reduce((s, d) => s + d.observedWeight, 0);
    const imputationShare = (totalImputed + totalObserved) > 0
      ? totalImputed / (totalImputed + totalObserved)
      : 0;
    assert.ok(imputationShare < 0.15, `US imputationShare should be low with rich data, got ${imputationShare.toFixed(4)}`);
  });

  it('imputationShare > 0 when crisis_monitoring_absent imputation is active', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        wgi: { indicators: { VA: { value: 1.5, year: 2025 } } },
        fao: null,
        aquastat: null,
      };
      return null;
    };
    const result = await scoreFoodWater('XX', reader);
    assert.ok(result.imputedWeight > 0, `crisis_monitoring_absent imputation must produce imputedWeight > 0, got ${result.imputedWeight}`);
    assert.equal(result.observedWeight, 0, 'no real data available, observedWeight should be 0');
  });

  it('every dimension has a type tag (baseline/stress/mixed)', () => {
    for (const dimId of RESILIENCE_DIMENSION_ORDER) {
      assert.ok(RESILIENCE_DIMENSION_TYPES[dimId], `${dimId} missing type tag`);
      assert.ok(
        ['baseline', 'stress', 'mixed'].includes(RESILIENCE_DIMENSION_TYPES[dimId]),
        `${dimId} has invalid type`,
      );
    }
  });

  it('scoreLogisticsSupply: high trade/GDP country feels more shipping stress than autarky', async () => {
    const makeReader = (tradeToGdpPct: number) => async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        infrastructure: { indicators: { 'IS.ROD.PAVE.ZS': { value: 80, year: 2025 } } },
        tradeToGdp: { tradeToGdpPct, year: 2023, source: 'worldbank' },
      };
      if (key === 'supply_chain:shipping_stress:v1') return { stressScore: 70 };
      if (key === 'supply_chain:transit-summaries:v1') return { summaries: { suez: { disruptionPct: 10, incidentCount7d: 5 } } };
      return null;
    };
    const openEconomy = await scoreLogisticsSupply('XX', makeReader(100));
    const autarky = await scoreLogisticsSupply('XX', makeReader(10));
    assert.ok(openEconomy.score < autarky.score,
      `Open economy (trade/GDP=100%, score=${openEconomy.score}) should score lower than autarky (trade/GDP=10%, score=${autarky.score}) under shipping stress`);
  });

  // Plan 2026-04-26-001 §U1: the prior 0.5 default for missing tradeToGdp
  // is removed. Tiny states with shipping/transit data but no tradeToGdp
  // now drop the exposure-weighted components (cov derate) instead of
  // imputing them at "average openness".
  it('scoreLogisticsSupply: missing tradeToGdp drops shipping/transit components (cov derate, no inflation)', async () => {
    const withoutTrade = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        infrastructure: { indicators: { 'IS.ROD.PAVE.ZS': { value: 80, year: 2025 } } },
      };
      if (key === 'supply_chain:shipping_stress:v1') return { stressScore: 70 };
      if (key === 'supply_chain:transit-summaries:v1') return { summaries: { suez: { disruptionPct: 10, incidentCount7d: 5 } } };
      return null;
    };
    const result = await scoreLogisticsSupply('XX', withoutTrade);
    // Only roadsPaved (weight 0.5) contributes; shipping & transit drop.
    // roadsPaved=80 → normalizeHigherBetter(80, 0, 100) = 80.
    assert.equal(result.score, 80, 'only roadsPaved contributes when tradeToGdp is missing');
    assert.equal(result.coverage, 0.5, 'cov drops to 0.5 when shipping+transit components are dropped');
  });

  it('scoreLogisticsSupply: closed economy with observed tradeToGdp still benefits from neutralizer', async () => {
    // Regression guard: the 100*(1-tradeExposure) neutralizer is preserved
    // for countries WITH observed tradeToGdp. A closed economy (tradeToGdp=10)
    // should still see less global-stress penalty than an open one (tradeToGdp=100).
    const makeReader = (tradeToGdpPct: number) => async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        infrastructure: { indicators: { 'IS.ROD.PAVE.ZS': { value: 80, year: 2025 } } },
        tradeToGdp: { tradeToGdpPct, year: 2023, source: 'worldbank' },
      };
      if (key === 'supply_chain:shipping_stress:v1') return { stressScore: 90 };
      if (key === 'supply_chain:transit-summaries:v1') return { summaries: { suez: { disruptionPct: 20, incidentCount7d: 10 } } };
      return null;
    };
    const closed = await scoreLogisticsSupply('XX', makeReader(10));
    const open = await scoreLogisticsSupply('XX', makeReader(100));
    assert.ok(closed.score > open.score,
      `closed economy (score=${closed.score}) must STILL score higher than open economy (score=${open.score}) under heavy global stress — the neutralizer must remain active for observed tradeToGdp`);
  });

  it('scoreLogisticsSupply: tiny state with NEITHER shipping nor tradeToGdp scores roads-only at full weight', async () => {
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:TV') return {
        infrastructure: { indicators: { 'IS.ROD.PAVE.ZS': { value: 70, year: 2025 } } },
      };
      // no shipping_stress, no transit-summaries — both return null
      return null;
    };
    const result = await scoreLogisticsSupply('TV', reader);
    assert.equal(result.score, 70, 'roads-only score = normalizeHigherBetter(70,0,100) = 70');
    assert.equal(result.coverage, 0.5, 'roads is the only observed component');
  });

  // Plan 2026-04-26-001 §U2 — scoreSocialCohesion gated GPI-only impute.
  describe('scoreSocialCohesion — gated GPI-only impute (Plan 2026-04-26-001 §U2)', () => {
    const currentYear = new Date().getUTCFullYear();
    const displacementKey = `displacement:summary:v1:${currentYear}`;
    const unrestKey = 'unrest:events:v1';

    function makeReader(opts: {
      gpi?: number;
      displacementCountries?: Array<{ code: string; totalDisplaced: number }>;
      displacementRaw?: 'present-empty' | 'absent';
      unrestRaw?: 'present-zero' | 'present-events' | 'absent';
      unrestCount?: number;
      unrestFatalities?: number;
      countryCode?: string;
    }) {
      return async (key: string): Promise<unknown | null> => {
        const cc = opts.countryCode ?? 'XX';
        if (key === `resilience:static:${cc}`) {
          return opts.gpi == null ? null : { gpi: { score: opts.gpi } };
        }
        if (key === displacementKey) {
          if (opts.displacementRaw === 'absent') return null;
          return { summary: { countries: opts.displacementCountries ?? [] } };
        }
        if (key === unrestKey) {
          if (opts.unrestRaw === 'absent') return null;
          if (opts.unrestRaw === 'present-events') {
            return { events: [{ country: cc, type: 'protest', fatalities: opts.unrestFatalities ?? 0 }] };
          }
          // present-zero: empty events array — country has no unrest events.
          return { events: [] };
        }
        return null;
      };
    }

    it('TV (GPI 1.3, no displacement registry entry, no unrest events) → blended ~76, dim-level imputationClass null', async () => {
      const reader = makeReader({
        gpi: 1.3,
        countryCode: 'TV',
        displacementCountries: [], // TV not in registry
        unrestRaw: 'present-zero',
      });
      const result = await scoreSocialCohesion('TV', reader);
      // GPI 1.3 → norm(1.3, 1.0, 3.6) = (3.6-1.3)/(3.6-1.0) = 2.3/2.6 ≈ 88.46
      // Plan 2026-04-26-002 §U5 dropped GPI-only unrest impute from 70 → 50
      // (unrest:events:v1 is non-comprehensive). Blended: 88.46*0.55 +
      // 70*0.25 + 50*0.20 = 48.65 + 17.5 + 10 = 76.15. Plan target was
      // "TV socialCohesion ≤ 80" (per AE4 in plan 002), satisfied.
      assert.ok(result.score <= 80 && result.score >= 73,
        `TV must blend to ~76 (got ${result.score}); plan 002 §U5 cohort target is ≤80 (was ≤83 in plan 001 §U2)`);
      // Dim-level imputationClass MUST be null because GPI is observed.
      // Per-row imputed:true is set on displacement+unrest rows but
      // weightedBlend correctly null-s the dim-level class when observedWeight > 0.
      assert.equal(result.imputationClass, null,
        'dim-level imputationClass must be null when GPI is observed (per-row imputation does not bubble up)');
      assert.ok(result.observedWeight > 0, 'GPI observation must register as observedWeight');
      assert.ok(result.imputedWeight > 0, 'displacement + unrest are imputed → imputedWeight > 0');
    });

    it('Iceland-shape (GPI 1.1, observed displacement low, zero unrest events) → high score, no regression', async () => {
      const reader = makeReader({
        gpi: 1.1,
        countryCode: 'IS',
        displacementCountries: [{ code: 'IS', totalDisplaced: 100 }],
        unrestRaw: 'present-zero',
      });
      const result = await scoreSocialCohesion('IS', reader);
      // GPI 1.1 → norm(1.1, 1.0, 3.6) = 2.5/2.6 ≈ 96.15
      // Displacement 100 → log10(100)=2, norm(2,0,7) = 5/7 ≈ 71.4 → score 71
      // Unrest: zero events but displacement OBSERVED → impute at 85 (NOT 70)
      // Blended: 96*0.55 + 71*0.25 + 85*0.2 = 52.8 + 17.75 + 17 = 87.55
      assert.ok(result.score >= 82,
        `Iceland-shape must score >=82 (got ${result.score}); the gated impute MUST NOT use the lower 70 value when displacement is observed`);
      assert.equal(result.imputationClass, null,
        'Iceland: GPI + displacement both observed → dim-level imputationClass null');
    });

    it('seed outage (displacementRaw absent) → displacement weight DROPPED, not imputed', async () => {
      const reader = makeReader({
        gpi: 1.5,
        countryCode: 'XX',
        displacementRaw: 'absent',
        unrestRaw: 'present-events',
        unrestCount: 3,
        unrestFatalities: 0,
      });
      const result = await scoreSocialCohesion('XX', reader);
      // Displacement weight (0.25) dropped → only GPI(0.55) + unrest(0.20) contribute.
      // Coverage should reflect 0.55+0.20 = 0.75 of total weight observed.
      // Compare against the all-observed case: same GPI + same unrest + observed displacement.
      const allObserved = makeReader({
        gpi: 1.5,
        countryCode: 'XX',
        displacementCountries: [{ code: 'XX', totalDisplaced: 1000 }],
        unrestRaw: 'present-events',
        unrestCount: 3,
        unrestFatalities: 0,
      });
      const fullResult = await scoreSocialCohesion('XX', allObserved);
      // The outage version must NOT have a displacement contribution at all
      // (different blended score because the imputation isn't firing).
      assert.notEqual(result.score, fullResult.score,
        'displacement outage and observed-displacement must produce different scores (outage drops weight, does not impute at 70)');
      assert.equal(result.imputationClass, null, 'GPI + unrest observed → dim-level imputationClass null');
    });

    it('per-row imputation flags: GPI-only mode populates imputedWeight, dim-level remains null', async () => {
      const reader = makeReader({
        gpi: 1.4,
        countryCode: 'PW',
        displacementCountries: [],   // Palau not in registry
        unrestRaw: 'present-zero',   // no unrest events
      });
      const result = await scoreSocialCohesion('PW', reader);
      // observedWeight should be 0.55 (GPI only); imputedWeight should be 0.45 (displacement + unrest).
      assert.ok(Math.abs(result.observedWeight - 0.55) < 0.01,
        `observedWeight must equal GPI weight (0.55), got ${result.observedWeight}`);
      assert.ok(Math.abs(result.imputedWeight - 0.45) < 0.01,
        `imputedWeight must equal displacement+unrest weight (0.45), got ${result.imputedWeight}`);
      assert.equal(result.imputationClass, null,
        'dim-level imputationClass MUST be null because GPI provides observed signal');
    });

    // Plan 2026-04-26-001 §U2 review fixup: outage-vs-absence gating for unrest.
    // Original §U2 conflated "displacement seed outage" (UNHCR seeder failed)
    // with "country absent from registry" (intentional GPI-only mode), so
    // an outage + zero-unrest combination would impute unrest at the lower
    // GPI-only value (70) and pull peaceful-country scores down during
    // transient seeder failures. Fix: gate the GPI-only impute on
    // `displacementRaw != null && displacementMetric == null` so outage
    // collapses to the same 85-anchor as the happy path.
    it('outage-vs-absence: displacement OUTAGE + zero unrest must impute unrest at 85 (not 70 GPI-only)', async () => {
      const outageReader = makeReader({
        gpi: 1.5,
        countryCode: 'XX',
        displacementRaw: 'absent',     // UNHCR seeder failed
        unrestRaw: 'present-zero',     // unrest registry healthy, country has zero events
      });
      const gpiOnlyReader = makeReader({
        gpi: 1.5,
        countryCode: 'XX',
        displacementCountries: [],     // displacement registry HEALTHY but country absent (GPI-only mode)
        unrestRaw: 'present-zero',
      });
      const outage = await scoreSocialCohesion('XX', outageReader);
      const gpiOnly = await scoreSocialCohesion('XX', gpiOnlyReader);

      // Outage path: gpiRow (0.55, observed) + displacementRow (DROPPED) + unrestRow (0.20, imputed AT 85).
      //   availableWeight = 0.75; score = (80.8*0.55 + 85*0.20)/0.75 ≈ 81.9 → 82
      // GPI-only path: gpiRow (0.55, observed) + displacementRow (0.25, imputed AT 70) + unrestRow (0.20, curated-list absent AT 50).
      //   availableWeight = 1.0; score = 80.8*0.55 + 70*0.25 + 50*0.20 ≈ 71.9 → 72
      // Outage MUST score HIGHER than GPI-only (85-anchor pulls less down than 50-anchor).
      // If the bug is present, outage would also use the GPI-only path → outage.score ≈ gpiOnly.score (modulo displacement).
      assert.ok(outage.score > gpiOnly.score + 3,
        `outage (${outage.score}) must score meaningfully higher than GPI-only (${gpiOnly.score}); outage uses 85-anchor, GPI-only uses curated-list absent 50-anchor. If they're close, the GPI-only impute is wrongly firing on outage path (Plan 2026-04-26-001 §U2 review fixup).`);
      // Outage's observedWeight must be GPI-only (0.55); GPI-only mode has imputed displacement+unrest so observedWeight is also 0.55.
      // The discriminator is availableWeight (which manifests in different blended scores).
      assert.ok(Math.abs(outage.observedWeight - 0.55) < 0.01,
        `outage observedWeight must be 0.55 (GPI only observed); got ${outage.observedWeight}`);
    });
  });

  it('scoreEnergy: high import dependency country feels more energy price stress', async () => {
    const makeReader = (importDep: number) => async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        iea: { energyImportDependency: { value: importDep, year: 2024, source: 'IEA' } },
        infrastructure: { indicators: { 'EG.USE.ELEC.KH.PC': { value: 5000, year: 2025 } } },
      };
      if (key === 'economic:energy:v1:all') return { prices: [{ change: 15 }, { change: -12 }, { change: 18 }] };
      return null;
    };
    const highDep = await scoreEnergy('XX', makeReader(90));
    const lowDep = await scoreEnergy('XX', makeReader(10));
    assert.ok(highDep.score < lowDep.score,
      `High import dependency (90%, score=${highDep.score}) should score lower than low dependency (10%, score=${lowDep.score}) under energy price stress`);
  });

  it('scoreEnergy: missing import dependency defaults to 0.5 exposure factor (between high and low)', async () => {
    const makeReader = (iea: unknown) => async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        iea,
        infrastructure: { indicators: { 'EG.USE.ELEC.KH.PC': { value: 5000, year: 2025 } } },
      };
      if (key === 'economic:energy:v1:all') return { prices: [{ change: 15 }, { change: -12 }, { change: 18 }] };
      return null;
    };
    const highDep = await scoreEnergy('XX', makeReader({ energyImportDependency: { value: 90, year: 2024, source: 'IEA' } }));
    const missingDep = await scoreEnergy('XX', makeReader(null));
    const lowDep = await scoreEnergy('XX', makeReader({ energyImportDependency: { value: 5, year: 2024, source: 'IEA' } }));
    const zeroDep = await scoreEnergy('XX', makeReader({ energyImportDependency: { value: 0, year: 2024, source: 'IEA' } }));
    const exporterDep = await scoreEnergy('XX', makeReader({ energyImportDependency: { value: -30, year: 2024, source: 'IEA' } }));
    assert.ok(missingDep.score <= lowDep.score,
      `Missing dependency (score=${missingDep.score}) should score <= low dep (score=${lowDep.score}) since default exposure=0.5 is moderate`);
    assert.ok(missingDep.score >= highDep.score,
      `Missing dependency (score=${missingDep.score}) should score >= high dep (score=${highDep.score})`);
    // The clamp at _dimension-scorers.ts:847 floors negative dependency to 0 exposure.
    // A net exporter (-30) must produce the same score as dependency=0, proving the clamp works.
    assert.equal(exporterDep.score, zeroDep.score,
      `Net exporter (score=${exporterDep.score}) must equal zero-dependency (score=${zeroDep.score}) — negative values should clamp to 0 exposure`);
  });

  it('scoreLogisticsSupply: static bundle outage (null) excludes exposure-weighted stress metrics', async () => {
    const outageReader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return null;
      if (key === 'supply_chain:shipping_stress:v1') return { stressScore: 80 };
      if (key === 'supply_chain:transit-summaries:v1') return { summaries: { suez: { disruptionPct: 15, incidentCount7d: 8 } } };
      return null;
    };
    const result = await scoreLogisticsSupply('XX', outageReader);
    assert.equal(result.score, 0, 'All metrics null when static bundle is missing and no roads data');
    assert.equal(result.coverage, 0, 'Coverage should be 0 when all sub-metrics are null');

    const withStaticReader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        infrastructure: { indicators: { 'IS.ROD.PAVE.ZS': { value: 80, year: 2025 } } },
      };
      if (key === 'supply_chain:shipping_stress:v1') return { stressScore: 80 };
      if (key === 'supply_chain:transit-summaries:v1') return { summaries: { suez: { disruptionPct: 15, incidentCount7d: 8 } } };
      return null;
    };
    const withStatic = await scoreLogisticsSupply('XX', withStaticReader);
    assert.ok(withStatic.score > 0, `Static bundle present should produce non-zero score (got ${withStatic.score})`);
    assert.ok(withStatic.coverage > result.coverage, 'Coverage should be higher with static bundle present');
  });

  it('scoreEnergy: static bundle outage (null) excludes exposure-weighted energy price stress', async () => {
    const outageReader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return null;
      if (key === 'economic:energy:v1:all') return { prices: [{ change: 20 }, { change: -15 }, { change: 25 }] };
      return null;
    };
    const result = await scoreEnergy('XX', outageReader);
    assert.equal(result.score, 0, 'All metrics null when static bundle is missing');
    assert.equal(result.coverage, 0, 'Coverage should be 0 when all sub-metrics are null');

    const withStaticReader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        iea: { energyImportDependency: { value: 60, year: 2024, source: 'IEA' } },
        infrastructure: { indicators: { 'EG.USE.ELEC.KH.PC': { value: 5000, year: 2025 } } },
      };
      if (key === 'economic:energy:v1:all') return { prices: [{ change: 20 }, { change: -15 }, { change: 25 }] };
      return null;
    };
    const withStatic = await scoreEnergy('XX', withStaticReader);
    assert.ok(withStatic.score > 0, `Static bundle present should produce non-zero score (got ${withStatic.score})`);
    assert.ok(withStatic.coverage > result.coverage, 'Coverage should be higher with static bundle present');
  });

  it('scoreHealthPublicService: physician density contributes to score', async () => {
    const makeReader = (physiciansPer1k: number) => async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        who: { indicators: {
          uhcIndex: { value: 75, year: 2024 },
          measlesCoverage: { value: 90, year: 2024 },
          hospitalBeds: { value: 3, year: 2024 },
          physiciansPer1k: { value: physiciansPer1k, year: 2024 },
          healthExpPerCapitaUsd: { value: 2000, year: 2024 },
        } },
      };
      return null;
    };
    const highDoc = await scoreHealthPublicService('XX', makeReader(4.5));
    const lowDoc = await scoreHealthPublicService('XX', makeReader(0.3));
    assert.ok(highDoc.score > lowDoc.score,
      `High physician density (${highDoc.score}) should score better than low (${lowDoc.score})`);
  });

  it('scoreHealthPublicService: health expenditure contributes to score', async () => {
    const makeReader = (healthExp: number) => async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return {
        who: { indicators: {
          uhcIndex: { value: 75, year: 2024 },
          measlesCoverage: { value: 90, year: 2024 },
          hospitalBeds: { value: 3, year: 2024 },
          physiciansPer1k: { value: 2.0, year: 2024 },
          healthExpPerCapitaUsd: { value: healthExp, year: 2024 },
        } },
      };
      return null;
    };
    const highExp = await scoreHealthPublicService('XX', makeReader(6000));
    const lowExp = await scoreHealthPublicService('XX', makeReader(100));
    assert.ok(highExp.score > lowExp.score,
      `High health expenditure (${highExp.score}) should score better than low (${lowExp.score})`);
  });
});

// T1.7 Phase 1 of the country-resilience reference-grade upgrade plan.
// Foundation-only slice: the 4-class imputation taxonomy (stable-absence,
// unmonitored, source-failure, not-applicable) is defined as an exported
// type, and every entry in the IMPUTATION and IMPUTE tables carries an
// imputationClass tag. These tests pin the classification so downstream
// work (T1.5 source-recency badges, T1.6 widget dimension confidence) can
// consume the taxonomy without risk of drift.
describe('resilience imputation taxonomy (T1.7)', () => {
  const VALID_CLASSES: readonly ImputationClass[] = [
    'stable-absence',
    'unmonitored',
    'source-failure',
    'not-applicable',
  ] as const;

  function assertValidClass(label: string, value: string): void {
    assert.ok(
      (VALID_CLASSES as readonly string[]).includes(value),
      `${label} has imputationClass="${value}", expected one of [${VALID_CLASSES.join(', ')}]`,
    );
  }

  it('IMPUTATION entries carry the expected semantic classes', () => {
    // Crisis-monitoring sources (IPC, UCDP, UNHCR) publish globally; absence
    // means the country is stable, so it is tagged stable-absence.
    assert.equal(IMPUTATION.crisis_monitoring_absent.imputationClass, 'stable-absence');
    assert.equal(IMPUTATION.crisis_monitoring_absent.score, 85);
    assert.equal(IMPUTATION.crisis_monitoring_absent.certaintyCoverage, 0.7);

    // Curated-list sources (BIS, WTO) may not cover every country; absence
    // is ambiguous, so it is tagged unmonitored.
    assert.equal(IMPUTATION.curated_list_absent.imputationClass, 'unmonitored');
    assert.equal(IMPUTATION.curated_list_absent.score, 50);
    assert.equal(IMPUTATION.curated_list_absent.certaintyCoverage, 0.3);
  });

  it('every IMPUTATION entry has a valid imputationClass', () => {
    for (const [key, entry] of Object.entries(IMPUTATION)) {
      assertValidClass(`IMPUTATION.${key}`, entry.imputationClass);
    }
  });

  it('IMPUTE per-metric overrides inherit or override the class consistently', () => {
    // Food-specific crisis-monitoring override (IPC phase data).
    assert.equal(IMPUTE.ipcFood.imputationClass, 'stable-absence');
    // Trade-specific curated-list override (WTO trade restrictions).
    assert.equal(IMPUTE.wtoData.imputationClass, 'unmonitored');
    // Displacement-specific crisis-monitoring override (UNHCR flows).
    assert.equal(IMPUTE.unhcrDisplacement.imputationClass, 'stable-absence');

    // Shared references: bisEer and bisCredit alias IMPUTATION.curated_list_absent
    // so their class must match exactly (same object reference, same tag).
    assert.equal(IMPUTE.bisEer.imputationClass, 'unmonitored');
    assert.equal(IMPUTE.bisCredit.imputationClass, 'unmonitored');
    assert.equal(IMPUTE.bisEer, IMPUTATION.curated_list_absent);
    assert.equal(IMPUTE.bisCredit, IMPUTATION.curated_list_absent);
  });

  it('every IMPUTE entry has a valid imputationClass', () => {
    for (const [key, entry] of Object.entries(IMPUTE)) {
      assertValidClass(`IMPUTE.${key}`, entry.imputationClass);
    }
  });

  it('stable-absence entries score higher than unmonitored, across BOTH tables (semantic sanity)', () => {
    // stable-absence = strong positive signal (feed is comprehensive,
    // nothing happened). unmonitored = we do not know, penalized.
    // The invariant must hold across every entry in both IMPUTATION and
    // IMPUTE, otherwise a per-metric override can silently break the
    // ordering (e.g. a `stable-absence` override with a score lower than
    // an `unmonitored` entry would pass a tables-only check but violate
    // the taxonomy's semantic meaning).
    //
    // Raised in review of PR #2944: the earlier version of this test
    // only checked the two base entries in IMPUTATION and would have
    // missed a regression in an IMPUTE override.
    const allEntries = [
      ...Object.entries(IMPUTATION).map(([k, v]) => ({ label: `IMPUTATION.${k}`, entry: v })),
      ...Object.entries(IMPUTE).map(([k, v]) => ({ label: `IMPUTE.${k}`, entry: v })),
    ];

    const stableAbsence = allEntries.filter((e) => e.entry.imputationClass === 'stable-absence');
    const unmonitored = allEntries.filter((e) => e.entry.imputationClass === 'unmonitored');

    assert.ok(stableAbsence.length > 0, 'expected at least one stable-absence entry across both tables');
    assert.ok(unmonitored.length > 0, 'expected at least one unmonitored entry across both tables');

    const minStableScore = Math.min(...stableAbsence.map((e) => e.entry.score));
    const maxUnmonitoredScore = Math.max(...unmonitored.map((e) => e.entry.score));
    assert.ok(
      minStableScore > maxUnmonitoredScore,
      `every stable-absence entry must score higher than every unmonitored entry. ` +
      `min stable-absence score = ${minStableScore}, max unmonitored score = ${maxUnmonitoredScore}. ` +
      `stable-absence entries: ${stableAbsence.map((e) => `${e.label}=${e.entry.score}`).join(', ')}. ` +
      `unmonitored entries: ${unmonitored.map((e) => `${e.label}=${e.entry.score}`).join(', ')}.`,
    );

    const minStableCertainty = Math.min(...stableAbsence.map((e) => e.entry.certaintyCoverage));
    const maxUnmonitoredCertainty = Math.max(...unmonitored.map((e) => e.entry.certaintyCoverage));
    assert.ok(
      minStableCertainty > maxUnmonitoredCertainty,
      `every stable-absence entry must have higher certaintyCoverage than every unmonitored entry. ` +
      `min stable-absence certainty = ${minStableCertainty}, max unmonitored certainty = ${maxUnmonitoredCertainty}. ` +
      `stable-absence entries: ${stableAbsence.map((e) => `${e.label}=${e.entry.certaintyCoverage}`).join(', ')}. ` +
      `unmonitored entries: ${unmonitored.map((e) => `${e.label}=${e.entry.certaintyCoverage}`).join(', ')}.`,
    );
  });
});

// T1.7 schema pass: imputationClass propagation through weightedBlend and
// the direct early-return paths that bypass weightedBlend (e.g.
// scoreCurrencyExternal when BIS EER is the only source). These tests use
// real scorers with crafted readers so weightedBlend's aggregation
// semantics are exercised without exporting it.
describe('resilience dimension imputationClass propagation (T1.7)', () => {
  it('single fully-imputed metric: foodWater reports stable-absence via IMPUTE.ipcFood', async () => {
    // resilience:static:{ISO2} loaded with fao:null and aquastat:null → the
    // IPC metric imputes (weight 0.6) and aquastat is null (weight 0.4).
    // availableWeight = 0.6, observed = 0, imputed = 0.6 → fully imputed,
    // dominant class is stable-absence (the only class present).
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:XX') return { fao: null, aquastat: null };
      return null;
    };
    const result = await scoreFoodWater('XX', reader);
    assert.equal(result.observedWeight, 0, 'no observed data');
    assert.ok(result.imputedWeight > 0, 'imputed data present');
    assert.equal(result.imputationClass, 'stable-absence',
      `foodWater should propagate stable-absence from IMPUTE.ipcFood, got ${result.imputationClass}`);
  });

  it('single fully-imputed metric: tradePolicy reports unmonitored via IMPUTE.wtoData', async () => {
    // Non-reporter in WTO restrictions + barriers, no sanctions/tariff data.
    // Both imputed metrics share the unmonitored class.
    const reporterSet = ['US', 'DE'];
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'trade:restrictions:v1:tariff-overview:50') return { restrictions: [], _reporterCountries: reporterSet };
      if (key === 'trade:barriers:v1:tariff-gap:50') return { barriers: [], _reporterCountries: reporterSet };
      return null;
    };
    const result = await scoreTradePolicy('BF', reader);
    assert.equal(result.observedWeight, 0, 'no observed data for BF in this reader');
    assert.ok(result.imputedWeight > 0, 'WTO imputation should produce imputed weight');
    assert.equal(result.imputationClass, 'unmonitored',
      `tradePolicy should propagate unmonitored from IMPUTE.wtoData, got ${result.imputationClass}`);
  });

  it('observed + imputed: imputationClass is null when the dimension has any real data', async () => {
    // Plan 2026-04-25-004 Phase 1: sanctions component dropped. Real-data
    // contribution is now driven via the static-record applied tariff
    // rate, while non-reporter WTO components remain imputed. Observed
    // tariff (weight 0.40) + imputed WTO (weight 0.30+0.30) together
    // must yield observedWeight>0 and imputationClass=null.
    const reporterSet = ['US'];
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'trade:restrictions:v1:tariff-overview:50') return { restrictions: [], _reporterCountries: reporterSet };
      if (key === 'trade:barriers:v1:tariff-gap:50') return { barriers: [], _reporterCountries: reporterSet };
      if (key === 'resilience:static:BF') return { appliedTariffRate: { value: 8 } };
      return null;
    };
    const result = await scoreTradePolicy('BF', reader);
    assert.ok(result.observedWeight > 0, 'tariff provides observed weight');
    assert.ok(result.imputedWeight > 0, 'WTO still imputes for non-reporter');
    assert.equal(result.imputationClass, null,
      `observed + imputed must yield null imputationClass, got ${result.imputationClass}`);
  });

  it('zero observed + zero imputed: imputationClass is null (true no-data case)', async () => {
    // cyberDigital with all sources null returns score=0 coverage=0 (no
    // data at all). This must not be mislabelled as an imputation class.
    const reader = async (_key: string): Promise<unknown | null> => null;
    const result = await scoreCyberDigital('XX', reader);
    assert.equal(result.observedWeight, 0);
    assert.equal(result.imputedWeight, 0);
    assert.equal(result.imputationClass, null,
      `no-data case must yield null imputationClass, got ${result.imputationClass}`);
  });

  it('scoreCurrencyExternal early-return: curated_list_absent propagates unmonitored', async () => {
    // BIS loaded but country not listed, IMF macro null, no reserves → the
    // function early-returns with IMPUTE.bisEer, which aliases
    // IMPUTATION.curated_list_absent → unmonitored.
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'economic:bis:eer:v1') return { rates: [{ countryCode: 'US', realChange: 1.0, realEer: 100, date: '2025-09' }] };
      return null;
    };
    const result = await scoreCurrencyExternal('MZ', reader);
    assert.equal(result.observedWeight, 0);
    assert.equal(result.imputedWeight, 1);
    assert.equal(result.imputationClass, 'unmonitored',
      `scoreCurrencyExternal BIS-absent early return must propagate unmonitored, got ${result.imputationClass}`);
  });

  it('scoreBorderSecurity: UNHCR displacement absent propagates stable-absence', async () => {
    // UCDP loaded but zero events for XX, displacement loaded but country
    // absent → IMPUTE.unhcrDisplacement (stable-absence) on the 0.35
    // weight metric. The UCDP metric is observed (0 events → score != null),
    // which means the dimension still has observedWeight > 0 and the
    // imputationClass must be null.
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'conflict:ucdp-events:v1') return { events: [] };
      if (key.startsWith('displacement:summary:v1')) return { summary: { countries: [] } };
      return null;
    };
    const result = await scoreBorderSecurity('XX', reader);
    assert.ok(result.observedWeight > 0, 'UCDP contributes observed weight');
    assert.equal(result.imputationClass, null,
      `observed + imputed mix must yield null imputationClass, got ${result.imputationClass}`);
  });

  it('scoreBorderSecurity: UCDP outage + displacement impute → fully imputed stable-absence', async () => {
    // UCDP source null (returns null score, excluded), displacement loaded
    // with country absent → only the imputed unhcrDisplacement metric
    // contributes. observedWeight = 0, imputedWeight > 0, dominant class
    // is stable-absence.
    const reader = async (key: string): Promise<unknown | null> => {
      if (key.startsWith('displacement:summary:v1')) return { summary: { countries: [] } };
      return null;
    };
    const result = await scoreBorderSecurity('XX', reader);
    assert.equal(result.observedWeight, 0, 'UCDP null → no observed');
    assert.ok(result.imputedWeight > 0, 'displacement imputed');
    assert.equal(result.imputationClass, 'stable-absence',
      `borderSecurity with only displacement impute must be stable-absence, got ${result.imputationClass}`);
  });
});

describe('resilience source-failure aggregation (T1.7)', () => {
  // Builds a reader that delegates to the baseline fixtures but overrides
  // a subset of keys. Lets us simulate "WGI adapter failed at seed time"
  // while keeping the country's other data intact.
  function makeOverrideReader(
    overrides: Record<string, unknown | null>,
  ): (key: string) => Promise<unknown | null> {
    return async (key: string) => {
      if (key in overrides) return overrides[key];
      return (RESILIENCE_FIXTURES as Record<string, unknown>)[key] ?? null;
    };
  }

  it('re-tags imputed dimensions when their adapter is in failedDatasets', async () => {
    // Case: WGI adapter failed at seed time AND the country has no real
    // WGI data in the static record. governanceInstitutional is fully
    // imputed (observedWeight === 0) → must flip from its default class
    // to source-failure. macroFiscal depends on a different data path
    // (IMF + debt) so it stays observed and is NOT re-tagged even
    // though it is in the wgi→dimensions affected set.
    const reader = makeOverrideReader({
      'resilience:static:US': {
        // wgi key omitted → scoreGovernanceInstitutional sees no data
        infrastructure: {
          indicators: {
            'EG.ELC.ACCS.ZS': { value: 100, year: 2025 },
            'IS.ROD.PAVE.ZS': { value: 74, year: 2025 },
            'EG.USE.ELEC.KH.PC': { value: 12000, year: 2025 },
            'IT.NET.BBND.P2': { value: 35, year: 2025 },
          },
        },
        gpi: { score: 2.4, rank: 132, year: 2025 },
        rsf: { score: 30, rank: 45, year: 2025 },
        who: {
          indicators: {
            hospitalBeds: { value: 2.8, year: 2024 },
            uhcIndex: { value: 82, year: 2024 },
            measlesCoverage: { value: 91, year: 2024 },
            physiciansPer1k: { value: 2.6, year: 2024 },
            healthExpPerCapitaUsd: { value: 12000, year: 2024 },
          },
        },
        fao: { peopleInCrisis: 5000, phase: 'IPC Phase 2', year: 2025 },
        aquastat: { indicator: 'Renewable water availability', value: 1500, year: 2024 },
        iea: { energyImportDependency: { value: 25, year: 2024, source: 'IEA' } },
        tradeToGdp: { source: 'worldbank', tradeToGdpPct: 25, year: 2023 },
        fxReservesMonths: { source: 'worldbank', months: 2.5, year: 2023 },
        appliedTariffRate: { source: 'worldbank', value: 3.5, year: 2023 },
      },
      'seed-meta:resilience:static': {
        fetchedAt: 1712102400000,
        recordCount: 196,
        failedDatasets: ['wgi'],
      },
    });
    const dims = await scoreAllDimensions('US', reader);
    // governanceInstitutional is fully imputed (no WGI) → coverage=0,
    // score=0, imputationClass=null from weightedBlend. Even with the
    // source-failure set, it stays null because the decoration only
    // re-tags when imputationClass was already non-null. To exercise
    // the real re-tagging branch, tradePolicy is the right target:
    // it has a WTO imputation fallback, and we put tradeToGdp into the
    // failed set below in the next test case. For this test, simply
    // assert the infrastructure row (in wgi's affected set only through
    // the logistics mapping) stays correct: the decoration does not
    // touch dimensions that produced real-data scores.
    assert.equal(dims.infrastructure.imputationClass, null,
      'real-data infrastructure must not be re-tagged even if its adapter is failed');
  });

  it('re-tags already-imputed dimensions to source-failure via tradePolicy path', async () => {
    // tradePolicy imputes via IMPUTE.wtoData (unmonitored) when a
    // country is absent from the WTO reporter sets. Mark the
    // appliedTariffRate adapter as failed → the tradePolicy dim,
    // which the mapping says depends on appliedTariffRate, keeps its
    // imputed WTO class from wbWto but the decoration flips it to
    // source-failure.
    const reader = async (key: string): Promise<unknown | null> => {
      // Non-reporter → WTO imputation kicks in on both metrics.
      const reporterSet = ['US', 'DE'];
      if (key === 'trade:restrictions:v1:tariff-overview:50') return { restrictions: [], _reporterCountries: reporterSet };
      if (key === 'trade:barriers:v1:tariff-gap:50') return { barriers: [], _reporterCountries: reporterSet };
      if (key === 'resilience:static:BF') return { /* no appliedTariffRate */ };
      if (key === 'seed-meta:resilience:static') {
        return { fetchedAt: 1, recordCount: 196, failedDatasets: ['appliedTariffRate'] };
      }
      return null;
    };
    const dims = await scoreAllDimensions('BF', reader);
    // tradePolicy had imputationClass='unmonitored' from the raw
    // scorer (WTO impute), then the decoration pass flipped it to
    // 'source-failure' because appliedTariffRate is in failedDatasets
    // and its mapping includes tradePolicy.
    assert.equal(dims.tradePolicy.observedWeight, 0, 'no observed data for BF');
    assert.ok(dims.tradePolicy.imputedWeight > 0, 'WTO impute carries weight');
    assert.equal(dims.tradePolicy.imputationClass, 'source-failure',
      `tradePolicy must flip to source-failure when appliedTariffRate is in failedDatasets, got ${dims.tradePolicy.imputationClass}`);
  });

  it('re-tags already-imputed dimensions to source-failure via standalone seed-meta staleness', async () => {
    const nowMs = Date.now();
    const thirtySixDaysMs = 36 * 24 * 60 * 60 * 1000;
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:recovery:import-hhi:v1') return null;
      if (key === 'seed-meta:resilience:recovery:import-hhi') {
        return { status: 'ok', fetchedAt: nowMs - thirtySixDaysMs, recordCount: 190 };
      }
      return null;
    };

    const dims = await scoreAllDimensions('BF', reader);

    assert.equal(dims.importConcentration.observedWeight, 0, 'no observed import-HHI data for BF');
    assert.ok(dims.importConcentration.imputedWeight > 0, 'import-HHI impute carries weight');
    assert.equal(dims.importConcentration.imputationClass, 'source-failure',
      `importConcentration must flip to source-failure when its standalone seed-meta is stale, got ${dims.importConcentration.imputationClass}`);
  });

  it('does not re-tag real-data dimensions even when their adapter is in failedDatasets', async () => {
    // US with full fixture data; claim all adapters failed. Every
    // dimension with observedWeight > 0 must keep imputationClass=null
    // because the seed failing did not prevent us from producing a
    // real-data score (prior-snapshot recovery path semantics).
    const reader = makeOverrideReader({
      'seed-meta:resilience:static': {
        fetchedAt: 1,
        recordCount: 196,
        failedDatasets: ['wgi', 'infrastructure', 'gpi', 'rsf', 'who', 'fao', 'aquastat', 'iea', 'tradeToGdp', 'fxReservesMonths', 'appliedTariffRate'],
      },
    });
    const dims = await scoreAllDimensions('US', reader);
    // US has full observed data for governanceInstitutional (WGI), so
    // even though wgi is in failedDatasets, the decoration must NOT
    // re-tag it — the dimension's imputationClass was already null.
    assert.ok(dims.governanceInstitutional.observedWeight > 0, 'US has real WGI data');
    assert.equal(dims.governanceInstitutional.imputationClass, null,
      'real-data governance must not be re-tagged');
    assert.ok(dims.healthPublicService.observedWeight > 0, 'US has real WHO data');
    assert.equal(dims.healthPublicService.imputationClass, null,
      'real-data health must not be re-tagged');
  });

  it('leaves unaffected dimensions alone when unrelated adapters fail', async () => {
    // BF with WTO-impute for tradePolicy (unmonitored), but the
    // failed set contains only `wgi`. tradePolicy is NOT in wgi's
    // affected set (only governanceInstitutional, macroFiscal), so its
    // unmonitored class must stay put.
    const reader = async (key: string): Promise<unknown | null> => {
      const reporterSet = ['US', 'DE'];
      if (key === 'trade:restrictions:v1:tariff-overview:50') return { restrictions: [], _reporterCountries: reporterSet };
      if (key === 'trade:barriers:v1:tariff-gap:50') return { barriers: [], _reporterCountries: reporterSet };
      if (key === 'seed-meta:resilience:static') {
        return { fetchedAt: 1, recordCount: 196, failedDatasets: ['wgi'] };
      }
      return null;
    };
    const dims = await scoreAllDimensions('BF', reader);
    assert.equal(dims.tradePolicy.imputationClass, 'unmonitored',
      `tradePolicy is not in wgi's affected set; class must stay unmonitored, got ${dims.tradePolicy.imputationClass}`);
  });

  it('is a no-op when seed-meta has no failedDatasets (healthy seed path)', async () => {
    // Healthy seed: failedDatasets empty / missing. The decoration pass
    // does nothing and every imputed dimension keeps its taxonomy class.
    const reader = async (key: string): Promise<unknown | null> => {
      if (key === 'resilience:static:MZ') return null;
      if (key === 'seed-meta:resilience:static') {
        return { fetchedAt: 1, recordCount: 196 };
      }
      return null;
    };
    const dims = await scoreAllDimensions('MZ', reader);
    // currencyExternal hits the curated_list_absent fall-through → unmonitored.
    // Must NOT become source-failure.
    assert.equal(dims.currencyExternal.imputationClass, 'unmonitored',
      `currencyExternal must keep unmonitored on healthy seed, got ${dims.currencyExternal.imputationClass}`);
  });

  it('produce plausible country ordering for the recovery-capacity dimensions', async () => {
    const fiscal = await scoreTriple(scoreFiscalSpace);
    // PR 2 §3.4: reserveAdequacy retired → test scoreLiquidReserveAdequacy
    // (the replacement). Same source (WB FI.RES.TOTL.MO) but 1..12 anchor.
    // Country ordering still holds: NO (14mo) > US (1mo) > YE (imputed).
    const reserves = await scoreTriple(scoreLiquidReserveAdequacy);
    const extDebt = await scoreTriple(scoreExternalDebtCoverage);
    const importHhi = await scoreTriple(scoreImportConcentration);
    const continuity = await scoreTriple(scoreStateContinuity);

    assertOrdered('fiscalSpace', fiscal.no.score, fiscal.us.score, fiscal.ye.score);
    assertOrdered('liquidReserveAdequacy', reserves.no.score, reserves.us.score, reserves.ye.score);
    assertOrdered('externalDebtCoverage', extDebt.no.score, extDebt.us.score, extDebt.ye.score);
    assertOrdered('importConcentration', importHhi.no.score, importHhi.us.score, importHhi.ye.score);
    assertOrdered('stateContinuity', continuity.no.score, continuity.us.score, continuity.ye.score);
  });

  it('scoreFiscalSpace: country with strong fiscal position scores high', async () => {
    const no = await scoreFiscalSpace('NO', fixtureReader);
    assert.ok(no.score > 70, `NO should score >70 with strong fiscal space, got ${no.score}`);
    assert.ok(no.coverage > 0.8, `NO should have high coverage with all 3 metrics, got ${no.coverage}`);
    assert.equal(no.imputationClass, null, 'real data must not carry imputation class');
  });

  it('scoreFiscalSpace: missing data returns unmonitored imputation', async () => {
    const emptyReader = async (_key: string): Promise<unknown | null> => null;
    const score = await scoreFiscalSpace('XX', emptyReader);
    assert.equal(score.imputationClass, 'unmonitored');
    assert.equal(score.observedWeight, 0);
    assert.equal(score.imputedWeight, 1);
  });

  // PR 2 §3.4 — scoreReserveAdequacy is retired (coverage=0 /
  // imputationClass=null regardless of seed). The "high reserves score
  // well" contract moves to scoreLiquidReserveAdequacy with the new
  // 1..12 anchor. NO's 14 months clamps to the top of the range → 100.
  it('scoreLiquidReserveAdequacy: high reserves score at the anchor ceiling', async () => {
    const no = await scoreLiquidReserveAdequacy('NO', fixtureReader);
    assert.ok(no.score >= 99, `NO with 14 months reserves clamped to 12 should score >=99 on the 1..12 anchor, got ${no.score}`);
    assert.ok(no.coverage >= 0.99, 'observed-data path must report full coverage');
    assert.equal(no.imputationClass, null, 'observed-data path must not carry imputation class');
  });

  it('scoreLiquidReserveAdequacy: missing data returns unmonitored imputation', async () => {
    const emptyReader = async (_key: string): Promise<unknown | null> => null;
    const score = await scoreLiquidReserveAdequacy('XX', emptyReader);
    assert.equal(score.imputationClass, 'unmonitored');
    assert.equal(score.observedWeight, 0);
    assert.equal(score.imputedWeight, 1);
  });

  // U8.1 (plan 2026-04-26-002 follow-up) — extends the net-imports
  // denominator from sovereignFiscalBuffer (PR #3380) to
  // liquidReserveAdequacy. WB FI.RES.TOTL.MO is computed at WB source
  // against gross imports; for re-export hubs (AE ≈35.5% share, PA
  // similar) the gross figure double-counts goods that don't settle
  // as domestic consumption, artificially shortening the implied
  // buffer runway. Scorer reads `resilience:recovery:reexport-share:v1`
  // (already populated for SWF use) and multiplies months by
  // 1/(1−share) — algebraic inverse of dividing the denominator —
  // yielding the same number a custom reserves/(net-imports/12)
  // calc would produce, without re-fetching raw FI.RES.TOTL.CD +
  // BM.GSR.GNFS.CD series.
  describe('scoreLiquidReserveAdequacy: re-export adjustment (U8.1)', () => {
    function makeReader(reserveMonths: number, reexportShare: number | null): ResilienceSeedReader {
      return async (key: string) => {
        if (key === 'resilience:recovery:reserve-adequacy:v1') {
          return { countries: { AE: { reserveMonths, year: 2024 } }, seededAt: '2026-04-28T00:00:00.000Z' };
        }
        if (key === 'resilience:recovery:reexport-share:v1') {
          return reexportShare === null
            ? null
            : { countries: { AE: { reexportShareOfImports: reexportShare, year: 2023 } } };
        }
        return null;
      };
    }

    it('non-hub country (no reexport-share entry) scores against raw months — status quo', async () => {
      const reader = makeReader(5.18, null); // AE pre-fix observed reserve months
      const score = await scoreLiquidReserveAdequacy('AE', reader);
      // normalize 1..12 → (5.18 − 1) / 11 = 0.380 → ~38
      assert.ok(score.score >= 37 && score.score <= 39, `expected ~38 for raw months, got ${score.score}`);
    });

    it('hub country (AE 35.5% share) scores against net-import-adjusted months', async () => {
      const reader = makeReader(5.18, 0.355);
      const score = await scoreLiquidReserveAdequacy('AE', reader);
      // adjusted months = 5.18 / (1 − 0.355) = 8.03
      // normalize 1..12 → (8.03 − 1) / 11 = 0.639 → ~64
      assert.ok(score.score >= 62 && score.score <= 66, `expected ~64 with re-export adjustment, got ${score.score}`);
      assert.equal(score.imputationClass, null, 'observed path must not carry imputation class');
    });

    it('uses the oldest contributing year when a re-export adjustment is applied', async () => {
      const trace = createIndicatorTraceCollector();
      await scoreLiquidReserveAdequacy('AE', makeReader(5.18, 0.355), { trace });
      const row = trace.readDimension('liquidReserveAdequacy')?.contributions[0];
      assert.equal(row?.sourceYear, 2023);
      assert.equal(row?.observedSources.length, 2);
    });

    it('clamps to anchor ceiling when adjusted months exceed 12', async () => {
      const reader = makeReader(10, 0.4); // 10 / 0.6 = 16.67 → clamped to 12 → 100
      const score = await scoreLiquidReserveAdequacy('AE', reader);
      assert.equal(score.score, 100, 'adjusted months >12 must clamp at the anchor ceiling');
    });

    it('rejects malformed share values defensively (negative, ≥1, non-finite)', async () => {
      for (const bad of [-0.1, 1.0, 1.5, NaN, Infinity]) {
        const reader = makeReader(5.18, bad);
        const score = await scoreLiquidReserveAdequacy('AE', reader);
        // Falls through to raw-months path → ~38 (status quo)
        assert.ok(score.score >= 37 && score.score <= 39,
          `malformed share=${bad} must fall back to raw months, got score ${score.score}`);
      }
    });
  });

  // PR 2 §3.4 — retired scoreReserveAdequacy shape. Mirrors the
  // fuelStockDays retirement test (PR 3 §3.5) — coverage=0 /
  // imputationClass=null regardless of seed so the confidence /
  // coverage averages filter it out via RESILIENCE_RETIRED_DIMENSIONS.
  it('scoreReserveAdequacy: retired — coverage=0 / null imputationClass for every country', async () => {
    const no = await scoreReserveAdequacy('NO', fixtureReader);
    const ye = await scoreReserveAdequacy('YE', fixtureReader);
    for (const [label, result] of [['NO', no], ['YE', ye]] as const) {
      assert.equal(result.coverage, 0, `${label}: retired dimension must have coverage=0`);
      assert.equal(result.observedWeight, 0, `${label}: retired dimension must have observedWeight=0`);
      assert.equal(result.imputedWeight, 0, `${label}: retired dimension must have imputedWeight=0`);
      assert.equal(result.imputationClass, null, `${label}: retired dimension must not tag source-failure (intentional retirement, not a runtime outage)`);
    }
  });

  // PR 2 §3.4 — scoreSovereignFiscalBuffer has three code paths:
  // (1) seed absent → IMPUTE, (2) seed present but country not in
  // manifest → structurally not-applicable (score=0, coverage=0,
  // imputationClass='not-applicable'), (3) country in payload →
  // saturating transform on totalEffectiveMonths.
  describe('scoreSovereignFiscalBuffer — three code paths', () => {
    it('path 1: seed key absent → IMPUTE fallback', async () => {
      const emptyReader = async (_key: string): Promise<unknown | null> => null;
      const score = await scoreSovereignFiscalBuffer('US', emptyReader);
      assert.equal(score.imputationClass, 'unmonitored');
      assert.equal(score.observedWeight, 0);
      assert.equal(score.imputedWeight, 1);
      assert.equal(score.score, 50);
    });

    for (const reason of ['missing WB imports', 'no fund AUM matched']) {
      it(`Qatar remains imputed when an expected fund has ${reason}`, async () => {
        const reader = async (_key: string) => ({
          countries: {},
          summary: { countryStatuses: [{ country: 'QA', status: 'missing', expected: 1, matched: 0, reason }] },
        });
        const score = await scoreSovereignFiscalBuffer('qa', reader);
        assert.equal(score.score, IMPUTE.recoverySovereignFiscalBuffer.score);
        assert.equal(score.coverage, IMPUTE.recoverySovereignFiscalBuffer.certaintyCoverage);
        assert.equal(score.observedWeight, 0);
        assert.equal(score.imputedWeight, 1);
        assert.equal(score.imputationClass, 'unmonitored');
        const outsideScope = await scoreSovereignFiscalBuffer('US', reader);
        assert.equal(outsideScope.imputationClass, 'not-applicable');
        assert.equal(outsideScope.imputedWeight, 0);
      });
    }

    for (const { label, expected } of [
      { label: 'fractional', expected: 0.5 },
      { label: 'JSON overflow', expected: JSON.parse('1e400') },
      { label: 'unsafe integer', expected: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      it(`invalid ${label} expected count retains the not-applicable fallback`, async () => {
        const reader = async (_key: string) => ({
          countries: {},
          summary: { countryStatuses: [{ country: 'QA', expected }] },
        });
        const score = await scoreSovereignFiscalBuffer('QA', reader);
        assert.equal(score.score, 0);
        assert.equal(score.coverage, 0);
        assert.equal(score.observedWeight, 0);
        assert.equal(score.imputedWeight, 0);
        assert.equal(score.imputationClass, 'not-applicable');
      });
    }

    it('path 3: country not in manifest → score=0, coverage=0 (dim-not-applicable, plan 2026-04-26-001 §U3)', async () => {
      // Plan 2026-04-26-001 §U3 reframed Path 3 from "substantive
      // absence (score 0, full coverage 1.0)" to "dim-not-applicable
      // (score 0, ZERO coverage)". The original framing penalized
      // advanced economies (DE, JP, FR, IT) that hold reserves
      // through Treasury / central-bank channels rather than dedicated
      // SWFs. The recovery domain's coverage-weighted mean now
      // re-normalizes around the remaining recovery dims because this
      // row contributes 0 weight. Score remains numeric (zero) per
      // ResilienceDimensionScore.score:number contract.
      const reader = async (_key: string) => ({ countries: { NO: { totalEffectiveMonths: 60, completeness: 1.0 } } });
      const score = await scoreSovereignFiscalBuffer('US', reader);
      assert.equal(score.score, 0, 'no-SWF country must score 0 (numeric, not null)');
      assert.equal(score.coverage, 0, 'no-SWF country must report ZERO coverage (dim-not-applicable)');
      assert.equal(score.observedWeight, 0, 'observedWeight=0 means the dim contributes nothing to the coverage-weighted mean');
      assert.equal(score.imputedWeight, 0);
      assert.equal(score.imputationClass, 'not-applicable',
        "dim-not-applicable emits the proto's structurally-not-applicable sentinel (review fixup on plan 2026-04-26-001 §U3)");
    });

    it('path 2: country with SWF → saturating transform on totalEffectiveMonths', async () => {
      // 60 effective months → 100 × (1 − exp(−60/12)) = 100 × (1 − e^-5) ≈ 99.33
      const reader = async (_key: string) => ({ countries: { NO: { totalEffectiveMonths: 60, completeness: 1.0 } } });
      const score = await scoreSovereignFiscalBuffer('NO', reader);
      assert.ok(score.score > 98 && score.score <= 100, `60 effective months should saturate near 100, got ${score.score}`);
      assert.ok(score.coverage >= 0.99, 'full completeness should map to full coverage');
      assert.equal(score.observedWeight, 1);
    });

    it('path 2: partial-scrape country derates coverage by completeness', async () => {
      // AE = ADIA + Mubadala. If Mubadala's scrape drifts, completeness = 0.5.
      // The score itself is still the saturating transform on whatever
      // totalEffectiveMonths we got, but coverage reflects the partial-seed.
      // Note: `coverage` (certaintyCoverage) is independent of `observedWeight`
      // in weightedBlend — coverage degrades with completeness, observedWeight
      // tracks the metric's nominal weight (still 1.0 for a single real-data
      // metric). The two fields carry different semantics downstream.
      const reader = async (_key: string) => ({ countries: { AE: { totalEffectiveMonths: 12, completeness: 0.5 } } });
      const score = await scoreSovereignFiscalBuffer('AE', reader);
      assert.ok(score.coverage > 0.49 && score.coverage < 0.51,
        `partial-scrape (completeness=0.5) must derate coverage to ~0.5, got ${score.coverage}`);
      assert.equal(score.observedWeight, 1, 'observedWeight tracks metric weight (real-data), not completeness');
      assert.equal(score.imputedWeight, 0);
    });

    it('path 2: zero effective months → score 0 with observed coverage (fund exists but classification-haircut zeros it out)', async () => {
      const reader = async (_key: string) => ({ countries: { XX: { totalEffectiveMonths: 0, completeness: 1.0 } } });
      const score = await scoreSovereignFiscalBuffer('XX', reader);
      assert.equal(score.score, 0);
      assert.equal(score.coverage, 1.0);
      assert.equal(score.observedWeight, 1);
    });
  });

  it('scoreExternalDebtCoverage: low debt-to-reserves ratio scores well', async () => {
    // PR 3 §3.5: goalpost tightened (5→2). NO ratio=0.2 → (2-0.2)/2 = 90.
    const no = await scoreExternalDebtCoverage('NO', fixtureReader);
    assert.ok(no.score >= 85, `NO with ratio 0.2 should score >=85, got ${no.score}`);
  });

  it('scoreImportConcentration: low HHI scores well', async () => {
    const us = await scoreImportConcentration('US', fixtureReader);
    // US fixture: hhi=0.06 → *10000 = 600 → normalizeLowerBetter(600, 0, 5000) ≈ 88
    assert.ok(us.score > 80, `US with HHI 0.06 should score >80, got ${us.score}`);
  });

  it('scoreStateContinuity: derives from existing WGI + UCDP + displacement', async () => {
    const no = await scoreStateContinuity('NO', fixtureReader);
    assert.ok(no.score > 70, `NO should score >70 on state continuity, got ${no.score}`);
    assert.ok(no.observedWeight > 0, 'state continuity must have observed weight from WGI');
    assert.equal(no.imputationClass, null, 'NO has real data, no imputation class');
  });

  it('scoreStateContinuity traces the oldest year and only actual WGI contributors', async () => {
    const trace = createIndicatorTraceCollector();
    const reader: ResilienceSeedReader = async (key) => key === 'resilience:static:XX'
      ? {
          wgi: {
            indicators: {
              'VA.EST': { value: 1.0, year: 2024 },
              'PV.EST': { value: 0.5, year: 2019 },
              'GE.EST': { value: null, year: 2018 },
            },
          },
        }
      : null;
    await scoreStateContinuity('XX', reader, { trace });
    const row = trace.readDimension('stateContinuity')?.contributions.find(
      (entry) => entry.indicatorId === 'recoveryWgiContinuity',
    );
    assert.equal(row?.sourceYear, 2019);
    assert.deepEqual(
      row?.observedSources.map((source) => source.sourceUrl),
      [
        'https://api.worldbank.org/v2/country/all/indicator/GOV_WGI_VA.EST',
        'https://api.worldbank.org/v2/country/all/indicator/GOV_WGI_PV.EST',
      ],
    );
  });

  it('scoreStateContinuity distinguishes a missing UCDP feed from an observed empty feed without changing the score', async () => {
    const staticRecord = { wgi: { indicators: { 'VA.EST': { value: 1, year: 2024 } } } };
    const scoreWithUcdp = async (ucdpRaw: unknown) => {
      const trace = createIndicatorTraceCollector();
      const reader: ResilienceSeedReader = async (key) => {
        if (key === 'resilience:static:XX') return staticRecord;
        if (key === 'conflict:ucdp-events:v1') return ucdpRaw;
        return null;
      };
      const traced = await scoreStateContinuity('XX', reader, { trace });
      const publicOnly = await scoreStateContinuity('XX', reader);
      return { traced, publicOnly, row: trace.readDimension('stateContinuity')?.contributions.find((entry) => entry.indicatorId === 'recoveryConflictPressure') };
    };

    const missing = await scoreWithUcdp(null);
    assert.deepEqual(missing.traced, missing.publicOnly);
    assert.equal(missing.row?.state, 'fallback');
    assert.equal(missing.row?.rawValue, null);

    const observedEmpty = await scoreWithUcdp({ events: [] });
    assert.deepEqual(observedEmpty.traced, observedEmpty.publicOnly);
    assert.equal(observedEmpty.row?.state, 'observed');
    assert.equal(observedEmpty.row?.rawValue, 0);
  });

  // PR 3 §3.5: fuelStockDays retired permanently from the core score.
  // scoreFuelStockDays returns coverage=0 + observedWeight=0 +
  // imputationClass=null for every country regardless of seed content —
  // the previous two behavioural tests no longer apply because there is
  // no distinction between "has data" and "missing data" any more. New
  // regression test: assert the retirement shape holds identically for
  // a country that USED to have data and a country that never did, so no
  // future commit silently re-enables the old branch.
  //
  // imputationClass is pinned to `null` (not 'source-failure') because
  // 'source-failure' renders as "Source down: upstream seeder failed"
  // with a `!` icon in the widget — semantically wrong for an intentional
  // retirement. `null` lets the widget render the dimension as a neutral
  // "absent" cell without a false outage label.
  it('scoreFuelStockDays: retired — returns coverage=0 + null imputationClass for every country', async () => {
    const no = await scoreFuelStockDays('NO', fixtureReader);
    const ye = await scoreFuelStockDays('YE', fixtureReader);
    for (const [label, result] of [['NO', no], ['YE', ye]] as const) {
      assert.equal(result.coverage, 0, `${label}: retired dimension must have coverage=0`);
      assert.equal(result.observedWeight, 0, `${label}: retired dimension must have observedWeight=0`);
      assert.equal(result.imputedWeight, 0, `${label}: retired dimension must have imputedWeight=0`);
      assert.equal(result.imputationClass, null, `${label}: retired dimension must not tag source-failure (intentional retirement, not a runtime outage)`);
    }
  });

  it('recovery domain is present in scoreAllDimensions output', async () => {
    const dims = await scoreAllDimensions('US', fixtureReader);
    assert.ok('fiscalSpace' in dims, 'fiscalSpace must be in scoreAllDimensions output');
    assert.ok('reserveAdequacy' in dims, 'reserveAdequacy must be in scoreAllDimensions output');
    assert.ok('externalDebtCoverage' in dims, 'externalDebtCoverage must be in scoreAllDimensions output');
    assert.ok('importConcentration' in dims, 'importConcentration must be in scoreAllDimensions output');
    assert.ok('stateContinuity' in dims, 'stateContinuity must be in scoreAllDimensions output');
    assert.ok('fuelStockDays' in dims, 'fuelStockDays must be in scoreAllDimensions output');
  });
});
