import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifyByKeyword } from '../server/worldmonitor/news/v1/_classifier';
import { classifyByKeyword as classifyInBrowser } from '../shared/threat-keyword-classifier';

// Headlines that reached daily briefs as "Critical" on 2026-11-28/29 through a
// bare `invasion`, `coup` or `genocide` keyword match.
const NOT_CRITICAL = [
  'California family attacked during early-morning home invasion',
  '2 home invasions in 2 days in Markham',
  'ÉDITORIAL : Coup de sifflet final : le Sénégal consacré vainqueur',
  '21e Foire internationale de Lomé : Badanam Patoki donne le coup d’envoi de 17 jours',
  'Ismaël Camara condamné pour violences : « Je reconnais lui avoir donné un coup de pied »',
  'Der Coup der Galeristen: "Die Kunst des Betrugs" auf HBO Max',
  'Spaniens Rechtspopulist Abascal wettert gegen „Migranteninvasion“ und nimmt sich Trump zum Vorbild',
  'Uganda Army Delegation Pays Tribute to 1994 Genocide Victims at Kigali Memorial',
];

const STILL_CRITICAL = [
  "Russia's invasion of Ukraine enters its fourth winter",
  'Fears of a Chinese invasion of Taiwan grow after drills',
  'Invasions of Lebanon: Israeli troops cross the border',
  "Coup d'état in Gabon as soldiers seize state TV",
  'Coup de force militaire au Niger : la junte suspend la Constitution',
  'Military coup in Niger as soldiers seize presidential palace',
  'UN experts say genocide is under way in Darfur',
  'ICJ rules Myanmar committed genocide against Rohingya',
  // Current events that share words with the idioms above.
  'Coup de l’armée au Niger : le président destitué',
  'Genocide victims in Darfur plead for protection',
  'Kyiv warns of a Russian reinvasion from Belarus',
  'Der Coup in Niger: Soldaten stürzen die Regierung',
  'Genocide victims flee ongoing extermination in Sudan',
  'Army seizes power in Niger in a coup de main',
  'Les rebelles prennent le pouvoir au Niger par un coup de main',
  'Der Coup in Niger: Tchiani übernimmt die Macht',
  'Der Coup der Generäle in Niger',
];

describe('keyword classifier: idioms that only look like invasion, coup or genocide', () => {
  for (const [name, classify] of [['digest', classifyByKeyword], ['browser', classifyInBrowser]] as const) {
    it(`${name}: crime, sport, culture and remembrance headlines are not critical`, () => {
      for (const title of NOT_CRITICAL) {
        assert.notEqual(classify(title).level, 'critical', title);
      }
    });

    it(`${name}: real invasions, coups and genocide stay critical`, () => {
      for (const title of STILL_CRITICAL) {
        assert.equal(classify(title).level, 'critical', title);
      }
    });
  }

  it('only blanks listed idioms, not every coup de/d\' phrase or glued invasion', () => {
    for (const title of ['Coup de main des voisins', 'Un coup d’œil sur la saison', 'Massen-Touristeninvasion auf Mallorca', 'Un coup de pouce pour le pouvoir d’achat']) {
      assert.notEqual(classifyByKeyword(title).level, 'critical', title);
    }
  });

  it('classifies pathological 40,000-letter titles in linear time', () => {
    const started = performance.now();
    for (const title of ['a'.repeat(40_000), 'pren'.repeat(10_000), 'coup '.concat('pris'.repeat(10_000))]) {
      classifyByKeyword(title);
      classifyInBrowser(title);
    }
    assert.ok(performance.now() - started < 250, 'a quadratic idiom or context pattern took 350-700 ms here');
  });
});

// Threat headlines that a substring exclusion match ("dating" in
// "consolidating", "sports" in "transports") used to force to info.
const NOT_LIFESTYLE = [
  'Airstrike on Kharkiv as Russian forces keep consolidating gains',
  'Airstrike hits military transports near Kherson',
  'Hostage crisis: gunmen seize passports of aid workers',
  'Missile hits base, updating death toll',
];

const STILL_LIFESTYLE = [
  'Best protein recipes for dating couples',
  'Video games festival opens',
  'Company strikes deal with union',
  // One exclusion each, beside a threat keyword, so only that exclusion (and
  // its plural rule) keeps the headline at info.
  'Celebrities trade war of words',
  'Diets debated as war drags on',
  'Movies about the war top weekend box office',
  'Weddings postponed as war continues',
  'Video games sales rise despite war',
  'Concerts go ahead despite war',
  'Festivals return after the war',
  'Recipes from a war kitchen',
  'Sports calendar reshuffled by war',
  'Self-care advice for following war news',
];

