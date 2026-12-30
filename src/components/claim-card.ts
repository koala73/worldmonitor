/**
 * Renders a claim evidence card (#9092) as escaped markup for the /verify page.
 * Every sentence describes coverage: who reported it, how independent they are,
 * and which figures they state. No wording here calls a claim true or false.
 */
import {
  MIN_UNSEEN_LOCATION_CONFIDENCE,
  type ClaimCard,
  type ClaimCardHeadline,
  type FactCheckResult,
  type PhysicalClaimState,
  type PhysicalMediaOriginView,
  type PhysicalSensorObservationView,
  type PhysicalSpacetimeView,
  type PhysicalVerificationResult,
  type PhysicalVerdictTraceView,
  type SensorModality,
  type SensorReadState,
} from '@/services/verify-claim';
import { escapeHtml, sanitizeUrl } from '@/utils/sanitize';
import { TIER_DOCS_HREF } from '@/utils/tier-docs';

export type VerdictView = {
  readonly tone: 'corroborated' | 'single' | 'low-tier' | 'not-found';
  readonly title: string;
  readonly body: string;
};

export function claimVerdictView(card: ClaimCard): VerdictView {
  if (card.state === 'not-found') {
    return {
      tone: 'not-found',
      title: 'Not in WorldMonitor\'s current sources',
      body: 'No headline in the live digest reports this. That does not make it false: it may be too new, too local, or worded differently. Try the key names and numbers.',
    };
  }
  const { state, publishers } = card.corroboration;
  switch (state) {
    case 'corroborated':
      return {
        tone: 'corroborated',
        title: `Reported by ${publishers} independent publishers`,
        body: 'Separate newsrooms are carrying this story. Syndicated copies of one outlet count once.',
      };
    case 'single-publisher':
      return {
        tone: 'single',
        title: 'Only one publisher is reporting this',
        body: 'Every matching headline traces back to one newsroom, even where it appears under several feeds. Wait for independent pickup.',
      };
    case 'tier4-only':
      return {
        tone: 'low-tier',
        title: 'Only low-tier sources report this',
        body: 'Every outlet carrying it is an aggregator or blog (tier 4). No wire service or major outlet has it yet.',
      };
    default:
      return {
        tone: 'not-found',
        title: 'Coverage could not be assessed',
        body: 'Matching headlines were found, but their publishers could not be identified.',
      };
  }
}

export function tierChipHtml(tier: ClaimCardHeadline['tier']): string {
  const titles: Record<number, string> = {
    1: 'Tier 1: Wire services and official bodies',
    2: 'Tier 2: Major outlets',
    3: 'Tier 3: Specialist, regional and think-tank sources',
    4: 'Tier 4: Aggregators and blogs',
  };
  return tier === null
    ? '<span class="tier-chip tier-none" title="Tier not declared: not yet reviewed">T?</span>'
    : `<span class="tier-chip tier-${tier}" title="${escapeHtml(titles[tier] ?? '')}">T${tier}</span>`;
}

/** The provenance badge a headline carries, or '' for a reviewed low-risk source. */
export function provenanceBadgeHtml(headline: ClaimCardHeadline): string {
  const title = escapeHtml(headline.summary);
  if (headline.risk === 'high') {
    const label = headline.type === 'gov' ? 'Official government' : 'State media';
    return `<span class="prov-badge prov-high" title="${title}">${label}</span>`;
  }
  if (headline.risk === 'medium') return `<span class="prov-badge prov-medium" title="${title}">Caution</span>`;
  if (headline.risk === 'unknown') return `<span class="prov-badge prov-unknown" title="${title}">Unreviewed source</span>`;
  if (headline.stateAffiliated) {
    return `<span class="prov-badge prov-medium" title="${title}">State-affiliated: ${escapeHtml(headline.stateAffiliated)}</span>`;
  }
  return '';
}

