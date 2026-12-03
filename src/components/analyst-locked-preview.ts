/** The section headers WM Analyst uses: one triad for geopolitics, one for markets. */
export type AnalystPreviewHeading = 'SITUATION' | 'ANALYSIS' | 'WATCH' | 'SIGNAL' | 'THESIS' | 'RISK';

export interface AnalystPreviewSection {
  /** Absent on a dashboard command, whose reply carries no headers. */
  readonly heading?: AnalystPreviewHeading;
  readonly body: string;
}

export interface AnalystPreviewSample {
  readonly id: string;
  readonly tabLabel: string;
  readonly question: string;
  /** Feed labels a reply shows above its text. Empty on a dashboard command. */
  readonly sources: readonly string[];
  readonly sections: readonly AnalystPreviewSection[];
  /** The chip labels the server emits for `question`. Empty for analysis. */
  readonly actions: readonly string[];
  /** How a command's changes apply. Shown under the chips, outside the reply. */
  readonly note?: string;
}

/** One kind of data the analyst reads, with the server evidence a test checks. */
export interface AnalystFeed {
  /** How the summary names it. */
  readonly phrase: string;
  /** The source label a reply shows when it used this data. */
  readonly label: string;
  /** News categories the phrase names. The analyst reads the full digest on every variant. */
  readonly digestCategories?: readonly string[];
  /** Headline topic the phrase names. */
  readonly headlineTopic?: string;
}

export interface AnalystLockedPreviewContent {
  readonly headline: string;
  /** The data the summary names. */
  readonly feeds: readonly AnalystFeed[];
  readonly summary: string;
  readonly capabilities: readonly string[];
  readonly samples: readonly AnalystPreviewSample[];
}

const FEEDS = {
  news: { phrase: 'news', label: 'Articles' },
  techNews: { phrase: 'tech and AI news', label: 'Articles', digestCategories: ['tech', 'ai'] },
  financeNews: { phrase: 'finance news', label: 'Articles', digestCategories: ['finance'] },
  commodityNews: { phrase: 'commodity news', label: 'Articles', digestCategories: ['commodities'] },
  energyNews: { phrase: 'energy news', label: 'Articles', digestCategories: ['energy'] },
  scienceNews: { phrase: 'science news', label: 'Articles', digestCategories: ['science'] },
  cyberHeadlines: { phrase: 'cyber headlines', label: 'Live', headlineTopic: 'cyber' },
  risk: { phrase: 'risk scores', label: 'Risk' },
  markets: { phrase: 'market prices', label: 'Markets' },
  macro: { phrase: 'macro signals', label: 'Macro' },
  forecasts: { phrase: 'forecasts', label: 'Forecasts' },
  gasStorage: { phrase: 'gas storage', label: 'GasStorage' },
  powerPrices: { phrase: 'power prices', label: 'Electricity' },
} as const satisfies Record<string, AnalystFeed>;

const USED_FEEDS = 'Answers show which live dashboard feeds they used';
const APPLIES_AT_ONCE = 'Map and panel changes apply at once and can be undone.';
const LAYER_WAITS = `${APPLIES_AT_ONCE} Layer changes wait for one click.`;

/** The summary names the feeds and nothing else, so it cannot claim data the analyst lacks. */
function withSummary(content: Omit<AnalystLockedPreviewContent, 'summary'>): AnalystLockedPreviewContent {
  const phrases = content.feeds.map((feed) => feed.phrase);
  const named = `${phrases.slice(0, -1).join(', ')} and ${phrases[phrases.length - 1]}`;
  return { ...content, summary: `Structured briefs from live ${named}, plus map and panel commands you can undo.` };
}

