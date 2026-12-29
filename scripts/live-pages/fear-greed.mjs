import {
  escapeHtml,
  finiteNumber,
  formatStaticDateTime,
  metric,
  renderLiveSection,
  requireFreshTimestamp,
  UnpublishableReading,
} from './common.mjs';

// The seed runs every 6 hours and health flags it after 12 (api/health.js).
const MAX_AGE_MS = 24 * 3_600_000;

const CATEGORY_LABELS = [
  ['sentiment', 'Sentiment'],
  ['volatility', 'Volatility'],
  ['positioning', 'Positioning'],
  ['trend', 'Trend'],
  ['breadth', 'Breadth'],
  ['momentum', 'Momentum'],
  ['liquidity', 'Liquidity'],
  ['credit', 'Credit'],
  ['macro', 'Macro'],
  ['crossAsset', 'Cross-asset'],
];

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

export function fearGreedRecord(payload, now = Date.now()) {
  const score = finiteNumber(payload?.compositeScore);
  if (score === null || score < 0 || score > 100 || !payload?.compositeLabel) {
    throw new UnpublishableReading('fear & greed: no composite score');
  }
  const asOf = requireFreshTimestamp(payload.seededAt, { now, maxAgeMs: MAX_AGE_MS, label: 'fear & greed' });
  const categories = CATEGORY_LABELS
    .map(([key, label]) => {
      const category = payload[key];
      const categoryScore = finiteNumber(category?.score);
      if (categoryScore === null) return null;
      return {
        label,
        score: round1(categoryScore),
        weightPct: Math.round((finiteNumber(category.weight) ?? 0) * 100),
        partial: category.degraded === true,
      };
    })
    .filter(Boolean);
  const cnnScore = finiteNumber(payload.cnnFearGreed);
  const cnnLabel = typeof payload.cnnLabel === 'string' ? payload.cnnLabel.trim() : '';
  const aaiiBull = finiteNumber(payload.aaiiBull);
  const aaiiBear = finiteNumber(payload.aaiiBear);
  // The handler sends vix: 0 when VIX is unavailable.
  const vix = finiteNumber(payload.vix);
  return {
    asOf,
    score: round1(score),
    label: String(payload.compositeLabel),
    previousScore: finiteNumber(payload.previousScore),
    categories,
    cnn: cnnScore !== null && cnnScore > 0 && cnnScore <= 100 && cnnLabel ? { score: round1(cnnScore), label: cnnLabel } : null,
    aaii: aaiiBull !== null && aaiiBear !== null && aaiiBull + aaiiBear > 0 ? { bull: round1(aaiiBull), bear: round1(aaiiBear) } : null,
    vix: vix !== null && vix > 0 ? round2(vix) : null,
  };
}

function answerText(record) {
  if (!record) return 'World Monitor has no current Fear & Greed reading. The seeded index is older than 24 hours or unavailable.';
  // CNN first: it is the reading most searchers came for; the proprietary
  // composite second, so the snippet stops contradicting the SERP.
  const parts = record.cnn
    ? [`As of ${formatStaticDateTime(record.asOf)}, CNN's Fear & Greed Index reads ${record.cnn.score} (${record.cnn.label}), and the World Monitor Fear & Greed Index reads ${record.score} out of 100, which is ${record.label}.`]
    : [`As of ${formatStaticDateTime(record.asOf)}, the World Monitor Fear & Greed Index reads ${record.score} out of 100, which is ${record.label}.`];
  if (record.aaii) parts.push(`The latest AAII survey shows ${record.aaii.bull}% bullish and ${record.aaii.bear}% bearish.`);
  return parts.join(' ');
}

function spectrumMeterSvg(record) {
  const clamp = (value) => Math.max(0, Math.min(100, value));
  const wmX = 12 + (clamp(record.score) / 100) * 296;
  const cnnX = record.cnn ? 12 + (clamp(record.cnn.score) / 100) * 296 : null;
  const close = cnnX !== null && Math.abs(wmX - cnnX) < 54;
  const label = record.cnn
    ? `Fear & Greed spectrum: World Monitor ${record.score} (${record.label}), CNN ${record.cnn.score} (${record.cnn.label}) on a 0 to 100 scale`
    : `Fear & Greed spectrum: World Monitor ${record.score} (${record.label}) on a 0 to 100 scale`;
  return `        <div class="table-scroll" role="region" aria-label="Sentiment spectrum">
          <svg viewBox="0 0 320 ${close ? 64 : 56}" width="100%" height="${close ? 64 : 56}" role="img" aria-label="${escapeHtml(label)}">
            <defs>
              <linearGradient id="wm-fg-grad" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#ef4444"/>
                <stop offset="30%" stop-color="#f59e0b"/>
                <stop offset="50%" stop-color="#94a3b8"/>
                <stop offset="75%" stop-color="#3fae74"/>
                <stop offset="100%" stop-color="#22c55e"/>
              </linearGradient>
            </defs>
            <rect x="12" y="20" width="296" height="10" rx="5" fill="url(#wm-fg-grad)" opacity="0.88"/>
            <text x="12" y="45" fill="#9ca3af" font-size="9">0 Extreme Fear</text>
            <text x="160" y="45" fill="#9ca3af" font-size="9" text-anchor="middle">50 Neutral</text>
            <text x="308" y="45" fill="#9ca3af" font-size="9" text-anchor="end">100 Extreme Greed</text>
${cnnX !== null ? `            <circle cx="${cnnX.toFixed(1)}" cy="25" r="5" fill="#0b120e" stroke="#f59e0b" stroke-width="2"/>
            <text x="${Math.max(24, Math.min(296, cnnX)).toFixed(1)}" y="${close ? 59 : 12}" fill="#f59e0b" font-size="9" text-anchor="middle">CNN ${escapeHtml(String(record.cnn.score))}</text>\n` : ''}            <circle cx="${wmX.toFixed(1)}" cy="25" r="6" fill="#0b120e" stroke="#4ade80" stroke-width="2.5"/>
            <text x="${Math.max(24, Math.min(296, wmX)).toFixed(1)}" y="12" fill="#4ade80" font-size="9.5" font-weight="700" text-anchor="middle">WM ${escapeHtml(String(record.score))}</text>
          </svg>
        </div>\n`;
}

