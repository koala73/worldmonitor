// Only the offline producer loads commune data. No API request or client bundle needs it.
import centroids from '../data/country-centroids.json' with { type: 'json' };
import departments from './france-communes.json' with { type: 'json' };
import { haversineKm } from './geo-distance.js';

const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase().replace(/œ/g, 'oe').replace(/æ/g, 'ae');
const normalizeKey = text => normalize(text).replace(/[-–\s]+/g, ' ').trim();
// These French names also denote prominent foreign places. Require evidence
// of the French department even if there is just one domestic match.
const internationalNames = new Set([
  'brest', 'cologne', 'durban', 'fribourg', 'joinville', 'lagos', 'laval', 'le caire', 'le vermont', 'montreal',
  'pointe-noire', 'sion', 'surat', 'trois-rivieres', 'valence', 'venise', 'vienne',
]);
// Capitalized venue nouns whose bare "au/aux <Noun>" usually refers to a landmark
// (e.g. Châtelet–Les Halles, Palais de justice) rather than a small homonymous commune.
const genericContractedNames = new Set([
  'le bourg', 'le chatelet', 'le mont', 'le palais', 'le parc', 'le pompidou', 'le roc', 'les halles', 'les ternes',
]);
const regionNames = new Intl.DisplayNames(['fr'], { type: 'region' });
// Metropolitan France + DOM + COM territories (never treated as foreign countries).
const domestic = new Set(['FR', 'GP', 'MQ', 'GF', 'RE', 'YT', 'BL', 'MF', 'NC', 'PF', 'PM', 'TF', 'WF']);
const foreignCountrySkip = new Set(['MC', 'LC', 'SH', 'SM']);
const foreignNames = Object.keys(centroids).filter(code => !domestic.has(code) && !foreignCountrySkip.has(code))
  .map(code => normalize(regionNames.of(code)).replace(/[^a-z'-]+/g, ' ').trim());
// Local desks also qualify namesakes with a parenthetical country or region.
const foreignPlaces = [...foreignNames, 'belarus', 'quebec', 'ontario', 'californie', 'texas', 'floride', 'louisiane', 'valais', 'new jersey'];
const foreignContext = new RegExp('(?:\\b(?:en|au|aux|du|des|de|de la|dans le|dans la) |\\(\\s*|^|,\\s+)(?:' + foreignPlaces.join('|') + ')(?=$|[\\s),.:;])');

const ACCENT_UPPER = { a: 'AÀÂÄ', c: 'CÇ', e: 'EÉÈÊË', i: 'IÎÏ', o: 'OÔÖ', u: 'UÙÛÜ', y: 'YŸ' };
const ACCENT_BOTH = { a: 'aàâäAÀÂÄ', c: 'cçCÇ', e: 'eéèêëEÉÈÊË', i: 'iîïIÎÏ', o: 'oôöOÔÖ', u: 'uùûüUÙÛÜ', y: 'yÿYŸ' };
function toFrenchCaseAwarePattern(label, requireLeadingUpper = true) {
  const folded = normalize(label);
  let out = '';
  let seenLetter = false;
  for (let i = 0; i < folded.length; i++) {
    const ch = folded[i];
    if (ch === '-') {
      out += '[-–\\s]';
    } else if (ch === ' ') {
      out += '\\s+';
    } else if (ch === "'") {
      out += "['’]";
    } else if (/[a-z]/.test(ch)) {
      if (!seenLetter && requireLeadingUpper) {
        out += ACCENT_UPPER[ch] ? `[${ACCENT_UPPER[ch]}]` : ch.toUpperCase();
      } else {
        out += ACCENT_BOTH[ch] ? `[${ACCENT_BOTH[ch]}]` : `[${ch}${ch.toUpperCase()}]`;
      }
      seenLetter = true;
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return out;
}

function computeAreaStats(communes) {
  let latSum = 0;
  let lonSum = 0;
  for (const [, , lat, lon] of communes) {
    latSum += lat;
    lonSum += lon;
  }
  const latitude = Number((latSum / communes.length).toFixed(4));
  const longitude = Number((lonSum / communes.length).toFixed(4));
  let maxDist = 0;
  for (const [, , lat, lon] of communes) {
    const d = haversineKm(latitude, longitude, lat, lon);
    if (d > maxDist) maxDist = d;
  }
  return { coordinates: { latitude, longitude }, maxDist };
}

const areaByKey = new Map();
const communesByRegion = new Map();
const deptKeysByRegion = new Map();
const alsaceCommunes = [];
for (const { name, region, communes } of departments) {
  const deptKey = normalizeKey(name);
  if (name === 'Bas-Rhin' || name === 'Haut-Rhin') alsaceCommunes.push(...communes);
  if (region !== name) {
    const list = communesByRegion.get(region) ?? [];
    list.push(...communes);
    communesByRegion.set(region, list);
    const dk = deptKeysByRegion.get(region) ?? new Set();
    dk.add(deptKey);
    deptKeysByRegion.set(region, dk);
  }
  if (name === 'Paris') continue;
  const { coordinates, maxDist } = computeAreaStats(communes);
  areaByKey.set(deptKey, {
    key: deptKey,
    label: name,
    region,
    department: name,
    kind: 'department',
    containsDepartments: new Set([deptKey]),
    coordinates,
    uncertaintyRadiusKm: Math.max(20, Math.round(maxDist)),
  });
}
for (const [region, communes] of communesByRegion) {
  const { coordinates, maxDist } = computeAreaStats(communes);
  const key = normalizeKey(region);
  if (!areaByKey.has(key)) {
    areaByKey.set(key, {
      key,
      label: region,
      region,
      department: undefined,
      kind: 'region',
      containsDepartments: deptKeysByRegion.get(region) ?? new Set(),
      coordinates,
      uncertaintyRadiusKm: Math.max(30, Math.round(maxDist)),
    });
  }
}
if (alsaceCommunes.length > 0) {
  const { coordinates, maxDist } = computeAreaStats(alsaceCommunes);
  areaByKey.set('alsace', {
    key: 'alsace',
    label: 'Alsace',
    region: 'Grand Est',
    department: undefined,
    kind: 'region',
    containsDepartments: new Set(['bas rhin', 'haut rhin']),
    coordinates,
    uncertaintyRadiusKm: Math.max(30, Math.round(maxDist)),
  });
}
const areaEntriesSorted = [...areaByKey.values()].sort((a, b) => b.key.length - a.key.length);
const AREA_NAME_RE = new RegExp(
  `(?<![\\p{L}-])(${areaEntriesSorted.map(e => (e.key === 'la reunion'
    ? `(?:[Ll]a\\s+)?${toFrenchCaseAwarePattern('Reunion', true)}`
    : toFrenchCaseAwarePattern(e.label, true))).join('|')})(?![\\p{L}-])`,
  'gu',
);

const FOREIGN_EXTRA_ALIASES = [
  ['bande de gaza', 'PS'], ['cisjordanie', 'PS'], ['palestine', 'PS'], ['gaza', 'PS'],
  ['cachemire indien', 'IN'], ['cachemire', 'IN'],
  ['californie', 'US'], ['texas', 'US'], ['floride', 'US'], ['louisiane', 'US'],
  ['new jersey', 'US'], ['new york', 'US'], ['vermont', 'US'], ['los angeles', 'US'], ['chicago', 'US'], ['miami', 'US'],
  ['etats-unis', 'US'], ['etats unis', 'US'],
  ['quebec', 'CA'], ['ontario', 'CA'], ['montreal', 'CA'],
  ['crans-montana', 'CH'], ['crans montana', 'CH'], ['jura suisse', 'CH'], ['valais', 'CH'], ['montreux', 'CH'], ['lausanne', 'CH'], ['zurich', 'CH'], ['geneve', 'CH'], ['berne', 'CH'],
  ['ardennes belges', 'BE'],
  ['bade-wurtemberg', 'DE'], ['baviere', 'DE'], ['freiburg', 'DE'], ['fribourg-en-brisgau', 'DE'], ['berlin', 'DE'], ['munich', 'DE'], ['francfort', 'DE'], ['hambourg', 'DE'],
  ['belarus', 'BY'], ['bielorussie', 'BY'],
  ['kiev', 'UA'], ['kyiv', 'UA'], ['donbass', 'UA'], ['crimee', 'UA'], ['kharkiv', 'UA'], ['odessa', 'UA'],
  ['londres', 'GB'], ['angleterre', 'GB'], ['ecosse', 'GB'], ['pays de galles', 'GB'],
  ['rome', 'IT'], ['milan', 'IT'], ['naples', 'IT'], ['sicile', 'IT'], ['lombardie', 'IT'], ['venise', 'IT'],
  ['madrid', 'ES'], ['barcelone', 'ES'], ['catalogne', 'ES'], ['andalousie', 'ES'],
  ['le caire', 'EG'], ['caire', 'EG'],
  ['la havane', 'CU'],
  ['mendoza', 'AR'], ['buenos aires', 'AR'],
  ['moscou', 'RU'], ['siberie', 'RU'],
  ['istanbul', 'TR'], ['ankara', 'TR'],
  ['beyrouth', 'LB'],
  ['tel-aviv', 'IL'], ['jerusalem', 'IL'],
  ['teheran', 'IR'],
  ['damas', 'SY'],
  ['pekin', 'CN'], ['shanghai', 'CN'], ['hong kong', 'CN'],
  ['taiwan', 'TW'],
  ['tokyo', 'JP'],
  ['rio de janeiro', 'BR'], ['sao paulo', 'BR'],
  ['sydney', 'AU'], ['melbourne', 'AU'],
];
const foreignCodeByKey = new Map();
const foreignPatternLabels = [];
for (const code of Object.keys(centroids)) {
  if (domestic.has(code) || foreignCountrySkip.has(code)) continue;
  const rawName = regionNames.of(code);
  const key = normalizeKey(rawName.replace(/[^a-zA-ZÀ-ÿ'’\-\s]+/g, ' '));
  if (key && !foreignCodeByKey.has(key)) {
    foreignCodeByKey.set(key, code);
    foreignPatternLabels.push(rawName.replace(/[^a-zA-ZÀ-ÿ'’\-\s]+/g, ' ').trim());
  }
}
for (const [alias, code] of FOREIGN_EXTRA_ALIASES) {
  const key = normalizeKey(alias);
  foreignCodeByKey.set(key, code);
  foreignPatternLabels.push(alias);
}
const foreignLabelsSorted = [...new Set(foreignPatternLabels)].sort((a, b) => b.length - a.length);
const FOREIGN_NAME_RE = new RegExp(
  `(?<![\\p{L}-])(${foreignLabelsSorted.map(label => toFrenchCaseAwarePattern(label, true)).join('|')})(?![\\p{L}-])`,
  'gu',
);
const departmentNames = new Set(departments.map(d => d.name.toLowerCase()));
const administrativeNames = new Set(departments.flatMap(d => [normalize(d.name), normalize(d.region)]));
const areaNamesByLength = [...administrativeNames].sort((a, b) => b.length - a.length);
const index = new Map();
const namePrefixes = new Set();
for (const { name, region, communes } of departments) {
  for (const [inseeCode, label, latitude, longitude, uncertaintyRadiusKm] of communes) {
    const key = normalize(label);
    for (let i = key.indexOf(' '); i !== -1; i = key.indexOf(' ', i + 1)) {
      namePrefixes.add(key.slice(0, i));
    }
    const choices = index.get(key) ?? [];
    choices.push({ label, latitude, longitude, uncertaintyRadiusKm, inseeCode, department: name, region });
    index.set(key, choices);
  }
}

// Station names that identify a terminal inside another city (Paris Gare de Lyon, Bordeaux Saint-Jean).
const nonCommuneGareNames = new Set(['lyon', 'saint-jean']);
// Require an event-location construction or a local news heading. Bare dictionary
// matching would turn common words (Orange, Sens, Tours) into false positives.
// Towns also follow "du/des" (port du Havre, gare du Mans). Schools, tunnels and malls
// named with "du/des" usually carry a common noun instead (collège des Pins).
const SITE_CUE = /(?:(?:[Pp]ort|[Gg]are|[Cc]ommune|[Vv]ille|[Pp]rison|[Mm]aison d[’\x27]arrêt|[Cc]entre-ville) (?:de |d['’]|du |des )|(?:[Tt]unnel|[Cc]oll[eè]ge|[Ll]ycée|[Ss]urveillante?(?: pénitentiaire)?|[Cc]entre commercial) (?:de |d['’]))/u;
const PLACE = new RegExp(
  String.raw`(?:(?:^|[.:!?]\s+|\s)(?:(?:[àÀ]|[Aa]ux?)\s+)?\b${SITE_CUE.source}|\b${SITE_CUE.source}|(?:^|[.:!?]\s+|\s)(?:[àÀ]|[Aa]ux?) |^|[.:!?]\s+)((?:[Ll]es? |[Ll]a |[Ll]['’])?\p{Lu}[\p{L}’'-]{2,})(?=$|[\s.,;:!?()«»])`,
  'gu',
);
const ORIGIN_ONLY_PREFIX = /\boriginaires?\s+(?:(?:dans\s+(?:la|le)\s+|de\s+(?:la|le)\s+)?(?:(?:commune|ville)\s+)?)?(?:(?:a|au|aux|de|du|des|en)\s+|d')$/;
const BORN_PREFIX = /\bnee?s?\s+(?:(?:en \d{4}|le \d{1,2}(?:er)? [a-z]+(?: \d{4})?),?\s+)?(?:(?:dans\s+(?:la|le)\s+|de\s+(?:la|le)\s+)?(?:(?:commune|ville)\s+)?)?(?:(?:a|au|aux|de|du|des|en)\s+|d')$/;
const INCIDENT_ORIGIN_SUBJECT = /\b(?:incendie|feu|sinistre|brasier|foyer|orage|tempete|inondation|crue|panne|fuite|explosion|conflit|mouvement|blocage|greve|trouble|emeute|bagarre|rixe|altercation|dispute|rumeur|alerte|crise|accident|drame)s?\b/;
const RESIDENCE_PREFIX = /\b(?:residant|domiciliee?s?|demeurant|habitant|vivant|qui\s+(?:reside(?:nt)?|habite(?:nt)?|vit|vivent))\s+(?:(?:dans\s+(?:la|le)\s+|de\s+(?:la|le)\s+)?(?:(?:commune|ville)\s+)?)?(?:(?:a|au|aux|de|du|des|en)\s+|d')$/;
const INCIDENT_AT_RESIDENCE = /\b(?:a (?:son|leur) domicile|chez (?:lui|elle|eux|elles)|dans (?:son|leur) (?:appartement|logement|maison)|(?:incendie|feu|explosion) de (?:sa|son|leur) (?:appartement|domicile|logement|maison|pavillon))\b/;
const OTHER_PERSON_HOME_PREFIX = /\b(?:(?:le|la|les|un|une)\s+(?:suspect|auteur|agresseur|tireur)|interpelle|arrete|place en garde|garde a vue)\b/;
const VICTIM_HOME_CONTEXT = /\b(?:la victime|le resident|la residente|attaque|agresse|poignarde|blesse|tue|frappe)e?s?\b/;

function isOriginOrBirthplace(normBefore) {
  if (ORIGIN_ONLY_PREFIX.test(normBefore)) return true;
  const born = normBefore.match(BORN_PREFIX);
  if (!born) return false;
  const clauseBeforeBorn = normBefore.slice(0, born.index).split(/[,;.:!?]/).at(-1);
  return !INCIDENT_ORIGIN_SUBJECT.test(clauseBeforeBorn);
}

function mentionsIncidentAtOwnHome(segment, scanMultipleClauses = false) {
  const clauses = scanMultipleClauses ? segment.split(/[,;.:!?]/) : [segment];
  let suspectActive = false;
  for (const clause of clauses) {
    const hit = clause.match(INCIDENT_AT_RESIDENCE);
    const beforeHit = hit ? clause.slice(0, hit.index) : clause;
    if (VICTIM_HOME_CONTEXT.test(beforeHit) && !OTHER_PERSON_HOME_PREFIX.test(beforeHit)) {
      suspectActive = false;
    } else if (OTHER_PERSON_HOME_PREFIX.test(beforeHit)) {
      suspectActive = true;
    }
    if (hit && !suspectActive) return true;
    if (hit && OTHER_PERSON_HOME_PREFIX.test(clause.slice(hit.index))) suspectActive = true;
  }
  return false;
}
// A hospital, arrest or court town, or the far end of a route, is not the incident site.
const NON_SITE_PREFIX = /\b(?:transporte|transfere|hospitalise|conduit|opere|soigne|admis|interpelle|arrete|ecroue|incarcere|juge|condamne)e?s?(?: [^\s,;:.]+){0,4} (?:a|au|aux) $/;
const ROUTE_START = /(?<!\p{L})(?:du |des |de (?:la )?|d['’])\p{Lu}[\p{L}’'-]* (?:à|aux?) $/u;
const CITED_PLACE = /(?<!\p{L})(?:[àÀ]|[Aa]ux?) (?=((?:[Ll]a |[Ll]['’])?\p{Lu}[\p{L}’'-]*(?: (?:(?:sur|sous|du|des|de|la|les?) )*\p{Lu}[\p{L}’'-]*)*(?: \([^)]*\))?))/gu;

// "à/au <Place>" mentions that can state where an incident happened.
export function citedSites(text) {
  const sites = [];
  for (const match of text.matchAll(CITED_PLACE)) {
    const before = text.slice(0, match.index + match[0].length);
    const normBefore = normalize(before);
    if (ROUTE_START.test(before) || NON_SITE_PREFIX.test(normBefore)
      || RESIDENCE_PREFIX.test(normBefore) || isOriginOrBirthplace(normBefore)) continue;
    sites.push(match[0] + match[1]);
  }
  return sites;
}

// True when the text names the commune in any form ("en plein Cannes", "gare du Mans").
export function mentionsCommune(text, label) {
  const name = normalize(label).replace(/^(?:les? |la |l')/, '');
  return (' ' + normalize(text).replace(/[^a-z0-9-]+/g, ' ') + ' ').includes(' ' + name.replace(/[^a-z0-9-]+/g, ' ') + ' ');
}

const NEARBY = /(?<!\p{L})(?:[Mm]étropole|[Pp]arquet|[Pp][Jj]|[Pp]rès|[Aa]u (?:sud|nord|sud-est|sud-ouest|nord-est|nord-ouest)|[Àà] l['’](?:est|ouest)) de \p{Lu}[\p{L}’'-]*/gu;

// Consume one or both complete endpoints, including names such as Le Havre and
// Porte de Paris, and forms such as "Colmar-Strasbourg" or "province-Paris".
// A following "à <town>" still identifies the incident site, and "en Suisse"
// stays as evidence of a foreign event.
const ROUTE_ENDPOINT = String.raw`(?:les? |la |l['’])?(?:\p{Lu}|province(?!\p{L}))[\p{L}’'-]*(?: (?!À(?:\s|$)|${SITE_CUE.source})(?:(?:sur|sous|du|des|de(?: la)?|les?|la) |d['’])?\p{Lu}[\p{L}’'-]*)*`;
const ROAD_DIRECTION = new RegExp(
  `(?<!\\p{L})(?:[Dd]ans le sens ${ROUTE_ENDPOINT}(?: (?:vers|[-–—]) ${ROUTE_ENDPOINT})?|[Ee]n direction (?:de (?:la )?|du |des |d['’])${ROUTE_ENDPOINT})`,
  'gu',
);
const TOLL_OR_EXIT_REFERENCE = new RegExp(
  `(?<!\\p{L})(?:[Aa]vant|[Aa]près) (?:la barrière de péage|le péage|la sortie|l['’]échangeur) (?:de |d['’]|du |des )${ROUTE_ENDPOINT}`,
  'gu',
);
const TRANSFER_MODIFIER = String.raw`(?:en urgence|d['’]urgence|dans la nuit|par hélicoptère|en hélicoptère|par ambulance|par le SMUR|par les secours|par avion|au petit matin|tôt ce matin|ce matin|ce soir|cet après-midi|cette nuit|hier|en fin de journée)`;
const HOSPITAL_PHRASE = String.raw`(?:l['’]hôpital|la clinique|(?:le )?CHU|(?:le )?centre hospitalier)(?: \p{Lu}[\p{L}’'-]+){0,3} (?:de |d['’]|à |au |aux )`;
const MEDICAL_TRANSFER = new RegExp(
  `(?<!\\p{L})(?:(?:[Éé]vacué|[Hh]éliporté)e?s?(?: ${TRANSFER_MODIFIER}){0,2} (?:vers (?:${HOSPITAL_PHRASE})?|(?:à|au|aux) ${HOSPITAL_PHRASE})|(?:[Tt]ransporté|[Tt]ransféré|[Hh]ospitalisé|[Oo]péré|[Ss]oigné|[Aa]dmis)e?s?(?: ${TRANSFER_MODIFIER}){0,2} (?:(?:à|au|aux|vers) ${HOSPITAL_PHRASE}|(?:à|au|aux|vers|en) ))${ROUTE_ENDPOINT}`,
  'gu',
);
const COURT_MODIFIER = String.raw`(?:en comparution immédiate|ce (?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)|(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche))`;
const COURT_VENUE = new RegExp(
  `(?<!\\p{L})(?:(?:bientôt|prochainement|sera|seront)\\s+)?(?:jugé|condamné|rejugé)e?s?(?: ${COURT_MODIFIER})? (?:(?:devant le tribunal(?: correctionnel| judiciaire| administratif)?|à la cour d['’]appel|aux assises) (?:de |d['’])|(?:à|au|aux) )${ROUTE_ENDPOINT}`,
  'gu',
);
const ACTIVE_SETTING_FOLLOWUP = /^\s*(?:(?:ouvre|ouvrent|(?:a|ont)\s+ouvert)\s+le\s+feu|(?:tire|tirent|poignarde|agresse|attaque|prend\s+en\s+otage|met\s+le\s+feu|fait\s+exploser|menace|blesse|tue|frappe|s['’]évade)\b)/iu;
const stripUnlessActiveSetting = (match, offset, input) =>
  ACTIVE_SETTING_FOLLOWUP.test(input.slice(offset + match.length)) ? match : ' ';

export function stripNearbyCities(text) {
  return text.replace(NEARBY, ' ')
    .replace(ROAD_DIRECTION, ' ')
    .replace(TOLL_OR_EXIT_REFERENCE, ' ')
    .replace(MEDICAL_TRANSFER, stripUnlessActiveSetting)
    .replace(COURT_VENUE, stripUnlessActiveSetting)
    .replace(/\b[Hh]eure de Paris\b/gu, ' ')
    // A relative's place of refuge is not evidence of the incident site.
    .replace(/\b(?:sa famille|ses enfants|sa femme|sa fille|son fils|ses proches) (?:est |sont )?à l['’]abri (?:en|à) \p{Lu}[\p{L}’'-]*/gu, ' ')
    // The cities expanding a line acronym describe its route, not a derailment site.
    .replace(/\bligne [A-Z]{2,8} \(\p{Lu}[\p{L}'’]+(?:[-–]\p{Lu}[\p{L}'’]+){2,}\)/gu, 'ligne')
    // A prison name can include the regional hub as well as its actual commune.
    .replace(/\b(?:prison|centre pénitentiaire) de Lille-Annœullin/giu, 'prison d’Annœullin');
}

// A trailing department after a comma qualifies the preceding town. Paris
// is also a city in its own right, so retain it in lists of affected cities.
export function qualifySiteDepartment(clause) {
  const comma = clause.lastIndexOf(',');
  if (comma < 0) return clause;
  const label = clause.slice(comma + 1).trim();
  if (label.toLowerCase() === 'paris' || !departmentNames.has(label.toLowerCase())) return clause;
  return clause.slice(0, comma) + ' (' + label + ')';
}

export function frenchLocality(text, fullEvidence = text) {
  // French-language articles can describe foreign events in namesake cities.
  if (foreignContext.test(normalize(fullEvidence))) return undefined;
  const matches = new Map();
  for (const match of text.matchAll(PLACE)) {
    const prefix = text.slice(0, match.index);
    if (/(?:\b(?:pas|ni|non|contrairement|jusqu|de retour|envoyes?)|qu['’])$/iu.test(prefix)) continue;
    const beforePlace = text.slice(0, match.index + match[0].length - match[1].length);
    const cue = match[0].slice(0, -match[1].length).trim();
    const isHeading = !/(?:à|au|aux|de|du|des|d['’])$/iu.test(cue);
    const contracted = /\b(?:au|du)$/iu.test(cue) ? 'Le ' : /\b(?:aux|des)$/iu.test(cue) ? 'Les ' : '';
    if (contracted && /^(?:[Ll]es? |[Ll]a |[Ll]['’])/u.test(match[1])) continue;
    // Extend only while the gazetteer contains a longer name with this prefix.
    let name = contracted + match[1];
    let after = text.slice(match.index + match[0].length);
    const normBefore = normalize(beforePlace);
    if (isOriginOrBirthplace(normBefore)) continue;
    const sentenceBefore = normBefore.split(/[.!?;]/).at(-1);
    const normAfter = normalize(after);
    const clauseAfter = normAfter.replace(/^,\s*/, '').split(/[,;.:!?]/)[0];
    const hasOwnHomeIncident =
      mentionsIncidentAtOwnHome(sentenceBefore) ||
      mentionsIncidentAtOwnHome(text === fullEvidence ? normAfter : clauseAfter, text === fullEvidence);
    if (RESIDENCE_PREFIX.test(normBefore) && !hasOwnHomeIncident) continue;
    while (namePrefixes.has(normalize(name))) {
      const next = after.match(/^\s+([\p{L}’'-]+)/u);
      if (!next) break;
      const extended = name + ' ' + next[1];
      const candidate = normalize(extended);
      if (!index.has(candidate) && !namePrefixes.has(candidate)) break;
      name = extended;
      after = after.slice(next[0].length);
    }
    if (isHeading && (!/^\s*[.:]/.test(after) || departmentNames.has(name.toLowerCase()))) continue;
    // Do not treat the first word of a longer place (Port Said) as a commune.
    if (/^\s+(?:(?:sur|sous|de|du|des|la|le|les)\s+)*\p{Lu}/u.test(after)) continue;
    const key = normalize(name);
    if (/\bgare\s+(?:de|d['’])$/iu.test(cue) && nonCommuneGareNames.has(key)) continue;
    if (/\bgare\s+(?:de|d['’]|du|des)$/iu.test(cue)
      && /\b(?:partie?s?|en provenance|au depart|provenant|venant|venue?s?|a destination|en direction|vers|jusqu'a|reliant)\s+(?:de\s+(?:la\s+)?|du\s+|des\s+|d'|a\s+(?:la\s+)?)?gare\s+(?:de|d'|du|des)\s*$/.test(normBefore)) continue;
    const choices = index.get(key);
    if (!choices) continue;
    // Accept a local desk heading or a qualifier immediately after the place.
    // A department mentioned elsewhere may refer to a different event.
    const heading = normalize(beforePlace).split(/[.!?;]/).at(-1).split(':');
    const suffix = normalize(after).trimStart();
    // A canton or province is not a French department qualifier. Do not
    // fall back to a unique commune when that context cannot be verified.
    if (/^,?\s*(?:dans (?:le |la ))?(?:canton|province) (?:du |des |de |d')/.test(suffix)) continue;
    const parenthetical = suffix.match(/^\(([^)]*)\)/u)?.[1]?.trim();
    const qualifier = suffix.match(/^(?:,\s*)?(?:en |dans (?:le |la |les |l'))([a-z'-]+(?: [a-z'-]+)*)/u)?.[1];
    // Only recognized administrative names constrain free prose such as
    // "en pleine rue". A conflicting qualifier rules out even a unique name.
    const qualifiers = [];
    if (heading.length === 2 && administrativeNames.has(heading[0].trim())) qualifiers.push(heading[0].trim());
    if (parenthetical !== undefined) qualifiers.push(parenthetical);
    if (qualifier) {
      // "nord de la Sarthe" describes part of Sarthe, not the Nord department.
      const scope = qualifier.replace(/^(?:nord|sud|est|ouest) (?:de la |de l'|du |des |de |d')/, '');
      const area = areaNamesByLength.find(name => scope === name || scope.startsWith(name + ' '));
      if (area) qualifiers.push(area);
      else if (/^\s+en\s+\p{Lu}/u.test(after)) continue;
    }
    // For unique French communes that share a name with a foreign city (e.g. Laval, Brest, Vienne),
    // accept an earlier same-clause department/region ("en Mayenne, ... à Laval") as confirmation.
    if (internationalNames.has(key) && choices.length === 1 && !qualifiers.length) {
      const clauseBefore = sentenceBefore.split(':').at(-1);
      const dept = normalize(choices[0].department);
      const reg = normalize(choices[0].region);
      for (const areaMatch of clauseBefore.matchAll(/(?:^|[\s,(])(?:en |dans (?:le |la |les |l'))([a-z'-]+(?: [a-z'-]+)*)/g)) {
        const scope = areaMatch[1].replace(/^(?:nord|sud|est|ouest) (?:de la |de l'|du |des |de |d')/, '');
        const area = areaNamesByLength.find(n => scope === n || scope.startsWith(n + ' '));
        if (area && (area === dept || area === reg)) {
          qualifiers.push(area);
          break;
        }
      }
    }
    if ((internationalNames.has(key) || (contracted && genericContractedNames.has(key))) && !qualifiers.length) continue;
    const qualified = choices.filter(c => {
      const code = c.inseeCode.slice(0, c.inseeCode.startsWith('97') ? 3 : 2);
      return qualifiers.every(area =>
        area === normalize(c.department) || area === code.toLowerCase() || area === normalize(c.region));
    });
    const selected = qualified.length === 1 ? qualified[0] : null;
    if (selected) matches.set(selected.inseeCode, selected);
  }
  if (matches.size !== 1) return undefined;
  const [place] = matches.values();
  return {
    precision: 'locality', label: place.label, countryCode: 'FR',
    coordinates: { latitude: place.latitude, longitude: place.longitude },
    adminCodes: { countryCode: 'FR', inseeCode: place.inseeCode, admin1: place.region, admin2: place.department },
    uncertaintyRadiusKm: place.uncertaintyRadiusKm, provenance: 'gazetteer_disambiguated',
    approximate: true, eligibleForPreciseMapQuery: true,
  };
}

const PLACE_NP = String.raw`(?:(?:[Ll]e|[Ll]a|[Ll]es)\s+|[Ll]['’])?\p{Lu}[\p{L}’'-]*(?:\s+(?:(?:de(?:\s+la)?|du|des|la|le|les|et|sur|sous)\s+|d['’])?\p{Lu}[\p{L}’'-]*)*`;
const BIRTH_DATE_OPT = String.raw`(?:\s+(?:en\s+\d{4}|le\s+\d{1,2}(?:er)?\s+[\p{L}]+(?:\s+\d{4})?),?)?`;
const BIOGRAPHICAL_OR_REFUGE_FOREIGN_RE = new RegExp(
  `\\b(?:[Oo]riginaires?|[Nn][ée]e?s?${BIRTH_DATE_OPT}|[Rr][ée]sidant|[Dd]omicili[ée]e?s?|[Dd]emeurant|[Hh]abitant|[Vv]ivant|[Qq]ui\\s+(?:r[ée]side(?:nt)?|habite(?:nt)?|vit|vivent)|[Dd]e\\s+nationalit[ée])\\s+(?:(?:en|au|aux|de\\s+(?:la\\s+|l['’])?|du|des|dans\\s+(?:le|la|les|l['’]))\\s+|d['’])?${PLACE_NP}|` +
  `\\b(?:[Ss]a\\s+famille|[Ss]es\\s+enfants|[Ss]a\\s+femme|[Ss]a\\s+fille|[Ss]on\\s+fils|[Ss]es\\s+proches)\\s+(?:est\\s+|sont\\s+)?[àa]\\s+l['’]abri\\s+(?:en|au|aux|[àa]|dans)\\s+${PLACE_NP}`,
  'gu',
);
const FOREIGN_BACKGROUND_REFERENCE_RE = new RegExp(
  `\\b(?:[Aa]pr[èe]s|[Ss]uite\\s+[àa]|[Dd]epuis|[Cc]omme)\\s+(?:l['’]|le\\s+|la\\s+)?(?:incendie|feu|drame|explosion|accident|avalanche|trag[ée]die|catastrophe)\\s+(?:du\\s+Nouvel\\s+[Aa]n\\s+[àa]\\s+|de\\s+(?:la\\s+|l['’])?|[àa]\\s+|en\\s+|au\\s+|aux\\s+)${PLACE_NP}`,
  'gu',
);
const FOREIGN_SECONDARY_FOLLOWUP_RE = new RegExp(
  `\\b(?:[Ee]n\\s+fuite|[Ff]uit|[Ss]['’]est\\s+enfui(?:e)?|[Aa]\\s+fui|[Rr]echerch[ée]e?s?|[Ii]nterpell[ée]e?s?|[Aa]rr[êe]t[ée]e?s?|[Éé]crou[ée]e?s?|[Ii]ncarc[ée]r[ée]e?s?|[Ee]xtrad[ée]e?s?|[Dd][ée]tenu(?:e|es|s)?|[Pp]lac[ée]e?s?\\s+en\\s+(?:garde\\s+[àa]\\s+vue|d[ée]tention)|[Jj]ug[ée]e?s?|[Cc]ondamn[ée]e?s?|[Dd]estin[ée]e?s?|[Àà]\\s+destination|[Ee]n\\s+direction|[Ee]n\\s+provenance|[Ee]xport[ée]e?s?|[Ii]mport[ée]e?s?|[Ee]nvoy[ée]e?s?|[Ll]ivr[ée]e?s?|[Ee]n\\s+partance\\s+pour)\\s+(?:(?:[àa]|en|au|aux|pour|vers|de|du|des|dans\\s+(?:le|la|les|l['’]))\\s+|d['’])?${PLACE_NP}`,
  'gu',
);
const FOREIGN_COMPARISON_SENTENCE_RE =
  /\b(?:similaire|comparable|analogue|comme\s+(?:celui|celle|en|au|aux)|rappelle(?:nt)?|raviv(?:e|ent|ait)|avait\s+(?:fait|frappe|touche|cause|provoque|tue))\b/;

// Detect clear foreign event locations in French reports (country, foreign state/region,
// or unambiguous foreign city) while ignoring biographical origin, refuge, suspect flight/arrest,
// shipment destinations, and historical comparisons.
export function frenchForeignCountry(text, { ignoreComparisons = false } = {}) {
  if (!text) return undefined;
  const segments = ignoreComparisons
    ? text.split(/(?<=[.!?;])\s+/).filter(s => !FOREIGN_COMPARISON_SENTENCE_RE.test(normalize(s)))
    : [text];
  const joined = segments.join(' ');
  if (!joined.trim()) return undefined;
  const cleaned = joined
    .replace(BIOGRAPHICAL_OR_REFUGE_FOREIGN_RE, ' ')
    .replace(FOREIGN_BACKGROUND_REFERENCE_RE, ' ')
    .replace(FOREIGN_SECONDARY_FOLLOWUP_RE, ' ');
  for (const m of cleaned.matchAll(FOREIGN_NAME_RE)) {
    const key = normalizeKey(m[1]);
    const code = foreignCodeByKey.get(key);
    if (!code) continue;
    const rawBefore = cleaned.slice(0, m.index);
    const normBefore = normalize(rawBefore);
    const rawAfter = cleaned.slice(m.index + m[0].length);
    const normAfter = normalize(rawAfter);
    // Do not match a country alias that is only the prefix of a longer capitalized venue name ("au Cuba Libre").
    if (/^\s+\p{Lu}/u.test(rawAfter)) continue;
    // Leading foreign desk heading ("Inde. ...", "Allemagne. ...", "Espagne . ...").
    const isHeading = /^\s*(?:(?:direct|video|alerte|guerre|meteo)\s*[.:–—-]\s*)?(?:(?:le|la|les)\s+|l')?$/.test(normBefore)
      && /^\s*[.:]/.test(normAfter);
    // Explicit parenthetical qualifier ("(Canada)", "(Autriche)", "(Californie)").
    const isParenthetical = /\(\s*$/.test(normBefore) && /^\s*\)/.test(normAfter);
    // Explicit locative preposition ("en Turquie", "au Canada", "à Cuba", "dans le Cachemire",
    // "dans le nord-ouest du Pakistan", "bande de Gaza", "canton du Valais", "province de Mendoza",
    // "incendie de Crans-Montana", "port de La Havane").
    const isLocative = /(?:^|[\s,(:\-–—])(?:en|au|aux|a|dans\s+(?:le|la|les|l'))\s+(?:(?:nord|sud|est|ouest|centre)(?:-(?:est|ouest))?\s+(?:de\s+la\s+|de\s+l'|du\s+|des\s+|de\s+|d'))?(?:(?:le|la|les)\s+|l')?$/.test(normBefore)
      || /(?:^|[\s,(:\-–—])(?:(?:nord|sud|est|ouest|centre)(?:-(?:est|ouest))?|canton|province|bande|port|incendie|drame|explosion|accident|avalanche|flammes)\s+(?:de\s+la\s+|de\s+l'|du\s+|des\s+|de\s+|d')$/.test(normBefore)
      || key === 'bande de gaza';
    // Event subject ("La Californie passe...", "Kiev déplore...", "Les États-Unis et Israël frappent l'Iran").
    const isSubject = /(?:^|[:.!?;]\s+)(?:(?:le|la|les)\s+|l')?$/.test(normBefore)
      && /^(?:\s+et\s+(?:(?:le|la|les)\s+|l')?[\p{L}'-]+)?\s+(?:passe(?:nt)?|frappe(?:nt)?|touchee?s?|frappee?s?|balayee?s?|menacee?s?|deplore(?:nt)?|riposte(?:nt)?|subit|subissent|affronte(?:nt)?|en\s+alerte)\b/u.test(normAfter);
    if (isHeading || isParenthetical || isLocative || isSubject) {
      return { countryCode: code, label: m[1], isHeading };
    }
  }
  return undefined;
}

const AREA_RESPONDER_OR_NON_SITE_RE = new RegExp(
  `\\b(?:[Rr]enforts|[Pp]ompiers|[Ss]apeurs-pompiers|[Ss]ecours|[Pp]oliciers|[Gg]endarmes|[Mm]ilitaires|[Éé]quipes)\\s+(?:venus|venue?s?|envoy[ée]e?s?|d[ée]p[êe]ch[ée]e?s?|en\\s+provenance)\\s+(?:de\\s+(?:la\\s+|l['’])?|du\\s+|des\\s+|d['’])${PLACE_NP}|` +
  `\\b(?:[Ss]ignal[ée]e?s?|[Aa]lert[ée]e?s?)\\s+par\\s+les\\s+(?:secours|pompiers|gendarmes|policiers)\\s+(?:en|dans\\s+(?:le|la|les|l['’]))\\s*${PLACE_NP}|` +
  `\\b(?:[Oo]riginaires?|[Nn][ée]e?s?${BIRTH_DATE_OPT}|[Rr][ée]sidant|[Dd]omicili[ée]e?s?|[Dd]emeurant|[Hh]abitant|[Vv]ivant|[Qq]ui\\s+(?:r[ée]side(?:nt)?|habite(?:nt)?|vit|vivent))\\s+(?:(?:en|dans\\s+(?:le|la|les|l['’])|de\\s+(?:la\\s+|l['’])?|du\\s+|des\\s+)\\s*|d['’])${PLACE_NP}|` +
  `\\b(?:[Ss]ous|[Tt]ravers[ée]e?\\s+de|[Cc][ôo]tes?\\s+de|[Dd][ée]troit\\s+de)\\s+la\\s+Manche\\b|\\bPorte\\s+d['’]Alsace\\b`,
  'gu',
);
const AREA_ALERT_CONTEXT_RE = /\b(?:vigilance|alerte|tempete|pluie|vent|neige|inondation|crues?|verglas|orages?|avalanches?|vagues-submersion)\b/;
const AREA_QUALIFYING_COMMUNE_RE = /(?:^|[\s,:.;!?])(?:a|au|aux)\s+((?:(?:le|la|les)\s+|l')?[a-z][a-z'-]*(?:\s+[a-z][a-z'-]*){0,2})(?:,\s*|\s+)(?:en|dans\s+(?:le|la|les|l'))\s*$/;
// Departments whose name also exists as a foreign sub-national area or directional region
// (Canton du Jura, Vienna, Ardennes belges, northern region of a foreign country).
const CROSS_BORDER_AREA_KEYS = new Set(['jura', 'vienne', 'ardennes', 'nord']);
// Departments sharing their name with a major river or sea ("plonge dans la Loire", "bateau dans la Manche").
const WATER_BODY_AREA_KEYS = new Set([
  'manche', 'loire', 'seine', 'rhone', 'garonne', 'marne', 'oise', 'somme', 'saone', 'allier', 'cher',
  'indre', 'vienne', 'charente', 'dordogne', 'lot', 'tarn', 'aude', 'herault', 'var', 'isere', 'drome',
  'ain', 'doubs', 'meuse', 'moselle', 'sarthe', 'mayenne', 'orne', 'eure', 'yonne', 'nievre', 'aube',
  'aisne', 'creuse', 'correze', 'aveyron', 'gers', 'ariege',
]);
const WATER_ENTRY_BEFORE_RE =
  /\b(?:plonge(?:e|nt|r)?|tombe(?:e|s|nt|r)?|chute(?:nt|r)?|fin(?:it|issent)|coule(?:nt|r)?|sombre(?:nt|r)?|echoue(?:e|s|r)?|derive(?:nt|r)?|repeche(?:e|s|r)?|noye(?:e|s|r)?|flotte(?:nt|r)?|navigue(?:nt|r)?|s'enfonce(?:nt|r)?)\s+dans\s+(?:la|le|l')\s*$/;
const MARITIME_MANCHE_CONTEXT_RE =
  /\b(?:bateau|navire|ferry|cargo|chalutier|voilier|embarcation|paquebot|peniche|migrants?|en\s+mer|au\s+large|naufrage|sauvetage\s+en\s+mer|cross|marins?|pecheurs?)\b/;
const EXPLICIT_MANCHE_DEPT_RE = /\b(?:departement|prefet|prefete|prefecture)\s+de\s+la\s+manche\b|\ben\s+manche\b|\bnormandie\b/;
const FOREIGN_ADJECTIVE_AFTER_RE =
  /^\s+(?:suisses?|belges?|allemand(?:e|es|s)?|italien(?:ne|nes|s)?|espagnol(?:e|es|s)?|luxembourgeois(?:e|es)?|britanniques?|anglais(?:e|es)?|americain(?:e|es|s)?|canadien(?:ne|nes|s)?|autrichien(?:ne|nes|s)?)\b/;

function isConflictingCommuneDepartment(normBefore, area) {
  const m = normBefore.match(AREA_QUALIFYING_COMMUNE_RE);
  if (!m) return false;
  const communeKey = m[1].trim();
  const choices = index.get(communeKey);
  if (!choices) return false;
  return !choices.some(c => normalizeKey(c.department) === area.key || normalizeKey(c.region) === area.key);
}

// Resolve explicit French department or administrative region mentions to `region`-precision
// areas. Returns `{ areas, tooBroad }` when French areas are detected (`tooBroad: true` when
// >3 areas are named so callers do not narrow a broad headline from the summary), or `null`.
export function frenchAreaLocation(text, fullEvidence = text) {
  if (!text) return null;
  const foreignInFullEvidence = Boolean(frenchForeignCountry(fullEvidence));
  const normFullEvidence = normalize(fullEvidence);
  const cleaned = stripNearbyCities(text).replace(AREA_RESPONDER_OR_NON_SITE_RE, ' ');
  const normCleaned = normalize(cleaned);
  const hasAlertContext = AREA_ALERT_CONTEXT_RE.test(normCleaned);
  const found = [];
  const seenKeys = new Set();
  let prevEnd = -1;

  for (const m of cleaned.matchAll(AREA_NAME_RE)) {
    const rawKey = normalizeKey(m[1]);
    const key = rawKey === 'reunion' ? 'la reunion' : rawKey;
    const area = areaByKey.get(key);
    if (!area) continue;
    const rawBefore = cleaned.slice(0, m.index);
    const normBefore = normalize(rawBefore);
    const rawAfter = cleaned.slice(m.index + m[0].length);
    const normAfter = normalize(rawAfter);

    if (FOREIGN_ADJECTIVE_AFTER_RE.test(normAfter)) continue;
    if (foreignInFullEvidence && CROSS_BORDER_AREA_KEYS.has(area.key)) {
      const hasDomesticNordDisambiguation = area.key === 'nord' && (
        /\b(?:departement|prefet|prefete|prefecture)\s+du\s*$/.test(normBefore) ||
        /\b(?:en\s+france|hauts-de-france)\b/.test(normFullEvidence)
      );
      if (!hasDomesticNordDisambiguation) continue;
    }
    if (WATER_BODY_AREA_KEYS.has(area.key) && WATER_ENTRY_BEFORE_RE.test(normBefore)) continue;
    if (area.key === 'manche' && MARITIME_MANCHE_CONTEXT_RE.test(normCleaned) && !EXPLICIT_MANCHE_DEPT_RE.test(normFullEvidence)) continue;
    if (/\b(?:canton|province|comte|etat|royaume|duche)\s+(?:du|de\s+la|des|de|d')\s*$/.test(normBefore)) continue;
    if (area.key === 'nord' && /^(?:\s+(?:de\s+(?:la|l'|le)|du|des|d')|-(?:est|ouest))\b/.test(normAfter)) continue;
    if (area.key === 'vienne' && /(?:^|[.:!?]\s+|\s)(?:a|au)\s+$/.test(normBefore)) continue;
    if (isConflictingCommuneDepartment(normBefore, area)) continue;

    const isLeadingHeading = area.key !== 'vienne'
      && /^\s*(?:(?:direct|meteo|video|en\s+images|alerte|intemperies|transports|faits\s+divers)\s*[.:–—-]\s*)?(?:(?:le|la|les)\s+|l')?$/.test(normBefore)
      && /^\s*[.:]/.test(normAfter);
    const isIslandLocative = (area.key === 'la reunion' || area.key === 'mayotte')
      && /(?:^|[\s,(:\-–—])a\s+(?:la\s+)?$/.test(normBefore);
    const isLocative = isIslandLocative
      || /(?:^|[\s,(:\-–—])(?:en|dans\s+(?:le|la|les|l'))\s*(?:(?:nord|sud|est|ouest|centre)(?:-(?:est|ouest))?\s+(?:de\s+la\s+|de\s+l'|du\s+|des\s+|de\s+|d'))?(?:(?:le|la|les)\s+|l')?$/.test(normBefore)
      || (hasAlertContext && /(?:^|[\s,(:\-–—])pour\s+(?:(?:le|la|les)\s+|l')$/.test(normBefore))
      || /\b(?:routes|departement|prefet|prefete|prefecture|stations?|massif)\s+(?:de\s+la\s+|de\s+l'|du\s+|des\s+|de\s+|d')$/.test(normBefore);
    const hasAlertSubjectArticle = /(?:^|[\s,:(\-–—])(?:(?:le|la|les)\s+|l')$/.test(normBefore)
      || (/^(?:le|la|les)\s+/.test(rawKey) && /(?:^|[\s,:(\-–—])$/.test(normBefore));
    const isAlertSubject = hasAlertSubjectArticle
      && /^(?:(?:,\s*|\s+et\s+)(?:(?:le|la|les)\s+|l')?[a-z'-]+(?:\s+(?!et\b|en\b|place|passe|touche|frappe|balaye|sous\b|prive|desormais\b|toujours\b|encore\b|de\s+nouveau\b)[a-z'-]+){0,2}){0,8}\s+(?:(?:desormais|toujours|encore|de\s+nouveau)\s+)?(?:placee?s?\s+en\s+vigilance|en\s+vigilance|passe(?:nt)?\s+en\s+vigilance|en\s+alerte|touchee?s?|frappee?s?|balayee?s?|sous\s+les\s+eaux|privee?s?\s+(?:d'electricite|de\s+courant))\b/.test(normAfter);
    const isEventObject = /\b(?:balaie(?:nt)?|frappe(?:nt)?|touche(?:nt)?|traverse(?:nt)?|balayee?s?\s+par)\s+(?:(?:le|la|les)\s+|l')$/.test(normBefore);
    const isCoordinated = prevEnd >= 0
      && /^\s*(?:et|,)\s*(?:(?:en|dans)\s+)?(?:(?:le|la|les)\s+|l')?$/i.test(normalize(cleaned.slice(prevEnd, m.index)));

    if (!isLeadingHeading && !isLocative && !isAlertSubject && !isEventObject && !isCoordinated) continue;
    // Do not collapse a broader region when a child department is only cited as an example
    // ("en Nouvelle-Aquitaine, notamment en Gironde").
    if (area.kind === 'department'
      && /\b(?:notamment|surtout|en\s+particulier|principalement|specialement|dont)\s+(?:en|dans\s+(?:le|la|les|l'))\s*$/.test(normBefore)
      && found.some(prev => prev.kind === 'region' && prev.containsDepartments.has(area.key))) {
      prevEnd = m.index + m[0].length;
      continue;
    }
    prevEnd = m.index + m[0].length;
    if (seenKeys.has(area.key)) continue;
    seenKeys.add(area.key);
    found.push(area);
  }

  if (found.length === 0) return null;
  // Drop a parent region only when one of its actual child departments was explicitly matched.
  const deptKeys = new Set(found.filter(a => a.kind === 'department').map(a => a.key));
  const filtered = deptKeys.size > 0
    ? found.filter(a => a.kind === 'department' || ![...a.containsDepartments].some(dk => deptKeys.has(dk)))
    : found;
  if (filtered.length === 0) return null;
  if (filtered.length > 3) return { areas: [], tooBroad: true };
  return {
    tooBroad: false,
    areas: filtered.map(area => ({
      precision: 'region',
      label: area.label,
      countryCode: 'FR',
      coordinates: area.coordinates,
      adminCodes: {
        countryCode: 'FR',
        admin1: area.region,
        ...(area.department ? { admin2: area.department } : {}),
      },
      uncertaintyRadiusKm: area.uncertaintyRadiusKm,
      provenance: 'gazetteer_disambiguated',
      approximate: true,
      eligibleForPreciseMapQuery: false,
    })),
  };
}
