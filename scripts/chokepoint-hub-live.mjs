// The live parts of the /chokepoints/ hub, rendered by ONE set of functions
// for both the corpus build (the frozen weekly pulse) and the routing
// middleware (the current public reading at request time). Without the
// middleware path the hub kept quoting its weekly snapshot (Hormuz 90 on Nov
// 30) while the detail pages and the dashboard showed the current score.
//
// The reading appears in four places: the FAQ answers, the status table, the
// FAQPage JSON-LD and the ItemList JSON-LD. The swap updates all of them or
// none, so the page never states two readings at once.
//
// Pure module: no Node or DOM APIs, so middleware.ts can bundle it.

import {
  OBSERVED_EVIDENCE,
  escapeHtml,
  formatScore,
  formatStaticDateTime,
} from './crawlable-chokepoint-live.mjs';
import { chokepointStatusViewModel } from './crawlable-live-tools.mjs';

export const CHOKEPOINT_HUB_LIVE_SLUG = 'chokepoint-hub';
export const CHOKEPOINT_HUB_SOURCE_SLUG = 'chokepoint-hub-source';

const HUB_HEAD_META_TAGS = [
  ['name', 'description', 'description'],
  ['property', 'og:title', 'title'],
  ['property', 'og:description', 'description'],
  ['name', 'twitter:title', 'title'],
  ['name', 'twitter:description', 'description'],
];

function replaceExactlyOnce(html, pattern, replacement) {
  const matches = html.match(new RegExp(pattern.source, 'g'));
  if (matches?.length !== 1) return null;
  return html.replace(pattern, () => replacement);
}

/**
 * Page title and description/lede for `/chokepoints/`. The built fallback
 * labels itself as a dated weekly snapshot; live wording applies only after
 * the request-time middleware swap succeeds.
 */
export function chokepointHubHead({ count, live = false, capturedAt = '' }) {
  if (live) {
    return {
      title: 'Maritime Chokepoints: Live Shipping Status | World Monitor',
      description: `Live status of the ${count} maritime chokepoints, from Hormuz, Suez and Bab el-Mandeb to Malacca and Panama: disruption scores, AIS congestion and last-update times.`,
    };
  }
  return {
    title: `Maritime Chokepoints (${capturedAt}) | World Monitor`,
    description: `Weekly snapshot of the ${count} maritime chokepoints (${capturedAt}), from Hormuz, Suez and Bab el-Mandeb to Malacca and Panama: disruption scores and AIS congestion.`,
  };
}

/**
 * Rewrites the `<title>`, meta/OG/Twitter tags, and `<p class="lede">` of the
 * built `/chokepoints/` page. All or nothing: returns null if any tag is
 * missing or repeated.
 */
export function replaceChokepointHubHead(html, { title, description }) {
  let next = replaceExactlyOnce(html, /<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`);
  for (const [attribute, key, field] of HUB_HEAD_META_TAGS) {
    if (next === null) return null;
    const value = field === 'title' ? title : description;
    next = replaceExactlyOnce(
      next,
      new RegExp(`<meta ${attribute}="${key}" content="[^"]*">`),
      `<meta ${attribute}="${key}" content="${escapeHtml(value)}">`,
    );
  }
  if (next === null) return null;
  return replaceExactlyOnce(next, /<p class="lede">[^<]*<\/p>/, `<p class="lede">${escapeHtml(description)}</p>`);
}

// The three terms of the published disruption score, in formula order, named
// once so no surface has to restate them. Every label must say enough for a
// reader to map it onto a metric we publish: an anomaly bonus named without its
// source is what left a war-zone score of 70 unreconstructable from the page
// showing it (#7614). The hub FAQ renders from this list (here, so the middleware can too); the methodology page,
// the blog explainer and the detail-page score driver are held to it by
// tests/crawlable-corpus.test.mjs, which also reds when the server-side score
// assembly grows a term no label here accounts for.
export const CHOKEPOINT_SCORE_INPUTS = Object.freeze([
  { id: 'threat', label: 'a baseline geopolitical threat weight' },
  { id: 'warnings', label: 'active NGA navigational warnings' },
  { id: 'anomaly', label: 'a transit anomaly bonus when PortWatch daily transits drop sharply under high-threat conditions' },
]);