function relativeTime(iso: string | null, now: number): string {
  if (!iso) return '';
  const minutes = Math.round((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function figuresHtml(card: ClaimCard): string {
  const { claimed, grounded, ungrounded } = card.figures;
  if (!card.found || claimed.length === 0) return '';
  const list = (values: readonly string[]) => values.map((v) => `<code>${escapeHtml(v)}</code>`).join(' ');
  const rows = [
    ungrounded.length > 0
      ? `<li class="fig-ungrounded"><strong>Not stated in matched coverage:</strong> ${list(ungrounded)}</li>`
      : '',
    grounded.length > 0
      ? `<li class="fig-grounded"><strong>Stated in matched coverage:</strong> ${list(grounded)}</li>`
      : '',
  ].join('');
  return `<section class="vc-section" aria-labelledby="vc-figures">
      <h2 id="vc-figures">Numbers and dates</h2>
      <ul class="fig-list">${rows}</ul>
      <p class="vc-note">Not stated means no matched headline gives that figure. It does not mean the figure is wrong.</p>
    </section>`;
}

function publishersHtml(card: ClaimCard): string {
  if (card.publishers.length === 0) return '';
  const rows = card.publishers.map((publisher) => {
    const extra = publisher.labelsUnlisted > 0 ? ` +${publisher.labelsUnlisted}` : '';
    const feeds = publisher.labels.length > 1 || publisher.labels[0] !== publisher.name
      ? `<span class="pub-feeds">via ${escapeHtml(publisher.labels.join(', '))}${extra}</span>`
      : '';
    return `<li>${tierChipHtml(publisher.tier)}<span class="pub-name">${escapeHtml(publisher.name)}</span>${feeds}</li>`;
  }).join('');
  const more = card.publishersUnlisted > 0 ? `<li class="pub-more">and ${card.publishersUnlisted} more</li>` : '';
  return `<section class="vc-section" aria-labelledby="vc-publishers">
      <h2 id="vc-publishers">Publishers</h2>
      <ul class="pub-list">${rows}${more}</ul>
      <p class="vc-note">Tiers rank sources; they do not judge this claim. <a href="${escapeHtml(TIER_DOCS_HREF)}" target="_blank" rel="noopener">How tiers are assigned</a></p>
    </section>`;
}

function headlinesHtml(card: ClaimCard, now: number): string {
  if (card.headlines.length === 0) return '';
  const rows = card.headlines.map((headline) => {
    const href = sanitizeUrl(headline.link);
    const title = escapeHtml(headline.title);
    const titleHtml = href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${title}</a>` : title;
    return `<li>
        <div class="hl-title">${titleHtml}</div>
        <div class="hl-meta">${tierChipHtml(headline.tier)}<span>${escapeHtml(headline.source)}</span><span class="hl-time">${escapeHtml(relativeTime(headline.publishedAt, now))}</span>${provenanceBadgeHtml(headline)}</div>
      </li>`;
  }).join('');
  return `<section class="vc-section" aria-labelledby="vc-headlines">
      <h2 id="vc-headlines">Matching headlines</h2>
      <ul class="hl-list">${rows}</ul>
    </section>`;
}

export function renderClaimCardHtml(card: ClaimCard, now = Date.now()): string {
  const verdict = claimVerdictView(card);
  const seen = card.found && card.firstSeen
    ? `<p class="vc-seen">First seen ${escapeHtml(relativeTime(card.firstSeen, now))}${card.lastUpdated && card.lastUpdated !== card.firstSeen ? ` · latest ${escapeHtml(relativeTime(card.lastUpdated, now))}` : ''} · ${card.matchedClusters} matching ${card.matchedClusters === 1 ? 'story' : 'stories'}</p>`
    : '';
  return `<article class="vc-card vc-${verdict.tone}" aria-live="polite">
      <p class="vc-claim">“${escapeHtml(card.claim)}”</p>
      <div class="vc-verdict">
        <h2 class="vc-verdict-title">${escapeHtml(verdict.title)}</h2>
        <p>${escapeHtml(verdict.body)}</p>
        ${seen}
      </div>
      ${figuresHtml(card)}
      ${publishersHtml(card)}
      ${headlinesHtml(card, now)}
      <p class="vc-caveat">${escapeHtml(card.caveat)}</p>
    </article>`;
}

/** Must equal FACT_CHECK_LABEL in server/_shared/fact-checks.ts (tests check it); kept here so the page does not bundle the allowlist. */
export const FACT_CHECK_LABEL = 'A published fact-check of a similar claim';

function factCheckDate(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms)
    ? new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
    : '';
}

/**
 * Published fact-checks (#9094), shown below the coverage card and never in
 * place of it. Each rating is quoted with the fact-checker, date and link, in
 * the fact-checker's words; no colour or wording here grades the claim.
 * `null` renders the loading state.
 */
export function renderFactChecksHtml(result: FactCheckResult | null): string {
  let body: string;
  if (result === null) {
    body = '<p class="vc-note">Looking for published fact-checks…</p>';
  } else if (result.state !== 'ok') {
    body = '<p class="vc-note">Published fact-checks could not be checked right now.</p>';
  } else if (result.factChecks.length === 0) {
    body = '<p class="vc-note">No published fact-check of a similar claim was found among IFCN-verified fact-checkers.</p>';
  } else {
    const rows = result.factChecks.map((check) => {
      const href = sanitizeUrl(check.url);
      const publisher = escapeHtml(check.publisher);
      const by = href ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${publisher}</a>` : publisher;
      const date = factCheckDate(check.reviewedAt);
      return `<li>
          <p class="fc-label">${escapeHtml(FACT_CHECK_LABEL)}</p>
          <p class="fc-rating">Rated <strong>“${escapeHtml(check.rating)}”</strong> by ${by}${date ? ` on ${escapeHtml(date)}` : ''}</p>
          <p class="fc-claim">Claim they rated: “${escapeHtml(check.claimReviewed)}”</p>
        </li>`;
    }).join('');
    body = `<ul class="fc-list">${rows}</ul>`;
  }
  const caveat = result?.caveat ? `<p class="vc-caveat">${escapeHtml(result.caveat)}</p>` : '';
  return `<section class="vc-factchecks" aria-labelledby="vc-factchecks-title" aria-live="polite">
      <h2 id="vc-factchecks-title" class="fc-title">Published fact-checks</h2>
      ${body}
      ${caveat}
    </section>`;
}

const SENSOR_MODALITY_LABELS: Readonly<Record<SensorModality, string>> = {
  orbital: 'Orbital Pass / SAR',
  thermal: 'NASA FIRMS Thermal',
  aviation: 'Aviation NOTAMs',
  maritime: 'Maritime (UKMTO / Nav Warnings)',
  outage: 'Internet Outages',
  seismic: 'Seismic',
};

const SENSOR_BADGE_META: Readonly<Record<SensorReadState, { readonly label: string; readonly tone: string }>> = {
  corroborated: { label: 'Corroborated', tone: 'corroborated' },
  quiet: { label: 'Observed Quiet', tone: 'quiet' },
  blind: { label: 'Not Observable', tone: 'blind' },
  unavailable: { label: 'Feed Unavailable', tone: 'unavailable' },
};

const PHYSICAL_STATE_VIEW: Readonly<
  Record<PhysicalClaimState, { readonly label: string; readonly tone: string; readonly title: string; readonly body: string }>
> = {
  'sensor-corroborated': {
    label: 'Sensor-Corroborated',
    tone: 'ok',
    title: 'Physical sensors recorded matching activity',
    body: 'At least one high-relevance physical feed observed an anomaly within the resolved spacetime window without recycled media.',
  },
  'observed-quiet': {
    label: 'Observed Quiet',
    tone: 'quiet',
    title: 'Sensors observed unobstructed quiet conditions',
    body: 'Primary physical feeds covered the target window with valid telemetry and recorded no anomaly.',
  },
  'contested-or-recycled': {
    label: 'Recycled / Contested',
    tone: 'bad',
    title: 'Submitted media matches an earlier incident window',
    body: 'Provenance collapse matched submitted imagery against a prior historical sighting, overriding unverified sensor matches.',
  },
  'media-only-unconfirmed': {
    label: 'Media-Only (Unconfirmed)',
    tone: 'warn',
    title: 'Not physically corroborated',
    body: 'Location confidence stayed below the pinning threshold or physical sensors could not establish independent corroboration.',
  },
  'sensors-blind': {
    label: 'Sensors Blind',
    tone: 'blind',
    title: 'Physical sensors had no clear view of the window',
    body: 'Relevant feeds lacked an unobstructed pass, retention coverage, or footprint overlap—blind telemetry never counts as quiet.',
  },
  unavailable: {
    label: 'Feeds Unavailable',
    tone: 'unavailable',
    title: 'Physical sensors could not be checked right now',
    body: 'Sensor caches or upstream endpoints timed out or failed; coverage cards and fact-checks remain unaffected.',
  },
};

const SPACETIME_SOURCE_LABELS: Readonly<Record<PhysicalSpacetimeView['source'], string>> = {
  explicit: 'Explicit coordinates',
  cluster: 'Curated site catalog',
  geocoder: 'Place geocoder',
  abstained: 'Abstained',
};

const ABSTENTION_HINTS: Readonly<Record<string, string>> = {
  pre_sensor_budget_exhausted: 'The handler deadline elapsed before location resolution completed.',
  geocoder_unavailable: 'The geocoder cache or upstream lookup was temporarily unavailable.',
  geocoder_rate_limited: 'Geocoding rate limits prevented resolving the named location.',
  geocoder_budget_exhausted: 'Request time budget expired before geocoding finished.',
  ambiguous_multiple_locations: 'Multiple distant places were detected in the claim, so spatial pinning abstained.',
  ambiguous_geocoder_candidates: 'Geocoding returned multiple distant candidate locations for this place name, so spatial pinning abstained.',
  coarse_region_below_pin_threshold: 'Only a broad country or region was identified, which is too coarse to pin point-level physical sensors.',
  claim_not_physically_observable: 'This headline does not describe a physically observable kinetic, fire, maritime, aviation, outage, or seismic event.',
  location_unresolved: 'No confident point location could be resolved from the claim text.',
  location_confidence_below_floor: 'Resolved location confidence fell below the 75% pinning threshold.',
};

/**
 * Confidence gate (#11762 / #11764): only returns true when spatial pinning cleared
 * explicit resolution AND meets `MIN_UNSEEN_LOCATION_CONFIDENCE`.
 */
export function isSpacetimePinned(trace: PhysicalVerdictTraceView | null): boolean {
  if (!trace || trace.locationAbstained || !trace.resolvedSpacetime) return false;
  const st = trace.resolvedSpacetime;
  return (
    st.source !== 'abstained' &&
    Number.isFinite(st.lat) &&
    Math.abs(st.lat) <= 90 &&
    Number.isFinite(st.lon) &&
    Math.abs(st.lon) <= 180 &&
    st.locationConfidence >= MIN_UNSEEN_LOCATION_CONFIDENCE
  );
}

function formatCoords(lat: number, lon: number): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(2)}°${ns}, ${Math.abs(lon).toFixed(2)}°${ew}`;
}

function formatUtcWindow(startMs: number, endMs: number): string {
  const fmt = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`;
  return `${fmt(startMs)} – ${fmt(endMs)}`;
}

function formatUtcTimestamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function renderEquirectangularPinSvg(lat: number, lon: number, radiusKm: number, label: string): string {
  const px = (lon + 180).toFixed(2);
  const py = (90 - lat).toFixed(2);
  const ringR = Math.max(4, Math.min(28, radiusKm / 18)).toFixed(1);
  const aria = escapeHtml(`World map pin at ${formatCoords(lat, lon)}${label ? ` (${label})` : ''}`);
  return `<svg class="phys-map-svg" viewBox="0 0 360 180" role="img" aria-label="${aria}">
      <rect class="phys-map-bg" x="0" y="0" width="360" height="180" rx="6" />
      <g class="phys-map-grid">
        <line x1="0" y1="45" x2="360" y2="45" />
        <line x1="0" y1="90" x2="360" y2="90" />
        <line x1="0" y1="135" x2="360" y2="135" />
        <line x1="90" y1="0" x2="90" y2="180" />
        <line x1="180" y1="0" x2="180" y2="180" />
        <line x1="270" y1="0" x2="270" y2="180" />
      </g>
      <g class="phys-map-land">
        <path d="M12,24 L42,19 L75,20 L108,24 L126,38 L120,46 L104,54 L99,64 L92,70 L102,80 L96,82 L84,74 L72,62 L58,52 L48,46 L26,38 Z" />
        <path d="M112,24 L128,9 L156,8 L166,18 L152,29 L126,30 Z" />
        <path d="M102,80 L118,78 L138,88 L145,100 L138,118 L124,138 L112,145 L106,125 L99,98 Z" />
        <path d="M170,48 L174,38 L184,32 L192,22 L212,21 L222,34 L218,46 L204,52 L190,54 L178,54 Z" />
        <path d="M166,64 L178,54 L198,55 L214,58 L222,74 L231,80 L224,98 L212,118 L200,125 L190,114 L184,96 L170,90 L163,76 Z" />
        <path d="M220,34 L240,20 L278,16 L325,20 L350,24 L336,36 L322,48 L314,62 L302,74 L286,84 L276,78 L266,68 L256,80 L248,74 L236,64 L222,70 L216,58 Z" />
        <path d="M293,112 L310,101 L328,105 L334,118 L322,129 L302,126 Z" />
      </g>
      <circle class="phys-map-ring" cx="${px}" cy="${py}" r="${ringR}" />
      <line class="phys-map-cross" x1="${px}" y1="0" x2="${px}" y2="180" />
      <line class="phys-map-cross" x1="0" y1="${py}" x2="360" y2="${py}" />
      <circle class="phys-map-pin" cx="${px}" cy="${py}" r="3.8" />
    </svg>`;
}

