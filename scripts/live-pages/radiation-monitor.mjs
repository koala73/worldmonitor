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
const LIVE_MEASUREMENT_AGE_MS = 6 * 3_600_000;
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

function freshnessLabel(ageMs) {
  if (ageMs <= LIVE_MEASUREMENT_AGE_MS) return 'Live (<=6h)';
  if (ageMs <= MAX_MEASUREMENT_AGE_MS) return 'Recent (<=14d)';
  return 'Historical (>14d)';
}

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
      const zScore = finiteNumber(obs.zScore);
      const ageMs = now - observedAt;
      return {
        locationName: String(obs.locationName),
        country: String(obs.country || ''),
        source: SOURCE_LABELS[obs.source] ?? 'Sensor',
        value,
        unit: String(obs.unit || 'nSv/h'),
        observedAtMs: observedAt,
        observedAt: new Date(observedAt).toISOString(),
        // Readings are called live only inside the seeder's 6h LIVE window;
        // anything up to 14 days old is "recent" and never worded as live.
        isLive: ageMs <= LIVE_MEASUREMENT_AGE_MS,
        isCurrent: ageMs <= MAX_MEASUREMENT_AGE_MS,
        freshness: freshnessLabel(ageMs),
        severityRank,
        severity: SEVERITY_LABELS[severityKey] ?? 'Normal',
        // Network claims follow the primary reading only. contributingSources
        // also lists networks merged at the same anchor, but the row keeps only
        // the primary reading's time, so a merged Safecast reading may be
        // months old (#12399 review).
        fromEpa: obs.source === 'RADIATION_SOURCE_EPA_RADNET',
        fromSafecast: obs.source === 'RADIATION_SOURCE_SAFECAST',
        corroborated: obs.corroborated === true,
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
  // Every count below comes from the rows themselves, not the seeder's payload
  // totals: the payload's per-network counts overlap at shared anchors and its
  // corroborated count includes normal-normal agreement, so neither matches
  // the sentences this page writes about them (#12381 review).
  const anomalies = currentObservations.filter((obs) => obs.severityRank >= SEVERITY_RANK.RADIATION_SEVERITY_ELEVATED);
  const liveAnomalies = anomalies.filter((obs) => obs.isLive);
  // Coverage claims (countries, networks) come from rows with a reading in
  // the last 14 days: Safecast's archive is sparse at these anchors, and a
  // months-old row must not make the page claim a country or network (#12395).
  const countries = [...new Set(currentObservations.map((obs) => obs.country).filter(Boolean))];
  const staleObservations = observations.filter((obs) => !obs.isCurrent);

  return {
    asOf,
    countries,
    epaCount: currentObservations.filter((obs) => obs.fromEpa).length,
    safecastCount: currentObservations.filter((obs) => obs.fromSafecast).length,
    staleLocations: staleObservations.map((obs) => (obs.country ? `${obs.locationName}, ${obs.country}` : obs.locationName)),
    currentStationCount: currentObservations.length,
    liveStationCount: currentObservations.filter((obs) => obs.isLive).length,
    anomalyCount: anomalies.length,
    liveAnomalyCount: liveAnomalies.length,
    elevatedCount: anomalies.filter((obs) => obs.severityRank === SEVERITY_RANK.RADIATION_SEVERITY_ELEVATED).length,
    spikeCount: anomalies.filter((obs) => obs.severityRank === SEVERITY_RANK.RADIATION_SEVERITY_SPIKE).length,
    corroboratedCount: anomalies.filter((obs) => obs.corroborated).length,
    // Rows are sorted by severity, so the first current row is the
    // highest-priority reading that is not historical (>14d).
    topPriority: currentObservations[0],
    topLiveAnomaly: liveAnomalies[0] ?? null,
    highestDose,
    observations: observations.slice(0, LISTED_OBSERVATIONS),
  };
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

const COUNTRY_NAMES = Object.freeze({
  'United States': { long: 'the United States', short: 'the US' },
});

function countryPhrase(countries, { short = false } = {}) {
  if (countries.length === 0) return '';
  if (countries.length > 3) return `${countries.length} countries`;
  const names = countries.map((name) => COUNTRY_NAMES[name]?.[short ? 'short' : 'long'] ?? name);
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function networkPhrase(record, joiner) {
  const networks = [];
  if (record.epaCount > 0) networks.push('EPA RadNet');
  if (record.safecastCount > 0) networks.push('Safecast');
  return networks.join(joiner);
}

function staleNote(record) {
  const stale = record.staleLocations;
  if (stale.length === 0) return '';
  const names = stale.length <= 3 ? ` (${stale.join('; ')})` : '';
  return ` ${plural(stale.length, 'more monitored location')}${names} ${stale.length === 1 ? 'has' : 'have'} no reading in the last 14 days.`;
}

function answerText(record) {
  if (!record) return 'World Monitor has no current radiation monitoring reading. Station snapshots older than two hours or stale sensor measurements are withheld.';
  const top = record.topPriority;
  const max = record.highestDose;
  const where = countryPhrase(record.countries);
  const statusClause = record.anomalyCount > 0
    ? `with ${plural(record.anomalyCount, 'anomalous reading')} (${record.elevatedCount} elevated, ${plural(record.spikeCount, 'spike')}, ${record.corroboratedCount} corroborated), ${record.liveAnomalyCount} of them measured in the last 6 hours`
    : `and no anomalies are flagged (${record.liveStationCount} measured in the last 6 hours)`;
  // With nothing anomalous, a "highest-priority" station is meaningless; the
  // highest reading is the useful fact.
  const priorityNote = record.anomalyCount === 0 ? '' : ` Highest-priority station: ${top.locationName}${top.country ? `, ${top.country}` : ''} at ${formatDose(top.value, top.unit)} (${top.severity}, measured ${formatStaticDateTime(top.observedAt)}).`;
  const doseNote = record.anomalyCount === 0 || max !== top
    ? ` Highest reading in the last 14 days: ${max.locationName} (${formatDose(max.value, max.unit)}).`
    : '';
  return `Checked ${formatStaticDateTime(record.asOf)}: World Monitor reads ${plural(record.currentStationCount, 'location')}${where ? ` in ${where}` : ''} from ${networkPhrase(record, ' and ')} within the last 14 days, ${statusClause}.${staleNote(record)}${priorityNote}${doseNote}`;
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
${metric('Reporting locations (14 days)', String(record.currentStationCount), `${record.epaCount} EPA RadNet · ${record.safecastCount} Safecast · ${record.liveStationCount} in last 6h`)}
${metric('Anomalies (14 days)', String(record.anomalyCount), `${record.elevatedCount} elevated · ${record.spikeCount} spikes · ${record.liveAnomalyCount} in last 6h`)}
${metric('Highest reading (14 days)', formatDose(record.highestDose.value, record.highestDose.unit), record.highestDose.locationName)}
        </div>
        <div class="table-scroll">
          <table>
            <caption>Radiation monitoring locations by priority (EPA RadNet and Safecast)</caption>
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
  title: 'Real-Time Radiation Monitor: US EPA RadNet | World Monitor',
  h1: 'Real-time radiation monitor',
  question: 'Are radiation levels elevated at US monitoring stations right now?',
  description: 'Environmental radiation readings from US EPA RadNet stations, plus Safecast sensors with a recent reading, flagging elevated baseline z-scores and spikes.',
  publishedDescription: 'Environmental radiation readings from US EPA RadNet stations, plus Safecast sensors with a recent reading, from the latest published check.',
  dashboardPanel: 'Radiation Watch map layer',
  record: radiationMonitorRecord,
  liveMeta(record) {
    if (!record) return null;
    // "Live" is only claimed for readings inside the 6h live window; readings
    // up to 14 days old are reported with their window spelled out.
    const where = countryPhrase(record.countries, { short: true });
    const reporting = record.currentStationCount;
    const scopes = [
      `${plural(reporting, `${networkPhrase(record, ' & ')} location`)}${where ? ` in ${where}` : ''}`,
      `${plural(reporting, 'location')}${where ? ` in ${where}` : ''}`,
    ];
    const dose = (obs) => `${obs.locationName} (${formatDose(obs.value, obs.unit)})`;
    let candidates;
    let describe;
    if (record.liveAnomalyCount > 0) {
      candidates = [
        `Live Radiation Monitor: ${record.liveAnomalyCount} Elevated (${reporting} Locations)`,
        `Live Radiation Monitor: ${record.liveAnomalyCount} Elevated | World Monitor`,
      ];
      describe = (scope) => `Live: ${plural(record.liveAnomalyCount, 'elevated reading')} in the last 6 hours across ${scope}. Top alert: ${dose(record.topLiveAnomaly)}.`;
    } else if (record.anomalyCount > 0) {
      candidates = [
        `Radiation Monitor: ${record.anomalyCount} Elevated in 14 Days (${reporting} Locations)`,
        `Radiation Monitor: ${record.anomalyCount} Elevated in 14 Days`,
      ];
      describe = (scope) => `${plural(record.anomalyCount, 'elevated reading')} in the last 14 days, none in the last 6 hours, across ${scope}. Top: ${dose(record.topPriority)}.`;
    } else if (record.liveStationCount > 0) {
      candidates = [
        `Live Radiation Monitor: 0 Anomalies (${reporting} Locations)`,
        'Real-Time Radiation Monitor: Normal | World Monitor',
      ];
      describe = (scope) => `Live: no elevated readings across ${scope}; ${record.liveStationCount} reported in the last 6 hours. Highest: ${dose(record.highestDose)}.`;
    } else {
      candidates = [
        `Radiation Monitor: 0 Anomalies in 14 Days (${reporting} Locations)`,
        'Radiation Monitor: 0 Anomalies in 14 Days',
      ];
      describe = (scope) => `No elevated readings in the last 14 days across ${scope}; none reported in the last 6 hours. Highest: ${dose(record.highestDose)}.`;
    }
    const title = (candidates.find((t) => t.length <= 60) ?? candidates.at(-1)).slice(0, 60);
    const descriptions = scopes.map(describe);
    const description = (descriptions.find((d) => d.length <= 160) ?? descriptions.at(-1)).slice(0, 160);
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
      <p>World Monitor normalizes EPA RadNet gamma readings and Safecast crowdsourced Geiger measurements into nanosieverts per hour (nSv/h) and tracks rolling station baselines. Readings from the last 6 hours are labelled live and readings up to 14 days old are labelled recent; historical stations older than 14 days keep their measurement timestamp in the table and never count as alerts.</p>
      <h2>What corroborated means</h2>
      <p>A reading is corroborated when a second network's measurement at the same location agrees with it: within 15 nSv/h when both read normal, or the same direction and a similar deviation from baseline when both are elevated. The corroborated count on this page covers elevated and spike readings only. Single-network elevated readings remain listed in the table so analysts can distinguish sensor maintenance or weather washout from multi-network readings. See the <a href="/blog/posts/real-time-radiation-monitoring-radnet-safecast/">RadNet &amp; Safecast architecture post</a> for calibration rules.</p>`,
});