const FULL_PREVIEW = withSummary({
  headline: 'Ask live questions across World Monitor feeds',
  feeds: [FEEDS.news, FEEDS.risk, FEEDS.markets, FEEDS.forecasts],
  capabilities: [
    USED_FEEDS,
    'Structured SITUATION / ANALYSIS / WATCH briefs with Markdown export',
    'Moves the map, opens panels and switches map layers on command',
  ],
  samples: [
    {
      id: 'situation',
      tabLabel: 'Situation',
      question: 'Which chokepoints and regions show the highest escalation risk today?',
      sources: ['Brief', 'Risk', 'Forecasts', 'Live'],
      sections: [
        {
          heading: 'SITUATION',
          body: 'Maritime advisories and conflict alerts are clustering along the main shipping corridors.',
        },
        {
          heading: 'ANALYSIS',
          body: 'Higher transit risk is adding a premium to crude, and insurers are repricing the affected routes.',
        },
        {
          heading: 'WATCH',
          body: 'Vessel transit counts, new airspace notices and front-month energy spreads.',
        },
      ],
      actions: [],
    },
    {
      id: 'markets',
      tabLabel: 'Markets',
      question: 'How are geopolitical risk signals feeding into commodities and macro markets?',
      sources: ['Markets', 'Macro', 'Signals', 'Forecasts'],
      sections: [
        {
          heading: 'SIGNAL',
          body: 'Energy and safe-haven metals are rising while rate-sensitive equities lag.',
        },
        {
          heading: 'THESIS',
          body: 'Markets are pricing a supply-route risk premium, not a broad growth scare.',
        },
        {
          heading: 'RISK',
          body: 'A de-escalation headline would unwind that premium quickly.',
        },
      ],
      actions: [],
    },
    {
      id: 'dashboard',
      tabLabel: 'Map command',
      question: 'Zoom the map to Ukraine and turn on the Conflict Zones layer.',
      sources: [],
      sections: [{ body: 'The map is moving to Ukraine. Use the button below to turn on the Conflict Zones layer.' }],
      actions: ['Focus map on Ukraine', 'Show the Conflict Zones layer'],
      note: LAYER_WAITS,
    },
  ],
});

const FINANCE_PREVIEW = withSummary({
  headline: 'Ask live questions across markets, macro, and risk',
  feeds: [FEEDS.financeNews, FEEDS.markets, FEEDS.macro],
  capabilities: [
    USED_FEEDS,
    'Structured SIGNAL / THESIS / RISK briefs with Markdown export',
    'Opens panels, moves the map and switches map layers on command',
  ],
  samples: [
    {
      id: 'markets',
      tabLabel: 'Markets',
      question: 'What macro signals and geopolitical risks are driving commodities today?',
      sources: ['Markets', 'Macro', 'Signals', 'Forecasts'],
      sections: [
        {
          heading: 'SIGNAL',
          body: 'Crude and gold are bid while the yield curve flattens and the dollar firms.',
        },
        {
          heading: 'THESIS',
          body: 'Chokepoint alerts are adding a supply premium on top of a cautious rates backdrop.',
        },
        {
          heading: 'RISK',
          body: 'A softer inflation print would move the driver from supply back to demand.',
        },
      ],
      actions: [],
    },
    {
      id: 'macro',
      tabLabel: 'Macro',
      question: 'Where do central bank divergence, yields and stress indicators point this week?',
      sources: ['Macro', 'Markets', 'Risk'],
      sections: [
        {
          heading: 'SIGNAL',
          body: 'Rate expectations are diverging across the major central banks, and front-end yields show it.',
        },
        {
          heading: 'THESIS',
          body: 'Liquidity stress is contained, with pressure concentrated in a few sovereign curves.',
        },
        {
          heading: 'RISK',
          body: 'A disorderly move in one of those curves would spread through funding markets.',
        },
      ],
      actions: [],
    },
    {
      id: 'dashboard',
      tabLabel: 'Panel command',
      question: 'Open Yield Curve and turn on the Central Banks layer.',
      sources: [],
      sections: [{ body: 'Yield Curve is opening. Use the button below to turn on the Central Banks layer.' }],
      actions: ['Open Yield Curve', 'Show the Central Banks layer'],
      note: LAYER_WAITS,
    },
  ],
});