// Metrics a chokepoint page displays that never move the score, published
// beside the inputs so a reader cannot infer that a visible number fed the
// badge. Note the split inside PortWatch: the anomaly bonus reads its daily
// transit history, while the week-over-week figure is presentation only. AIS
// congestion severity left the score until it has a month-on-month baseline
// from one provider (#13158).
export const CHOKEPOINT_SCORE_CONTEXT_ONLY = Object.freeze([
  'AIS congestion severity',
  'AIS event counts',
  'relay transit counts',
  'PortWatch week-over-week movement',
]);

const CHOKEPOINT_HUB_STATUS_LABELS = new Set(['Green', 'Yellow', 'Red']);
const CHOKEPOINT_HUB_CONGESTION_LABELS = new Set(['Low', 'Normal', 'Elevated', 'High', 'Not reported']);

export function chokepointHubStatusForScore(score) {
  if (score < 20) return 'Green';
  if (score < 50) return 'Yellow';
  return 'Red';
}

export function formatProseList(items) {
  const values = [...new Set(items.map((item) => String(item || '').trim()).filter(Boolean))];
  if (values.length === 0) return '';
  if (values.length === 1) return values[0];
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(', ')}, and ${values.at(-1)}`;
}

function publishedLabel(value, allowed) {
  if (typeof value !== 'string') return '';
  const label = value.trim();
  return allowed.has(label) ? label : '';
}

/**
 * One hub row from its static identity and a reading. Throws when the reading
 * cannot be published: a missing or out-of-range score, an unknown label, or a
 * status that disagrees with the score band.
 */
export function chokepointHubRow({ id, slug, displayName, region }, { score: rawScore, status: rawStatus, congestion: rawCongestion, aisSnapshotAvailable, asOf }) {
  let score = Number.NaN;
  if (typeof rawScore === 'number') score = rawScore;
  else if (typeof rawScore === 'string' && /^\d+(?:\.\d+)?$/.test(rawScore)) score = Number(rawScore);
  const status = publishedLabel(rawStatus, CHOKEPOINT_HUB_STATUS_LABELS);
  const congestion = aisSnapshotAvailable === true
    ? publishedLabel(rawCongestion, CHOKEPOINT_HUB_CONGESTION_LABELS)
    : 'Not reported';
  if (
    !Number.isFinite(score) || score < 0 || score > 100
    || !status || !congestion
    || status !== chokepointHubStatusForScore(score)
  ) {
    throw new Error(`Chokepoint hub reading is invalid for ${id}`);
  }
  return {
    chokepoint: { id, slug, displayName },
    region,
    score,
    status,
    congestion,
    aisSnapshotAvailable: aisSnapshotAvailable === true,
    asOf,
  };
}

/**
 * Hub rows from the public get-chokepoint-status reading. Every registry row
 * must be present and publishable, or this throws and the built page stays.
 */
export function chokepointHubLiveRows(payload, statics, now = Date.now()) {
  return statics.map((entry) => {
    // Same view model the detail pages use: it rejects a stale snapshot, a
    // missing row and an out-of-range score.
    const view = chokepointStatusViewModel(payload, entry.id, now);
    return chokepointHubRow(entry, {
      score: view.disruptionScore,
      status: view.status,
      congestion: view.congestion,
      aisSnapshotAvailable: view.aisDisruptions !== null,
      asOf: new Date(view.fetchedAt).toISOString(),
    });
  });
}

function latestAsOf(rows) {
  return rows
    .map((row) => row.asOf)
    .sort((left, right) => Date.parse(left) - Date.parse(right))
    .at(-1);
}

export function chokepointHubFaqs(rows, { live = false } = {}) {
  const updatedAt = latestAsOf(rows);
  const highestScore = Math.max(...rows.map((row) => row.score));
  const mostDisruptedNames = rows
    .filter((row) => row.score === highestScore)
    .map((row) => row.chokepoint.displayName);
  // State the coverage this reading actually has. The answer used to assert
  // four scoring inputs flatly while the detail pages withheld three of them,
  // so the hub contradicted the pages it indexes (#7530).
  const reading = live ? 'reading' : 'snapshot';
  const congestionPublished = rows.filter((row) => row.aisSnapshotAvailable).length;
  const congestionCoverageClause = congestionPublished === rows.length
    ? `in this ${reading} all ${rows.length} waterways publish an AIS congestion reading`
    : congestionPublished === 0
      ? `in this ${reading} the AIS snapshot is unavailable, so none of the ${rows.length} waterways publish an AIS congestion reading`
      : `in this ${reading} ${congestionPublished} of ${rows.length} waterways publish an AIS congestion reading`;
  return [
    {
      question: 'Which maritime chokepoints are most disrupted?',
      answer: `The ${live ? 'live' : 'published'} ${formatStaticDateTime(updatedAt)} ${reading} gives the highest disruption score to ${formatProseList(mostDisruptedNames)}, ${mostDisruptedNames.length === 1 ? 'at' : 'each at'} ${formatScore(highestScore, OBSERVED_EVIDENCE)}/100. The table covers all ${rows.length} tracked waterways and shows each source timestamp. A higher score means more current pressure, but the badge is a risk signal and does not declare unrestricted passage or operational closure.`,
    },
    {
      question: 'How does World Monitor score chokepoint status?',
      answer: `World Monitor scores each waterway 0-100 from ${formatProseList(CHOKEPOINT_SCORE_INPUTS.map((input) => input.label))}. ${formatProseList(CHOKEPOINT_SCORE_CONTEXT_ONLY)} are published as context rather than score inputs. Each source controls only its own values, so unavailable evidence is withheld rather than published as a measured zero or a calm reading — ${congestionCoverageClause}. The methodology documents the inputs and score bands.`,
    },
    {
      question: 'Why do some chokepoint pages show fewer metrics than others?',
      answer: 'A metric appears only when the source behind it reported for that snapshot. Navigational warnings, AIS disruptions and AIS congestion each depend on their own feed. The latest daily transit count, its 7-day average and the week-over-week movement are IMF PortWatch figures and are withheld together when PortWatch has no history for the waterway; the year-earlier comparison is omitted when no baseline was stored. Unavailable values can appear as an em dash or be hidden, depending on the metric, so a sparse page means missing evidence, not a calm waterway. Published revisions to these rules are in the corrections log.',
    },
  ];
}

/** The ItemList additionalProperty for one row. */
export function chokepointHubItemProperties(row) {
  return [
    { '@type': 'PropertyValue', name: 'Disruption score', value: row.score, minValue: 0, maxValue: 100 },
    { '@type': 'PropertyValue', name: 'Status', value: row.status },
    ...(row.aisSnapshotAvailable
      ? [{ '@type': 'PropertyValue', name: 'AIS congestion', value: row.congestion }]
      : []),
  ];
}

export function renderChokepointHubLiveSection(rows, { live = false } = {}) {
  const updatedAt = latestAsOf(rows);
  const faqs = chokepointHubFaqs(rows, { live });
  const caption = live
    ? `Live chokepoint status reading updated ${formatStaticDateTime(updatedAt)}`
    : `Published chokepoint status snapshot updated ${formatStaticDateTime(updatedAt)}`;
  return `<!--wm-live:${CHOKEPOINT_HUB_LIVE_SLUG}-->
