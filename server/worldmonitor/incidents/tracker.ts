import { haversineKm } from '../../../shared/geo-distance.js';
import {
  classifyReport,
  computeCorroboration,
  incidentHeadlineKey,
  normalizeIncidentText,
  withoutNegatedAssaults,
} from './classify';
import { LOCALITY_RADIUS_KM, explicitlyRejectsPoint, geolocateReport, redactPersonalAddress } from './geolocate';
import {
  asIncidentId,
  asReportId,
  type ClassifiedReport,
  type ClosureArea,
  type DisruptedService,
  type EvacuationStatus,
  type IncidentArea,
  type IncidentChangeKind,
  type IncidentClass,
  type IncidentId,
  type IncidentLocation,
  type IncidentRecord,
  type IncidentRevision,
  type IncidentSeverity,
  type LifecycleState,
  type LocalizedText,
  type ObservableImpact,
  type RawIncidentReport,
  type ReportId,
  type SerializedIncidentStore,
  type SourceAuthority,
  type SourceLineageEntry,
} from './schema';

const MATCH_TIME_WINDOW_MS = 18 * 60 * 60 * 1000;
const US_LOCAL_MATCH_WINDOW_MS = 6 * 60 * 60 * 1000;
const AUTHORITY_RANK: Record<SourceAuthority, number> = {
  official: 5, wire: 4, major_media: 3, local_media: 2, unknown: 1, aggregator_signal: 0,
};
const POINT_MATCH_MAX_KM = 5;
const LOCALITY_MATCH_MAX_KM = 25;

