import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { CONFLICT_ZONES, INTEL_HOTSPOTS } from '../shared/geo-data';
import { findMatchingKeywords, tokenizeForMatch } from '../src/utils/keyword-match';
import { matchConflictNews, matchRelatedNews } from '../src/utils/related-news-match';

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
      assert.ok((zone.headlineKeywords ?? zone.keywords ?? []).length > 0, `${zone.id} has keywords for live news matching`);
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
      matchConflictNews([{ title: 'Iran threatens Strait of Hormuz tanker traffic' }], hormuz).map((h) => h.title),
      ['Iran threatens Strait of Hormuz tanker traffic'],
    );
    assert.deepEqual(
      matchConflictNews([{ title: 'Houthi missile targets Red Sea shipping' }], redSea).map((h) => h.title),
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
      matchConflictNews([{ title: 'Gaza ceasefire talks backed by Pakistan' }], pakAfghan),
      [],
    );
  });

  it('keeps the keywords that place news on the map apart from the card keywords', () => {
    const score = (title: string, keywords: string[] = []) => findMatchingKeywords(tokenizeForMatch(title), keywords).length;
    const houston = INTEL_HOTSPOTS.find(hotspot => hotspot.id === 'houston')!;
    const tankers = 'Iran hits at least eight oil tankers in a day, sources say';
    assert.ok(score(tankers, zoneById('strait_hormuz').keywords) > score(tankers, houston.keywords));
    assert.equal(zoneById('korean_dmz').keywords, undefined);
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
        matchConflictNews(unrelated, zone),
        [],
        `${zone.id} should not match unrelated global headlines`,
      );
    }
  });

  it('matches distinctive regional references such as Shan State and DMZ', () => {
    assert.deepEqual(
      matchConflictNews([{ title: 'Fighting intensifies across northern Shan State' }], zoneById('myanmar')).map((h) => h.title),
      ['Fighting intensifies across northern Shan State'],
    );
    assert.deepEqual(
      matchConflictNews([{ title: 'Soldiers exchange warning shots along the DMZ' }], zoneById('korean_dmz')).map((h) => h.title),
      ['Soldiers exchange warning shots along the DMZ'],
    );
  });

  it('recognizes conflict demonyms, full target names, and breaks ties by pubDate', () => {
    const ukraine = zoneById('ukraine');
    const hormuz = zoneById('strait_hormuz');
    assert.deepEqual(
      matchConflictNews([{ title: 'Russian troops advance in Ukraine' }], ukraine).map((h) => h.title),
      ['Russian troops advance in Ukraine'],
    );
    assert.deepEqual(
      matchConflictNews([{ title: 'Iranian navy approaches Strait of Hormuz' }], hormuz).map((h) => h.title),
      ['Iranian navy approaches Strait of Hormuz'],
    );
    assert.deepEqual(
      matchConflictNews([{ title: 'Ukraine War: China calls for ceasefire' }], ukraine).map((h) => h.title),
      ['Ukraine War: China calls for ceasefire'],
    );
    const ranked = matchConflictNews(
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

  const CASES: Record<string, { keep: string[]; drop: string[] }> = {
    yemen_redsea: {
      keep: [
        'Iran-backed Houthi rebels say an airstrike in Yemen killed 2 children, and other Mideast news',
        'Israel strikes Houthi targets in Yemen',
        'Iran-backed Houthis attack ship in Red Sea',
      ],
      drop: ['Iran opens new railway line'],
    },
    south_lebanon: {
      keep: [
        'Iran-backed Hezbollah fires rockets at northern Israel',
        'Israel Strikes Hezbollah in Lebanon as War With Iran Escalates',
      ],
      drop: [
        'Iraq moves to dissolve powerful Iran-backed Kataib Hezbollah militia',
        "Iraq targets 'Kataib Hezbollah' commanders",
        'Iraq targets Kataib\u2011Hezbollah commanders',
      ],
    },
    gaza: {
      keep: ['Iran condemns Israeli strikes on Gaza', 'Hamas leaders meet Iranian officials over ceasefire'],
      drop: ['Israeli gas is already powering Syria', 'Israel strikes Beirut suburb in Lebanon', 'Israel tech exports hit record'],
    },
    ukraine: {
      keep: [
        'Iranian drones hit Ukraine power grid',
        'North Korean troops killed fighting in Ukraine',
        'Russia launches missile barrage overnight',
        'Russia shells Kherson',
      ],
      drop: ['Russia GDP grows', 'Russia bans foreign adoption agency', 'Putin says Russia backs Gaza ceasefire', 'Russia backs Sudan ceasefire', 'Russia sells weapons to Myanmar junta'],
    },
    strait_hormuz: {
      keep: ['Israel warns Iran over Strait of Hormuz attack', 'Chinese tanker hit by drone in Strait of Hormuz'],
      drop: ['China ship orders reach record'],
    },
    myanmar: {
      keep: ['China brokers ceasefire in Myanmar'],
      drop: ['Container Arrivals Gain Momentum for Myanmar-China Trade Expo'],
    },
    sudan: {
      keep: [
        'Russia blocks UN resolution on Sudan ceasefire',
        'Sudan war pushes thousands into South Sudan',
        'U.S. Sudan sanctions target military leaders',
        'Fighting spreads south \u2014 Sudan orders evacuations',
        'Fighting spreads south \u2013 Sudan orders evacuations',
        'Fighting spreads south. Sudan orders evacuations',
        "What's Sudan's next step in the war?",
      ],
      drop: [
        'South Sudan elections delayed',
        'South Sudanese president sacks finance minister in Juba',
        'China-South Sudan trade hits $1.95 billion',
        'Chinese company promises S. Sudan medical devices',
        'S. Sudan rebels attack Juba',
        "UN warns on 'South Sudan' crisis",
        'South\u2011Sudan rebels attack Juba',
        'South\u2013Sudan rebels attack Juba',
      ],
    },
    iran: {
      keep: ['Israel strikes Iran missile sites', 'Tehran residents return home', 'Iran hits record eight oil tankers', 'Vance heads to Pakistan for Iran peace talks', 'Iran-backed Houthi rebels open new front in Middle East conflict'],
      drop: ['Iran beat Japan in volleyball final'],
    },
    korean_dmz: {
      keep: ['North Korea fires ballistic missile toward the sea'],
      drop: ['North Korea opens leisure complex near Chinese border', 'North Korea unveils new shopping mall'],
    },
    pak_afghan: {
      keep: ['Pakistan and Afghanistan exchange fire', 'Pakistan and Afghanistan exchanged fire overnight', 'Pakistani guards opened fire on Afghans', 'Pakistani guards open fire at Afghan border post', 
        'Pakistan and Afghanistan exchange fire in border clash',
        'China mediates Pakistan-Afghanistan ceasefire',
        'TTP gunmen kill two in Waziristan',
      ],
      drop: [
        'Pakistan beat India in cricket final',
        'Pakistan opens fire station in Islamabad',
        "ECB criticised over block on Harry Brook's Pakistan Super League move",
        'Pakistan IMF loan review approved',
        'Gaza ceasefire talks backed by Pakistan',
        'Pakistan condemns Israeli strike on UN facility in Syria',
      ],
    },
  };

  for (const zone of CONFLICT_ZONES) {
    it(`keeps ${zone.id} conflict stories and drops other news about the same countries`, () => {
      const cases = CASES[zone.id];
      assert.ok(cases, `${zone.id} needs keep and drop headlines`);
      const matched = (title: string) => matchConflictNews([{ title }], zone).length === 1;
      assert.deepEqual(cases.keep.filter((title) => !matched(title)), [], 'wrongly dropped');
      assert.deepEqual(cases.drop.filter(matched), [], 'wrongly kept');
    });
  }

  it('ranks by matched keywords before date and returns at most five', () => {
    const sudan = zoneById('sudan');
    const day = (d: number) => new Date(Date.UTC(2026, 11, d));
    const strongest = { title: 'RSF shells El Fasher in Darfur', pubDate: day(1) };
    const news = [...Array.from({ length: 6 }, (_, i) => ({ title: `Khartoum report ${i}`, pubDate: day(10 + i) })), strongest];
    assert.deepEqual(
      matchConflictNews(news, sudan).map((n) => n.title),
      [strongest.title, 'Khartoum report 5', 'Khartoum report 4', 'Khartoum report 3', 'Khartoum report 2'],
    );
  });

  it('lets a hotspot agency outweigh a competing topic', () => {
    const tehran = { name: 'Tehran', keywords: ['tehran', 'iran'], agencies: ['IRGC'] };
    assert.equal(matchRelatedNews([{ title: 'IRGC ships arms from Iran to Russia' }], tehran).length, 1);
    assert.equal(matchRelatedNews([{ title: 'Iran and Russia sign trade pact' }], tehran).length, 0);
  });
});