describe('keyword classifier: lifestyle exclusions match whole words', () => {
  for (const [name, classify] of [['digest', classifyByKeyword], ['browser', classifyInBrowser]] as const) {
    it(`${name}: an exclusion term inside a longer word does not hide a threat headline`, () => {
      for (const title of NOT_LIFESTYLE) {
        assert.ok(['high', 'critical'].includes(classify(title).level), `${title} -> ${classify(title).level}`);
      }
    });

    it(`${name}: lifestyle headlines, including plurals, stay excluded`, () => {
      for (const title of STILL_LIFESTYLE) {
        assert.deepEqual(
          classify(title),
          { level: 'info', category: 'general', confidence: 0.3, source: 'keyword' },
          title,
        );
      }
    });
  }

  it('both classifiers: "shelling" survives "consolidating"', () => {
    for (const [name, classify] of [['digest', classifyByKeyword], ['browser', classifyInBrowser]] as const) {
      assert.equal(
        classify('Russian forces shelling Kharkiv, consolidating gains in the east').level,
        'high',
        name,
      );
    }
  });
});

describe('keyword classifier: unified digest and browser parity', () => {
  const STRIKE_AND_CONFLICT_HEADLINES: Array<[string, 'critical' | 'high' | 'medium', number]> = [
    ['U.S. and Israel launch major strikes against Iran', 'critical', 0.85],
    ['The U.S. and Israel have launched new strikes against Iran', 'critical', 0.85],
    ['US, Israel launch new strikes on Iran', 'critical', 0.85],
    ['Iran retaliates against regional bases', 'critical', 0.85],
    ['US, Israel launch new major combat operations against Iran as war spreads across region', 'critical', 0.85],
    ['Colombia Military Kills 29 In Strike On Drug Trafficking Group – President', 'high', 0.8],
    ['Russia-Ukraine New Year ceasefire ends', 'medium', 0.7],
    ['Iran strikes a ceasefire deal with Israel', 'medium', 0.7],
    ['Israel strikes ceasefire agreement with Hamas', 'medium', 0.7],
    ['Russia Strikes Kyiv on Invasion Anniversary', 'critical', 0.9],
    ['Missile strike wounds civilians on invasion anniversary', 'critical', 0.9],
    ['Iran launches 200 drones at regional bases', 'critical', 0.85],
    ['Three killed in missile attack in China', 'critical', 0.85],
  ];

  for (const [name, classify] of [['digest', classifyByKeyword], ['browser', classifyInBrowser]] as const) {
    for (const title of [
      'Anniversary of Russian invasion reopens old wounds in Ukraine',
      'London Bombing Attacks Remembered on Anniversary',
      'Iran launches new national currency',
      'Iran launches satellite into orbit',
      'Three killed in car crash in China',
      'Two killed in a traffic accident in Iran',
    ]) {
      it(`${name}: does not alert on ${title}`, () => {
        assert.equal(classify(title).level, 'info');
      });
    }

    it(`${name}: deal-making phrases are blanked without suppressing real strikes`, () => {
      for (const dealTitle of [
        'Company strikes a deal with union',
        'Russia strikes trade deal with China',
        'Iran strikes nuclear deal with US',
        'US strikes landmark deal',
      ]) {
        assert.equal(classify(dealTitle).level, 'info', dealTitle);
      }

      for (const strikeBlowTitle of [
        'Israel air strikes deal heavy blow to Hamas',
        'Ukraine drone strikes deal blow to Russian refinery',
      ]) {
        const result = classify(strikeBlowTitle);
        assert.equal(result.level, 'high', strikeBlowTitle);
        assert.equal(result.category, 'conflict', strikeBlowTitle);
      }

      const dealMixed = classify('US strikes deal with allies on air defense after missile attack');
      assert.ok(['high', 'critical'].includes(dealMixed.level), dealMixed.level);
    });

    it(`${name}: hazard, cyber, and labor "strikes" headlines do not become armed conflict`, () => {
      const hazardCases: Array<[string, 'high' | 'medium' | 'info', 'disaster' | 'cyber' | 'general']> = [
        ['Magnitude 6.1 earthquake strikes China', 'high', 'disaster'],
        ['Typhoon strikes Taiwan', 'high', 'disaster'],
        ['Hurricane strikes Florida', 'high', 'disaster'],
        ['Flood strikes China', 'medium', 'disaster'],
        ['Ransomware strikes hospitals in China', 'high', 'cyber'],
        ['Teachers strikes in China', 'info', 'general'],
        ['Rail strikes hit Russia travel', 'info', 'general'],
        ['Cyberattack strikes Russia', 'info', 'general'],
        ['Cyclone strikes China', 'info', 'general'],
        ['Lightning strikes China', 'info', 'general'],
      ];
      for (const [title, expectedLevel, expectedCategory] of hazardCases) {
        const result = classify(title);
        assert.equal(result.level, expectedLevel, title);
        assert.equal(result.category, expectedCategory, title);
      }

      const gaza = classify('Israel strikes Gaza');
      assert.equal(gaza.level, 'high');
      assert.equal(gaza.category, 'conflict');

      const kyiv = classify('Russia strikes Kyiv');
      assert.equal(kyiv.level, 'critical');
      assert.equal(kyiv.category, 'conflict');

      const portStrikes = classify('Russia steps up port strikes in Ukraine');
      assert.equal(portStrikes.level, 'critical');
      assert.equal(portStrikes.category, 'conflict');

      const portWithUnionClause = classify('Russia steps up port strikes in Ukraine as union strikes end');
      assert.equal(portWithUnionClause.level, 'critical');
      assert.equal(portWithUnionClause.category, 'conflict');

      const railStrikes = classify('Russia steps up rail strikes');
      assert.equal(railStrikes.level, 'critical');
      assert.equal(railStrikes.category, 'conflict');

      const railUkraine = classify('Russia intensifies rail strikes across Ukraine');
      assert.equal(railUkraine.level, 'critical');
      assert.equal(railUkraine.category, 'conflict');

      const russianRailKill = classify('Russian rail strikes kill 12 in Ukraine');
      assert.equal(russianRailKill.level, 'high');
      assert.equal(russianRailKill.category, 'conflict');

      const portWorkersFlee = classify('Russia steps up port strikes in Ukraine as workers flee');
      assert.equal(portWorkersFlee.level, 'critical');
      assert.equal(portWorkersFlee.category, 'conflict');

      const portKillWorkers = classify('Russian port strikes kill workers in Ukraine');
      assert.equal(portKillWorkers.level, 'high');
      assert.equal(portKillWorkers.category, 'conflict');

      const hospitalStrikes = classify('Israeli hospital strikes draw condemnation');
      assert.equal(hospitalStrikes.level, 'high');
      assert.equal(hospitalStrikes.category, 'conflict');

      const hospitalStaffKilled = classify('Israeli hospital strikes kill medical staff in Gaza');
      assert.equal(hospitalStaffKilled.level, 'high');
      assert.equal(hospitalStaffKilled.category, 'conflict');

      assert.equal(classify('Union calls port strikes over wages').level, 'info');
      assert.equal(classify('Hospital staff plan hospital strikes over pay').level, 'info');
      assert.equal(classify('Union strikes and port strikes spread across China').level, 'info');
      assert.equal(classify('Unions step up rail strikes over pay in France').level, 'info');
      assert.equal(classify('Rail strikes intensify across UK disrupting commuters').level, 'info');
      assert.equal(classify('Port strikes hit Russia as workers demand higher wages').level, 'info');
    });

    it(`${name}: breaking strike, escalation, and ceasefire headlines stay in parity`, () => {
      for (const [title, expectedLevel, expectedConfidence] of STRIKE_AND_CONFLICT_HEADLINES) {
        const result = classify(title);
        assert.equal(result.level, expectedLevel, title);
        assert.equal(result.confidence, expectedConfidence, title);
      }
    });
  }

  it('digest: contextual Iran-strike critical matches stay below 0.9 so LLM cache can downgrade secondary coverage', () => {
    for (const title of [
      'Buy Gold Now Or Wait? What The Latest Iran Strikes Could Mean For Your Wallet - NDTV Profit',
      'Renewed attacks on Iran put fresh upward pressure on oil prices - Reuters',
      'US-Israel War on Iran: Latest Updates - Garowe Online',
    ]) {
      const result = classifyByKeyword(title);
      assert.equal(result.level, 'critical', title);
      assert.ok(result.confidence < 0.9, `${title} had confidence ${result.confidence}`);
    }
  });

  it('digest and browser: historical retrospectives downgrade critical/high matches identically', () => {
    const title = 'Flashback: 1983 Beirut barracks explosions';
    const digest = classifyByKeyword(title);
    const browser = classifyInBrowser(title);
    assert.equal(digest.level, 'info');
    assert.equal(digest.source, 'keyword-historical-downgrade');
    assert.equal(browser.level, 'info');
    assert.equal(browser.source, 'keyword');
  });
});

