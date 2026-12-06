// Narrative copy for the /compare/ family (#7743).
//
// Matrix rows, concessions, and the Direct-answer lede stay in
// build-comparison-pages.mjs. This module supplies the missing body:
// per-competitor prose, evaluation frameworks, switch triggers,
// methodology, unique Why-we-win copy, and extra FAQs.

import { CHOKEPOINT_REGISTRY } from '../src/config/chokepoint-registry.ts';
import { computeStats } from './docs-stats.mjs';

const CHECKED_ON = '5 September 2026';
const CHOKEPOINT_COUNT = CHOKEPOINT_REGISTRY.length;
// computeStats, not loadStatsForInventoryFacts: a drifted attribution
// manifest must fail this copy rather than republish the last known-good
// count (#6038 / #7744).
const PROVIDER_COUNT = computeStats().sourceAttribution.providerCount.toLocaleString('en-US');

// Source contracts: seed-gdelt-bulk-materializer.mjs (15-minute batches),
// seed-ucdp-events.mjs (annual GED and monthly Candidate releases),
// seed-bundle-portwatch.mjs
// (6-hour transit refresh), and supply-chain/v1/get-chokepoint-status.ts.
export const COMPARISON_MEASUREMENTS = {
  hub: [
    'World Monitor combines separate measurements rather than treating every map marker as the same kind of evidence. GDELT supplies news and event data in 15-minute batches; UCDP supplies coded conflict events from annual GED and monthly Candidate releases; AISStream supplies streaming vessel positions. These sources answer different questions: reported attention, recorded violence, and observed traffic. Their timestamps and geographic coverage can differ even when they appear together on the dashboard.',
    'worldmonitor.app holds no ACLED data, so its conflict layer rests on UCDP and GDELT rather than on ACLED-coded events. Maritime monitoring covers ' + CHOKEPOINT_COUNT + ' maritime chokepoints from the shared registry. Check the country snapshot below for dated risk context; it is not a simultaneous capture of every feed.',
  ],
  'liveuamap-alternatives': [
    'World Monitor places UCDP coded violence alongside GDELT news context. UCDP distinguishes state-based, non-state, and one-sided violence. GDELT provides reported developments. A headline and a coded event can describe the same incident, so adding their totals would not produce a reliable count of unique attacks.',
    'GDELT ingestion follows 15-minute batches; source publication can lag that interval. UCDP annual GED and monthly Candidate releases provide slower historical evidence. The linked country snapshot shows the risk context available at capture time. It does not certify frontline positions or make every report independently verified.',
  ],
  'best-geopolitical-risk-dashboards': [
    'World Monitor presents country instability alongside the evidence that gives a score context. GDELT supplies news and event data, UCDP supplies coded violence, and IMF PortWatch supplies daily vessel-transit history for maritime monitoring. These series measure different activity: news volume is not a count of casualties, and a shipping slowdown is not a probability of conflict. Read the published country score with its method version and observation time.',
    'GDELT batches arrive on a 15-minute cycle. World Monitor refreshes PortWatch history every 6 hours, while UCDP Candidate releases are monthly. Faster dashboard access cannot remove those source delays. The dated country snapshot below supports a reproducible comparison; missing or partial evidence must remain visible when interpreting a country ranking.',
  ],
  'worldmonitor-vs-liveuamap': [
    'World Monitor builds its conflict view from UCDP coded events, then adds GDELT reporting and AISStream vessel observations as separate context. UCDP provides coded violence categories: state-based, non-state and one-sided violence. AIS positions describe reported vessel movements, not confirmation that a nearby conflict caused a disruption. This separation matters when comparing a multi-domain dashboard with a conflict-event map.',
    'GDELT ingestion follows 15-minute batches; UCDP Candidate releases are monthly; AISStream sends vessel messages as they arrive. None of these intervals guarantees immediate reporting of an incident. The linked country snapshot records dated risk context, so a reader can distinguish the captured assessment from later live developments.',
  ],
  'worldmonitor-vs-acled': [
    'World Monitor does not hold ACLED data or reproduce its coding operation. Its conflict layer uses UCDP, a separately coded violence series, and GDELT news context. A self-hosted deployment with its own ACLED credentials can add ACLED events; worldmonitor.app has none. These inputs retain different definitions and publication delays; their presence on one dashboard does not make them a single interchangeable event dataset.',
    'GDELT ingestion follows 15-minute batches. UCDP combines annual GED and monthly Candidate releases. The dated country snapshot below documents downstream risk context; it is not an ACLED archive or a substitute for the ACLED event records and license.',
  ],
  'worldmonitor-vs-gdelt': [
    'World Monitor ingests GDELT bulk event and Global Knowledge Graph batches to prepare country news and topic views. The materializer checks that event and GKG batches cover matching time intervals before publishing them. This turns the upstream stream into bounded dashboard results, rather than exposing the complete GDELT archive. A country news count describes reporting activity; it cannot by itself establish how many distinct incidents occurred.',
    'The ingestion schedule follows 15-minute GDELT batches, and source gaps can delay publication. UCDP coded violence remains a separate source with annual GED and monthly Candidate releases. The linked country snapshot provides a dated downstream reference. Its capture date must not be mistaken for the event date of each GDELT article.',
  ],
  'worldmonitor-vs-dataminr': [
    'World Monitor derives its public monitoring context from named feeds, including GDELT news and event batches, UCDP coded conflict events, and USGS earthquake observations. The earthquake pipeline also reads Natural Resources Canada. These streams provide reported developments and measured hazards; they do not establish access to a proprietary social-data firehose. A displayed report should be checked against its original source before a team treats it as an operational alert.',
    'GDELT ingestion runs on a 15-minute cycle, UCDP Candidate releases are monthly, and the earthquake worker is scheduled every 5 minutes. These are collection schedules, not guaranteed detection times. The dated country snapshot below gives reproducible risk context for comparison with live alerting products, without implying an alert-delivery SLA.',
  ],
  'worldmonitor-vs-recorded-future': [
    'World Monitor uses feeds including abuse.ch Feodo Tracker and URLhaus for cyber indicators, with GDELT reporting and UCDP conflict events providing separate geopolitical context. Feodo identifies reported command-and-control infrastructure; URLhaus supplies reported malicious URLs and requires configured access. An indicator location is not proof of an attacker\'s location or attribution. These feeds do not constitute a complete enterprise investigation record.',
    'The cyber worker is scheduled every 2 hours; GDELT ingestion follows 15-minute batches and UCDP Candidate releases are monthly. Results depend on source access and successful refresh. Check the observation time on each indicator. The linked country snapshot is dated geopolitical context, not a frozen cyber-indicator archive or a claim about enterprise threat coverage.',
  ],
  'worldmonitor-vs-deepstatemap': [
    'World Monitor uses UCDP coded violence and GDELT reporting to place Ukraine developments in wider country and regional context. UCDP event locations describe coded incidents; they are not a continuously surveyed front line. News locations likewise indicate where reporting concerns an event, rather than verified control of each settlement. Readers should keep that distinction when comparing event markers with analyst-maintained territorial geometry.',
    'GDELT ingestion follows 15-minute batches. UCDP annual GED and monthly Candidate releases have longer publication delays. The dated country snapshot below supports review of the captured instability context. It cannot confirm current unit positions, tactical movement, or territorial control at the time a reader opens this page.',
  ],
  'mcp-servers-for-geopolitical-data': [
    'World Monitor\'s MCP interface exposes source-backed datasets rather than making the language model the original observer. Maritime results draw on AISStream vessel observations and IMF PortWatch transit history; conflict context comes from UCDP; news views use GDELT. A tool response must be interpreted with the dataset\'s observation time and availability fields. Calling a tool now does not mean that every upstream measurement was made now.',
    'GDELT ingestion follows 15-minute batches and PortWatch transit history refreshes every 6 hours. Coverage differs by tool and source, even though they share an interface. The dated country snapshot below is a reproducible example of published risk context, not a guarantee that every MCP result has the same timestamp.',
  ],
  'chokepoint-monitoring-tools': [
    'World Monitor combines IMF PortWatch daily transit history, AISStream vessel crossings over a rolling 24-hour window, and NGA navigational warnings. Its shared registry defines ' + CHOKEPOINT_COUNT + ' maritime chokepoints. PortWatch supports week-on-week traffic comparisons; AISStream supplies observed crossings; NGA adds safety notices. The disruption score combines traffic anomalies, nearby warnings, AIS disruptions, and threat baselines. A high score signals risk, not verified closure.',
    'World Monitor refreshes PortWatch history every 6 hours. AISStream messages arrive continuously, while the combined status response uses a 5-minute cache. Upstream reporting can lag those schedules, and missing AIS coverage is not proof of zero traffic. The snapshot below preserves the captured status and source availability for each monitored waterway; it is not a vessel-level archive.',
  ],
  'free-geopolitical-risk-dashboards': [
    'World Monitor\'s free dashboard displays measurements from named public sources, including GDELT news and events, UCDP coded violence, and USGS earthquakes. The earthquake pipeline also uses Natural Resources Canada. Free access does not make every source equally complete: reported news, coded conflict, and instrument-detected seismic events have different observation methods and geographic gaps. A quiet map alone cannot establish that a country has no risk.',
    'GDELT ingestion follows 15-minute batches and the earthquake worker runs every 5 minutes. UCDP annual GED and monthly Candidate releases provide slower conflict evidence. The dated country snapshot below lets readers inspect published risk context without relying on the current screen. Check its observation times and the source coverage before treating a displayed ranking as current.',
  ],
  'travel-risk-intelligence-vs-assistance': [
    'World Monitor provides travel-risk context from country advisories, conflict reporting, and observed hazards. GDELT supplies news and event data, UCDP supplies coded conflict events, and the earthquake pipeline reads USGS and Natural Resources Canada. These observations can help a traveler identify a development that needs investigation. They do not establish whether a particular road, hotel, airport, or evacuation route is safe.',
    'GDELT ingestion follows 15-minute batches, and earthquake collection runs every 5 minutes. Official advisory publication follows the issuing authority\'s schedule. The dated country snapshot below records captured instability context. Check current official advice before travel; World Monitor does not dispatch assistance, arrange medical evacuation, or manage an emergency case.',
  ],
  'worldmonitor-vs-osiris': [
    'World Monitor keeps UCDP coded violence, GDELT news batches, and AISStream vessel positions as separate evidence. A camera frame, a coded event, and a ship report do not add up to one count. This page uses those World Monitor feeds as the measurement, and it scores OSIRIS from its own public map and API.',
    'GDELT ingestion follows 15-minute batches. UCDP Candidate releases are monthly. AISStream sends positions as messages arrive. The dated country snapshot below is World Monitor risk context. It is not an OSIRIS camera archive and it is not the OSIRIS maritime route.',
  ],
  'acled-alternatives': [
    'World Monitor does not hold ACLED data on worldmonitor.app. Its conflict layer combines UCDP coded violence with GDELT 15-minute news context and attributed public feeds across ' + PROVIDER_COUNT + ' active providers. These sources answer live operational awareness questions rather than replacing ACLED\'s coded political-violence taxonomy, and their timestamps and geographic precision differ across feeds.',
    'GDELT batches arrive every 15 minutes and UCDP Candidate releases publish monthly alongside annual GED editions. A live map marker is not interchangeable with an ACLED coded event row or fatality total. Use the dated country snapshot below for reproducible risk context, and keep ACLED when your longitudinal research requires its historical coding.',
  ],
  'crisis24-alternatives': [
    'World Monitor provides country-level monitoring context from GDELT news batches, UCDP coded conflict events, AISStream vessel positions, aviation notices, and USGS seismic feeds across ' + PROVIDER_COUNT + ' active providers. These streams inform pre-trip destination briefings and country alert rules; they do not track individual travelers, manage employee check-ins, or dispatch physical assistance.',
    'GDELT ingestion follows 15-minute batches, earthquake workers poll USGS and Natural Resources Canada every 5 minutes, and UCDP Candidate releases publish monthly. Those are collection schedules, not guaranteed incident-detection or response SLAs. Check official travel advisories and your assistance provider before making traveler-safety decisions.',
  ],
  'dataminr-alternatives': [
    'World Monitor derives breaking-event awareness from attributed public feeds across ' + PROVIDER_COUNT + ' active providers, including GDELT 15-minute news batches, UCDP conflict records, and instrument feeds such as USGS earthquakes and AISStream vessel positions. Each news alert includes the source name, links to the original report, and states how many independent publishers carry the story; outlet editorial tiers live in the News panel and get_sources MCP tool.',
    'Collection schedules—15-minute GDELT batches, 5-minute seismic polls, monthly UCDP Candidate releases, and continuous AIS messages—are not contractual detection-latency SLAs or proprietary social firehoses. Verify displayed reports against the linked primary source before triggering high-stakes operational responses.',
  ],
  'factal-alternatives': [
    'World Monitor aggregates attributed public reports across ' + PROVIDER_COUNT + ' active providers, combining GDELT 15-minute news batches, UCDP conflict events, and live vessel transits across ' + CHOKEPOINT_COUNT + ' maritime chokepoints. Each news item labels editorial tier and independent publisher count, but no 24/7 journalist desk verifies each alert, and structured event history is retained for 180 days.',
    'GDELT ingestion runs on 15-minute batches, seismic feeds poll every 5 minutes, and AISStream vessel positions arrive continuously. Read independent publisher counts as a measure of coverage breadth across sources, never as ground-truth verification equivalent to an editorial verification desk.',
  ],
  'gdelt-alternatives': [
    'World Monitor ingests GDELT bulk event and Global Knowledge Graph batches on a 15-minute cycle across ' + PROVIDER_COUNT + ' active providers, and separately groups multi-outlet headlines into deduplicated story clusters with editorial tier labels, corroboration counts, and primary source links. GDELT-derived unrest rows remain clearly labelled as low-confidence media signals rather than verified incidents.',
    'News clusters cover a rolling 96-hour window with no long-term news archive, while stored event history covers 180 days and UCDP coded conflict releases publish monthly. Keep raw GDELT BigQuery exports or academic archives like UCDP and ACLED when your workflow depends on multi-decade historical queries.',
  ],
  'recorded-future-alternatives': [
    'World Monitor combines geopolitical, conflict, maritime, aviation, outage, and market monitoring across ' + PROVIDER_COUNT + ' active providers with public cyber indicator feeds including abuse.ch Feodo Tracker and URLhaus, plus GDELT news batches and UCDP conflict events. These feeds deliver cross-domain geopolitical awareness rather than dark-web threat investigation or enterprise SIEM enrichment.',
    'Cyber indicator workers run every 2 hours, GDELT ingestion runs every 15 minutes, and UCDP Candidate releases publish monthly. Check observation timestamps on every panel; the dated country snapshot below records geopolitical risk context, not an enterprise cyber threat-intelligence archive.',
  ],
  'worldmonitor-vs-crisis24': [
    'World Monitor provides country-level risk context from GDELT reporting, UCDP coded conflict, AISStream vessel traffic, aviation notices, outages, and USGS hazard feeds across ' + PROVIDER_COUNT + ' active providers. It does not track individual travelers, send mass notifications to enrolled staff, run an analyst assistance desk, or coordinate physical or medical evacuation.',
    'GDELT batches arrive every 15 minutes, seismic feeds poll every 5 minutes, and UCDP Candidate releases publish monthly. Neither a live map nor a Country Instability Index score constitutes a travel authorization, an availability SLA, or an operational duty-of-care guarantee.',
  ],
  'worldmonitor-vs-factal': [
    'World Monitor aggregates attributed public reports across ' + PROVIDER_COUNT + ' active providers—combining GDELT 15-minute news batches, UCDP conflict events, and AISStream maritime traffic across ' + CHOKEPOINT_COUNT + ' maritime chokepoints—and labels each outlet\'s editorial tier (1 to 4), propaganda-risk band, and independent publisher count. No human editor verifies each alert before delivery.',
    'GDELT ingestion runs in 15-minute batches, event history is retained for 180 days, and Pro alert rules deliver in real time or on a daily, twice-daily, or weekly digest schedule. Treat publisher counts as transparent coverage signals, never as a substitute for 24/7 journalist verification.',
  ],
};

function methodology(
  focus,
  recheck = 'Vendors change SKUs, so re-check the linked vendor page before you buy.',
) {
  return [
    `Prices were checked on 2 December 2026. Capability cells were checked on ${CHECKED_ON}. Both checks used each named vendor's public pricing, product, or API documentation and World Monitor's published catalog at /pricing, /mcp, and /compare/. ${focus} Where a vendor publishes a list price or quota, the matrix uses that figure. Where a vendor does not publish list pricing, the cell is "Undisclosed (enterprise-negotiated)". This family never substitutes a third-party estimate for a missing list price.`,
    `World Monitor prices on every row are the public catalog: $0 for the dashboard with no signup, Pro from $39.99/month including MCP access, Pro Business at $49.99/month for commercial use and exports, API Starter from $99.99/month for 1,000 requests/day, and API Business at $299.99/month for 10,000 requests/day and R1–R3 redistribution. Third-party MCP status is Yes only when a public server or community implementation is documented; otherwise it is Unverified. Signup walls, archive depth, and domain coverage were read from product or docs pages. This page is committed copy with a dated lastmod. ${recheck}`,
  ];
}

export const COMPARE_HUB_NARRATIVE = {
  lede: 'Compare tools for conflict monitoring, country risk, shipping disruption, and live geopolitical data. Review their prices, data coverage, update frequency, API access, and limitations, then open a detailed comparison for your use case.',
  howToRead: {
    heading: 'How to choose a comparison',
    paragraphs: [
      'Start with the task you need to complete. Compare tools with the same criteria, then consult the named vendor\'s current documentation for the capabilities that matter to you.',
      "For global multi-domain monitoring, open Best Geopolitical Risk Intelligence Platforms in 2026: The Buyer's Shortlist. For structured historical conflict research, open World Monitor vs ACLED. For Ukraine frontline detail, open World Monitor vs Deep State Map.",
      'For programmatic API or MCP access, open MCP Servers for Geopolitical Data. For monitoring versus travel assistance, open Travel Risk Intelligence vs Assistance. For a free 3D map with public traffic cameras and keyless MCP reads, open World Monitor vs OSIRIS. Check the detailed comparison\'s dated methodology, then confirm the current price or capability with the vendor because both can change.',
    ],
  },
  concessions: {
    heading: 'What we concede on purpose',
    paragraphs: [
      'ACLED wins historical coded-event depth, academic citability, and downloadable structured datasets. GDELT wins raw archive volume back to 1979. Deep State Map wins Ukraine frontline granularity maintained by analysts. Dataminr wins proprietary social ingestion and real-time alerting under an enterprise SLA. Recorded Future wins enterprise threat-intelligence depth across cyber, physical, and geopolitical risk. IMF PortWatch wins chokepoint coverage (28 to our ' + CHOKEPOINT_COUNT + '), bulk download, and IMF plus Oxford authority at zero cost. International SOS wins assistance delivery: 27 centers, medical evacuation, and case response. World Monitor has no assistance centers, no medical evacuation, and no case response, and the travel page says so. OSIRIS wins public traffic cameras on a 3D map, GeoJSON export of a drawn area, an MIT license, and keyless reads of its public MCP tools.',
      'Those concessions are the credibility argument. A page that swept every column would read as marketing, and marketing is the thing this family is built not to be. If you need the cell they win, buy them. If you need a no-signup multi-domain watch with published prices, free-account MCP (5 cached calls/day; paid from $39.99/month on Pro), and REST from $99.99/month, stay on the child page and read the rest of the matrix.',
    ],
  },
  methodology: {
    heading: 'How these figures were checked',
    paragraphs: [
      ...methodology(
        'The hub row-set is the union of platforms compared on the child pages, checked on the same date against the same public sources.',
        'Vendors change SKUs, so use the check date above and confirm the current price or capability in the named vendor\'s documentation before you buy.',
      ),
      'OSIRIS was added after that family check. Its row was read on 2 December 2026 from the public map at osirisai.live and from the GitHub repository simplifaisoul/osiris. The 5 September 2026 date above still covers the other hub rows.',
    ],
  },
  liveuamapVsAcled: {
    heading: 'Liveuamap vs ACLED',
    paragraphs: [
      'Liveuamap and ACLED answer different jobs and are often paired rather than substituted. Liveuamap is a live, ad-funded conflict and security map built from curated news and social-media reports across 30+ regional maps; recent pins are free to browse, while earlier archive access requires a paid plan and programmatic access starts at API Pro ($150/month for 200 requests/day) or Enterprise (from $1,000/month) under a proprietary license.',
      'ACLED (Armed Conflict Location & Event Data) is a researcher-coded event database covering political violence and protests with start dates that vary by country (earliest coverage back to 1997 for many African countries; later elsewhere, such as Ukraine from 2018) and structured actor, event-type, location, and fatality fields. Access requires a myACLED account under the ACLED EULA across Research, Partner, and Enterprise tiers: open/research access covers non-commercial research (with a 12-month delay on Research-tier disaggregated event data, versus weekly releases on higher tiers), while commercial use or product redistribution requires a commercial license.',
      'Pick Liveuamap when you want fast visual situational awareness of breaking incidents on a regional map. Pick ACLED when you need researcher-coded and internally reviewed, downloadable, academically citable event rows and multi-decade historical depth where covered. Pick UCDP when you need CC BY 4.0 conflict history with no commercial license negotiation, or add World Monitor when you want live conflict signals (UCDP plus GDELT escalation) beside maritime AIS, aviation, markets, and infrastructure on one map.',
    ],
  },
  editorial: [
    'That editorial post is a narrative companion, not a second matrix. Pricing claims on the blog are required to use the same undisclosed language this family uses for vendors without list prices. If a sentence on either surface invents a competitor number, treat the published catalog here as the correction.',
  ],
};

