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

// radiationWatch refreshes every 15m; health flags stale after 45m (api/health.js).
// Allow 2h for middleware live rendering across brief upstream pauses.
const MAX_AGE_MS = 2 * 3_600_000;
const LISTED_OBSERVATIONS = 18;

const SEVERITY_RANK = Object.freeze({
  RADIATION_SEVERITY_SPIKE: 3,
  RADIATION_SEVERITY_ELEVATED: 2,
  RADIATION_SEVERITY_NORMAL: 1,
  RADIATION_SEVERITY_UNSPECIFIED: 0,
});

const SEVERITY_LABELS = Object.freeze({
  RADIATION_SEVERITY_SPIKE: 'Spike',
  RADIATION_SEVERITY_ELEVATED: 'Elevated',
  RADIATION_SEVERITY_NORMAL: 'Normal',
  RADIATION_SEVERITY_UNSPECIFIED: 'Normal',
});

const SOURCE_LABELS = Object.freeze({
  RADIATION_SOURCE_EPA_RADNET: 'EPA RadNet',
  RADIATION_SOURCE_SAFECAST: 'Safecast',
  RADIATION_SOURCE_UNSPECIFIED: 'Sensor',
});

export function radiationMonitorRecord(payload, now = Date.now()) {
  if (payload?.dataAvailable === false || !Array.isArray(payload?.observations) || payload.observations.length === 0) {
    throw new UnpublishableReading('radiation watch: no observations');
  }
  const asOf = requireFreshTimestamp(payload.fetchedAt, { now, maxAgeMs: MAX_AGE_MS, label: 'radiation watch' });
  const observations = payload.observations
    .map((obs) => {
      const value = finiteNumber(obs.value);
      const observedAt = finiteNumber(obs.observedAt);
      if (!obs.locationName || value === null || !observedAt) return null;
      const severityKey = String(obs.severity || 'RADIATION_SEVERITY_NORMAL');
      const severityRank = SEVERITY_RANK[severityKey] ?? 0;
      const zScore = finiteNumber(obs.zScore);
      return {
        locationName: String(obs.locationName),
        country: String(obs.country || ''),
        source: SOURCE_LABELS[obs.source] ?? 'Sensor',
        value,
        unit: String(obs.unit || 'uSv/h'),
        observedAt: new Date(observedAt).toISOString(),
        severityRank,
        severity: SEVERITY_LABELS[severityKey] ?? 'Normal',
        zScore: obs.zScoreAvailable && zScore !== null ? Math.round(zScore * 10) / 10 : null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.severityRank - a.severityRank || (b.zScore ?? -99) - (a.zScore ?? -99) || b.value - a.value);

  if (observations.length === 0) throw new UnpublishableReading('radiation watch: no valid station rows');

  const epaCount = finiteNumber(payload.epaCount) ?? 0;
  const safecastCount = finiteNumber(payload.safecastCount) ?? 0;
  const anomalyCount = finiteNumber(payload.anomalyCount) ?? 0;
  const elevatedCount = finiteNumber(payload.elevatedCount) ?? 0;
  const spikeCount = finiteNumber(payload.spikeCount) ?? 0;
  const corroboratedCount = finiteNumber(payload.corroboratedCount) ?? 0;

  return {
    asOf,
    epaCount,
    safecastCount,
    stationTotal: epaCount + safecastCount || observations.length,
    anomalyCount,
    elevatedCount,
    spikeCount,
    corroboratedCount,
    peak: observations[0],
    observations: observations.slice(0, LISTED_OBSERVATIONS),
  };
}

function answerText(record) {
  if (!record) return 'World Monitor has no current radiation monitoring reading. Station snapshots older than two hours are withheld.';
  const peak = record.peak;
  const statusClause = record.anomalyCount > 0
    ? `${record.anomalyCount} anomalous station readings are active (${record.elevatedCount} elevated, ${record.spikeCount} spikes, ${record.corroboratedCount} corroborated)`
    : 'zero baseline anomalies or spikes are flagged right now';
  return `As of ${formatStaticDateTime(record.asOf)}, World Monitor tracks ${record.epaCount} EPA RadNet and ${record.safecastCount} Safecast radiation stations worldwide, and ${statusClause}. Highest tracked reading: ${peak.locationName}${peak.country ? `, ${peak.country}` : ''} at ${peak.value.toFixed(3)} ${peak.unit} (${peak.severity}).`;
}

function bodyHtml(record) {
  if (!record) return '        <p class="tool-note">Open the live dashboard for the Radiation Watch map layer.</p>';
  const rows = record.observations
    .map((obs) => {
      const place = obs.country ? `${obs.locationName}, ${obs.country}` : obs.locationName;
      const zCell = obs.zScore !== null ? `${obs.zScore > 0 ? '+' : ''}${obs.zScore}σ` : '—';
      return `            <tr><td>${escapeHtml(place)}</td><td>${obs.value.toFixed(3)} ${escapeHtml(obs.unit)}</td><td>${escapeHtml(obs.severity)}</td><td>${escapeHtml(zCell)}</td><td>${escapeHtml(obs.source)}</td></tr>`;
    })
    .join('\n');
  return `        <div class="grid">
${metric('Tracked stations', String(record.stationTotal), `${record.epaCount} EPA RadNet · ${record.safecastCount} Safecast`)}
${metric('Anomalies active', String(record.anomalyCount), `${record.elevatedCount} elevated · ${record.spikeCount} spikes`)}
${metric('Corroborated clusters', String(record.corroboratedCount))}
        </div>
        <div class="table-scroll">
          <table>
            <caption>Highest-priority radiation stations monitored across EPA RadNet and Safecast</caption>
            <thead><tr><th scope="col">Station</th><th scope="col">Dose rate</th><th scope="col">Status</th><th scope="col">Baseline delta</th><th scope="col">Network</th></tr></thead>
            <tbody>
${rows}
            </tbody>
          </table>
        </div>`;
}

export const radiationMonitorPage = Object.freeze({
  slug: 'radiation-monitor',
  path: '/tools/radiation-monitor/',
  statusPath: '/api/radiation/v1/list-radiation-observations?public=1',
  title: 'Real-Time Radiation Monitor: World Map | World Monitor',
  h1: 'Real-time radiation monitor',
  question: 'Are radiation levels elevated anywhere in the world right now?',
  description: 'Live environmental radiation readings from EPA RadNet and Safecast sensors worldwide, flagging elevated baseline z-scores, spikes and corroborated alerts.',
  publishedDescription: 'Environmental radiation readings from EPA RadNet and Safecast sensors worldwide, flagging baseline z-scores and corroborated readings from the latest published check.',
  dashboardPanel: 'Radiation Watch map layer',
  record: radiationMonitorRecord,
  liveMeta(record) {
    if (!record) return null;
    const candidates = record.anomalyCount > 0
      ? [
        `Live Radiation Monitor: ${record.anomalyCount} Elevated (${record.stationTotal} Sensors)`,
        `Live Radiation Monitor: ${record.anomalyCount} Elevated | World Monitor`,
      ]
      : [
        `Live Radiation Monitor: 0 Anomalies (${record.stationTotal} Sensors)`,
        `Real-Time Radiation Monitor: Normal | World Monitor`,
      ];
    const title = (candidates.find((t) => t.length <= 60) ?? candidates.at(-1)).slice(0, 60);
    const statusText = record.anomalyCount > 0
      ? `${record.anomalyCount} elevated/spike alerts across ${record.epaCount} EPA RadNet & ${record.safecastCount} Safecast sensors`
      : `0 radiation spikes across ${record.epaCount} EPA RadNet & ${record.safecastCount} Safecast sensors`;
    const description = `Live now: ${statusText}. Highest reading: ${record.peak.locationName} (${record.peak.value.toFixed(3)} ${record.peak.unit}).`.slice(0, 160);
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
      sourceHtml: 'Sources: US EPA RadNet &amp; Safecast sensor feeds read through World Monitor (<a href="/blog/posts/real-time-radiation-monitoring-radnet-safecast/">methodology explainer</a>).',
    });
  },
  explainer: `      <h2>How stations are scored against baseline</h2>
      <p>World Monitor normalizes EPA RadNet gamma readings and Safecast crowdsourced Geiger measurements into microsieverts per hour (&mu;Sv/h) and tracks rolling station baselines. Single-sensor telemetry blips remain low-confidence unless corroborated by nearby sensors or consecutive elevated intervals.</p>
      <h2>What corroborated means</h2>
      <p>An alert is corroborated when multiple independent sensors in a geographic cluster rise concurrently. Uncorroborated single-station spikes are still listed in the table so analysts can distinguish sensor maintenance or weather washout from regional anomalies. See the <a href="/blog/posts/real-time-radiation-monitoring-radnet-safecast/">RadNet &amp; Safecast architecture post</a> for calibration rules.</p>`,
});