describe('keyword classifier: plural "explosions" reaches high in both digest and browser', () => {
  const EXPLOSION_HEADLINES = [
    'Three explosions heard in Iran’s Mashhad, nature unclear, Fars reports',
    'Several blasts reportedly heard in Iran’s Mashhad; reason for explosions unknown - The Times of Israel',
    'Iran: Explosions hit Tehran, Mashhad — state media',
  ];

  for (const [name, classify] of [['digest', classifyByKeyword], ['browser', classifyInBrowser]] as const) {
    it(`${name}: conflict explosion headlines classify as high/conflict`, () => {
      for (const title of EXPLOSION_HEADLINES) {
        const result = classify(title);
        assert.equal(result.level, 'high', title);
        assert.equal(result.category, 'conflict', title);
      }
    });

    it(`${name}: disaster keywords keep precedence over "explosions"`, () => {
      const result = classify('Earthquake triggers gas explosions across the city');
      assert.equal(result.level, 'high');
      assert.equal(result.category, 'disaster');
    });

    it(`${name}: lifestyle and figurative "explosion(s)" headlines do not classify as high`, () => {
      assert.equal(classify('Flavor explosions in summer recipes').level, 'info');
      assert.equal(classify('Population explosions reshape cities').level, 'info');
      assert.equal(classify('Data explosions drive demand for storage').level, 'info');
      assert.notEqual(classify('AI startup explosion draws record investment').level, 'high');
      const mixed = classify('Data explosions complicate recovery after cyber attack');
      assert.equal(mixed.level, 'high');
      assert.equal(mixed.category, 'cyber');
    });
  }

  it('digest: historical retrospectives with "explosions" still downgrade to info', () => {
    const result = classifyByKeyword('Flashback: 1983 Beirut barracks explosions');
    assert.equal(result.level, 'info');
    assert.equal(result.source, 'keyword-historical-downgrade');
  });
});