${faqs.map((faq) => `      <h2 data-chokepoint-hub-faq>${escapeHtml(faq.question)}</h2>
      <p>${escapeHtml(faq.answer)}</p>`).join('\n')}
      <div class="table-scroll"><table data-chokepoint-status${live ? ' data-live-at-request' : ''}>
        <caption>${escapeHtml(caption)}</caption>
        <thead><tr><th scope="col">Chokepoint</th><th scope="col">Region</th><th scope="col">Disruption score</th><th scope="col">Status</th><th scope="col">AIS congestion</th><th scope="col">Updated</th></tr></thead>
        <tbody>
${rows.map((row) => `          <tr data-hub-row><td><a href="/chokepoints/${escapeHtml(row.chokepoint.slug)}/">${escapeHtml(row.chokepoint.displayName)}</a></td><td data-hub-region>${escapeHtml(row.region)}</td><td><data data-hub-score value="${escapeHtml(row.score)}">${escapeHtml(formatScore(row.score, OBSERVED_EVIDENCE))}</data></td><td data-hub-status>${escapeHtml(row.status)}</td><td data-hub-congestion>${escapeHtml(row.congestion)}</td><td><time data-hub-updated datetime="${escapeHtml(row.asOf)}">${escapeHtml(formatStaticDateTime(row.asOf))}</time></td></tr>`).join('\n')}
        </tbody>
      </table></div>
