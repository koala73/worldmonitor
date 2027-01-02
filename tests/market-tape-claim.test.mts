import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  tapeClaimForMarketSource,
  tapeClaimLabel,
} from '../src/services/market-tape-claim.ts';

describe('tapeClaimForMarketSource', () => {
  it('treats Yahoo as delayed even when a key exists', () => {
    assert.equal(
      tapeClaimForMarketSource({ source: 'yahoo', keyConfigured: true }),
      'delayed_unverified',
    );
    assert.notEqual(
      tapeClaimForMarketSource({ source: 'yahoo', keyConfigured: true }),
      'licensed_live',
    );
  });

  it('treats a missing Finnhub key as unconfigured, not a live outage', () => {
    assert.equal(
      tapeClaimForMarketSource({ source: 'finnhub', keyConfigured: false }),
      'unconfigured',
    );
    assert.equal(
      tapeClaimLabel(tapeClaimForMarketSource({ source: 'finnhub', keyConfigured: false })),
      'Data source not configured',
    );
  });

  it('does not promote a configured Finnhub key to licensed-live', () => {
    assert.equal(
      tapeClaimForMarketSource({ source: 'finnhub', keyConfigured: true }),
      'delayed_unverified',
    );
  });

  it('labels seeded quotes historical when the seed path is configured', () => {
    assert.equal(
      tapeClaimForMarketSource({ source: 'seed', keyConfigured: true }),
      'historical',
    );
  });

  it('requires an explicit rebroadcast confirmation for licensed-live', () => {
    assert.equal(
      tapeClaimForMarketSource({
        source: 'finnhub',
        keyConfigured: true,
        realtimeDisplayConfirmed: true,
      }),
      'licensed_live',
    );
    assert.equal(
      tapeClaimForMarketSource({
        source: 'yahoo',
        keyConfigured: true,
        realtimeDisplayConfirmed: true,
      }),
      'delayed_unverified',
    );
  });

  it('never promotes a seeded snapshot to licensed-live', () => {
    // A rebroadcast right is a property of the vendor relationship, not of a
    // cached row. The operator flag must not reclassify seed data.
    assert.equal(
      tapeClaimForMarketSource({
        source: 'seed',
        keyConfigured: true,
        realtimeDisplayConfirmed: true,
      }),
      'historical',
    );
  });

  it('reports a stale claim once a quote outlives its freshness budget', () => {
    const now = 1_700_000_000_000;
    assert.equal(
      tapeClaimForMarketSource({
        source: 'finnhub',
        keyConfigured: true,
        asOfMs: now - 60_000,
        maxFreshMs: 300_000,
        nowMs: now,
      }),
      'delayed_unverified',
    );
    assert.equal(
      tapeClaimForMarketSource({
        source: 'finnhub',
        keyConfigured: true,
        asOfMs: now - 600_000,
        maxFreshMs: 300_000,
        nowMs: now,
      }),
      'stale',
    );
    // Staleness outranks a rebroadcast right: an old row is not a live tape.
    assert.equal(
      tapeClaimForMarketSource({
        source: 'finnhub',
        keyConfigured: true,
        realtimeDisplayConfirmed: true,
        asOfMs: now - 600_000,
        maxFreshMs: 300_000,
        nowMs: now,
      }),
      'stale',
    );
  });
});