// Regression list from #13305: six headlines the keyword rules got wrong on
// main after #13285. Kept as behaviour assertions, not new keyword rules.
describe('keyword classifier: #13305 six-headline regression list', () => {
  for (const [name, classify] of [['digest', classifyByKeyword], ['browser', classifyInBrowser]] as const) {
    it(`${name}: live strikes on an invasion anniversary stay critical, not historical`, () => {
      const result = classify('Russia strikes power plants across Ukraine on invasion anniversary');
      assert.equal(result.level, 'critical');
      assert.equal(result.category, 'conflict');
    });

    it(`${name}: military port strikes with fleeing passengers stay high or critical conflict`, () => {
      const result = classify('Russia steps up port strikes in Ukraine as passengers flee');
      assert.ok(['high', 'critical'].includes(result.level), result.level);
      assert.equal(result.category, 'conflict');
    });

    it(`${name}: "declared warmest year" is environmental, not a declared war`, () => {
      const result = classify('2026 declared warmest year on record');
      assert.ok(['info', 'low'].includes(result.level), result.level);
      assert.equal(result.category, 'environmental');
    });

    it(`${name}: retrospective artillery-fire anniversary downgrades to info`, () => {
      assert.equal(classify('Ukraine marks anniversary of Russian invasion with artillery fire').level, 'info');
    });

    it(`${name}: a cyber attack on Iran is cyber, not kinetic military`, () => {
      const result = classify('China launches cyber attack on Iran');
      assert.equal(result.category, 'cyber');
    });

    it(`${name}: casualties in an earthquake are disaster, not conflict`, () => {
      const result = classify('Three killed in earthquake in China');
      assert.equal(result.category, 'disaster');
    });

    it(`${name}: adjectival and commemorative anniversary headlines stay retrospective`, () => {
      for (const title of [
        'Serbia marks anniversary of NATO airstrikes on civilian targets',
        'Russian strikes still haunt survivors on invasion anniversary',
        'Nuclear attacks revisited on war anniversary',
        'Deadly strikes still haunt survivors on invasion anniversary',
        'Israeli strikes still haunt survivors on war anniversary',
        'Saudi strikes still haunt survivors on war anniversary',
        'Iraqi strikes recalled by veterans on war anniversary',
      ]) {
        assert.equal(classify(title).level, 'info', title);
      }
    });

    it(`${name}: multiword and clause-leading actors mark live strikes`, () => {
      assert.equal(classify('North Korea strikes border posts on war anniversary').level, 'critical');
      assert.equal(classify('On invasion anniversary, United States strikes power plants').level, 'critical');
    });

    it(`${name}: cyber normalization keeps separate kinetic escalation context`, () => {
      const result = classify('Cyber-attack on Iran accompanies missile strikes on its military bases');
      assert.equal(result.level, 'critical');
    });

    it(`${name}: live artillery exchange and reported fire stay live`, () => {
      assert.equal(classify('Troops exchange artillery fire on invasion anniversary').level, 'critical');
      assert.equal(classify('Fresh artillery fire reported in Kyiv on invasion anniversary').level, 'critical');
    });

    it(`${name}: labor travel disruption and hyphenated cyber attacks keep their category`, () => {
      assert.equal(classify('Rail strikes in France as passengers face delays').level, 'info');
      const cyberAttack = classify('China launches cyber-attack on Iran');
      assert.equal(cyberAttack.category, 'cyber');
      assert.equal(classify('Ransomware attack shuts down hurricane warning network').category, 'cyber');
    });

    it(`${name}: a named WHO target stays live on a war anniversary`, () => {
      assert.equal(classify('Israel attacks WHO headquarters on war anniversary').level, 'high');
    });
  }
});