export const COMPARISON_NARRATIVES = {
  'liveuamap-alternatives': {
    heading: 'Who these Liveuamap alternatives actually are',
    headingProse: [
      'A Liveuamap alternative is not automatically a Liveuamap replacement. Some of these products are conflict maps. Some are coded-event datasets. Some are campaign assessments. One is a satellite damage shop. Ranking them on a single "best map" axis hides the actual job each one does. The blocks below say what each product is, who it is for, and when it should beat World Monitor.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          'World Monitor is the pick when the reason you searched is coverage: every theatre rather than one, and conflict next to shipping, aviation, markets, cables and seismic signals. The map is free with no signup. Each panel names its source, and news items carry badges for the outlet\'s editorial tier, propaganda risk and state affiliation where they apply, so a reader can check where a marker came from.',
          'It also answers the second reason teams leave a map: they want to be told. On Pro, alert rules filter by country, event type and severity and deliver to Slack, Microsoft Teams, Discord, Telegram, email or a webhook signed with HMAC-SHA256, in real time or as a daily digest. Real-time alerts link to the original report, and email digests link every item. Alerts are scoped by country, not by a radius around a site, and World Monitor aggregates published reports rather than verifying events on the ground.',
        ],
        pros: [
          `Fuses conflict with maritime AIS, aviation, markets, cyber and climate across ${PROVIDER_COUNT} active providers on one free, no-signup map.`,
          'Publishes transparent self-serve pricing (Pro $39.99/mo, API Starter $99.99/mo for 1,000 req/day) plus AGPL-3.0 open-source code and hosted MCP access.',
        ],
        cons: [
          'Alerts are country-scoped rather than facility-radius geofenced, and published reports are aggregated rather than verified on the ground by editors.',
          'Does not carry ACLED data on worldmonitor.app or match Deep State Map unit-level Ukraine frontline geometry.',
        ],
        bestFor: 'Analysts, journalists and developers who outgrew conflict-only maps and want multi-domain context, alerts and a published API/MCP quota.',
        skipIf: 'You need researcher-coded academic event tables from 1997 (choose ACLED) or granular Ukraine frontline geometry (choose Deep State Map).',
      },
      {
        name: 'Liveuamap',
        paragraphs: [
          'Liveuamap is a live news map centered on conflict and security events, with a long public audience and region-specific variants. The free, ad-funded map is the product most people mean by the name. The paid API is a separate SKU: Pro at $150/month for 200 requests/day and Enterprise from $1,000/month for 1,500 requests/day, published at liveuamap.com/promo/api. It is fast at headlines. It is not a multi-domain watch.',
          'Pick Liveuamap when you want a familiar conflict map and you do not need maritime AIS, aviation, markets, cables, or seismic context on the same canvas. Pick something else when the API quota or the missing domains are the reason you searched for alternatives.',
        ],
        pros: [
          'Familiar conflict-headline map with region-specific views and an ad-funded free tier with no signup.',
          'Publishes explicit API list tiers (API Pro $150/mo for 200 req/day; Enterprise from $1,000/mo).',
        ],
        cons: [
          'Does not fuse maritime AIS, aviation, markets, or subsea cables alongside conflict pins.',
          'Higher API cost per daily request than multi-domain self-serve alternatives; MCP support is unverified.',
        ],
        bestFor: 'Readers following conflict and security headlines on regional maps who do not need multi-domain infrastructure or market layers.',
        skipIf: 'You need shipping, aviation, and markets on one map or more than 200 API calls/day without paying $1,000/month.',
      },
      {
        name: 'Deep State Map',
        paragraphs: [
          'Deep State Map is an analyst-maintained Ukraine frontline product. It is free and ad-supported. Updates are manual. The geometry is the point: unit-level lines that a global dashboard will not match. It is not a worldwide conflict map and it does not pretend to be.',
          'Pick it for Ukraine theatre detail. Do not pick it as a Liveuamap alternative for global coverage; that is a category error this page refuses to make.',
        ],
        pros: [
          'Analyst-maintained unit-level frontline geometry in the Ukraine theatre, free with no signup.',
        ],
        cons: [
          'Single-theatre scope (Ukraine only); manual update cadence; no public REST API or verified MCP server.',
        ],
        bestFor: 'Researchers and observers tracking tactical territorial lines inside the Ukraine theatre.',
        skipIf: 'You monitor conflicts outside Ukraine or need programmatic API/MCP access.',
      },
      {
        name: 'ACLED',
        paragraphs: [
          'ACLED is a coded conflict-event dataset with a public research franchise and a commercial license wall. Open access covers real-time aggregated data without API access. Research, Partner, and Enterprise tiers add API access and more detailed event data. Event coverage runs from 1997. Commercial use requires a license under the ACLED EULA.',
          'Pick ACLED when you need citable, downloadable structured events for research or a model. It is a complement to a live map, not a map alternative. worldmonitor.app holds no ACLED data and uses UCDP and GDELT instead; a self-hosted deployment with its own ACLED credentials can add ACLED events.',
        ],
        pros: [
          'Researcher-coded political violence and protest ontology with archive depth from 1997 and academic citability.',
        ],
        cons: [
          'Requires a myACLED account, restricts API access to Research/Partner/Enterprise tiers, and requires a commercial license under the ACLED EULA.',
        ],
        bestFor: 'Academic researchers, NGOs and data teams building quantitative models on standardized conflict-event tables.',
        skipIf: 'You want an instant no-signup live map or multi-domain shipping, flight and market layers.',
      },
      {
        name: 'ConflictZone.io',
        paragraphs: [
          'ConflictZone.io is a free conflict-event browser. It publishes enough of a product to put on a matrix: no signup, near-real-time conflict events, no public API we can verify. It is a lightweight watch, not a dataset and not a multi-domain fusion layer.',
          'Pick it when you want a simple conflict feed with no account. It will not give you AIS, aviation, or a documented API quota.',
        ],
        pros: [
          'Free, no-signup browser access to near-real-time conflict events.',
        ],
        cons: [
          'No verified public REST API or MCP server, and no maritime, aviation, market, or infrastructure domains.',
        ],
        bestFor: 'Casual readers who want a lightweight conflict-only event feed without creating an account.',
        skipIf: 'You need cross-domain correlation, alert rules, or an API.',
      },
      {
        name: 'ISW',
        paragraphs: [
          'The Institute for the Study of War publishes daily campaign assessments, not a live event firehose. The product is expert narrative: what happened, why it matters, what to watch. It is free as publications. There is no API cell we can honestly fill with a yes.',
          'Pick ISW when you need campaign analysis written by people who own a theatre. Do not pick it when you need a streaming map or programmatic access.',
        ],
        pros: [
          'Free expert-written daily campaign assessments explaining operational context in covered theatres.',
        ],
        cons: [
          'Not a continuous global event feed; no documented REST API or MCP interface.',
        ],
        bestFor: 'Analysts and readers seeking structured daily campaign synthesis for covered theatres.',
        skipIf: 'You need automated global feeds, multi-domain telemetry, or programmatic endpoints.',
      },
      {
        name: 'UNOSAT',
        paragraphs: [
          'UNOSAT is the UN satellite damage-assessment shop. Products are event-triggered, not a continuous map. Access is partial. The output is imagery analysis for humanitarian and disaster operations, which no conflict-headline map on this page reproduces.',
          'Pick UNOSAT for satellite-based damage evidence. It is not a Liveuamap alternative in the map sense; it wins a different job, which is why it is on the list instead of being ignored.',
        ],
        pros: [
          'Authoritative UN satellite imagery damage assessments for humanitarian and disaster response.',
        ],
        cons: [
          'Event-triggered updates with partial access rather than a continuous global live map or general API.',
        ],
        bestFor: 'Humanitarian teams and researchers needing verified satellite-derived structural damage evidence.',
        skipIf: 'You need continuous global conflict headlines, maritime/aviation tracking, or real-time alerting.',
      },
      {
        name: 'ICG CrisisWatch',
        paragraphs: [
          'International Crisis Group CrisisWatch is a monthly early-warning brief covering 70+ conflicts, with an archive to 2003. It is free, analyst-authored, and slow on purpose. The cadence is the method: a human writes the status, not a scraper.',
          'Pick CrisisWatch when you want two decades of hand-written entries and can wait for the monthly cycle. It will not replace a live map, and it should not be scored as if it were one.',
        ],
        pros: [
          'Free analyst-authored monthly conflict briefs covering 70+ crises with an archive back to 2003.',
        ],
        cons: [
          'Monthly publication cadence with no live map, no REST API, and no real-time alerting.',
        ],
        bestFor: 'Policy analysts and researchers tracking month-over-month conflict risk trajectories.',
        skipIf: 'You need daily or minute-level alerts or live spatial telemetry.',
      },
      {
        name: 'ConflictRadar',
        paragraphs: [
          'ConflictRadar appears in this category in public search, but the features we would need to score — price, API, cadence, archive — are unverified from public pages. The matrix marks those cells Undisclosed or Unverified rather than inventing a product.',
          'Do not pick it from this page. If you already use it, verify the cells yourself. A comparison that fabricates a competitor is worse than a comparison that admits it could not check.',
        ],
        pros: [
          'Appears in public conflict-map discovery queries.',
        ],
        cons: [
          'Pricing, update cadence, API access, MCP support, and archive terms remain unverified on public pages.',
        ],
        bestFor: 'Manual evaluation only if you independently verify its current documentation.',
        skipIf: 'You need verifiable public documentation, SLAs, or published API quotas before adopting.',
      },
    ],
    workflowGrid: [
      ['Global multi-domain awareness (conflict + shipping + flights + markets)', 'World Monitor', `Free no-signup map across ${PROVIDER_COUNT} active providers; Pro ($39.99/mo) adds alerts and MCP`, 'Liveuamap'],
      ['Citable academic conflict-event dataset (1997+)', 'ACLED', 'Researcher-coded ontology with historical archive from 1997 and structured exports', 'ICG CrisisWatch'],
      ['Ukraine tactical frontline geometry', 'Deep State Map', 'Analyst-maintained unit-level frontline boundaries', 'Liveuamap'],
      ['High-volume conflict + multi-domain API', 'World Monitor API Starter', '1,000 requests/day at $99.99/month vs Liveuamap API Pro $150/month for 200/day', 'Liveuamap API Pro'],
    ],
    evaluationHeading: 'What to look for in a Liveuamap alternative',
    evaluationProse: [
      'Start with the job, not the logo. If the job is "see conflict headlines on a map," Liveuamap and ConflictZone.io are in-category. If the job is "cite structured events in a paper," ACLED is the category and the maps are a distraction. If the job is "know when a strait, a cable, and an airspace closure moved together," you are no longer shopping for a Liveuamap alternative; you are shopping for fusion.',
      'Score five axes that survive a sales call. Latency: live and minute-level feeds versus daily, weekly, or monthly publications. Domain coverage: conflict only versus conflict plus maritime, aviation, markets, and infrastructure. Access: signup wall, license, or none. Programmatic surface: a published REST quota, a hosted MCP server, or neither. Archive: a rolling headline window versus a citable dataset with a start year.',
      'Then score honesty. A vendor that publishes API prices can be compared on price. A vendor that does not must be marked undisclosed. A vendor whose MCP status is a community wrapper must be labelled as such. The matrix on this page is the checklist. If a candidate cannot fill a cell from a public page, the cell stays empty of invention.',
    ],
    evaluationCriteria: [
      ['Match category to job', 'Separate live headline maps (Liveuamap, ConflictZone.io), multi-domain fusion dashboards (World Monitor), coded datasets (ACLED), and specialist briefs (ISW, CrisisWatch, UNOSAT).'],
      ['Compare domain breadth', 'Check whether shipping AIS, aviation, energy infrastructure, and financial markets sit on the same canvas as conflict pins.'],
      ['Check API quota per dollar', 'Compare published daily call limits (e.g., World Monitor API Starter at $99.99/mo for 1,000 req/day vs Liveuamap API Pro at $150/mo for 200 req/day).'],
      ['Verify licensing and redistribution', 'Confirm whether open-source AGPL-3.0 code, commercial EULAs (ACLED), or proprietary terms fit your internal or customer use case.'],
    ],
    switchHeading: 'Why teams look for Liveuamap alternatives',
    switchProse: [
      'The search is usually a quota problem, a domain problem, or a procurement problem. Liveuamap Pro is $150/month for 200 requests/day. Teams that need more calls, or that need those calls to include AIS and aviation rather than conflict pins only, hit the ceiling and start typing "alternatives." Free-map users hit a different ceiling: ads, missing domains, and no programmatic path without paying.',
      'A second trigger is workflow. Analysts who outgrew headlines want coded events (ACLED), campaign narrative (ISW), or a fused watch they can put next to markets. Developers who outgrew the browser want an API with a published quota or a hosted MCP server with entitlements. None of those jobs is "a nicer Liveuamap." Naming the trigger keeps the rest of the page from pretending they are.',
    ],
    methodologyProse: methodology(
      'Liveuamap API prices were read from liveuamap.com/promo/api. ACLED access rules were read from the public myACLED and EULA pages. CrisisWatch, ISW, and UNOSAT cells were read from their public product and publication pages.',
    ),
    usageHeading: 'How to use this Liveuamap alternatives list',
    usageProse: [
      'Print the job on a sticky note before you rank logos. If the note says "conflict headlines on a familiar map," Liveuamap is still the default and the rest of this list is optional. If it says "citable events from 1997," stop scrolling at ACLED. If it says "Ukraine lines," stop at Deep State Map. If it says "satellite damage," stop at UNOSAT. If it says "monthly analyst status on 70 conflicts," stop at CrisisWatch. Only if the note says "conflict plus shipping, aviation, and markets, with a published API" should World Monitor be the first row you argue for.',
      'Keep two tabs open when the job is mixed. A fusion dashboard does not make ACLED\'s EULA go away. A coded dataset does not draw AIS. The failure mode for this query is buying one product to do four jobs. Use the concession list as the shopping list for the jobs you are not buying from us.',
    ],
    whyWeWinBody: [
      'The fusion claim is the one Liveuamap cannot match by adding a SKU. World Monitor puts conflict next to maritime AIS, aviation, markets, cables, and seismic signals on one free map, then exposes the same picture programmatically: 5 cached-data MCP calls/day on a free account, paid MCP from $39.99/month (Pro), and API Starter at $99.99/month for 1,000 requests/day. That is five times Liveuamap Pro\'s daily quota at a lower list price, with domains Liveuamap does not track.',
      'We still lose cells on purpose. ACLED remains the citable archive. ISW remains the campaign narrator. UNOSAT remains the satellite damage shop. Deep State Map remains the Ukraine geometry. The win is the no-signup multi-domain watch plus a published programmatic path, not a sweep of every column.',
    ],
    extraFaqs: [
      ['Is Liveuamap still worth using?', 'Yes, when you want a familiar conflict-headline map and region-specific variants. Use World Monitor when you also need maritime, aviation, market, or infrastructure context, or when you need a cheaper published API quota.'],
      ['Does World Monitor show the same conflict events as Liveuamap?', 'Not as a mirror. World Monitor fuses attributed public feeds, including conflict sources, with other domains. Treat it as a multi-domain watch, not as a pixel-for-pixel Liveuamap clone.'],
      ['Which alternative is best for academic citation?', 'ACLED, for coded events with a documented archive from 1997 and a license path. World Monitor is a live watch, not a citable event dataset in the ACLED sense.'],
      ['Which alternative is best for Ukraine frontline detail?', 'Deep State Map. Its analyst-maintained geometry is more granular than a global dashboard. World Monitor covers Ukraine as one theatre among many.'],
      ['Do any of these alternatives include maritime and aviation data?', 'World Monitor does, on the free dashboard. Liveuamap, ConflictZone.io, ISW, CrisisWatch, and UNOSAT do not fuse those domains into the same product.'],
      ['Is there an open-source Liveuamap alternative?', 'World Monitor is AGPL-3.0. ACLED is a licensed dataset, not open source. Liveuamap is proprietary. Open source is the wrong axis if what you need is Liveuamap\'s headline map specifically.'],
      ['What can I use for conflict events while waiting for ACLED API approval?', 'World Monitor needs no approval queue: open the free dashboard immediately for UCDP coded violence and 15-minute GDELT conflict feeds. For programmatic access, World Monitor offers 5 cached MCP calls/day on a free account, API Starter ($99.99/month, 1,000 requests/day), and API Business ($299.99/month, 10,000 requests/day). Keep ACLED for historical coded-event tables once approved.'],
      ['How often should I re-check these prices?', 'Whenever you buy. Prices on this page were checked on 2 December 2026. Liveuamap and World Monitor publish list prices; those can move. Enterprise rows stay undisclosed until the vendor publishes a number.'],
    ],
  },

  'worldmonitor-vs-liveuamap': {
    heading: 'Liveuamap alternatives',
    headingProse: [
      'This head-to-head is the programmatic one. Both products publish API prices, which is rare in this category and is why the page can table real numbers on both sides instead of hiding behind "enterprise." Liveuamap remains a strong conflict-headline map. World Monitor is the alternative when the job is quota, price, or domains beyond conflict.',
    ],
    competitorProfiles: [
      {
        name: 'Liveuamap',
        paragraphs: [
          'Liveuamap runs a public news map centered on conflict and security events and sells API access as Pro at $150/month for 200 requests/day and Enterprise from $1,000/month for 1,500 requests/day. The free map is ad-funded. Coverage centers on conflict and security news, plus protests, disasters and weather. MCP status is unverified. The company has a decade of audience familiarity and region-specific map variants that a newer multi-domain dashboard will not copy.',
          'It wins on familiarity and on being the default conflict-headline canvas. It loses on API quota-per-dollar and on every domain it does not track. Teams that only need conflict pins should stay. Teams that need AIS, aviation, markets, or five times the daily API quota should not.',
        ],
        pros: [
          'Decade of audience familiarity, region-specific map variants, and a no-signup free ad-funded map.',
          'Published API pricing tiers (Pro $150/mo for 200 req/day; Enterprise from $1,000/mo for 1,500 req/day).',
        ],
        cons: [
          'Does not correlate maritime AIS, aviation, financial markets, or subsea cables alongside conflict events.',
          'Costs more per API request than World Monitor API Starter ($99.99/mo for 1,000 req/day) and has unverified MCP support.',
        ],
        bestFor: 'Readers and regional desks that specifically want Liveuamap regional conflict-headline feeds.',
        skipIf: 'You need cross-domain shipping/flight/market layers, alert rules to Slack/Teams/Telegram, or 1,000 API calls/day at $99.99/month.',
      },
    ],
    workflowGrid: [
      ['Multi-domain monitoring (conflict + shipping + flights + markets)', 'World Monitor', 'Free no-signup map fusing all domains on one canvas', 'Liveuamap'],
      ['Regional conflict-headline browsing only', 'Liveuamap', 'Familiar regional variants focused on conflict and security news', 'World Monitor'],
      ['Programmatic REST API at $99.99/month', 'World Monitor API Starter', '$99.99/month for 1,000 req/day vs Liveuamap API Pro $150/month for 200 req/day', 'Liveuamap API Pro'],
      ['AI agent / MCP integration (Claude, ChatGPT)', 'World Monitor', '5 cached MCP calls/day free; 50/day on Pro ($39.99/mo); Liveuamap MCP is unverified', 'None (Liveuamap unverified)'],
    ],
    evaluationHeading: 'What to look for in a Liveuamap alternative',
    evaluationProse: [
      'Demand published numbers. A Liveuamap alternative that will not quote an API price is not competing on the axis that makes this page possible. Compare list price, daily quota, and whether the free canvas requires signup. Then compare domain coverage: conflict only, or conflict plus the infrastructure and market layers that turn a headline into a decision.',
      'Score latency honestly. Liveuamap runs a live news feed but publishes no latency figure. World Monitor is source-dependent: live and minute-level feeds plus slower datasets. If your only feed is conflict pins, Liveuamap\'s cadence is enough. If you also watch transits and airspace, a single conflict timer is the wrong SLA.',
      'Keep the concession in view. Region-specific variants and a lighter ad-funded free experience are real Liveuamap wins. An alternative that cannot name them is selling, not comparing. The right alternative is the one that beats Liveuamap on the cell you actually failed — quota, price, or domains — without pretending to beat it on nostalgia.',
    ],
    evaluationCriteria: [
      ['Compare daily API quota per dollar', 'World Monitor API Starter gives 1,000 requests/day at $99.99/month versus Liveuamap API Pro at 200 requests/day for $150/month.'],
      ['Check domain correlation requirements', 'Decide whether conflict headlines alone suffice or whether shipping AIS, aircraft, cables, and markets belong on the same screen.'],
      ['Verify AI agent and MCP support', 'World Monitor documents a hosted MCP server from free cached calls up to paid plans; Liveuamap MCP support is unverified.'],
      ['Weigh regional map familiarity', 'Keep Liveuamap if its dedicated regional conflict views are the core workflow you already rely on.'],
    ],
    switchHeading: 'Why teams switch from Liveuamap',
    switchProse: [
      'The API math is the clean trigger. Liveuamap API Pro at $150/month for 200 requests/day is a hard ceiling for anyone polling a watch. World Monitor API Starter is $99.99/month for 1,000 requests/day. That comparison only exists because both vendors publish. Teams that hit 200 calls stop arguing about the map and start arguing about the invoice.',
      'The other trigger is a missing layer. A conflict pin without the strait, the airspace, or the market move is an incomplete desk. Liveuamap does not fuse those domains. When a desk is asked "what else moved," the map that only does conflict becomes the thing they search to replace, even if they keep it open in another tab.',
    ],
    methodologyProse: methodology(
      'Liveuamap API Pro and Enterprise figures were read from liveuamap.com/promo/api on the check date. World Monitor API Starter figures were read from the public catalog.',
    ),
    usageHeading: 'How to use this Liveuamap head-to-head',
    usageProse: [
      'If you only need conflict headlines and you already know the Liveuamap UI, this page is not a reason to churn. Bookmark the API numbers, keep the map, and come back when quota or missing domains actually hurt. If you are choosing an API this quarter, ignore brand familiarity and compare $99.99 for 1,000 requests/day against $150 for 200. That arithmetic is the whole head-to-head.',
    ],
    whyWeWinBody: [
      'The programmatic cell is the one this page is willing to argue. World Monitor API Starter undercuts Liveuamap Pro on price and multiplies the daily quota by five, and the free dashboard adds maritime AIS, aviation, markets, and cyber that Liveuamap does not track. That is a comparison with numbers on both sides, not a slogan.',
      'Liveuamap still wins familiarity, region-specific variants, and a lighter ad-funded free map. Keep it if those cells are the job. Switch when the job is quota, price, or multi-domain context, which is the only win this page claims.',
    ],
    extraFaqs: [
      ['Can I keep Liveuamap and add World Monitor?', 'Yes. Many desks keep Liveuamap for conflict headlines and add World Monitor for fusion and API quota. This page is a comparison, not an ultimatum.'],
      ['Does World Monitor have region-specific map variants like Liveuamap?', 'No. That is a Liveuamap win, listed in the concession. World Monitor is a global multi-domain canvas.'],
      ['Is the World Monitor dashboard really free?', 'Yes. No signup and no card for the public dashboard. A free account also includes 5 cached-data MCP calls/day. Paid tiers are Pro ($39.99/month, 50 MCP units/day) and API Starter ($99.99/month for 1,000 requests/day).'],
      ['Does Liveuamap offer MCP access?', 'Not that we can verify from public pages. The cell is Unverified. World Monitor exposes a hosted MCP server with 5 cached-data calls/day on a free account and full paid tools starting at Pro ($39.99/month).'],
      ['Which product is better for a public website embed?', 'Depends on the story. Liveuamap is the familiar conflict embed. World Monitor is the embed when the story includes shipping, aviation, or markets next to the conflict pin.'],
      ['Are these prices monthly or annual?', 'The figures quoted here are the published monthly list prices as of 2 December 2026. Confirm the vendor page for annual discounts before you buy.'],
    ],
  },

  'worldmonitor-vs-acled': {
    headingProse: [
      'ACLED is the named company on this URL, and it is not a mapping startup. It is a coded conflict-event dataset with academic citability, a license wall for commercial use, and an archive from 1997. World Monitor is a live multi-domain watch built on UCDP and GDELT; worldmonitor.app holds no ACLED data, and a self-hosted deployment with its own ACLED credentials can add ACLED events. The honest product relationship is complement, not replacement, and the rest of the page is written to that fact.',
    ],
    competitorProfiles: [
      {
        name: 'ACLED',
        paragraphs: [
          'The Armed Conflict Location & Event Data Project codes political violence and protest events for researchers, international organizations, and commercial subscribers. Open access provides real-time aggregated data without API access. Research, Partner, and Enterprise tiers add API access and more detailed event data. myACLED is the account wall. Commercial use requires a license under the ACLED EULA. Latency is tier-dependent: real-time aggregated down to weekly disaggregated data.',
          'ACLED wins on three cells World Monitor will not pretend to own: historical depth from 1997, academic citability, and downloadable structured datasets. If your output is a paper, a model, or a licensed commercial product that needs ACLED\'s event ontology, you should buy ACLED. If your output is a no-signup watch across conflict plus maritime, aviation, and markets, you should not uninstall ACLED to get that — you should put World Monitor on top.',
          'Who should pick ACLED: researchers, NGOs, and firms that need citable coded events and can satisfy the EULA. Who should not: teams that only needed a live map and got sent to a dataset. The failure mode is treating ACLED as a dashboard alternative. It is a dataset. This page keeps it in that job.',
        ],
        pros: [
          'Researcher-coded political violence and protest ontology with archive depth back to 1997 and high academic citability.',
          'Downloadable structured event datasets and API access across Research, Partner, and Enterprise tiers.',
        ],
        cons: [
          'Requires a myACLED account, restricts API access to higher tiers, and mandates a commercial license under the ACLED EULA for business use.',
          'Does not include live maritime AIS, aviation, markets, or infrastructure layers on a real-time multi-domain canvas.',
        ],
        bestFor: 'Academic researchers, policy teams and data scientists needing citable coded conflict-event tables.',
        skipIf: 'You want a no-signup live map across conflict, shipping, aviation and markets, or an AGPL-3.0 self-hostable dashboard.',
      },
    ],
    workflowGrid: [
      ['Peer-reviewed conflict research and 1997+ event tables', 'ACLED', 'Standardized coding, fatality/actor fields, and historical archive from 1997', 'World Monitor (UCDP)'],
      ['No-signup live multi-domain monitoring', 'World Monitor', 'Immediate free canvas combining UCDP, GDELT, AIS, aviation, markets and cyber', 'ACLED Open Access'],
      ['Commercial product or internal automation with published prices', 'World Monitor API', 'Published REST ($99.99/mo) and R1–R3 API Business ($299.99/mo) without license negotiation', 'ACLED Enterprise'],
    ],
    evaluationHeading: 'What to look for in an ACLED alternative',
    evaluationProse: [
      'First decide whether you need an alternative at all. ACLED alternatives in search results are often live maps that cannot produce a citable event table. If the job is citation and download, there is no alternative on this page — there is a complement. If the job is live monitoring without a myACLED account, then you are shopping for a different product category that happens to share some upstream events.',
      'Score licensing before features. Open access, research, partner, and enterprise are different products. Commercial use is a license question, not a pricing-page question. An "alternative" that ignores the EULA is not ready for procurement. Then score API access by tier, event ontology, archive start year, and whether you are allowed to redistribute.',
      'Only after that, score the live layer: signup friction, domain coverage beyond conflict, and whether the product sits beside ACLED or tries to re-code the world. Live context next to the ACLED archive is a complement. Re-coding ACLED\'s events without the archive or the license is a downgrade dressed up as a substitute.',
    ],
    evaluationCriteria: [
      ['Separate datasets from live dashboards', 'Use ACLED when you need downloadable, peer-reviewed coded rows; use World Monitor when you need live cross-domain situational awareness.'],
      ['Verify commercial EULA requirements', 'Confirm whether your organization qualifies for non-commercial Research access or needs a commercial ACLED license versus World Monitor published tiers.'],
      ['Check update cadence against decision window', 'ACLED disaggregated releases range from real-time aggregated to weekly by tier; World Monitor combines UCDP with 15-minute GDELT and live AIS/aviation feeds.'],
      ['Evaluate complementary stacking', 'Many research desks keep ACLED for historical event analysis and run World Monitor alongside it for live maritime, airspace and market signals.'],
    ],
    switchHeading: 'Why teams look for an ACLED alternative',
    switchProse: [
      'The search is often access, not quality. myACLED requires an account. API access sits on paid tiers. Commercial use needs a license. Teams that wanted a live map hit a dataset wall and typed "ACLED alternative" when what they needed was a no-signup watch. That query is real. Answering it with "just pirate the CSV" is not.',
      'The other trigger is latency and domain. Disaggregated ACLED data can be weekly depending on tier. Desks watching a strait or an airspace in the same hour need a live layer ACLED is not trying to be. They keep ACLED for the archive and add a watch for the next hour. The switch, when it is a switch at all, is adding a complement, not cancelling a dataset.',
    ],
    methodologyProse: methodology(
      'ACLED access, API availability, and commercial-use rules were read from public myACLED and EULA pages. This page does not invent a complimentary access SKU or a Creative Commons non-commercial license; those are not the current public terms we can cite.',
    ),
    whyWeWinBody: [
      'World Monitor\'s job on this page is the live layer ACLED is not selling: no signup, conflict plus adjacent domains, free-account MCP (paid from Pro), World Monitor REST starts at $99.99/month. It sits beside ACLED rather than asking you to delete ACLED. That is the only win that does not insult the archive.',
      'If you need 1997–present coded events, a downloadable dataset, and a citation that survives peer review, ACLED still wins and should. The complement framing is the product. A replacement framing would be a lie, and it would not survive the concession list.',
    ],
    extraFaqs: [
      ['Does World Monitor include ACLED data?', 'Not on worldmonitor.app, which uses UCDP and GDELT; a self-hosted deployment with its own ACLED credentials can add ACLED events. That is why this page calls World Monitor a complement, not a replacement.'],
      ['Can I download ACLED-style event tables from World Monitor?', 'No. Downloadable structured ACLED datasets are an ACLED product, behind ACLED terms. World Monitor is a live watch and API, not an ACLED redistribution.'],
      ['Does ACLED require an account?', 'myACLED does. Open access and the paid tiers have different rules. The World Monitor public dashboard does not require an account.'],
      ['Is ACLED open source?', 'No. ACLED data is under the ACLED EULA. World Monitor the software is AGPL-3.0; that license does not make ACLED data open.'],
      ['Who should not switch away from ACLED?', 'Anyone whose output is a citable event dataset or a commercial product that depends on ACLED\'s ontology. Keep the license. Add a live watch if you need one.'],
      ['What does "tier-dependent latency" mean?', 'ACLED\'s real-time aggregated versus weekly disaggregated access depends on the tier you are on. Read the current myACLED terms; this page will not flatten them into one SLA.'],
    ],
  },

  'worldmonitor-vs-gdelt': {
    heading: 'GDELT alternatives',
    headingProse: [
      'The GDELT Project is a firehose. It gives you global news event data in 15-minute batches, a keyless DOC 2.0 REST path, and BigQuery for bulk, with an archive to 1979. World Monitor is a curation layer: scored indices, hotspots, and convergence cues across conflict, maritime, aviation, and markets. The comparison is raw volume versus ready-to-act context, not two dashboards with different skins.',
    ],
    competitorProfiles: [
      {
        name: 'GDELT Project',
        paragraphs: [
          'The GDELT Project ingests global news and emits event data. DOC 2.0 REST is free and keyless. BigQuery is the bulk path and needs a Google account. Community MCP implementations exist and are labelled as such. The archive is the headline win: decades of event data, conventionally cited to 1979.',
          'Pick GDELT when you have the engineering time to turn a firehose into meaning — models, counts, your own ontology. Do not pick it when you needed a scored dashboard this morning. The product is the stream. Meaning is your job.',
        ],
        pros: [
          'Free keyless DOC 2.0 REST API, bulk BigQuery tables, and global news-event archive dating back to 1979.',
        ],
        cons: [
          'Raw 15-minute firehose requires heavy deduplication, filtering, and engineering; BigQuery incurs Google Cloud query billing at scale.',
        ],
        bestFor: 'Data engineers and researchers querying decades of raw global media event records.',
        skipIf: 'You want scored instability indices, curated multi-domain context, or out-of-the-box alerts without writing ETL pipelines.',
      },
      {
        name: 'GDELT Cloud',
        paragraphs: [
          'GDELT Cloud (gdeltcloud.com) is a separate commercial product, not the GDELT Project\'s free REST path. It sells event monitoring built on GDELT: events grouped into stories and connected to entities such as companies and facilities, delivered through an API, an MCP server and saved monitors, with self-serve plans and published prices.',
          'Pick GDELT Cloud when the reason you are leaving raw GDELT is noise and you want cleaner GDELT-derived events and story clusters in one product. Pick World Monitor when you also need non-news signals (ship transits, flights, outages, hazards, markets) on the same map, country and severity alert rules delivered to Slack, Microsoft Teams, Discord, Telegram, email or a signed webhook, and a public source inventory with an editorial tier on each outlet.',
        ],
        pros: [
          'Reduces raw GDELT noise by clustering events into stories and linking entities with self-serve API and MCP access.',
        ],
        cons: [
          'Remains centered on GDELT news-event monitoring rather than fusing live maritime AIS, aviation, cyber, and markets.',
        ],
        bestFor: 'Teams specifically seeking cleaner, entity-linked GDELT story clusters with commercial API/MCP access.',
        skipIf: 'You need physical-domain telemetry (AIS, flights, chokepoints, cables) alongside news on one map.',
      },
      {
        name: 'war-dashboard-data and world-intel-mcp',
        paragraphs: [
          'These are GDELT-based dashboard and MCP projects. They wrap the firehose in a UI or a tool surface you host. They inherit GDELT\'s cadence (15-minute batches) and GDELT\'s volume. They are not a second event ontology; they are packaging.',
          `Pick them when you want to self-host a GDELT surface. Pick World Monitor when you want ${PROVIDER_COUNT} attributed providers curated into scored indices, including GDELT-derived signals, without running the wrapper yourself.`,
        ],
        pros: [
          'Open-source self-hostable packaging over GDELT 15-minute event batches.',
        ],
        cons: [
          'Requires self-hosting and maintenance; limited to GDELT event streams without multi-domain curation or hosted quotas.',
        ],
        bestFor: 'Developers who want a local self-hosted wrapper over raw GDELT batches.',
        skipIf: 'You want managed multi-domain scores, OAuth MCP entitlements, and non-GDELT feeds.',
      },
    ],
    workflowGrid: [
      ['Multi-domain scored dashboard, alerts, and hosted MCP', 'World Monitor', `Curates ${PROVIDER_COUNT} active providers across conflict, AIS, aviation, markets and cyber`, 'GDELT Cloud'],
      ['Decades-deep bulk news archive (1979+) in SQL', 'GDELT Project (BigQuery)', 'Unmatched raw historical event volume and free keyless DOC 2.0 REST', 'World Monitor (live + snapshots)'],
      ['Entity-linked GDELT story monitoring', 'GDELT Cloud', 'Hosted story clustering and entity linking over GDELT data', 'World Monitor'],
      ['Self-hosted GDELT-only MCP wrapper', 'world-intel-mcp', 'Open-source local wrapper over GDELT batches', 'World Monitor MCP'],
    ],
    evaluationHeading: 'What to look for in a GDELT alternative',
    evaluationProse: [
      'Decide whether you need the firehose or the interpretation. GDELT alternatives that only re-skin the same 15-minute news events are not alternatives; they are clients. A real fork in the road is scored, multi-domain context versus raw global news volume. If you cannot say which output you will ship this week — a model on BigQuery or a hotspot on a map — you cannot pick.',
      'Score archive depth, batch cadence, access (keyless REST versus cloud account), and whether someone has already built the meaning layer. Then score cost of ownership: GDELT REST is free; BigQuery is not "free" once query volume shows up; self-hosted MCP packs are free to clone and expensive to keep alive.',
      'Be suspicious of products that claim to replace GDELT\'s archive. Decades of global news events are not a weekend scrape. An honest alternative either uses GDELT or admits it is doing a different job with a shorter memory.',
    ],
    evaluationCriteria: [
      ['Decide between raw archive and scored watch', 'Keep GDELT BigQuery when querying back to 1979; choose World Monitor when you need scored indices and cross-domain context today.'],
      ['Audit non-news domains', 'Check whether the alternative adds maritime AIS, aviation, energy infrastructure, and markets rather than re-packaging GDELT text.'],
      ['Calculate total engineering cost', 'Factor in BigQuery query spend, deduplication pipelines, and self-hosted wrapper upkeep versus published SaaS/API plans.'],
      ['Verify source attribution and quality tiers', 'World Monitor pairs GDELT signals with outlet editorial tiers and propaganda-risk badges across attributed feeds.'],
    ],
    switchHeading: 'Why teams look for a GDELT alternative',
    switchProse: [
      'The firehose is the feature and the complaint. Teams drown in 15-minute global batches and go looking for something that already scored, filtered, and fused the stream with non-news domains. That search is "GDELT alternative" even when the right product is a curation layer that still ingests GDELT.',
      'The other trigger is operations. BigQuery, quotas, and self-hosted wrappers have a staff cost. A hosted dashboard with published API and MCP prices is a different procurement conversation: you are buying the meaning layer, not the raw archive. Keep GDELT if you still need 1979. Add the watch if you need today.',
    ],
    methodologyProse: methodology(
      'GDELT access paths (keyless DOC 2.0 REST and BigQuery) were read from public GDELT Project documentation. The GDELT Cloud description was read from gdeltcloud.com. Community MCP implementations are labelled community, not as a GDELT-hosted product.',
    ),
    usageHeading: 'How to use this GDELT comparison',
    usageProse: [
      'Keep GDELT if you have a BigQuery workflow and you need 1979. Add World Monitor if you need a scored watch today. Replace GDELT only if you have measured that you never query the archive — most teams that think they can replace it still come back for a historical pull. Self-hosted wrappers are a third path: they do not add a new dataset, they add a process you have to run.',
    ],
    whyWeWinBody: [
      'World Monitor ships the meaning layer: scored indices, hotspots, and convergence cues across conflict, maritime, aviation, and markets, with GDELT-derived signals in the mix. You do not have to build that interpretation on top of a 15-minute firehose to get a watch you can act on.',
      'GDELT still wins archive depth and raw volume. war-dashboard-data and world-intel-mcp still win a self-hosted GDELT surface. The win here is curation and multi-domain context, with free-account MCP (5 cached calls/day; paid from $39.99/month on Pro) and REST from $99.99/month, not a bigger news dump.',
    ],
    extraFaqs: [
      ['Is GDELT free?', 'DOC 2.0 REST is free and keyless. BigQuery for bulk needs a Google account and is billed as Google Cloud usage. World Monitor\'s dashboard is free, a free account includes 5 cached-data MCP calls/day, and the REST API and full MCP suite are paid catalog SKUs.'],
      ['Does World Monitor replace GDELT BigQuery?', 'No. If you need decades of raw events in BigQuery, stay on GDELT. World Monitor is the scored, current watch.'],
      ['How often does GDELT update?', '15-minute global batches. World Monitor cadence is source-dependent and includes live and minute-level feeds plus slower datasets.'],
      ['What is world-intel-mcp in this comparison?', 'A GDELT-based MCP project you self-host. It is packaging for the firehose, not a separate event universe.'],
      ['Does World Monitor ingest GDELT?', `It ingests GDELT-derived signals among ${PROVIDER_COUNT} attributed providers. That is curation, not a full GDELT mirror.`],
      ['Should I use both?', 'Yes, when you need both the archive and the live scored layer. This page is written for that split.'],
    ],
  },

  'worldmonitor-vs-dataminr': {
    headingProse: [
      'Dataminr is an enterprise alerting company. It ingests proprietary social and public data, sells real-time alerting under contracts with a published availability SLA, and does not publish list pricing. World Monitor is the public-source, published-price end of the same "tell me when something breaks" query. The page names what Dataminr wins, then names the only cells a transparent product can win: price, access, and an open catalog.',
    ],
    competitorProfiles: [
      {
        name: 'Dataminr',
        paragraphs: [
          'Dataminr (Pulse and related enterprise products) sells real-time alerting to newsrooms, corporations, and the public sector. The distinctive cells are proprietary social-data ingestion, real-time alerting under a published availability SLA, and enterprise integration support. Those cells are why it wins procurement in rooms that already have a security budget. The company does not publish list pricing; licenses are negotiated. This page will not invent a number to fill that silence.',
          'Who should pick Dataminr: organizations that need proprietary social firehoses, contractual SLAs, and a vendor that will sit in the incident channel. Who should pick something else: teams that cannot or will not sign an undisclosed enterprise contract, and teams that need a transparent public-source watch they can open without a salesperson. World Monitor is in the second set. It is not a Dataminr clone at a lower SLA.',
          `The category error is treating "alerting" as one product. Dataminr alerts from a proprietary stack. World Monitor alerts from ${PROVIDER_COUNT} attributed public providers. Speed and exclusivity versus transparency and price is the trade, and both sides of the trade are real.`,
        ],
        pros: [
          'Proprietary real-time event detection across public and social data under a contractual 99% monthly availability SLA.',
          'Enterprise integration support suited for corporate GSOCs and executive-briefing operations.',
        ],
        cons: [
          'Enterprise-negotiated pricing with no published list rates, free tier, or self-serve checkout.',
          'Proprietary source collection is not itemized for open audit, and MCP support is unverified.',
        ],
        bestFor: 'Enterprise GSOCs and newsrooms with procurement budgets requiring proprietary social alerting and a contractual SLA.',
        skipIf: 'You need published self-serve pricing, a no-signup live map, or open-source AGPL-3.0 code.',
      },
    ],
    workflowGrid: [
      ['Enterprise GSOC alerting with contractual 99% availability SLA', 'Dataminr', 'Proprietary real-time social and public event detection under an enterprise SLA', 'Recorded Future'],
      ['Self-serve multi-domain monitoring and alerts at $39.99/mo', 'World Monitor Pro', `Pro ($39.99/mo) delivers alert rules and digests across ${PROVIDER_COUNT} active providers`, 'World Monitor Free'],
      ['Transparent REST API and MCP integration without a sales call', 'World Monitor API Starter', '$99.99/mo for 1,000 req/day and documented OpenAPI 3.1 / MCP access', 'Dataminr Enterprise API'],
    ],
    evaluationHeading: 'What to look for in a Dataminr alternative',
    evaluationProse: [
      'Ask for the SLA and the source mix in writing. A Dataminr alternative that cannot say whether it ingests proprietary social data is not competing on Dataminr\'s axis. A product that only watches public feeds can still be the right buy, but it is a different buy. Name the difference before you rank.',
      'Then ask for a price you can cite. If the incumbent is undisclosed, the alternative\'s advantage is a public catalog, not a made-up discount to a number neither of you can see. Score signup friction, whether a free canvas exists, REST and MCP availability, and whether sources are attributed. Those are cells a public product can win.',
      'Finally, ask who shows up when the alert is wrong. Enterprise alerting is a service as much as a feed. If you need that service, Dataminr\'s integration and SLA cells matter more than a free map. If you do not, paying for them is how desks overbuy this category.',
    ],
    evaluationCriteria: [
      ['Clarify SLA and facility-geofencing needs', 'Buy Dataminr if your GSOC requires a contractual availability SLA and proprietary social alerting; choose World Monitor for country-scoped public-source rules.'],
      ['Verify price transparency before scoping', 'World Monitor publishes $0 / $39.99 / $99.99 SKUs online; Dataminr requires enterprise-negotiated quoting.'],
      ['Compare source attribution and auditability', 'World Monitor names its upstream public providers and outlet tiers inline on alerts and panels.'],
      ['Check programmatic API and MCP access', 'World Monitor includes MCP from Pro ($39.99/mo) and REST from API Starter ($99.99/mo); Dataminr REST requires enterprise contracts.'],
    ],
    switchHeading: 'Why teams look for Dataminr alternatives',
    switchProse: [
      'Procurement is the usual trigger. Dataminr does not publish list pricing. Deals take time, legal, and a budget line that a lot of newsrooms, NGOs, and smaller security teams do not have. The search query is "Dataminr alternatives" because the demo was convincing and the quote never became a number they could take to finance — or because the number that finally arrived was a relationship, not a SKU.',
      'The second trigger is scope. Some teams do not need proprietary social ingestion. They need a public-source watch with an API, an MCP server, and no signup wall for the canvas. Those teams are not "settling." They are refusing to buy a cell they will not use. This page is for that refusal, with Dataminr\'s actual wins left on the table.',
    ],
    methodologyProse: methodology(
      'Dataminr pricing is marked undisclosed because no public list price was found on the check date. No third-party estimate is used. World Monitor prices are the public catalog only.',
    ),
    whyWeWinBody: [
      `World Monitor publishes $0 for the dashboard, Pro from $39.99/month with MCP, and API Starter from $99.99/month. Dataminr does not publish those prices. The data is ${PROVIDER_COUNT} attributed public providers rather than a proprietary social stack. That is the transparency trade: you can verify the cells, and you give up Dataminr's exclusivity and SLA.`,
      'Dataminr still wins proprietary ingestion, real-time alerting under an SLA, and enterprise integration. If those cells are the job, this page is not a reason to churn. If the job is a public-source watch you can buy from a catalog, it is.',
    ],
    extraFaqs: [
      ['How much does Dataminr cost?', 'Dataminr does not publish list pricing. This page will not guess. World Monitor publishes $0 / $39.99 / $99.99 catalog SKUs.'],
      ['Is World Monitor as fast as Dataminr?', 'Not as an SLA. Dataminr sells proprietary real-time alerting under enterprise contracts, though it publishes no latency figure. World Monitor cadence is source-dependent across public feeds.'],
      ['Does World Monitor ingest social media the way Dataminr does?', 'No. Dataminr\'s proprietary social ingestion is a conceded cell. World Monitor uses attributed public providers.'],
      ['Can a newsroom use World Monitor instead of Dataminr?', 'For a public-source watch, yes. For contractual alerting SLAs and proprietary social detection, no. Many rooms will keep Dataminr and add a public canvas.'],
      ['Does World Monitor require an enterprise contract?', 'No. The dashboard is free without signup. Dataminr licenses are enterprise-negotiated. That is a different access model, not a free Dataminr.'],
      ['Why is Dataminr\'s price cell undisclosed?', 'Because we could not cite a vendor list price on 2 December 2026. Undisclosed is the honest cell. A fabricated dollar figure would contradict this site\'s own comparison rules.'],
    ],
  },

  'worldmonitor-vs-recorded-future': {
    headingProse: [
      'Recorded Future is an enterprise intelligence platform across cyber, physical threat, geopolitical, country risk, and travel safety. It is not a shop that stops at cyber, and this page will not describe it that way. Flare and MISP sit on the same table because "Recorded Future alternatives" in search is a mixed bag of dark-web exposure tools and threat-intel sharing. World Monitor is the public-source, published-price, multi-domain dashboard in that mix — not a replacement for an enterprise intelligence platform.',
    ],
    competitorProfiles: [
      {
        name: 'Recorded Future',
        paragraphs: [
          'Recorded Future sells a continuous intelligence platform to enterprises. Coverage includes cyber threat intelligence, physical threat, geopolitical and country risk, and travel safety. Sources are proprietary plus licensed. Integrations and per-indicator risk scoring are the enterprise cells. List pricing is not published; contracts are negotiated.',
          'Pick Recorded Future when you need that platform: indicator scoring, analyst workflow, and a vendor that will contract for it. Pick it for depth, not for a free map. Who should not pick it as a first tool: teams that needed a transparent public-source watch and got sent into an enterprise RFQ by a search result.',
        ],
        pros: [
          'Continuous enterprise intelligence spanning cyber threat, physical threat, geopolitical risk, country risk, and travel safety.',
          'Includes per-indicator risk scoring, enterprise integrations, REST API, and a hosted MCP server for enterprise customers.',
        ],
        cons: [
          'No published self-serve list pricing on its own site; requires enterprise contract negotiation.',
          'Collection sources are proprietary and not itemized publicly.',
        ],
        bestFor: 'Enterprise security and risk programs needing unified cyber and geopolitical threat intelligence.',
        skipIf: 'You need an open-source self-hostable canvas, no-signup access, or published self-serve pricing.',
      },
      {
        name: 'Flare',
        paragraphs: [
          'Flare focuses on cyber exposure and dark-web monitoring. Pricing is an undisclosed subscription. It is not a geopolitical dashboard. It wins the dark-web cell that neither World Monitor nor a general news map is trying to own.',
          'Pick Flare for exposure monitoring. Do not pick it as a Recorded Future geopolitical substitute; that is a different module of a different platform.',
        ],
        pros: [
          'Specialized dark-web and cyber-exposure monitoring for credential and leak detection.',
        ],
        cons: [
          'Undisclosed subscription pricing and narrow cyber-exposure scope; does not cover geopolitics, shipping, or aviation.',
        ],
        bestFor: 'Security teams specifically monitoring dark-web exposure and leaked credentials.',
        skipIf: 'You need geopolitical, maritime, or multi-domain situational awareness.',
      },
      {
        name: 'MISP',
        paragraphs: [
          'MISP is open-source threat-intel sharing you self-host. It is free as software, costly as operations. The job is structured indicator sharing across communities, not a multi-domain situational picture and not a hosted SaaS SLA.',
          'Pick MISP when you need to share IOCs with a community and can run the stack. It is AGPL-family open source, like World Monitor the software, but the products are not interchangeable.',
        ],
        pros: [
          'Open-source, free-to-deploy platform built specifically for structured IOC and threat-intelligence sharing across communities.',
        ],
        cons: [
          'Requires self-hosting and operational maintenance; does not provide a hosted multi-domain geopolitical map or managed SaaS SLA.',
        ],
        bestFor: 'SOCs, CERTs, and sharing communities exchanging structured cyber threat indicators.',
        skipIf: 'You want a hosted multi-domain geopolitical dashboard with curated public feeds and alerts.',
      },
    ],
    workflowGrid: [
      ['Enterprise cyber + geopolitical threat intelligence suite', 'Recorded Future', 'Continuous indicator scoring, enterprise integrations, and customer MCP server', 'Dataminr'],
      ['Self-serve multi-domain watch with published prices', 'World Monitor', `Free public map ($0), Pro ($39.99/mo), and API Starter ($99.99/mo) across ${PROVIDER_COUNT} active providers`, 'None equivalent listed (Recorded Future, Flare, and MISP are not self-serve multi-domain dashboards)'],
      ['Dark-web and credential exposure monitoring', 'Flare', 'Dedicated cyber-exposure and dark-web alerting', 'Recorded Future'],
      ['Self-hosted community IOC sharing', 'MISP', 'Open-source indicator sharing across trusted SOC/CERT groups', 'None equivalent listed (World Monitor is not a self-hosted IOC sharing repository)'],
    ],
    evaluationHeading: 'What to look for in a Recorded Future alternative',
    evaluationProse: [
      'Split the platform before you shop. Recorded Future alternatives might mean cheaper cyber TI, a dark-web scanner, a sharing community, or a public geopolitical dashboard. Those are four buys. A page that ranks them as one ladder is how enterprises overpay and how startups overclaim.',
      'For the intelligence-platform job, score source mix (proprietary and licensed versus public attributed), indicator scoring, integrations, travel and physical coverage, and whether list pricing exists. For the dashboard job, score signup, live domains, REST, MCP, and license. Do not let a strong cyber module win a geopolitical-map query, and do not let a free map win an indicator-scoring query.',
      'Require the vendor to say what they are not. Recorded Future is not a free canvas. World Monitor is not a per-indicator TI platform. Flare is not a country-risk desk. MISP is not hosted alerting. Alternatives that cannot utter a negative sentence are not ready to be compared.',
    ],
    evaluationCriteria: [
      ['Separate TI depth from situational awareness', 'Keep Recorded Future for per-indicator threat scoring; choose World Monitor for transparent multi-domain situational monitoring.'],
      ['Match the cyber sub-job', 'Pick Flare for dark-web exposure or MISP for community IOC sharing rather than expecting one tool to do all four jobs.'],
      ['Check pricing and procurement rules', 'Compare published self-serve tiers (World Monitor) against enterprise-negotiated contracts (Recorded Future, Flare).'],
      ['Verify open-source and hosting requirements', 'Confirm whether you need AGPL-3.0 / open-source code you can inspect (World Monitor, MISP) or a managed enterprise SaaS.'],
    ],
    switchHeading: 'Why teams search for Recorded Future alternatives',
    switchProse: [
      'Price opacity and package size. Recorded Future does not publish list pricing, and the platform spans more modules than a lot of searchers need. A team that wanted geopolitical context and a public API gets a full enterprise TI suite in the demo. The leftover feeling is "this is more than we can buy," which Google hears as "alternatives."',
      'The other trigger is openness. Security teams that already run MISP, or that need AGPL software they can audit, are not trying to become Recorded Future customers. They are trying to keep sharing infrastructure and add a public watch. Naming that trigger keeps World Monitor in the public-source lane instead of a fake TI-platform lane.',
    ],
    methodologyProse: methodology(
      'Recorded Future is scored from public product descriptions as a multi-domain intelligence platform, not as a product that stops at cyber. Recorded Future publishes no list price of its own; the price guide that UK G-Cloud 15 resellers attach is cited on the 2026 shortlist page. Flare and MISP cells were read from public product and project pages.',
    ),
    whyWeWinBody: [
      'World Monitor wins the cells a public catalog can win: a free dashboard, published Pro and API prices, AGPL-3.0 software, and multi-domain public-source context including cyber alongside conflict, maritime, and aviation. It does not win indicator scoring, licensed TI depth, or enterprise integrations.',
      'Recorded Future remains the enterprise platform. Flare remains the dark-web specialist. MISP remains the sharing community. Use this page to decide whether you needed that platform or you needed a transparent watch. If you needed the platform, the concession list is your stop sign.',
    ],
    extraFaqs: [
      ['Is Recorded Future only a cyber tool?', 'No. Public product copy covers cyber, physical threat, geopolitical, country risk, and travel safety. Reducing it to cyber would be wrong on this page.'],
      ['How much does Recorded Future cost?', 'It does not publish list pricing on its own site. UK G-Cloud 15 resellers attach a price guide with annual module prices before discounts, and contracts are enterprise-negotiated. World Monitor publishes catalog prices.'],
      ['Is World Monitor a TI platform?', 'No. It is a multi-domain public-source dashboard and API that includes cyber context. It does not replace per-indicator enterprise TI.'],
      ['Should I use MISP or World Monitor?', 'MISP for sharing indicators with a community you can host. World Monitor for a hosted multi-domain watch. Many teams will run both.'],
      ['Does Flare cover geopolitics?', 'Not as its primary job. Flare is scored here for dark-web exposure. Geopolitical context is World Monitor\'s lane, and Recorded Future\'s platform lane.'],
      ['Can I try Recorded Future without a contract?', 'Not from any public self-serve catalog we can cite. World Monitor\'s dashboard is usable without signup.'],
      ['Why are Flare and MISP on a Recorded Future page?', 'Because "Recorded Future alternatives" queries mix TI platforms, exposure tools, and sharing software. Leaving them off would hide the mix. Ranking them as the same product would hide the differences.'],
    ],
  },

  'worldmonitor-vs-deepstatemap': {
    heading: 'Deep State Map alternatives',
    headingProse: [
      'Deep State Map is a Ukraine frontline product. World Monitor is a global multi-domain watch. The comparison is theatre granularity versus global fusion, and Deep State Map wins the theatre. Anyone shopping for a "Deep State Map alternative" because they needed Ukraine lines should stay. Anyone shopping because they needed the rest of the world should not treat Ukraine geometry as the category.',
    ],
    competitorProfiles: [
      {
        name: 'Deep State Map',
        paragraphs: [
          'Deep State Map is free and ad-supported. Analysts maintain frontline geometry for the Ukraine theatre by hand. There is no REST API cell and no MCP cell we can verify. The archive is a Ukraine archive. The product is the line on the map, not a multi-domain index. Cadence is manual: the line moves when an analyst draws it, not when a scraper ticks.',
          'Who should pick it: anyone whose question is where the front is in Ukraine today at a granularity a global dashboard will not match. Who should pick something else: desks that need global conflict plus maritime, aviation, and markets, or that need a published API. Those are different jobs that happen to share a war.',
          'The honest dual-tab desk is common. Keep Deep State Map for the line. Add a global canvas when the whiteboard has more than one theatre. This page exists because the search query uses Deep State Map\'s name even when the new job is the rest of the world. Answering that query by claiming better Ukraine geometry would be the wrong win.',
        ],
        pros: [
          'Analyst-maintained unit-level Ukraine frontline geometry with a free, no-signup public canvas.',
          'Dedicated historical Ukraine frontline archive.',
        ],
        cons: [
          'Single-theatre scope (Ukraine only); manual updates; no verified public REST API or MCP server; ad-supported free view.',
        ],
        bestFor: 'Analysts and observers specifically tracking unit-level territorial changes on the Ukraine front.',
        skipIf: 'You monitor global theatres (Middle East, Indo-Pacific, shipping chokepoints) or need an API and multi-domain market/aviation layers.',
      },
    ],
    workflowGrid: [
      ['Granular Ukraine frontline geometry', 'Deep State Map', 'Analyst-drawn unit-level territorial boundaries for the Ukraine theatre', 'Liveuamap'],
      ['Global multi-theatre and multi-domain monitoring', 'World Monitor', `Free no-signup canvas across ${PROVIDER_COUNT} active providers covering conflict, AIS, aviation and markets`, 'Deep State Map (Ukraine only)'],
      ['Programmatic REST API and MCP access', 'World Monitor API Starter', '1,000 req/day at $99.99/mo plus MCP from Pro ($39.99/mo); Deep State Map has no verified API', 'None (Deep State Map unverified)'],
    ],
    evaluationHeading: 'What to look for in a Deep State Map alternative',
    evaluationProse: [
      'If the requirement is Ukraine frontline geometry, score analyst maintenance, update honesty (manual versus automated), and whether the product is actually a theatre map. Most "alternatives" fail that test because they are worldwide canvases. Worldwide is not a superset of theatre granularity; it is a different resolution.',
      'If the requirement is global coverage, score domains, signup, API, and whether Ukraine is one theatre among many rather than the whole product. Then stop trying to make the global canvas win a geometry fight. Concede the line. Win the rest of the world.',
      'Price is the easy cell here — both products have a free canvas — so it should not decide the bake-off. Resolution and scope should. An alternative that only undercuts Deep State Map on ads or branding is not an alternative; it is a reskin that still loses the line.',
    ],
    evaluationCriteria: [
      ['Distinguish theatre geometry from global fusion', 'Deep State Map wins unit-level Ukraine frontline detail; World Monitor wins multi-theatre, multi-domain situational awareness.'],
      ['Check programmatic API needs', 'If your workflow requires automated REST or MCP queries, only World Monitor publishes documented API and MCP tiers.'],
      ['Inspect update method', 'Deep State Map updates manually via analysts; World Monitor combines source-dependent live, 15-minute GDELT, and monthly UCDP updates.'],
      ['Consider running both side by side', 'Both canvases are free without signup, so keeping Deep State Map for Ukraine geometry beside World Monitor for global context costs $0.'],
    ],
    switchHeading: 'Why teams look for a Deep State Map alternative',
    switchProse: [
      'Usually they outgrew the theatre. A desk that started on Ukraine now has to watch the Red Sea, Taiwan, and a cable cut in the same hour. Deep State Map will not become that desk. The search query keeps the old name because that is the map they trust, even when the new job is global.',
      'Sometimes they need an API or a map without ads. Deep State Map does not publish a REST quota. World Monitor does. That is a real switch trigger, and it still does not make World Monitor better at Ukraine geometry. Hold both thoughts or you will buy the wrong product.',
    ],
    methodologyProse: methodology(
      'Deep State Map is scored from its public map product: free, ad-supported, Ukraine theatre, manual analyst updates. No public API was found.',
    ),
    usageHeading: 'How to use this Deep State Map comparison',
    usageProse: [
      'If your standing question is "where is the front in Ukraine," keep Deep State Map and ignore the rest of this URL. Global coverage will not make the line more precise. If your standing question is "what else in the world moved," open World Monitor and keep Deep State Map in a second window. If you need an API, only one of these products publishes one. Those three questions are the whole decision; brand preference is not a fourth.',
      'Do not evaluate this as a Ukraine-versus-Ukraine fight. World Monitor will lose it, as the concession says. Evaluate it as theatre-versus-planet. The search query uses Deep State Map\'s name because that is the map people trust. The comparison uses that name to route you to the right resolution, including back to the incumbent. Ads versus no-ads is a real but secondary cell; both canvases are free, so resolution still decides.',
    ],
    whyWeWinBody: [
      'World Monitor wins global multi-domain coverage: every theatre plus maritime, aviation, market, and infrastructure context, with a free canvas and a published API. That is the product you open when Ukraine is not the only line on the whiteboard, including theatres and domains Deep State Map does not draw.',
      'Deep State Map still wins Ukraine frontline granularity. If that is the question, this page\'s job is to send you back. If the question is the rest of the world, it is to stop you from using a theatre map as a global OS.',
    ],
    extraFaqs: [
      ['Does Deep State Map cover theatres besides Ukraine?', 'No. It is a Ukraine frontline product. World Monitor covers Ukraine as one theatre among many, plus other domains.'],
      ['Does World Monitor have better Ukraine frontline detail?', 'No. Deep State Map does. The concession is explicit.'],
      ['Does Deep State Map have an API?', 'Not that we can verify from public pages. World Monitor API Starter is $99.99/month for 1,000 requests/day.'],
      ['Can I use both?', 'Yes. Theatre geometry plus a global fused watch is a normal desk. This comparison does not require a breakup.'],
      ['Does World Monitor cover Ukraine at all?', 'Yes, as one theatre in a global conflict layer, not as an analyst-maintained frontline product.'],
      ['Why compare them if the jobs differ?', 'Because the search query exists. A comparison that refuses the query is useless; a comparison that pretends the jobs are the same is dishonest.'],
    ],
  },

  'mcp-servers-for-geopolitical-data': {
    headingProse: [
      'Most "MCP servers for geopolitical data" are self-hosted wrappers around free upstreams. World Monitor is the hosted multi-domain option: entitlements, quotas, OAuth, a published server-card, and an agent-skills index. Tool count is not our axis. Satellite MCP\'s 171 tools and world-intel-mcp\'s 120 tools beat us on that row, and the concession list says so before the rest of the page argues hosted access.',
    ],
    competitorProfiles: [
      {
        name: 'world-intel-mcp',
        paragraphs: [
          'world-intel-mcp is a MIT-licensed, self-hosted MCP surface over GDELT-derived events. It is free to clone. You run it, patch it, and absorb upstream rate limits. The win is a broad tool surface — on the order of 120 tools in public materials — and a license you can fork.',
          'Pick it when you want to own the process and you are already in the GDELT universe. Pick a hosted server when you want OAuth, quotas, and someone else to keep the lights on.',
        ],
        pros: [
          'MIT-licensed, free to clone, and exposes a broad self-hosted surface (~120 tools) over GDELT-derived events.',
        ],
        cons: [
          'Requires self-hosting and maintenance; inherits GDELT 15-minute batch limits without hosted OAuth or multi-domain AIS/market feeds.',
        ],
        bestFor: 'Developers who want a free, forkable MIT MCP wrapper specifically over GDELT events.',
        skipIf: 'You want managed OAuth, published rate-limit quotas, and curated non-GDELT feeds.',
      },
      {
        name: 'Satellite MCP',
        paragraphs: [
          'Satellite MCP is the tool-count winner: on the order of 171 tools for imagery and passes, open source, self-hosted, cadence tied to pass schedules. It is not a multi-domain geopolitical server. It is a satellite workstation that speaks MCP.',
          'Pick it for satellite-only agent workflows. Do not pick it as a hosted conflict-plus-AIS server; that is a different machine.',
        ],
        pros: [
          'Largest tool-count breadth (~171 tools) for satellite imagery and pass workflows; open-source and self-hostable.',
        ],
        cons: [
          'Satellite-focused only; requires self-hosting with no hosted OAuth or multi-domain conflict/shipping/market feeds.',
        ],
        bestFor: 'Remote-sensing and satellite-imagery agent pipelines run on self-managed infrastructure.',
        skipIf: 'You need hosted multi-domain geopolitical, maritime, and financial intelligence.',
      },
      {
        name: 'OSINT MCP',
        paragraphs: [
          'OSINT MCP exposes a wide OSINT tool surface (on the order of 64 tools) for self-hosters. Upstream dependent, open source, not a governed multi-domain data plane. The win is breadth of tools outside World Monitor\'s scope.',
          'Pick it to give an agent a grab-bag of OSINT utilities. Pick World Monitor to give an agent one authenticated path into live scored feeds.',
        ],
        pros: [
          'Open-source collection of ~64 self-hosted OSINT utilities across diverse upstream lookups.',
        ],
        cons: [
          'Self-hosted only; lacks governed quotas, OAuth entitlements, and unified cross-domain scoring.',
        ],
        bestFor: 'Individual researchers running local OSINT utility scripts inside an MCP client.',
        skipIf: 'Your team needs a hosted, OAuth-protected server with documented SLAs/quotas and attributed risk indices.',
      },
      {
        name: 'war-dashboard-data',
        paragraphs: [
          'A GDELT-based war dashboard you host, with MCP packaging in the same family as the firehose wrappers. Cadence follows GDELT\'s 15-minute batches. It is a conflict-event surface, not a fusion layer.',
          'Pick it to self-host a GDELT war view. It will not give you entitlements, OAuth, or maritime and aviation in the same governed session.',
        ],
        pros: [
          'Open-source self-hosted GDELT war view with basic MCP packaging.',
        ],
        cons: [
          'Single-domain GDELT scope on 15-minute batches with self-managed hosting and no OAuth.',
        ],
        bestFor: 'Hobbyists and builders self-hosting a GDELT conflict viewer.',
        skipIf: 'You need maritime AIS, aviation, markets, or hosted multi-user entitlements.',
      },
      {
        name: 'GDELT MCP (community)',
        paragraphs: [
          'Community MCP implementations on top of the GDELT Project. The upstream is the 15-minute global news firehose and the 1979 archive. The MCP is not a GDELT-hosted product with a published enterprise SLA; it is community plumbing, labelled that way in the matrix.',
          'Pick it for raw volume in an agent loop. Pick World Monitor for scored multi-domain access with a server-card you can point an agent at.',
        ],
        pros: [
          'Connects agents directly to GDELT raw global news batches and its 1979 archive.',
        ],
        cons: [
          'Community-maintained plumbing rather than an official hosted GDELT service; no multi-domain telemetry.',
        ],
        bestFor: 'Agents querying raw historical news volume from the GDELT archive.',
        skipIf: 'You need pre-scored indices, OAuth entitlements, or live shipping and aviation feeds.',
      },
      {
        name: 'Off-Nadir Delta',
        paragraphs: [
          'A hosted event intelligence service from Off-Nadir Lab. It turns news reporting and open data into geolocated events, and each event records whether a satellite could have observed it, using Sentinel-1, Sentinel-2, NISAR and VIIRS. The MCP server is hosted, authenticates with OAuth 2.1 or an API key, and is on every plan, Free included, with calls paid from a token balance. The service is proprietary; its MCP client and Python SDK on GitHub are Apache-2.0 and forward calls to the hosted server.',
          'Pick it when an agent needs event-to-satellite evidence at a published price: free for personal use, $59/month for commercial use. You cannot self-host it.',
        ],
        pros: [
          'Hosted MCP server with OAuth 2.1/API key on all plans including Free (200 tokens/mo, non-commercial), linking events to satellite observability.',
          'Publishes transparent self-serve pricing ($19/mo Starter; $59/mo Pro commercial) and Apache-2.0 client/SDK.',
        ],
        cons: [
          'Proprietary hosted service (cannot self-host the backend); commercial use requires Pro ($59/mo); narrower scope than full market/AIS/aviation dashboards.',
        ],
        bestFor: 'AI agents needing satellite-observability metadata attached to geolocated events.',
        skipIf: 'You need open-source server code, live maritime/aviation/financial markets, or AGPL-3.0 self-hosting.',
      },
      {
        name: 'IMF PortWatch MCP',
        paragraphs: [
          'PortWatch is the free, authoritative chokepoint transit source (28 ports and chokepoints, IMF and Oxford). Community MCP implementations exist. The data is the win; hosting is still your problem unless you only consume the public API.',
          'Pick PortWatch MCP for transit counts. Pick World Monitor when those counts have to sit next to conflict, aviation, and markets in one authenticated agent session.',
        ],
        pros: [
          'Exposes authoritative free IMF and Oxford transit data across 28 ports and chokepoints.',
        ],
        cons: [
          'Community MCP wrappers must be self-hosted; covers maritime transit only without conflict, cyber, or market layers.',
        ],
        bestFor: 'Agents analyzing authoritative historical port and strait transit counts.',
        skipIf: 'You want a hosted OAuth MCP endpoint or multi-domain geopolitical and market correlation.',
      },
    ],
    workflowGrid: [
      ['Hosted OAuth MCP across conflict, shipping, flights, markets and cyber', 'World Monitor MCP', 'Free account gets 5 cached calls/day; Pro ($39.99/mo) adds paid tools with server-card & JMESPath; Travel Risk Assessment requires Pro Business, API Business or Enterprise', 'Off-Nadir Delta'],
      ['Hosted event-to-satellite observability MCP', 'Off-Nadir Delta', 'OAuth 2.1 hosted MCP on all plans ($0 personal, $59/mo commercial) with Sentinel/NISAR checks', 'Satellite MCP'],
      ['Self-hosted satellite pass and imagery tools (171 tools)', 'Satellite MCP', 'Largest open-source tool surface for orbital passes and imagery', 'World Monitor Orbital Watch'],
      ['Self-hosted MIT GDELT event MCP (120 tools)', 'world-intel-mcp', 'Free forkable local MCP over GDELT-derived events', 'GDELT MCP (community)'],
    ],
    evaluationHeading: 'What to look for in a geopolitical MCP server',
    evaluationProse: [
      'Separate hosted from self-hosted before you count tools. A 171-tool process you have to patch is not the same product as a smaller hosted surface with OAuth, quotas, and a server-card. If your team cannot run Node on a box, tool count is a vanity metric.',
      'Score auth (OAuth versus a local stdio process), entitlements, documented quotas, whether the server-card is published, whether skills are indexed, and whether the upstream is one firehose or many attributed providers. Then score license and who files the bug when the wrapper breaks.',
      'Demand an honest Unverified cell. Most third-party geopolitical MCP mentions are community wrappers. Labelling them "Yes" without "community" or "self-hosted" is how this category lies. World Monitor\'s cell is hosted with entitlements. The others on this page are self-hosted or community except where noted.',
      'Skills and server-cards are not decoration. An agent that cannot discover the server will not use it. World Monitor publishes a server-card and an agent-skills index so discovery is a document, not a Slack message. Self-hosted packs publish READMEs, which is a different discovery path and a valid one if your team reads READMEs. Choose the discovery path you will actually maintain. A tool surface nobody can find is a 171-tool graveyard.',
    ],
    evaluationCriteria: [
      ['Distinguish hosted OAuth from local stdio wrappers', 'Hosted servers (World Monitor, Off-Nadir Delta) provide OAuth, rate-limit quotas, and uptime; self-hosted wrappers require your own runtime and error handling.'],
      ['Check discovery metadata', 'Look for a published /.well-known/mcp/server-card.json and agent-skills index so clients auto-configure reliably.'],
      ['Evaluate payload efficiency (JMESPath)', 'World Monitor supports JMESPath projection on tool calls so agents fetch only needed fields and save context tokens.'],
      ['Match upstream coverage to the task', 'Pick Satellite MCP for imagery passes, PortWatch for 28-port counts, or World Monitor when agents correlate conflict, maritime, aviation, and markets together.'],
    ],
    switchHeading: 'Why teams look for a hosted geopolitical MCP server',
    switchProse: [
      'Agents showed up at work. A pile of stdio wrappers that each talk to one free API is fine for a weekend. It is not fine for a desk that needs one OAuth login, a quota, and a server-card an agent can discover. The search starts as "MCP servers for geopolitical data" because that is the protocol, not because the team wants 171 satellite tools.',
      'The second trigger is operations. Someone has to patch the GDELT wrapper when the schema moves. Hosted access moves that job to a vendor with a catalog price. You pay $39.99/month at Pro and you lose the 171-tool row. That trade is the whole page.',
    ],
    methodologyProse: methodology(
      'Tool counts for Satellite MCP, world-intel-mcp, and OSINT MCP are the public figures used in this family\'s concessions. MCP cells are Yes (hosted), Yes (self-hosted), Yes (community implementation), or Unverified — never an unqualified Yes for a wrapper we did not verify.',
    ),
    usageHeading: 'How to use this MCP comparison',
    usageProse: [
      'Inventory the agents first. If the agent needs satellite passes and imagery tools, Satellite MCP is the row and World Monitor is a sidecar. If it needs a GDELT firehose on a box you control, world-intel-mcp or war-dashboard-data is the row. If it needs chokepoint transits with IMF authority, PortWatch is the row. If it needs one OAuth login into scored conflict, maritime, aviation, and market feeds, World Monitor MCP is the row. Tool count is how you lose this bake-off: you will pick 171 tools and still not have entitlements.',
      'Write the operations question into the RFP: who patches the wrapper when upstream schema moves. Self-hosted packs answer "we do." Hosted Pro answers "the vendor does, for $39.99/month." Both answers are legitimate. Mixing them up is how a demo full of tools becomes an unowned process in production. Keep Unverified cells unverified until a public server-card exists; do not let a README screenshot count as a hosted product.',
      'Auth is the other split. A local stdio process with a personal API key is not OAuth with entitlements. Agents that will be shared across a team need the second. Agents that live on one laptop can use the first. World Monitor MCP is built for the shared case. Satellite MCP and OSINT MCP are built for the laptop-and-fork case. GDELT community MCP is built for the firehose case. If your proof-of-concept used stdio, do not assume production can keep that shape once two more people join the desk.',
    ],
    whyWeWinBody: [
      'World Monitor is the hosted multi-domain geopolitical MCP: entitlements, quotas, OAuth, a published server-card, and an agent-skills index over live multi-domain data. Agents authenticate once. You do not run the process. That is the cell self-hosted packs are not selling.',
      'They still win tool count and the ability to fork for free. If your requirement is 171 satellite tools on a box you control, take Satellite MCP. If your requirement is governed multi-domain access, take the hosted server and stop scoring this as a hammer-versus-hammer fight.',
      'The hosted cell also includes a documented quota. Self-hosted packs inherit whatever the upstream API will tolerate today, which is not a quota you can put in a contract. Agents that retry aggressively will discover that difference in production. Pro at $39.99/month is the price of not discovering it that way, plus OAuth and the server-card. It is not the price of 171 tools, and this page will not sell it as that. If you need both, run the satellite pack locally and authenticate the multi-domain session against the hosted server.',
    ],
    extraFaqs: [
      ['Is World Monitor MCP free?', 'Partially. get_sources needs no account, and a free World Monitor account can call the cached-data MCP tools up to 5 times a day. The remaining tools require a paid plan starting at Pro ($39.99/month, 50 units/day). The dashboard is free; self-hosted packs are free as software and cost you operations.'],
      ['Why concede 171 tools?', 'Because it is true. Satellite MCP\'s tool-count breadth is a real win for satellite-only workflows. We do not compete on that row.'],
      ['Does World Monitor wrap GDELT only?', `No. It curates ${PROVIDER_COUNT} attributed providers across domains. GDELT-derived signals are in the mix, not the whole mix.`],
      ['Can I point Claude or another agent at World Monitor MCP?', 'Yes. That is what a published server-card and OAuth are for. Confirm current auth docs at /mcp; this page is the comparison, not the live protocol spec.'],
      ['Is a community GDELT MCP official?', 'No. It is labelled community implementation. The GDELT Project is the upstream data; the MCP is plumbing.'],
      ['Should I self-host and also buy Pro?', 'You can. Self-host the satellite or OSINT packs you need, and use World Monitor MCP for the governed multi-domain session. The page is a comparison, not a monopoly.'],
      ['What does "Unverified" mean in the MCP column?', 'We could not cite a public MCP server or community implementation on the check date. It is not a "No." It is a refusal to guess.'],
    ],
  },

  'chokepoint-monitoring-tools': {
    headingProse: [
      'IMF PortWatch is the first result for this query, and it should be. It is free, it covers 28 ports and chokepoints, it offers bulk download, and it is backed by IMF and Oxford. World Monitor covers ' + CHOKEPOINT_COUNT + ' chokepoints and wins only if you need those transits fused with conflict, aviation, markets, and climate. Hiding PortWatch is not survivable, so the concession leads.',
      'Vessel platforms in the same search — MarineTraffic, Kpler, Windward, Lloyd\'s List Intelligence — answer "where is the ship" and "what is the cargo risk," not "what is the strait total." They belong on this list so a procurement team does not think AIS is a PortWatch substitute. straits.live is the simple public window. SENTINEL GIP is a priced infrastructure monitor that still has to earn PortWatch\'s citation. Read the profiles as a stack, not as a single-winner podium.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          'World Monitor monitors ' + CHOKEPOINT_COUNT + ' strategic maritime chokepoints — including the Strait of Hormuz, Suez, Bab el-Mandeb, Panama, and Malacca — on a free, no-signup live map. Instead of relying solely on IMF PortWatch\'s delayed weekly publication cycle or requiring an enterprise vessel-tracking contract, it combines rolling 24-hour AISStream vessel crossings, NGA navigational warnings, and 6-hour IMF PortWatch history alongside live conflict, aviation, subsea cable, and commodity market layers across ' + PROVIDER_COUNT + ' active providers.',
          'Programmatic access is self-serve with published pricing: 5 cached-data MCP calls/day on a free account, Pro at $39.99/month (50 MCP calls/day, digests, and Slack/Telegram/webhook alerts), Pro Business at $49.99/month (commercial license and exports), API Starter at $99.99/month (1,000 requests/day plus chokepoint.disruption webhooks), and API Business at $299.99/month (10,000 requests/day and R1–R3 redistribution).',
        ],
        pros: [
          `Free, no-signup live chokepoint disruption monitor across ${CHOKEPOINT_COUNT} strategic passages fusing rolling 24-hour AISStream crossings, NGA warnings, PortWatch history, conflict, aviation, and markets.`,
          'Transparent self-serve programmatic path (5 free cached MCP calls/day, API Starter $99.99/mo, API Business $299.99/mo) with AGPL-3.0 open-source code.',
        ],
        cons: [
          `Covers ${CHOKEPOINT_COUNT} named chokepoints rather than IMF PortWatch's 28 ports and chokepoints with bulk historical downloads.`,
          'Focused on strait-level disruption and cross-domain context rather than vessel-level fleet history or dark-ship compliance scoring.',
        ],
        bestFor: 'Analysts, operators, and developers who need to check whether a strategic chokepoint is open right now — with live AIS crossings, navigational warnings, and geopolitical context — without paying for enterprise ship-tracking APIs.',
        skipIf: 'You need bulk historical transit downloads across 28 ports (choose IMF PortWatch) or vessel-level behavioral compliance analytics (choose MarineTraffic, Kpler, or Windward).',
      },
      {
        name: 'IMF PortWatch',
        paragraphs: [
          'PortWatch publishes chokepoint and port transit indicators with an API, community MCP implementations, and bulk download in multiple formats. Coverage is 28 ports and chokepoints. The authority cell is the point: IMF plus Oxford, open data, zero cost. Event-triggered updates, not a fused world picture.',
          'Pick PortWatch when the question is "how many transits." It wins that question against everyone on this page, including us. Pick World Monitor when the next sentence is "and what else moved." The API and bulk-download cells are PortWatch wins as well; we do not relabel fusion as a download format.',
        ],
        pros: [
          'Free, open data backed by IMF and Oxford covering 28 ports and chokepoints with API access and multi-format bulk downloads.',
        ],
        cons: [
          'Event-triggered transit counts only; does not fuse live conflict, aviation, market spreads, or subsea cables.',
        ],
        bestFor: 'Researchers and analysts needing authoritative historical and bulk-downloadable port/chokepoint transit time series.',
        skipIf: 'You need real-time AIS disruption alerts alongside conflict, airspace, and commodity market signals.',
      },
      {
        name: 'MarineTraffic',
        paragraphs: [
          'MarineTraffic is vessel-level AIS tracking, with a free tier and enterprise plans under Kpler. The product is ships, not chokepoint indices. Partial API on paid plans. MCP unverified.',
          'Pick it to follow a vessel. Do not pick it as a chokepoint fusion layer; you will rebuild PortWatch and still lack conflict and aviation context.',
        ],
        pros: [
          'Deep vessel-level AIS tracking with a free entry tier and global fleet lookup.',
        ],
        cons: [
          'Ship-focused rather than a cross-domain chokepoint risk index; API access is paid/partial and MCP support is unverified.',
        ],
        bestFor: 'Tracking individual vessels, port calls, and fleet movements.',
        skipIf: 'You need chokepoint disruption scoring combined with conflict, aviation, and macro markets.',
      },
      {
        name: 'Kpler',
        paragraphs: [
          'Kpler sells cargo and commodity flow analytics on an enterprise-negotiated contract. Near-real-time, proprietary plus AIS. No list price we can cite.',
          'Pick Kpler for commercial flow analytics. It is not a free chokepoint watch and not a multi-domain intelligence canvas.',
        ],
        pros: [
          'Commercial-grade cargo and commodity flow analytics combining proprietary intelligence with AIS.',
        ],
        cons: [
          'Enterprise-negotiated undisclosed pricing with no free public canvas.',
        ],
        bestFor: 'Commercial commodity trading desks modeling physical cargo flows.',
        skipIf: 'You want a free or transparent self-serve chokepoint + geopolitical monitor.',
      },
      {
        name: "Lloyd's List Intelligence",
        paragraphs: [
          "Lloyd's List Intelligence is editorial maritime risk plus AIS, sold as enterprise. The archive and the byline are the win. List pricing is undisclosed.",
          'Pick it for editorial maritime risk. Pick PortWatch for open transit counts. Pick World Monitor for fusion across domains.',
        ],
        pros: [
          'Authoritative editorial maritime risk analysis paired with AIS intelligence and historical archive.',
        ],
        cons: [
          'Undisclosed enterprise pricing and maritime-only scope.',
        ],
        bestFor: 'Maritime insurers, legal teams, and shipping enterprises needing editorial risk intelligence.',
        skipIf: 'You need open-source code, self-serve pricing, or cross-domain aviation and macro panels.',
      },
      {
        name: 'Windward',
        paragraphs: [
          'Windward applies AI to AIS for vessel behavioral analytics — dark activity, spoofing, risk scores on ships. Enterprise-negotiated. Not a chokepoint index and not a conflict-fusion map.',
          'Pick Windward for behavioral vessel risk. It wins that cell; it does not win "what happened to the strait plus the airspace."',
        ],
        pros: [
          'AI behavioral analytics over AIS detecting dark ships, spoofing, and vessel-level compliance risk.',
        ],
        cons: [
          'Enterprise-negotiated undisclosed pricing; focused on vessel behavior rather than multi-domain geopolitical fusion.',
        ],
        bestFor: 'Maritime compliance, sanctions screening, and vessel behavioral risk teams.',
        skipIf: 'You need a self-serve chokepoint dashboard fused with conflict, markets, and cables.',
      },
      {
        name: 'SENTINEL GIP',
        paragraphs: [
          'SENTINEL GIP publishes a price (from $29.99/month) for global infrastructure protection monitoring. MCP unverified. Public evidence for chokepoint methodology is thinner than PortWatch, so this page does not treat it as an IMF substitute.',
          'Pick it if you already evaluated the product. Demand the same cells PortWatch fills for free before you pay.',
        ],
        pros: [
          'Published entry pricing (from $29.99/month) for infrastructure protection monitoring.',
        ],
        cons: [
          'Public chokepoint methodology is thinner than IMF PortWatch; MCP status is unverified.',
        ],
        bestFor: 'Teams specifically evaluating SENTINEL GIP infrastructure workflows after testing free tools.',
        skipIf: 'You want free authoritative IMF transit series (PortWatch) or open-source multi-domain monitoring (World Monitor).',
      },
      {
        name: 'straits.live',
        paragraphs: [
          'straits.live is a free, no-signup strait transit watcher on AIS. Simple on purpose. No API we can verify. It is a window, not a platform.',
          'Pick it for a lightweight public strait view. It will not fuse conflict or aviation, and it will not give you PortWatch\'s bulk download.',
        ],
        pros: [
          'Free, zero-signup AIS strait transit viewer.',
        ],
        cons: [
          'No verified API, no bulk downloads, and no conflict, aviation, or market correlation.',
        ],
        bestFor: 'Quick browser-only checks of live strait traffic.',
        skipIf: 'You need programmatic APIs, historical bulk data, or multi-domain risk alerts.',
      },
    ],
    workflowGrid: [
      ['Authoritative transit counts & bulk CSV/API downloads (28 chokepoints)', 'IMF PortWatch', 'Free IMF + Oxford open data with multi-format downloads and API', 'World Monitor'],
      [`Cross-domain chokepoints (${CHOKEPOINT_COUNT} straits) + conflict + aviation + markets`, 'World Monitor', 'Free no-signup map fusing AIS, PortWatch history, NGA warnings, conflict, and markets', 'IMF PortWatch'],
      ['Individual vessel tracking and fleet lookup', 'MarineTraffic', 'Deep vessel-level AIS directory with free tier', 'Windward'],
      ['Dark-ship and AIS spoofing behavioral risk', 'Windward', 'Enterprise AI behavioral analytics on ship tracks', "Lloyd's List Intelligence"],
    ],
    evaluationHeading: 'What to look for in a chokepoint monitoring tool',
    evaluationProse: [
      'Split counts from context. Transit counts are a time series with an authority and a download button. Context is what else in the world moved when the count broke. PortWatch is the counts product. World Monitor is the context product. Vessel platforms (MarineTraffic, Kpler, Windward, Lloyd\'s) are a third job: the ship, not the strait index.',
      'Score coverage (how many chokepoints, named), cost, bulk download, API, whether AIS is vessel-level or aggregated, and whether conflict, aviation, and markets sit on the same canvas. Then score who stands behind the number. IMF plus Oxford is a citation. A startup dashboard is a dashboard. Both can be useful; they are not equal evidence.',
      'If a vendor will not publish a price, mark it undisclosed. If a vendor has fewer named chokepoints than PortWatch, say so — we do, ' + CHOKEPOINT_COUNT + ' versus 28. A chokepoint tool that cannot survive that sentence should not be in the category.',
      'Name the chokepoints. A coverage number without names is a press release. World Monitor\'s count is the committed registry used elsewhere on this site. PortWatch names ports and chokepoints in public data products. If a vendor says "global infrastructure" without a list you can audit, treat the coverage cell as unverified even if the marketing site is confident. Fusion without a named set is not fusion; it is a vibe.',
    ],
    evaluationCriteria: [
      ['Separate strait counts from vessel tracking and context', 'Use IMF PortWatch for 28-port counts, MarineTraffic/Windward for ship behavior, and World Monitor for cross-domain context.'],
      ['Audit named chokepoint coverage', `Check the actual list of covered passages (IMF PortWatch names 28; World Monitor names ${CHOKEPOINT_COUNT} in its shared registry).`],
      ['Verify data freshness and fallback rules', 'World Monitor combines 6-hour PortWatch refreshes, rolling 24-hour AISStream crossings, and NGA navigational warnings on a 5-minute status cache.'],
      ['Check API and export terms', 'Confirm whether OpenSky or AIS terms restrict customer redistribution in your downstream product.'],
    ],
    switchHeading: 'Why teams look past PortWatch',
    switchProse: [
      'They do not, at first. PortWatch is free and authoritative. The search for alternatives starts when a transit count is not enough: a cable cut, an airspace closure, a freight spike, and a conflict pin have to be read together. PortWatch will not become that canvas. That is not a knock. It is the product boundary.',
      'The other trigger is vessel-level work. Analysts who need a ship, not a strait total, leave PortWatch for MarineTraffic, Kpler, or Windward. That is a different fork than World Monitor. This page keeps both forks visible so "chokepoint tools" does not collapse into a single winner.',
    ],
    methodologyProse: methodology(
      `World Monitor chokepoint coverage is the committed registry (${CHOKEPOINT_COUNT} chokepoints), not a marketing round-up. PortWatch's 28 coverage figure is from its public product. Enterprise maritime vendors without list prices stay undisclosed.`,
    ),
    usageHeading: 'How to use this chokepoint tools list',
    usageProse: [
      'Use PortWatch for transit-count history: it is free, it is authoritative, and it wins the count cell. Then ask whether counts are the whole question. If yes, stop. If you need to see what changed at a strait as it happens, or the next sentence in the incident is about airspace, cables, conflict, or freight, add World Monitor. If the next sentence is about a specific vessel, add MarineTraffic or Windward. If it is about cargo flows as a commercial product, add Kpler. If it is about editorial maritime risk, add Lloyd\'s List Intelligence.',
      'Do not let a fusion demo talk you out of PortWatch\'s bulk download. Do not let a vessel platform talk you out of a strait index. Chokepoint monitoring is three jobs that share a waterway: the count, the ship, and the rest of the world. This page lists vendors for all three so you can stack them instead of declaring a false winner. Our coverage number is ' + CHOKEPOINT_COUNT + ' because that is the registry, not because a larger number would look better next to 28.',
      'Enterprise maritime vendors without list prices — Kpler, Lloyd\'s List Intelligence, Windward — belong in a negotiated bake-off, not in a "which free tool" argument. SENTINEL GIP does publish a floor price, which is useful, but it does not inherit PortWatch\'s IMF plus Oxford citation. straits.live is the simple public window. Stack, do not average. A desk that buys fusion and skips counts, or buys AIS and skips the strait index, will rebuild the missing layer under incident pressure.',
    ],
    whyWeWinBody: [
      'World Monitor fuses ' + CHOKEPOINT_COUNT + ' named chokepoints with conflict events, aviation disruption, market moves, and climate hazards. A slowdown can be read next to the cable cut, the airspace closure, and the freight spike. PortWatch will give you the transit count. We give you the rest of the hour.',
      'We still lose coverage (28 versus ' + CHOKEPOINT_COUNT + '), bulk download formats, and IMF plus Oxford authority. Those losses are the first thing on the page because a fusion story that hides PortWatch is not survivable. Use PortWatch for counts. Add World Monitor when counts are not the whole question.',
      'Fusion here means a named chokepoint next to conflict, aviation, market, and climate layers on one canvas, not a promise that we re-derived PortWatch\'s transit model. We do not out-IMF the IMF. We put the strait in the same view as the rest of the incident. That is a narrower claim than "best chokepoint tool," and it is the only claim that survives the 28-versus-' + CHOKEPOINT_COUNT + ' sentence. Download PortWatch\'s bulk files for the time series; keep this canvas for the hour the series breaks.',
    ],
    extraFaqs: [
      ['Why does World Monitor have fewer chokepoints than PortWatch?', `Because the committed registry has ${CHOKEPOINT_COUNT} named chokepoints and PortWatch publishes 28. This page concedes the coverage cell instead of inflating our count.`],
      ['Does World Monitor replace PortWatch bulk download?', 'No. PortWatch wins bulk download formats and IMF plus Oxford authority. World Monitor is the fused canvas next to those counts.'],
      ['Does World Monitor replace MarineTraffic?', 'No. MarineTraffic is vessel-level tracking. World Monitor is fused chokepoint awareness plus other domains, not a full AIS fleet platform.'],
      ['Can I use PortWatch data with World Monitor?', 'Yes in the analytical sense: PortWatch for counts, World Monitor for fusion. This page does not claim a bulk-import productized integration; it claims a desk that can read both.'],
      ['Which tool is best for commodity flows?', 'Kpler, for commercial cargo-flow analytics. World Monitor will show market context next to a chokepoint, not a Kpler-style flow model.'],
      ['Does straits.live have an API?', 'Not that we can verify. World Monitor API Starter is $99.99/month for 1,000 requests/day; PortWatch also publishes an API.'],
      ['How can I check if a shipping chokepoint is open without paying for an enterprise AIS API?', `Open World Monitor free with no signup to inspect live disruption scores, rolling 24-hour AISStream crossings, NGA navigational warnings, and 6-hour IMF PortWatch history across ${CHOKEPOINT_COUNT} strategic passages. For programmatic access, World Monitor offers 5 free cached MCP calls/day or API Starter ($99.99/month, 1,000 requests/day). Pair it with IMF PortWatch for free bulk historical transit series across 28 chokepoints.`],
      ['Why is Windward on a chokepoint page?', 'Because vessel-behavior platforms show up in the same procurement. They win a different cell (behavioral AIS). Listing them prevents a false "all of these count transits" ranking.'],
    ],
  },

  'free-geopolitical-risk-dashboards': {
    headingProse: [
      'Free is not a price. It is a stack of walls: signup, trial clocks, client-only portals, and a Pro tier that starts at $1.99 on The World Now. This page keeps the word for canvases you can open without an account. World Monitor and Sentinel (Axonia) clear that bar. OrreryX publishes Free plus Analyst at $14.99/month and Command at $34.99/month. BlackRock GRD is client-only. ICG CrisisWatch is free as a monthly brief, not as a live map.',
      'ConflictZone.io is the other genuine no-signup conflict canvas. Sentinel (Axonia) publishes a free globe and no Pro price. Deep State Map is free for Ukraine geometry. Putting all of them under one H1 is only honest if the profiles keep the jobs apart. This page would be shorter if we omitted the paid and gated rows; it would also be easier for those rows to pose as free on someone else\'s list.',
    ],
    competitorProfiles: [
      {
        name: 'OrreryX',
        paragraphs: [
          'OrreryX publishes Free at $0, Analyst at $14.99/month and Command at $34.99/month. Analyst and Command are cheaper than World Monitor Pro, and that is conceded. Free is a delayed wire with simulated prices, not a no-signup live map.',
          'Pick OrreryX when you want the published Analyst or Command tier and you can create an account. Do not pick the Free tier as the no-signup canvas on this page. The published prices are the point.',
        ],
        pros: [
          'Published Free, Analyst ($14.99/month) and Command ($34.99/month) tiers for consultative geopolitical risk.',
        ],
        cons: [
          'Free tier is delayed and simulated; paid tiers need an account, and API/MCP support is unverified.',
        ],
        bestFor: 'Individual readers comparing Analyst at $14.99/month and Command at $34.99/month.',
        skipIf: 'You want a genuinely $0, no-signup live map or an API/MCP integration.',
      },
      {
        name: 'the-world-now.com',
        paragraphs: [
          'The World Now publishes a limited free account and Pro at $1.99/month ($19.90/year). Its developers page prices the API at $0, Builder at $9/month and Scale at $29/month. It is not a scored multi-domain index.',
          'Pick The World Now when a $1.99/month Pro tier is the job. Pick World Monitor when the public map has to stay $0 with no account. The prices are both published. The canvases are not the same product.',
        ],
        pros: [
          'The World Now Pro price is $1.99/month, or $19.90/year, on top of a limited free account.',
        ],
        cons: [
          'The free account is limited, and the map is not a multi-domain maritime, aviation, and market watch.',
        ],
        bestFor: 'Readers who want The World Now Pro at $1.99/month.',
        skipIf: 'You need a $0 no-signup multi-domain map. The World Now API is a separate published ladder.',
      },
      {
        name: 'Sentinel (Axonia)',
        paragraphs: [
          'Sentinel (Axonia) publishes a free globe with no sign-in. The page names a Pro tier for patterns and a digest, and it does not publish a Pro price. MCP is unverified.',
          'Pick it when the free globe is enough. Do not treat the unpublished Pro tier as a price you can compare.',
        ],
        pros: [
          'Free no-sign-in globe. Pro is named on the page and has no published price.',
        ],
        cons: [
          'Pro price is not published, and API and MCP support are unverified.',
        ],
        bestFor: 'Readers who want the free no-sign-in globe and can ignore an unpublished Pro tier.',
        skipIf: 'You need maritime, aviation, and market layers on the same map, or a published Pro price.',
      },
      {
        name: 'ConflictZone.io',
        paragraphs: [
          'Free conflict-event browsing, no signup, no verified API. A genuine free canvas in a narrow domain.',
          'Pick it for conflict headlines without an account. It will not cover maritime, aviation, or markets.',
        ],
        pros: [
          'Genuine $0, no-signup live conflict-event map.',
        ],
        cons: [
          'Conflict-only scope with no verified API, MCP, or shipping/aviation/market layers.',
        ],
        bestFor: 'Zero-signup conflict headline browsing.',
        skipIf: 'You need multi-domain infrastructure, markets, alerts, or APIs.',
      },
      {
        name: 'BlackRock GRD',
        paragraphs: [
          'Client-only, monthly or quarterly analyst updates. Not free, not a dashboard you can open from this page, included so "institutional free research" does not sneak onto the list unlabelled.',
          'If you are a client, use it. If you are googling free dashboards, it is not your row.',
        ],
        pros: [
          'Institutional macro and asset-allocation geopolitical research for BlackRock clients.',
        ],
        cons: [
          'Client-only gated portal on a monthly/quarterly cadence; not publicly free or a live map.',
        ],
        bestFor: 'Institutional asset-allocation teams that already hold BlackRock client access.',
        skipIf: 'You need public access or live daily situational awareness.',
      },
      {
        name: 'Deep State Map',
        paragraphs: [
          'Free, ad-supported, Ukraine theatre, analyst-maintained geometry. A genuine free canvas with a theatre limit.',
          'Pick it for Ukraine lines. It is free. It is not a global risk dashboard.',
        ],
        pros: [
          'Free, no-signup analyst-maintained frontline geometry for the Ukraine theatre.',
        ],
        cons: [
          'Covers Ukraine only; manual updates; no REST API or multi-domain risk layers.',
        ],
        bestFor: 'Tracking frontline territorial changes in Ukraine at no cost.',
        skipIf: 'You need global country risk, chokepoints, or programmatic APIs.',
      },
      {
        name: 'ICG CrisisWatch',
        paragraphs: [
          'Free monthly analyst briefs on 70+ conflicts, archive to 2003. Two decades of hand-written entries, no live map, no signup for the publications.',
          'Pick it as the strongest free analyst read on this list. Do not pick it as a real-time dashboard; the cadence is monthly on purpose.',
        ],
        pros: [
          'Free, un-gated monthly analyst early-warning briefs across 70+ conflicts with an archive back to 2003.',
        ],
        cons: [
          'Monthly publication cycle with no live map, real-time feeds, or API.',
        ],
        bestFor: 'Monthly country-risk tracking and two-decade conflict reading.',
        skipIf: 'You need live minute-level or daily operational awareness.',
      },
    ],
    workflowGrid: [
      ['Best $0 no-signup multi-domain live dashboard', 'World Monitor Free', 'Complete map across conflict, AIS, aviation, markets, cyber and climate with zero signup', 'Sentinel (Axonia)'],
      ['Best free long-form monthly analyst brief', 'ICG CrisisWatch', 'Hand-written monthly analysis across 70+ conflicts with archive to 2003', 'World Monitor'],
      ['Best free Ukraine frontline geometry map', 'Deep State Map', 'Analyst-maintained unit-level Ukraine lines without signup', 'ConflictZone.io'],
      ['Lowest published paid tier on this page', 'The World Now', 'Pro at $1.99/month ($19.90/year) on a limited free account', 'OrreryX Analyst ($14.99/mo)'],
    ],
    evaluationHeading: 'What to look for in a free geopolitical risk dashboard',
    evaluationProse: [
      'Define free as "no account, no card, no trial clock." Anything else is a paid product with a marketing adjective. Score the canvas first: can a stranger load it. Then score cadence, domains, and whether a paid upgrade exists as a catalog SKU rather than a surprise paywall.',
      'Watch for category laundering. Monthly briefs, theatre maps, and The World Now Pro at $1.99/month are useful. They are not the same thing as a free live dashboard. A comparison that dumps them in one column labelled Free is how search pages lie. This matrix keeps the price cell honest even when the H1 contains the word.',
      'Then score what you lose by not paying. Free canvases often lack APIs, exports, and SLAs. That is acceptable if the job is a human looking at a map. It is not acceptable if the job was programmatic access all along — in which case you were never shopping for free, you were shopping for a catalog.',
      'Cadence still applies when the price is zero. CrisisWatch is free and monthly. Deep State Map is free and manual. World Monitor is free and source-dependent, including live feeds. The World Now Pro is $1.99/month on a limited free account. Ranking all four as "free dashboards" without cadence is how a monthly brief wins a live-map query on price and loses the user in the first incident. Put cadence next to the stranger test before you declare a winner.',
    ],
    evaluationCriteria: [
      ['Run the no-signup stranger test', 'Open in a private window: World Monitor, Sentinel (Axonia), ConflictZone.io, Deep State Map, and ICG CrisisWatch load with zero account wall.'],
      ['Separate live maps from monthly briefs', 'Pair live maps (World Monitor) with monthly analyst narratives (ICG CrisisWatch) rather than treating a monthly brief as a live monitor.'],
      ['Check what stays $0 vs what upgrades', 'World Monitor keeps the map free and adds 5 cached MCP calls/day on a free account, reserving Pro ($39.99/mo) for AI analyst, digests, and higher quotas.'],
      ['Watch for a cheap published Pro tier', 'The World Now Pro is $1.99/month. OrreryX Analyst is $14.99/month. Sentinel (Axonia) publishes no Pro price.'],
    ],
    switchHeading: 'Why teams search for a free geopolitical risk dashboard',
    switchProse: [
      'Budget and procurement friction. Enterprise dashboards want a contract. "Free" tools want a card and a 14-day clock. The remaining query is a canvas you can open on a new laptop during an incident without waiting for IT. That is a real requirement, not a cheapness hobby.',
      'The second trigger is honesty about the wall. Teams bounced from a registration gate go looking for whoever will actually show the map. World Monitor\'s claim on this page is that the full public map loads without signup. If that claim ever needs an account, this page should be rewritten, not footnoted.',
    ],
    methodologyProse: methodology(
      'Free is scored from public access: whether a stranger can load the canvas without an account. OrreryX publishes Free, Analyst at $14.99/month and Command at $34.99/month. Sentinel (Axonia) publishes no Pro price. BlackRock GRD is client-only.',
    ),
    usageHeading: 'How to use this free-dashboards list',
    usageProse: [
      'Apply the stranger test. Open a private window. If the canvas loads without an account, it is a candidate for this query. If it asks for a card, a trial, or a client login, it is a paid or gated product and belongs in a different bake-off even if the marketing site says free. World Monitor and Sentinel (Axonia) pass. the-world-now.com publishes a limited free account and Pro at $1.99/month. OrreryX Free is an account tier. BlackRock GRD fails. CrisisWatch passes as a publication, not as a live map. Deep State Map passes as a theatre map.',
      'After the stranger test, apply the job test. Free live map is not free analyst history, is not free Ukraine geometry, is not The World Now Pro at $1.99/month, and is not OrreryX Analyst at $14.99/month. Write the job down. Then look at the concession list and buy the free or cheap product that actually does that job. The reason this page exists is that "free geopolitical risk dashboard" is several queries, and mixing them is how a monthly brief gets scored as if it were a live AIS canvas.',
      'Paid SKUs on a free canvas are allowed. World Monitor Pro and API are catalog upgrades, not the key to the map. The World Now Pro is $1.99/month. OrreryX Analyst is $14.99/month. Sentinel (Axonia) does not publish a Pro price. That distinction is the whole honesty argument. If a vendor\'s free tier is a clock, it is a trial, and it should not be in the no-signup column. If you need programmatic access, you were never in the free-dashboard query; you were in the API query, and the $99.99 API Starter row is the one to read.',
    ],
    whyWeWinBody: [
      'World Monitor serves the full public map at $0 with no signup and no card, across conflict, maritime, aviation, markets, cyber, and climate, with source-dependent live and slower feeds. The paid SKUs are optional catalog items (Pro, API), not the key to the canvas. That is the free-dashboard claim, and it is the one most "free" rows on this list cannot match.',
      'ICG CrisisWatch still wins two decades of analyst entries. OrreryX still publishes Analyst at $14.99/month and Command at $34.99/month, under our Pro price. Deep State Map still wins Ukraine geometry. The World Now still publishes Pro at $1.99/month. The win is the no-signup multi-domain live map, not a monopoly on the word free.',
      'If a vendor needs your email to show the map, it failed the stranger test even if the invoice is $0. If a vendor shows the map and then gates AIS, aviation, or history behind a trial clock, it failed the full-canvas test. World Monitor\'s public dashboard is the full canvas at $0. Paid SKUs add MCP and REST, not the right to look. That split is the product, and it is why this row can sit on a free-dashboards page without a footnote that takes it back. A clock is a trial. A catalog upgrade is a catalog upgrade. Mixing the two is how "free" pages lose the reader.',
    ],
    extraFaqs: [
      ['Is OrreryX free?', 'It publishes a Free tier at $0 plus Analyst at $14.99/month and Command at $34.99/month. Free is delayed and uses simulated prices. It is on this page because free-dashboard queries mix that ladder with no-signup canvases.'],
      ['Does World Monitor stay free if I need an API?', 'The dashboard stays free, and a free account includes 5 cached-data MCP calls/day. The REST API is a paid SKU from $99.99/month, and paid MCP tools start at Pro ($39.99/month).'],
      ['Which free option is best for analyst narrative?', 'ICG CrisisWatch, monthly, 70+ conflicts, archive to 2003. It is not real-time.'],
      ['Which free option is best for Ukraine?', 'Deep State Map, for frontline geometry. World Monitor for Ukraine as one theatre in a global watch.'],
      ['Is BlackRock GRD free for the public?', 'No. Client-only.'],
      ['Do I need to register for World Monitor?', 'Not for the public dashboard. Registration is not the key to the canvas this page is about.'],
      ['Why include paid rows on a free page?', 'Because the query mixes them. Labelling paid rows as paid is the point. Omitting them would let them pose as free elsewhere.'],
    ],
  },

  'travel-risk-intelligence-vs-assistance': {
    headingProse: [
      'Travel-risk shopping collapses two products into one query: intelligence (what is happening) and assistance (who comes to get you). International SOS runs 27 assistance centers. World Monitor runs none. Crisis24 coordinates duty-of-care. World Monitor does not. This page exists so a security lead does not cancel an assistance retainer because a free map looked comprehensive. Keep the retainer. Add an awareness layer if you need one.',
      'Riskline is the report module: programmed travel-risk writing, not a 24/7 center. Everbridge is the notification module: reaching everyone, not watching a strait. Samdesk and Factal are verification modules for breaking social signals. They show up in the same security stack, so they show up here. Ranking them as assistance substitutes would be as wrong as ranking World Monitor as an evacuation substitute.',
    ],
    competitorProfiles: [
      {
        name: 'Crisis24',
        paragraphs: [
          'Crisis24 sells travel risk alerts plus assistance coordination: traveler tracking, duty-of-care workflows, a 24/7 analyst desk. Pricing is undisclosed and enterprise-negotiated. It is a response product with an intelligence feed attached, not a public dashboard.',
          'Pick Crisis24 when you need someone to coordinate the human. Do not pick World Monitor as a Crisis24 replacement. The page\'s first FAQ says so because that is the dangerous confusion: a map that cannot dispatch is not cheaper assistance, it is a missing phone tree.',
        ],
        pros: [
          'Pairs 24/7 analyst-desk travel risk alerts with full duty-of-care assistance coordination and traveler tracking.',
        ],
        cons: [
          'Undisclosed enterprise-negotiated pricing with no public self-serve canvas or verified MCP documentation.',
        ],
        bestFor: 'Corporate travel security programs needing duty-of-care alerting plus emergency assistance.',
        skipIf: 'You only need an always-on public situational awareness feed alongside an existing assistance retainer.',
      },
      {
        name: 'International SOS',
        paragraphs: [
          'International SOS is assistance delivery: 27 assistance centers, medical evacuation, case response. Pricing undisclosed. There is no public canvas. The cell they win is the one that matters when a person is in trouble.',
          'Pick International SOS to evacuate and treat. World Monitor cannot act on what it detects, and the lede on this page is written to make that impossible to miss.',
        ],
        pros: [
          'Global medical and security assistance network with 27 assistance centers, medical evacuation, and case response.',
        ],
        cons: [
          'Enterprise-negotiated pricing with no public live dashboard or self-serve awareness layer.',
        ],
        bestFor: 'Organizations needing medical evacuation, emergency case response, and global assistance centers.',
        skipIf: 'You already have an assistance retainer and only want a public-source monitoring canvas.',
      },
      {
        name: 'Riskline',
        paragraphs: [
          'Riskline sells travel risk reports for travel programs. Analyst-authored, periodic, enterprise-negotiated, MCP unverified. It is a report product, not a 24/7 assistance center and not a live multi-domain map.',
          'Pick Riskline for programmed travel reports. Pick an assistance vendor for response. Pick World Monitor for always-on public-source context.',
        ],
        pros: [
          'Analyst-authored travel risk reports tailored for corporate travel programs.',
        ],
        cons: [
          'Periodic report cadence rather than 24/7 assistance response or live cross-domain AIS/aviation correlation.',
        ],
        bestFor: 'Travel management teams embedding structured destination risk reports into booking workflows.',
        skipIf: 'You need emergency evacuation or real-time multi-domain operational monitoring.',
      },
      {
        name: 'Everbridge',
        paragraphs: [
          'Everbridge is mass notification and critical event management for enterprises. Core starts under $9,000, and Professional and Enterprise are contact sales. The job is to reach everyone, not to watch a strait.',
          'Pick Everbridge to send the message. It does not replace intelligence or medical evacuation, and this page will not rank it as if it did.',
        ],
        pros: [
          'Enterprise-grade mass notification and critical event management orchestration.',
        ],
        cons: [
          'Undisclosed enterprise pricing; built for employee communication rather than open-source multi-domain intelligence.',
        ],
        bestFor: 'Enterprises orchestrating employee mass notifications and incident communications.',
        skipIf: 'You need public-source geopolitical, airspace, or maritime awareness before an incident escalates.',
      },
      {
        name: 'Samdesk',
        paragraphs: [
          'Samdesk detects breaking events from social and public signals for newsrooms and security desks. Subscription pricing, not published as a simple list we can cite as a catalog SKU. Dedicated social-signal detection is the cell.',
          'Pick Samdesk for that desk. It is not assistance and not a fused AIS-plus-aviation travel canvas.',
        ],
        pros: [
          'Near-real-time breaking event detection from social and public signals.',
        ],
        cons: [
          'Undisclosed subscription pricing; does not coordinate medical evacuation or fuse maritime/market telemetry.',
        ],
        bestFor: 'Newsrooms and security desks prioritizing rapid social-signal breaking alerts.',
        skipIf: 'You need physical evacuation or published self-serve multi-domain pricing.',
      },
      {
        name: 'Factal',
        paragraphs: [
          'Factal sells incident alerts verified by journalists, for a flat fee per team with a 30-day free trial and REST data back to 2018. The win is verification labor, not evacuation.',
          'Pick Factal to verify a clip. Pick International SOS to move a person. Pick World Monitor to watch public domains continuously.',
        ],
        pros: [
          'Journalist-verified incident alerts on a flat fee per team (unlimited users, 30-day trial, free for eligible NGOs).',
        ],
        cons: [
          'List fee is not published on factal.com; provides verified alerts rather than evacuation or assistance.',
        ],
        bestFor: 'Teams wanting journalist-verified incident alerts across unlimited users.',
        skipIf: 'You need medical/security evacuation or published self-serve pricing without a sales call.',
      },
    ],
    workflowGrid: [
      ['Medical evacuation and emergency response centers', 'International SOS', '27 global assistance centers, medical evacuation, and case management', 'Crisis24'],
      ['Traveler tracking and duty-of-care assistance coordination', 'Crisis24', '24/7 analyst desk paired with response coordination', 'International SOS'],
      ['Always-on organization-wide awareness layer (airspace, conflict, chokepoints)', 'World Monitor', 'Free no-signup map; Pro ($39.99/mo personal) and Pro Business ($49.99/mo commercial) add country-filtered real-time alerts and scheduled daily digests; Pro Business adds Travel Risk Assessment drafts', 'Factal'],
      ['Enterprise mass employee notification', 'Everbridge', 'Purpose-built critical event communication and alerting', 'Crisis24'],
    ],
    evaluationHeading: 'What to look for in travel risk intelligence versus assistance',
    evaluationProse: [
      'Draw the line on a whiteboard: awareness versus response. Awareness is continuous monitoring of conflict, aviation, maritime, and market signals that affect travelers. Response is assistance centers, evacuation, medical casework, mass notification, and traveler tracking. If a vendor sells both, score the modules separately. If a vendor sells one, do not let a demo imply the other.',
      'For assistance, score centers, medical capability, who is on the phone, and contractual duty-of-care. Price will be undisclosed; do not invent one. For intelligence, score cadence, domains, whether the canvas is public, API, and whether the product claims to act. A feed that cannot act should say so in the first paragraph, not in a footnote.',
      'Then score coverage versus enrollment. Assistance retainers often cover enrolled travelers. An always-on public watch covers the world and lets the whole organization look, including people who are not on the trip roster. That is not better than evacuation. It is a different layer that assistance programs usually lack.',
      'Ask who is on the hook when the information is wrong. Assistance vendors sell a phone tree and a contractual duty. Intelligence vendors sell a feed. If the feed is wrong, you still have the phone tree — if you bought one. If you only bought the feed, you have a correction, not a rescue. That is why this page refuses to rank World Monitor against International SOS on a single "travel risk" trophy. The trophy is two trophies.',
    ],
    evaluationCriteria: [
      ['Never substitute an awareness map for an assistance retainer', 'Buy International SOS or Crisis24 when you need medical evacuation, 24/7 case response, and duty-of-care execution.'],
      ['Pair awareness across the whole organization', 'Add World Monitor ($0 dashboard, Pro $39.99/mo for personal use, or Pro Business $49.99/mo for commercial use with country-filtered real-time alerts, scheduled daily digests, and Travel Risk Assessment drafts) so non-enrolled staff also see airspace and country-risk moves.'],
      ['Separate notification and verification modules', 'Use Everbridge for employee mass notification and Factal or Samdesk when journalist/social verification is the bottleneck.'],
      ['Write two-line procurement RFPs', 'Score assistance delivery on centers and response SLAs, and score awareness on domain coverage, latency, and price transparency.'],
    ],
    switchHeading: 'Why teams look for travel-risk alternatives',
    switchProse: [
      'They are usually over-indexed on response and under-indexed on awareness, or the reverse. A company with a strong International SOS retainer still gets surprised by an airspace closure they would have seen on a public map. A company with a lot of dashboards still cannot evacuate. The search query mixes "Crisis24 alternative" with "travel risk intelligence" because procurement language does not keep the line.',
      'Cost opacity is the other trigger. Assistance retainers are negotiated. Teams look for something they can actually price. A free awareness layer is a reasonable add. It is not a reasonable replacement. This page is written to make the replacement path fail.',
    ],
    methodologyProse: methodology(
      'International SOS\'s 27 assistance centers figure is from public company materials. Crisis24, Riskline, Samdesk, and Factal prices are undisclosed or not published as a catalog SKU we can cite. Everbridge publishes Core starting under $9,000, with higher tiers on contact sales. World Monitor has zero assistance centers; that is a product fact, not a concession we had to research.',
    ),
    usageHeading: 'How to use this travel-risk comparison',
    usageProse: [
      'Split the budget line before you split the vendor list. One line is assistance: who comes, who evacuates, who calls the hospital. That line is International SOS and Crisis24, and it will be a negotiated retainer. The other line is awareness: who sees the airspace, the strait, and the conflict pin before the traveler is enrolled in a case. That line can be a public canvas. Mixing the lines is how a free map gets asked to do medical evacuation, and how an assistance company gets asked to be a live AIS product.',
      'If you already have assistance, do not put this page in a replacement RFP. Put it in an awareness RFP. If you have neither, buy assistance first. A map without a phone tree is not a travel-risk program. World Monitor will still be here after the retainer is signed, which is the only order that does not get someone hurt. Everbridge, Samdesk, and Factal are additional modules — notification and verification — not substitutes for either line.',
      'Enrollment is the quiet requirement. Assistance retainers cover people who are in the system. A public awareness canvas covers the country, the airspace, and the strait whether or not a given employee is enrolled today. That is why awareness is priced to the organization (or free to look at) rather than to a headcount of travelers. It is also why awareness cannot replace enrollment: the unenrolled person is visible on a map and still has no one to call. Write both requirements. Score vendors on the line they bid, not on the line the demo implied.',
    ],
    whyWeWinBody: [
      'World Monitor is the always-on awareness feed: conflict, aviation, maritime, and market signals that affect travelers, free to look at, with Pro ($39.99/month personal) and Pro Business ($49.99/month commercial) adding country-filtered real-time alerts or scheduled daily, twice-daily, or weekly briefing digests (filtered by sensitivity rather than country, with followed countries prioritized in brief composition) to email, Slack, Microsoft Teams, Discord, Telegram, or an HMAC-SHA256 signed webhook, and API plans adding programmatic access for the whole organization rather than only enrolled travelers. It sits beside an assistance retainer. It does not become one.',
      'International SOS still wins evacuation. Crisis24 still wins duty-of-care coordination. Everbridge still wins mass notification. Samdesk and Factal still win social-signal verification. If a sentence on this page ever sounded like we could replace those cells, it would be a defect. The win is the layer they do not sell.',
      'Price transparency is the secondary win, not the primary one. Assistance retainers are undisclosed because that is how those vendors sell. World Monitor publishes $0 / $39.99 / $99.99 because that is how a public awareness layer should sell. Do not use our catalog to "save money" by cancelling evacuation. Use it to give the whole organization a canvas while the retainer covers the people who need a phone tree. That stack is the recommendation. If finance asks which vendor to cut, cut a duplicate awareness feed, not the assistance center.',
    ],
    extraFaqs: [
      ['How many assistance centers does World Monitor run?', 'Zero. International SOS publishes 27. This is not a close comparison on response, and it is not trying to be.'],
      ['Can World Monitor evacuate a traveler?', 'No.'],
      ['Should I cancel Crisis24 if I use World Monitor?', 'No. Keep assistance. Add awareness if you need it. Cancelling response because a map is free is the failure this page is here to prevent.'],
      ['Is travel risk intelligence the same as duty of care?', 'No. Intelligence watches. Duty of care includes the obligation and the machinery to act. Score them apart.'],
      ['Does World Monitor track individual travelers?', 'No. Crisis24-style traveler tracking is an assistance-coordination cell, not a public map cell.'],
      ['Why are Samdesk and Factal on a travel page?', 'Because breaking-event verification shows up in the same security stack. They win verification, not evacuation and not fused travel-aware monitoring.'],
      ['What does travel-aware country risk mean here?', 'Country and domain signals (conflict, aviation, maritime, markets) that affect travel decisions, on a public canvas. It is not a medical-assistance product.'],
      ['How should procurement write the RFP?', 'Two lines: one for assistance delivery, one for awareness. Vendors that blur the line should be asked which module they are bidding. World Monitor bids awareness only.'],
      ['Can World Monitor send a daily briefing digest for the countries we operate in?', 'Yes. On Pro Business ($49.99/month for commercial use; Pro is $39.99/month for personal use), each variant alert rule delivers either country-filtered real-time alerts scoped to your operating countries or a scheduled daily, twice-daily, or weekly briefing digest at your chosen hour and timezone to email, Slack, Microsoft Teams, Discord, Telegram, or an HMAC-SHA256 signed webhook. Scheduled digests filter by sensitivity rather than hard-filtering by country (your followed countries are prioritized in brief composition, and every email digest item links to the original report). It covers political, conflict, aviation, maritime, and hazard developments; it does not track individual travelers or dispatch physical assistance.'],
    ],
  },

  'worldmonitor-vs-osiris': {
    heading: 'OSIRIS and World Monitor do different jobs',
    headingProse: [
      'OSIRIS is a free public map with traffic cameras, a 3D view, and keyless reads of its own feeds. World Monitor is a multi-domain watch with live AIS on the public map, coded conflict evidence, outbound alerts, and paid API plans. A reader who wants cameras should stay with OSIRIS. A reader who wants vessel positions, alert delivery, or a governed API should not treat a camera map as that product.',
    ],
    competitorProfiles: [
      {
        name: 'OSIRIS',
        paragraphs: [
          'OSIRIS publishes a map at osirisai.live and the source at github.com/simplifaisoul/osiris under the MIT license. On 2 December 2026 the public map loaded without a sign-in prompt, with 3D and 2D controls on the page. The README states 17,000+ public cameras from traffic and webcam operators. Drawing tools export a drawn area as GeoJSON. This check did not recount the cameras.',
          'The same check called the public maritime route. It returned 52 ports, 10 chokepoints, and 0 ships. The route can open an AISStream socket when the operator sets an AISStream key. The public deployment returned no vessel positions. Conflict data from the public conflicts route was a curated list of 15 zones, with headlines from BBC News, Al Jazeera, and The New York Times. The README also documents a separate GDELT events layer for geocoded stories. No UCDP dataset is in the source tree.',
          'Public map feeds answer without an API key. The MCP server at /api/mcp listed its tools and returned a world brief with no model key. Forecast tools on that server are documented to use a model key you supply, and the README says the RECON toolkit returns an error unless the operator sets a scanner URL and key. RECON, as documented, includes port scan, DNS, WHOIS, and crypto wallet checks, plus a Telegram layer that geoparses public channel previews. This check did not run those tools. OSIRIS also shows an in-app live alerts panel. The repository does not document delivery to Slack, Microsoft Teams, Discord, Telegram, email, or a signed webhook.',
        ],
        pros: [
          'Public traffic cameras on a 3D map, with GeoJSON export of a drawn area, and no sign-in on the public map.',
          'MIT license, public map feeds without a key, and MCP reads that answered without a model key on 2 December 2026.',
        ],
        cons: [
          'The public maritime route returned 0 ships on 2 December 2026. Conflict zones are a hand-kept list of 15, not a UCDP extract.',
          'No published paid plan, no documented outbound alert delivery, and the health route states that it does not check upstream feeds.',
        ],
        bestFor: 'People who want public traffic cameras, a 3D map, and keyless reads, and who can self-host under MIT.',
        skipIf: 'You need live AIS on a public map, UCDP coded events, outbound alerts, or a commercial API plan.',
      },
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor puts conflict, maritime AIS, aviation, markets, cyber, and climate on one map. The dashboard is free with no signup. Conflict evidence on worldmonitor.app comes from UCDP coded events and GDELT reporting, across ${PROVIDER_COUNT} active providers. Maritime monitoring uses AISStream and ${CHOKEPOINT_COUNT} chokepoints from the shared registry. Each panel names its source.`,
          'Pro adds alert rules by country, event type, and severity, delivered to Slack, Microsoft Teams, Discord, Telegram, email, or a webhook signed with HMAC-SHA256. Pro also includes WM Analyst, a scheduled AI digest, and live data in ChatGPT and other MCP clients. Route Explorer plans shipments between countries. The Scenario Engine stress-tests named supply-chain disruptions. Those are paid tools. OSIRIS documents its own directions route and a bring-your-own-key forecast. Those are different tools, and this page does not score them as the same feature.',
          'The source license is AGPL-3.0. A Pro Business subscription licenses hosted company and client use of the service and its outputs. It does not change the AGPL terms for the source. API Starter is $99.99/month. A free account includes a small cached MCP quota, and paid MCP uses OAuth, quotas, and a published server card. OSIRIS is the more permissive source license. World Monitor is the product with a published hosted plan and a feed catalog.',
        ],
        pros: [
          `Live AIS via AISStream, ${CHOKEPOINT_COUNT} chokepoints, and UCDP plus GDELT conflict evidence across ${PROVIDER_COUNT} active providers.`,
          'Outbound alerts, scheduled AI briefs, WM Analyst, and paid REST and MCP plans with OAuth. Pro Business licenses hosted company and client use. It does not replace AGPL-3.0 for the source.',
        ],
        cons: [
          'No public traffic-camera layer comparable to the OSIRIS camera map, and the AGPL-3.0 license is stricter than MIT for network use.',
          'The REST API, and MCP tools beyond 5 cached calls a day on a free account, are paid. Keyless casual reads of every feed are not the World Monitor API model.',
        ],
        bestFor: 'Teams that want live maritime and coded conflict context, alerts, and a published API, and who can use the AGPL-3.0 source or a hosted subscription.',
        skipIf: 'You mainly want traffic cameras, an MIT codebase, or keyless MCP calls with your own model key for forecasts.',
      },
    ],
    workflowGrid: [
      ['Public traffic cameras on a 3D map', 'OSIRIS', 'The public map advertises CCTV and the README states 17,000+ cameras, with GeoJSON export of a drawn area', 'World Monitor'],
      ['Live AIS and chokepoint status on a public map', 'World Monitor', `AISStream positions and ${CHOKEPOINT_COUNT} chokepoints. The OSIRIS public maritime route returned 0 ships on 2 December 2026`, 'OSIRIS static port list'],
      ['Keyless MCP read of a public brief', 'OSIRIS', 'tools/list and a world brief succeeded with no model key. Forecast tools still ask for your key', 'World Monitor cached MCP quota'],
      ['Alert delivery to chat and email', 'World Monitor Pro', 'Rules deliver to Slack, Microsoft Teams, Discord, Telegram, email, or a signed webhook', 'OSIRIS in-app alerts panel'],
    ],
    evaluationHeading: 'What to compare before you pick a free map',
    evaluationProse: [
      'Start with the picture you need. A traffic camera and a vessel position are not substitutes. If the job is to see a public camera on a 3D map and export the area, OSIRIS is the row. If the job is to see ships at a strait next to a coded conflict event, World Monitor is the row.',
      'Then read the license and the API. MIT lets you ship a network service without the AGPL source-offer duty. AGPL-3.0 does not, and a World Monitor subscription does not remove that duty. Pro Business licenses hosted company and client use of the service and its outputs. OSIRIS publishes no paid plan.',
      'Then read what "free API" means. OSIRIS answered a keyless MCP read on the public host. World Monitor meters MCP and sells REST access. A keyless read is the better casual tool. A quota, OAuth, and a server card are the better team tool. The health routes differ too. The OSIRIS health route says it checks the process and does not check upstream feeds. World Monitor publishes a source catalog and feed health.',
    ],
    evaluationCriteria: [
      ['Match the map to the evidence', 'OSIRIS wins public cameras and a 3D view. World Monitor wins live AIS on the public map and UCDP plus GDELT conflict evidence.'],
      ['Read the license before you embed it', 'OSIRIS source is MIT. World Monitor source stays AGPL-3.0. Pro Business licenses the hosted service and its outputs. It is not a waiver of that source license.'],
      ['Separate keyless reads from governed access', 'OSIRIS MCP reads answered without a model key. Forecasts need your key. World Monitor paid MCP uses OAuth and quotas.'],
      ['Ask where alerts go', 'OSIRIS shows alerts in the app. World Monitor Pro delivers rules to Slack, Teams, Discord, Telegram, email, or a signed webhook.'],
    ],
    switchHeading: 'Why teams open both maps',
    switchProse: [
      'The usual reason is a camera. A desk that already watches conflict and shipping still cannot see a traffic camera in the city the report names. OSIRIS is built for that picture. Switching the whole desk to OSIRIS because the camera layer is better would drop live AIS on the public map and the UCDP layer.',
      'The other reason is the license or the key. A developer who will embed the map in a product often wants MIT and a keyless read. A team that will route alerts to Slack wants the governed product. Those are switch triggers in opposite directions. This page is here so the trigger stays attached to the cell that caused it.',
    ],
    methodologyProse: [
      'OSIRIS cells were checked on 2 December 2026. The public map at osirisai.live loaded without a sign-in prompt. The public /api/maritime response listed 52 ports, 10 chokepoints, and 0 ships. The public /api/conflicts response listed 15 zones with zoneSource curated, and named BBC News, Al Jazeera, and The New York Times. The public /api/mcp tools/list and a world-brief call succeeded with no model key. The public /api/health response set checks_performed to none and said upstream feeds are not checked. The GitHub license API reported MIT for simplifaisoul/osiris. The README states 17,000+ cameras, GeoJSON export, a RECON toolkit, and a Telegram layer. This check did not recount cameras and did not run RECON or Telegram.',
      'World Monitor prices are the public catalog: $0 for the dashboard, Pro at $39.99/month, and API Starter at $99.99/month. Provider and chokepoint counts come from the same registries as the rest of this family. The 5 September 2026 family check still covers other vendors. It does not cover OSIRIS. Confirm the current OSIRIS deployment before you rely on a ship count or a camera count, because both can change.',
    ],
    usageHeading: 'How to use this OSIRIS comparison',
    usageProse: [
      'If you need a camera, open OSIRIS and ignore the AIS rows. If you need ships at a chokepoint, open World Monitor and treat the OSIRIS port list as a static reference unless you confirm the deployment has an AISStream key. If you need both, keep both maps. Nothing in the check says one product contains the other.',
      'If you are choosing an API, call the OSIRIS MCP server without a key and read what comes back, then read which tools ask for a model key. On World Monitor, read the pricing page for the cached free quota and the paid OAuth plans. Do not describe either server as the other. OSIRIS is a public read with optional forecasts on your key. World Monitor is a governed data API with a free cached slice.',
    ],
    whyWeWinBody: [
      `World Monitor wins the public maritime picture and the conflict record it can cite. AISStream positions and ${CHOKEPOINT_COUNT} chokepoints are on the public map. UCDP and GDELT feed the conflict layer across ${PROVIDER_COUNT} active providers. Pro sends filtered alerts to Slack, Microsoft Teams, Discord, Telegram, email, or a signed webhook, and a scheduled digest goes out on a clock. The API and MCP plans publish quotas and use OAuth.`,
      'OSIRIS still wins the camera, the MIT license, and the keyless read. If those are the requirements, this page should send you there. The win for World Monitor is the set of cells the camera map does not publish: live ships on the public route, coded conflict, outbound alerts, a hosted subscription for company and client use, and a feed-health report.',
    ],
    extraFaqs: [
      ['Does OSIRIS require an account?', 'The public map did not show a sign-in prompt on 2 December 2026, and the map feeds answered without a key. Forecast tools ask for your own model key. The README says the RECON toolkit needs a scanner URL and key.'],
      ['What license is OSIRIS under?', 'MIT, from the GitHub license API and the LICENSE file. World Monitor source stays AGPL-3.0. Pro Business licenses hosted company and client use of the service and its outputs. It does not change that source license.'],
      ['Does OSIRIS send Slack or email alerts?', 'This check did not find published delivery to Slack, Microsoft Teams, Discord, Telegram, email, or a signed webhook. OSIRIS does show an in-app live alerts panel. World Monitor Pro delivers alert rules to those channels.'],
      ['Does World Monitor show traffic cameras?', 'No public traffic-camera layer is part of this comparison. That cell belongs to OSIRIS. The README states 17,000+ cameras. This check did not recount them.'],
      ['Does OSIRIS include UCDP?', 'Not in the source tree checked on 2 December 2026. Its public conflicts route returned 15 curated zones and headlines. The README documents a separate GDELT events layer. World Monitor uses UCDP and GDELT on worldmonitor.app and does not hold ACLED data there.'],
      ['What did the 2 December 2026 check open?', 'The public map, /api/health, /api/maritime, /api/conflicts, and /api/mcp on osirisai.live, plus the GitHub repository simplifaisoul/osiris. It did not buy a plan, run a port scan, or treat a third-party audit as current.'],
    ],
  },

  'acled-alternatives': {
    heading: 'Why teams look for an ACLED alternative',
    headingProse: [
      'Most people who look for an ACLED alternative are not unhappy with its coding methodology. They hit one of three operational limits: their myACLED access tier does not include the granularity, timing, or API rights they need; they need to watch events as they happen rather than analyze them after weekly coding; or they need conflict alongside shipping, aviation, outages, and markets.',
      'Replacing access terms is a different decision from replacing a coded dataset. Keep ACLED when your research requires its published political-violence definitions and archive back to 1997; add or switch to a live monitor when the job is real-time situational awareness and outbound alert routing.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor opens free with no account and combines conflict with protests, maritime AIS across ${CHOKEPOINT_COUNT} chokepoints, aviation, infrastructure outages, hazards, cyber, and markets across ${PROVIDER_COUNT} active providers. Pro alert rules filter by event type, severity, and country and deliver to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or an HMAC-SHA256 signed webhook.`,
          'Developers get a self-serve REST API on API Starter ($99.99/mo), Python, Go, and Ruby SDKs, an npm CLI, and MCP access with Pro. Every news item carries an editorial tier and propaganda-risk badge, and the free get_sources MCP tool exposes those labels programmatically.',
        ],
        pros: [
          'Free live multi-domain map with no access application and published paid pricing for alerts, API, and MCP.',
          'Outbound alert routing to Slack, Teams, Discord, Telegram, email, and signed webhooks, plus source-tier badges in the News panel and get_sources.',
        ],
        cons: [
          'Not a researcher-coded statistical dataset; map counts must not replace ACLED event counts in longitudinal studies.',
          'Aggregates published reports and does not verify events on the ground.',
        ],
        bestFor: 'Teams leaving ACLED access limits who need live multi-domain monitoring, alerts, and a self-serve API.',
        skipIf: 'Your work requires reproducible academic event coding and multi-decade historical series back to 1997.',
      },
      {
        name: 'Liveuamap',
        paragraphs: [
          'Liveuamap is a geolocated conflict and security news map with regional feeds and low-cost paid plans. It supports rapid incident discovery and timeline reading without an enterprise sales cycle.',
          'It is a mapped news feed rather than a coded statistical dataset, and public documentation does not describe enterprise alert routing into Slack or webhooks.',
        ],
        pros: [
          'Fast regional conflict-news map with a free tier and low published individual plan prices.',
        ],
        cons: [
          'Not a coded conflict dataset, and lacks multi-domain maritime, market, and MCP coverage.',
        ],
        bestFor: 'Readers following a single conflict region on a small budget.',
        skipIf: 'You need multi-domain correlation, outbound alert routing, or an affordable high-quota API.',
      },
      {
        name: 'Recorded Future',
        paragraphs: [
          'Recorded Future offers a Geopolitical Intelligence module alongside enterprise cyber threat intelligence. It fits organizations monitoring physical facility threats and country risk under an enterprise contract.',
          'It does not reproduce ACLED\'s open academic taxonomy and requires a sales-negotiated contract.',
        ],
        pros: [
          'Combines geopolitical risk with enterprise cyber threat intelligence and facility workflows.',
        ],
        cons: [
          'Undisclosed enterprise pricing and sales-gated access.',
        ],
        bestFor: 'Enterprise security programs combining cyber and geopolitical risk under one contract.',
        skipIf: 'You want self-serve access, published pricing, or open academic methodology.',
      },
    ],
    workflowGrid: [
      ['Live conflict monitoring + outbound alerts', 'World Monitor', 'Free map, self-serve alert rules to Slack/Teams/webhooks, published pricing', 'Liveuamap'],
      ['Academic & statistical conflict research', 'ACLED', 'Researcher-coded political violence events back to 1997 with published methodology', 'UCDP'],
      ['Single-region conflict news map on a budget', 'Liveuamap', 'Focused regional conflict timeline with low published plan prices', 'World Monitor'],
      ['Enterprise facility + cyber threat intelligence', 'Recorded Future', 'Licensed geopolitical and cyber modules with enterprise integrations', 'World Monitor'],
    ],
    evaluationHeading: 'How to evaluate ACLED alternatives',
    evaluationProse: [
      'Separate dataset requirements from live monitoring requirements before migrating. If your downstream statistical model, grant deliverable, or peer-reviewed paper depends on ACLED\'s exact event types, actor classifications, and fatality coding, switching to a live news aggregator breaks longitudinal comparability immediately.',
      'By contrast, if your desk mainly needs to know within minutes when strikes, protests, port disruptions, or airspace closures hit a watched country—and route those alerts into Slack, Microsoft Teams, email, or an internal webhook—then waiting on weekly coded CSVs or a myACLED access upgrade slows down the actual operational decision.',
      'Run your target region through both ACLED and the candidate monitor for two weeks. Check four concrete questions: whether the alternative covers every country and actor you watch, whether its license permits internal commercial reporting or customer redistribution, whether every displayed event links back to an auditable primary source, and whether alerts land in the exact channel your analysts already monitor.',
    ],
    evaluationCriteria: [
      ['Dataset vs live watch', 'Keep ACLED for coded statistical analysis; choose a live monitor for real-time awareness and alerts.'],
      ['Access and commercial licensing', 'Confirm whether commercial redistribution or internal automation is permitted under the published tier.'],
      ['Alert delivery and API', 'Test whether rules reach Slack, Teams, email, or signed webhooks without custom polling scripts.'],
      ['Multi-domain context', 'Check if you need shipping, aviation, outages, and markets beside conflict markers.'],
    ],
    switchHeading: 'What to check before leaving ACLED',
    switchProse: [
      'First review the myACLED access table to confirm whether a higher access tier solves your restriction while preserving methodology continuity. If you are switching because you need real-time alerting and multi-domain signals, list your required countries, event types, update cadence, permitted commercial uses, and historical retention window before committing.',
      'Test the exact same monitoring or reporting question on both ACLED and the candidate replacement over a representative two-week window. Where event definitions differ—for instance, ACLED-coded political violence events versus multi-outlet news clusters and UCDP monthly releases—document the break in comparability explicitly so downstream readers do not splice incompatible counts into a single time series.',
      'Many intelligence and risk teams do not drop ACLED completely: they keep ACLED for quarterly statistical baselines, academic citations, and retrospective fatality trends while running World Monitor daily to catch breaking developments, inspect maritime and aviation spillover, and route alerts to Slack, Microsoft Teams, or signed webhooks.',
    ],
    methodologyProse: methodology('ACLED access tiers, Liveuamap plans, and Recorded Future modules were reviewed from public vendor documentation on 18 October 2026.'),
    usageHeading: 'How to use this ACLED alternatives guide',
    usageProse: [
      'Use the universal matrix above to match your exact bottleneck to the right platform: choose World Monitor when you need live multi-domain monitoring, outbound alert rules, and published API/MCP pricing without an access application; choose Liveuamap when you only need a low-cost regional conflict news map; choose Recorded Future when your organization already requires enterprise cyber and facility threat intelligence under one contract; or stay with ACLED when coded research methodology and historical depth back to 1997 are non-negotiable.',
      'Before migrating a recurring briefing or automated pipeline, save one representative week of outputs from both systems side by side and record every requirement—such as actor-dyad coding, sub-national fatality disaggregation, or historical backtesting—that still requires ACLED or UCDP.',
    ],
    whyWeWinBody: [
      `World Monitor removes the access-application and publication-lag friction that pushes operational teams off ACLED. The live map opens free with no account and combines conflict with maritime AIS across ${CHOKEPOINT_COUNT} chokepoints, aviation delays, infrastructure outages, natural hazards, public cyber indicators, and financial markets across ${PROVIDER_COUNT} active providers.`,
      'Paid plans publish exact prices, quotas, and commercial license boundaries up front—Pro at $39.99/month for alert rules, digests, and MCP, Pro Business at $49.99/month for company and client reporting with exports, API Starter at $99.99/month for internal REST automation, and API Business at $299.99/month for R1–R3 customer redistribution—so operational teams can deploy in minutes rather than waiting on a custom licensing review.',
    ],
    extraFaqs: [
      ['Does World Monitor include ACLED data?', 'No. worldmonitor.app holds no ACLED data; its conflict layer uses UCDP coded events and GDELT news context alongside attributed public feeds.'],
      ['Can I use World Monitor for commercial client reporting?', 'Yes. Pro Business ($49.99/mo) includes a commercial license for company and client work, and API Business ($299.99/mo) includes R1–R3 customer redistribution rights.'],
      ['How does World Monitor label news source reliability?', 'Every outlet carries an editorial tier (1–4) and propaganda-risk band visible in the News panel and queryable via the free get_sources MCP tool.'],
      ['What should a migration from ACLED prove?', 'Verify coverage, update timing, and permitted commercial use on a representative two-week sample, and document any longitudinal metric that still requires ACLED.'],
      ['Is UCDP a free coded alternative to ACLED?', 'Yes. UCDP offers a free API with an access token for researcher-coded organized violence, though it publishes on monthly Candidate and annual GED cycles rather than in real time.'],
      ['How does World Monitor handle conflict data without ACLED?', 'World Monitor combines UCDP coded conflict releases with 15-minute GDELT news batches, multi-outlet story clusters, maritime AIS, aviation notices, and infrastructure outage feeds so analysts see both coded violence context and live operational signals on one map.'],
      ['Can developers self-host World Monitor with their own ACLED credentials?', 'Yes. The World Monitor codebase is open source under AGPL-3.0, so a self-hosted deployment with its own licensed ACLED credentials can integrate ACLED events locally, while worldmonitor.app itself holds no ACLED data.'],
    ],
  },

  'crisis24-alternatives': {
    heading: 'Why teams look for a Crisis24 alternative',
    headingProse: [
      'Teams evaluating Crisis24 alternatives usually discover they are paying for a full duty-of-care and assistance retainer when they primarily use the country risk monitoring and alerts. Others want to test a monitoring tool without a sales cycle or route alerts directly into Slack, Teams, or internal webhooks.',
      'Draw a bright line before switching: if your organization relies on traveler tracking, mass notification to staff, or 24/7 physical and medical evacuation assistance, a monitoring platform alone is not a complete replacement.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor publishes all prices on /pro with no sales call. The free map covers conflict, protests, shipping, aviation, infrastructure outages, hazards, cyber, and markets across ${PROVIDER_COUNT} active providers. Pro alert rules filter by country, event type, and severity and deliver to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks.`,
          'Developers can pull the same live feeds through REST API, Python/Go/Ruby SDKs, an npm CLI, and MCP. World Monitor provides country-level intelligence and alerts—not traveler tracking, assistance centers, or an availability SLA.',
        ],
        pros: [
          'Transparent self-serve pricing ($0 dashboard, $39.99/mo Pro) with multi-channel alert routing and API/MCP.',
          'Broader multi-domain view including maritime chokepoints, aviation delays, power/internet outages, and markets.',
        ],
        cons: [
          'No traveler tracking, mass notification to enrolled staff, assistance centers, or published SLA.',
          'Alerts are country-scoped rather than geofenced to an individual traveler or hotel radius.',
        ],
        bestFor: 'Analysts, travel-briefing teams, and small security desks that need monitoring and alerts without an assistance retainer.',
        skipIf: 'You need traveler visibility, mass notification to employees, or contracted evacuation assistance.',
      },
      {
        name: 'Factal',
        paragraphs: [
          'Factal pairs AI detection with a 24/7 team of journalists who verify breaking incidents near your offices, stores, or travelers. Editors answer member questions in chat around the clock.',
          'Pricing is an unpublished flat team fee covering unlimited users and location assets, with a 30-day free trial and free service for eligible life-saving NGOs.',
        ],
        pros: [
          'Human journalist verification of every alert plus proximity notifications around offices and travelers.',
          'Flat unlimited-user team pricing with 24/7 editor chat and a 30-day trial.',
        ],
        cons: [
          'Pricing is not published publicly and it does not provide physical travel or evacuation assistance.',
        ],
        bestFor: 'Security and NGO teams that need verified proximity alerts near offices and travelers.',
        skipIf: 'You need published self-serve pricing or physical medical/security evacuation.',
      },
      {
        name: 'Dataminr',
        paragraphs: [
          'Dataminr provides enterprise real-time event detection around people, facilities, and corporate assets with response workflows and a published enterprise SLA.',
          'Event detection is still separate from physical assistance; confirm travel-support and assistance scope explicitly in any contract.',
        ],
        pros: [
          'Proprietary real-time detection around named facilities with an enterprise availability SLA.',
        ],
        cons: [
          'Undisclosed enterprise pricing and not a medical or evacuation assistance provider.',
        ],
        bestFor: 'Large corporate security teams needing facility-level real-time detection under an SLA.',
        skipIf: 'Cost or sales-gated procurement is the reason you are leaving Crisis24.',
      },
      {
        name: 'Recorded Future',
        paragraphs: [
          'Recorded Future offers Geopolitical Intelligence for location-related threat research alongside enterprise cyber threat intelligence.',
          'Like Dataminr, it is an enterprise contract and does not supply traveler communication or evacuation assistance.',
        ],
        pros: [
          'Strong enterprise threat research combining physical/geopolitical and cyber modules.',
        ],
        cons: [
          'Enterprise-negotiated contract with no traveler assistance delivery.',
        ],
        bestFor: 'Enterprise risk teams combining facility threat research with cyber intelligence.',
        skipIf: 'You need self-serve pricing or duty-of-care assistance.',
      },
    ],
    workflowGrid: [
      ['Country risk monitoring & alert routing without assistance', 'World Monitor', 'Published pricing, free map, Slack/Teams/webhook alerts, API & MCP', 'Factal'],
      ['Verified proximity alerts near offices & travelers', 'Factal', '24/7 journalist verification + unlimited-user flat team fee', 'Dataminr'],
      ['Full duty of care, traveler tracking & evacuation', 'Crisis24', 'People/site visibility, mass notification, and contracted 24/7 assistance', 'International SOS'],
      ['Enterprise facility detection under an SLA', 'Dataminr', 'Real-time detection around corporate assets with response workflows', 'Factal'],
    ],
    evaluationHeading: 'How to evaluate Crisis24 alternatives',
    evaluationProse: [
      'Audit which parts of Crisis24 your team actually used over the last twelve months before renewing. Split situational monitoring—watching destination countries, preparing pre-trip security briefings, tracking airport or airspace disruptions, and routing alerts to Slack or email—from operational response, which includes tracking traveler itineraries, sending mass notifications to employees, and dispatching medical or security evacuation.',
      'Many mid-sized companies and research organizations buy a bundled duty-of-care suite when their staff rarely travel to high-risk zones, or when a separate travel-management company already owns itinerary tracking. In those cases, decoupling country risk monitoring onto a self-serve tool cuts recurring overhead without weakening analyst awareness.',
      'If you still carry a legal or corporate policy duty-of-care obligation to locate and assist traveling employees, keep a contracted assistance provider such as Crisis24 or International SOS and pair it with a transparent multi-domain monitoring layer rather than trying to replace physical evacuation with a dashboard.',
    ],
    evaluationCriteria: [
      ['Separate intelligence from assistance', 'Never replace physical evacuation or traveler tracking with a monitoring-only dashboard.'],
      ['Alert granularity', 'Decide whether country-level alert rules suffice or you need radius geofencing around sites and travelers.'],
      ['Pricing transparency', 'Verify whether self-serve published pricing eliminates unnecessary enterprise overhead.'],
      ['Channel integration', 'Test delivery into Slack, Teams, email, or signed webhooks with real operators.'],
    ],
    switchHeading: 'What to verify before leaving Crisis24',
    switchProse: [
      'Document who owns traveler itinerary data, emergency employee notifications, incident escalation decisions, and physical or medical assistance today. Evaluate each of those responsibilities separately against the replacement rather than assuming a risk-monitoring platform absorbs duty-of-care operations. Keep a working assistance contract active throughout any transition if employees travel to elevated-risk regions.',
      'If your team only uses risk monitoring, pre-trip country briefings, and chat alerts, state that explicitly in your renewal review and stop paying for an operations platform you do not use. Run World Monitor Pro alert rules for your target countries in parallel for at least one week to verify that alerts land in Slack, Microsoft Teams, email, or your signed webhook with enough context for operators to act.',
      'For teams that still need proximity alerts around named offices and travelers without a full evacuation retainer, compare Factal\'s 30-day trial alongside World Monitor\'s country rules so you can weigh 24/7 journalist verification against published self-serve pricing and multi-domain coverage.',
    ],
    methodologyProse: methodology('Crisis24 Horizon, Factal, Dataminr, and Recorded Future capabilities were checked from public vendor documentation on 18 October 2026.'),
    usageHeading: 'How to use this Crisis24 alternatives guide',
    usageProse: [
      'Pick World Monitor when you need country-level monitoring, pre-trip destination briefings, and multi-channel alerts at a published price; pick Factal when every breaking incident near your offices or travelers must be verified by a 24/7 journalist desk; pick Dataminr for enterprise facility detection under a contractual SLA; or stay with Crisis24 when traveler tracking, mass notification, and contracted assistance are mandatory.',
      'Before signing any renewal or cancellation, test one realistic disruption scenario end to end—from initial signal detection to stakeholder briefing and, if required, traveler assistance handoff—so every operational gap is visible on paper.',
    ],
    whyWeWinBody: [
      `World Monitor gives teams the monitoring and situational-awareness half of risk intelligence without an enterprise duty-of-care retainer. The free map surfaces conflict, protests, aviation delays, maritime chokepoints, power and internet outages, natural hazards, and market repricing across ${PROVIDER_COUNT} active providers, and Pro ($39.99/mo) adds country-scoped alert rules and scheduled AI digests.`,
      'Teams that also need programmatic access or client-ready deliverables get Pro Business ($49.99/mo) for commercial reporting, exports, and travel risk assessment drafts, plus published REST API, Python/Go/Ruby SDK, CLI, and MCP plans without a sales negotiation.',
    ],
    extraFaqs: [
      ['Does World Monitor track individual travelers?', 'No. World Monitor monitors countries, cities, and infrastructure corridors rather than individual traveler itineraries or GPS check-ins.'],
      ['Can World Monitor deliver daily pre-trip country digests?', 'Yes. World Monitor Pro sends daily, twice-daily, or weekly AI digests to email, Slack, Discord, Telegram, or a webhook, with every item linked to its source.'],
      ['Does Factal provide travel evacuation assistance?', 'No. Factal provides 24/7 journalist-verified incident alerts and integrates with assistance partners such as International SOS.'],
      ['What should a Crisis24 migration prove?', 'Confirm that operational alerts reach the right channels in time and that any remaining duty-of-care assistance responsibility is explicitly covered.'],
      ['Is World Monitor suitable for NGO travel monitoring?', 'Yes for pre-trip context and country alert routing; eligible life-saving NGOs should also evaluate Factal\'s free NGO program for verified proximity alerts.'],
      ['How does World Monitor support pre-trip destination briefings?', 'Analysts can open the free map to inspect live conflict, protests, aviation delays, airspace notices, power or internet outages, and natural hazards in one view, while Pro Business and API Business add travel risk assessment drafts and CSV/JSON/PDF exports.'],
      ['What is the biggest risk when leaving Crisis24 for a monitoring-only tool?', 'Accidentally dropping contracted medical evacuation, security extraction, or mass traveler notification without assigning another provider to own those duty-of-care responsibilities.'],
      ['Can World Monitor integrate with an existing corporate security workflow?', 'Yes. Country alert rules and scheduled digests route natively to Slack, Microsoft Teams, Discord, Telegram, email, or an HMAC-SHA256 signed webhook, and API Starter or API Business exposes structured JSON endpoints for internal dashboards and ticketing systems.'],
    ],
  },

  'dataminr-alternatives': {
    heading: 'Why teams look for a Dataminr alternative',
    headingProse: [
      'Most teams searching for a Dataminr alternative name enterprise contract cost first. Others want to test breaking-event alerts without a sales cycle, route alerts into Slack, Teams, or their own webhooks, or have human journalists verify each incident before it fires.',
      'Each switch trigger points to a different product: published pricing and API access point to World Monitor; 24/7 journalist verification points to Factal; low-cost conflict map reading points to Liveuamap; and combined cyber + geopolitical scope points to Recorded Future.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor publishes self-serve prices on /pro ($0 dashboard, $39.99/mo Pro, $99.99/mo API Starter) with no sales call. Alert rules filter by event type, severity, and country and deliver to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks across ${PROVIDER_COUNT} active providers.`,
          'Real-time news alerts include the source name, link to the original report, and state how many independent publishers carry each story; outlet editorial tiers and propaganda-risk bands are visible in the News panel and via the free get_sources MCP tool. Developers get REST, Python/Go/Ruby SDKs, an npm CLI, and MCP.',
        ],
        pros: [
          'Published self-serve pricing, multi-channel alert routing (Slack, Teams, signed webhooks), and REST/SDK/MCP access.',
          `Multi-domain live map covering conflict, maritime AIS across ${CHOKEPOINT_COUNT} chokepoints, aviation, outages, cyber, and markets.`,
        ],
        cons: [
          'Aggregates public feeds rather than proprietary social-firehose detection; no human editor verifies each alert.',
          'Alerts are country-scoped rather than geofenced to a facility radius, with no published availability SLA.',
        ],
        bestFor: 'Teams leaving Dataminr over contract cost who want self-serve alert rules, webhooks, API, and MCP.',
        skipIf: 'Your security operation requires facility geofencing, response playbooks, and a contractual availability SLA.',
      },
      {
        name: 'Factal',
        paragraphs: [
          'Factal combines AI detection with a 24/7 team of journalists who verify every incident before notifying members near their locations. A flat team fee covers unlimited users, notifications, and location assets, with a 30-day free trial.',
          'Factal does not publish its team fee publicly, so a sales conversation is still required, though eligible life-saving NGOs receive free service.',
        ],
        pros: [
          'Every alert is verified by a 24/7 journalist desk, with proximity targeting and unlimited-user flat team pricing.',
        ],
        cons: [
          'List price is not published publicly; narrower multi-domain scope than a full geopolitical/market dashboard.',
        ],
        bestFor: 'Teams that want human-verified breaking incident alerts near offices and travelers.',
        skipIf: 'You need published self-serve pricing or broad maritime/market/MCP data access.',
      },
      {
        name: 'Liveuamap',
        paragraphs: [
          'Liveuamap provides a geolocated conflict and breaking-news map with a free tier and low published paid plans. It is designed for reading conflict timelines rather than enterprise alert routing.',
        ],
        pros: [
          'Lowest published paid price for a focused regional conflict news map.',
        ],
        cons: [
          'No documented enterprise alert routing into Slack, Teams, or webhooks; narrower domain coverage.',
        ],
        bestFor: 'Individual analysts tracking regional conflict headlines on a minimal budget.',
        skipIf: 'You need automated team alert routing or multi-domain intelligence APIs.',
      },
      {
        name: 'Recorded Future',
        paragraphs: [
          'Recorded Future pairs its Geopolitical Intelligence module with enterprise Threat Intelligence for security operations that need cyber investigations alongside physical risk.',
        ],
        pros: [
          'Combines enterprise cyber threat intelligence and geopolitical monitoring with licensed MCP tools.',
        ],
        cons: [
          'Enterprise-negotiated contract; solves scope rather than reducing cost.',
        ],
        bestFor: 'Enterprises consolidating cyber threat intelligence and geopolitical risk.',
        skipIf: 'You are leaving Dataminr to avoid enterprise contract pricing.',
      },
    ],
    workflowGrid: [
      ['Self-serve breaking alerts + API at published prices', 'World Monitor', '$0 map, $39.99/mo Pro alerts to Slack/Teams/webhooks, $99.99/mo API', 'Liveuamap'],
      ['Human-verified incident alerts for security desks', 'Factal', '24/7 journalist verification + flat unlimited-user team fee', 'Dataminr'],
      ['Enterprise facility detection with an SLA', 'Dataminr', 'Proprietary detection, facility geofencing, and contractual SLA', 'Factal'],
      ['Combined cyber + geopolitical enterprise intel', 'Recorded Future', 'Cyber threat intelligence + geopolitical modules under one contract', 'World Monitor'],
    ],
    evaluationHeading: 'How to evaluate Dataminr alternatives',
    evaluationProse: [
      'Identify the exact operational job you are replacing before comparing vendor feature checklists. Leaving Dataminr because an enterprise renewal no longer fits the security budget is a very different problem from leaving because your desk wants human journalist verification, self-serve webhook ingestion, or open-source provenance.',
      'Evaluate how each alternative handles alert noise and corroboration. Black-box urgency scores look fast in a sales demo, but analysts still have to verify whether a single unverified social post or multiple independent outlets reported the incident before escalating to leadership. Check whether every alert links directly to the primary source and discloses publisher reliability.',
      'Run the candidate tool in parallel for at least one full week on your core countries and event categories: measure alert volume, channel delivery into Slack, Microsoft Teams, email, or signed webhooks, developer integration time, and total annual cost at your actual seat count.',
    ],
    evaluationCriteria: [
      ['Cost and procurement speed', 'Check whether prices and quotas are published for self-serve signup.'],
      ['Verification model', 'Decide between journalist-verified alerts (Factal), proprietary AI detection (Dataminr), or attributed multi-publisher feeds (World Monitor).'],
      ['Alert routing and webhooks', 'Test Slack, Teams, email, and signed webhook delivery end to end.'],
      ['API and AI agent support', 'Confirm REST, SDK, and MCP availability if alerts feed internal automation.'],
    ],
    switchHeading: 'What to do before switching from Dataminr',
    switchProse: [
      'Inventory every downstream alert recipient, escalation rule, webhook consumer, and contractual SLA obligation before cancelling Dataminr. Rebuild the same country, event-type, and severity rules in the replacement and run both systems in parallel for at least one full week so real operators can compare signal coverage, false-positive volume, and acknowledgement speed.',
      'Verify that an operator can receive an alert in Slack, Microsoft Teams, email, or an internal queue, open the linked primary report, assess source tier and independent publisher count, and escalate cleanly. Keep your existing Dataminr workflow active until the replacement passes those operational checks.',
      'Stay with Dataminr if facility radius geofences, response playbooks, and a published availability SLA are mandatory security requirements; switch to World Monitor when transparent self-serve pricing, country-level alert routing, and REST/SDK/MCP data access fit the job.',
    ],
    methodologyProse: methodology('Dataminr corporate security and SLA pages, Factal, Liveuamap, and Recorded Future were reviewed from public documentation on 18 October 2026.'),
    usageHeading: 'How to use this Dataminr alternatives guide',
    usageProse: [
      'Choose World Monitor when contract cost, self-serve alert routing, and API/MCP access drive the switch; choose Factal when 24/7 journalist verification of every incident is mandatory; choose Liveuamap for low-cost regional conflict map reading; choose Recorded Future when enterprise cyber threat intelligence must sit beside geopolitical alerts; or stay with Dataminr for SLA-backed facility detection.',
      'Use the universal matrix and workflow grid above to document exactly what you are trading off—especially verification model, geofencing granularity, and SLA terms—before taking a recommendation to procurement or security leadership.',
    ],
    whyWeWinBody: [
      `World Monitor is the transparent, self-serve alternative to enterprise alerting retainers. Anyone can open the live multi-domain map free across ${PROVIDER_COUNT} active providers and ${CHOKEPOINT_COUNT} maritime chokepoints, then add Pro alert rules ($39.99/mo) to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks without a sales call.`,
      'Every news alert links directly to the original report with its source name and independent publisher count, while the News panel and free get_sources MCP tool expose outlet editorial tier and propaganda-risk badges—giving analysts auditable provenance instead of a black-box score, with REST API Starter ($99.99/mo), SDKs, CLI, and MCP on the same live feeds.',
    ],
    extraFaqs: [
      ['Does World Monitor have an enterprise availability SLA like Dataminr?', 'Standard self-serve plans do not include a contractual SLA; SLA guarantees are available by Enterprise contract.'],
      ['Can World Monitor geofence alerts around a specific office address?', 'No. World Monitor alert rules are scoped by country, event type, severity, and monitored maritime chokepoints rather than street-address radii.'],
      ['How does World Monitor help verify breaking news alerts?', 'Delivered alerts link to the primary report with the source name and state how many independent publishers carry the story, while the News panel and get_sources MCP tool display each outlet\'s editorial tier and propaganda-risk band.'],
      ['Does Dataminr publish list pricing?', 'No. Dataminr pricing is enterprise-negotiated and undisclosed publicly.'],
      ['Which Dataminr alternative includes an MCP server for AI agents?', 'World Monitor includes MCP access starting with a free cached quota and full access on Pro ($39.99/mo). Recorded Future offers hosted MCP for licensed enterprise customers.'],
      ['How do Dataminr alternatives compare for small teams without a 24/7 SOC?', 'Self-serve tools like World Monitor let a small team configure country and severity rules in minutes and receive scheduled daily or twice-daily digests alongside critical real-time alerts, avoiding the seat minimums and procurement cycles of enterprise alerting suites.'],
      ['Can I ingest breaking alerts into my own SIEM or internal dashboard?', 'World Monitor Pro and API plans deliver HMAC-SHA256 signed webhooks alongside REST API endpoints, Python/Go/Ruby SDKs, and MCP so internal receivers can verify signatures and route alerts into any downstream queue.'],
      ['How long does it take to pilot World Monitor alongside Dataminr?', 'You can open the public dashboard immediately with no signup and configure Pro country, event-type, and severity alert rules in under ten minutes, making a one-week parallel trial straightforward with zero procurement delay.'],
      ['Where can analysts check outlet reliability badges?', 'The News panel displays each outlet\'s editorial tier (1 to 4) and propaganda-risk band, and developers can query those labels programmatically for any outlet via the free get_sources MCP tool; delivered alerts carry the source name, report link, and independent publisher count.'],
    ],
  },

  'factal-alternatives': {
    heading: 'Why teams look for a Factal alternative',
    headingProse: [
      'Factal does not publish its team fee, so smaller teams cannot see the cost before a sales call. Other teams want to write their own alert rules into Slack, Teams, or signed webhooks, or want wider coverage beyond physical incidents—including maritime chokepoints, aviation, cyber, and markets.',
      'Be honest about the verification tradeoff: none of the alternatives on this page put a 24/7 journalist desk behind every incident alert. Stay with Factal if human verification before action is non-negotiable.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor publishes all prices on /pro and opens free with no account across ${PROVIDER_COUNT} active providers and ${CHOKEPOINT_COUNT} maritime chokepoints. Pro alert rules filter by event type, severity, and country and deliver to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks.`,
          'Developers get REST API, Python/Go/Ruby SDKs, an npm CLI, and MCP access. Event history is retained for 180 days (versus Factal\'s archive back to 2018), and each outlet carries editorial tier and propaganda-risk labels.',
        ],
        pros: [
          'Published self-serve pricing, customizable multi-channel alert rules, and signed webhooks.',
          'Fuses incidents with shipping chokepoints, aviation, outages, cyber, and markets plus REST/SDK/MCP.',
        ],
        cons: [
          'No 24/7 human journalist desk verifying each alert; no office/traveler proximity geofencing.',
          '180-day event history versus Factal\'s archive back to 2018.',
        ],
        bestFor: 'Teams wanting published pricing, self-serve alert routing, multi-domain context, and API/MCP.',
        skipIf: 'You act immediately on alerts without reading the source and require 24/7 journalist verification.',
      },
      {
        name: 'Dataminr',
        paragraphs: [
          'Dataminr provides proprietary real-time detection on public and social data with a published enterprise availability SLA and corporate facility playbooks.',
          'It does not publish list pricing, so it solves enterprise SLA and facility workflow requirements rather than price visibility.',
        ],
        pros: [
          'Enterprise SLA, facility monitoring workflows, and proprietary social-signal detection.',
        ],
        cons: [
          'Undisclosed enterprise pricing and no 24/7 journalist verification chat.',
        ],
        bestFor: 'Large enterprises requiring a contractual SLA and facility response playbooks.',
        skipIf: 'Price transparency or self-serve onboarding is your primary goal.',
      },
      {
        name: 'Liveuamap',
        paragraphs: [
          'Liveuamap is a geolocated conflict and breaking-news map with a free tier and low published individual plan prices, suited for manual reading rather than team alert routing.',
        ],
        pros: [
          'Free tier and lowest published paid price for a regional conflict map.',
        ],
        cons: [
          'No human verification desk and no documented Slack/Teams/webhook alert routing.',
        ],
        bestFor: 'Individual analysts tracking regional conflict updates on a minimal budget.',
        skipIf: 'You need automated team alerts, webhooks, or multi-domain intelligence.',
      },
    ],
    workflowGrid: [
      ['Self-serve alerts, webhooks & MCP at published prices', 'World Monitor', 'Published pricing, Slack/Teams/HMAC webhooks, multi-domain map & API', 'Liveuamap'],
      ['Journalist-verified proximity alerts + editor chat', 'Factal', '24/7 journalist verification, unlimited-user flat fee, free for eligible NGOs', 'Dataminr'],
      ['Enterprise SLA + facility response playbooks', 'Dataminr', 'Published SLA and corporate security workflows', 'Factal'],
      ['Low-cost regional conflict map', 'Liveuamap', 'Focused regional conflict feed at low published individual pricing', 'World Monitor'],
    ],
    evaluationHeading: 'How to evaluate Factal alternatives',
    evaluationProse: [
      'Start by testing whether your team genuinely requires human journalists to verify every breaking alert before it hits chat, or whether source-linked alerts displaying the source name and independent publisher count—paired with outlet editorial tiers (1 to 4) in the News panel and get_sources MCP tool—give your analysts enough context to judge rapidly.',
      'For small security teams, macro analysts, and developers, Factal\'s unpublished flat team fee can be hard to benchmark without a sales cycle, and Factal focuses strictly on physical incidents rather than maritime chokepoint transits, aviation disruptions, sovereign macro risk, or financial markets. Conversely, for large newsrooms and global corporate security operations with dozens of seats, Factal\'s unlimited-user flat fee and 24/7 editor chat can deliver strong value once quoted.',
      'Compare alert delivery channels (Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks), developer integration effort (REST, SDKs, CLI, and MCP), historical retention (World Monitor\'s 180-day event history versus Factal\'s archive back to 2018), and total annual spend at your exact team size.',
    ],
    evaluationCriteria: [
      ['Human verification vs source provenance', 'Decide if an editor must verify every alert before delivery or if source links + publisher counts suffice.'],
      ['Published pricing vs team quote', 'Confirm whether self-serve transparent pricing fits your budget without sales procurement.'],
      ['Alert channels and webhooks', 'Verify native Slack, Teams, email, and signed webhook routing.'],
      ['Domain breadth', 'Check whether you need maritime, aviation, cyber, and markets alongside physical incidents.'],
    ],
    switchHeading: 'What to test before leaving Factal',
    switchProse: [
      'List every office, store, traveler region, event type, and recipient currently wired into Factal. Rebuild those watches as World Monitor country, event-type, severity, and chokepoint alert rules, and run both platforms in parallel for at least one week.',
      'At the end of the trial week, count three concrete numbers: how many actionable alerts each tool delivered, how many required manual source checking by an analyst, and how many critical events arrived late or missed entirely. Also verify whether your team needs historical incident lookups beyond World Monitor\'s 180-day event history window (versus Factal\'s archive back to 2018).',
      'Keep Factal if human journalist verification before action and 24/7 editor chat are essential to your security desk; switch to World Monitor when published pricing, customizable chat/webhook routing, multi-domain context, and API/MCP access outweigh human pre-verification.',
    ],
    methodologyProse: methodology('Factal public product, ROI, NGO, and API pages were reviewed on 16–18 October 2026 alongside Dataminr and Liveuamap documentation.'),
    usageHeading: 'How to use this Factal alternatives guide',
    usageProse: [
      'Pick World Monitor when published pricing, self-serve alert rules, Slack/Teams/HMAC webhook delivery, multi-domain context, and API/MCP access matter most; pick Dataminr when an enterprise availability SLA and facility response playbooks are required; pick Liveuamap for low-cost regional conflict map reading; or stay with Factal when 24/7 journalist verification and proximity alerts around offices and travelers are non-negotiable.',
      'If you represent an eligible life-saving NGO focused on disaster response, humanitarian aid, or human rights, check Factal\'s free NGO program before switching on cost alone, and pair it with World Monitor\'s free map for maritime, aviation, outage, and macro context.',
    ],
    whyWeWinBody: [
      `World Monitor gives teams transparent pricing and self-serve control that sales-gated alerting desks do not. Open the free map across ${PROVIDER_COUNT} active providers and ${CHOKEPOINT_COUNT} maritime chokepoints with no account, then add Pro ($39.99/mo) for real-time alert rules and scheduled digests to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks.`,
      'Every news alert links directly to its original report with the source name and independent publisher count (while editorial tier 1–4 and propaganda-risk labels live in the News panel and free get_sources MCP tool), and REST API Starter ($99.99/mo), Python/Go/Ruby SDKs, the npm CLI, and hosted MCP expose the same live intelligence to internal tools and AI agents.',
    ],
    extraFaqs: [
      ['How far back does World Monitor event history go compared to Factal?', 'World Monitor retains structured event history for 180 days, while Factal documents an incident archive back to 2018.'],
      ['Is Factal free for NGOs?', 'Yes. Factal documents free unlimited service for eligible life-saving NGOs focused on disaster response, humanitarian aid, or human rights.'],
      ['Does World Monitor alert on maritime chokepoints?', 'Yes. World Monitor tracks live vessel transits and disruption signals across all monitored maritime chokepoints alongside country alert rules.'],
      ['Can I verify World Monitor webhook payloads cryptographically?', 'Yes. World Monitor webhooks are signed with HMAC-SHA256 so downstream receivers can verify payload authenticity.'],
      ['Does Factal offer an MCP server?', 'We have not verified a public MCP server for Factal. World Monitor includes MCP access from a free cached quota up through Pro and API plans.'],
      ['How does World Monitor compare with Factal for multi-domain supply-chain monitoring?', 'World Monitor fuses live AIS vessel transits across monitored maritime chokepoints, aviation delays, power and internet outages, sanctions, and commodity markets alongside breaking news—domains outside Factal\'s physical-incident scope.'],
      ['Can a solo analyst or small desk start without a sales call?', 'Yes. World Monitor opens free with no account and activates Pro ($39.99/mo), Pro Business ($49.99/mo), and API Starter ($99.99/mo) self-serve, while Liveuamap also publishes self-serve tiers. Factal requires requesting a 30-day trial and team quote.'],
      ['When should a team keep Factal instead of switching?', 'Keep Factal when operators must act on proximity alerts around offices, stores, or travelers without time to inspect raw sources, or when an eligible life-saving NGO qualifies for Factal\'s free unlimited service.'],
      ['How does World Monitor deliver breaking alerts without a mobile app lock-in?', 'World Monitor Pro routes alerts directly into the channels teams already monitor—Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks—so operators do not need to adopt a separate proprietary inbox. Pro Business ($49.99/mo) licenses company and client reporting with CSV, JSON, and PDF exports, while API Business ($299.99/mo) adds R1–R3 customer redistribution rights and five Pro seats so engineering and security teams can build custom incident workflows on the same live data feed.'],
    ],
  },

  'gdelt-alternatives': {
    heading: 'Why teams look for a GDELT alternative',
    headingProse: [
      'The GDELT Project is free, open, and updates every 15 minutes, which makes it invaluable for macro media-volume research—and notoriously noisy for operational monitoring. Because GDELT builds event rows from news articles, one incident reported by fifty outlets can arrive as fifty rows, and extracted locations can reflect places mentioned in prose rather than where the event occurred.',
      'There are three clean ways out: keep GDELT with a managed cleaning layer (GDELT Cloud), move to a platform that clusters multi-outlet stories with original links and source tiers (World Monitor or Event Registry), or move to researcher-coded conflict datasets (UCDP or ACLED) and accept publication lag.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor groups headlines from multiple outlets covering the same story into a single cluster with the primary link, up to eight outlets with editorial tier badges, and an independent publisher count. Grouped clusters are queryable via the get_news_clusters MCP tool, while the REST feed digest (listFeedDigest) returns the underlying individual headlines with their links and corroboration counts across ${PROVIDER_COUNT} active providers.`,
          'Stored history records across conflict, unrest, maritime, cyber, and other domains are retained for 180 days with stable IDs. News clusters cover a rolling 96-hour window with no long-term archive, and GDELT-derived unrest rows remain clearly labelled as low-confidence media signals.',
        ],
        pros: [
          'Multi-outlet story clustering with primary report links, editorial tier badges, and independent publisher counts.',
          'Free live multi-domain map plus published pricing for alert rules, REST API, SDKs, and MCP.',
        ],
        cons: [
          '96-hour news cluster window and 180-day event history do not replace GDELT\'s multi-decade archive back to 1979.',
          'Aggregates published reports without human ground-truth verification.',
        ],
        bestFor: 'Analysts and developers who want deduplicated live stories with source links, alerts, and multi-domain context.',
        skipIf: 'You need multi-decade historical news volume analysis back to 1979.',
      },
      {
        name: 'GDELT Cloud',
        paragraphs: [
          'GDELT Cloud recodes the public GDELT article stream into structured geopolitical events, clustered stories, and linked entities under its own taxonomy. Event search returns the linked story and source articles.',
          'Its documentation notes consistently coded history starting in March 2026, so it complements rather than replaces raw GDELT\'s legacy archive.',
        ],
        pros: [
          'Managed deduplication and entity coding built directly on the GDELT stream with linked source articles.',
        ],
        cons: [
          'Requires a paid plan/API key and consistently coded history only begins in March 2026.',
        ],
        bestFor: 'Teams that want to stay in the GDELT ecosystem with cleaning and clustering handled for them.',
        skipIf: 'You want a free multi-domain live dashboard or multi-decade cleaned history.',
      },
      {
        name: 'Event Registry (NewsAPI.ai)',
        paragraphs: [
          'Event Registry (sold as NewsAPI.ai) groups global news articles into events via a REST API, with free registration test tokens and paid ongoing plans.',
          'It is a general news API rather than a specialized geopolitical risk or maritime platform, so you supply your own risk taxonomy.',
        ],
        pros: [
          'Dedicated global news API that groups articles into events out of the box.',
        ],
        cons: [
          'General news focus with no conflict indices, maritime AIS, or geopolitical dashboard.',
        ],
        bestFor: 'Developers needing a general-purpose deduplicated news event API.',
        skipIf: 'You need geopolitical risk scoring, conflict layers, or maritime/infrastructure context.',
      },
      {
        name: 'UCDP and ACLED',
        paragraphs: [
          'UCDP (free API with an access token) and ACLED (tiered myACLED access) remove duplicates by design because researchers code what counts as one distinct conflict event with coordinates, fatality estimates, and source citations.',
          'Neither is a real-time feed: UCDP publishes monthly Candidate and annual GED releases, and ACLED runs on a weekly coding cycle.',
        ],
        pros: [
          'Human researcher-coded deduplication and academic-grade historical archives.',
        ],
        cons: [
          'Not real time; ACLED commercial use requires a paid license.',
        ],
        bestFor: 'Quantitative conflict researchers who need clean, reproducible event counts.',
        skipIf: 'You need live operational monitoring or breaking-event alerts.',
      },
    ],
    workflowGrid: [
      ['Deduplicated live stories with source tiers & alerts', 'World Monitor', 'Multi-outlet story clusters, primary links, free map, MCP & REST API', 'GDELT Cloud'],
      ['Managed cleaning directly on the GDELT stream', 'GDELT Cloud', 'Recodes GDELT articles into clustered events and entities', 'Event Registry'],
      ['Researcher-coded conflict event deduplication', 'UCDP / ACLED', 'Human-coded events eliminate media duplication by design', 'World Monitor'],
      ['Multi-decade global media volume research', 'GDELT Project', 'Free BigQuery archive back to 1979 with 15-minute global batches', 'GDELT Cloud'],
    ],
    evaluationHeading: 'How to evaluate GDELT alternatives',
    evaluationProse: [
      'Pull a concrete sample of the exact GDELT rows your pipeline struggles with—for example, a 48-hour window around a regional escalation or port disruption—and write down the ground-truth count of distinct incidents and primary source URLs you expect.',
      'Run the same window through the candidate alternative and inspect four engineering criteria: whether duplicate articles from syndicated wires merge cleanly into one story cluster, whether every returned item links to an openable report with outlet quality metadata, whether the retention window matches your query horizon (96-hour clusters and 180-day event history versus multi-decade archives), and whether the commercial license permits your intended internal or customer-facing use.',
    ],
    evaluationCriteria: [
      ['Deduplication method', 'Compare automated headline clustering (World Monitor, GDELT Cloud, Event Registry) against researcher coding (UCDP, ACLED).'],
      ['Source-link provenance', 'Verify whether each returned record carries the original article URL and publisher quality metadata.'],
      ['Retention and history', 'Match 96-hour clusters / 180-day history against multi-decade archive requirements.'],
      ['Redistribution rights', 'Confirm whether your tier permits internal tools only or customer-facing redistribution (R1–R3 on World Monitor API Business).'],
    ],
    switchHeading: 'What to test before migrating off raw GDELT',
    switchProse: [
      'Because World Monitor\'s news cluster window is 96 hours with no long-term news archive, collect live clusters forward over a full week rather than trying to backfill last month. Take a representative sample of the raw GDELT rows your pipeline currently ingests, write down the ground-truth count of distinct incidents and expected source URLs, and score each candidate alternative against that benchmark.',
      'Check three technical details before cutting over: whether duplicate articles from syndicated wires merge cleanly into one story, whether every returned record links back to an openable primary report (note that World Monitor history records for GDELT unrest, UCDP conflict, cyber, and maritime carry no sourceUrl when the upstream feed omits one), and whether the commercial license covers internal automation or customer-facing redistribution.',
      'Most engineering teams keep raw GDELT in BigQuery for multi-decade historical backfills and macro volume studies while moving live alerting, executive dashboards, and AI agent MCP feeds onto World Monitor clusters or GDELT Cloud.',
    ],
    methodologyProse: methodology('GDELT Project, GDELT Cloud, Event Registry (NewsAPI.ai), UCDP API, and ACLED documentation were reviewed on 26 November 2026.'),
    usageHeading: 'How to use this GDELT alternatives guide',
    usageProse: [
      'Choose World Monitor when you want live clustered stories with original links, editorial tier badges, independent publisher counts, alert routing, and multi-domain map context; choose GDELT Cloud when you want a managed recoding layer on top of GDELT\'s own stream; choose Event Registry (NewsAPI.ai) for a general-purpose news event API; and choose UCDP or ACLED when researcher-coded conflict datasets are required.',
      'Treat raw GDELT, live news clusters, and researcher-coded event datasets as complementary layers rather than drop-in substitutes: each optimizes a different point on the tradeoff between real-time speed, deduplication accuracy, and historical depth.',
    ],
    whyWeWinBody: [
      `World Monitor solves GDELT\'s signal-to-noise problem for live operational monitoring and AI agents. Instead of fifty duplicate rows for one story, news clusters group multi-outlet coverage across ${PROVIDER_COUNT} active providers, attach editorial tier and propaganda-risk badges alongside the primary report link, and report how many independent publishers carry the story.`,
      'You can inspect clusters on the free no-signup dashboard, query get_news_clusters and get_sources over MCP, pull individual headlines with corroboration counts from the REST feed digest (listFeedDigest) plus 180-day event history, or route filtered alerts to Slack, Teams, Discord, Telegram, email, and HMAC-SHA256 signed webhooks.',
    ],
    extraFaqs: [
      ['How long does World Monitor retain news clusters and event history?', 'World Monitor keeps news clusters for 96 hours and structured event history across conflict, unrest, maritime, cyber, and other domains for 180 days.'],
      ['Which MCP tool returns deduplicated news clusters in World Monitor?', 'The get_news_clusters MCP tool returns grouped stories with primary headlines, links, outlet tiers, and corroboration counts; get_sources is free and returns outlet reliability labels.'],
      ['Why do World Monitor unrest rows still look noisier than news clusters?', 'GDELT-derived unrest rows are served as low-confidence media signals over a short window; news clusters are the deduplicated multi-outlet product.'],
      ['Does Event Registry cover geopolitical risk indices or AIS shipping?', 'No. Event Registry (NewsAPI.ai) is a general news-grouping API without maritime AIS, conflict indices, or geopolitical map layers.'],
      ['Can I redistribute World Monitor API outputs in my own app?', 'Yes, on API Business ($299.99/mo), which includes R1–R3 redistribution rights (derived facts/scores, structured events, and attributed snippets up to 200 chars for 30 days; OpenSky excluded).'],
      ['How does GDELT Cloud differ from the free GDELT Project?', 'GDELT Cloud is a separate commercial service that recodes the public GDELT article stream into clustered stories and structured events with consistently coded history from March 2026, whereas the free GDELT Project serves raw 15-minute batches and BigQuery archives back to 1979.'],
    ],
  },

  'recorded-future-alternatives': {
    heading: 'Why teams look for a Recorded Future alternative',
    headingProse: [
      'Teams usually leave Recorded Future over cost or module scope. Many organizations license its Geopolitical Intelligence module without needing its enterprise cyber threat investigation stack, or want self-serve alert routing and API access without a module-by-module enterprise negotiation.',
      'Be explicit about scope before migrating: a geopolitical monitoring platform replaces geopolitical awareness and country risk alerts, not dark-web cyber threat intelligence, IOC enrichment, or SIEM/SOAR investigations.',
    ],
    competitorProfiles: [
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor publishes all self-serve prices on /pro ($0 dashboard, $39.99/mo Pro, $99.99/mo API Starter) with no sales negotiation. One map covers conflict, protests, ${CHOKEPOINT_COUNT} maritime chokepoints, aviation, infrastructure outages, hazards, public cyber indicators, and markets across ${PROVIDER_COUNT} active providers.`,
          'Pro delivers country and severity alert rules to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 webhooks, and includes MCP access alongside REST API and SDK plans.',
        ],
        pros: [
          'Published self-serve pricing, instant access, multi-domain geopolitical coverage, and hosted MCP + REST API.',
          'Transparent source catalog with editorial tier and propaganda-risk labels on every news outlet.',
        ],
        cons: [
          'Not a replacement for Recorded Future\'s enterprise cyber Threat Intelligence module, dark-web collection, or SIEM investigations.',
          'Country-scoped alerts without facility radius geofencing or a standard-tier SLA.',
        ],
        bestFor: 'Teams replacing Recorded Future\'s Geopolitical Intelligence module on cost and self-serve speed.',
        skipIf: 'Your SOC depends on Recorded Future Threat Intelligence for cyber investigations and IOC enrichment.',
      },
      {
        name: 'Dataminr',
        paragraphs: [
          'Dataminr focuses on proprietary real-time event detection around corporate people and facilities with an enterprise availability SLA.',
          'It is another enterprise contract, so it solves physical alerting scope rather than reducing procurement cost.',
        ],
        pros: [
          'Real-time facility detection with an enterprise SLA and security playbooks.',
        ],
        cons: [
          'Undisclosed enterprise pricing and no cyber threat investigation suite.',
        ],
        bestFor: 'Corporate security teams prioritizing SLA-backed physical event detection.',
        skipIf: 'You are leaving Recorded Future to get published pricing or self-serve access.',
      },
      {
        name: 'Factal',
        paragraphs: [
          'Factal pairs AI detection with a 24/7 journalist desk verifying breaking physical incidents near offices and travelers, sold as an unpublished flat team fee with unlimited users and an incident API back to 2018.',
        ],
        pros: [
          'Human-verified breaking incident alerts and unlimited-user flat team pricing.',
        ],
        cons: [
          'Price is not published and it does not provide cyber threat intelligence.',
        ],
        bestFor: 'Teams wanting journalist-verified physical incident alerts.',
        skipIf: 'You need published pricing, MCP access, or cyber threat intelligence.',
      },
      {
        name: 'Crisis24',
        paragraphs: [
          'Crisis24 Horizon targets travel risk management, people visibility, mass notification, and 24/7 assistance for organizations with duty-of-care obligations.',
        ],
        pros: [
          'Full traveler communication, visibility, and contracted assistance.',
        ],
        cons: [
          'Enterprise quote pricing; built for travel duty of care rather than cyber or API-first geopolitical intel.',
        ],
        bestFor: 'Organizations where traveler tracking and assistance are the primary need.',
        skipIf: 'You only need geopolitical monitoring, alerts, and developer APIs.',
      },
    ],
    workflowGrid: [
      ['Geopolitical monitoring, alerts & MCP at published prices', 'World Monitor', '$0 map, $39.99/mo Pro alerts + MCP, $99.99/mo REST API', 'Factal'],
      ['Enterprise cyber threat intelligence & SIEM enrichment', 'Recorded Future', 'Dedicated Threat Intelligence module, dark-web/IOC enrichment, licensed MCP', 'World Monitor (public cyber feeds only)'],
      ['Journalist-verified physical incident alerts', 'Factal', '24/7 editorial verification near offices and travelers', 'Dataminr'],
      ['Traveler duty of care & contracted assistance', 'Crisis24', 'Traveler visibility, mass notification, and 24/7 assistance', 'International SOS'],
    ],
    evaluationHeading: 'How to evaluate Recorded Future alternatives',
    evaluationProse: [
      'Audit which Recorded Future modules, API endpoints, licensed MCP tools, and SIEM/SOAR integrations your team actually consumed over the past two quarters. In many enterprises, security teams renew bundled geopolitical seats that are only used for executive country briefs, conflict maps, and weekly disruption digests—jobs that do not require an enterprise cyber-investigation contract.',
      'Separating geopolitical situational awareness from SOC cyber threat intelligence gives procurement real leverage. Evaluate whether a self-serve platform with disclosed upstream sources, published pricing, and native Slack/Teams/webhook routing covers the geopolitical desk while letting your SOC keep only the dedicated cyber modules it truly needs.',
      'If your security operations center actively depends on Recorded Future dark-web monitoring, malware and vulnerability intelligence, or automated IOC enrichment inside a SIEM, keep the cyber module or benchmark dedicated threat-intelligence vendors separately rather than expecting a geopolitical monitor to replace cyber investigation.',
    ],
    evaluationCriteria: [
      ['Geopolitical vs cyber scope', 'Verify whether you are replacing geopolitical awareness only or full SOC cyber threat intelligence.'],
      ['Pricing and contract friction', 'Compare published self-serve tiers against multi-module enterprise renewals.'],
      ['API, webhook, and MCP coverage', 'Check whether your AI agents and automations can migrate cleanly to REST, SDKs, and MCP.'],
      ['Source transparency', 'Confirm whether upstream feeds and outlet tiers are disclosed rather than opaque.'],
    ],
    switchHeading: 'What to check before leaving Recorded Future',
    switchProse: [
      'List every licensed Recorded Future module, API endpoint, MCP tool, and SIEM or SOAR security integration your team actually uses today. Map each requirement to a demonstrated replacement and run both systems in parallel before your enterprise renewal window opens.',
      'Separate geopolitical monitoring (country risk briefs, physical disruption alerts, supply-chain and chokepoint awareness) from cyber threat investigation (dark-web monitoring, IOC enrichment, malware and vulnerability intelligence). Where one essential cyber investigation still requires Recorded Future, trim unused geopolitical seats or modules rather than forcing an incomplete full migration.',
      'For teams whose primary usage is geopolitical risk monitoring, executive digests, and AI-agent MCP queries, World Monitor lets you stand up parallel country rules and MCP calls in minutes at published self-serve pricing without waiting on a multi-module quote.',
    ],
    methodologyProse: methodology('Recorded Future Geopolitical Intelligence, Threat Intelligence, and MCP documentation were reviewed alongside Dataminr, Factal, and Crisis24 on 18 October 2026.'),
    usageHeading: 'How to use this Recorded Future alternatives guide',
    usageProse: [
      'Pick World Monitor when you are replacing geopolitical monitoring and want published self-serve pricing, multi-channel alert routing, transparent source attribution, and hosted MCP; pick Dataminr when facility-level detection under a contractual SLA drives the purchase; pick Factal when 24/7 journalist verification of physical incidents is required; pick Crisis24 for traveler duty of care; or stay with Recorded Future when enterprise cyber threat investigation is the core job.',
      'Use the universal matrix and buying criteria above to separate cyber-SOC requirements from geopolitical-desk requirements before negotiating your next renewal.',
    ],
    whyWeWinBody: [
      `World Monitor delivers the geopolitical, maritime, aviation, infrastructure, and market intelligence surface without an enterprise cyber-module contract. The dashboard opens free across ${PROVIDER_COUNT} active providers and ${CHOKEPOINT_COUNT} maritime chokepoints, and Pro ($39.99/mo) adds multi-channel alert rules, scheduled AI digests, and hosted MCP access.`,
      'Developers, analysts, and AI-agent teams get published Pro Business ($49.99/mo), REST API Starter ($99.99/mo), and API Business ($299.99/mo) plans with Python/Go/Ruby SDKs, an npm CLI, and a fully disclosed source catalog rather than sales-gated module licensing.',
    ],
    extraFaqs: [
      ['Does Recorded Future have an MCP server?', 'Yes. Recorded Future documents hosted MCP tools scoped to a customer\'s licensed enterprise modules. World Monitor offers self-serve MCP starting with a free cached quota and full access on Pro.'],
      ['Does World Monitor include any cyber threat data?', 'Yes—public cyber indicators (such as abuse.ch Feodo Tracker and URLhaus), internet outages, and cyber news feeds—but not dark-web collection or enterprise SIEM enrichment.'],
      ['Can World Monitor replace Recorded Future for executive country briefs?', 'Yes. World Monitor provides Country Instability Index rankings, Resilience scores, live multi-domain maps, and scheduled AI digests linked to primary sources.'],
      ['How fast can a team switch geopolitical monitoring to World Monitor?', 'Immediately—the map requires no account and Pro/API plans activate self-serve without a sales cycle.'],
      ['What is the biggest tradeoff when leaving Recorded Future for World Monitor?', 'You give up enterprise cyber threat investigation, dark-web enrichment, and contracted analyst desks in exchange for published pricing, self-serve speed, and multi-domain open-source visibility.'],
      ['Does World Monitor support commercial team reporting and exports?', 'Yes. Pro Business ($49.99/mo) licenses company and client reporting with CSV, JSON, and PDF exports plus travel risk assessment drafts, and API Business ($299.99/mo) adds 5 Pro seats, shared team dashboards, and R1–R3 redistribution rights.'],
      ['How transparent are upstream sources compared to Recorded Future?', 'World Monitor publishes its full catalog of active providers on /sources/ and exposes editorial tier and propaganda-risk labels per outlet via the News panel and free get_sources MCP tool, whereas Recorded Future uses proprietary collection whose sources are not itemized publicly.'],
      ['Can a team pilot World Monitor before Recorded Future renewal?', 'Yes. Anyone can inspect the live dashboard free without an account, and Pro ($39.99/mo) or Pro Business ($49.99/mo) activates self-serve so analysts can benchmark geopolitical coverage, digests, and MCP tools well before contract renewal.'],
      ['How does World Monitor handle multi-domain geopolitical correlation compared to Recorded Future?', 'World Monitor plots conflict, maritime AIS transits, aviation notices, infrastructure outages, sanctions, and live financial markets on one real-time canvas with Country Instability Index and Resilience rankings, helping risk, strategy, and market teams trace physical disruptions straight to market and supply-chain exposure without negotiating separate enterprise intelligence modules, custom seat minimums, or annual multi-module contracts before testing the full workflow.'],
    ],
  },

  'worldmonitor-vs-crisis24': {
    heading: 'Monitoring platform or duty-of-care service?',
    headingProse: [
      'A travel manager needs to know which employees are exposed, message them directly, and arrange physical or medical evacuation. That is a human-staffed service behind the software. An analyst or small security team often only needs to monitor countries, prepare destination briefings, and route alerts to Slack or email.',
      'Crisis24 and World Monitor are built for those two distinct jobs. Comparing them honestly means separating always-on country intelligence from contracted traveler assistance.',
    ],
    competitorProfiles: [
      {
        name: 'Crisis24',
        paragraphs: [
          'Crisis24 Horizon documents integrated risk intelligence, travel risk management, people and site visibility, mass notification, and 24/7 medical and security assistance. Packages are quoted by contract.',
          'Choose Crisis24 when operational duty of care for traveling staff is the core requirement, and confirm exact assistance regions and response SLAs in the contract.',
        ],
        pros: [
          'Traveler tracking, mass notification to employees, 24/7 analyst desk, and contracted evacuation assistance.',
        ],
        cons: [
          'Enterprise quote pricing with no self-serve tier and no published public API/MCP price ladder.',
        ],
        bestFor: 'Corporate travel managers and duty-of-care teams responsible for locating and assisting staff.',
        skipIf: 'You only need country-level monitoring, destination briefings, and self-serve alert routing.',
      },
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor is a free live multi-domain map covering conflict, protests, shipping, aviation, outages, hazards, cyber, and markets across ${PROVIDER_COUNT} active providers. Pro ($39.99/mo) adds alert rules by country, event type, and severity routed to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 webhooks.`,
          'Developers get REST API, Python/Go/Ruby SDKs, an npm CLI, and MCP access at published prices. World Monitor offers no traveler tracking, no assistance centers, and no published availability SLA.',
        ],
        pros: [
          'Free no-signup dashboard, published paid pricing, multi-channel alert routing, and REST/SDK/MCP access.',
          'Combines conflict, aviation, maritime, outages, and markets on one transparent map.',
        ],
        cons: [
          'No traveler tracking, no mass notification to travelers, no assistance centers, and no published SLA.',
        ],
        bestFor: 'Analysts, small security teams, and developers needing country-level risk monitoring and alerts.',
        skipIf: 'Your organization requires traveler tracking or physical/medical assistance.',
      },
    ],
    workflowGrid: [
      ['Traveler tracking, mass notification & evacuation', 'Crisis24', 'Duty-of-care platform with people visibility and 24/7 assistance', 'International SOS'],
      ['Pre-trip destination briefings & country alerts', 'World Monitor', 'Free multi-domain map + Pro country alert rules and digests at published prices', 'Crisis24'],
      ['Routing country risk alerts to Slack/Teams/webhooks', 'World Monitor', 'Self-serve rules to chat, email, and HMAC-SHA256 webhooks without a sales call', 'Crisis24'],
      ['Programmatic geopolitical API & MCP for agents', 'World Monitor', 'Published REST, SDK, CLI, and MCP plans', 'Crisis24 (contract-dependent)'],
    ],
    evaluationHeading: 'How to choose between World Monitor and Crisis24',
    evaluationProse: [
      'Ask Crisis24 to demonstrate a real disruption affecting a named trip: the message sent to the traveler and the physical assistance handoff. In parallel, configure World Monitor alert rules for the same destination countries and compare what reaches your team\'s channels.',
      'Treat awareness and assistance as separate budget lines. Many organizations keep Crisis24 for enrolled travelers and run World Monitor for broader geopolitical, maritime, and infrastructure visibility across the whole company.',
    ],
    evaluationCriteria: [
      ['Duty-of-care obligation', 'If you must locate and evacuate travelers, Crisis24 is required.'],
      ['Alert destination', 'World Monitor excels at routing country alerts into Slack, Teams, email, and webhooks; Crisis24 targets travelers and security ops.'],
      ['Pricing and onboarding', 'World Monitor is free to open with published Pro/API pricing; Crisis24 requires a custom quote.'],
      ['Developer access', 'World Monitor publishes REST, SDKs, CLI, and MCP self-serve; confirm Crisis24 API terms in your contract.'],
    ],
    switchHeading: 'When teams pair both tools',
    switchProse: [
      'Teams rarely replace Crisis24\'s assistance centers with a dashboard. Instead, they either drop an unused Crisis24 intelligence-only tier for World Monitor, or pair Crisis24 (for traveler duty of care) with World Monitor (for always-on country, chokepoint, and market awareness).',
    ],
    methodologyProse: methodology('Crisis24 Horizon public documentation was reviewed on 2 October 2026 and World Monitor capabilities on 16–18 October 2026.'),
    usageHeading: 'How to use this Crisis24 comparison',
    usageProse: [
      'Pick Crisis24 when traveler visibility and contracted assistance are mandatory; pick World Monitor when country-level monitoring, pre-trip briefings, and self-serve alerts/API cover the job.',
    ],
    whyWeWinBody: [
      `World Monitor gives teams transparent, self-serve country risk awareness across ${PROVIDER_COUNT} active providers without paying for an enterprise assistance retainer they do not use.`,
      'Pro ($39.99/mo) delivers real-time alerts and scheduled digests to Slack, Teams, Discord, Telegram, email, or signed webhooks, and API/MCP plans expose the same live data to internal tools.',
    ],
    extraFaqs: [
      ['Did World Monitor benchmark alert speed against Crisis24?', 'No. This is a documentation-based comparison; evaluate source timestamps and your team\'s downstream action rather than assuming a measured latency advantage.'],
      ['Does World Monitor provide medical or security evacuation?', 'No. World Monitor has no assistance centers and does not dispatch physical or medical help.'],
      ['Can World Monitor generate travel risk assessment drafts?', 'Yes. Pro Business ($49.99/mo) and API Business ($299.99/mo) include travel risk assessment drafts in the dashboard and over MCP, clearly scoped as intelligence context rather than travel authorization.'],
      ['How are World Monitor news sources vetted?', 'Every outlet carries an editorial tier (1–4), propaganda-risk band, and state-affiliation badge where applicable, inspectable in the dashboard and via the free get_sources MCP tool.'],
      ['What alerts can I configure on World Monitor Pro?', 'Filter by country, event type, severity (all, high, or critical), and monitored chokepoints, delivered in real time or as daily, twice-daily, or weekly digests.'],
    ],
  },

  'worldmonitor-vs-factal': {
    heading: 'Journalist-verified alerts or self-serve multi-domain routing?',
    headingProse: [
      'A security team that closes a site or moves personnel immediately on an alert has a verification problem—a 24/7 journalist desk verifying each incident before delivery is worth paying for. A team watching multiple countries, routing developments into Slack or webhooks, and reading linked primary sources has a coverage and routing problem.',
      'Factal and World Monitor are built for those two distinct workflows, and this comparison separates them cleanly.',
    ],
    competitorProfiles: [
      {
        name: 'Factal',
        paragraphs: [
          'Factal uses AI detection followed by verification from a 24/7 team of journalists, notifying members when a verified incident occurs near their offices, stores, or travelers. Editors answer member questions in chat around the clock, and its REST API serves live and historical incident data back to 2018.',
          'Pricing is an unpublished flat team fee covering unlimited users and location assets, with a 30-day free trial and free unlimited service for eligible life-saving NGOs.',
        ],
        pros: [
          '24/7 journalist verification of every alert, editor chat, proximity alerts around sites/travelers, and incident archive back to 2018.',
          'Flat unlimited-user team pricing and free service for eligible life-saving NGOs.',
        ],
        cons: [
          'Team fee is not published publicly; no verified public MCP server; narrower domain scope than a full geopolitical/maritime/market map.',
        ],
        bestFor: 'Corporate security and NGO teams that need human-verified proximity alerts they can act on immediately.',
        skipIf: 'You need published self-serve pricing, multi-domain maritime/market context, or MCP access for AI agents.',
      },
      {
        name: 'World Monitor',
        paragraphs: [
          `World Monitor opens free with no account and publishes all paid prices on /pro. The map fuses conflict, protests, ${CHOKEPOINT_COUNT} maritime chokepoints, aviation, outages, hazards, cyber, and markets across ${PROVIDER_COUNT} active providers. Pro ($39.99/mo) delivers alert rules by country, event type, and severity to Slack, Microsoft Teams, Discord, Telegram, email, browser push, or HMAC-SHA256 signed webhooks.`,
          'News alerts include the source name, link to the original report, and state how many independent publishers carry each story; outlet editorial tiers (1–4) and propaganda-risk bands are visible in the News panel and via the free get_sources MCP tool. Developers get REST API, Python/Go/Ruby SDKs, an npm CLI, and MCP access, with 180-day structured event history.',
        ],
        pros: [
          'Published self-serve pricing ($0 map, $39.99/mo Pro, $99.99/mo API), native Slack/Teams/HMAC webhook routing, and MCP server.',
          `Broad multi-domain picture including live AIS at ${CHOKEPOINT_COUNT} chokepoints, aviation, cyber, and financial markets.`,
        ],
        cons: [
          'No 24/7 human journalist verification desk, no editor chat, and no street-address proximity geofencing.',
          '180-day event history versus Factal\'s incident archive back to 2018.',
        ],
        bestFor: 'Analysts, developers, and teams wanting published pricing, self-serve alert routing, multi-domain context, and MCP.',
        skipIf: 'You require a human journalist to verify every alert before your team acts.',
      },
    ],
    workflowGrid: [
      ['Human-verified incident alerts near offices & travelers', 'Factal', '24/7 journalist verification, editor chat, proximity geofencing', 'Dataminr'],
      ['Self-serve country alerts to Slack/Teams/webhooks', 'World Monitor', 'Published pricing, instant setup, HMAC-SHA256 signed webhooks & digests', 'Factal'],
      ['Multi-domain geopolitical, maritime & market map', 'World Monitor', `Free live map fusing ${CHOKEPOINT_COUNT} chokepoints, aviation, conflict, cyber & markets`, 'Factal (incidents only)'],
      ['AI agent integration via MCP & self-serve REST API', 'World Monitor', 'Hosted MCP (free cached tier + Pro) plus published REST API & SDKs', 'Factal REST API'],
    ],
    evaluationHeading: 'How to choose between World Monitor and Factal',
    evaluationProse: [
      'Request Factal\'s 30-day trial for the offices or traveler locations you protect, and in parallel set up World Monitor Pro alert rules for the same countries and event types. Ask Factal for its flat team fee in writing.',
      'After one week, compare how many alerts each tool sent, how many required manual verification, whether delivery landed in the chat or webhook channels your team uses, and whether your brief needs shipping, aviation, and markets beside physical incidents.',
    ],
    evaluationCriteria: [
      ['Verification requirement', 'Choose Factal when human journalist verification is mandatory before action; choose World Monitor when linked primary sources and publisher counts suffice.'],
      ['Pricing transparency', 'World Monitor publishes every tier self-serve; Factal requires a quote (or NGO eligibility).'],
      ['Alert scope', 'Factal geofences around offices and travelers; World Monitor scopes by country, event type, severity, and chokepoints.'],
      ['Archive and developer stack', 'Factal archives incidents back to 2018; World Monitor keeps 180-day event history and adds hosted MCP + SDKs.'],
    ],
    switchHeading: 'When teams use Factal and World Monitor together',
    switchProse: [
      'Security teams with high-stakes physical sites often keep Factal for journalist-verified proximity alerts around offices while using World Monitor for broader country instability, maritime chokepoint monitoring, market correlation, and AI-agent MCP workflows.',
    ],
    methodologyProse: methodology('Factal public about, ROI, NGO, partners, and API pages were reviewed on 16 October 2026 alongside World Monitor capabilities on 18 October 2026.'),
    usageHeading: 'How to use this Factal comparison',
    usageProse: [
      'Pick Factal for verified proximity alerts and 24/7 editor chat; pick World Monitor for published pricing, self-serve alert routing to chat and webhooks, multi-domain intelligence, and MCP.',
    ],
    whyWeWinBody: [
      `World Monitor wins on transparent self-serve pricing, multi-domain breadth across ${PROVIDER_COUNT} active providers, and developer/AI-agent reach via REST, SDKs, HMAC-SHA256 webhooks, and MCP.`,
      'Where Factal focuses exclusively on verified physical incidents behind an unpublished team quote, World Monitor lets anyone open the live map free and activate multi-channel alerts in minutes.',
    ],
    extraFaqs: [
      ['Does World Monitor have 24/7 editor chat like Factal?', 'No. World Monitor does not staff a 24/7 journalist verification or editor chat desk.'],
      ['How does World Monitor indicate whether a breaking story is corroborated?', 'Delivered news alerts and digests include the source name, report link, and independent publisher count (when known), while the News panel and free get_sources MCP tool display each outlet\'s editorial tier (1–4) and propaganda-risk band.'],
      ['What is World Monitor\'s event history window compared to Factal?', 'World Monitor retains structured event history for 180 days; Factal documents an incident archive back to 2018.'],
      ['Does Factal integrate with Everbridge or International SOS?', 'Yes. Factal\'s public partners page lists integrations with Everbridge, International SOS, Esri ArcGIS, Ontic, and others.'],
      ['Can I use World Monitor with Claude or ChatGPT via MCP?', 'Yes. World Monitor provides a hosted MCP server (5 free cached calls/day on a free account, expanding on Pro and API plans). Factal MCP status is unverified.'],
    ],
  },
};