function renderLocationPreviewHtml(trace: PhysicalVerdictTraceView | null): string {
  if (!trace) return '';
  if (isSpacetimePinned(trace) && trace.resolvedSpacetime) {
    const st = trace.resolvedSpacetime;
    const zoom = st.radiusKm <= 60 ? 6 : st.radiusKm <= 150 ? 5 : 4;
    const mapHref = escapeHtml(`/dashboard?lat=${st.lat.toFixed(4)}&lon=${st.lon.toFixed(4)}&zoom=${zoom}`);
    const pct = Math.round(st.locationConfidence * 100);
    const minPct = Math.round(MIN_UNSEEN_LOCATION_CONFIDENCE * 100);
    const placeLine = st.placeLabel
      ? `<p class="phys-loc-place">${escapeHtml(st.placeLabel)}</p>`
      : '';
    return `<div class="phys-location phys-pinned" data-location-state="pinned">
        ${renderEquirectangularPinSvg(st.lat, st.lon, st.radiusKm, st.placeLabel)}
        <div class="phys-loc-meta">
          <div class="phys-loc-head">
            <span class="phys-loc-title">Resolved target footprint</span>
            <span class="phys-conf-chip">${pct}% confidence (≥${minPct}% floor)</span>
          </div>
          ${placeLine}
          <p class="phys-loc-detail"><code>${escapeHtml(formatCoords(st.lat, st.lon))}</code> · ±${Math.round(st.radiusKm)} km · ${escapeHtml(SPACETIME_SOURCE_LABELS[st.source])}</p>
          <p class="phys-loc-window">Window: ${escapeHtml(formatUtcWindow(st.windowStartMs, st.windowEndMs))}</p>
          <p class="phys-loc-link"><a href="${mapHref}" target="_blank" rel="noopener">Open on WorldMonitor map</a></p>
        </div>
      </div>`;
  }

  const abstentionRule = trace.rulesEvaluated
    .filter((r) => r.startsWith('rule:'))
    .map((r) => r.slice(5))
    .find((code) => code in ABSTENTION_HINTS);
  const st = trace.resolvedSpacetime;
  const minPct = Math.round(MIN_UNSEEN_LOCATION_CONFIDENCE * 100);
  let reason: string;
  if (abstentionRule) {
    reason = ABSTENTION_HINTS[abstentionRule]!;
  } else if (st && st.locationConfidence < MIN_UNSEEN_LOCATION_CONFIDENCE) {
    reason = `Location confidence (${Math.round(st.locationConfidence * 100)}%) is below the ${minPct}% pinning threshold, so WorldMonitor abstained from pinning a point.`;
  } else {
    reason = `No location cleared the ${minPct}% pinning threshold. Provide explicit coordinates or a specific city/airport/strait name to anchor sensors.`;
  }

  return `<div class="phys-location phys-abstained" data-location-state="abstained">
      <div class="phys-loc-head">
        <span class="phys-loc-title">Location Unconfirmed — Abstained</span>
        <span class="phys-conf-chip phys-conf-abstained">${st ? `${Math.round(st.locationConfidence * 100)}% < ${minPct}% floor` : 'No coordinates'}</span>
      </div>
      <p class="phys-loc-detail">${escapeHtml(reason)}</p>
    </div>`;
}