const ENERGY_PREVIEW = withSummary({
  headline: 'Ask live questions across energy supply and prices',
  feeds: [FEEDS.energyNews, FEEDS.gasStorage, FEEDS.powerPrices],
  capabilities: [
    USED_FEEDS,
    'Structured SITUATION / ANALYSIS / WATCH briefs with Markdown export',
    'Moves the map, opens panels and switches map layers on command',
  ],
  samples: [
    {
      id: 'supply',
      tabLabel: 'Supply',
      question: 'Which pipelines, refineries, or chokepoints face disruption risk today?',
      sources: ['Brief', 'Risk', 'Markets', 'Live'],
      sections: [
        {
          heading: 'SITUATION',
          body: 'Disruption reports are concentrated at two export chokepoints and one pipeline corridor.',
        },
        {
          heading: 'ANALYSIS',
          body: 'Storage cover softens the first weeks of an outage, so the exposure sits in longer closures.',
        },
        {
          heading: 'WATCH',
          body: 'Tanker transit counts, refinery outage notices and regional gas storage draws.',
        },
      ],
      actions: [],
    },
    {
      id: 'prices',
      tabLabel: 'Prices',
      question: 'What supply-demand drivers are moving crude, LNG, and diesel benchmarks?',
      sources: ['Markets', 'Macro', 'Signals'],
      sections: [
        {
          heading: 'SIGNAL',
          body: 'Diesel cracks are widening faster than crude, and LNG spreads between basins are opening.',
        },
        {
          heading: 'THESIS',
          body: 'Refining and shipping constraints are doing more of the work than crude supply.',
        },
        {
          heading: 'RISK',
          body: 'A weak demand print would close those spreads before supply changes.',
        },
      ],
      actions: [],
    },
    {
      id: 'dashboard',
      tabLabel: 'Map command',
      question: 'Zoom the map to Saudi Arabia and turn on the Pipelines layer.',
      sources: [],
      sections: [{ body: 'The map is moving to Saudi Arabia. Use the button below to turn on the Pipelines layer.' }],
      actions: ['Focus map on Saudi Arabia', 'Show the Pipelines layer'],
      note: LAYER_WAITS,
    },
  ],
});

const COMMODITY_PREVIEW = withSummary({
  headline: 'Ask live questions across commodities and markets',
  feeds: [FEEDS.commodityNews, FEEDS.markets, FEEDS.macro],
  capabilities: [
    USED_FEEDS,
    'Structured SIGNAL / THESIS / RISK briefs with Markdown export',
    'Moves the map, opens panels and switches map layers on command',
  ],
  samples: [
    {
      id: 'metals',
      tabLabel: 'Metals',
      question: 'Where are physical tightness and logistics bottlenecks pushing prices today?',
      sources: ['Markets', 'Macro', 'Signals', 'Live'],
      sections: [
        {
          heading: 'SIGNAL',
          body: 'Copper and aluminium premiums are rising at ports where queues have lengthened.',
        },
        {
          heading: 'THESIS',
          body: 'The move is about delivery, not ore: inventories exist but sit in the wrong place.',
        },
        {
          heading: 'RISK',
          body: 'Cleared port backlogs would release that metal and pull premiums back.',
        },
      ],
      actions: [],
    },
    {
      id: 'supply',
      tabLabel: 'Bottlenecks',
      question: 'Which chokepoint and shipping risks matter most for bulk commodities right now?',
      sources: ['Brief', 'Risk', 'Live'],
      sections: [
        {
          heading: 'SITUATION',
          body: 'Bulk carriers are rerouting around two contested straits, adding days to key routes.',
        },
        {
          heading: 'ANALYSIS',
          body: 'Longer voyages tie up tonnage, so freight rates rise even where cargo volumes are flat.',
        },
        {
          heading: 'WATCH',
          body: 'Transit counts at the straits, war-risk insurance notices and port waiting times.',
        },
      ],
      actions: [],
    },
    {
      id: 'dashboard',
      tabLabel: 'Map command',
      question: 'Zoom the map to Chile and turn on the Mining Sites layer.',
      sources: [],
      sections: [{ body: 'The map is moving to Chile. Use the button below to turn on the Mining Sites layer.' }],
      actions: ['Focus map on Chile', 'Show the Mining Sites layer'],
      note: LAYER_WAITS,
    },
  ],
});

