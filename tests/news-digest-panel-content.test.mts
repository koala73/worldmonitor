import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { __testing__ } from '../server/worldmonitor/news/v1/list-feed-digest';
import { VARIANT_FEEDS } from '../server/worldmonitor/news/v1/_feeds';
import { classifyByKeyword } from '../server/worldmonitor/news/v1/_classifier';
import { classifyByKeyword as classifyInBrowser } from '../shared/threat-keyword-classifier';
import { countryMentionTerms } from '../shared/country-mention.js';
import { getRegionCountries } from '../shared/geography.js';

const { parseRssXml, isCategoryEligible } = __testing__;

function googleNewsXml(items: Array<{ title: string; source: string }>): string {
  const pubDate = new Date().toUTCString();
  const body = items.map(({ title, source }, i) => `<item><title>${title}</title>
    <link>https://news.google.com/rss/articles/item-${i}?oc=5</link><pubDate>${pubDate}</pubDate>
    <source url="https://www.justice.gov">${source}</source></item>`).join('');
  return `<rss><channel>${body}</channel></rss>`;
}

describe('gov digest: publisher-only titles', () => {
  const feed = { name: 'DOJ', url: 'https://news.google.com/rss/search?q=site%3Ajustice.gov' };

  it('drops titles that are only the publisher suffix and keeps real headlines', () => {
    const parsed = parseRssXml(googleNewsXml([
      { title: ' - Department of Justice (.gov)', source: 'Department of Justice (.gov)' },
      { title: '- Department of Justice (.gov)', source: 'Department of Justice (.gov)' },
      { title: ' - Reuters', source: 'Reuters' },
      {
        title: 'Portland Drug Trafficker Pleads Guilty to Possessing Cocaine - Department of Justice (.gov)',
        source: 'Department of Justice (.gov)',
      },
    ]), feed, 'full');
    assert.deepEqual(
      parsed?.items.map(item => item.title),
      ['Portland Drug Trafficker Pleads Guilty to Possessing Cocaine - Department of Justice (.gov)'],
    );
  });
});

describe('keyword classifier: metaphorical coup language', () => {
  for (const [name, classify] of [['digest', classifyByKeyword], ['browser', classifyInBrowser]] as const) {
    it(`${name}: political and business metaphors are not military alerts`, () => {
      for (const title of [
        'Opinion | A Progressive Coup Fails in California',
        'Boardroom coup topples Acme chief executive',
        'Signing the striker is a transfer coup for Arsenal',
        'Landing the summit is a diplomatic coup for Brazil',
        "The ruling delivered the coup de grâce to the merger",
        'Regulator delivers coup de grâce to merger attempt',
        'Arsenal plot transfer coup for striker',
      ]) {
        const result = classify(title);
        assert.notEqual(result.category, 'military', title);
        assert.notEqual(result.level, 'critical', title);
      }
    });

    it(`${name}: real coups stay critical military events`, () => {
      for (const title of [
        'Military coup in Niger as soldiers seize presidential palace',
        'Coup attempt foiled in Bolivia',
        'Boardroom coup at Acme as army stages coup in Gabon',
        'Bolivia foils conservative coup attempt',
        'Soldiers stage a socialist coup in Bolivia',
        'Military foils leftist coup attempt in Bolivia',
        'Conservative coup plot uncovered in Bolivia',
        'Police uncover plot for a leftist coup in Bolivia',
        'Army-backed legislative coup ousts president',
      ]) {
        const result = classify(title);
        assert.equal(result.level, 'critical', title);
        assert.equal(result.category, 'military', title);
      }
    });
  }
});