function renderSensorMatrixHtml(observations: readonly PhysicalSensorObservationView[], now: number): string {
  if (observations.length === 0) return '';
  const rows = observations.map((obs) => {
    const label = SENSOR_MODALITY_LABELS[obs.modality] ?? obs.modality;
    const badge =
      obs.state === 'blind'
        ? { label: obs.modality === 'orbital' ? 'Cloud / Pass Blind' : 'Not Observable', tone: 'blind' }
        : SENSOR_BADGE_META[obs.state];
    const metaParts: string[] = [];
    if (obs.distanceKm !== undefined) metaParts.push(`${obs.distanceKm.toFixed(1)} km`);
    if (obs.observedAtMs !== undefined) {
      const iso = new Date(obs.observedAtMs).toISOString();
      const rel = relativeTime(iso, now);
      metaParts.push(`<span title="${escapeHtml(formatUtcTimestamp(obs.observedAtMs))}">${escapeHtml(rel ? `${rel} (${formatUtcTimestamp(obs.observedAtMs)})` : formatUtcTimestamp(obs.observedAtMs))}</span>`);
    }
    if (obs.cloudCoverPct !== undefined) metaParts.push(`${Math.round(obs.cloudCoverPct)}% cloud`);
    if (obs.sourceKey) metaParts.push(`<code>${escapeHtml(obs.sourceKey)}</code>`);
    const metaHtml = metaParts.length > 0 ? `<div class="phys-obs-meta">${metaParts.join(' · ')}</div>` : '';
    return `<li class="phys-obs-row" data-modality="${escapeHtml(obs.modality)}" data-sensor-state="${escapeHtml(obs.state)}">
        <div class="phys-obs-top">
          <span class="phys-obs-mod">${escapeHtml(label)}</span>
          <span class="phys-badge phys-badge-${badge.tone}">${escapeHtml(badge.label)}</span>
        </div>
        <p class="phys-obs-summary">${escapeHtml(obs.summary)}</p>
        ${metaHtml}
      </li>`;
  }).join('');

  return `<section class="vc-section" aria-labelledby="phys-matrix-title">
      <h2 id="phys-matrix-title">Physical sensor matrix</h2>
      <ul class="phys-matrix">${rows}</ul>
    </section>`;
}

