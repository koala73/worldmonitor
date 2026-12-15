// Only the offline producer loads commune data. No API request or client bundle needs it.
import departments from './france-communes.json' with { type: 'json' };

const normalize = text => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/’/g, "'").toLowerCase();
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
    // A prison name can include the regional hub as well as its actual commune.
    .replace(/\b(?:prison|centre pénitentiaire) de Lille-Annœullin/giu, 'prison d’Annœullin');
}

export function frenchLocality(text) {
  const context = ' ' + normalize(text).replace(/[^a-z'-]+/g, ' ') + ' ';
  // French-language articles can describe foreign events in namesake cities.
  if (/\b(?:en allemagne|en belgique|en suisse|au canada|aux etats-unis|en espagne|en italie|en chine|en colombie|au royaume-uni)\b/.test(context)) return undefined;
  const matches = new Map();
  for (const match of text.matchAll(PLACE)) {
    const prefix = text.slice(0, match.index);
    if (/(?:\b(?:pas|ni|non|contrairement|jusqu|de retour|envoyes?)|qu['’])$/iu.test(prefix)) continue;
    const name = match[1];
    const after = text.slice(match.index + match[0].length);
    if (!match[0].slice(0, -name.length).trim().match(/(?:à|de|d['’])$/iu) && !/^\s*[.:]/.test(after)) continue;
    const choices = index.get(normalize(name));
    if (!choices) continue;
    const qualified = choices.filter(c => context.includes(' ' + normalize(c.department) + ' '));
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