describe('policy digest: AI and digital policy eligibility', () => {
  it('rejects consumer offers and non-digital reports', () => {
    for (const [title, publisher] of [
      ['Black Friday Deals: AirPods Pro 3 for $149, Apple Watch 12 for $299, & More - OS X Daily', 'OS X Daily'],
      ['Clean Energy Technology Observatory: Hydropower and Pumped Storage Hydropower in the European Union - 2026 status report on technology development, trends, value chains and markets - JRC Publications', 'JRC Publications'],
      ['European Cinema Night 2026 - Shaping Europe’s digital future', 'Shaping Europe’s digital future'],
      ['Apple AirPods are $50 off at Amazon - 9to5Toys', '9to5Toys'],
      ['Apple Watch deals: save up to 40% at Amazon - 9to5Toys', '9to5Toys'],
      ['Apple AirPods on sale at Amazon - 9to5Toys', '9to5Toys'],
      ['Apple iPad hits lowest priced ever at Amazon - 9to5Toys', '9to5Toys'],
    ]) {
      assert.equal(isCategoryEligible('policy', title, publisher), false, title);
    }
  });

  it('keeps AI, platform and antitrust policy headlines', () => {
    for (const title of [
      'Commission seeks feedback on draft template for the fundamental rights impact assessment under the AI Act - Shaping Europe’s digital future',
      'Commission preliminarily finds Temu in breach of the Digital Services Act for failure to tackle the sale of illegal products - Shaping Europe’s digital future',
      'Apple Pay antitrust class action must ‘get moving,’ US judge says - MLex',
      'Google adtech monopoly trial in New York pushed to Oct. 25, 2027 - MLex',
      "Google Antitrust Trial: Apple's $20B Deal, 140 Days Late - shattered.io",
      "Judge rules Google's exclusive search deals violate antitrust law - Reuters",
      'US announces new rules on sales of AI chips to China - Reuters',
      'Amazon sued over lowest-price rules for third-party sellers - Reuters',
      'Congressional Staffing Is the Biggest Tech Policy Problem No One Talks About - Tech Policy Press',
      'First European standard published to support the Cyber Resilience Act - Shaping Europe’s digital future',
    ]) {
      assert.equal(isCategoryEligible('policy', title), true, title);
    }
  });

  it('backfills a policy feed from eligible items instead of spending slots on rejected ones', () => {
    const techAntitrust = { name: 'Tech Antitrust', url: 'https://news.google.com/rss/search?q=(antitrust%20OR%20%22competition%20law%22)%20(%22Big%20Tech%22%20OR%20Google%20OR%20Apple%20OR%20Amazon%20OR%20Meta%20OR%20Microsoft%20OR%20Nvidia)%20when%3A7d&hl=en-US&gl=US&ceid=US:en' };
    const titles = [
      'Black Friday Deals: AirPods Pro 3 for $149, Apple Watch 12 for $299, & More - OS X Daily',
      ...Array.from({ length: 5 }, (_, i) => `Google antitrust ruling ${i + 1} - Reuters`),
    ];
    const parsed = parseRssXml(googleNewsXml(titles.map(title => ({ title, source: 'Reuters' }))), techAntitrust, 'tech');
    assert.deepEqual(parsed?.items.map(item => item.title), titles.slice(1));
  });

  it('leaves other categories unconstrained', () => {
    assert.equal(isCategoryEligible('gov', 'Black Friday Deals: AirPods Pro 3 for $149'), true);
  });
});