function renderMediaTrailHtml(mediaOrigins: readonly PhysicalMediaOriginView[]): string {
  if (mediaOrigins.length === 0) return '';
  const rows = mediaOrigins.map((origin) => {
    const safeHref = sanitizeUrl(origin.canonicalUrl);
    const linkHtml = safeHref
      ? `<a class="phys-media-link" href="${safeHref}" target="_blank" rel="noopener noreferrer">${escapeHtml(origin.canonicalUrl)}</a>`
      : origin.canonicalUrl
        ? `<span class="phys-media-link">${escapeHtml(origin.canonicalUrl)}</span>`
        : '';
    const recycledHtml = origin.recycledAcrossWindows
      ? `<p class="phys-recycled" data-recycled="true"><strong>Recycled Media</strong> — prior sighting${origin.priorSeenAt ? ` on ${escapeHtml(factCheckDate(origin.priorSeenAt) || origin.priorSeenAt)}` : ''}${origin.priorTitle ? `: “${escapeHtml(origin.priorTitle)}”` : ''}</p>`
      : '';
    const firstSeenLabel = origin.firstSeenAt ? factCheckDate(origin.firstSeenAt) || origin.firstSeenAt : '';
    const countsLabel = `${origin.itemCount} item${origin.itemCount === 1 ? '' : 's'} · ${origin.repostCount} repost${origin.repostCount === 1 ? '' : 's'} collapsed`;
    const safeUploader = origin.firstSeenUploader.trim();
    return `<li class="phys-media-row" data-recycled="${origin.recycledAcrossWindows ? 'true' : 'false'}">
        <div class="phys-media-top">
          <span class="phys-media-origin">Origin <code>${escapeHtml(origin.originId)}</code>${safeUploader ? ` · ${escapeHtml(safeUploader)}` : ''}</span>
          <span class="phys-media-counts">${escapeHtml(countsLabel)}</span>
        </div>
        ${firstSeenLabel ? `<p class="phys-media-time">First seen ${escapeHtml(firstSeenLabel)}</p>` : ''}
        ${linkHtml}
        ${recycledHtml}
      </li>`;
  }).join('');

  return `<section class="vc-section" aria-labelledby="phys-media-title">
      <h2 id="phys-media-title">Media provenance &amp; repost trail</h2>
      <ul class="phys-media-list">${rows}</ul>
    </section>`;
}