function bodyHtml(record) {
  if (!record) return '        <p class="tool-note">Open the live dashboard for the latest market sentiment panels.</p>';
  const metrics = [
    record.cnn ? metric('CNN Fear & Greed', String(record.cnn.score), record.cnn.label) : '',
    metric('World Monitor index', String(record.score), record.label),
    record.aaii ? metric('AAII bullish / bearish', `${record.aaii.bull}% / ${record.aaii.bear}%`) : '',
    record.vix !== null ? metric('VIX', String(record.vix)) : '',
  ].filter(Boolean).join('\n');
  const rows = record.categories
    .map((category) => `            <tr><td>${escapeHtml(category.label)}</td><td>${category.score}${category.partial ? ' (partial inputs)' : ''}</td><td>${category.weightPct}%</td></tr>`)
    .join('\n');
  return `${spectrumMeterSvg(record)}        <div class="grid">
${metrics}
        </div>
        <div class="table-scroll">
          <table>
            <caption>The ten categories behind the World Monitor index (0 is extreme fear, 100 is extreme greed)</caption>
            <thead><tr><th scope="col">Category</th><th scope="col">Score</th><th scope="col">Weight</th></tr></thead>
            <tbody>
${rows}
            </tbody>
          </table>
        </div>`;
}

export const fearGreedPage = Object.freeze({
  slug: 'fear-and-greed-index',
  path: '/tools/fear-and-greed-index/',
  statusPath: '/api/market/v1/get-fear-greed-index?public=1',
  title: 'Fear & Greed Index Today: Live Sentiment | World Monitor',
  h1: 'Fear & Greed Index today',
  question: 'What is the Fear & Greed Index today?',
  description: 'Today\'s Fear & Greed Index: CNN\'s stock reading beside World Monitor\'s ten-category composite and the AAII sentiment survey, updated live.',
  publishedDescription: 'Fear & Greed Index readings: CNN\'s stock index beside World Monitor\'s ten-category composite and the AAII sentiment survey, latest published.',
  dashboardPanel: 'Fear & Greed',
  record: fearGreedRecord,
  liveMeta(record) {
    if (!record) return null;
    // Lead with CNN, the number the bare query is mostly searching for
    // (crypto is the other half; no crypto reading in this payload yet).
    const candidates = record.cnn
      ? [
        `Fear & Greed Index Today: CNN ${record.cnn.score} (${record.cnn.label}), WM ${record.score}`,
        `Fear & Greed Today: CNN ${record.cnn.score} (${record.cnn.label}), WM ${record.score}`,
        `Fear & Greed Today: CNN ${record.cnn.score} (${record.cnn.label}) | World Monitor`,
      ]
      : [
        `Fear & Greed Index: ${record.score} (${record.label}) | World Monitor`,
        `Fear & Greed Today: ${record.score} (${record.label}) | World Monitor`,
      ];
    const title = (candidates.find((candidate) => candidate.length <= 60) ?? candidates.at(-1)).slice(0, 60);
    const vixClause = record.vix !== null ? ` VIX ${record.vix}.` : '';
    const description = (record.cnn
      ? `Fear & Greed Index today: CNN reads ${record.cnn.score} (${record.cnn.label}); World Monitor composite ${record.score} (${record.label}).${vixClause} Live 10-category breakdown & AAII survey.`
      : `Today's stock market Fear & Greed Index is ${record.score}/100 (${record.label}).${vixClause} Live 10-category composite covering volatility, breadth & AAII survey.`).slice(0, 160);
    return { title, description };
  },
  renderSection(record, { live }) {
    return renderLiveSection({
      slug: this.slug,
      question: this.question,
      record,
      live,
      answer: answerText(record),
      bodyHtml: bodyHtml(record),
      asOf: record?.asOf,
      sourceHtml: 'Sources: World Monitor composite; CNN Business Fear &amp; Greed (<a href="https://www.cnn.com/markets/fear-and-greed" rel="nofollow">cnn.com</a>); AAII Sentiment Survey (<a href="https://www.aaii.com/sentimentsurvey" rel="nofollow">aaii.com</a>); Cboe VIX.',
    });
  },
  explainer: `      <h2>How the World Monitor index is built</h2>
      <p>The index blends ten categories of market evidence into one 0 to 100 score: sentiment, volatility, positioning, price trend, market breadth, momentum, liquidity, credit spreads, macro stress and cross-asset moves. Each category is scored on its own and weighted; a category scored from only some of its inputs is marked "partial inputs" in the table above. A score of 20 or below reads as extreme fear, 21 to 40 as fear, 41 to 60 as neutral, 61 to 80 as greed and above 80 as extreme greed.</p>
      <h2>How it differs from CNN's Fear &amp; Greed Index</h2>
      <p>CNN's index uses seven US stock market indicators. World Monitor shows CNN's reading beside its own composite, with credit to CNN, so the two can be compared at a glance. They often differ: World Monitor's composite also weighs credit, liquidity, macro and cross-asset conditions.</p>
      <h2>The AAII investor sentiment survey</h2>
      <p>The American Association of Individual Investors asks its members each week whether they expect stocks to rise, fall or stay flat over the next six months. The bullish and bearish shares above are the latest weekly results as captured by World Monitor.</p>`,
});