describe('search-fed category digests: topic relevance (#11266)', () => {
  const feedNamed = (category: string, name: string) => {
    const feed = Object.values(VARIANT_FEEDS).flatMap(byCategory => byCategory[category] ?? []).find(f => f.name === name);
    assert.ok(feed, `${category} feed ${name} is in the catalog`);
    return feed;
  };

  const cases = [
    {
      category: 'centralbanks', feed: 'PBoC Watch', source: 'StoneX',
      offTopic: [
        'S&P 500 Quietly Shrugs Off the Bitcoin and Silver Selloff - StoneX',
        'Nasdaq 100 Forecast: NDX rises after Nvidia earnings calm AI worries - StoneX',
      ],
      onTopic: [
        'British Pound rebounds as BoE hike bets counter USD strength - FXStreet',
        'Students meet the Bank of England Governor - Bank of England',
        'Major bank predicts rate cut - Daily Express',
      ],
    },
    {
      category: 'energy', feed: 'Reuters Energy', source: 'Reuters',
      offTopic: [
        "Radar issue delaying flights at Chicago O'Hare airport, FAA says - Reuters",
        "China's Shenzhou-24 space flight takes off with Pakistani national as first foreign astronaut - Reuters",
        'Dell lifts annual forecasts after record quarter on surging AI server demand - Reuters',
      ],
      onTopic: [
        'Oil settles up $2 as traders weigh continued Hormuz ship attacks - Reuters',
        'Longer battery storage durations reshape US power markets - Reuters',
        "Nigeria's SEC approves Dangote refinery's IPO share distribution plan, sources say - Reuters",
        'Dutch TTF slides as mild weather caps demand - Reuters',
      ],
    },
    {
      category: 'commodity-news', feed: 'Bloomberg Commodities', source: 'Bloomberg',
      offTopic: [
        'Xi Probes Shanghai Boss, Widening Biggest Shakeup in Decades - Bloomberg',
        'Huawei Found Guilty of US Criminal Charges in Landmark Case - Bloomberg',
        'Airbus to Sell US Space Business to Investment Firm Cerberus - Bloomberg',
      ],
      onTopic: [
        'LME tightens rules in response to aluminium squeeze - Bloomberg',
        'ExxonMobil says Guyana output to top 1 million bpd within weeks - Bloomberg',
        'Platts launches STS Lome Gasoline differentials to Eurobob FOB AR assessments - S&P Global',
      ],
    },
    {
      category: 'crypto', feed: 'Reuters Crypto', source: 'Yahoo Finance',
      offTopic: [
        'Citi weighs return to Venezuela five years after exit, Bloomberg News reports - Yahoo Finance',
        "Trump Says Huang Pardon 'Always an Option,' New York Post Reports - Yahoo Finance UK",
        'ProShares Ultra Bloomberg Natural Gas (BOIL) options chain - Yahoo Finance UK',
      ],
      onTopic: [
        'Bitcoin Funds Head for Worst Month as Outflows Near $5 Billion - Bloomberg',
        'Watch Focused on Digital Shares Over Tokens: Cunningham - Bloomberg',
        'Stablecoin issuers race for bank charters - Bloomberg',
        'Decentralized finance lenders tighten collateral rules - Bloomberg',
        '1inch launches DEX aggregator as restaking demand grows - Bloomberg',
      ],
    },
    {
      category: 'gold-silver', feed: 'FX Empire Gold', source: 'FXEmpire',
      offTopic: [
        'Crypto Price Forecasts Today: Expert Analysis & Predictions - FXEmpire',
        'Natural Gas Price Forecast: Consolidation Near Highs Puts Breakout in Focus - FXEmpire',
        'S&P500 and Nasdaq Index: AI Stocks Slide as Nvidia and Anthropic Retreat - FXEmpire',
      ],
      onTopic: [
        'PCE Inflation Rises to 3.8% as Stocks, Gold and Silver Weaken - FXEmpire',
        'Gold vs Bitcoin: Which Hedge Holds Up? - FXEmpire',
        'Platinum Price Forecast: XPT/USD Holds Above $1,500 - FXEmpire',
      ],
    },
    {
      category: 'latam', feed: 'Reuters LatAm', source: 'Reuters',
      offTopic: [
        'Hezbollah chief vows more protests against Lebanese government - Reuters',
        "Tanker struck by unidentified projectile off UAE's Fujairah, UKMTO says - Reuters",
        "South Korea court reduces Yoon's jail sentence in North Korea drone case to 23 years - Reuters",
        'New Mexico wildfire forces evacuations near Santa Fe - Reuters',
        'PetroChina signs gas supply deal with Turkmenistan - Reuters',
        'UK petrol prices hit two-year high - Reuters',
      ],
      onTopic: [
        'Mexico arrests four mayors as cartel probe extends to wealthy resort town - Reuters',
        "Lula warns South America's Mercosur at 'red line' as trade rift deepens - Reuters",
        'Shipwreck off Cuban coast kicks off treasure hunt - Reuters',
        'Former opposition presidential candidate Gonzalez returns to Venezuela - Reuters',
        'Gangs attack police station in Port-au-Prince - Reuters',
      ],
    },
    {
      category: 'latam', feed: 'AP Mexico', source: 'AP News',
      offTopic: [
        'Hail and tornadoes could hit Texas, and heavy snow is expected in Colorado as storms march east - AP News',
        'The top photos of the day by AP’s photojournalists - AP News',
      ],
      onTopic: [
        'Mexico in talks with Russia over citizens recruited for Ukraine war, president says - AP News',
        'Sheinbaum says tariff talks with Washington are advancing - AP News',
        'Mass trial for 564 alleged Barrio 18 gang members begins - AP News',
        'Dominican president announces cabinet reshuffle - AP News',
        'Dominicans vote in municipal elections - AP News',
      ],
    },
    {
      category: 'latam', feed: 'Latin America', source: 'Example News',
      offTopic: [
        'EU Releases $1.9 Billion for Ukraine Drones, SAMP/T Air Defense - Example News',
        "Amazon's UK boss John Boumphrey to step down in January - Example News",
      ],
      onTopic: [
        'Floods in Latin America - Example News',
        'South America eyes $18 billion gas, power integration plan - Example News',
        'El Niño fuels Amazon wildfires as offenders replace chainsaws with flames - Example News',
        'Pope Leo helps Argentines embrace Francis - Example News',
        'Mercury contamination found at more ancient Maya sites - Example News',
      ],
    },
    {
      category: 'middleeast', feed: 'Reuters — Jordan', source: 'Reuters',
      offTopic: [
        "Malaysia's king orders ex-transport minister's return to cabinet, PM says - Reuters",
        'Fort Hood shooter asks US Supreme Court to halt execution - Reuters',
        "Spain's Sanchez quits as Socialist Party leader after election loss - Reuters",
      ],
      onTopic: [
        'Most Gulf bourses end higher, buoyed by diplomatic momentum - Reuters',
        "Houthi strike damages Riyadh's tallest skyscraper - Reuters",
        "Jordan's King Abdullah meets Egyptian president in Amman - Reuters",
        'Gazans camp by rubble of their homes - Reuters',
        '40 years of Gaddafi - Reuters',
      ],
    },
    {
      category: 'africa', feed: 'Sahel Crisis', source: 'Example News',
      offTopic: [
        'Bobby Wagner gives credit to a surprising source for selling him on Lions - Example News',
        'Al-Sahel Standings 2026/27: Kuwaiti Premier League Position, Points & Next Match - Example News',
        'Spain election winner Feijoo pledges support to Ukraine in call with Zelenskiy - Example News',
      ],
      onTopic: [
        "Congo's Ebola cases exceed 12,000 as responders struggle to contain outbreak - Example News",
        'Rebels take key town in eastern Congo in renewed push against army - Example News',
        'Malian junta extends transition by five years - Example News',
        'Wagner Group fighters pull out of central Sahel base - Example News',
        'Springboks make seven changes for Nations Championship final - Example News',
      ],
    },
    {
      category: 'asia', feed: 'Reuters Asia', source: 'Reuters',
      offTopic: [
        'Kenyan starvation cult leader guilty of manslaughter for 123 deaths in latest conviction - Reuters',
        "Erdogan completes Turkey's ratification of Mecca defence pact - Reuters",
      ],
      onTopic: [
        'TSMC to invest additional $100 billion in US - Reuters',
        'BOJ sees rising inflation risks, but no wage-price spiral, sources say - Reuters',
        'Rupee ends choppy day flat, all eyes turn to RBI policy outcome - Reuters',
        'Fire in Phuket shophouse kills 11 injures 16, police say - Reuters',
        'Taiwan\'s ruling party makes nationwide gains while opposition holds Taipei - Reuters',
      ],
    },
    {
      category: 'europe', feed: 'AP — Montenegro', source: 'AP News',
      offTopic: [
        'Fort Hood families and survivors meet Nidal Hasan’s execution with anguish and relief - AP News',
        'Cuba condemns airspace violation after plane drops leaflets over Havana - AP News',
        'Wedding party bus falls into India river, killing at least 24 - AP News',
      ],
      onTopic: [
        'Hundreds of roaming cows wreak havoc in North Macedonian town, frustrating farmers - AP News',
        'Scottish Gossip: Balogun, Coulibaly, Forrest, Ralston, Sterling, Wilson - AP News',
        'St. Peter’s Basilica marks 400 years at the heart of Roman Catholicism - AP News',
        "Montenegro's parliament elects new speaker - AP News",
        'Kremlin says Europe hindering Ukraine peace prospects - AP News',
      ],
    },
    {
      category: 'europe', feed: 'AP — Vatican City', source: 'AP News',
      offTopic: [
        'No. 1 Georgia beats No. 5 Texas 34-17 to close out SEC title game era with 3rd straight championship - AP News',
        'Georgia joins Wake Forest and Utah as CFP auto qualifiers; Texas awaits word on bye or home game - AP News',
        'Arch Manning hit hard by Georgia in SEC title game loss. ‘He battled,’ Sarkisian says - AP News',
      ],
      onTopic: [
        'Georgia opposition rallies after Georgian Dream wins disputed vote - AP News',
        'Jennifer Hudson wows Vatican at Christmas concert with songs popularized by Aretha Franklin - AP News',
      ],
    },
  ];

  for (const { category, feed, source, offTopic, onTopic } of cases) {
    it(`${feed} keeps ${category} headlines and drops off-topic ones before the feed cap`, () => {
      const titles = [...offTopic, ...onTopic];
      const parsed = parseRssXml(googleNewsXml(titles.map(title => ({ title, source }))), feedNamed(category, feed), 'full');
      assert.deepEqual(parsed?.items.map(item => item.title), onTopic);
    });
  }

  it('leaves direct publisher feeds and search feeds shared with ungated categories alone', () => {
    const title = 'Hackers breach CIA intelligence network - CoinDesk';
    for (const feed of [
      feedNamed('crypto', 'CoinDesk'),
      feedNamed('crypto', 'Bloomberg Crypto'),
      feedNamed('centralbanks', 'BoE Watch'),
      feedNamed('crypto', 'Coinbase Blog'),
    ]) {
      const parsed = parseRssXml(googleNewsXml([{ title, source: 'CoinDesk' }]), feed, 'finance');
      assert.deepEqual(parsed?.items.map(item => item.title), [title], feed.name);
    }
  });

  it('keeps a headline naming any country or territory of the panel\'s region by name or demonym', () => {
    const panels: Array<[category: string, codes: string[]]> = [
      ['latam', [...getRegionCountries('latam'), 'MX', 'GF', 'GP', 'MQ', 'BQ', 'AI', 'MS', 'FK']],
      ['africa', [...getRegionCountries('sub-saharan-africa'), 'DZ', 'EG', 'LY', 'MA', 'TN', 'EH', 'RE', 'YT', 'SH']],
      ['middleeast', getRegionCountries('mena')],
      ['asia', [...getRegionCountries('east-asia'), ...getRegionCountries('south-asia'), 'KZ', 'KG', 'TJ', 'TM', 'UZ']],
      ['europe', [...getRegionCountries('europe'), 'TR']],
    ];
    for (const [category, codes] of panels) {
      for (const code of codes) {
        const { names, demonyms } = countryMentionTerms(code);
        for (const term of [...names, ...demonyms]) {
          const headline = `${term[0]!.toUpperCase()}${term.slice(1)} holds talks on trade${code === 'GE' ? ' in Batumi' : ''}`;
          assert.equal(isCategoryEligible(category, headline), true, `${category} ${code} (${term})`);
        }
      }
    }
  });

  it('does not take a common word for a region term', () => {
    const cases: Array<[category: string, headline: string, kept: boolean]> = [
      ['africa', 'El Chapo son sentenced in Chicago', false],
      ['africa', 'AES shares jump on data center deal', false],
      ['africa', 'RSF says journalist killings hit record in Mexico', false],
      ['europe', 'Costa Rica election goes to runoff', false],
      ['europe', 'Sanchez leads Ohio State to win', false],
      ['europe', 'Cardinals beat Rams 24-17', false],
      ['europe', 'New South Wales floods force evacuations', false],
      ['europe', 'Wales name squad for autumn tests', true],
      ['middleeast', 'Gulf of Mexico storm threatens Texas', false],
      ['middleeast', 'Most Gulf bourses end higher', true],
      ['asia', 'Oli Sykes announces tour', false],
      ['asia', 'Marcos Rojo joins Boca', false],
      ['asia', 'Lee Jae Myung meets Trump', true],
      ['latam', 'Diaz Canel blames US for blackout', true],
      ['europe', 'Von der Leyen announces new sanctions package', true],
      ['middleeast', 'Bin Zayed meets Trump in Washington', true],
      ['middleeast', 'King Abdullah holds talks in Washington', true],
      ['middleeast', 'Abdullah scores twice in derby', false],
      ['asia', 'Korean voters head to polls', true],
      ['asia', 'Koreans rally against tariffs', true],
      ['africa', 'Guinean election results delayed amid protests', true],
      ['africa', 'Papua New Guinean miners strike', false],
      ['middleeast', 'Russian tanker detained in Gulf of Finland after cable damage', false],
      ['middleeast', 'Gulf Coast refinery fire halts output', false],
      ['middleeast', 'Gulf of Aden shipping attacked', true],
      ['middleeast', 'Tanker seized in the Persian Gulf', true],
      ['middleeast', 'Oil spill threatens Persian Gulf coast', true],
      ['middleeast', 'Storm batters Arabian Gulf coast', true],
    ];
    for (const [category, headline, kept] of cases) {
      assert.equal(isCategoryEligible(category, headline), kept, `${category}: ${headline}`);
    }
  });

  it('leaves a keyword search for a regional publisher\'s own name alone', () => {
    const title = 'Cabinet to consider revised solar rooftop scheme criteria on Tuesday - Thai PBS World';
    const parsed = parseRssXml(googleNewsXml([{ title, source: 'Thai PBS World' }]), feedNamed('asia', 'Thai PBS'), 'full');
    assert.deepEqual(parsed?.items.map(item => item.title), [title]);
  });

  it('leaves site: searches of regional publishers alone', () => {
    const title = 'Krisla administre des « prisons » à Carrefour et à Fontamara - AyiboPost';
    for (const feed of [feedNamed('latam', 'AyiboPost'), feedNamed('latam', 'La Hora'), feedNamed('latam', 'The Gleaner')]) {
      const parsed = parseRssXml(googleNewsXml([{ title, source: 'AyiboPost' }]), feed, 'full');
      assert.deepEqual(parsed?.items.map(item => item.title), [title], feed.name);
    }
  });
});