function renderVerdictTraceHtml(trace: PhysicalVerdictTraceView | null): string {
  if (!trace) return '';
  const summaryMeta = `${trace.sensorsQueried.length} sensor${trace.sensorsQueried.length === 1 ? '' : 's'} · ${trace.rulesEvaluated.length} rule${trace.rulesEvaluated.length === 1 ? '' : 's'}${trace.overrides.length > 0 ? ` · ${trace.overrides.length} override${trace.overrides.length === 1 ? '' : 's'}` : ''}`;
  const sensors = trace.sensorsQueried.length > 0
    ? trace.sensorsQueried.map((s) => `<code>${escapeHtml(s)}</code>`).join(' ')
    : '<span class="phys-trace-none">none</span>';
  const rules = trace.rulesEvaluated.length > 0
    ? trace.rulesEvaluated.map((r) => `<code>${escapeHtml(r)}</code>`).join(' ')
    : '<span class="phys-trace-none">none</span>';
  const evidence = trace.evidenceIds.length > 0
    ? trace.evidenceIds.map((e) => `<code>${escapeHtml(e)}</code>`).join(' ')
    : '<span class="phys-trace-none">none</span>';
  const overridesHtml = trace.overrides.length > 0
    ? `<div class="phys-trace-row"><span class="phys-trace-k">Overrides</span><ul class="phys-override-list">${trace.overrides.map((o) => `<li><code>${escapeHtml(o.ruleId)}</code> (${escapeHtml(o.fromState)} → ${escapeHtml(o.toState)}): ${escapeHtml(o.reason)}</li>`).join('')}</ul></div>`
    : '';

  return `<details class="phys-trace">
      <summary>Verdict trace <span class="phys-trace-meta">${escapeHtml(summaryMeta)}</span></summary>
      <div class="phys-trace-body">
        <div class="phys-trace-row"><span class="phys-trace-k">Category</span><code>${escapeHtml(trace.claimCategory)}</code></div>
        <div class="phys-trace-row"><span class="phys-trace-k">Final state</span><code>${escapeHtml(trace.finalState)}</code></div>
        <div class="phys-trace-row"><span class="phys-trace-k">Sensors queried</span><div class="phys-trace-vals">${sensors}</div></div>
        <div class="phys-trace-row"><span class="phys-trace-k">Rules evaluated</span><div class="phys-trace-vals">${rules}</div></div>
        ${overridesHtml}
        <div class="phys-trace-row"><span class="phys-trace-k">Evidence IDs</span><div class="phys-trace-vals">${evidence}</div></div>
      </div>
    </details>`;
}