const TECH_PREVIEW = withSummary({
  headline: 'Ask live questions across AI, cyber, and tech signals',
  feeds: [FEEDS.techNews, FEEDS.cyberHeadlines, FEEDS.markets],
  capabilities: [
    USED_FEEDS,
    'Structured SITUATION / ANALYSIS / WATCH briefs with Markdown export',
    'Moves the map, opens panels and switches map layers on command',
  ],
  samples: [
    {
      id: 'tech',
      tabLabel: 'Tech signals',
      question: 'What are the biggest AI, semiconductor, and cyber developments today?',
      sources: ['Articles', 'Brief', 'Live'],
      sections: [
        {
          heading: 'SITUATION',
          body: 'Export-control updates and a large cloud outage lead today’s tech coverage.',
        },
        {
          heading: 'ANALYSIS',
          body: 'Both raise the same question for buyers: how concentrated their chip and compute supply is.',
        },
        {
          heading: 'WATCH',
          body: 'Licensing guidance, outage post-mortems and any new advisory on actively exploited flaws.',
        },
      ],
      actions: [],
    },
    {
      id: 'markets',
      tabLabel: 'Markets',
      question: 'Which macro catalysts are moving semiconductor and cloud equities?',
      sources: ['Markets', 'Macro', 'Signals'],
      sections: [
        {
          heading: 'SIGNAL',
          body: 'Chip equities are tracking rate expectations more closely than earnings revisions.',
        },
        {
          heading: 'THESIS',
          body: 'Long-duration growth names are trading as a rates position until guidance resets.',
        },
        {
          heading: 'RISK',
          body: 'A capex cut from one large cloud buyer would break that link.',
        },
      ],
      actions: [],
    },
    {
      id: 'dashboard',
      tabLabel: 'Map command',
      question: 'Zoom the map to Taiwan and open Semiconductors & Hardware.',
      sources: [],
      sections: [{ body: 'Semiconductors & Hardware is opening and the map is moving to Taiwan.' }],
      actions: ['Open Semiconductors & Hardware', 'Focus map on Taiwan'],
      note: APPLIES_AT_ONCE,
    },
  ],
});

const HAPPY_PREVIEW = withSummary({
  headline: 'Ask live questions across global progress and breakthroughs',
  feeds: [FEEDS.scienceNews, FEEDS.energyNews, FEEDS.forecasts],
  capabilities: [
    USED_FEEDS,
    'Structured SITUATION / ANALYSIS / WATCH briefs with Markdown export',
    'Moves the map, opens panels and switches map layers on command',
  ],
  samples: [
    {
      id: 'breakthroughs',
      tabLabel: 'Breakthroughs',
      question: 'What are today’s biggest scientific and clean-energy breakthroughs?',
      sources: ['Articles', 'Brief', 'Live'],
      sections: [
        {
          heading: 'SITUATION',
          body: 'A battery chemistry result and a malaria vaccine rollout lead today’s good news.',
        },
        {
          heading: 'ANALYSIS',
          body: 'Both moved from trial to deployment, which is where most promising results stall.',
        },
        {
          heading: 'WATCH',
          body: 'Manufacturing scale-up dates and the first country-level uptake figures.',
        },
      ],
      actions: [],
    },
    {
      id: 'progress',
      tabLabel: 'Progress',
      question: 'Where are renewable capacity and conservation metrics improving fastest?',
      sources: ['Articles', 'Brief'],
      sections: [
        {
          heading: 'SITUATION',
          body: 'Solar additions are outpacing forecasts in several emerging markets this year.',
        },
        {
          heading: 'ANALYSIS',
          body: 'Cheaper panels and faster permitting explain more of the gain than new subsidies.',
        },
        {
          heading: 'WATCH',
          body: 'Grid connection queues, which now limit growth more than panel supply.',
        },
      ],
      actions: [],
    },
    {
      id: 'dashboard',
      tabLabel: 'Map command',
      question: 'Zoom the map to Europe and open Renewable Energy.',
      sources: [],
      sections: [{ body: 'Renewable Energy is opening and the map is moving to Europe.' }],
      actions: ['Open Renewable Energy', 'Show Europe'],
      note: APPLIES_AT_ONCE,
    },
  ],
});

const VARIANT_PREVIEWS: ReadonlyMap<string, AnalystLockedPreviewContent> = new Map([
  ['full', FULL_PREVIEW],
  ['finance', FINANCE_PREVIEW],
  ['energy', ENERGY_PREVIEW],
  ['commodity', COMMODITY_PREVIEW],
  ['tech', TECH_PREVIEW],
  ['happy', HAPPY_PREVIEW],
]);

export function getAnalystLockedPreview(variant: string): AnalystLockedPreviewContent {
  return VARIANT_PREVIEWS.get(variant) ?? FULL_PREVIEW;
}
