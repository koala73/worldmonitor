import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { CONFLICT_ZONES } from '../shared/geo-data';

const FIGURE_FIELDS = ['casualties', 'displaced'] as const;

describe('conflict zone figures', () => {
  it('each name a source, a link and the date they count to', () => {
    let checked = 0;
    for (const zone of CONFLICT_ZONES) {
      for (const field of FIGURE_FIELDS) {
        const figure = zone[field];
        if (figure === undefined) continue;
        const label = `${zone.id}.${field}`;
        assert.match(figure.value, /\d/, `${label} is a number, not a phrase`);
        assert.ok(figure.source.trim(), `${label} names its source`);
        assert.equal(new URL(figure.url).protocol, 'https:', `${label} links to its source`);
        assert.match(figure.asOf, /^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/, `${label} is dated`);
        // ACLED's terms do not allow us to republish its counts.
        assert.doesNotMatch(`${figure.source} ${figure.url}`, /acled/i, label);
        checked += 1;
      }
    }
    assert.ok(checked > 0, 'at least one zone carries a figure');
  });

  it('reach the terminal catalog as text with the source and date', () => {
    const catalog = JSON.parse(readFileSync(new URL('../cli/src/tui/data/catalog.generated.json', import.meta.url), 'utf8'));
    for (const zone of CONFLICT_ZONES) {
      const entry = catalog.layers.conflictZones.find((z: { id: string }) => z.id === zone.id);
      for (const field of FIGURE_FIELDS) {
        const figure = zone[field];
        assert.equal(entry[field], figure && `${figure.value} (${figure.source}, ${figure.asOf})`, `${zone.id}.${field}`);
      }
    }
  });
});

describe('conflict zone descriptions', () => {
  const STALE_PATTERNS = [
    /\bRSF controls\b/i,
    /\bEl Fasher\b/i,
    /\bretaliating\b/i,
    /\battempting to close\b/i,
    /\bBrent crude\b/i,
    /\bspiking to\b/i,
    /\b1000\+\s+targets\b/i,
    /\bThree tankers damaged\b/i,
    /\bsank 9\b/i,
    /\bActive frontlines\b/i,
    /\bHigh risk of full-scale escalation\b/i,
    /\bOngoing blockade\b/i,
    /\bEscalating tensions\b/i,
    /\bJunta losing control\b/i,
    /\bMultiple coordinated offensives ongoing\b/i,
  ];

  it('omit undated hand-typed keyDevelopments and keep descriptions limited to durable facts', () => {
    for (const zone of CONFLICT_ZONES) {
      assert.equal('keyDevelopments' in zone, false, `${zone.id} must not carry undated keyDevelopments`);
      assert.ok(zone.description && zone.description.trim().length > 0, `${zone.id} has a description`);
      assert.ok(zone.keywords && zone.keywords.length > 0, `${zone.id} has keywords for live news matching`);
      for (const pattern of STALE_PATTERNS) {
        assert.doesNotMatch(zone.description, pattern, `${zone.id}.description contains stale tactical text`);
      }
    }
  });

  it('sync durable descriptions to the terminal catalog without keyDevelopments', () => {
    const catalog = JSON.parse(readFileSync(new URL('../cli/src/tui/data/catalog.generated.json', import.meta.url), 'utf8'));
    for (const zone of CONFLICT_ZONES) {
      const entry = catalog.layers.conflictZones.find((z: { id: string }) => z.id === zone.id);
      assert.equal(entry.description, zone.description, `${zone.id}.description matches catalog`);
      assert.equal('keyDevelopments' in entry, false, `${zone.id} catalog entry omits keyDevelopments`);
    }
  });
});
