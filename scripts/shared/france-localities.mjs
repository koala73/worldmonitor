// Only the offline producer loads commune data. No API request or client bundle needs it.
import centroids from '../data/country-centroids.json' with { type: 'json' };
import departments from './france-communes.json' with { type: 'json' };

const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase();
// These French names also denote prominent foreign cities. Require evidence
// of the French department even if there is just one domestic match.
const internationalNames = new Set([
  'brest', 'cologne', 'durban', 'fribourg', 'joinville', 'lagos', 'laval', 'montreal',
  'pointe-noire', 'sion', 'surat', 'trois-rivieres', 'valence', 'venise', 'vienne',
]);
const regionNames = new Intl.DisplayNames(['fr'], { type: 'region' });
const domestic = new Set(['FR', 'GP', 'MQ', 'GF', 'RE', 'YT']);
const foreignNames = Object.keys(centroids).filter(code => !domestic.has(code))
  .map(code => normalize(regionNames.of(code)).replace(/[^a-z'-]+/g, ' ').trim());
// Local desks also qualify namesakes with a parenthetical country or region.
const foreignPlaces = [...foreignNames, 'belarus', 'quebec', 'ontario', 'californie', 'texas', 'floride', 'louisiane', 'valais', 'new jersey'];
const foreignContext = new RegExp('(?:\\b(?:en|au|aux|du|des|de|de la|dans le|dans la) |\\(\\s*|^|,\\s+)(?:' + foreignPlaces.join('|') + ')(?=$|[\\s),.:;])');
const departmentNames = new Set(departments.map(d => d.name.toLowerCase()));
const index = new Map();
for (const { name, region, communes } of departments) {
  for (const [inseeCode, label, latitude, longitude, uncertaintyRadiusKm] of communes) {
    const key = normalize(label);
    const choices = index.get(key) ?? [];
    choices.push({ label, latitude, longitude, uncertaintyRadiusKm, inseeCode, department: name, region });
    index.set(key, choices);
  }
}

// Require an event-location construction or a local news heading. Bare dictionary
// matching would turn common words (Orange, Sens, Tours) into false positives.
const PLACE = /(?:^|[.:!?]\s+|\b(?:[Pp]ort|[Tt]unnel|[Cc]ommune|[Vv]ille|[Pp]rison|[Cc]oll[eè]ge|[Ll]ycée|[Ss]urveillante?(?: pénitentiaire)?|[Mm]aison d[’\x27]arrêt|[Cc]entre-ville|[Cc]entre commercial) (?:de |d['’])|(?:^|\s)[àÀ] )((?:[Ll]es? |[Ll]a |[Ll]['’])?\p{Lu}[\p{L}’'-]{2,})(?=$|[\s.,;:!?()«»])/gu;
const NEARBY = /(?<!\p{L})(?:[Mm]étropole|[Pp]arquet|[Pp]rès|[Aa]u (?:sud|nord|sud-est|sud-ouest|nord-est|nord-ouest)|[Àà] l['’](?:est|ouest)) de \p{Lu}[\p{L}’'-]*/gu;

export function stripNearbyCities(text) {
  return text.replace(NEARBY, ' ')
    // A relative's place of refuge is not evidence of the incident site.
    .replace(/\b(?:sa famille|ses enfants|sa femme|sa fille|son fils|ses proches) (?:est |sont )?à l['’]abri (?:en|à) \p{Lu}[\p{L}’'-]*/gu, ' ')
    // The cities expanding a line acronym describe its route, not a derailment site.
    .replace(/\bligne [A-Z]{2,8} \(\p{Lu}[\p{L}'’]+(?:[-–]\p{Lu}[\p{L}'’]+){2,}\)/gu, 'ligne')
    // A prison name can include the regional hub as well as its actual commune.
    .replace(/\b(?:prison|centre pénitentiaire) de Lille-Annœullin/giu, 'prison d’Annœullin');
}

export function frenchLocality(text, fullEvidence = text) {
  // French-language articles can describe foreign events in namesake cities.
  if (foreignContext.test(normalize(fullEvidence))) return undefined;
  const matches = new Map();
  for (const match of text.matchAll(PLACE)) {
    const prefix = text.slice(0, match.index);
    if (/(?:\b(?:pas|ni|non|contrairement|jusqu|de retour|envoyes?)|qu['’])$/iu.test(prefix)) continue;
    const name = match[1];
    const after = text.slice(match.index + match[0].length);
    const isHeading = !/(?:à|de|d['’])$/iu.test(match[0].slice(0, -name.length).trim());
    if (isHeading && (!/^\s*[.:]/.test(after) || departmentNames.has(name.toLowerCase()))) continue;
    // Do not treat the first word of a longer place (Port Said) as a commune.
    if (/^\s+\p{Lu}/u.test(after)) continue;
    const key = normalize(name);
    const choices = index.get(key);
    if (!choices) continue;
    // Accept a local desk heading or a qualifier immediately after the place.
    // A department mentioned elsewhere may refer to a different event.
    const heading = normalize(prefix).split(/[.!?;]/).at(-1).split(':');
    const suffix = normalize(after).trimStart();
    // A canton or province is not a French department qualifier. Do not
    // fall back to a unique commune when that context cannot be verified.
    if (/^,?\s*(?:dans (?:le |la ))?(?:canton|province) (?:du |des |de |d')/.test(suffix)) continue;
    const parenthetical = suffix.match(/^\(([^)]*)\)/u)?.[1]?.trim();
    const qualifier = suffix.match(/^(?:,\s*)?(?:en |dans (?:le |la |les |l'))([a-z'-]+(?: [a-z'-]+)*)/u)?.[1];
    const qualified = choices.filter(c => {
      const department = normalize(c.department);
      if (parenthetical !== undefined) {
        const code = c.inseeCode.slice(0, c.inseeCode.startsWith('97') ? 3 : 2);
        return parenthetical === department || parenthetical === code.toLowerCase() || parenthetical === normalize(c.region);
      }
      return qualifier === department || qualifier?.startsWith(department + ' ') ||
        (heading.length === 2 && heading[0].trim() === department);
    });
    if ((parenthetical !== undefined || internationalNames.has(key)) && qualified.length !== 1) continue;
    const selected = qualified.length === 1 ? qualified[0] : choices.length === 1 ? choices[0] : null;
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