/**
 * Physical Sensor Corroboration section (#11764), rendered asynchronously below
 * the text coverage card. Never grades a claim true/false; never blocks headline coverage.
 * `null` renders the loading state.
 */
export function renderPhysicalVerificationHtml(result: PhysicalVerificationResult | null, now = Date.now()): string {
  if (result === null) {
    return `<section class="vc-physical phys-tone-loading" data-physical-state="loading" aria-labelledby="vc-physical-title" aria-live="polite">
        <div class="phys-head-row">
          <h2 id="vc-physical-title" class="phys-eyebrow">Physical sensor corroboration</h2>
          <span class="phys-pill phys-pill-loading">Checking sensors…</span>
        </div>
        <p class="vc-note">Querying orbital passes, FIRMS thermal, aviation NOTAMs, maritime warnings, outages, and seismology…</p>
      </section>`;
  }

  const stateView = PHYSICAL_STATE_VIEW[result.physicalState] ?? PHYSICAL_STATE_VIEW.unavailable;
  const degradedBadge = result.degraded
    ? '<span class="phys-degraded" data-degraded="true">Degraded read</span>'
    : '';
  const bodyCopy = result.errorMessage || stateView.body;
  const locationHtml = renderLocationPreviewHtml(result.verdictTrace);
  const matrixHtml = renderSensorMatrixHtml(result.observations, now);
  const mediaHtml = renderMediaTrailHtml(result.mediaOrigins);
  const traceHtml = renderVerdictTraceHtml(result.verdictTrace);

  return `<section class="vc-physical phys-tone-${stateView.tone}" data-physical-state="${escapeHtml(result.physicalState)}" aria-labelledby="vc-physical-title" aria-live="polite">
      <div class="phys-head-row">
        <h2 id="vc-physical-title" class="phys-eyebrow">Physical sensor corroboration</h2>
        <div class="phys-pills">
          <span class="phys-pill phys-pill-${stateView.tone}">${escapeHtml(stateView.label)}</span>
          ${degradedBadge}
        </div>
      </div>
      <div class="phys-verdict">
        <h3 class="phys-verdict-title">${escapeHtml(stateView.title)}</h3>
        <p class="phys-verdict-body">${escapeHtml(bodyCopy)}</p>
      </div>
      ${locationHtml}
      ${matrixHtml}
      ${mediaHtml}
      ${traceHtml}
      <p class="vc-caveat">${escapeHtml(result.caveat)}</p>
    </section>`;
}
