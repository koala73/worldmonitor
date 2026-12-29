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
// The feed covers 7 days (USGS 4.5_week, EARTHQUAKES_WINDOW_MS for NRCan and EMSC); "today"
// claims are counted over the last 24 hours only (#12381 review).
const DAY_MS = 24 * 3_600_000;
const WEEK_MS = 7 * DAY_MS;
const LISTED_EARTHQUAKES = 15;
const SAFE_EVENT_URL = /^https:\/\/(?:earthquake\.usgs\.gov|www\.earthquakescanada\.nrcan\.gc\.ca|www\.seismicportal\.eu)\//;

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
  // The seed applies its 7-day window when written, and the read path does not
  // trim, so events can age past 7 days between seed runs. Re-apply the window
  // here; the freshness gate above keeps at least the newest event.
  const weekEvents = events.filter((eq) => eq.occurredAtMs >= now - WEEK_MS);

  const strongestOf = (list) => list.reduce((best, eq) => (eq.magnitude > best.magnitude ? eq : best), list[0]);
  const strongest = strongestOf(weekEvents);
  // The freshness gate above guarantees the newest event is in this window.
  const lastDay = weekEvents.filter((eq) => eq.occurredAtMs >= now - DAY_MS);

  return {
    asOf,
    dayCount: lastDay.length,
    dayM6Count: lastDay.filter((eq) => eq.magnitude >= 6).length,
    dayStrongest: strongestOf(lastDay),
    total: weekEvents.length,
    m6Count: weekEvents.filter((eq) => eq.magnitude >= 6).length,
    m5Count: weekEvents.filter((eq) => eq.magnitude >= 5).length,
    nearTestSiteCount: weekEvents.filter((eq) => eq.nearTestSite).length,
    strongest,
    newest,
    earthquakes: weekEvents.slice(0, LISTED_EARTHQUAKES),
  };
}

function answerText(record) {
  if (!record) return 'World Monitor has no current earthquake feed reading. Seismic events older than 24 hours without updates are withheld.';
  const top = record.strongest;
  const day = record.dayStrongest;
  const siteNote = record.nearTestSiteCount > 0
    ? ` ${record.nearTestSiteCount} ${record.nearTestSiteCount === 1 ? 'event' : 'events'} in the past 7 days occurred within 100 km of a known nuclear test site.`
    : ' None of the past 7 days of events occurred within 100 km of monitored nuclear test sites.';
  const dayNoun = record.dayCount === 1 ? 'earthquake' : 'earthquakes';
  return `Latest M4.5+ event ${formatStaticDateTime(record.asOf)}: ${record.dayCount} M4.5+ ${dayNoun} in the last 24 hours, strongest M${day.magnitude.toFixed(1)} — ${day.place}. Over the past 7 days World Monitor lists ${record.total} (${record.m5Count} at M5.0+, ${record.m6Count} at M6.0+). Strongest in the past 7 days: M${top.magnitude.toFixed(1)} — ${top.place}.${siteNote}`;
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
        : eq.source === 'emsc' ? 'EMSC' : 'USGS';
      const link = eq.sourceUrl ? ` <a href="${escapeHtml(eq.sourceUrl)}" rel="nofollow">${escapeHtml(sourceLabel)}</a>` : '';
      return `            <tr><td>M${eq.magnitude.toFixed(1)}</td><td>${escapeHtml(eq.place)}${link}</td><td>${escapeHtml(depth)}</td><td>${escapeHtml(formatStaticDateTime(eq.occurredAt))}</td><td>${escapeHtml(proximity)}</td></tr>`;
    })
    .join('\n');
  return `        <div class="grid">
${metric('Last 24 hours', String(record.dayCount), `Peak M${record.dayStrongest.magnitude.toFixed(1)} · ${record.dayM6Count} M6.0+`)}
${metric('Past 7 days', String(record.total), `${record.m5Count} M5.0+ · ${record.m6Count} M6.0+ · peak M${record.strongest.magnitude.toFixed(1)}`)}
${metric('Near nuclear test sites', String(record.nearTestSiteCount), 'Within 100 km, past 7 days')}
        </div>
        <div class="table-scroll">
          <table>
            <caption>Most recent M4.5+ earthquakes, past 7 days (USGS, NRCan &amp; EMSC feeds)</caption>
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
  // exp-2026-12-tools-live-titles freezes these descriptions until 2027-01-11, so
  // they do not name EMSC yet. The table and source line do.
  description: 'Recent M4.5+ earthquakes worldwide from USGS and NRCan with depth, magnitude and 100 km nuclear test-site proximity screening, updated live.',
  publishedDescription: 'Recent M4.5+ earthquakes worldwide from USGS and NRCan with depth, magnitude and nuclear test-site screening from the latest published check.',
  dashboardPanel: 'Seismology map layer',
  record: earthquakeTrackerRecord,
  liveMeta(record) {
    if (!record) return null;
    const dayMag = `M${record.dayStrongest.magnitude.toFixed(1)}`;
    const candidates = [
      `Live Earthquakes Today: ${record.dayCount} M4.5+ in 24h (Peak ${dayMag})`,
      `Live Earthquakes Today: Peak ${dayMag} | World Monitor`,
    ];
    const title = (candidates.find((t) => t.length <= 60) ?? candidates.at(-1)).slice(0, 60);
    const head = `Last 24 hours: ${record.dayCount} M4.5+ earthquakes (${record.dayM6Count} M6.0+)`;
    const tail = `Past 7 days: ${record.total} M4.5+, ${record.m6Count} at M6.0+. USGS & NRCan.`;
    const withPlace = `${head}, strongest ${dayMag} ${record.dayStrongest.place}. ${tail}`;
    const description = (withPlace.length <= 160 ? withPlace : `${head}, strongest ${dayMag}. ${tail}`).slice(0, 160);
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
      sourceHtml: 'Sources: USGS Earthquake Hazards (<a href="https://earthquake.usgs.gov/" rel="nofollow">earthquake.usgs.gov</a>), Earthquakes Canada NRCan and EMSC-CSEM (<a href="https://www.seismicportal.eu/" rel="nofollow">seismicportal.eu</a>, CC BY 4.0).',
    });
  },
  explainer: `      <h2>Why depth and test-site proximity matter</h2>
      <p>Routine plate-boundary earthquakes follow fault arcs and subduction zones, often tens to hundreds of kilometres below the surface. Shallow events inside 100 kilometres of historical nuclear test sites carry additional screening signals so analysts can inspect waveforms, depth, and official seismic agency bulletins promptly.</p>
      <h2>Explore regional multi-hazard views</h2>
      <p>Use the <a href="/tools/natural-hazard-pulse/">natural-hazard pulse</a> to filter storms, floods and wildfires by country, or check <a href="/tools/radiation-monitor/">real-time radiation monitoring</a> beside seismic alerts in the dashboard.</p>`,
});