<!--/wm-live:${CHOKEPOINT_HUB_LIVE_SLUG}-->`;
}

/** The closing source line. `publishedLabel` is the build's pulse date, already formatted. */
export function renderChokepointHubSourceLine({ live = false, asOf, snapshotPath, registryPath, publishedLabel: published }) {
  const lead = live
    ? `Sources: World Monitor live chokepoint status reading (${escapeHtml(formatStaticDateTime(asOf))}) and World Monitor chokepoint registry.`
    : `Sources: World Monitor weekly pulse snapshot and World Monitor chokepoint registry. Published ${escapeHtml(published)}.`;
  return `<!--wm-live:${CHOKEPOINT_HUB_SOURCE_SLUG}-->
      <p class="source" data-snapshot-source="${escapeHtml(snapshotPath)} ${escapeHtml(registryPath)}">${lead} Methodology: <a href="/docs/methodology/chokepoints">chokepoint disruption scoring</a>. Published revisions: <a href="/docs/corrections">corrections log</a>.</p>
<!--/wm-live:${CHOKEPOINT_HUB_SOURCE_SLUG}-->`;
}

function decodeEntities(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const HUB_ROW_PATTERN = /<tr data-hub-row><td><a href="\/chokepoints\/([a-z0-9-]+)\/">([^<]*)<\/a><\/td><td data-hub-region>([^<]*)<\/td>/g;

/**
 * Each row's static identity, read back from the built table. The page never
 * prints registry ids, so `idForName` maps each display name back; an unknown
 * name yields an empty id, which the caller rejects.
 */
export function chokepointHubStatics(html, idForName) {
  return [...html.matchAll(HUB_ROW_PATTERN)].map(([, slug, rawName, region]) => {
    const displayName = decodeEntities(rawName);
    return { id: idForName(displayName) ?? '', slug, displayName, region: decodeEntities(region) };
  });
}

/**
 * Rewrites the CollectionPage, FAQPage and status ItemList JSON-LD to `rows`,
 * and unlinks the weekly Dataset from the live list. CollectionPage.mainEntity
 * moves to `#status-list` with the live `dateModified` so the page no longer
 * advertises the frozen weekly snapshot (`status.json`) as its main entity.
 * All or nothing: returns null unless exactly one of each node is found and
 * every ItemList entry matches a row.
 */
export function replaceChokepointHubLd(html, rows, faqs, { description } = {}) {
  const bySlug = new Map(rows.map((row) => [row.chokepoint.slug, row]));
  const updatedAt = latestAsOf(rows);
  let collectionPages = 0;
  let faqPages = 0;
  let itemLists = 0;
  let datasets = 0;
  let failed = false;
  const next = html.replace(/<script type="application\/ld\+json">([^<]*)<\/script>/g, (whole, json) => {
    let node;
    try {
      node = JSON.parse(json);
    } catch {
      return whole;
    }
    let updated = null;
    if (node?.['@type'] === 'CollectionPage' && String(node['@id'] ?? '').endsWith('#webpage')) {
      collectionPages += 1;
      updated = {
        ...node,
        ...(description ? { description } : {}),
        dateModified: updatedAt,
        mainEntity: { '@id': String(node['@id']).replace(/#webpage$/, '#status-list') },
      };
    } else if (node?.['@type'] === 'FAQPage') {
      faqPages += 1;
      updated = {
        ...node,
        mainEntity: faqs.map((faq) => ({
          '@type': 'Question',
          name: faq.question,
          acceptedAnswer: { '@type': 'Answer', text: faq.answer },
        })),
      };
    } else if (node?.['@type'] === 'Dataset' && String(node['@id'] ?? '').endsWith('#status-dataset')) {
      datasets += 1;
      const { mainEntity: _liveList, ...snapshot } = node;
      updated = snapshot;
    } else if (node?.['@type'] === 'ItemList' && String(node['@id'] ?? '').endsWith('#status-list')) {
      itemLists += 1;
      const elements = Array.isArray(node.itemListElement) ? node.itemListElement : [];
      if (elements.length !== rows.length) failed = true;
      updated = {
        ...node,
        name: 'Live maritime chokepoint status',
        itemListElement: elements.map((element) => {
          const slug = String(element?.url ?? '').match(/\/chokepoints\/([a-z0-9-]+)\/$/)?.[1];
          const row = slug ? bySlug.get(slug) : undefined;
          if (!row) {
            failed = true;
            return element;
          }
          return { ...element, item: { ...element.item, additionalProperty: chokepointHubItemProperties(row) } };
        }),
      };
    }
    if (updated === null) return whole;
    return `<script type="application/ld+json">${JSON.stringify(updated).replace(/</g, '\\u003c')}</script>`;
  });
  return failed || collectionPages !== 1 || faqPages !== 1 || itemLists !== 1 || datasets !== 1 ? null : next;
}
