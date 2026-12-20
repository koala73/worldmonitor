import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { CONFLICT_ZONES } from '../shared/geo-data';
import { matchRelatedNews } from '../src/utils/keyword-match';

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

describe('conflict zone related news matching', () => {
  const zoneById = (id: string) => {
    const z = CONFLICT_ZONES.find((c) => c.id === id);
    assert.ok(z, `expected conflict zone ${id}`);
    return z;
  };

  it('keeps headlines naming both a conflict zone and one of its parties', () => {
    const hormuz = zoneById('strait_hormuz');
    const redSea = zoneById('yemen_redsea');
    assert.deepEqual(
      matchRelatedNews([{ title: 'Iran threatens Strait of Hormuz tanker traffic' }], hormuz).map((h) => h.title),
      ['Iran threatens Strait of Hormuz tanker traffic'],
    );
    assert.deepEqual(
      matchRelatedNews([{ title: 'Houthi missile targets Red Sea shipping' }], redSea).map((h) => h.title),
      ['Houthi missile targets Red Sea shipping'],
    );
  });

  it('rejects competing conflict headlines even when a keyword appears inside the target name', () => {
    const pakAfghan = zoneById('pak_afghan');
    const borderHotspot = { name: 'Pakistan-Afghanistan Border', keywords: ['pakistan', 'border'] };
    assert.deepEqual(
      matchRelatedNews([{ title: 'Russian troop advance near Ukraine border' }], borderHotspot),
      [],
    );
    assert.deepEqual(
      matchRelatedNews([{ title: 'Gaza ceasefire talks backed by Pakistan' }], pakAfghan),
      [],
    );
  });

  it('rejects unrelated global headlines that only share generic words', () => {
    const unrelated = [
      { title: 'Colombia military tests new surveillance drone' },
      { title: 'South Korea chip investment hits record high' },
      { title: 'Singapore nuclear review - The Straits Times' },
      { title: 'Global oil tanker shipping rates climb in Atlantic' },
      { title: 'Mexico border patrols intercept smuggling ring' },
      { title: 'New PDF reader update fixes rendering crash' },
    ];
    for (const zone of CONFLICT_ZONES) {
      assert.deepEqual(
        matchRelatedNews(unrelated, zone),
        [],
        `${zone.id} should not match unrelated global headlines`,
      );
    }
  });

  it('matches distinctive regional references such as Shan State and DMZ', () => {
    assert.deepEqual(
      matchRelatedNews([{ title: 'Fighting intensifies across northern Shan State' }], zoneById('myanmar')).map((h) => h.title),
      ['Fighting intensifies across northern Shan State'],
    );
    assert.deepEqual(
      matchRelatedNews([{ title: 'Soldiers exchange warning shots along the DMZ' }], zoneById('korean_dmz')).map((h) => h.title),
      ['Soldiers exchange warning shots along the DMZ'],
    );
  });

  it('recognizes conflict demonyms, full target names, and breaks ties by pubDate', () => {
    const ukraine = zoneById('ukraine');
    const hormuz = zoneById('strait_hormuz');
    assert.deepEqual(
      matchRelatedNews([{ title: 'Russian troops advance in Ukraine' }], ukraine).map((h) => h.title),
      ['Russian troops advance in Ukraine'],
    );
    assert.deepEqual(
      matchRelatedNews([{ title: 'Iranian navy approaches Strait of Hormuz' }], hormuz).map((h) => h.title),
      ['Iranian navy approaches Strait of Hormuz'],
    );
    assert.deepEqual(
      matchRelatedNews([{ title: 'Ukraine War: China calls for ceasefire' }], ukraine).map((h) => h.title),
      ['Ukraine War: China calls for ceasefire'],
    );
    const ranked = matchRelatedNews(
      [
        { title: 'Undated Hormuz tanker alert', pubDate: new Date('2026-12-21T00:00:00Z'), pubDateMissing: true },
        { title: 'Older Hormuz tanker alert', pubDate: new Date('2026-12-18T00:00:00Z') },
        { title: 'Newer Hormuz tanker alert', pubDate: new Date('2026-12-20T00:00:00Z') },
      ],
      hormuz,
    );
    assert.deepEqual(
      ranked.map((h) => h.title),
      ['Newer Hormuz tanker alert', 'Older Hormuz tanker alert', 'Undated Hormuz tanker alert'],
    );
  });
});