const SEVERITY_RANK: Readonly<Record<IncidentSeverity, number>> = {
  unknown: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const EVACUATION_RANK: Readonly<Record<EvacuationStatus, number>> = {
  unknown: 0,
  none: 1,
  advised: 2,
  ordered: 3,
};

const CLOSURE_RANK: Readonly<Record<ClosureArea, number>> = {
  unknown: 0,
  none: 1,
  site: 2,
  district: 3,
  municipality: 4,
  corridor: 5,
  region: 6,
  cross_border: 7,
};

const PRECISION_RANK: Readonly<Record<IncidentLocation['precision'], number>> = {
  unknown: 0,
  region: 1,
  multi_area: 2,
  locality: 3,
  point: 4,
};

const ALLOWED_LIFECYCLE_TRANSITIONS: Readonly<Record<LifecycleState, readonly LifecycleState[]>> = {
  new: ['developing', 'resolved', 'withdrawn', 'unknown'],
  developing: ['developing', 'resolved', 'withdrawn', 'unknown'],
  resolved: ['developing', 'withdrawn', 'unknown'],
  withdrawn: ['developing', 'resolved'],
  unknown: ['developing', 'resolved', 'withdrawn'],
};

function fnv1a64Hex(input: string, seedOffset: bigint): string {
  let h = (0xcbf29ce484222325n ^ seedOffset) & 0xffffffffffffffffn;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i++) {
    h ^= BigInt(input.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, '0');
}

function deterministicIncidentId(seed: string): IncidentId {
  const hi = fnv1a64Hex(seed, 0n);
  const lo = fnv1a64Hex(`${seed}|v1`, 0x9e3779b97f4a7c15n);
  return asIncidentId(`inc_${hi}${lo.slice(0, 8)}`);
}

function canonicalPlaceKey(location: IncidentLocation): string {
  switch (location.precision) {
    case 'point':
    case 'locality':
      return `${location.countryCode}:${location.adminCodes.inseeCode ?? location.adminCodes.nuts3 ?? normalizeIncidentText(location.label)}`;
    case 'region': {
      const statePrefix = location.countryCode === 'US' && location.adminCodes.admin1
        ? `${normalizeIncidentText(location.adminCodes.admin1)}:`
        : '';
      return `${location.countryCode}:region:${statePrefix}${location.adminCodes.nuts2 ?? normalizeIncidentText(location.label)}`;
    }
    case 'multi_area':
      return `multi:${location.areas
        .map((a) => `${a.countryCode}:${normalizeIncidentText(a.name)}`)
        .sort()
        .join('+')}`;
    case 'unknown':
      return `unknown:${location.countryCode ?? 'xx'}`;
  }
}

function effectiveEventTime(report: RawIncidentReport): number {
  return typeof report.occurredAt === 'number' && Number.isFinite(report.occurredAt)
    ? report.occurredAt
    : matchTime(report);
}

function computeBaseSeed(
  report: RawIncidentReport,
  classified: ClassifiedReport,
  location: IncidentLocation,
): string {
  const placeKey = canonicalPlaceKey(location);
  const dayBucket = Math.floor(effectiveEventTime(report) / 86_400_000);
  const topicSlot = report.externalEventKey
    ? `ext:${normalizeIncidentText(report.externalEventKey)}`
    : classified.incidentClass;
  // Locality outages with disjoint services never match, even on the same day.
  const services = !report.externalEventKey && location.precision !== 'point' &&
    classified.incidentClass === 'infrastructure_outage' && classified.impact.disruptedServices.length
    ? `|svc:${[...classified.impact.disruptedServices].sort().join(',')}`
    : '';
  return `${classified.incidentClass}|${placeKey}|${dayBucket}|${topicSlot}${services}`;
}

function mergeImpact(impacts: readonly ObservableImpact[]): ObservableImpact {
  let evacuation: EvacuationStatus = 'unknown';
  const serviceSet = new Set<DisruptedService>();
  let closureArea: ClosureArea = 'unknown';
  let durationMinutes: number | 'unknown' = 'unknown';
  let affectedPopulation: number | 'unknown' = 'unknown';
  let fatalities: number | 'unknown' = 'unknown';
  let injuries: number | 'unknown' = 'unknown';

  for (const impact of impacts) {
    if (EVACUATION_RANK[impact.evacuation] > EVACUATION_RANK[evacuation]) {
      evacuation = impact.evacuation;
    }
    for (const svc of impact.disruptedServices) serviceSet.add(svc);
    if (CLOSURE_RANK[impact.closureArea] > CLOSURE_RANK[closureArea]) {
      closureArea = impact.closureArea;
    }
    if (impact.durationMinutes !== 'unknown') {
      durationMinutes =
        durationMinutes === 'unknown'
          ? impact.durationMinutes
          : Math.max(durationMinutes, impact.durationMinutes);
    }
    if (impact.affectedPopulation !== 'unknown') {
      affectedPopulation =
        affectedPopulation === 'unknown'
          ? impact.affectedPopulation
          : Math.max(affectedPopulation, impact.affectedPopulation);
    }
    if (impact.casualties.fatalities !== 'unknown') {
      fatalities =
        fatalities === 'unknown'
          ? impact.casualties.fatalities
          : Math.max(fatalities, impact.casualties.fatalities);
    }
    if (impact.casualties.injuries !== 'unknown') {
      injuries =
        injuries === 'unknown'
          ? impact.casualties.injuries
          : Math.max(injuries, impact.casualties.injuries);
    }
  }

  return {
    evacuation,
    disruptedServices: [...serviceSet].sort() as DisruptedService[],
    closureArea,
    durationMinutes,
    affectedPopulation,
    casualties: { fatalities, injuries },
  };
}

function pickCanonicalClass(classified: readonly ClassifiedReport[]): IncidentClass {
  const counts = new Map<IncidentClass, number>();
  for (const c of classified) {
    if (c.incidentClass === 'unknown') continue;
    counts.set(c.incidentClass, (counts.get(c.incidentClass) ?? 0) + (c.authority === 'official' ? 3 : 1));
  }
  let best: IncidentClass = 'unknown';
  let bestScore = 0;
  for (const [cls, score] of counts) {
    if (score > bestScore || (score === bestScore && cls < best)) {
      best = cls;
      bestScore = score;
    }
  }
  return best;
}

function pickCanonicalSeverity(classified: readonly ClassifiedReport[]): IncidentSeverity {
  let best: IncidentSeverity = 'unknown';
  for (const c of classified) {
    if (c.isLowConfidenceSignal) continue;
    if (SEVERITY_RANK[c.severity] > SEVERITY_RANK[best]) {
      best = c.severity;
    }
  }
  return best;
}

// Keep late arrivals in evidence order, but never let a feed date outrun intake.
function evidenceTime(report: Pick<RawIncidentReport, 'publishedAt' | 'ingestedAt'>): number {
  return Math.min(report.publishedAt, report.ingestedAt ?? report.publishedAt);
}

const MAX_FIRST_PUBLISHED_SHIFT_MS = 36 * 60 * 60 * 1000;

// Editorial RSS pubDate refreshes carry firstPublishedAt so updated articles stay within
// their original corroboration window without shifting retention or lifecycle chronology.
function matchTime(report: Pick<RawIncidentReport, 'publishedAt' | 'ingestedAt' | 'firstPublishedAt'>): number {
  const base = evidenceTime(report);
  return typeof report.firstPublishedAt === 'number'
    && Number.isFinite(report.firstPublishedAt)
    && report.firstPublishedAt < base
    && base - report.firstPublishedAt <= MAX_FIRST_PUBLISHED_SHIFT_MS
    ? report.firstPublishedAt
    : base;
}

function computeIncidentMatchTime(inc: IncidentRecord): number {
  if (inc.timestamps.occurredAt !== null) return inc.timestamps.occurredAt;
  const first = inc.sources[0];
  if (!first) return inc.timestamps.firstSeenAt;
  let bestRank = AUTHORITY_RANK[first.authority];
  let bestTime = matchTime(first);
  for (let i = 1; i < inc.sources.length; i++) {
    const source = inc.sources[i]!;
    const rank = AUTHORITY_RANK[source.authority];
    const t = matchTime(source);
    if (rank > bestRank || (rank === bestRank && t < bestTime)) {
      bestRank = rank;
      bestTime = t;
    }
  }
  return bestTime;
}

function pickBestLocation(
  reports: readonly RawIncidentReport[],
  classified: readonly ClassifiedReport[],
  getLocation: (report: RawIncidentReport) => IncidentLocation = geolocateReport,
): { location: IncidentLocation; correctionId?: string } {
  const classifiedById = new Map(classified.map((c) => [c.reportId, c]));
  const nonSignalReports = reports.filter((r) => {
    const c = classifiedById.get(asReportId(r.reportId));
    return !c?.isLowConfidenceSignal;
  });
  const candidateReports = nonSignalReports.length > 0 ? nonSignalReports : reports;

  // A newer targeted official correction can explicitly invalidate a more
  // precise point. An ordinary locality mention must leave the point intact.
  const corrections = candidateReports.filter(r => {
    const c = classifiedById.get(asReportId(r.reportId));
    return r.targetIncidentId && c?.authority === 'official' && c.inclusion.included &&
      c.inclusion.reportKind === 'correction' && getLocation(r).precision === 'locality';
  });
  let bestCorrection: RawIncidentReport | undefined;
  let best: IncidentLocation | undefined;
  let bestScore = -1;

  for (const r of candidateReports) {
    const c = classifiedById.get(asReportId(r.reportId));
    const correction = c?.inclusion.included && c.inclusion.reportKind === 'correction';
    if (correction && c.authority !== 'official') continue;
    const loc = getLocation(r);
    if (loc.precision === 'point' && corrections.some(update =>
      evidenceTime(update) > evidenceTime(r) && explicitlyRejectsPoint(update, loc))) continue;
    // A location-free correction supplies no competing location evidence.
    const official = c?.authority === 'official' && loc.precision !== 'unknown';
    const score = (official ? 10 : 0) + PRECISION_RANK[loc.precision] * 2 + (correction ? 1 : 0);
    const newerCorrection = correction && bestCorrection && (
      evidenceTime(r) > evidenceTime(bestCorrection) ||
      (evidenceTime(r) === evidenceTime(bestCorrection) &&
        (r.ingestedAt ?? r.publishedAt) >= (bestCorrection.ingestedAt ?? bestCorrection.publishedAt))
    );
    if (score > bestScore || (score === bestScore && newerCorrection)) {
      bestCorrection = correction ? r : undefined;
      best = loc;
      bestScore = score;
    }
  }

  return {
    correctionId: bestCorrection?.reportId,
    location: best ?? {
      precision: 'unknown',
      label: 'Unknown location',
      provenance: 'missing',
      approximate: true,
      eligibleForPreciseMapQuery: false,
      redactedPersonalAddress: false,
    },
  };
}

// Different kinds of violence in the same municipality are not corroboration.
function securitySubjects(text: string): string[] {
  const subjects: string[] = [];
  if (/\b(?:otages?|hostage)\b/.test(text)) subjects.push('hostage');
  if (/\b(?:attentat|terror attack)\b/.test(text)) subjects.push('terror');
  if (/\b(?:agressee?s?|agression)\b/.test(withoutNegatedAssaults(text))) subjects.push('assault');
  if (/\b(?:braquage|vol a main armee|braquee?s?.{0,50}sequestree?s?)\b/.test(text)) subjects.push('robbery');
  if (/\b(?:bombe|colis suspect|engin explosif|bomb threat|suspicious package|explosive device)\b/.test(text)) subjects.push('bomb');
  if (/\b(?:stabbing|couteau|arme blanche|poignard\w*)\b/.test(text)) subjects.push('stabbing');
  if (/\b(?:shooting|fusillade|coups? de feu|(?:ouvre|ouvrent|ouvert) le feu|tirs?|fusil|par balles?)\b/.test(text)) subjects.push('shooting');
  return subjects;
}

const ROMAN_DISTRICTS = 'i ii iii iv v vi vii viii ix x xi xii xiii xiv xv xvi xvii xviii xix xx'.split(' ');

function officerShootingDistrict(title: string): number {
  const district = title.match(/\b(\d{1,2}|[ivx]{1,5})(?:er|e|eme) arrondissement\b/)?.[1];
  if (!district || !/\bpolicier(?:e)? (?:blesse|touche)e?\b/.test(title) ||
      !securitySubjects(title).includes('shooting')) return 0;
  const number = Number(district) || ROMAN_DISTRICTS.indexOf(district) + 1;
  return number <= ROMAN_DISTRICTS.length ? number : 0;
}

function reportsOfficerShootingIn(inc: IncidentRecord, district: number): boolean {
  return inc.sources.some(s => !s.isLowConfidenceSignal && s.reportKind === 'current_incident' &&
    officerShootingDistrict(normalizeIncidentText(s.originalTitle)) === district);
}

function reportSubjects(title: string, summary?: string): string[] {
  const subjects = securitySubjects(title);
  return subjects.length || !summary ? subjects : securitySubjects(normalizeIncidentText(summary));
}

const detailWords = (text: string): string[] =>
  (text.match(/[a-z]{4,}/g) ?? []).map(word => word.replace(/(?:ne|e+)?s?$/, ''));

// Words common to street-assault reports. They identify neither the victim nor the attacker.
const GENERIC_ASSAULT_WORDS = new Set(detailWords(`
  homme femme personne individu inconnu victime jeune auteur suspect agresse agresseur agression
  violent violente violence violemment physiquement frappe blesse blessure grave gravement leger legerement hopital
  centre ville rue plein pleine quartier commune place devant proche region departement
  lundi mardi mercredi jeudi vendredi samedi dimanche matin matinee midi soir soiree nuit jour journee hier
  aujourd semaine decembre janvier fevrier mars avril juin juillet aout septembre octobre novembre
  police enquete ouverte plainte porte depose interpelle arrete garde parquet justice temoin appel
  avoir avait etait etaient sont ete etre apres avant avec sans dans pour contre depuis pendant alors selon vers chez
  elle elles leur leurs cette celui plusieurs deux trois quatre cinq dont mais comme plus tres tout toute
  info direct video
`));

function assaultDetails(text: string, location: IncidentLocation): Set<string> {
  const { admin1 = '', admin2 = '' } = location.precision === 'locality' ? location.adminCodes : {};
  const place = new Set(detailWords(normalizeIncidentText(`${location.label} ${admin1} ${admin2}`)));
  return new Set(detailWords(text).filter(word => word.length > 2 && !GENERIC_ASSAULT_WORDS.has(word) && !place.has(word)));
}

// Unrelated street assaults are common in one city. Require a headline word that
// both reports use, such as the victim's role or name. Summaries alone are too broad.
function sharesAssaultDetail(a: RawIncidentReport, b: RawIncidentReport, location: IncidentLocation): boolean {
  const mentions = (from: RawIncidentReport, to: RawIncidentReport) => {
    const known = assaultDetails(normalizeIncidentText(`${to.title} ${to.summary ?? ''}`), location);
    return [...assaultDetails(normalizeIncidentText(from.title), location)].some(word => known.has(word));
  };
  return mentions(a, b) || mentions(b, a);
}

const FR_CROSS_CLASS_PAIRS: Readonly<Partial<Record<IncidentClass, readonly IncidentClass[]>>> = {
  hazard_weather: ['transport_disruption', 'traffic_accident'],
  transport_disruption: ['hazard_weather', 'traffic_accident', 'fire'],
  traffic_accident: ['transport_disruption', 'hazard_weather', 'fire'],
  fire: ['industrial_accident', 'civil_unrest', 'security_threat', 'transport_disruption', 'traffic_accident'],
  civil_unrest: ['fire', 'industrial_accident', 'security_threat'],
  industrial_accident: ['fire', 'civil_unrest'],
  security_threat: ['civil_unrest', 'fire'],
};

const FR_ORDINAL_EVENT_RE =
  /\b(deuxieme|2e|2eme|seconde?|troisieme|3e|3eme|quatrieme|4e|4eme|autre)\s+(?:fusillade|incendie|accident|agression|attaque|explosion|braquage|drame)\b/;

function frEventOrdinal(text: string): string | null {
  const raw = text.match(FR_ORDINAL_EVENT_RE)?.[1];
  if (!raw) return null;
  if (raw === 'deuxieme' || raw === '2e' || raw === '2eme' || raw === 'second' || raw === 'seconde') return '2';
  if (raw === 'troisieme' || raw === '3e' || raw === '3eme') return '3';
  if (raw === 'quatrieme' || raw === '4e' || raw === '4eme') return '4';
  return raw;
}

function frDistrictNumbers(text: string): Set<number> {
  const found = new Set<number>();
  for (const m of text.matchAll(/\b(\d{1,2}|[ivx]{1,5})(?:er|e|eme) arrondissement\b/g)) {
    const raw = m[1];
    if (!raw) continue;
    const n = Number(raw) || ROMAN_DISTRICTS.indexOf(raw) + 1;
    if (n > 0 && n <= ROMAN_DISTRICTS.length) found.add(n);
  }
  return found;
}

const frTokens = (text: string): string[] =>
  (text.match(/[a-z]{4,}/g) ?? [])
    .map(word => (word.length >= 5 ? word.replace(/(?:ne|e+)?s?$/, '') : word));

const FR_VENUE_TYPE_PATTERNS: ReadonlyArray<readonly [string, string]> = [
  ['school', 'groupe\\s+scolaire|ecoles?(?:\\s+(?:maternelles?|primaires?|elementaires?|privees?|publiques?))*|colleges?(?:\\s+(?:prives?|publics?))?|lycees?(?:\\s+(?:professionnels?|techniques?|polyvalents?|prives?|publics?|internationaux?))?|universites?|facultes?'],
  ['church', 'cathedrales?|basiliques?|eglises?|mosquees?|synagogues?'],
  ['mall', 'centres?\\s+commercia(?:l|ux)|galeries?\\s+commerciales?|supermarches?|hypermarches?'],
  ['hospital', 'hopita(?:l|ux)(?:\\s+(?:psychiatriques?|universitaires?))?|cliniques?'],
  ['station', 'gares?(?:\\s+(?:sncf|tgv|rer|routieres?))?|stations?(?:\\s+de\\s+(?:metro|tramway|rer))?'],
  ['park', 'parcs?(?:\\s+(?:naturels?|municipaux?))?|jardins?'],
  ['stadium', 'stades?|gymnases?'],
  ['prison', 'maisons?\\s+d[\'’]arret|centres?\\s+penitentiaires?|prisons?'],
  ['hotel', 'hotels?'],
  ['district', 'cites?'],
];

// Match venue descriptors case-insensitively, then capture the capitalized proper name case-sensitively.
const FR_VENUE_PREFIX_RE = new RegExp(
  `(?<!\\p{L})(?:${FR_VENUE_TYPE_PATTERNS.map(([kind, pat]) => `(?<${kind}>${pat})`).join('|')})\\s+(?:d['’]|de\\s+la\\s+|du\\s+|des\\s+|de\\s+)?`,
  'giu',
);

const FR_VENUE_PROPER_NAME_RE =
  /^([\p{Lu}][\p{L}\p{M}'’-]*(?:(?:\s+(?:de\s+la|de|du|des|d['’]|la|le|les))?\s+[\p{Lu}][\p{L}\p{M}'’-]*){0,4})/u;

const FR_TRANSFER_DESTINATION_PREFIX_RE =
  /\b(?:evacuee?s?|transportee?s?|transferee?s?|conduite?s?|admise?s?|hospitalisee?s?|relogee?s?|accueillie?s?)\s+(?:a|au|aux|vers|dans)\s+(?:l['’]|la\s+|le\s+|un\s+|une\s+)?$/i;

const FR_VENUE_TRAILING_PREP_RE = /^(?:a|au|aux|en|dans|sur|pres|vers|pour|par|avec|sans|apres|avant|suite|pendant|lors|de|du|des|d|la|le|les)$/;

function frNamedVenues(rawTitle: string, location: IncidentLocation): Map<string, Set<string>> {
  const { admin1 = '', admin2 = '' } =
    location.precision === 'locality' || location.precision === 'region' ? location.adminCodes : {};
  const placeLabels = [location.label, admin1, admin2]
    .filter(Boolean)
    .map(s => normalizeIncidentText(s).replace(/[^a-z0-9]+/g, ' ').trim())
    .filter(Boolean);
  const placeSet = new Set(placeLabels);
  // Fold accents while preserving uppercase initials so capitalized proper names stay detectable.
  const foldedTitle = rawTitle.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const venues = new Map<string, Set<string>>();
  for (const m of foldedTitle.matchAll(FR_VENUE_PREFIX_RE)) {
    const groups = m.groups;
    const matchIndex = m.index ?? 0;
    if (!groups) continue;
    // A transfer or sheltering destination ("évacués vers l'hôpital Necker") is not a conflicting event site.
    if (FR_TRANSFER_DESTINATION_PREFIX_RE.test(foldedTitle.slice(Math.max(0, matchIndex - 60), matchIndex))) continue;
    let kind = '';
    for (const [k] of FR_VENUE_TYPE_PATTERNS) {
      if (groups[k]) { kind = k; break; }
    }
    if (!kind) continue;
    const tail = foldedTitle.slice(matchIndex + m[0].length);
    const rawName = tail.match(FR_VENUE_PROPER_NAME_RE)?.[1];
    if (!rawName) continue;
    const nameTokens = normalizeIncidentText(rawName)
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    let normName = nameTokens.join(' ');
    for (const place of placeLabels) {
      if (normName.endsWith(` ${place}`)) {
        normName = normName.slice(0, -place.length - 1).trim();
      }
    }
    const trimmedTokens = normName.split(/\s+/).filter(Boolean);
    while (trimmedTokens.length > 0 && FR_VENUE_TRAILING_PREP_RE.test(trimmedTokens[trimmedTokens.length - 1]!)) {
      trimmedTokens.pop();
    }
    normName = trimmedTokens.join(' ');
    if (!normName || normName.length < 3 || placeSet.has(normName)) continue;
    if (trimmedTokens.every(t => GENERIC_FR_EVENT_WORDS.has(t))) continue;
    let names = venues.get(kind);
    if (!names) {
      names = new Set<string>();
      venues.set(kind, names);
    }
    names.add(normName);
  }
  return venues;
}

function frVenuesConflict(a: Map<string, Set<string>>, b: Map<string, Set<string>>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  let anyShared = false;
  for (const [kind, aNames] of a) {
    const bNames = b.get(kind);
    if (!bNames) continue;
    if (![...aNames].some(n => bNames.has(n))) return true;
    anyShared = true;
  }
  return !anyShared;
}

const FR_STREET_PREFIX_RE =
  /(?<!\p{L})(?<!\b(?:au|en|sur|mis en|mise en|prises? en|prend(?:re)?|pris)\s+)(?<kind>rue|avenue|boulevard|place|impasse|allee|quai|cours|square|esplanade|passage|chemin|faubourg|parvis|porte)\s+(?<prep>(?:de\s+la|de\s+l['’]|du|des|de|d['’])\s+)?/giu;

// Internal thoroughfare key for clustering only (never surfaced in public output).
// Preserves street names whose words are generic elsewhere (e.g. "rue de la Gare")
// and detects conflicting streets/squares in the same city ("rue Garibaldi" vs "place Bellecour").
function frStreetLocations(rawText: string, location: IncidentLocation): Set<string> {
  const { admin1 = '', admin2 = '' } =
    location.precision === 'locality' || location.precision === 'region' ? location.adminCodes : {};
  const placeLabels = [location.label, admin1, admin2]
    .filter(Boolean)
    .map(s => normalizeIncidentText(s).replace(/[^a-z0-9]+/g, ' ').trim())
    .filter(Boolean);
  const placeSet = new Set(placeLabels);
  const folded = rawText.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const streets = new Set<string>();
  for (const m of folded.matchAll(FR_STREET_PREFIX_RE)) {
    const matchIndex = m.index ?? 0;
    if (FR_TRANSFER_DESTINATION_PREFIX_RE.test(folded.slice(Math.max(0, matchIndex - 60), matchIndex))) continue;
    const kind = normalizeIncidentText(m.groups?.kind ?? '');
    if (!kind) continue;
    const prep = normalizeIncidentText(m.groups?.prep ?? '').replace(/[^a-z0-9]+/g, ' ').trim();
    const tail = folded.slice(matchIndex + m[0].length);
    const rawName = tail.match(FR_VENUE_PROPER_NAME_RE)?.[1];
    if (!rawName) continue;
    let normName = normalizeIncidentText(rawName).replace(/[^a-z0-9]+/g, ' ').trim();
    for (const place of placeLabels) {
      if (normName.endsWith(` ${place}`)) {
        normName = normName.slice(0, -place.length - 1).trim();
      }
    }
    const trimmedTokens = normName.split(/\s+/).filter(Boolean);
    while (trimmedTokens.length > 0 && FR_VENUE_TRAILING_PREP_RE.test(trimmedTokens[trimmedTokens.length - 1]!)) {
      trimmedTokens.pop();
    }
    normName = trimmedTokens.join(' ');
    if (!normName || normName.length < 3 || (!prep && placeSet.has(normName))) continue;
    streets.add([kind, prep, normName].filter(Boolean).join(' '));
  }
  return streets;
}

function frStreetsConflict(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  return ![...a].some(s => b.has(s));
}

// Generic French news, seasonal, weather, event-type, transport-mode, and venue-category boilerplate.
// Two same-commune reports sharing only these words must not merge.
const GENERIC_FR_EVENT_WORDS = new Set([
  ...GENERIC_ASSAULT_WORDS,
  ...frTokens(`
    deux trois quatre cinq six sept huit neuf dix
    pour dans avec sans sous vers chez entre contre apres avant depuis pendant durant lors alors selon dont mais
    plus tres tout toute tous toutes aussi encore toujours plusieurs quelques autre autres meme memes bien
    fait faits faire etre etait etaient avait avaient sont avoir peut peuvent doit doivent veut
    nouvel nouvelle nouvelles nouveau nouveaux reveillon sylvestre saint noel fete annee hiver printemps automne
    tempete eric meteo vigilance orange rouge jaune alerte vent vents pluie pluies rafale rafales neige verglas
    orage orages grele eaux submersion inondation inondations crue crues avalanche avalanches eboulement seisme effondrement
    important importante importants importantes mobilise mobilisee mobilises mobilisees mobilisation
    domicile domiciles caves eleve eleves intoxication intoxications
    route routes autoroute chaussee voie voies sens direction circulation trafic ligne lignes reseau service services
    perturbe perturbee perturbes perturbees perturbation perturbations interrompu interrompue interrompus interrompues
    bloque bloquee bloques bloquees annule annulee annules annulees supprime supprimee supprimes supprimees
    ralenti ralentie ralentis ralenties circule circulent panne pannes retard retards ferroviaire ferree
    ferme fermee fermes fermees fermeture fermees ouvert ouverte ouverts ouvertes
    secours pompier pompiers sapeur sapeurs policier policiers gendarme gendarmes mairie maire prefecture procureur
    enquete garde interpelle interpellee interpelles interpellees arrete arretee arretes arretees
    homme femme personne personnes victime victimes suspect suspects auteur auteurs jeune jeunes enfant enfants
    adolescent adolescents adolescente adolescentes mineur mineurs mineure mineures etudiant etudiants
    habitant habitants habitante habitantes riverain riverains riveraine riveraines
    conducteur conducteurs conductrice automobiliste automobilistes passager passagers voyageur voyageurs
    client clients usager usagers pieton pietons cycliste cyclistes motard motards
    mort morts morte mortes mortel mortelle decede decedee decedes decedees deces tuee tues meurt
    blesse blessee blesses blessees blessures grave graves grievement leger legerement urgence urgences absolue
    hopital hospitalise hospitalisee hospitalises hospitalisees secouru secourue secourus secourues
    sauve sauvee sauves sauvees evacue evacuee evacues evacuees evacuation evacuations
    transporte transportee transportes transportees
    accident accidents collision carambolage deraillement percute percutee percutes renverse renversee renverses
    ecrase ecrasee ecrases ecraser sortie
    incendie incendies incendiee incendier flamme flammes fumee fumees brasier
    explosion explosions explose explosent exploser explosee deflagration
    cyberattaque cyberattaques piratage hacker hackers rancongiciel ransomware
    fuite toxique monoxyde carbone produit produits chimique chimiques
    assassinat homicide meurtre abattu abattue abattus decouverte
    affrontement affrontements emeute emeutes caillasse lacrymogene debordement debordements
    fusillade fusillades braquage braquages attentat attentats attaque attaques otage otages
    bombe bombes colis couteau couteaux arme armes blanche balle balles tirs coup coups drame tragedie
    immeuble maison appartement logement batiment entrepot garage hangar local locaux
    ecole ecoles maternelle maternelles college colleges lycee lycees primaire primaires elementaire elementaires
    universite universites commercial commerciaux magasin magasins supermarche supermarches commerce commerces
    restaurant restaurants hotel hotels clinique cliniques parking parkings station stations gare gares
    cite cites parc parcs jardin jardins
    vehicule vehicules voiture voitures moto camion poids lourd train trains sncf metro metros tram tramway tramways
    autocar autocars navette navettes avion avions ferry
    sait bilan direct replay point cours lieu suite cause origine raison niveau cote pres proche loin nord ouest
    grand grande grands petit petite petits premier premiere dernier derniere france francais francaise
    region regions departement departements commune ville quartier secteur zone avenue boulevard place
    matin matinee midi soir soiree nuit jour journee hier aujourd semaine mois heure heures minute minutes
    lundi mardi mercredi jeudi vendredi samedi dimanche
    janvier fevrier mars avril juin juillet aout septembre octobre novembre decembre
    video videos photo photos info infos temoignage edito
    rien aucun aucune jamais ainsi notamment egalement environ moins beaucoup
    pris prend prennent retrouve retrouvee retrouves retrouvees decouvert decouverte decouverts decouvertes
    laisse laissent provoque provoquent chute tombe tombee tombes tombees coupe coupee coupes coupees
    endommage endommages endommagee detruit detruite detruits ravage ravagee ravages
    touche touchee touches touchent vise visee visent frappes frappe ouvre ouvrent
    ceux celle celles cela ceci cette leur leurs elles nous vous
    entrepris mise place places placee placees
  `),
]);

type FrEventKind = 'fire' | 'explosion' | 'crash' | 'weather' | 'rail' | 'cyber' | 'hazmat' | 'homicide' | 'fatality' | 'evacuation' | 'unrest';
type FrPrimaryCause = 'fire' | 'explosion' | 'crash' | 'weather' | 'rail' | 'cyber' | 'hazmat' | 'unrest' | 'weapon';

function frEventKinds(text: string): Set<FrEventKind> {
  const kinds = new Set<FrEventKind>();
  if (/\b(?:incendiee?s?|incendier|prend(?:re)? feu|pris feu|en feu|en flammes?|flammes?|brasier|calcinee?s?|brulee?s?|feux? de joie|feu (?:de |d[' ]?)(?:habitation|immeuble|maison|appartement|garage|voiture|vehicule|camion|bus|poids lourd|bateaux?|navires?|ferme|hangar|toiture|cheminee|local|locaux|commerce|restaurant|usine|entrepot|raffinerie))\b/.test(text)) {
    kinds.add('fire');
  }
  if (/\b(?:explosion|explose(?:nt|r|e)?|deflagration)\b/.test(text)) kinds.add('explosion');
  if (/\b(?:accident|collision|carambolage|percutee?s?|renversee?s?|deraillement|sortie de route|ecrasee?s?|ecraser)\b/.test(text)) {
    kinds.add('crash');
  }
  if (/\b(?:tempete|orages?|inondations?|crues?|grele|neige|verglas|vents? violents?|rafales?|pluies? intenses?|sous les eaux|submersion|avalanches?|vigilance (?:orange|rouge))\b/.test(text)) {
    kinds.add('weather');
  }
  if (/\b(?:tgv|ter|rer|sncf|trains?|ferroviaire|voie ferree)\b/.test(text)) kinds.add('rail');
  if (/\b(?:cyberattaque|piratage|hacker|rancongiciel|ransomware)\b/.test(text)) kinds.add('cyber');
  if (/\b(?:fuite de gaz|gaz toxique|monoxyde de carbone|produits? chimiques?)\b/.test(text)) kinds.add('hazmat');
  if (/\b(?:tuee?s?|assassinat|homicide|meurtre|abattue?s?|corps (?:retrouve|decouvert|calcine)|decouverte d'un corps)\b/.test(text)) {
    kinds.add('homicide');
  }
  if (/\b(?:morts?|mortel(?:le)?s?|decedee?s?|deces|tuee?s?|meurt)\b/.test(text)) kinds.add('fatality');
  if (/\b(?:evacuee?s?|evacuation)\b/.test(text)) kinds.add('evacuation');
  if (/\b(?:affrontements?|emeutes?|caillasse|gaz lacrymogene|debordements?)\b/.test(text)) kinds.add('unrest');
  return kinds;
}

const FR_WEAPON_SUBJECTS = new Set(['shooting', 'stabbing', 'bomb', 'robbery', 'hostage', 'terror']);

// Distinct primary causes that may legitimately describe the same incident across outlets.
const FR_COMPATIBLE_CAUSES: Readonly<Record<FrPrimaryCause, ReadonlySet<FrPrimaryCause>>> = {
  fire: new Set(['fire', 'explosion', 'unrest']),
  explosion: new Set(['explosion', 'fire', 'hazmat', 'weapon']),
  crash: new Set(['crash', 'weather', 'rail']),
  weather: new Set(['weather', 'crash', 'rail']),
  rail: new Set(['rail', 'crash', 'weather']),
  cyber: new Set(['cyber']),
  hazmat: new Set(['hazmat', 'explosion']),
  unrest: new Set(['unrest', 'fire', 'weapon']),
  weapon: new Set(['weapon', 'explosion', 'unrest']),
};

function frPrimaryCauses(kinds: Set<FrEventKind>, subjects: readonly string[]): Set<FrPrimaryCause> {
  const causes = new Set<FrPrimaryCause>();
  for (const k of ['fire', 'explosion', 'crash', 'weather', 'rail', 'cyber', 'hazmat', 'unrest'] as const) {
    if (kinds.has(k)) causes.add(k);
  }
  if (subjects.some(s => FR_WEAPON_SUBJECTS.has(s))) causes.add('weapon');
  return causes;
}

function frCausesConflict(a: Set<FrPrimaryCause>, b: Set<FrPrimaryCause>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const ca of a) {
    const compat = FR_COMPATIBLE_CAUSES[ca];
    for (const cb of b) {
      if (compat.has(cb)) return false;
    }
  }
  return true;
}

function frEventDetails(text: string, location: IncidentLocation): Set<string> {
  const placeParts = [location.label];
  if (location.precision === 'locality' || location.precision === 'region') {
    if (location.adminCodes.admin1) placeParts.push(location.adminCodes.admin1);
    if (location.adminCodes.admin2) placeParts.push(location.adminCodes.admin2);
  } else if (location.precision === 'multi_area') {
    for (const area of location.areas) {
      placeParts.push(area.name);
      if (area.adminCodes?.admin1) placeParts.push(area.adminCodes.admin1);
      if (area.adminCodes?.admin2) placeParts.push(area.adminCodes.admin2);
    }
  }
  const place = new Set(frTokens(normalizeIncidentText(placeParts.join(' '))));
  const details = new Set(frTokens(text).filter(word => !GENERIC_FR_EVENT_WORDS.has(word) && !place.has(word)));
  for (const road of text.match(/\b(?:[adn]|rn|rd)\d{1,4}\b/g) ?? []) details.add(road);
  return details;
}

function frSharedDistinctiveDetails(a: RawIncidentReport, b: RawIncidentReport, location: IncidentLocation): Set<string> {
  const shared = new Set<string>();
  const collect = (from: RawIncidentReport, to: RawIncidentReport) => {
    const known = frEventDetails(normalizeIncidentText(`${to.title} ${to.summary ?? ''}`), location);
    for (const word of frEventDetails(normalizeIncidentText(from.title), location)) {
      if (known.has(word)) shared.add(word);
    }
  };
  collect(a, b);
  collect(b, a);
  return shared;
}

function frEventsConflict(
  incoming: RawIncidentReport,
  prior: RawIncidentReport,
  location: IncidentLocation,
): boolean {
  const inTitle = normalizeIncidentText(incoming.title);
  const prTitle = normalizeIncidentText(prior.title);
  if (frEventOrdinal(inTitle) !== frEventOrdinal(prTitle)) return true;
  const inVenues = frNamedVenues(incoming.title, location);
  const prVenues = frNamedVenues(prior.title, location);
  if (frVenuesConflict(inVenues, prVenues)) return true;
  const inStreets = frStreetLocations(incoming.title, location);
  const prStreets = frStreetLocations(prior.title, location);
  if (frStreetsConflict(inStreets, prStreets)) return true;
  const inKinds = frEventKinds(`${inTitle} ${normalizeIncidentText(incoming.summary ?? '')}`);
  const prKinds = frEventKinds(`${prTitle} ${normalizeIncidentText(prior.summary ?? '')}`);
  if (inKinds.has('cyber') !== prKinds.has('cyber')) return true;
  const inCauses = frPrimaryCauses(inKinds, reportSubjects(inTitle, incoming.summary));
  const prCauses = frPrimaryCauses(prKinds, reportSubjects(prTitle, prior.summary));
  return frCausesConflict(inCauses, prCauses);
}

function frEventsCorroborateByDetails(
  incoming: RawIncidentReport,
  prior: RawIncidentReport,
  location: IncidentLocation,
): boolean {
  if (frEventsConflict(incoming, prior, location)) return false;
  const inTitle = normalizeIncidentText(incoming.title);
  const prTitle = normalizeIncidentText(prior.title);
  const inKinds = frEventKinds(`${inTitle} ${normalizeIncidentText(incoming.summary ?? '')}`);
  const prKinds = frEventKinds(`${prTitle} ${normalizeIncidentText(prior.summary ?? '')}`);
  const inStreets = frStreetLocations(`${incoming.title} ${incoming.summary ?? ''}`, location);
  const prStreets = frStreetLocations(`${prior.title} ${prior.summary ?? ''}`, location);
  if ([...inStreets].some(s => prStreets.has(s))) {
    for (const kind of inKinds) {
      if (prKinds.has(kind)) return true;
    }
  }
  const sharedDetails = frSharedDistinctiveDetails(incoming, prior, location);
  if (sharedDetails.size >= 2) return true;
  if (sharedDetails.size === 1) {
    for (const kind of inKinds) {
      if (prKinds.has(kind)) return true;
    }
  }
  return false;
}

const US_FATALITY_RE = /(?<!\bnon[- ])\b(?:dead|deadly|died|dies|killed|fatal|fatality|fatalities)\b/;
const US_NO_FATALITY_RE = /\b(?:(?:no|zero|without)(?: (?:any|reported|known))? (?:fatalities|fatality|deaths)|(?:no one|nobody|none|no (?:people|officers|residents))(?: (?:is|are|was|were|has|have|been|reported))* (?:dead|killed|died)|not (?:fatal|killed|dead))\b/g;
const US_OFFICER_INVOLVED_RE = /\b(?:officer[- ]involved|police shooting|deputy[- ]involved|trooper[- ]involved|officers? shoot|police shoot|shot by (?:police|officer|officers|deputy|deputies|trooper))\b/;
const US_NON_FIRE_EVENT_RE = /\b(?:(?:open(?:s|ed|ing)?|return(?:s|ed|ing)?|exchang(?:e|es|ed|ing)|under|cross|cease|rapid|gun)\s+fire|fire\s+(?:crews?|fighters?|dept\.?|department|officials?|chief|marshals?|rescue|ems|paramedics?|stations?|trucks?|engines?|responders?|personnel|units?|district|bureau|captain|spokesperson|battalion|service)|fire\s+and\s+rescue)\b/g;

function usEventSubjects(text: string): string[] {
  const subjects = securitySubjects(text);
  if (!subjects.includes('shooting') && /\b(?:shot|gunfire|shots fired|open(?:s|ed|ing)? fire)\b/.test(text)) subjects.push('shooting');
  if (!subjects.includes('robbery') && /\b(?:home invasion|armed robbery|robbery|carjacking)\b/.test(text)) subjects.push('robbery');
  const withoutNonFire = text.replace(US_NON_FIRE_EVENT_RE, ' ');
  if (/\b(?:fire|blaze|flames|inferno|wildfire|brush fire|house fire)\b/.test(withoutNonFire)) subjects.push('fire');
  if (/\b(?:explosion|blast|gas leak|hazmat|chemical spill|oil tank)\b/.test(text)) subjects.push('hazmat');
  if (/\b(?:crash|collision|wreck|pileup|derailment|overturned|hit by|struck by)\b/.test(text)) subjects.push('crash');
  return subjects;
}

const usTokens = (text: string): string[] =>
  (text.match(/[a-z0-9]{3,}/g) ?? []).map(word => word.replace(/(?<=[^s])s$/, ''));

// A venue type alone ("gas station", "high school") does not name a venue.
const US_VENUE_TYPE_WORDS = new Set(usTokens(`
  mall park plaza center school church store hotel motel bar club restaurant market bank shop station bridge tower complex neighborhood district
  gas grocery convenience liquor high middle elementary
`));

// Stock headline words. Two stories that share only these have no event in common.
const GENERIC_US_WORDS = new Set([...US_VENUE_TYPE_WORDS, ...usTokens(`
  police officer officers deputy deputies sheriff trooper state patrol department fire crews firefighter firefighters official officials authorities
  man woman men women person people victim suspect gunman driver child teen teenager boy girl adult resident residents family families
  dead deadly died dies killed fatal fatality non hurt injured injuries wounded critical hospital hospitalized condition survive survives survived
  after following during near around outside inside reported reports say says
  investigate investigates investigated investigating investigation investigator respond responds responded responding
  battle battles battled battling displace displaces displaced leave leaves leaving left
  identify identifies identified release releases released detail details new another separate additional
  multiple several involve involves involved involving apparent targeted mass
  shooting shootings shot shots fired gunfire stabbing stabbed crash collision blaze wreck rollover semi double single
  house home apartment building residence residential warehouse
  monday tuesday wednesday thursday friday saturday sunday morning afternoon evening night overnight early late today yesterday
  january february march april june july august september october november december year old month week day hour
  arrested arrest charged custody sought search scene road street avenue highway county city town local news update
  with from into onto over under about that this their there where when while been were have being
  the and for his her our its one two three four five car vehicle
`)]);

const US_NON_SITE_WORDS = new Set(usTokens(`
  scene hospital home house apartment building residence porch yard duty patrol foot hand gunpoint
  large least risk standby lockdown border work intersection roadway
  northbound southbound eastbound westbound block area side part
  respond responds responded responding
`));

const US_SUBLOCATION_WORDS = new Set(usTokens(`
  parking lot garage entrance exit lobby patio courtyard hallway roof rooftop basement floor wing sidewalk driveway ramp gate terminal concourse
`));

const US_GENERIC_SUBLOCATION_WORDS = new Set(usTokens(`
  parking lot garage entrance exit lobby patio hallway roof rooftop basement floor wing sidewalk driveway ramp concourse
`));

const US_STREET_CANONICAL: ReadonlyMap<string, string> = new Map(Object.entries({
  road: 'road',
  street: 'street',
  ave: 'avenue',
  avenue: 'avenue',
  highway: 'highway',
  hwy: 'highway',
  blvd: 'boulevard',
  boulevard: 'boulevard',
  drive: 'drive',
  lane: 'lane',
  way: 'way',
  pkwy: 'parkway',
  parkway: 'parkway',
  freeway: 'freeway',
  expressway: 'expressway',
  interstate: 'interstate',
}));

const US_DIRECTIONS: ReadonlyMap<string, string> = new Map(Object.entries({
  n: 'north', north: 'north', s: 'south', south: 'south', e: 'east', east: 'east', w: 'west', west: 'west',
  ne: 'northeast', northeast: 'northeast', nw: 'northwest', northwest: 'northwest',
  se: 'southeast', southeast: 'southeast', sw: 'southwest', southwest: 'southwest',
}));

const US_SEPARATE_EVENT_RE = /\b(second|2nd|third|3rd|fourth|4th|another|separate|additional|new)\s+(?:fatal\s+|deadly\s+)?(?:shooting|stabbing|fire|blaze|crash|collision|wreck|robbery|attack|incident|explosion|homicide|murder|one|case|scene)\b(?!\s+(?:victim|suspect|person|man|woman|teen|child|boy|girl|driver|passenger|officer|deputy|patient|arrest|death|fatality|body)\b)/g;
const US_NEW_INFO_RE = /^new\s+(?:fatal\s+|deadly\s+)?(?:shooting|stabbing|fire|blaze|crash|collision|wreck|robbery|attack|incident|explosion|homicide|murder)\s+(?:details?|info|information|updates?|video|footage|photos?|images?|reports?|findings?|evidence|leads?|charges?|timeline|statement|release)\b/;

function usSeparateEventMarker(text: string): string {
  for (const m of text.matchAll(US_SEPARATE_EVENT_RE)) {
    if (m[1] === 'new' && US_NEW_INFO_RE.test(text.slice(m.index))) continue;
    if (m[1] === 'second' || m[1] === '2nd') return '2';
    if (m[1] === 'third' || m[1] === '3rd') return '3';
    if (m[1] === 'fourth' || m[1] === '4th') return '4';
    return 'other';
  }
  return '';
}

const US_CORRIDOR_RE = /\b(?:(?:interstate|i)[- ]?(\d+)|loop\s+(\d+)|(?:highway|hwy)\s+(\d+)|(?:state\s+route|sr)[- ]?(\d+)|us[- ]?(\d+)|route\s+(\d+))\b/g;
const US_SITE_PREP_RE = /\b(?:at|near|outside|inside|along|on)\s+(?:the\s+|a\s+|an\s+)?/g;
const US_SITE_BEFORE_EVENT_RE = /((?:[a-z0-9'-]+\s+){1,5})(?=(?:shooting|stabbing|fire|blaze|crash|robbery|explosion)\b)/g;
const US_SITE_STOP_RE = /^(?:in|after|following|during|before|while|when|where|with|from|into|onto|leaving|leaves|left|kills|killed|injures|injured|sends|sent|prompts|prompted|causes|caused|closes|closed|shuts|blocks|blocked|near|at|on|for|to|by|as|is|was|are|were|has|have|had)$/;

function usLocationTokens(location: IncidentLocation): Set<string> {
  const { admin1 = '', admin2 = '' } =
    location.precision === 'locality' || location.precision === 'region' ? location.adminCodes : {};
  return new Set(usTokens(normalizeIncidentText(`${location.label} ${admin1} ${admin2}`)));
}

interface UsNamedSiteSet {
  readonly venues: Set<string>;
  readonly corridors: Set<string>;
}

// A direction is optional in a headline, so only two different directions conflict.
function usSameSite(a: string, b: string): boolean {
  if (a === b) return true;
  const [aFirst = '', ...aRest] = a.split(' ');
  const [bFirst = '', ...bRest] = b.split(' ');
  const aDirected = US_DIRECTIONS.has(aFirst);
  const bDirected = US_DIRECTIONS.has(bFirst);
  if (aDirected && bDirected) return false;
  return (aDirected ? aRest.join(' ') : a) === (bDirected ? bRest.join(' ') : b);
}

function usCorridorsMatch(a: string, b: string): boolean {
  if (usSameSite(a, b)) return true;
  // Generic "Highway N" / "Route N" (hwyN) can alias an explicit "US N" (usN) or "SR N" (srN),
  // while explicit "US N" and "SR N" remain distinct route systems.
  const ma = a.match(/^(hwy|us|sr)(\d+)$/);
  const mb = b.match(/^(hwy|us|sr)(\d+)$/);
  return Boolean(ma && mb && ma[2] === mb[2] && (ma[1] === 'hwy' || mb[1] === 'hwy'));
}

function usSitesConflict(a: UsNamedSiteSet, b: UsNamedSiteSet): boolean {
  if (a.venues.size > 0 && b.venues.size > 0 && ![...a.venues].some(v => [...b.venues].some(w => usSameSite(v, w)))) return true;
  // One report can omit a cross street. Two reports that each name a road the
  // other lacks describe different places, even on a shared main road.
  const unmatched = (from: Set<string>, to: Set<string>) =>
    [...from].some(c1 => ![...to].some(c2 => usCorridorsMatch(c1, c2)));
  return unmatched(a.corridors, b.corridors) && unmatched(b.corridors, a.corridors);
}

function usSitesShare(a: UsNamedSiteSet, b: UsNamedSiteSet): boolean {
  return [...a.venues].some(v => [...b.venues].some(w => usSameSite(v, w))) ||
    [...a.corridors].some(c1 => [...b.corridors].some(c2 => usCorridorsMatch(c1, c2)));
}

function usNamedSites(text: string, location: IncidentLocation): UsNamedSiteSet {
  const place = usLocationTokens(location);
  const venues = new Set<string>();
  const corridors = new Set<string>();
  for (const match of text.matchAll(US_CORRIDOR_RE)) {
    if (match[1]) corridors.add(`i${match[1]}`);
    else if (match[2]) corridors.add(`loop${match[2]}`);
    else if (match[3]) corridors.add(`hwy${match[3]}`);
    else if (match[4]) corridors.add(`sr${match[4]}`);
    else if (match[5]) corridors.add(`us${match[5]}`);
    else if (match[6]) corridors.add(`hwy${match[6]}`);
  }
  const withoutCorridors = text.replace(US_CORRIDOR_RE, ' ').replace(/\b([nsew]|[ns][ew])\.\s/g, '$1 ');
  const phraseIdentity = (words: readonly string[]): string[] => {
    const phraseTokens: string[] = [];
    let direction: string | undefined;
    for (const raw of words) {
      const heading = US_DIRECTIONS.get(raw);
      if (heading) {
        if (!place.has(heading)) direction ??= heading;
        continue;
      }
      for (const word of usTokens(raw)) {
        if (/^\d+$/.test(word) || place.has(word)) continue;
        const streetWord = US_STREET_CANONICAL.get(word);
        if (streetWord) {
          phraseTokens.push(streetWord);
          continue;
        }
        if (US_NON_SITE_WORDS.has(word)) continue;
        if (GENERIC_US_WORDS.has(word) && !US_VENUE_TYPE_WORDS.has(word)) continue;
        phraseTokens.push(word);
      }
    }
    // Generic sublocations or bare road-type words alone do not identify a named site.
    if (!phraseTokens.some(token =>
      !US_VENUE_TYPE_WORDS.has(token) &&
      !US_GENERIC_SUBLOCATION_WORDS.has(token) &&
      !US_STREET_CANONICAL.has(token))) return [];
    // Strip trailing sublocation descriptors (e.g. "Central Mall parking lot" -> "central mall")
    // only after a named venue, so standalone venue names like "Courtyard" are preserved.
    while (phraseTokens.length > 1 &&
           US_SUBLOCATION_WORDS.has(phraseTokens[phraseTokens.length - 1]!) &&
           phraseTokens.slice(0, -1).some(token => !US_VENUE_TYPE_WORDS.has(token))) {
      phraseTokens.pop();
    }
    return direction ? [direction, ...phraseTokens] : phraseTokens;
  };
  for (const match of withoutCorridors.matchAll(US_SITE_PREP_RE)) {
    const rest = withoutCorridors.slice(match.index + match[0].length);
    const words = (rest.match(/^[a-z0-9'-]+(?:\s+[a-z0-9'-]+){0,4}/)?.[0] ?? '').split(/\s+/);
    const stop = words.findIndex(word => !word || US_SITE_STOP_RE.test(word));
    const tokens = phraseIdentity(stop < 0 ? words : words.slice(0, stop));
    if (tokens.length === 0) continue;
    const isStreetCorridor = tokens.length >= 2 && US_STREET_CANONICAL.has(tokens[tokens.length - 1]!);
    (isStreetCorridor ? corridors : venues).add(tokens.join(' '));
  }
  // "Central Mall shooting" names the venue before the event. Require a venue type,
  // since most words in this position describe the event ("road rage shooting").
  for (const match of withoutCorridors.matchAll(US_SITE_BEFORE_EVENT_RE)) {
    const words = match[1]!.trim().split(/\s+/);
    const tokens = phraseIdentity(words.slice(words.map(word => US_SITE_STOP_RE.test(word)).lastIndexOf(true) + 1));
    if (tokens.length > 0 && US_VENUE_TYPE_WORDS.has(tokens[tokens.length - 1]!)) venues.add(tokens.join(' '));
  }
  return { venues, corridors };
}

function usDistinctiveDetails(text: string, location: IncidentLocation): Set<string> {
  const place = usLocationTokens(location);
  return new Set(usTokens(text).filter(word => !GENERIC_US_WORDS.has(word) && !place.has(word)));
}

const US_AGE = '\\d{1,3}[- ]years?[- ]old';
const US_PERSON = `(?:${US_AGE}(?: (?:man|woman|boy|girl|teen|suspect))?|(?:man|men|woman|women|boys?|girls?|teen|teenager|suspect)(?:, \\d{1,3},?)?)`;
const US_SUSPECT_RE = new RegExp(`\\b${US_PERSON}(?:(?:, | and )${US_PERSON})*,? (?:(?:is|was|are|were) )?(?:arrested|charged|sought|wanted|accused|detained|in custody)\\b`, 'g');
const US_STATED_FACTS: readonly (readonly (readonly [string, RegExp])[])[] = [
  [
    ['man', /\b(?:man|men|father|husband|grandfather)\b/],
    ['woman', /\b(?:woman|women|mother|wife|grandmother)\b/],
    ['boy', /\bboys?\b/],
    ['girl', /\bgirls?\b/],
  ],
  [
    ['motorcyclist', /\bmotorcyclists?\b/],
    ['pedestrian', /\bpedestrians?\b/],
    ['cyclist', /\b(?:bi)?cyclists?\b/],
  ],
  [
    ['house', /\bhouse (?:fire|blaze)\b/],
    ['apartment', /\bapartment (?:building |complex )?(?:fire|blaze)\b/],
    ['warehouse', /\bwarehouse (?:fire|blaze)\b/],
    ['vehicle', /\b(?:car|truck|vehicle) (?:fire|blaze)\b/],
    ['brush', /\bbrush (?:fire|blaze)\b/],
  ],
];

// Victim identity, age, road role and burning structure, as one set per kind.
function usStatedFacts(text: string): readonly ReadonlySet<string>[] {
  const withoutSuspects = text.replace(US_SUSPECT_RE, ' ');
  return [
    new Set([...withoutSuspects.matchAll(/\b(\d{1,3})[- ]years?[- ]old\b/g)].map(match => match[1]!)),
    ...US_STATED_FACTS.map(kind => new Set(kind.filter(([, re]) => re.test(withoutSuspects)).map(([name]) => name))),
  ];
}

interface UsEventEvidence {
  readonly headlineKey: string;
  readonly marker: string;
  readonly sites: UsNamedSiteSet;
  readonly subjects: readonly string[];
  readonly facts: readonly ReadonlySet<string>[];
  readonly details: ReadonlySet<string>;
  readonly fatal: boolean;
  readonly officerInvolved: boolean;
}

function usEventEvidence(report: RawIncidentReport, location: IncidentLocation): UsEventEvidence {
  const title = normalizeIncidentText(report.title);
  return {
    headlineKey: incidentHeadlineKey(report.title, report.language),
    marker: usSeparateEventMarker(title),
    sites: usNamedSites(title, location),
    subjects: usEventSubjects(title),
    facts: usStatedFacts(title),
    details: usDistinctiveDetails(title, location),
    fatal: US_FATALITY_RE.test(title.replace(US_NO_FATALITY_RE, ' ')),
    officerInvolved: US_OFFICER_INVOLVED_RE.test(title),
  };
}

const disjoint = (a: Iterable<string>, b: Iterable<string>): boolean => {
  const left = new Set(a);
  const right = [...b];
  return left.size > 0 && right.length > 0 && !right.some(value => left.has(value));
};

// A fact that either headline omits is compatible. Two stated facts that differ are not.
function usEventsConflict(a: UsEventEvidence, b: UsEventEvidence): boolean {
  if (a.headlineKey === b.headlineKey) return false;
  return a.marker !== b.marker || a.marker === 'other' ||
    usSitesConflict(a.sites, b.sites) ||
    disjoint(a.subjects, b.subjects) ||
    a.facts.some((fact, kind) => disjoint(fact, b.facts[kind]!));
}

function usEventsCorroborate(a: UsEventEvidence, b: UsEventEvidence): boolean {
  if (a.headlineKey === b.headlineKey) return true;
  const shared = a.subjects.filter(subject => b.subjects.includes(subject));
  const sharedDetails = [...a.details].filter(word => b.details.has(word)).length;
  if (sharedDetails >= 2) return true;
  if (shared.some(subject => subject !== 'crash' && subject !== 'assault')) {
    return usSitesShare(a.sites, b.sites) || (a.fatal && b.fatal) || (a.officerInvolved && b.officerInvolved);
  }
  return shared.includes('crash') && a.fatal && b.fatal;
}

function locationsCompatible(
  a: IncidentLocation,
  b: IncidentLocation,
  isCorrectionOrDenial: boolean,
): boolean {
  if (a.precision === 'unknown' || b.precision === 'unknown') return false;
  if (a.precision === 'locality' && b.precision === 'locality') {
    // Separate towns across borders or within a US metro (e.g. Glendale vs Phoenix)
    // can be closer than the matching radius.
    if ((a.countryCode === 'FR') !== (b.countryCode === 'FR')) return false;
    if ((a.countryCode === 'US') !== (b.countryCode === 'US')) return false;
    if (a.adminCodes.inseeCode && b.adminCodes.inseeCode && a.adminCodes.inseeCode !== b.adminCodes.inseeCode) return false;
    if (a.countryCode === 'US' && b.countryCode === 'US') {
      if (a.adminCodes.admin1 !== b.adminCodes.admin1 ||
          normalizeIncidentText(a.label) !== normalizeIncidentText(b.label)) return false;
    }
  }
  if (a.precision === 'region' && b.precision === 'region' &&
      (a.countryCode === 'US' || b.countryCode === 'US')) {
    if (a.countryCode !== b.countryCode) return false;
    if (a.adminCodes.admin1 !== b.adminCodes.admin1 ||
        normalizeIncidentText(a.label) !== normalizeIncidentText(b.label)) return false;
  }
  if (isCorrectionOrDenial && canonicalPlaceKey(a) !== canonicalPlaceKey(b)) return false;

  if (a.precision === 'point' && b.precision === 'point') {
    const dist = haversineKm(
      a.coordinates.latitude,
      a.coordinates.longitude,
      b.coordinates.latitude,
      b.coordinates.longitude,
    );
    return dist <= POINT_MATCH_MAX_KM;
  }

  if (
    (a.precision === 'point' || a.precision === 'locality') &&
    (b.precision === 'point' || b.precision === 'locality')
  ) {
    const dist = haversineKm(
      a.coordinates.latitude,
      a.coordinates.longitude,
      b.coordinates.latitude,
      b.coordinates.longitude,
    );
    return dist <= (isCorrectionOrDenial ? LOCALITY_RADIUS_KM : LOCALITY_MATCH_MAX_KM);
  }

  if (a.precision === 'multi_area' && b.precision === 'multi_area') {
    // One common city does not identify a French multi-city event. Compare
    // all places independently of headline order, preferring commune IDs.
    if (a.countryCodes.includes('FR') || b.countryCodes.includes('FR')) {
      const key = (area: IncidentArea) => area.countryCode + ':' + (area.adminCodes?.inseeCode ?? normalizeIncidentText(area.name));
      const left = new Set(a.areas.map(key));
      const right = new Set(b.areas.map(key));
      return left.size === right.size && [...left].every(place => right.has(place));
    }
    const aKeys = new Set(a.areas.map((x) => `${x.countryCode}:${normalizeIncidentText(x.name)}`));
    return b.areas.some((x) => aKeys.has(`${x.countryCode}:${normalizeIncidentText(x.name)}`));
  }

  return canonicalPlaceKey(a) === canonicalPlaceKey(b);
}

function toLineageEntry(report: RawIncidentReport, classified: ClassifiedReport): SourceLineageEntry {
  const effectiveKind = classified.inclusion.included
    ? classified.inclusion.reportKind
    : classified.inclusion.reportKind === 'unrelated'
      ? 'general_policy'
      : classified.inclusion.reportKind;
  return {
    reportId: classified.reportId,
    source: report.source,
    publisherFamily: classified.publisherFamily,
    authority: classified.authority,
    language: classified.localizedText.language,
    originalTitle: classified.localizedText.originalTitle,
    ...(classified.localizedText.originalSummary
      ? { originalSummary: classified.localizedText.originalSummary }
      : {}),
    ...(classified.localizedText.translatedTitle
      ? { translatedTitle: classified.localizedText.translatedTitle }
      : {}),
    ...(classified.localizedText.translatedSummary
      ? { translatedSummary: classified.localizedText.translatedSummary }
      : {}),
    ...(report.url ? { originalUrl: report.url } : {}),
    publishedAt: report.publishedAt,
    ...(report.firstPublishedAt !== undefined ? { firstPublishedAt: report.firstPublishedAt } : {}),
    ingestedAt: report.ingestedAt ?? report.publishedAt,
    reportKind: effectiveKind,
    isLowConfidenceSignal: classified.isLowConfidenceSignal,
    ...(classified.syndicatedFrom ? { syndicatedFrom: classified.syndicatedFrom } : {}),
  };
}

function buildTranslations(classified: readonly ClassifiedReport[]): readonly LocalizedText[] {
  const byKey = new Map<string, LocalizedText>();
  for (const c of classified) {
    const key = `${c.localizedText.language}:${c.localizedText.originalTitle}`;
    if (!byKey.has(key)) byKey.set(key, c.localizedText);
  }
  return [...byKey.values()].sort((a, b) =>
    a.language === b.language
      ? a.originalTitle.localeCompare(b.originalTitle)
      : a.language.localeCompare(b.language),
  );
}

function pickCanonicalHeadline(
  reports: readonly RawIncidentReport[],
  classified: readonly ClassifiedReport[],
): { readonly title: string; readonly summary: string; readonly originalLanguage: string } {
  const byId = new Map(classified.map((c) => [c.reportId, c]));
  const sorted = [...reports].sort((a, b) => {
    const ca = byId.get(asReportId(a.reportId));
    const cb = byId.get(asReportId(b.reportId));
    const rank = AUTHORITY_RANK[cb!.authority] - AUTHORITY_RANK[ca!.authority];
    if (rank) return rank;
    const intake = (a.ingestedAt ?? a.publishedAt) - (b.ingestedAt ?? b.publishedAt);
    if (intake) return intake;
    return a.reportId.localeCompare(b.reportId);
  });
  const primary = sorted[0]!;
  return {
    title: primary.translatedTitle || primary.title,
    summary: primary.translatedSummary || primary.summary || primary.translatedTitle || primary.title,
    originalLanguage: primary.language.trim().toLowerCase() || 'unknown',
  };
}

/** Only expose public article links. Never forward credentials, fragments or arbitrary query data. */
export function publicIncidentSourceUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined;
    const path = decodeURIComponent(url.pathname);
    if (path.includes('%') || redactPersonalAddress(path.replace(/[-_+/]+/g, ' ')).redacted) return undefined;
    url.hash = '';
    const selectors = [...url.searchParams].filter(([key]) => key === 'id' || key === 'article_id');
    url.search = '';
    if (selectors.length === 1 && /^\d+$/.test(selectors[0]![1])) {
      url.searchParams.set(...selectors[0]!);
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function redactMapText<T extends LocalizedText>(text: T): T {
  return {
    ...text,
    originalTitle: redactPersonalAddress(text.originalTitle).sanitized,
    ...(text.originalSummary && { originalSummary: redactPersonalAddress(text.originalSummary).sanitized }),
    ...(text.translatedTitle && { translatedTitle: redactPersonalAddress(text.translatedTitle).sanitized }),
    ...(text.translatedSummary && { translatedSummary: redactPersonalAddress(text.translatedSummary).sanitized }),
  };
}

function canTransitionLifecycle(from: LifecycleState, to: LifecycleState): boolean {
  if (from === to) return true;
  return ALLOWED_LIFECYCLE_TRANSITIONS[from].includes(to);
}

export interface IngestResult {
  readonly status: 'created' | 'updated' | 'duplicate' | 'excluded';
  readonly incident?: IncidentRecord;
  readonly classified: ClassifiedReport;
  readonly location?: IncidentLocation;
}

export interface SplitPartition {
  readonly reportIds: readonly string[];
  readonly locationOverride?: IncidentLocation;
  readonly titleOverride?: string;
}

export class IncidentTracker {
  constructor(
    private readonly locate: (report: RawIncidentReport) => IncidentLocation = geolocateReport,
    private readonly consensus?: ReadonlyMap<string, IncidentClass | 'none'>,
  ) {}

  private readonly incidents = new Map<IncidentId, IncidentRecord>();
  private readonly ingestedReportIds = new Set<ReportId>();
  private readonly reportToIncident = new Map<ReportId, IncidentId>();
  private readonly reportSnapshots = new Map<ReportId, RawIncidentReport>();
  private readonly classifiedCache = new Map<ReportId, ClassifiedReport>();
  private readonly locationCache = new Map<ReportId, IncidentLocation>();
  private readonly externalEventKeyIndex = new Map<string, Set<IncidentId>>();
  private readonly incidentEventKeys = new Map<IncidentId, readonly string[]>();
  private readonly activeIncidentIds = new Set<IncidentId>();
  private readonly activeByClass = new Map<IncidentClass, Set<IncidentId>>();
  private readonly incidentIndexedClasses = new Map<IncidentId, readonly IncidentClass[]>();
  private readonly incidentMatchTime = new Map<IncidentId, number>();

  static fromSnapshot(snapshot: SerializedIncidentStore): IncidentTracker {
    if (snapshot.version !== 1) {
      throw new Error(`Unsupported incident store snapshot version: ${String(snapshot.version)}`);
    }
    const tracker = new IncidentTracker();
    for (const id of snapshot.ingestedReportIds) {
      tracker.ingestedReportIds.add(asReportId(id));
    }
    for (const [rId, incId] of Object.entries(snapshot.reportToIncident)) {
      tracker.reportToIncident.set(asReportId(rId), asIncidentId(incId));
    }
    for (const [rId, raw] of Object.entries(snapshot.reportSnapshots)) {
      tracker.reportSnapshots.set(asReportId(rId), raw);
    }
    for (const inc of snapshot.incidents) {
      tracker.setIncident(inc);
    }
    return tracker;
  }

  private getClassified(report: RawIncidentReport): ClassifiedReport {
    const id = asReportId(report.reportId);
    const cached = this.classifiedCache.get(id);
    if (cached && this.reportSnapshots.get(id) === report) return cached;
    const result = classifyReport(report, undefined, this.consensus?.get(report.reportId));
    if (this.reportSnapshots.get(id) === report) {
      this.classifiedCache.set(id, result);
    }
    return result;
  }

  private getLocation(report: RawIncidentReport): IncidentLocation {
    const id = asReportId(report.reportId);
    const cached = this.locationCache.get(id);
    if (cached && this.reportSnapshots.get(id) === report) return cached;
    const result = this.locate(report);
    if (this.reportSnapshots.get(id) === report) {
      this.locationCache.set(id, result);
    }
    return result;
  }

  private storeReportSnapshot(
    reportId: ReportId,
    report: RawIncidentReport,
    classified?: ClassifiedReport,
    location?: IncidentLocation,
  ): void {
    const prev = this.reportSnapshots.get(reportId);
    if (prev !== report) {
      this.classifiedCache.delete(reportId);
      this.locationCache.delete(reportId);
    }
    this.reportSnapshots.set(reportId, report);
    if (classified) this.classifiedCache.set(reportId, classified);
    if (location) this.locationCache.set(reportId, location);
  }

  private unindexIncident(prev: IncidentRecord): void {
    const id = prev.id;
    this.activeIncidentIds.delete(id);
    const prevClasses = this.incidentIndexedClasses.get(id) ?? [prev.incidentClass];
    for (const cls of prevClasses) {
      const classSet = this.activeByClass.get(cls);
      if (classSet) {
        classSet.delete(id);
        if (classSet.size === 0) this.activeByClass.delete(cls);
      }
    }
    this.incidentIndexedClasses.delete(id);
    this.incidentMatchTime.delete(id);
    const prevKeys = this.incidentEventKeys.get(id);
    if (prevKeys) {
      for (const key of prevKeys) {
        const keySet = this.externalEventKeyIndex.get(key);
        if (keySet) {
          keySet.delete(id);
          if (keySet.size === 0) this.externalEventKeyIndex.delete(key);
        }
      }
      this.incidentEventKeys.delete(id);
    }
  }

  private setIncident(inc: IncidentRecord): void {
    const id = asIncidentId(inc.id);
    const prev = this.incidents.get(id);
    if (prev) this.unindexIncident(prev);
    this.incidents.set(id, inc);

    const eligibleForExternalKey = !inc.tombstone || inc.tombstone.reason === 'withdrawn';
    if (eligibleForExternalKey) {
      const keys = new Set<string>();
      for (const s of inc.sources) {
        const rawKey = this.reportSnapshots.get(s.reportId)?.externalEventKey;
        if (rawKey) keys.add(normalizeIncidentText(rawKey));
      }
      if (keys.size > 0) {
        const keyList = [...keys];
        this.incidentEventKeys.set(id, keyList);
        for (const key of keyList) {
          let keySet = this.externalEventKeyIndex.get(key);
          if (!keySet) {
            keySet = new Set();
            this.externalEventKeyIndex.set(key, keySet);
          }
          keySet.add(id);
        }
      }
    }

    if (!inc.tombstone) {
      this.activeIncidentIds.add(id);
      // Index under both the canonical class and every non-withdrawn supporting report class
      // so canonical class changes cannot hide an incident from later compatible reports.
      const indexed = new Set<IncidentClass>([inc.incidentClass]);
      for (const s of inc.sources) {
        if (s.isLowConfidenceSignal || s.reportKind === 'denial') continue;
        const raw = this.reportSnapshots.get(s.reportId);
        if (!raw) continue;
        const c = this.getClassified(raw);
        if (c.lifecycleSignal !== 'withdrawn') indexed.add(c.incidentClass);
      }
      const classList = [...indexed];
      this.incidentIndexedClasses.set(id, classList);
      for (const cls of classList) {
        let classSet = this.activeByClass.get(cls);
        if (!classSet) {
          classSet = new Set();
          this.activeByClass.set(cls, classSet);
        }
        classSet.add(id);
      }
      this.incidentMatchTime.set(id, computeIncidentMatchTime(inc));
    }
  }

  serialize(): SerializedIncidentStore {
    const incidents = [...this.incidents.values()].sort((a, b) => a.id.localeCompare(b.id));
    const ingestedReportIds = [...this.ingestedReportIds].sort();
    const reportToIncident: Record<string, IncidentId> = Object.create(null);
    for (const [rId, incId] of [...this.reportToIncident.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      reportToIncident[rId] = incId;
    }
    const reportSnapshots: Record<string, RawIncidentReport> = Object.create(null);
    for (const [rId, raw] of [...this.reportSnapshots.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      reportSnapshots[rId] = raw;
    }
    return {
      version: 1,
      incidents,
      ingestedReportIds,
      reportToIncident,
      reportSnapshots,
    };
  }

  getIncident(id: IncidentId): IncidentRecord | undefined {
    return this.incidents.get(id);
  }

  listAllIncidents(): readonly IncidentRecord[] {
    return [...this.incidents.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  getActiveMapPins(): readonly IncidentRecord[] {
    return this.listAllIncidents().filter(
      (inc) =>
        !inc.tombstone &&
        inc.lifecycle !== 'withdrawn' &&
        !inc.corroboration.hasLowConfidenceOnly &&
        inc.location.eligibleForPreciseMapQuery,
    ).map((inc) => ({
      ...inc,
      title: redactPersonalAddress(inc.title).sanitized,
      summary: redactPersonalAddress(inc.summary).sanitized,
      translations: inc.translations.map(redactMapText),
      sources: inc.sources.map(({ originalUrl, ...source }) => {
        const url = publicIncidentSourceUrl(originalUrl);
        return { ...redactMapText(source), ...(url ? { originalUrl: url } : {}) };
      }),
      history: inc.history.map((entry) => ({ ...entry, summary: redactPersonalAddress(entry.summary).sanitized })),
    }));
  }

  private resolveTargetIncident(targetId: IncidentId): IncidentRecord | undefined {
    let current = this.incidents.get(targetId);
    const visited = new Set<IncidentId>();
    while (current?.tombstone?.reason === 'merged' && current.tombstone.replacementIds.length > 0) {
      if (visited.has(current.id)) break;
      visited.add(current.id);
      current = this.incidents.get(current.tombstone.replacementIds[0]!);
    }
    return current;
  }

  private usSourceEvidence(inc: IncidentRecord, location: IncidentLocation): UsEventEvidence[] {
    return inc.sources.flatMap(source => {
      if (source.isLowConfidenceSignal || source.reportKind === 'denial') return [];
      const prior = this.reportSnapshots.get(source.reportId);
      return prior ? [usEventEvidence(prior, location)] : [];
    });
  }

  private findMatchingIncident(
    report: RawIncidentReport,
    classified: ClassifiedReport,
    location: IncidentLocation,
  ): { readonly match?: IncidentRecord; readonly ambiguous?: boolean } {
    if (report.targetIncidentId && classified.authority === 'official') {
      const target = this.resolveTargetIncident(asIncidentId(report.targetIncidentId));
      return target ? { match: target } : {};
    }

    // Explicit externalEventKey mismatch always separates incidents.
    if (report.externalEventKey) {
      const incomingKey = normalizeIncidentText(report.externalEventKey);
      const indexedIds = this.externalEventKeyIndex.get(incomingKey);
      if (indexedIds) {
        for (const id of indexedIds) {
          const inc = this.incidents.get(id);
          if (!inc) continue;
          // Only an exact event key or explicit target may recover a withdrawn record.
          if (inc.tombstone && !(inc.tombstone.reason === 'withdrawn' && classified.authority === 'official')) {
            continue;
          }
          return { match: inc };
        }
      }
      return {};
    }

    const incomingTime = effectiveEventTime(report);
    const isCorrectionOrDenial =
      classified.inclusion.included &&
      (classified.inclusion.reportKind === 'correction' || classified.inclusion.reportKind === 'denial');

    const isFrScope = (location.precision === 'locality' && location.countryCode === 'FR')
      || (location.precision === 'multi_area' && location.countryCodes.includes('FR'));
    const frCrossClasses = isFrScope && !isCorrectionOrDenial && classified.lifecycleSignal === 'active'
      ? (FR_CROSS_CLASS_PAIRS[classified.incidentClass] ?? [])
      : [];
    const pools =
      classified.incidentClass === 'unknown'
        ? [this.activeIncidentIds]
        : [
            this.activeByClass.get(classified.incidentClass),
            this.activeByClass.get('unknown'),
            ...frCrossClasses.map(cls => this.activeByClass.get(cls)),
          ];

    const isUsLocalReport = classified.authority === 'local_media' &&
      (location.precision === 'locality' || location.precision === 'region') && location.countryCode === 'US';
    const usEvidence = isUsLocalReport && !isCorrectionOrDenial && !classified.isLowConfidenceSignal
      ? usEventEvidence(report, location) : undefined;

    const candidates: IncidentRecord[] = [];
    const seenCandidateIds = new Set<IncidentId>();
    for (const pool of pools) {
      if (!pool) continue;
      for (const id of pool) {
        if (seenCandidateIds.has(id)) continue;
        seenCandidateIds.add(id);
        const inc = this.incidents.get(id);
        if (!inc || inc.tombstone) continue;

        // Lineage is in intake order. Match by publication within the strongest tier.
        const existingTime = this.incidentMatchTime.get(id) ?? computeIncidentMatchTime(inc);
        const gap = Math.abs(incomingTime - existingTime);
        if (gap > MATCH_TIME_WINDOW_MS) {
          // Only extend the window forward for an explicit recap. A district
          // and an injured officer alone cannot identify a second day's story.
          if (incomingTime < existingTime || gap > 24 * 60 * 60 * 1000 ||
              report.occurredAt != null || inc.timestamps.occurredAt != null ||
              isCorrectionOrDenial || classified.isLowConfidenceSignal || classified.lifecycleSignal !== 'active' ||
              classified.incidentClass !== 'security_threat' || inc.incidentClass !== 'security_threat' ||
              location.precision !== 'locality' || location.countryCode !== 'FR' ||
              inc.location.precision !== 'locality' || !location.adminCodes.inseeCode ||
              location.adminCodes.inseeCode !== inc.location.adminCodes.inseeCode) continue;
          const headline = normalizeIncidentText(report.title);
          if (!/\bce qu(?:e l)?'on sait\b/.test(headline) ||
              /\b(?:nouve(?:au|lle|aux|lles)|autre|second(?:e)?|deuxieme)\b/.test(headline)) continue;
          const district = officerShootingDistrict(headline);
          if (!district || !reportsOfficerShootingIn(inc, district)) continue;
        }

        if (!locationsCompatible(inc.location, location, isCorrectionOrDenial)) continue;

        const isCrossClass = classified.incidentClass !== inc.incidentClass
          && classified.incidentClass !== 'unknown'
          && inc.incidentClass !== 'unknown';
        const isFrEventCheckPair =
          !isCorrectionOrDenial && classified.lifecycleSignal === 'active' &&
          ((location.precision === 'locality' && location.countryCode === 'FR' && inc.location.precision === 'locality') ||
           (location.precision === 'region' && location.countryCode === 'FR' && inc.location.precision === 'region') ||
           (location.precision === 'multi_area' && inc.location.precision === 'multi_area' &&
            location.countryCodes.includes('FR') && inc.location.countryCodes.includes('FR'))) &&
          !classified.isLowConfidenceSignal &&
          !inc.sources.every(source => source.isLowConfidenceSignal);
        // Cross-class candidates admitted from FR cross-class pools must pass French event checks.
        if (isCrossClass && !isFrEventCheckPair) continue;

        if (isFrEventCheckPair) {
          const title = normalizeIncidentText(report.title);
          const incomingDistricts = frDistrictNumbers(title);
          const incomingOrdinal = frEventOrdinal(title);
          const supportingPriors = inc.sources.flatMap(source => {
            if (source.isLowConfidenceSignal || source.reportKind === 'denial') return [];
            const prior = this.reportSnapshots.get(source.reportId);
            return prior ? [prior] : [];
          });
          // Conflicting explicit districts or ordinal separate-event markers never merge.
          if (incomingDistricts.size > 0 && supportingPriors.some(prior => {
            const priorDistricts = frDistrictNumbers(normalizeIncidentText(prior.title));
            return priorDistricts.size > 0 && ![...incomingDistricts].some(d => priorDistricts.has(d));
          })) continue;
          if (supportingPriors.some(prior =>
            frEventOrdinal(normalizeIncidentText(prior.title)) !== incomingOrdinal)) continue;

          const isFrRegionalPair =
            location.precision === 'region' ||
            inc.location.precision === 'region' ||
            (location.precision === 'multi_area' && location.areas.some(area => area.precision === 'region')) ||
            (inc.location.precision === 'multi_area' && inc.location.areas.some(area => area.precision === 'region'));

          if (classified.incidentClass === 'unknown' || inc.incidentClass === 'unknown' ||
              classified.incidentClass === 'security_threat' || inc.incidentClass === 'security_threat' ||
              classified.incidentClass === 'traffic_accident' || inc.incidentClass === 'traffic_accident' ||
              classified.incidentClass === 'fire' || inc.incidentClass === 'fire' ||
              isCrossClass ||
              isFrRegionalPair) {
            // Time and overlapping places alone cannot establish corroboration. A supporting
            // report can connect subjects omitted from the canonical headline.
            const incoming = reportSubjects(title, report.summary);
            // Disjoint non-empty violence subjects or incompatible event causes across the incident never merge.
            const incSubjects = new Set(supportingPriors.flatMap(prior =>
              reportSubjects(normalizeIncidentText(prior.title), prior.summary)));
            if (incoming.length > 0 && incSubjects.size > 0
              && !incoming.some(subject => incSubjects.has(subject))) continue;
            if (supportingPriors.some(prior => frEventsConflict(report, prior, location))) continue;

            if (!supportingPriors.some(prior => {
              const priorTitle = normalizeIncidentText(prior.title);
              if (priorTitle === title) return true;
              const existing = reportSubjects(priorTitle, prior.summary);
              if (incoming.length && existing.length) {
                if ((isCrossClass || isFrRegionalPair) && !frEventsCorroborateByDetails(report, prior, location)) return false;
                const shared = existing.filter(subject => incoming.includes(subject));
                return shared.some(subject => subject !== 'assault') ||
                  (shared.length > 0 && sharesAssaultDetail(report, prior, location));
              }
              if (frEventsCorroborateByDetails(report, prior, location)) return true;
              return report.occurredAt != null && report.occurredAt === prior.occurredAt &&
                classified.impact.disruptedServices.some(service => inc.impact.disruptedServices.includes(service));
            })) continue;
          }
        }
        if (isUsLocalReport) {
          // Never merge US local-media articles into official records or
          // externalEventKey-pinned stories (such as CBS), whatever their location precision.
          if (inc.sources.some(source =>
            source.authority !== 'local_media' ||
            Boolean(this.reportSnapshots.get(source.reportId)?.externalEventKey))) continue;
          if (usEvidence && !inc.sources.every(source => source.isLowConfidenceSignal)) {
            if (gap > US_LOCAL_MATCH_WINDOW_MS) continue;
            // Keep two active stories from the same station separate; distinct stations
            // sharing a broadcast group still merge and collapse in computeCorroboration.
            if (classified.lifecycleSignal === 'active' &&
                inc.sources.some(source => source.source === report.source)) continue;
            // One supporting source is enough, but a conflict with any source is decisive.
            // Otherwise a report naming two events would chain them together.
            const priors = this.usSourceEvidence(inc, location);
            if (priors.some(prior => usEventsConflict(usEvidence, prior)) ||
                !priors.some(prior => usEventsCorroborate(usEvidence, prior))) continue;
          }
        }
        if (!isCorrectionOrDenial) {
          const isServiceDefinedClass =
            inc.incidentClass === 'infrastructure_outage' ||
            inc.incidentClass === 'transport_disruption' ||
            classified.incidentClass === 'infrastructure_outage' ||
            classified.incidentClass === 'transport_disruption';
          const isPointProximity = inc.location.precision === 'point' && location.precision === 'point';
          if (isServiceDefinedClass && !isPointProximity) {
            const existingServices = inc.impact.disruptedServices;
            const incomingServices = classified.impact.disruptedServices;
            if (existingServices.length > 0 && incomingServices.length > 0) {
              const sharesService = existingServices.some((s) => incomingServices.includes(s));
              // A supporting report can link services without changing official impact.
              if (!sharesService && !inc.sources.some(source => {
                if (source.isLowConfidenceSignal || source.reportKind === 'denial') return false;
                const raw = this.reportSnapshots.get(source.reportId);
                if (!raw) return false;
                const evidence = this.getClassified(raw);
                return evidence.lifecycleSignal !== 'withdrawn' &&
                  evidence.impact.disruptedServices.some(service => existingServices.includes(service)) &&
                  evidence.impact.disruptedServices.some(service => incomingServices.includes(service));
              })) continue;
            }
          }
        }

        candidates.push(inc);
      }
    }

    if (candidates.length === 0) return {};
    const isLifecycleUpdate =
      isCorrectionOrDenial ||
      classified.lifecycleSignal === 'resolved' ||
      classified.lifecycleSignal === 'reopened';
    if (isLifecycleUpdate) {
      let narrowed = candidates;
      if (classified.incidentClass !== 'unknown') {
        const byClass = narrowed.filter((c) => c.incidentClass === classified.incidentClass);
        if (byClass.length > 0) narrowed = byClass;
      }
      if (classified.impact.disruptedServices.length > 0) {
        const exactService = narrowed.filter((c) =>
          c.impact.disruptedServices.some((s) => classified.impact.disruptedServices.includes(s)),
        );
        if (exactService.length > 0) {
          narrowed = exactService;
        } else {
          narrowed = narrowed.filter((c) => c.impact.disruptedServices.length === 0);
        }
      }
      if (narrowed.length > 1) return { ambiguous: true };
      if (narrowed.length === 0) return {};
      return { match: narrowed[0] };
    }
    if (usEvidence && candidates.length > 1) {
      // A generic story can fit several events. Only a copy or a named site settles which.
      const settled = candidates.filter(inc => this.usSourceEvidence(inc, location).some(prior =>
        prior.headlineKey === usEvidence.headlineKey || usSitesShare(prior.sites, usEvidence.sites)));
      return settled.length === 1 ? { match: settled[0] } : {};
    }
    candidates.sort((a, b) => a.id.localeCompare(b.id));
    // IDs are hashes. Prefer the shooting in the named district over their order.
    const district = officerShootingDistrict(normalizeIncidentText(report.title));
    const sameDistrict = district ? candidates.find(inc => reportsOfficerShootingIn(inc, district)) : undefined;
    return { match: sameDistrict ?? candidates[0] };
  }

  private buildIncidentFromReports(
    id: IncidentId,
    reports: readonly RawIncidentReport[],
    prior: IncidentRecord | undefined,
    changeKind: IncidentChangeKind,
    changeSummary: string,
    recordedAt: number,
    locationOverride?: IncidentLocation,
    titleOverride?: string,
    extraRevisionFields?: {
      readonly correctionId?: string;
      readonly supersededById?: IncidentId;
      readonly splitIntoIds?: readonly IncidentId[];
    },
  ): IncidentRecord {
    const sortedReports = [...reports].sort((a, b) => a.reportId.localeCompare(b.reportId));
    const classified = sortedReports.map((r) => this.getClassified(r));
    const { corroboration, confidence } = computeCorroboration(sortedReports, classified);
    const supporting = classified.filter((c) => c.lifecycleSignal !== 'withdrawn' && c.inclusion.reportKind !== 'denial');
    const topRank = Math.max(...supporting.map((c) => AUTHORITY_RANK[c.authority]));
    const authoritative = supporting.filter((c) => AUTHORITY_RANK[c.authority] === topRank);
    const impact = mergeImpact(authoritative.map((c) => c.impact));
    const incidentClass = pickCanonicalClass(classified);
    const severity = pickCanonicalSeverity(authoritative);
    const selected = pickBestLocation(sortedReports, classified, (r) => this.getLocation(r));
    if (changeKind === 'location_corrected' && selected.correctionId !== extraRevisionFields?.correctionId) {
      changeKind = 'updated';
      changeSummary = 'Recorded a correction without selecting its location.';
    }
    if (prior?.splitOverrides?.location && changeKind !== 'location_corrected') locationOverride = prior.location;
    if (prior?.splitOverrides?.title) titleOverride = prior.title;
    const location = locationOverride ?? selected.location;
    const headline = pickCanonicalHeadline(sortedReports, classified);
    const sources = sortedReports
      .map((r, i) => toLineageEntry(r, classified[i]!))
      .sort((a, b) => a.ingestedAt - b.ingestedAt || a.reportId.localeCompare(b.reportId));

    const authoritativeIds = new Set(authoritative.map(c => c.reportId));
    const occurredCandidates = sortedReports
      .filter(r => authoritativeIds.has(asReportId(r.reportId)))
      .map((r) => r.occurredAt)
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
    const occurredAt = occurredCandidates.length > 0 ? Math.min(...occurredCandidates) : null;
    const firstSeenAt = sources[0]!.ingestedAt;
    const updatedAt = Math.max(prior?.timestamps.updatedAt ?? 0, recordedAt);
    // Derive lifecycle state deterministically from chronological lifecycle signals.
    const chrono = sortedReports
      .map((r, i) => ({
        report: r,
        classified: classified[i]!,
        publishedAt: evidenceTime(r),
        at: r.ingestedAt ?? r.publishedAt,
      }))
      .sort((a, b) => {
        if (a.publishedAt !== b.publishedAt) return a.publishedAt - b.publishedAt;
        if (a.at !== b.at) return a.at - b.at;
        return a.report.reportId.localeCompare(b.report.reportId);
      });

    let reopenedAt: number | null = null;
    let expiresAt: number | null = null;
    let lifecycle: LifecycleState = 'new';
    let resolvedAt: number | null = null;
    let withdrawnAt: number | null = null;

    for (const item of chrono) {
      const official = item.classified.authority === 'official';
      const sig = official ? item.classified.lifecycleSignal : null;
      if (sig === 'withdrawn') {
        if (canTransitionLifecycle(lifecycle, 'withdrawn')) {
          lifecycle = 'withdrawn';
          resolvedAt = null;
          withdrawnAt = item.at;
        }
      } else if (sig === 'reopened' || (sig === 'active' && item.classified.inclusion.reportKind === 'current_incident' && lifecycle === 'withdrawn')) {
        if (canTransitionLifecycle(lifecycle, 'developing')) {
          lifecycle = 'developing';
          reopenedAt = item.at;
          expiresAt = null;
          resolvedAt = null;
          withdrawnAt = null;
        }
      } else if (sig === 'resolved') {
        if (canTransitionLifecycle(lifecycle, 'resolved')) {
          lifecycle = 'resolved';
          withdrawnAt = null;
          resolvedAt = item.at;
        }
      } else if (chrono.length > 1 && lifecycle === 'new') {
        lifecycle = 'developing';
      }
      const deadline = item.report.expiresAt;
      if (typeof deadline === 'number' && Number.isFinite(deadline)) {
        expiresAt = Math.max(expiresAt ?? deadline, deadline);
      }
    }

    const latestItem = chrono[chrono.length - 1];
    if (
      prior?.lifecycle === 'unknown' &&
      (reopenedAt === null || reopenedAt <= prior.timestamps.updatedAt) &&
      prior.timestamps.expiresAt !== null &&
      latestItem &&
      latestItem.publishedAt <= prior.timestamps.expiresAt &&
      lifecycle !== 'resolved' &&
      lifecycle !== 'withdrawn'
    ) {
      lifecycle = 'unknown';
    }

    let effectiveChangeKind: IncidentChangeKind = changeKind;
    let effectiveSummary = changeSummary;
    if (changeKind === 'location_corrected' && prior?.location.precision === 'point' && location.precision === 'point' &&
      prior.location.coordinates.latitude === location.coordinates.latitude &&
      prior.location.coordinates.longitude === location.coordinates.longitude && prior.location.label === location.label) {
      effectiveChangeKind = 'updated';
      effectiveSummary = 'Recorded a correction without changing the existing point.';
    } else if (changeKind === 'reopened' && lifecycle !== 'developing') {
      effectiveChangeKind = 'updated';
      effectiveSummary = 'Recorded an older update without reopening the incident.';
    } else if (changeKind === 'withdrawn' && lifecycle !== 'withdrawn') {
      effectiveChangeKind = 'updated';
      effectiveSummary = `Recorded older denial report without superseding newer ${lifecycle} state.`;
    } else if (changeKind === 'resolved' && lifecycle !== 'resolved') {
      effectiveChangeKind = 'updated';
      effectiveSummary = `Recorded older resolution report without superseding newer ${lifecycle} state.`;
    }

    const revision = (prior?.revision ?? 0) + 1;
    const revEntry: IncidentRevision = {
      revision,
      recordedAt,
      changeKind: effectiveChangeKind,
      summary: effectiveSummary,
      reportIds: sortedReports.map((r) => asReportId(r.reportId)),
      ...(extraRevisionFields?.supersededById ? { supersededById: extraRevisionFields.supersededById } : {}),
      ...(extraRevisionFields?.splitIntoIds ? { splitIntoIds: extraRevisionFields.splitIntoIds } : {}),
    };

    const tombstone =
      lifecycle === 'withdrawn'
        ? {
            reason: 'withdrawn' as const,
            at: withdrawnAt ?? recordedAt,
            replacementIds: [],
            note: 'Withdrawn following denial or false alarm report.',
          }
        : undefined;

    return {
      id,
      revision,
      title: titleOverride ?? headline.title,
      ...(locationOverride !== undefined || titleOverride !== undefined ? {
        splitOverrides: { location: locationOverride !== undefined, title: titleOverride !== undefined },
      } : {}),
      summary: headline.summary,
      originalLanguage: headline.originalLanguage,
      translations: buildTranslations(classified),
      incidentClass,
      severity,
      confidence,
      corroboration,
      impact,
      location,
      lifecycle,
      timestamps: {
        occurredAt,
        firstSeenAt,
        updatedAt,
        resolvedAt,
        withdrawnAt,
        expiresAt,
      },
      sources,
      history: [...(prior?.history ?? []), revEntry],
      ...(tombstone ? { tombstone } : {}),
    };
  }

  ingestReport(report: RawIncidentReport): IngestResult {
    const reportId = asReportId(report.reportId);
    const classified = classifyReport(report, undefined, this.consensus?.get(report.reportId));

    if (this.ingestedReportIds.has(reportId)) {
      const existingIncId = this.reportToIncident.get(reportId);
      const existing = existingIncId ? this.resolveTargetIncident(existingIncId) : undefined;
      return {
        status: 'duplicate',
        ...(existing ? { incident: existing, location: existing.location } : {}),
        classified,
      };
    }

    // Keep the classifier's observation for callers, without letting an untrusted
    // claim create a new pin, alter an existing pin or count as confirmation.
    if (!classified.inclusion.included || (classified.authority !== 'official' && (
      classified.inclusion.reportKind === 'correction' || classified.inclusion.reportKind === 'denial' ||
      classified.lifecycleSignal === 'withdrawn' || classified.lifecycleSignal === 'resolved' ||
      classified.lifecycleSignal === 'reopened'
    ))) {
      this.ingestedReportIds.add(reportId);
      return { status: 'excluded', classified };
    }

    const location = this.locate(report);
    const now = Date.now();
    const ingestedAt = Math.min(report.ingestedAt ?? now, now);

    if (report.targetIncidentId) {
      const resolvedTarget = this.resolveTargetIncident(asIncidentId(report.targetIncidentId));
      if (resolvedTarget?.tombstone && resolvedTarget.tombstone.reason !== 'withdrawn') {
        this.ingestedReportIds.add(reportId);
        return {
          status: 'excluded',
          classified: {
            ...classified,
            inclusion: {
              included: false,
              reportKind: 'unrelated',
              reason: `Target incident ${resolvedTarget.id} is tombstoned (${resolvedTarget.tombstone.reason}) and cannot be reopened or updated.`,
            },
          },
        };
      }
    }

    const ownedReport: RawIncidentReport = { ...report, ingestedAt };
    const { match: matched, ambiguous } = this.findMatchingIncident(ownedReport, classified, location);

    // A publisher-provided target must also match independently.
    if (ambiguous || (report.targetIncidentId && classified.authority !== 'official' &&
      (!matched || matched.id !== this.resolveTargetIncident(asIncidentId(report.targetIncidentId))?.id))) {
      return { status: 'excluded', classified };
    }

    if (!matched) {
      if (
        classified.lifecycleSignal === 'resolved' &&
        classified.incidentClass === 'unknown' &&
        classified.impact.disruptedServices.length === 0 &&
        classified.impact.evacuation === 'unknown' &&
        classified.impact.closureArea === 'unknown' &&
        classified.impact.casualties.fatalities === 'unknown' &&
        classified.impact.casualties.injuries === 'unknown' &&
        classified.impact.affectedPopulation === 'unknown'
      ) {
        return { status: 'excluded', classified };
      }
      const baseSeed = computeBaseSeed(ownedReport, classified, location);
      let candidateId = deterministicIncidentId(baseSeed);
      if (this.incidents.has(candidateId)) {
        const disambiguators: string[] = [];
        if (classified.impact.disruptedServices.length > 0) {
          disambiguators.push(`svc:${[...classified.impact.disruptedServices].sort().join(',')}`);
        }
        if (location.precision === 'point') {
          disambiguators.push(
            `pt:${location.coordinates.latitude.toFixed(4)},${location.coordinates.longitude.toFixed(4)}`,
          );
        }
        if (ownedReport.externalEventKey) {
          disambiguators.push(`ext:${normalizeIncidentText(ownedReport.externalEventKey)}`);
        }
        disambiguators.push(`rep:${ownedReport.reportId}`);
        for (const disambiguator of disambiguators) {
          candidateId = deterministicIncidentId(`${baseSeed}|${disambiguator}`);
          if (!this.incidents.has(candidateId)) break;
        }
        let suffix = 1;
        while (this.incidents.has(candidateId)) {
          candidateId = deterministicIncidentId(`${baseSeed}|rep:${ownedReport.reportId}|${suffix++}`);
        }
      }

      const ownedClassified = report.ingestedAt === ownedReport.ingestedAt ? classified : undefined;
      this.storeReportSnapshot(reportId, ownedReport, ownedClassified, location);
      const created = this.buildIncidentFromReports(
        candidateId,
        [ownedReport],
        undefined,
        classified.lifecycleSignal === 'withdrawn' ? 'withdrawn' : 'created',
        `Created incident from ${ownedReport.source} (${classified.inclusion.reportKind}).`,
        ingestedAt,
      );
      this.ingestedReportIds.add(reportId);
      this.setIncident(created);
      this.reportToIncident.set(reportId, candidateId);
      return { status: 'created', incident: created, classified, location: created.location };
    }

    const existingReports = matched.sources
      .map((s) => this.reportSnapshots.get(s.reportId))
      .filter((r): r is RawIncidentReport => Boolean(r));
    const allReports = [...existingReports, ownedReport];

    let changeKind: IncidentChangeKind = 'updated';
    let changeSummary = `Updated with report ${reportId} from ${ownedReport.source}.`;

    if (classified.inclusion.reportKind === 'denial' || classified.lifecycleSignal === 'withdrawn') {
      changeKind = 'withdrawn';
      changeSummary = `Withdrawn by denial report ${reportId} from ${ownedReport.source}.`;
    } else if (classified.inclusion.reportKind === 'correction' && location.precision !== 'unknown' &&
      (!matched.splitOverrides?.location || !matched.sources.some(s => evidenceTime(s) > evidenceTime(ownedReport))) &&
      (PRECISION_RANK[location.precision] >= PRECISION_RANK[matched.location.precision] ||
        (location.precision === 'locality' && matched.location.precision === 'point' &&
          !locationsCompatible(location, matched.location, false) &&
          (!matched.sources.some(s => s.authority === 'official') ||
            (ownedReport.targetIncidentId && explicitlyRejectsPoint(ownedReport, matched.location)))))) {
      changeKind = 'location_corrected';
      changeSummary = `Location corrected to ${location.label} (${location.precision}) by ${ownedReport.source}.`;
    } else if ((matched.lifecycle === 'resolved' && classified.lifecycleSignal === 'reopened') ||
      (matched.lifecycle === 'withdrawn' && classified.authority === 'official' &&
        ((classified.lifecycleSignal === 'active' && classified.inclusion.reportKind === 'current_incident') || classified.lifecycleSignal === 'reopened'))) {
      changeKind = 'reopened';
      changeSummary = `Reopened by report ${reportId} from ${ownedReport.source}.`;
    } else if (classified.lifecycleSignal === 'resolved') {
      changeKind = 'resolved';
      changeSummary = `Marked resolved by report ${reportId} from ${ownedReport.source}.`;
    }

    const ownedClassified = report.ingestedAt === ownedReport.ingestedAt ? classified : undefined;
    this.storeReportSnapshot(reportId, ownedReport, ownedClassified, location);
    const updated = this.buildIncidentFromReports(
      matched.id,
      allReports,
      matched,
      changeKind,
      changeSummary,
      ingestedAt,
      undefined, undefined, { correctionId: ownedReport.reportId },
    );
    this.ingestedReportIds.add(reportId);
    this.setIncident(updated);
    this.reportToIncident.set(reportId, matched.id);
    return { status: 'updated', incident: updated, classified, location: updated.location };
  }

  ingestBatch(reports: readonly RawIncidentReport[]): readonly IngestResult[] {
    // Pick the same first report on replay, while returning results in caller order.
    const ordered = reports.map((report, index) => ({ report, index })).sort(({ report: a }, { report: b }) =>
      matchTime(a) - matchTime(b) ||
      a.publishedAt - b.publishedAt ||
      (a.ingestedAt ?? a.publishedAt) - (b.ingestedAt ?? b.publishedAt) ||
      a.reportId.localeCompare(b.reportId),
    );
    const results: IngestResult[] = [];
    for (const { report, index } of ordered) results[index] = this.ingestReport(report);
    return results;
  }

  applyExpiry(nowMs: number): readonly IncidentRecord[] {
    const changed: IncidentRecord[] = [];
    for (const inc of this.incidents.values()) {
      if (inc.tombstone) continue;
      if (inc.timestamps.expiresAt === null || nowMs <= inc.timestamps.expiresAt) continue;
      if (inc.lifecycle !== 'new' && inc.lifecycle !== 'developing') continue;

      const revision = inc.revision + 1;
      const updated: IncidentRecord = {
        ...inc,
        revision,
        lifecycle: 'unknown',
        timestamps: {
          ...inc.timestamps,
          updatedAt: Math.max(inc.timestamps.updatedAt, nowMs),
        },
        history: [
          ...inc.history,
          {
            revision,
            recordedAt: nowMs,
            changeKind: 'updated',
            summary: 'Incident expired without explicit resolution evidence; lifecycle set to unknown.',
            reportIds: inc.sources.map((s) => s.reportId),
          },
        ],
      };
      this.setIncident(updated);
      changed.push(updated);
    }
    return changed;
  }

  mergeIncidents(
    primaryId: IncidentId,
    duplicateId: IncidentId,
    reason: string,
    at: number,
  ): { readonly primary: IncidentRecord; readonly tombstoned: IncidentRecord } {
    if (primaryId === duplicateId) {
      throw new Error('Cannot merge an incident into itself');
    }
    const primary = this.incidents.get(primaryId);
    const duplicate = this.incidents.get(duplicateId);
    if (!primary || !duplicate) {
      throw new Error(`Incident not found for merge: ${primaryId} <- ${duplicateId}`);
    }
    if (duplicate.tombstone?.reason === 'merged' && duplicate.tombstone.replacementIds[0] === primaryId) {
      return { primary, tombstoned: duplicate };
    }
    if (primary.tombstone && primary.tombstone.reason !== 'withdrawn') {
      throw new Error(`Cannot merge into tombstoned incident ${primaryId} (${primary.tombstone.reason})`);
    }
    if (duplicate.tombstone && duplicate.tombstone.reason !== 'withdrawn') {
      throw new Error(`Cannot merge tombstoned incident ${duplicateId} (${duplicate.tombstone.reason})`);
    }

    const reportMap = new Map<ReportId, RawIncidentReport>();
    for (const s of [...primary.sources, ...duplicate.sources]) {
      const snap = this.reportSnapshots.get(s.reportId);
      if (snap) reportMap.set(s.reportId, snap);
    }

    const mergedPrimary = this.buildIncidentFromReports(
      primary.id,
      [...reportMap.values()],
      primary,
      'merged',
      `Merged duplicate ${duplicateId} into ${primaryId}: ${reason}`,
      at,
    );

    const dupRevision = duplicate.revision + 1;
    const tombstonedDuplicate: IncidentRecord = {
      ...duplicate,
      revision: dupRevision,
      timestamps: {
        ...duplicate.timestamps,
        updatedAt: Math.max(duplicate.timestamps.updatedAt, at),
      },
      tombstone: {
        reason: 'merged',
        at,
        replacementIds: [primary.id],
        note: reason,
      },
      history: [
        ...duplicate.history,
        {
          revision: dupRevision,
          recordedAt: at,
          changeKind: 'tombstoned',
          summary: `Superseded by merge into ${primaryId}: ${reason}`,
          reportIds: duplicate.sources.map((s) => s.reportId),
          supersededById: primary.id,
        },
      ],
    };

    this.setIncident(mergedPrimary);
    this.setIncident(tombstonedDuplicate);
    for (const s of duplicate.sources) {
      this.reportToIncident.set(s.reportId, primary.id);
    }

    return { primary: mergedPrimary, tombstoned: tombstonedDuplicate };
  }

  splitIncident(
    sourceId: IncidentId,
    partitions: readonly SplitPartition[],
    reason: string,
    at: number,
  ): { readonly tombstoned: IncidentRecord; readonly created: readonly IncidentRecord[] } {
    const source = this.incidents.get(sourceId);
    if (!source) throw new Error(`Incident not found for split: ${sourceId}`);
    if (source.tombstone) {
      throw new Error(`Incident ${sourceId} is already tombstoned (${source.tombstone.reason}) and cannot be split`);
    }
    if (partitions.length < 2) throw new Error('Split requires at least two partitions');

    const sourceReportIds = new Set(source.sources.map((s) => s.reportId));
    const seenAcrossPartitions = new Set<ReportId>();
    const seenChildIds = new Set<IncidentId>();
    const prepared: Array<{
      readonly newId: IncidentId;
      readonly child: IncidentRecord;
      readonly partReports: readonly RawIncidentReport[];
    }> = [];

    for (const partition of partitions) {
      const partReports: RawIncidentReport[] = [];
      for (const rawId of partition.reportIds) {
        const rid = asReportId(rawId);
        if (!sourceReportIds.has(rid)) {
          throw new Error(`Split partition report ${rid} does not belong to incident ${sourceId}`);
        }
        if (seenAcrossPartitions.has(rid)) {
          throw new Error(`Split partition report ${rid} is duplicated across partitions for ${sourceId}`);
        }
        const snap = this.reportSnapshots.get(rid);
        if (!snap) {
          throw new Error(`Split partition report ${rid} has no stored snapshot for ${sourceId}`);
        }
        seenAcrossPartitions.add(rid);
        partReports.push(snap);
      }
      if (partReports.length === 0) {
        throw new Error(`Split partition has no known reports for ${sourceId}`);
      }
      const partKey = JSON.stringify(partReports.map((r) => asReportId(r.reportId)).sort());
      const newId = deterministicIncidentId(`split|${sourceId}|${partKey}`);
      if (seenChildIds.has(newId) || this.incidents.has(newId)) {
        throw new Error(`Split partition collided on child incident ID ${newId} for ${sourceId}`);
      }
      seenChildIds.add(newId);
      const child = this.buildIncidentFromReports(
        newId,
        partReports,
        undefined,
        'split',
        `Split from ${sourceId}: ${reason}`,
        at,
        partition.locationOverride,
        partition.titleOverride,
      );
      prepared.push({ newId, child, partReports });
    }

    if (seenAcrossPartitions.size !== sourceReportIds.size) {
      throw new Error(`Split partitions must cover all reports for ${sourceId}`);
    }

    const created: IncidentRecord[] = [];
    const replacementIds: IncidentId[] = [];
    for (const item of prepared) {
      this.setIncident(item.child);
      for (const r of item.partReports) {
        this.reportToIncident.set(asReportId(r.reportId), item.newId);
      }
      created.push(item.child);
      replacementIds.push(item.newId);
    }

    const srcRevision = source.revision + 1;
    const tombstoned: IncidentRecord = {
      ...source,
      revision: srcRevision,
      timestamps: {
        ...source.timestamps,
        updatedAt: Math.max(source.timestamps.updatedAt, at),
      },
      tombstone: {
        reason: 'split',
        at,
        replacementIds,
        note: reason,
      },
      history: [
        ...source.history,
        {
          revision: srcRevision,
          recordedAt: at,
          changeKind: 'tombstoned',
          summary: `Split into ${replacementIds.join(', ')}: ${reason}`,
          reportIds: source.sources.map((s) => s.reportId),
          splitIntoIds: replacementIds,
        },
      ],
    };

    this.setIncident(tombstoned);
    return { tombstoned, created };
  }

  removeIncident(id: IncidentId, reason: string, at: number): IncidentRecord {
    const existing = this.incidents.get(id);
    if (!existing) throw new Error(`Incident not found for removal: ${id}`);
    if (existing.tombstone && existing.tombstone.reason !== 'withdrawn') return existing;

    const revision = existing.revision + 1;
    const removed: IncidentRecord = {
      ...existing,
      revision,
      timestamps: {
        ...existing.timestamps,
        updatedAt: Math.max(existing.timestamps.updatedAt, at),
      },
      tombstone: {
        reason: 'removed',
        at,
        replacementIds: [],
        note: reason,
      },
      history: [
        ...existing.history,
        {
          revision,
          recordedAt: at,
          changeKind: 'tombstoned',
          summary: `Removed incident: ${reason}`,
          reportIds: existing.sources.map((s) => s.reportId),
        },
      ],
    };
    this.setIncident(removed);
    return removed;
  }
}

export interface TrackingFixture {
  readonly report: RawIncidentReport;
  readonly expectedClusterKey: string;
}

export interface TrackingEvaluation {
  readonly totalReports: number;
  readonly excludedReportCount: number;
  readonly duplicateCount: number;
  readonly falseMergeCount: number;
  readonly duplicateRate: number;
  readonly falseMergeRate: number;
}

export function evaluateTrackingFixtures(fixtures: readonly TrackingFixture[]): TrackingEvaluation {
  const tracker = new IncidentTracker();
  const clusterToIncidents = new Map<string, Set<IncidentId>>();
  const incidentToClusters = new Map<IncidentId, Set<string>>();
  let excludedReportCount = 0;

  for (const fixture of fixtures) {
    const res = tracker.ingestReport(fixture.report);
    if (!res.incident) {
      excludedReportCount += 1;
      continue;
    }
    const incId = res.incident.id;

    let incSet = clusterToIncidents.get(fixture.expectedClusterKey);
    if (!incSet) {
      incSet = new Set();
      clusterToIncidents.set(fixture.expectedClusterKey, incSet);
    }
    incSet.add(incId);

    let clusterSet = incidentToClusters.get(incId);
    if (!clusterSet) {
      clusterSet = new Set();
      incidentToClusters.set(incId, clusterSet);
    }
    clusterSet.add(fixture.expectedClusterKey);
  }

  let duplicateCount = 0;
  for (const incSet of clusterToIncidents.values()) {
    if (incSet.size > 1) duplicateCount += incSet.size - 1;
  }

  let falseMergeCount = 0;
  for (const clusterSet of incidentToClusters.values()) {
    if (clusterSet.size > 1) falseMergeCount += clusterSet.size - 1;
  }

  const totalClusters = clusterToIncidents.size;
  return {
    totalReports: fixtures.length,
    excludedReportCount,
    duplicateCount,
    falseMergeCount,
    duplicateRate: totalClusters === 0 ? 0 : duplicateCount / totalClusters,
    falseMergeRate: totalClusters === 0 ? 0 : falseMergeCount / totalClusters,
  };
}
