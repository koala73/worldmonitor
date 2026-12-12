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
// Also refuse to publish live claims if every underlying station measurement
// has aged past the 14-day recent window (#12381 review).
const MAX_AGE_MS = 2 * 3_600_000;
const MAX_MEASUREMENT_AGE_MS = 14 * 24 * 3_600_000;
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

const FRESHNESS_LABELS = Object.freeze({
  RADIATION_FRESHNESS_LIVE: 'Live (<=6h)',
  RADIATION_FRESHNESS_RECENT: 'Recent (<=14d)',
  RADIATION_FRESHNESS_HISTORICAL: 'Historical (>14d)',
  RADIATION_FRESHNESS_UNSPECIFIED: 'Timestamped',
});

const SOURCE_LABELS = Object.freeze({
  RADIATION_SOURCE_EPA_RADNET: 'EPA RadNet',
  RADIATION_SOURCE_SAFECAST: 'Safecast',
  RADIATION_SOURCE_UNSPECIFIED: 'Sensor',
});

function formatDose(value, unit) {
  const digits = unit === 'nSv/h' ? 1 : 3;
  return `${value.toFixed(digits)} ${unit}`;
}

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
      const freshnessKey = String(obs.freshness || 'RADIATION_FRESHNESS_UNSPECIFIED');
      const zScore = finiteNumber(obs.zScore);
      const isCurrent = now - observedAt <= MAX_MEASUREMENT_AGE_MS;
      return {
        locationName: String(obs.locationName),
        country: String(obs.country || ''),
        source: SOURCE_LABELS[obs.source] ?? 'Sensor',
        value,
        unit: String(obs.unit || 'nSv/h'),
        observedAtMs: observedAt,
        observedAt: new Date(observedAt).toISOString(),
        isCurrent,
        freshness: FRESHNESS_LABELS[freshnessKey] ?? (isCurrent ? 'Recent (<=14d)' : 'Historical (>14d)'),
        severityRank,
        severity: SEVERITY_LABELS[severityKey] ?? 'Normal',
        zScore: obs.zScoreAvailable && zScore !== null ? Math.round(zScore * 10) / 10 : null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.severityRank - a.severityRank || (b.zScore ?? -99) - (a.zScore ?? -99) || b.value - a.value);

  if (observations.length === 0) throw new UnpublishableReading('radiation watch: no valid station rows');
  const currentObservations = observations.filter((obs) => obs.isCurrent);
  if (currentObservations.length === 0) {
    throw new UnpublishableReading('radiation watch: all station measurements are older than 14 days');
  }

  let highestDose = currentObservations[0];
  for (const obs of currentObservations) {
    if (obs.value > highestDose.value) highestDose = obs;
  }
  const topPriority = observations[0];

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
    returnedCount: observations.length,
    currentStationCount: currentObservations.length,
    anomalyCount,
    elevatedCount,
    spikeCount,
    corroboratedCount,
    topPriority,
    highestDose,
    observations: observations.slice(0, LISTED_OBSERVATIONS),
  };
}

function answerText(record) {
  if (!record) return 'World Monitor has no current radiation monitoring reading. Station snapshots older than two hours or stale sensor measurements are withheld.';
  const top = record.topPriority;
  const max = record.highestDose;
  const statusClause = record.anomalyCount > 0
    ? `${record.anomalyCount} anomalous station readings are active (${record.elevatedCount} elevated, ${record.spikeCount} spikes, ${record.corroboratedCount} corroborated)`
    : `zero anomalies are flagged across ${record.currentStationCount} active stations updated within 14 days`;
  const priorityNote = ` Highest-priority station: ${top.locationName}${top.country ? `, ${top.country}` : ''} at ${formatDose(top.value, top.unit)} (${top.severity}, measured ${formatStaticDateTime(top.observedAt)}).`;
  const doseNote = max !== top
    ? ` Highest current dose among ${record.returnedCount} returned stations: ${max.locationName} (${formatDose(max.value, max.unit)}).`
    : '';
  return `Checked ${formatStaticDateTime(record.asOf)}: World Monitor tracks ${record.epaCount} EPA RadNet and ${record.safecastCount} Safecast stations worldwide, and ${statusClause}.${priorityNote}${doseNote}`;
}

function bodyHtml(record) {
  if (!record) return '        <p class="tool-note">Open the live dashboard for the Radiation Watch map layer.</p>';
  const rows = record.observations
    .map((obs) => {
      const place = obs.country ? `${obs.locationName}, ${obs.country}` : obs.locationName;
      const zCell = obs.zScore !== null ? `${obs.zScore > 0 ? '+' : ''}${obs.zScore}σ` : '—';
      const status = `${obs.severity} · ${obs.freshness}`;
      return `            <tr><td>${escapeHtml(place)}</td><td>${escapeHtml(formatDose(obs.value, obs.unit))}</td><td>${escapeHtml(status)}</td><td>${escapeHtml(zCell)}</td><td>${escapeHtml(formatStaticDateTime(obs.observedAt))}</td><td>${escapeHtml(obs.source)}</td></tr>`;
    })
    .join('\n');
  return `        <div class="grid">
${metric('Tracked stations', String(record.stationTotal), `${record.epaCount} EPA RadNet · ${record.safecastCount} Safecast`)}
${metric('Anomalies active', String(record.anomalyCount), `${record.elevatedCount} elevated · ${record.spikeCount} spikes`)}
${metric('Highest current dose', formatDose(record.highestDose.value, record.highestDose.unit), record.highestDose.locationName)}
        </div>
        <div class="table-scroll">
          <table>
            <caption>Highest-priority radiation stations monitored across EPA RadNet and Safecast</caption>
            <thead><tr><th scope="col">Station</th><th scope="col">Dose rate</th><th scope="col">Status</th><th scope="col">Baseline delta</th><th scope="col">Measured (UTC)</th><th scope="col">Network</th></tr></thead>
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
      : `0 radiation spikes across ${record.currentStationCount} current EPA RadNet & Safecast stations`;
    const highlight = record.anomalyCount > 0
      ? `Top alert: ${record.topPriority.locationName} (${formatDose(record.topPriority.value, record.topPriority.unit)})`
      : `Highest current reading: ${record.highestDose.locationName} (${formatDose(record.highestDose.value, record.highestDose.unit)})`;
    const description = `Live now: ${statusText}. ${highlight}.`.slice(0, 160);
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
      timePrefix: live ? 'Checked' : 'Published reading',
      sourceHtml: 'Sources: US EPA RadNet &amp; Safecast sensor feeds read through World Monitor (<a href="/blog/posts/real-time-radiation-monitoring-radnet-safecast/">methodology explainer</a>).',
    });
  },
  explainer: `      <h2>How stations are scored against baseline</h2>
      <p>World Monitor normalizes EPA RadNet gamma readings and Safecast crowdsourced Geiger measurements into nanosieverts per hour (nSv/h) and tracks rolling station baselines. Historical stations older than 14 days retain their measurement timestamp in the table so they are not confused with live alerts.</p>
      <h2>What corroborated means</h2>
      <p>An observation is corroborated when more than one network (such as EPA RadNet and Safecast) tracks the same station anchor. Single-network elevated readings remain listed in the table so analysts can distinguish sensor maintenance or weather washout from multi-network readings. See the <a href="/blog/posts/real-time-radiation-monitoring-radnet-safecast/">RadNet &amp; Safecast architecture post</a> for calibration rules.</p>`,
});
