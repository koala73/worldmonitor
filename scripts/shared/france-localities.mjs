// Only the offline producer loads commune data. No API request or client bundle needs it.
import centroids from '../data/country-centroids.json' with { type: 'json' };
import departments from './france-communes.json' with { type: 'json' };

const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase().replace(/œ/g, 'oe').replace(/æ/g, 'ae');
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
const domestic = new Set(['FR', 'GP', 'MQ', 'GF', 'RE', 'YT']);
const foreignNames = Object.keys(centroids).filter(code => !domestic.has(code))
  .map(code => normalize(regionNames.of(code)).replace(/[^a-z'-]+/g, ' ').trim());
// Local desks also qualify namesakes with a parenthetical country or region.
const foreignPlaces = [...foreignNames, 'belarus', 'quebec', 'ontario', 'californie', 'texas', 'floride', 'louisiane', 'valais', 'new jersey'];
const foreignContext = new RegExp('(?:\\b(?:en|au|aux|du|des|de|de la|dans le|dans la) |\\(\\s*|^|,\\s+)(?:' + foreignPlaces.join('|') + ')(?=$|[\\s),.:;])');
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
  `(?<!\\p{L})(?:(?:[Éé]vacué|[Hh]éliporté)e?s?(?: ${TRANSFER_MODIFIER}){0,2} (?:vers (?:${HOSPITAL_PHRASE})?|(?:à|au|aux) ${HOSPITAL_PHRASE})|(?:[Tt]ransporté|[Tt]ransféré|[Hh]ospitalisé|[Oo]péré|[Ss]oigné|[Aa]dmis)e?s?(?: ${TRANSFER_MODIFIER}){0,2} (?:(?:à|au|aux|vers) ${HOSPITAL_PHRASE}|(?:à|au|aux|vers) ))${ROUTE_ENDPOINT}`,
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
