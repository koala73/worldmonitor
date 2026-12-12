import {
  defaultLiveEyebrow,
  escapeHtml,
  finiteNumber,
  formatStaticDateTime,
  metric,
  renderLiveSection,
  requireFreshTimestamp,
  UnpublishableReading,
} from './common.mjs';

// USGS M4.5+ worldwide events happen multiple times per day; withhold if newest event > 24h old.
const MAX_AGE_MS = 24 * 3_600_000;
const LISTED_EARTHQUAKES = 15;
const SAFE_EVENT_URL = /^https:\/\/(?:earthquake\.usgs\.gov|www\.earthquakescanada\.nrcan\.gc\.ca)\//;

export function earthquakeTrackerRecord(payload, now = Date.now()) {
  const raw = Array.isArray(payload?.earthquakes) ? payload.earthquakes : [];
  if (raw.length === 0) throw new UnpublishableReading('earthquakes: empty list');

  const events = raw
    .map((eq) => {
      const magnitude = finiteNumber(eq.magnitude);
      const occurredAt = finiteNumber(eq.occurredAt);
      if (!eq.place || magnitude === null || occurredAt === null) return null;
      return {
        place: String(eq.place),
        magnitude: Math.round(magnitude * 10) / 10,
        depthKm: finiteNumber(eq.depthKm),
        occurredAtMs: occurredAt,
        occurredAt: new Date(occurredAt).toISOString(),
        nearTestSite: eq.nearTestSite === true,
        testSiteName: eq.nearTestSite && eq.testSiteName ? String(eq.testSiteName) : null,
        concernLevel: eq.concernLevel ? String(eq.concernLevel) : null,
        source: String(eq.source || 'USGS'),
        sourceUrl: SAFE_EVENT_URL.test(eq.sourceUrl || '') ? eq.sourceUrl : null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.occurredAtMs - a.occurredAtMs);

  if (events.length === 0) throw new UnpublishableReading('earthquakes: no valid events');
  const newest = events[0];
  const asOf = requireFreshTimestamp(newest.occurredAtMs, { now, maxAgeMs: MAX_AGE_MS, label: 'earthquakes' });

  let strongest = newest;
  for (const eq of events) {
    if (eq.magnitude > strongest.magnitude) strongest = eq;
  }

  return {
    asOf,
    total: events.length,
    m6Count: events.filter((eq) => eq.magnitude >= 6).length,
    m5Count: events.filter((eq) => eq.magnitude >= 5).length,
    nearTestSiteCount: events.filter((eq) => eq.nearTestSite).length,
    strongest,
    newest,
    earthquakes: events.slice(0, LISTED_EARTHQUAKES),
  };
}

function answerText(record) {
  if (!record) return 'World Monitor has no current earthquake feed reading. Seismic events older than 24 hours without updates are withheld.';
  const top = record.strongest;
  const siteNote = record.nearTestSiteCount > 0
    ? ` ${record.nearTestSiteCount} tracked ${record.nearTestSiteCount === 1 ? 'event occurred' : 'events occurred'} within 100 km of a known nuclear test site.`
    : ' None of the tracked events occurred within 100 km of monitored nuclear test sites.';
  return `Latest M4.5+ event updated ${formatStaticDateTime(record.asOf)}: World Monitor lists ${record.total} recent earthquakes (${record.m5Count} at M5.0+, ${record.m6Count} at M6.0+). Strongest: M${top.magnitude.toFixed(1)} — ${top.place}.${siteNote}`;
}

function bodyHtml(record) {
  if (!record) return '        <p class="tool-note">Open the live dashboard for the global Seismology map layer.</p>';
  const rows = record.earthquakes
    .map((eq) => {
      const depth = eq.depthKm !== null ? `${eq.depthKm.toFixed(1)} km` : '—';
      const proximity = eq.nearTestSite
        ? `Near ${eq.testSiteName || 'test site'}${eq.concernLevel ? ` (${eq.concernLevel})` : ''}`
        : 'Tectonic';
      const sourceLabel = eq.source === 'nrcan' || /earthquakescanada\.nrcan\.gc\.ca/.test(eq.sourceUrl || '')
        ? 'Earthquakes Canada'
        : 'USGS';
      const link = eq.sourceUrl ? ` <a href="${escapeHtml(eq.sourceUrl)}" rel="nofollow">${escapeHtml(sourceLabel)}</a>` : '';
      return `            <tr><td>M${eq.magnitude.toFixed(1)}</td><td>${escapeHtml(eq.place)}${link}</td><td>${escapeHtml(depth)}</td><td>${escapeHtml(formatStaticDateTime(eq.occurredAt))}</td><td>${escapeHtml(proximity)}</td></tr>`;
    })
    .join('\n');
  return `        <div class="grid">
${metric('Events tracked', String(record.total), `${record.m5Count} M5.0+ · ${record.m6Count} M6.0+`)}
${metric('Strongest recent', `M${record.strongest.magnitude.toFixed(1)}`, record.strongest.place)}
${metric('Near nuclear test sites', String(record.nearTestSiteCount), 'Within 100 km')}
        </div>
        <div class="table-scroll">
          <table>
            <caption>Most recent significant earthquakes (M4.5+ USGS &amp; NRCan feeds)</caption>
            <thead><tr><th scope="col">Mag</th><th scope="col">Location</th><th scope="col">Depth</th><th scope="col">Time (UTC)</th><th scope="col">Screening</th></tr></thead>
            <tbody>
${rows}
            </tbody>
          </table>
        </div>`;
}

export const earthquakeTrackerPage = Object.freeze({
  slug: 'earthquake-tracker',
  path: '/tools/earthquake-tracker/',
  statusPath: '/api/seismology/v1/list-earthquakes?public=1',
  title: 'Live Earthquake Tracker Today: USGS Map | World Monitor',
  h1: 'Live earthquake tracker today',
  question: 'Where are major earthquakes happening around the world right now?',
  description: 'Recent M4.5+ earthquakes worldwide from USGS and NRCan with depth, magnitude and 100 km nuclear test-site proximity screening, updated live.',
  publishedDescription: 'Recent M4.5+ earthquakes worldwide from USGS and NRCan with depth, magnitude and nuclear test-site screening from the latest published check.',
  dashboardPanel: 'Seismology map layer',
  record: earthquakeTrackerRecord,
  liveMeta(record) {
    if (!record) return null;
    const topMag = `M${record.strongest.magnitude.toFixed(1)}`;
    const candidates = [
      `Live Earthquakes Today: ${record.total} Recent (Peak ${topMag})`,
      `Live Earthquakes Today: Peak ${topMag} | World Monitor`,
    ];
    const title = (candidates.find((t) => t.length <= 60) ?? candidates.at(-1)).slice(0, 60);
    const description = `Right now: ${record.total} recent M4.5+ earthquakes (${record.m6Count} M6.0+). Strongest: ${topMag} ${record.strongest.place}. Live USGS & NRCan feed.`.slice(0, 160);
    return { title, description };
  },
  headerCopy(record, { live }) {
    return {
      eyebrow: defaultLiveEyebrow(record, { live }),
      lede: !record || live ? this.description : this.publishedDescription,
    };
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
      timePrefix: live ? 'Latest M4.5+ event' : 'Published reading',
      sourceHtml: 'Sources: USGS Earthquake Hazards (<a href="https://earthquake.usgs.gov/" rel="nofollow">earthquake.usgs.gov</a>) and Earthquakes Canada NRCan.',
    });
  },
  explainer: `      <h2>Why depth and test-site proximity matter</h2>
      <p>Routine plate-boundary earthquakes follow fault arcs and subduction zones, often tens to hundreds of kilometres below the surface. Shallow events inside 100 kilometres of historical nuclear test sites carry additional screening signals so analysts can inspect waveforms, depth, and official seismic agency bulletins promptly.</p>
      <h2>Explore regional multi-hazard views</h2>
      <p>Use the <a href="/tools/natural-hazard-pulse/">natural-hazard pulse</a> to filter storms, floods and wildfires by country, or check <a href="/tools/radiation-monitor/">real-time radiation monitoring</a> beside seismic alerts in the dashboard.</p>`,
});
