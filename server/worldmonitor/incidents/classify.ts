import { hasHistoricalMarker } from '../news/v1/_classifier';
import {
  WIRE_FAMILIES,
  publisherFamilyFor,
  publisherFamilyForDomain,
} from '../../../shared/publisher-families.js';
import { detectSyndication } from '../../../shared/syndication.js';
import { wireAwareFamilyFor } from '../../../shared/wire-reprints.js';
import {
  asPublisherFamilyId,
  asReportId,
  type ClassifiedReport,
  type ClosureArea,
  type CorroborationSummary,
  type DisruptedService,
  type EvacuationStatus,
  type InclusionDecision,
  type IncidentClass,
  type IncidentConfidence,
  type IncidentSeverity,
  type ObservableImpact,
  type PublisherFamilyId,
  type RawIncidentReport,
  type ReportKind,
  type SourceAuthority,
} from './schema';

const WIRE_FAMILY_SET = new Set<string>(WIRE_FAMILIES);

const OFFICIAL_SOURCE_PATTERNS: readonly RegExp[] = [
  /\bprefecture\b/,
  /\bmeteo[-\s]?france\b/,
  /\bvigicrues\b/,
  /\bpolice nationale\b/,
  /\bgendarmerie\b/,
  /\bsecurite civile\b/,
  /\bministere de l[' ]?interieur\b/,
  /\bministere de la sante\b/,
  /\bsncf reseau\b/,
  /\benedis\b/,
  /\brte france\b/,
  /\beuropol\b/,
  /\bcivil protection\b/,
  /\bemergency management\b/,
  /\bpublic safety authority\b/,
  /\binterior ministry\b/,
  /\bhealth ministry\b/,
  /\bfire department\b/,
  /\bsapeurs[-\s]?pompiers\b/,
];

const FRENCH_HISTORICAL_RE =
  /\b(?:il y a \d+\s+(?:ans?|decennies?|mois)|anniversaire|commemoration|commemor(?:e|er|ant|ee?s?)|retour sur|archives?|en memoire de|il y a (?:dix|vingt|trente|quarante|cinquante) ans)\b/;

const FRENCH_MONTH = /(?:janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)/;
const FRENCH_MONTH_NAMES = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'] as const;
const FRENCH_FULL_DATE_RE = new RegExp(String.raw`\b\d{1,2}\s+${FRENCH_MONTH.source}\s+((?:19|20)\d{2})\b`);
const FRENCH_TRIAL_MONTH_RE = new RegExp(
  String.raw`\b(?:ser(?:a|ont) jugee?s? (?:en ${FRENCH_MONTH.source}|le (?:\d{1,2}|1er) ${FRENCH_MONTH.source}(?: (?:prochain|20\d{2}))?)|bientot jugee?s?|va comparaitre|doit comparaitre|comparait(?:ra|ront)? (?:devant|au tribunal|en correctionnelle)|confrontee?s? a ses manquements au tribunal|les grands proces(?: et (?:les )?decisions de justice)? attendue?s? en 20\d{2})\b`,
);
const FRENCH_COURTHOUSE_EMERGENCY_RE =
  /(?<!\bpour\s+(?:un|une|des|la|le|l'|son|sa|ses)\s+(?:fausse\s+)?)\b(?:evacuee?s?|evacuation|alerte a la bombe|colis suspect|(?:ouvre|ouvrent|ouvert) le feu|fusillade|coups? de feu|coups? de couteau|poignardee?s?|incendie)\b[^.!?;:]{0,45}\b(?:au|du|dans le|devant le) (?:tribunal|palais de justice)\b|\b(?:tribunal|palais de justice)(?:\s+(?:judiciaire|correctionnel|administratif|de commerce|de grande instance))?(?:\s+(?:de|du|des|d')\s*(?:(?:la|le|les)\s+)?[a-z'-]+){0,2}\s+(?:(?:est|a ete|en cours d')\s*)?(?:evacuee?s?|evacuation|en flammes|en feu|sous alerte(?: a la bombe)?|visee? par|frappee? par|touchee? par)\b/;
const FRENCH_MONTHS_AFTER_RE =
  /\b(?:deux|trois|quatre|cinq|six|sept|huit|neuf|dix|douze|[2-9]|\d{2,})\s+mois(?:\s+a la rue)?\s+apres\b/;
const FRENCH_NEW_INCIDENT_AFTER_PAST_RE =
  /\b(?:nouve(?:au|lle)|autre|deuxieme|seconde?)\s+(?:incendie|feu|fusillade|attaque|agression|explosion|accident|evacuation|braquage|alerte)\b/;
const FRENCH_ONGOING_EMERGENCY_NOUN =
  /\b(?:fuite de gaz|fuite chimique|evacuation|evacuee?s?|alerte a la bombe|colis suspect|effondrement|incendie|en flammes|fusillade|coups? de feu|explosion|panne|coupure d[' ]?electricite|coupure de courant)\b/;
const FRENCH_EMERGENCY_SITE = String.raw`(?: (?:(?:a|au|aux|en|dans|du|des) |(?:de |d'))(?:(?:un|une|le|la|les|l') ?)?[a-z][a-z'-]*){0,2}`;
// Editorial quizzes, opinion columns, cartoons, daily faits-divers roundups, reader callouts,
// and theater tribute reviews are not live incidents.
const FRENCH_NON_INCIDENT_TITLE_RE =
  /(?:^\s*(?:quiz\b|edito\s*[.:-]|le dessin de\b)|\bavez-vous bien suivi l'(?:actualite|annee)\b|\bracontez-nous\b|\b(?:un )?spectacle rend hommage\b|\bles faits divers (?:du (?:\d{1,2}|1er)\b|de ce [a-z]+|de cette [a-z]+|de la semaine\b|du week-end\b))/;
const FRENCH_TESTIMONY_OR_APPEAL_TITLE_RE = /(?:^\s*temoignage\s*[.:-]|\b(?:un )?appel aux dons\b)/;
const FRENCH_ADVICE_OR_ENTERTAINMENT_TITLE_RE =
  /(?:\bcomment proteger (?:son|sa|ses|votre|vos)\b|\bvoici (?:\w+ )?conseils (?:a appliquer|pour)\b|\b(?:concept de soirees?|podcasts? dans la vraie vie|soirees? (?:podcast|murder party))\b)/;
// Cinema/box-office recaps are excluded only when the headline contains no live emergency
// outside a film-plot description ("un blockbuster sur une prise d'otage").
const FRENCH_CINEMA_RECAP_RE = /(?:^(?:cinema|box-office)\s*:|\b(?:blockbuster|box-office)\b)/;
const FRENCH_FILM_PLOT_RE =
  /\b(?:film|blockbuster|documentaire|serie|thriller|polar|drame|biopic) (?:sur|consacre a|racontant|inspire d[e']|autour d[e']) (?:un |une |des |le |la |l'|les )(?:(?!(?:finit|tourne|vire|eclate|declenche|interrompue?|perturbee?|provoque|cause|fait|laisse|mene|en|a|au|aux|dans|pendant|lors|sous|apres|par|avec|pour|face|suite|malgre|de|du|des|d')\b)[a-z'-]+ ){0,2}(?:alerte a la bombe|colis suspect|fusillade|coups? de feu|attaque(?: au couteau)?|coups? de couteau|attentat|braquage|prise d'otage|explosion|effondrement|fuite de gaz|fuite chimique|incendie|evacuation|agression)\b/g;
const FRENCH_LIVE_EMERGENCY_TITLE_RE =
  /\b(?:alerte a la bombe|colis suspect|fusillade|coups? de feu|(?:ouvre|ouvrent|ouvert) le feu|attaque(?: au couteau)?|coups? de couteau|a l'arme blanche|attentat|braquage|prise d'otage|explosion|effondrement|fuite de gaz|fuite chimique|incendie|evacuation|evacuee?s?|blesses?|morts?|tuee?s?|poignardee?s?|agressee?s?)\b/;
// Memorials and tributes are excluded unless a live emergency targets or interrupts the tribute itself.
const FRENCH_TRIBUTE_RE = /(?:^\s*un hommage(?: rendu)?\b|\bceremonie d'hommage\b)/;
const FRENCH_TRIBUTE_EMERGENCY_RE =
  /\b(?:interrompue? par|perturbee? par|eclate|vise(?:nt|e)?|frappe(?:nt|e)?)\b|\b(?:alerte a la bombe|colis suspect|fuite de gaz|fuite chimique|effondrement|evacuation|evacuee?s?|en flammes|hospitalisee?s?)\b|\b(?:fusillade|coups? de feu|(?:ouvre|ouvrent|ouvert) le feu|attaque(?: au couteau)?|coups? de couteau|a l'arme blanche|attentat|braquage|prise d'otage|explosion|incendie)\b.{0,30}\b(?:lors d'|au cours d'|pendant |en marge d'|a (?:la |l')?)(?:une |la )?(?:ceremonie d')?hommage\b/;
// Foreign armed-conflict and military-operation dispatches belong to geopolitical conflict feeds,
// not civil public-safety incident reporting.
const FRENCH_ARMED_CONFLICT_TITLE_RE =
  /(?:^\s*guerre (?:en ukraine|au moyen-orient|a gaza|dans la bande de gaza|au liban|au soudan|en syrie|en iran|en israel|entre )\b|\b(?:(?<!pour (?:un|le) )cessez-le-feu|frappes? (?:aeriennes?|israeliennes?|russes?|iraniennes?|de drones?)|bombardements? (?:de l'armee|aeriens?|russes?|israeliens?)|(?:les etats-unis|israel|la russie|l'iran) (?:et (?:israel|les etats-unis) )?frappe(?:nt)?\b|\d+\s+combattants? (?:ont ete )?tues?|combattants? tues? (?:par|d'apres) l'armee)\b)/;
const FRENCH_DOMESTIC_CIVIL_EMERGENCY_RE =
  /\b(?:manifestations?|rassemblements?|corteges?|blocages?|greves?|heurts|affrontements|alerte a la bombe|colis suspect)\b/;

const RECENT_TIME_RE = /\b(?:ce matin|ce soir|cet apres-midi|cette nuit|la nuit derniere|hier|aujourd'hui|en cours)\b/;
const EVENT_NOUN_RE = /\b(?:attaque(?: au couteau)?|agression|attentat|fusillade|coups? de feu|incendie|accident|explosion|braquage)\b/;
const EVENT_ACTION_RE =
  /\b(?:(?:ouvre|ouvrent|(?:a|ont) ouvert) le feu|(?:tire|tirent|(?:a|ont) tire) (?:des coups de feu|au fusil|sur [a-z'-]+)|(?:poignarde|a poignarde|ont poignarde) (?:un|une|des|le|la|les) [a-z'-]+)\b/;
// Allow a place with an optional article, without skipping an announcement clause.
const PLACE_RE = /(?:(?:le|la|les) )?[a-z][a-z'-]*/;
const EVENT_PLACE = `(?: (?:a|au|aux|en) ${PLACE_RE.source})?`;
const RECENT_EVENT_RE = new RegExp(
  `(?:${EVENT_NOUN_RE.source}|${EVENT_ACTION_RE.source})${EVENT_PLACE} (?:de |d'|survenue?s? |commis(?:es?)? )?${RECENT_TIME_RE.source}|` +
  `${RECENT_TIME_RE.source}(?: matin| soir)?${EVENT_PLACE},? (?:(?:une? |des |l')?${EVENT_NOUN_RE.source}|(?:[a-z'-]+ ){0,2}${EVENT_ACTION_RE.source})`,
);
const FRENCH_ONGOING_EMERGENCY_RE = new RegExp(
  `${FRENCH_ONGOING_EMERGENCY_NOUN.source}${FRENCH_EMERGENCY_SITE} (?:de |d'|(?:(?:est |a ete |sont |ont ete )?(?:survenue?s?|detectee?s?|signalee?s?|declaree?s?|declenchee?s?|constatee?s?|ordonnee?s?)|a eclate|se declare|se poursuit) )?${RECENT_TIME_RE.source}|` +
  `${RECENT_TIME_RE.source}(?: matin| soir)?${EVENT_PLACE},? (?:(?:un|une|des|le|la|l') )?${FRENCH_ONGOING_EMERGENCY_NOUN.source}`,
);
const FRENCH_OUTAGE_RE = /\b(?:panne|privee?s? (?:de courant|d'electricite)|sans (?:electricite|courant))\b/;
const SERVICE_CLOSURE_RE = new RegExp(
  /\b(?:ecoles?|lycees?|colleges?|hopital|hopitaux|gares?|routes?|mairies?|tribunaux|tribunal)/.source +
  `(?: (?:de |du |des |d')${PLACE_RE.source})? ` +
  /(?:(?:est|sont|reste|restent) (?:fermee?s?|inaccessibles?)|(?:a|ont) ferme(?: (?:ses|leurs) portes)?|ferme(?:nt)? (?:ses|leurs) portes)\b/.source,
);

function isFrenchTrialFollowup(title: string): boolean {
  // On either side of the trial date, a time may refer only to the announcement.
  return FRENCH_TRIAL_MONTH_RE.test(title) &&
    !RECENT_EVENT_RE.test(title) &&
    !FRENCH_ONGOING_EMERGENCY_RE.test(title) &&
    !FRENCH_COURTHOUSE_EMERGENCY_RE.test(title);
}

function isFrenchMultiMonthRetrospective(title: string): boolean {
  return FRENCH_MONTHS_AFTER_RE.test(title) &&
    !RECENT_EVENT_RE.test(title) &&
    !FRENCH_ONGOING_EMERGENCY_RE.test(title) &&
    !FRENCH_NEW_INCIDENT_AFTER_PAST_RE.test(title);
}

const FRENCH_MONTH_YEAR_RE = new RegExp(
  String.raw`\b(?:(?:du|entre le)\s+(\d{1,2}|1er)\s+(?:au|et le|et)\s+(?:\d{1,2}|1er)\s+|(\d{1,2}|1er)\s+)?(${FRENCH_MONTH.source})(?:\s+(20\d{2}))?\b`,
  'g',
);
const FRENCH_MAINTENANCE_ACTIVE_RE =
  /\b(?:incendie|effondrement|eboulement|deraillement|accident|collision|inondation|tempete|greve|alerte|vigilance|evacuation|evacuee?s?|fuite|panne|coupure|en cours|ce matin|ce soir|cet apres-midi|cette nuit|aujourd'hui|hier|demain|cette semaine|ce week-end|la semaine prochaine|(?:des|a partir d[e'])\s*(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|ce (?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|mois))|interrompt(?:\s+deja)?|interrompue?s? depuis|fermee?s? depuis|coupee?s? depuis|bloquee?s? depuis|perturbee?s?)\b/;
const FRENCH_END_BOUND_PREFIX_RE =
  /\bjusqu[' ]?(?:a|au|en)\s+(?:(?:la )?fin\s+(?:de\s+|du\s+mois\s+d[e']\s*)?|le\s+(?:mois\s+d[e']\s*)?|mois\s+d[e']\s*)?$/;

// Exclude scheduled maintenance announcements whose earliest explicit start window is >30 days away.
function isFarFutureFrenchMaintenance(normText: string, nowMs: number, hasHuman: boolean): boolean {
  if (hasHuman) return false;
  if (!/\btravaux\b/.test(normText)) return false;
  if (!/\b(?:sera|seront|annonce l'interruption|interruption prevue|fermeture prevue)\b/.test(normText)) return false;
  if (FRENCH_MAINTENANCE_ACTIVE_RE.test(normText)) return false;
  if (/\b(?:route|autoroute|ligne|trafic|pont|tunnel|gare)\b.{0,20}\b(?<!sera |seront |etre )(?:coupee?s?|bloquee?s?|fermee?s?|interrompue?s?|suspendue?s?)\b/.test(normText)) {
    return false;
  }
  const nowDate = new Date(nowMs);
  const nowYear = nowDate.getUTCFullYear();
  const nowMonth = nowDate.getUTCMonth();
  const matches = [...normText.matchAll(FRENCH_MONTH_YEAR_RE)];
  if (matches.length === 0 || !matches.some(m => Boolean(m[4]))) return false;
  let earliestMs = Infinity;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    const matchIndex = m.index ?? 0;
    const beforeMatch = normText.slice(Math.max(0, matchIndex - 32), matchIndex);
    if (FRENCH_END_BOUND_PREFIX_RE.test(beforeMatch)) continue;
    const monthIdx = FRENCH_MONTH_NAMES.indexOf(m[3] as typeof FRENCH_MONTH_NAMES[number]);
    if (monthIdx < 0) continue;
    const rawDay = m[1] ?? m[2];
    const day = rawDay ? Number.parseInt(rawDay, 10) || 1 : 1;
    let year: number;
    if (m[4]) {
      year = Number.parseInt(m[4], 10);
    } else {
      // Propagate the year from a paired range ("entre février et mars 2028",
      // "de décembre à janvier 2027" -> December belongs to 2026).
      const next = matches[i + 1];
      const between = next ? normText.slice(matchIndex + m[0].length, next.index ?? 0) : '';
      const nextMonthIdx = next ? FRENCH_MONTH_NAMES.indexOf(next[3] as typeof FRENCH_MONTH_NAMES[number]) : -1;
      if (next?.[4] && /^\s+(?:et|a|au|jusqu[' ]?(?:a|au|en))\s+$/.test(between)) {
        const nextYear = Number.parseInt(next[4], 10);
        year = nextMonthIdx >= 0 && monthIdx > nextMonthIdx ? nextYear - 1 : nextYear;
      } else {
        year = monthIdx < nowMonth ? nowYear + 1 : nowYear;
      }
    }
    const startMs = Date.UTC(year, monthIdx, day);
    if (startMs < earliestMs) earliestMs = startMs;
  }
  return Number.isFinite(earliestMs) && earliestMs - nowMs > 30 * 86_400_000;
}

const BUILDING_DATE_RE = new RegExp(
  String.raw`\b((?:(?:puis|ensuite) (?:(?:(?:il|elle)s? )?(?:a|ont) ete )?|avant d'etre )(?:[a-z]+ment ){0,2})?` +
  String.raw`(?:(?:re)?construit|inaugure|renove|agrandi|bati|erige|ouvert)e?s? ` +
  String.raw`(?:en (?:19|20)\d{2}\b|(?:depuis )?le ${FRENCH_FULL_DATE_RE.source})`, 'g',
);

// Apply these to headlines only. Excerpts often describe a previous event.
const ENGLISH_COURT_FOLLOWUP_RE =
  /\b(?:convicted (?:of|for|in)|sentenced (?:to|for|in)|(?:pleads?|pleaded|pled|found) (?:not )?guilty|acquitted (?:of|in)|on trial for|trial (?:begins|opens|starts) (?:for|in))\b/;

function isEnglishCourtFollowup(title: string): boolean {
  // A trial can be the setting for a new emergency. Keep any court action
  // in the main clause, and ignore only the background trial clause.
  const main = title.split(/\b(?:as|while|during) (?:[a-z-]+ ){0,4}trial\b/, 1)[0]!;
  const headline = /\b(?:evacuates?|evacuated|forces? evacuation|prompts? lockdown|injures?|kills?|shooting|shots fired|opens? fire|fire|explosion|bomb threat|stabbing|attack)\b/.test(main) ? main : title;
  // Require a predicate boundary after passive/past statuses so "shooting
  // injured officer" stays a conviction story, while allowing active verbs
  // ("shoots", "stabs", "attacks") where the prior conviction is background.
  return ENGLISH_COURT_FOLLOWUP_RE.test(headline.replace(
    /\b(?:previously )?convicted (?:of|for) (?:(?!(?:that|who|which|in|for|after|during|and|with|left|sentenced)\b)[a-z-]+ ){1,5}(?=(?:was |is |now )?(?:arrested|detained|wanted|injured|killed|shot)(?:$|[,.!?]| (?:in|during|after|following|at|by|for|on|near|outside|while|when)\b)|(?:shoots?|stabs?|opens? fire|attacks?|flees?|escapes?)\b)/g,
    '',
  ));
}

const FRENCH_FOLLOWUP_RE =
  /\b(?:ecope (?:de|d')|(?:ans?|mois) (?:de prison )?ferme pour|(?:ans?|mois) de prison ferme|la justice suspend l'interdiction|proces (?:en appel|du|de|des|pour)|condamnee?s? (?:a|pour)|jugee?s? pour|ser(?:a|ont) jugee?s? (?:.{0,30} )?en 20\d{2}|(?:un an|(?:deux|trois|dix|\d+) ans) apres|garde a vue .{0,30}levee)\b/;
// "Être agressé dans la rue" is advice or fear unless it just happened ("vient
// d'être"), and a past date is testimony.
const FRENCH_VIOLENCE_RE =
  /\b(?:coups? de feu|(?:ouvre|ouvrent|ouvert) le feu|(?:blesse|touche|tue)e?s? par balles?|blesse .{1,40} par balles?|tirs? (?:au fusil|contre (?:les|des) policiers)|braquage|vol a main armee|braquee?s?.{0,50}sequestree?s?|coups? de couteau|a l'arme blanche|poignardee?s?|(?:policiers?|pompiers?|gendarmes?|agents?|passants?|homme|femme) (?:ont ete |a ete )?agressee?s?|(?<!(?:(?<!vien(?:t|nent) d')\betre|\betes) )agressee?s? (?:en (?:plein )?centre-ville|dans la rue|par un individu)(?! (?:en (?:19|20)\d{2}|il y a (?:une?|deux|trois|\d+) (?:ans?|annees?|mois))\b))\b/;
const FRENCH_INDUSTRIAL_FIRE_SITE_RE =
  /\b(?:usines?|entrepots?|raffineries?|sites? seveso|sites? industriels?|zones? industrielles?|depots? (?:petroliers?|de carburant)|centrales? (?:nucleaires?|electriques?|thermiques?))\b/;
const ENGLISH_INDUSTRIAL_FIRE_RE =
  /\b(?:fire|blaze)\b.{0,35}\b(?:factory|refinery|warehouse|chemical plant|industrial plant|industrial park|industrial site|manufacturing plant|power plant|nuclear plant|oil terminal|fuel depot)\b/;
const FRENCH_NON_FIRE_RE =
  /\b(?:(?:coups?|echange|tirs?|ouvre|ouvrent|ouvert|cessez-le|sous le) (?:de )?feu|feu (?:vert|rouge|orange|tricolore|d'artifice|de signalisation)|(?:bornes?|bouches?|poteaux?|lances?|camions?|detecteurs?|alarmes?|exercices?|normes?|risques?|portes? coupe)[- ]?(?:d[' ])?incendie)\b/g;
const FRENCH_FIRE_RE =
  /\b(?:incendie criminel|(?:incendie|feu) (?:ravage|detruit|endommage|embrase|frappe|touche|se declare|se declenche)|feu (?:de |d[' ]?)(?:habitation|immeuble|maison|appartement|garage|voiture|vehicule|camion|bus|poids lourd|bateaux?|navires?|ferme|hangar|toiture|cheminee|local|locaux|commerce|restaurant)|(?:prend|prennent|pris) feu|(?:devoree?s?|detruite?s?|ravagee?s?|endommagee?s?|embrasee?s?) par les flammes|proie des flammes|en flammes|en feu|(?:eteindre|lutter contre|maitriser) un(?: [a-z'-]+)? incendie|(?:morts?|decedee?s?|decede(?:nt)?|tuee?s?|blessee?s?|sauvee?s?|evacuee?s?|intoxiquee?s?) (?:dans|par|lors d[' ]|d[' ])(?:un |l[' ])?incendie)\b/;
const FRENCH_FIRE_SITE_RE =
  /\b(?:ports?|bateaux?|navires?|immeubles?|maisons?|habitations?|logements?|appartements?|garages?|batiments?|ecoles?|lycees?|colleges?|hotels?|restaurants?|commerces?|magasins?|pharmacies?|eglises?|fermes?|hangars?|cellules?|locaux|voitures?|vehicules?|camions?|bus|poids lourds?)\b/;
const ENGLISH_NON_FIRE_RE =
  /\b(?:(?:open(?:s|ed|ing)?|return(?:s|ed|ing)?|exchang(?:e|es|ed|ing)|under|cross|cease|friendly|rapid|gun|draw(?:s|ing)?|line of) fire|shots? fired|fire (?:crews?|fighters?|dept\.?|department|officials?|chief|marshals?|rescue|ems|paramedics?|stations?|trucks?|engines?|responders?|personnel|units?|district|bureau|captain|spokesperson|battalion|service|hydrants?|alarms? (?:test|drill)|drills?|safety|prevention)|fire and rescue)\b/g;
const WILDFIRE_OR_UTILITY_FIRE_RE =
  /\b(?:wildfires?|brush fires?|forest fires?|grass fires?|bushfires?|marsh fires?|peat fires?|moorland fires?|forets?|vegetation|broussailles|maquis|garrigue|pinede|substation|transformateurs?)\b/;
const ENGLISH_FIRE_RE =
  /\b(?:(?:house|home|apartment|condo|residential|structure|building|commercial|business|office|school|church|hotel|motel|restaurant|store|shop|mall|bar|barn|shed|garage|porch|roof|attic|basement|kitchen|chimney|mobile home|trailer|dorm|hospital|clinic|nursing home|prison|jail|boat|ship|marina|dock|car|vehicle|bus|truck|semi(?:-?truck)?|18-wheeler|tractor-trailer|suv|van|rv|camper|dumpster|scrapyard|junkyard|tire|multi-alarm|[2-5]-alarm|deadly|fatal|massive|major|large|overnight|early-morning|new year(?:'s)?(?: eve| day)?|christmas(?: eve)?) (?:structure )?(?:fire|blaze|inferno)|(?:fire|blaze|inferno) (?:(?:at|in|on|near) (?:[a-z0-9'.-]+ ){1,4})?(?:destroys?|damages?|guts?|engulfs?|rips? through|tears? through|breaks? out|erupts?|burns?|ravages?|leaves?|displaces?|kills?|injures?|forces? evacuation|prompts? evacuation|closes?|shuts? down|blocks?|reported (?:at|in|on|near))|(?:catches?|caught|bursts?|burst|goes?|went|up in|engulfed in|destroyed by|damaged by|gutted by|ravaged by) (?:fire|flames)|(?:battle|battling|battled|fight|fighting|fought|extinguish(?:ed|ing)?|put(?:ting)? out|knock(?:ed|ing)? down|contain(?:ed|ing)?|respond(?:s|ed|ing)? to) (?:(?:a|an|the) )?(?:[a-z0-9'-]+ ){0,3}(?:fire|blaze|inferno)|(?:dies?|died|dead|killed|injured|hurt|hospitalized|rescued|saved|evacuated|displaced) (?:in|after|following|from) (?:(?:a|an|the) )?(?:[a-z0-9'-]+ ){0,3}(?:fire|blaze|inferno)|arson|(?:house|home|apartment|building|garage|roof|car|vehicle|bus|truck|semi|boat|ship)\b.{0,30}\bon fire)\b/;
const NON_TRAFFIC_ACCIDENT_RE =
  /\b(?:(?:stock|market|crypto|bitcoin|housing|economic|financial|bank|system|server|app|software|computer|website|network|site|plane|aircraft|airplane|jet|airliner|helicopter|chopper|drone|rocket|spacecraft|boat|ship|ferry|train|amtrak|subway|metro|mid-?air) (?:crash(?:es|ed|ing)?|collision|wreck|accident)|(?:crash|collision|accident) (?:of|between|involving) (?:(?:a|an|two|three|\d+) )?(?:planes?|aircraft|airplanes?|jets?|airliners?|helicopters?|choppers?|boats?|ships?|vessels?|ferries|trains?|skiers?|snowboarders?)|crash course|gate[- ]?crash|train wreck|nervous wreck|shipwreck|(?:accident|collision|crash) (?:d[' ]|de |du |d[' ]un |d[' ]une )(?:avion|helicoptere|manege|chasse|ski|montagne|travail|chantier|domestique|bateau|navire|plongee|baignade|parapente|ascenseur|chute)|(?:avions?|airbus|boeing)\b.{0,35}\b(?:crash|ecrase|collision|frolent l'accident)|collision evitee)\b/g;
const NON_ROAD_DOMAIN_RE =
  /\b(?:mid-?air|pilots?|skiers?|snowboarders?|ski slopes?|on (?:the )?slopes?|trains?|amtrak|locomotives?|railcars?|subway|aircraft|airplanes?|planes?|airliners?|helicopters?|choppers?|jets?|boats?|ships?|vessels?|ferries|yachts?|canoes?|kayaks?|sailboats?|skydivers?|paragliders?)\b/;
const ENGLISH_TRAFFIC_EXPLICIT_RE =
  /\b(?:(?:car|auto|vehicle|motor vehicle|traffic|road|highway|interstate|freeway|motorcycle|bike|bicycle|truck|semi(?:-?truck)?|bus|suv|van|pickup|tractor-trailer|18-wheeler|single-vehicle|two-vehicle|three-vehicle|four-vehicle|multi-vehicle|\d+-vehicle|\d+-car|two-car|three-car|four-car|head-on|wrong-way|rear-end|hit-and-run|rollover|fiery|fatal|deadly) (?:crash|wreck|collision|pileup|accident)|(?:cars?|vehicles?|trucks?|buses?|motorcycles?|suvs?|semi(?:-?trucks?)?) collide(?:d|s)?|pileup|hit-and-run|(?:hit|struck|run over)(?:,? (?:and )?(?:killed|injured|hurt))? by (?:(?:a|an) )?(?:car|vehicle|truck|semi(?:-?truck)?|dump truck|pickup|suv|van|bus|driver|motorist|motorcycle|train)|(?:driver|motorist)\b.{0,35}\b(?:runs? over|crashes? into|plows? into|slams? into|(?:hits?|struck|strikes?) (?:(?:a|an|the|two|three|\d+) )?(?:pedestrian|cyclist|bicyclist|motorcyclist|child|boy|girl|teen|man|woman|person|people|officer|trooper|worker|runner|jogger|car|vehicle|truck|semi(?:-?truck)?|bus|suv|van|pickup|motorcycle|bike|bicycle|pole|tree|wall|building|house|home|bridge|guardrail|barrier|sign|train|deer))|(?:car|vehicle|bus|truck|semi(?:-?truck)?|suv|van|pickup|motorcycle|tractor-trailer|18-wheeler)\b.{0,35}\b(?:overturns?|overturned|rolls? over|rolled over|flips?|flipped|crashes? into|crashed into|plows? into|slams? into|ends? up on train tracks|veers? off|goes? off (?:the )?road)|(?:driver|motorist)\b.{0,30}\b(?:injured|killed|dead|hospitalized)\b.{0,30}\b(?:on (?:i-\d+|us[- ]\d+|route \d+|highway|interstate|freeway)|after (?:being )?(?:hit|struck)))\b/;
const ENGLISH_TRAFFIC_CONTEXT_RE =
  /\b(?:dead|deadly|dies?|died|killed|kills?|fatal|claims? life|fighting for life|critical|injured|injuries|hurt|wounded|hospitalized|airlifted|transported|patients?|victims?|trapped|pinned|extricated|dui|dwi|suspect sought|pedestrian|cyclist|motorcyclist|driver|passenger|car|vehicle|truck|semi|bus|suv|van|motorcycle|i-\d+|us[- ]\d+|route \d+|sr[- ]\d+|highway|interstate|freeway|parkway|turnpike|boulevard|intersection)\b/;
const FRENCH_TRAFFIC_ACCIDENT_RE =
  /\b(?:accidents? de la (?:route|circulation)|accidents? (?:routiers?|de voiture|de moto|de camion|de bus|de car|d'autocar)|carambolages?|chocs? fronta(?:l|ux)|chocs? fronto-latera(?:l|ux)|sorties? de route|delit de fuite|(?:accidents?|collisions?)\b.{0,45}\b(?:entre (?:deux|trois|quatre|\d+|plusieurs) (?:voitures?|vehicules?|camions?|motos?|deux-roues|poids lourds?)|entre une? (?:voiture|vehicule|camion|moto|fourgon|bus|scooter|velo|deux-roues)|impliquant (?:(?:un|une|deux|trois|\d+) )?(?:voitures?|vehicules?|camions?|poids lourds?|motos?|bus|transport)|avec une? (?:voiture|vehicule|camion|moto|poids lourd|bus|fourgon|sanglier|chevreuil|animal)|sur (?:l[' ]|la |le )?(?:autoroute|route|rocade|peripherique|chaussee|rond-point|penetrante|(?:rn|rd|rm|[adn]) ?\d+)|sous le tunnel|sur la ligne (?:de train|ferroviaire))|(?:grave |violent |terrible |dramatique |tragique |mortel )?accident(?: mortel)?\b.{0,45}\b(?:sur (?:l[' ]|la |le )?(?:autoroute|route|rocade|peripherique|penetrante|(?:rn|rd|rm|[adn]) ?\d+)|conducteur|conductrice|automobiliste|motard|pieton|cycliste|voiture|vehicule|camion|bus|car|desincarcere|sur le toit)|(?:conducteur|conductrice|automobiliste|motard|pieton|cycliste|voiture|vehicule|camion|bus|car)\b.{0,45}\b(?:desincarceree?s?|(?:tuee?s?|decedee?s?|blessee?s?) (?:dans|apres|lors d[' ])(?:un |l[' ])?accident)|(?:pietons?|cyclistes?|motards?|joggeu(?:r|se)s?|vehicules?(?: de police)?|voitures?)\b.{0,35}\b(?:mortellement )?(?:percutee?s?|renversee?s?|fauchee?s?)|(?:enfants?|fillettes?|garcons?|hommes?|femmes?|passants?|livreurs?|conducteurs?|automobilistes?|mere|fils|eleves?|collegiens?|lyceens?)\b.{0,35}\b(?:mortellement )?(?:percutee?s?|renversee?s?|fauchee?s?)(?: (?:en voiture|a velo|a pied|sur (?:le|la|un) [a-z'-]+))? par\b|(?:percute|fauche|emboutit)\b.{0,40}\b(?:(?:un|une|des|le|la|les|l[' ]) )?(?:pieton|cycliste|motard|joggeu(?:r|se)|enfant|livreur|voiture|vehicule|camion|remorque|tracteur|poteau|mur|borne|animal|sanglier|chevreuil|arbre|glissiere|immeuble|maison)|renverse\b.{0,30}\b(?:(?:un|une|des|le|la|les|l[' ]) )?(?:pieton|cycliste|motard|joggeu(?:r|se)|enfant|livreur|passant|eleve|collegien|lyceen)|(?:voiture|vehicule|camion|poids lourd|bus|car|fourgon|moto|motard|conducteur|automobiliste)\b.{0,30}\b(?<!\bse )heurte\b|(?:voiture|vehicule|camion|poids lourd|bus|car|fourgon|automobiliste)\b.{0,55}\b(?:sur le toit|quitte la route|sort de la route|rentre dans (?:un |le )?mur|s'encastre|se couche|se renverse|accidentee?))\b/;
const FRENCH_TRAFFIC_QUEUE_RE = /\b(?:km|kilometres?) de bouchons?\b/;
const FRENCH_TRANSPORT_RE =
  /\b(?:trafic ferroviaire|circulation|trains?|metros?|trams?|tramways?|funiculaires?|lignes?|routes?|autoroutes?|[adn]\d+|tunnels?|ponts?)\b.{0,48}\b(?:coupe|ferme|bloque|perturbe|interrompu|suspendu)e?s?\b|\b(?:fermeture (?:du|des|de la|de l[' ]?) ?(?:tunnel|pont|route|autoroute|gare)|avions?.{0,30}collision|collision.{0,30}avions?)\b/;
const FRENCH_WEATHER_BACKGROUND_RE =
  /\b(?:tempete|seisme) (?:politique|electoral|mediatique|financier)|\bavalanche de (?:critiques|reactions|messages)|\b(?:possible tempete|vers une tempete|a quoi s'attendre|pourrait .{0,25}tempete|apres (?:la|une) canicule|canicule de (?:juin|juillet|aout).{0,36}surmortalite|previsions? meteo|risque d[e']|attendue?s?|annoncee?s?|envisagee?s?|prevue?s?|pour demain|semaine prochaine)\b/;
const HEAT_BONUS_RE = /\bprimes? (?:de )?[«"']?\s*canicule\b/g;

const DENIAL_RE =
  /\b(?:false alarm|hoax|authorities deny|police deny|officials deny|denied reports|no threat found|unfounded|dementi|dement(?:ent|i|ie)?|fausse alerte|aucune menace|canular|infondee?)\b/;

const CORRECTION_RE =
  /(?:\b(?:correction|rectificatif|erratum|clarification)\b\s*:|\b(?:corrected location|updated location|location corrected|wrongly reported|erroneously reported|localisation corrigee|corrige la localisation)\b)/;

const PLANNED_ACTION_RE =
  /\b(?:preavis de greve|greve prevue|appel a la greve|manifestation prevue|fermeture prevue|planned strike|scheduled strike|scheduled closure|planned protest|planned demonstration|upcoming strike|will strike)\b/;
const SCHEDULE_RE = /\b(?:starting tomorrow|a partir de demain|prevu(?:e|s)? (?:pour|le))\b/;

const POLICY_NEWS_RE =
  /\b(?:parliament|assemblee nationale|senat|legislation|draft bill|projet de loi|policy debate|budget debate|rapport parlementaire|reforme|election campaign|diplomatic summit|editorial|opinion|tribune|minister proposes|ministry announces plan|white paper|consultation publique)\b/;

// Scope forecasts to the recovery phrase so a different clause can still
// report an actual resolution. Use the same signal for inclusion and status.
const RECOVERY_PHRASE = /\b(?:reouverture|reouverte?s?|reprise du trafic|reprise normale|reopened|(?:normal service|service|traffic) resumed)\b/;
const FUTURE_MARKER = /\b(?:demain|apres-demain|semaine prochaine|sera|seront|devrait|devraient|(?:prevu|attendu|annonce|envisage|espere|programme|reporte)e?s?|tomorrow|next week|will|expected|scheduled|planned|postponed)\b/;
const RECOVERY_LINK = String.raw`(?: (?:a|au|la|le|du|de|des|pour|est|sont|aura|ete|etre|route|autoroute|to|be|is|for|on|the|road|by|until)){0,3} `;
const FORECAST_RECOVERY_RE = new RegExp(
  FUTURE_MARKER.source + RECOVERY_LINK + RECOVERY_PHRASE.source + '|' +
  RECOVERY_PHRASE.source + RECOVERY_LINK + FUTURE_MARKER.source,
  'g',
);

const RESOLUTION_RE =
  /\b(?:all clear|evacuation lifted|normal service resumed|service resumed|traffic resumed|reopened|alert lifted|levee d[' ]?alerte|fin d[' ]?alerte|reprise du trafic|reprise normale|reouverte?s?|evacuation levee|incident resolved|situation under control|situation maitrisee)\b/;

const STANDALONE_RESOLUTION_RE =
  /\b(?:all clear|evacuation lifted|normal service resumed|service resumed|traffic resumed|alert lifted|levee d[' ]?alerte|fin d[' ]?alerte|reprise du trafic|reprise normale|evacuation levee|incident resolved|situation under control|situation maitrisee)\b/;

const REOPENING_RE =
  /\b(?:evacuation resumed|suspended again|closed again|re-?evacuated|alerte reactivee|nouvelle evacuation|nouvelle coupure|trafic de nouveau interrompu|service suspended again)\b/;

const CLASS_RULES: ReadonlyArray<{ readonly incidentClass: IncidentClass; readonly pattern: RegExp }> = [
  {
    incidentClass: 'security_threat',
    pattern:
      /\b(?:bomb threat|suspicious package|colis suspect|alerte a la bombe|terror attack|attentat|shooting|fusillade|armed attacker|stabbing|attaque au couteau|hostage|prise d[' ]?otage|security perimeter|perimetre de securite|explosive device|engin explosif|evacuation\b.{0,120}\bsecurity|security alert)\b/,
  },
  {
    incidentClass: 'industrial_accident',
    pattern:
      /\b(?:chemical leak|fuite chimique|fuite de gaz|gas leak|carbon monoxide (?:leak|poisoning|emergency|exposure|incident|evacuation)|(?:intoxication au|fuite de) monoxyde de carbone|warehouse fire|incendie d[' ]?entrepot|feu d[' ]?(?:entrepot|usine)|feu de raffinerie|industrial fire|incendie industriel|factory fire|plant fire|factory explosion|explosion d[' ]?usine|explosion\b.{0,35}\b(?:factory|refinery|warehouse|chemical plant|industrial plant|industrial park|industrial site|manufacturing plant|power plant|nuclear plant|oil terminal|fuel depot)|oil tank\b.{0,35}\b(?:fire|flames|explosion|leak|spill)|seveso|toxic plume|nuage toxique|hazmat|oil spill|maree noire|refinery fire|nuclear incident)\b/,
  },
  {
    incidentClass: 'hazard_weather',
    pattern:
      /\b(?:vigilance rouge|vigilance orange|red alert|orange warning|weather warning|alerte meteo|flood|flooding|inondation|crue|wildfire|feu de foret|incendie de foret|storm|tempete|hurricane|earthquake|seisme|tremblement de terre|landslide|glissement de terrain|avalanche|heatwave alert|canicule)\b/,
  },
  {
    incidentClass: 'transport_disruption',
    pattern:
      /\b(?:rail strike|greve sncf|greve des trains|train traffic suspended|trafic ferroviaire interrompu|derailment|deraillement|eurostar suspended|eurostar disrupted|airport closed|aeroport ferme|flights cancelled|vols annules|motorway closed|autoroute fermee|highway closed|tunnel closed|ferry suspended|rail disruption|metro suspended|ligne fermee|gare evacuee|station closed|border crossing closed)\b/,
  },
  {
    incidentClass: 'infrastructure_outage',
    pattern:
      /\b(?:power outage|coupure d[' ]?electricite|coupure de courant|blackout|grid failure|panne electrique|water outage|coupure d[' ]?eau|telecom outage|panne reseau|internet outage|cyberattack on hospital|cyberattaque|pipeline rupture|rupture de canalisation|substation fire)\b/,
  },
  {
    incidentClass: 'public_health',
    pattern:
      /\b(?:health emergency|urgence sanitaire|disease outbreak|epidemie|contaminated water|eau contaminee|boil water advisory|hospital overwhelmed|plan blanc|food poisoning outbreak|intoxication alimentaire|air quality alert|pic de pollution)\b/,
  },
  {
    incidentClass: 'civil_unrest',
    pattern:
      /\b(?:riot|riots|emeutes?|violent protest|manifestation|clashes with police|affrontements|tear gas|gaz lacrymogene|barricades?|road blockade|blocage routier|strike action|greve generale|protesters block)\b/,
  },
  {
    incidentClass: 'official_advisory',
    pattern:
      /\b(?:official warning|avertissement officiel|prefecture alert|alerte prefectorale|fr-?alert|public safety advisory|consigne de securite|shelter in place|confinement demande|avoid the area|eviter le secteur)\b/,
  },
];

const SERVICE_PATTERNS: ReadonlyArray<{ readonly service: DisruptedService; readonly pattern: RegExp }> = [
  { service: 'rail', pattern: /\b(?:rail|train|trains|sncf|tgv|rer|metros?|trams?|tramways?|funiculaires?|eurostar|gare|railway|ferroviaire)\b/ },
  { service: 'road', pattern: /\b(?:road|highway|motorway|autoroutes?|routes?|[adn]\d+|tunnel|bridge|pont|traffic|routier|peripherique)\b/ },
  { service: 'air', pattern: /\b(?:airport|aeroport|avions?|flight|flights|vols?|airspace|espace aerien)\b/ },
  { service: 'power', pattern: /\b(?:power|electricity|electricite|courant|blackout|grid|enedis|rte|substation)\b/ },
  { service: 'water', pattern: /\b(?:water supply|drinking water|eau potable|coupure d[' ]?eau|water outage)\b/ },
  { service: 'telecom', pattern: /\b(?:telecom|mobile network|internet outage|panne reseau|fiber cut|5g|4g)\b/ },
  { service: 'hospital', pattern: /\b(?:hospital|hopital|chu|emergency room|urgences|plan blanc)\b/ },
  { service: 'school', pattern: /\b(?:school|schools|ecoles?|lycee|college|university|universite)\b/ },
  { service: 'port', pattern: /\b(?:port|ferry|ferries|maritime|harbor|harbour|terminal portuaire)\b/ },
  { service: 'public_building', pattern: /\b(?:museum|musee|city hall|mairie|courthouse|tribunal|stadium|stade|shopping center|centre commercial)\b/ },
];

export function normalizeIncidentText(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B\u2032`´]/g, "'")
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const EN_ATTRIBUTION_SUFFIX = /, (?:police|officials|authorities|firefighters|deputies|sheriff)(?: (?:say|says|said|report|reported|confirm|confirmed))$/;
const EN_DAY_SUFFIX = / (?:(?:on |early |late )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?: morning| afternoon| evening| night)?|overnight|last night)$/;

/**
 * Identity of a headline for reprint detection. End punctuation, and in English a
 * closing attribution or day, supply no additional evidence.
 */
export function incidentHeadlineKey(title: string, language: string): string {
  let headline = normalizeIncidentText(title).replace(/[.?!…！？]+$/u, '').trimEnd();
  if (language !== 'en') return headline;
  // The two suffixes appear in either order ("Friday, police say", "police say Friday").
  for (let previous = ''; previous !== headline;) {
    previous = headline;
    headline = headline.replace(EN_ATTRIBUTION_SUFFIX, '').replace(EN_DAY_SUFFIX, '');
  }
  return headline;
}

// Ignore only the negated phrase. A separate incident in the same headline
// can still qualify, and this is not a withdrawal of an earlier report.
export function withoutNegatedAssaults(normalizedText: string): string {
  return normalizedText
    .replace(/\b(?:(?:pas|jamais|non)(?: (?:avoir ete|ete|etre))?|(?:nie|nient|sans) avoir ete|sans etre|(?:personne|aucune? [a-z]+) n'(?:a ete|est)) (?:(?:[a-z]+ment )?agressee?s?|victimes? d'(?:une )?agression)\b/g, ' ')
    .replace(/\b(?:aucune |(?:pas|jamais) d'|sans (?:une )?)agression\b/g, ' ')
    .replace(/\bagression n'a (?:pas|jamais) eu lieu\b/g, ' ');
}

function isGdeltSignal(report: RawIncidentReport): boolean {
  if (report.sourceType === 'UNREST_SOURCE_TYPE_GDELT') return true;
  if (report.authority === 'aggregator_signal') return true;
  return normalizeIncidentText(report.source) === 'gdelt';
}

export function resolveReportAuthority(
  report: RawIncidentReport,
  publisherFamily: PublisherFamilyId,
): SourceAuthority {
  if (isGdeltSignal(report)) return 'aggregator_signal';
  if (report.authority) return report.authority;
  const sourceNorm = normalizeIncidentText(report.source);
  if (OFFICIAL_SOURCE_PATTERNS.some((re) => re.test(sourceNorm))) return 'official';
  if (WIRE_FAMILY_SET.has(publisherFamily)) return 'wire';
  if (!publisherFamily.startsWith('label:')) return 'major_media';
  return 'local_media';
}

function isFrenchRetrospective(normText: string, nowMs: number): boolean {
  if (FRENCH_HISTORICAL_RE.test(normText)) return true;
  const match = normText.match(FRENCH_FULL_DATE_RE);
  if (match && match[1]) {
    const year = Number.parseInt(match[1], 10);
    // Leave room for reports published just after New Year's Eve.
    if (year < new Date(nowMs - 7 * 86_400_000).getUTCFullYear()) return true;
  }
  return false;
}

function parseNumberToken(raw: string): number | null {
  const cleaned = raw.replace(/[\s,._]/g, '');
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

// duration_minutes is an int32. Validate after unit conversion so a large
// input cannot become Infinity in memory and null in a persisted snapshot.
function durationMinutes(value: number): number | 'unknown' {
  return Number.isInteger(value) && value > 0 && value <= 0x7fffffff ? value : 'unknown';
}

function extractDurationMinutes(report: RawIncidentReport, normText: string): number | 'unknown' {
  if (typeof report.durationMinutes === 'number' && Number.isFinite(report.durationMinutes) && report.durationMinutes > 0) {
    return durationMinutes(Math.round(report.durationMinutes));
  }
  const days = normText.match(/\b(\d+)\s*(?:days?|jours?)\b/);
  if (days?.[1]) {
    const n = parseNumberToken(days[1]);
    if (n && n > 0) return durationMinutes(n * 24 * 60);
  }
  const hours = normText.match(/\b(\d+)\s*(?:hours?|hrs?|heures?)\b/);
  if (hours?.[1]) {
    const n = parseNumberToken(hours[1]);
    if (n && n > 0) return durationMinutes(n * 60);
  }
  const mins = normText.match(/\b(\d+)\s*(?:minutes?|mins?)\b/);
  if (mins?.[1]) {
    const n = parseNumberToken(mins[1]);
    if (n && n > 0) return durationMinutes(n);
  }
  return 'unknown';
}

function extractAffectedPopulation(report: RawIncidentReport, normText: string): number | 'unknown' {
  if (
    typeof report.affectedPopulation === 'number' &&
    Number.isFinite(report.affectedPopulation) &&
    report.affectedPopulation >= 0
  ) {
    return Math.round(report.affectedPopulation);
  }
  const text = normText.slice(0, 8192);
  for (const popMatch of text.matchAll(
    /\b(\d{1,3}(?:[\s,]\d{3}){1,3}|\d{2,6})\s+(?:residents?|people|persons?|inhabitants?|homes?|households?|customers?|passengers?|commuters?|habitants?|personnes?|foyers?|clients?|passagers?|voyageurs?|evacuees?)\b/g,
  )) {
    if (!popMatch[1]) continue;
    const before = text.slice(Math.max(0, popMatch.index - 64), popMatch.index);
    const after = text.slice(popMatch.index + popMatch[0].length, popMatch.index + popMatch[0].length + 64);
    if (!/\b(?:hits?|hitting|affects?|affected|affecting|displaces?|displacing|evacuated|evacuating|leaves?|leaving|stranding|affectant|touche|touchant|prive|privant)\s+(?:(?:over|about|nearly|plus de|environ)\s+)?$/.test(before) &&
        !/^\s+(?:(?:are|were|left|ont ete|sont)\s+)?(?:affected|evacuated|displaced|stranded|without|impacted|prives?|sans|touch(?:es|ees)|evacuees?)\b/.test(after) &&
        !/\bevacuees?$/.test(popMatch[0])) continue;
    const n = parseNumberToken(popMatch[1]);
    if (n !== null) return n;
  }
  return 'unknown';
}

function extractCasualties(
  report: RawIncidentReport,
  normText: string,
): { readonly fatalities: number | 'unknown'; readonly injuries: number | 'unknown' } {
  let fatalities: number | 'unknown' =
    typeof report.fatalities === 'number' && Number.isFinite(report.fatalities) && report.fatalities >= 0
      ? Math.round(report.fatalities)
      : 'unknown';
  let injuries: number | 'unknown' =
    typeof report.injuries === 'number' && Number.isFinite(report.injuries) && report.injuries >= 0
      ? Math.round(report.injuries)
      : 'unknown';

  if (fatalities === 'unknown') {
    if (/\b(?:no fatalities|no deaths|aucun mort|aucun deces|zero fatalities)\b/.test(normText)) {
      fatalities = 0;
    } else {
      const m = normText.slice(0, 8192).match(/\b(\d{1,3}(?:[\s,]\d{3}){1,3}|\d+)\s+(?:killed|dead|deaths|fatalities|morts?|deces|tues?)\b/);
      if (m?.[1]) {
        const n = parseNumberToken(m[1]);
        if (n !== null) fatalities = n;
      }
    }
  }

  if (injuries === 'unknown') {
    if (/\b(?:no injuries|aucun blesse|zero injuries)\b/.test(normText)) {
      injuries = 0;
    } else {
      const m = normText.slice(0, 8192).match(/\b(\d{1,3}(?:[\s,]\d{3}){1,3}|\d+)\s+(?:injured|wounded|blesses?)\b/);
      if (m?.[1]) {
        const n = parseNumberToken(m[1]);
        if (n !== null) injuries = n;
      }
    }
  }

  return { fatalities, injuries };
}

function extractEvacuation(normText: string): EvacuationStatus {
  if (/\b(?:no evacuation|pas d[' ]?evacuation)\b/.test(normText)) return 'none';
  if (
    /\b(?:evacuation (?:order|obligatoire|en cours|at|of|in|a|de|du|des|d'un|d'une)|mandatory evacuation|ordered to evacuate|evacuated|ordre d[' ]?evacuation|evacuee?s?)\b/.test(
      normText,
    )
  ) {
    return 'ordered';
  }
  if (/\b(?:evacuation advised|recommended evacuation|shelter in place|confinement|evacuation conseillee)\b/.test(normText)) {
    return 'advised';
  }
  return 'unknown';
}

function extractClosureArea(normText: string): ClosureArea {
  if (/\b(?:cross[-\s]?border|transfrontalier|franco[-\s]?(?:belge|allemand|suisse|britannique)|between france and|entre la france et|channel tunnel|eurostar)\b/.test(normText)) {
    return 'cross_border';
  }
  if (/\b(?:region[-\s]?wide|regional closure|plusieurs departements|toute la region|departments? under)\b/.test(normText)) {
    return 'region';
  }
  if (/\b(?:corridor|rail line|motorway|autoroute|highway|ligne ferroviaire|axe routier)\b/.test(normText)) {
    return 'corridor';
  }
  if (/\b(?:city[-\s]?wide|municipality|commune|town center|centre[-\s]?ville)\b/.test(normText)) {
    return 'municipality';
  }
  if (/\b(?:district|neighborhood|quartier|arrondissement|perimeter|perimetre)\b/.test(normText)) {
    return 'district';
  }
  if (/\b(?:station|gare|airport|aeroport|school|ecole|building|batiment|warehouse|entrepot|museum|musee|site)\b/.test(normText)) {
    return 'site';
  }
  return 'unknown';
}

const DISRUPTION_CONTEXT_RE =
  /\b(?:outage|suspended|halted|closed|closure|evacuat|strike|fire|flood|flooding|inondation|crue|leak|fuite|threat|attack|attentat|disrupt|interrompu|ferme|fermeture|coupure|panne|greve|alerte|bloque|blocage|deraillement|derailment|accident|urgence|emergency|vigilance|warning|riot|emeute|clashes|affrontements|colis suspect|perimetre de securite|incendie)\b/;

// Accent folding turns "fermé" (closed) into "ferme", colliding with farm nouns
// ("cette ferme", "ferme expérimentale") and idioms ("prison ferme", "terre ferme").
// Do not strip bare "la ferme", where "la" can be an object pronoun ("la mairie la ferme").
const FRENCH_NON_CLOSURE_FERME_RE =
  /\b(?:(?:une|cette|sa|ma|ta|notre|votre|leur|de la|a la|dans (?:une|la|cette|sa)) ferme(?! (?:ses portes|le |la |les |l'|des |un |une |pour |jusqu|suite|apres|en raison|demain|ce |toute))|fermes? (?:experimentales?|agricoles?|laitieres?|pedagogiques?|biologiques?|bio|familiales?|avicoles?|porcines?|bovines?|urbaines?|solaires?|eoliennes?|photovoltaiques?|aquacoles?|equestres?|marines?|d'elevage)|prison ferme|main ferme|terre ferme|pied ferme)\b/g;

function extractObservableImpact(report: RawIncidentReport, normText: string, transport: boolean): ObservableImpact {
  const disruptionText = normText.replace(/\bfrole la fermeture\b/g, '').replace(FRENCH_NON_CLOSURE_FERME_RE, ' ');
  const hasDisruption = transport || DISRUPTION_CONTEXT_RE.test(disruptionText) || isScheduledRailSuspension(normText);
  const disruptedServices: DisruptedService[] = [];
  if (hasDisruption) {
    for (const { service, pattern } of SERVICE_PATTERNS) {
      if (pattern.test(normText) || (transport && service === 'road' && FRENCH_TRAFFIC_QUEUE_RE.test(normText))) {
        disruptedServices.push(service);
      }
    }
  }
  return {
    evacuation: extractEvacuation(normText),
    disruptedServices,
    closureArea: hasDisruption ? extractClosureArea(normText) : 'unknown',
    durationMinutes: extractDurationMinutes(report, normText),
    affectedPopulation: extractAffectedPopulation(report, normText),
    casualties: extractCasualties(report, normText),
  };
}

function hasHumanImpact(impact: ObservableImpact): boolean {
  return (
    impact.evacuation === 'ordered' ||
    impact.evacuation === 'advised' ||
    (impact.affectedPopulation !== 'unknown' && impact.affectedPopulation > 0) ||
    (impact.casualties.fatalities !== 'unknown' && impact.casualties.fatalities > 0) ||
    (impact.casualties.injuries !== 'unknown' && impact.casualties.injuries > 0)
  );
}

function hasObservableConsequence(impact: ObservableImpact): boolean {
  return hasHumanImpact(impact) || impact.disruptedServices.length > 0 ||
    (impact.closureArea !== 'unknown' && impact.closureArea !== 'none');
}

function isScheduledRailSuspension(normText: string): boolean {
  return /\bno trains (?:in |from |to |starting tomorrow\b)/.test(normText) && SCHEDULE_RE.test(normText);
}

function isFrenchFireTitle(title: string): boolean {
  const cleaned = title.replace(FRENCH_NON_FIRE_RE, ' ');
  return FRENCH_FIRE_RE.test(cleaned) ||
    (/\b(?:incendiee?s?|brulent|ont brule|partent en fumee)\b/.test(cleaned) && FRENCH_FIRE_SITE_RE.test(cleaned));
}

function isNonIndustrialFireTitle(titleScope: string): boolean {
  if (WILDFIRE_OR_UTILITY_FIRE_RE.test(titleScope) || FRENCH_INDUSTRIAL_FIRE_SITE_RE.test(titleScope)) return false;
  if (isFrenchFireTitle(titleScope)) return true;
  const enCleaned = titleScope.replace(ENGLISH_NON_FIRE_RE, ' ');
  return ENGLISH_FIRE_RE.test(enCleaned);
}

function isTrafficAccidentTitle(titleScope: string): boolean {
  const cleaned = titleScope.replace(NON_TRAFFIC_ACCIDENT_RE, ' ');
  if (ENGLISH_TRAFFIC_EXPLICIT_RE.test(cleaned)) return true;
  if (/\b(?:crash|wreck|collision)\b/.test(cleaned) && !NON_ROAD_DOMAIN_RE.test(cleaned) &&
      ENGLISH_TRAFFIC_CONTEXT_RE.test(cleaned)) return true;
  return FRENCH_TRAFFIC_ACCIDENT_RE.test(cleaned);
}

function detectIncidentClass(normText: string, title: string, language: string, titleScope: string = title): IncidentClass {
  // A blockade in response to an earlier fire describes the protest site.
  if (/\b(?:prison|centre penitentiaire) .{0,60}bloquee? apres\b/.test(title) &&
      /\b(?:mobilisation|blocage|intersyndicale)\b/.test(normText)) return 'civil_unrest';
  const isFrench = language === 'fr' || language.startsWith('fr-');
  const titleTraffic = isTrafficAccidentTitle(titleScope);
  const titleFire = isNonIndustrialFireTitle(titleScope);
  for (const { incidentClass, pattern } of CLASS_RULES) {
    if (incidentClass === 'hazard_weather') {
      if (pattern.test(titleScope)) return 'hazard_weather';
      if (pattern.test(normText) && !titleFire && !titleTraffic) return 'hazard_weather';
      continue;
    }
    if (incidentClass === 'official_advisory') {
      if (titleTraffic) return 'traffic_accident';
      if (titleFire) return 'fire';
    }
    if (pattern.test(normText)) return incidentClass;
    // In French, "démonstration" means a showcase or dominant sports win, not a protest.
    if (incidentClass === 'civil_unrest' && !isFrench && /\bdemonstration\b/.test(normText)) return incidentClass;
    if (incidentClass === 'security_threat' && FRENCH_VIOLENCE_RE.test(withoutNegatedAssaults(title))) return incidentClass;
    if (incidentClass === 'industrial_accident') {
      if (ENGLISH_INDUSTRIAL_FIRE_RE.test(normText.replace(ENGLISH_NON_FIRE_RE, ' '))) return incidentClass;
      if (!WILDFIRE_OR_UTILITY_FIRE_RE.test(title) &&
          FRENCH_INDUSTRIAL_FIRE_SITE_RE.test(title) &&
          (FRENCH_FIRE_RE.test(title.replace(FRENCH_NON_FIRE_RE, ' ')) ||
            /\b(?:incendiee?s?|brulent|ont brule|partent en fumee)\b/.test(title.replace(FRENCH_NON_FIRE_RE, ' ')))) {
        return incidentClass;
      }
    }
    if (incidentClass === 'transport_disruption' && (FRENCH_TRANSPORT_RE.test(title) ||
        ((/\b(?:accident|collision)\b/.test(title) || titleTraffic) && FRENCH_TRAFFIC_QUEUE_RE.test(title)))) return incidentClass;
  }
  if (titleTraffic) return 'traffic_accident';
  if (titleFire) return 'fire';
  return isScheduledRailSuspension(normText) ? 'transport_disruption' : 'unknown';
}

function deriveSeverity(
  incidentClass: IncidentClass,
  impact: ObservableImpact,
  reportKind: ReportKind,
  normText: string,
  isLowConfidence: boolean,
): IncidentSeverity {
  if (isLowConfidence) return 'unknown';
  if (reportKind === 'denial') return 'unknown';

  const fatalities = impact.casualties.fatalities;
  const injuries = impact.casualties.injuries;

  if (
    (fatalities !== 'unknown' && fatalities > 0) ||
    /\b(?:vigilance rouge|red alert|mass casualty|attentat|terror attack)\b/.test(normText) ||
    (impact.evacuation === 'ordered' &&
      (impact.closureArea === 'municipality' ||
        impact.closureArea === 'region' ||
        impact.closureArea === 'cross_border'))
  ) {
    return 'critical';
  }

  if (
    impact.evacuation === 'ordered' ||
    impact.evacuation === 'advised' ||
    (injuries !== 'unknown' && injuries > 0) ||
    /\b(?:vigilance orange|orange warning)\b/.test(normText) ||
    (impact.affectedPopulation !== 'unknown' && impact.affectedPopulation >= 1000) ||
    impact.closureArea === 'cross_border' ||
    impact.closureArea === 'region' ||
    impact.closureArea === 'corridor' ||
    impact.disruptedServices.length >= 2 ||
    incidentClass === 'security_threat' ||
    incidentClass === 'industrial_accident'
  ) {
    return 'high';
  }

  if (reportKind === 'planned_action') {
    return impact.disruptedServices.length > 0 ? 'medium' : 'low';
  }

  if (hasObservableConsequence(impact) || incidentClass !== 'unknown') {
    return 'medium';
  }

  return 'unknown';
}

function detectLifecycleSignal(
  report: RawIncidentReport,
  reportKind: ReportKind,
  normText: string,
): 'active' | 'resolved' | 'reopened' | 'withdrawn' | null {
  if (report.lifecycleHint) return report.lifecycleHint;
  if (reportKind === 'denial') return 'withdrawn';
  if (REOPENING_RE.test(normText)) return 'reopened';
  if (RESOLUTION_RE.test(normText)) return 'resolved';
  if (reportKind === 'current_incident' || reportKind === 'planned_action') return 'active';
  return null;
}

function articleFamily(report: RawIncidentReport): string {
  if (report.originPublisherTrusted !== true || !report.url) return '';
  try {
    const url = new URL(report.url);
    return url.protocol === 'https:' || url.protocol === 'http:' ? publisherFamilyForDomain(url.hostname) : '';
  } catch {
    return '';
  }
}

function incidentPublisherFamily(report: RawIncidentReport): string {
  const claim = publisherFamilyFor(report.originPublisher);
  return claim && claim === articleFamily(report) ? claim : publisherFamilyFor(report.source);
}

export function classifyReport(
  report: RawIncidentReport,
  nowMs: number = report.ingestedAt ?? report.publishedAt,
  consensus?: IncidentClass | 'none',
): ClassifiedReport {
  const reportId = asReportId(report.reportId);
  const baseFamily = incidentPublisherFamily(report);
  // Only the intake adapter can attest a wire origin. Article credits are untrusted.
  const origin = report.wireOrigin && publisherFamilyFor(report.wireOrigin);
  const wireCredit = origin && WIRE_FAMILY_SET.has(origin) ? asPublisherFamilyId(origin) : undefined;
  const publisherFamily = wireCredit ?? asPublisherFamilyId(baseFamily || `label:${report.source}`);
  const syndicatedFrom = wireCredit && wireCredit !== baseFamily ? wireCredit : undefined;
  const lowConfidence = isGdeltSignal(report);
  const authority = resolveReportAuthority(report, publisherFamily);

  // Ignore repeated place names without stripping substrings of incident words.
  const site = report.incidentSiteLabel;
  const sitePattern = site && new RegExp(site.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  const headlineText = sitePattern ? report.title.replace(sitePattern, (match, offset: number) => {
    const before = report.title.slice(0, offset);
    const after = report.title.slice(offset + match.length);
    if (/[\p{L}\p{N}]$/u.test(before) || /^[\p{L}\p{N}]/u.test(after)) return match;
    // A leading hazard can share the site's name, as in "Hurricane warning in Hurricane".
    if (!match.includes(' ') && after.includes(match) && !/^ (?:police|officials|authorities|firefighters)\b/i.test(after)) return match;
    return '';
  }) : report.title;
  const combinedRaw = [
    headlineText,
    report.summary ?? '',
    report.translatedTitle ?? '',
    report.translatedSummary ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  const title = typeof report.title === 'string' ? normalizeIncidentText(report.title) : '';
  const combined = normalizeIncidentText(combinedRaw);
  const normText = combined.replace(HEAT_BONUS_RE, 'prime');

  const localizedText = {
    language: report.language.trim().toLowerCase() || 'unknown',
    originalTitle: report.title,
    ...(report.summary ? { originalSummary: report.summary } : {}),
    ...(report.translatedTitle ? { translatedTitle: report.translatedTitle } : {}),
    ...(report.translatedSummary ? { translatedSummary: report.translatedSummary } : {}),
  };

  const validTitle = /\p{L}/u.test(title) && !/\$content\./.test(title);
  if (lowConfidence && validTitle) {
    return {
      reportId,
      inclusion: {
        included: true,
        reportKind: 'current_incident',
        reason: 'Included as low-confidence GDELT media signal; unverified and excluded from confirmed pins.',
      },
      incidentClass: 'unknown',
      severity: 'unknown',
      authority: 'aggregator_signal',
      publisherFamily,
      isLowConfidenceSignal: true,
      impact: {
        evacuation: 'unknown',
        disruptedServices: [],
        closureArea: 'unknown',
        durationMinutes: 'unknown',
        affectedPopulation: 'unknown',
        casualties: { fatalities: 'unknown', injuries: 'unknown' },
      },
      localizedText,
      lifecycleSignal: 'active',
      ...(syndicatedFrom ? { syndicatedFrom } : {}),
    };
  }

  const titleScope = (report.translatedTitle
    ? `${normalizeIncidentText(headlineText)} ${normalizeIncidentText(report.translatedTitle)}`
    : normalizeIncidentText(headlineText)).replace(HEAT_BONUS_RE, 'prime');
  const decision = authority === 'local_media' ? consensus : undefined;
  const incidentClass = decision && decision !== 'none' ? decision : detectIncidentClass(normText, title, localizedText.language, titleScope);
  // A proposed venue opening may reference a past evacuation. Keep separate
  // current sentences and structured impact fields when assessing the proposal.
  const proposedOpening = incidentClass === 'unknown' &&
    /\b(?:projet .{0,40}pourrait voir le jour|pourrait ouvrir ses portes)\b/.test(normText);
  const impactText = proposedOpening ? normText.split(/[.!?;]+/).filter(sentence => {
    // Keep a date only when the work follows the evacuation directly
    // ("évacué puis reconstruit"), not when it describes another venue.
    const evacuation = sentence.search(/\b(?:evacuee?s?|evacuation)\b/);
    const eventText = sentence.replace(BUILDING_DATE_RE, (date, sequence, _year, offset) =>
      sequence && evacuation >= 0 && offset > evacuation ? date : ' ');
    const year = eventText.match(/\ben ((?:19|20)\d{2})\b/);
    return !(year && Number(year[1]) < new Date(nowMs).getUTCFullYear()) &&
      !/\b(?:avait|avaient) ete evacuee?s?\b/.test(eventText) && !isFrenchRetrospective(eventText, nowMs);
  }).join('. ') : normText;
  const impact = extractObservableImpact(report, impactText, incidentClass === 'transport_disruption');

  // Only the recovery may be forecast. A forecast closure or outage is not an observed impact.
  const resolutionText = normText.replace(FORECAST_RECOVERY_RE, ' ');
  const recovery = title.search(FORECAST_RECOVERY_RE);
  const beforeRecovery = recovery >= 0
    ? title.slice(0, recovery)
    : title.split(/\b(?:a quoi s'attendre|previsions? meteo)\b/, 1)[0]!;
  const metaphoricalWeather =
    /\b(?:tempete|seisme) (?:politique|electoral|mediatique|financier)|\bavalanche de (?:critiques|reactions|messages)\b/.test(title);
  const forecastClauseRe =
    /\b(?:sera|seront|devrait|devraient|pourrait|pourraient|va|vont|risque|risquent|attendue?s?|annoncee?s?|envisagee?s?|prevue?s?|pour demain|demain|semaine prochaine)\b/;
  const observedOutageRe =
    /\b(?:privee?s? (?:de courant|d'electricite)|sans (?:electricite|courant)|panne (?:d'electricite|de courant|electrique|de reseau|de chauffage|d'eau))\b/;
  const negatedImpactRe =
    /\b(?:(?:aucune?|pas de|sans|zero|0|ni(?: de)?)\s+(?:morts?|deces|blesses?|victimes?|evacuee?s?|sinistres?|pannes?|coupures?|fermetures?)|(?:n'|ne )(?:a|ont|est|sont|reste|restent|y a)\s+(?:pas|plus|jamais)\s+(?:ete\s+)?(?:morts?|blesses?|evacuee?s?|inondee?s?|sinistres?|privee?s?\s+(?:de courant|d'electricite)|fermee?s?|coupee?s?|interrompue?s?|en panne))\b/g;
  const clauseSplitRe =
    /(?<!\b(?:demain|apres-demain|semaine prochaine|ce week-end)),|[.!?;:]+|\b(?:mais|tandis que|alors que)\b/;
  const titleClauses = beforeRecovery.split(clauseSplitRe).map(c => c.replace(negatedImpactRe, ' '));
  const hasObservedTitleHuman = titleClauses.some(
    clause => /\b(?:morts?|deces|blesses?|evacuee?s?|inondee?s?|sinistres?)\b/.test(clause) && !forecastClauseRe.test(clause),
  );
  const hasObservedTitleOutage = titleClauses.some(
    clause => observedOutageRe.test(clause) && !forecastClauseRe.test(clause),
  );
  const hasObservedTitleClosure = impact.disruptedServices.length > 0 && titleClauses.some(
    clause => /\b(?:fermeture|fermee?s?|coupee?s?|interrompue?s?)\b/.test(clause) &&
      !FRENCH_WEATHER_BACKGROUND_RE.test(clause) &&
      !forecastClauseRe.test(clause),
  );
  const normSummary = normalizeIncidentText(report.summary ?? '');
  const hasObservedSummaryImpact = normSummary.length > 0 && normSummary.split(clauseSplitRe).some(rawClause => {
    const clean = rawClause.replace(FORECAST_RECOVERY_RE, ' ').replace(negatedImpactRe, ' ');
    if (!clean.trim() || forecastClauseRe.test(clean) || isFrenchRetrospective(clean, nowMs)) return false;
    return /\b(?:morts?|deces|blesses?|evacuee?s?|inondee?s?|sinistres?)\b/.test(clean) ||
      observedOutageRe.test(clean) ||
      SERVICE_CLOSURE_RE.test(clean) ||
      FRENCH_TRANSPORT_RE.test(clean);
  });
  const observedWeatherImpact = incidentClass === 'hazard_weather' && !metaphoricalWeather &&
    (hasObservedTitleHuman || hasObservedTitleOutage || hasObservedTitleClosure || hasObservedSummaryImpact);
  // A proposed opening can mention a venue and a district without disrupting either.
  // Keep impacts extracted from the summary, even when the headline only mentions reopening.
  const proposalWithoutImpact = proposedOpening && !hasHumanImpact(impact) &&
    !/\b(?:incendie|accident|evacuation|evacuee?s?|fermeture|fermee?s?|blesses?|morts?)\b/.test(title) &&
    !FRENCH_OUTAGE_RE.test(impactText) &&
    !/\b(?:greve|fuite|fermee?s? (?:depuis )?(?:ce matin|hier|aujourd'hui))\b/.test(impactText);
  const medicalTransfer = /\bmalaise\b/.test(title) &&
    /\b(?:personne|victime|patient|homme|femme|enfant|eleve|conducteur|passager|il|elle) (?:a ete |est )?evacuee?\b/.test(title);
  const targetedLifecycle = Boolean(report.targetIncidentId) &&
    (Boolean(report.lifecycleHint) || RESOLUTION_RE.test(resolutionText) || REOPENING_RE.test(normText) ||
      DENIAL_RE.test(normText) || CORRECTION_RE.test(normText));
  // A tribunal or site in a commercial/liquidation/renovation closure story is not a disrupted public service.
  const businessClosure = !targetedLifecycle && /\b(?:fermeture|fermee?s?)\b/.test(normText) &&
    (/\b(?:liquidation judiciaire|plan social|emplois? (?:(?:seront|sera) )?supprimes?|fermeture definitive d(?:e |').{0,35}\bassociation|offre de reprise|loyers impayes|deficitaires?|crise du modele des grands magasins|se refait une beaute|en train de renover|travaux de renovation)\b/.test(normText)) &&
    !hasHumanImpact(impact) && !FRENCH_OUTAGE_RE.test(normText) && !SERVICE_CLOSURE_RE.test(normText) &&
    !/\b(?:hopital|hopitaux|urgences|maternite|reanimation|services? (?:municipaux|publics?) (?:sont |est |seront )?(?:suspendue?s?|fermee?s?|interrompue?s?)|(?:fermeture (?:de la |du |des |d')?|ferme(?:nt|e?s?)? (?:une?|le|la|les|l'|son|sa|ses) )(?:mairie|gares?|lignes?|routes?|autoroutes?|tunnels?|ponts?|aeroports?|ecoles?|lycees?|colleges?))\b/.test(normText) &&
    !/\b(?:incendie|accident|alerte|fuite|evacuation|greve|blocage|effondrement|intoxication|inondation|tempete)\b/.test(normText);
  const farFutureMaintenance = !targetedLifecycle && isFarFutureFrenchMaintenance(normText, nowMs, hasHumanImpact(impact));
  let inclusion: InclusionDecision;
  if (!validTitle) {
    inclusion = { included: false, reportKind: 'unrelated', reason: 'Missing or invalid headline.' };
  } else if (report.reportKindHint) {
    if (report.reportKindHint === 'historical_reference') {
      inclusion = {
        included: false,
        reportKind: 'historical_reference',
        reason: 'Excluded by explicit historical_reference classification.',
      };
    } else if (report.reportKindHint === 'general_policy') {
      inclusion = {
        included: false,
        reportKind: 'general_policy',
        reason: 'Excluded by explicit general_policy classification.',
      };
    } else {
      inclusion = {
        included: true,
        reportKind: report.reportKindHint,
        reason: `Included by explicit ${report.reportKindHint} classification.`,
      };
    }
  } else if (
    hasHistoricalMarker(report.title, nowMs) ||
    (report.translatedTitle ? hasHistoricalMarker(report.translatedTitle, nowMs) : false) ||
    (localizedText.language === 'en' && isEnglishCourtFollowup(title)) ||
    FRENCH_FOLLOWUP_RE.test(title) ||
    (!targetedLifecycle && isFrenchTrialFollowup(title)) ||
    (!targetedLifecycle && isFrenchMultiMonthRetrospective(title)) ||
    isFrenchRetrospective(title.split(/[;!?]/, 1)[0]!, nowMs) ||
    (!/\b(?:alerte|vigilance|en cours|aujourd'hui|warning|today|ongoing)\b/.test(normalizeIncidentText(report.title)) &&
      [report.summary, report.translatedTitle, report.translatedSummary].some(text =>
        text && /^(?:retour sur|archives?|commemoration|anniversaire)\b/.test(normalizeIncidentText(text))))
  ) {
    inclusion = {
      included: false,
      reportKind: 'historical_reference',
      reason: 'Retrospective or anniversary coverage rather than an active public-safety incident.',
    };
  } else if (
    !targetedLifecycle && (
      FRENCH_NON_INCIDENT_TITLE_RE.test(title) ||
      (FRENCH_ARMED_CONFLICT_TITLE_RE.test(title) && !FRENCH_DOMESTIC_CIVIL_EMERGENCY_RE.test(title)) ||
      (FRENCH_TESTIMONY_OR_APPEAL_TITLE_RE.test(title) &&
        !RECENT_EVENT_RE.test(title) &&
        !FRENCH_ONGOING_EMERGENCY_RE.test(title)) ||
      (FRENCH_ADVICE_OR_ENTERTAINMENT_TITLE_RE.test(title) &&
        !hasHumanImpact(impact) &&
        !SERVICE_CLOSURE_RE.test(normText) &&
        !FRENCH_TRANSPORT_RE.test(normText) &&
        !FRENCH_OUTAGE_RE.test(normText) &&
        !(impact.disruptedServices.length > 0 &&
          /\b(?:interrompt|interrompue?s?|coupee?s?|suspendue?s?|bloquee?s?|perturbee?s?|inondee?s?|hors service)\b/.test(normText)) &&
        !/\b(?:vigilance|alerte|evacuation|evacuee?s?|blesses?|morts?|tuee?s?|incendie|fusillade|coups? de feu|coups? de couteau|poignardee?s?|explosion|effondrement|fuite de gaz|fuite chimique|inondee?s?|fermee?s?|coupee?s?|interrompue?s?)\b/.test(title)) ||
      (FRENCH_CINEMA_RECAP_RE.test(title) &&
        !FRENCH_LIVE_EMERGENCY_TITLE_RE.test(title.replace(FRENCH_FILM_PLOT_RE, ' ')) &&
        !hasHumanImpact(impact)) ||
      (FRENCH_TRIBUTE_RE.test(title) && !FRENCH_TRIBUTE_EMERGENCY_RE.test(title))
    )
  ) {
    inclusion = { included: false, reportKind: 'unrelated', reason: 'Editorial quiz, callout, recap, or memorial rather than an active public-safety incident.' };
  } else if (DENIAL_RE.test(normText)) {
    inclusion = {
      included: true,
      reportKind: 'denial',
      reason: 'Official or reported denial/false alarm included to withdraw affected incident state.',
    };
  } else if (CORRECTION_RE.test(normText)) {
    inclusion = {
      included: true,
      reportKind: 'correction',
      reason: 'Correction report included to update incident metadata or location without changing identity.',
    };
  } else if (
    farFutureMaintenance ||
    (incidentClass === 'hazard_weather' && !observedWeatherImpact && FRENCH_WEATHER_BACKGROUND_RE.test(title) &&
      !/\b(?:vigilance|alerte)\b/.test(title)) ||
    (incidentClass === 'unknown' && (combined !== normText || medicalTransfer || proposalWithoutImpact || businessClosure ||
      /\b(?:fermee? administrativement|quels numeros appeler|comment .{0,40}prepare|accuse d.avoir|depuis deux mois)\b/.test(title)))
  ) {
    inclusion = { included: false, reportKind: 'unrelated', reason: 'Background coverage without an active public-safety event.' };
  } else if (PLANNED_ACTION_RE.test(normText) ||
    (!observedWeatherImpact && SCHEDULE_RE.test(normText) && (incidentClass !== 'unknown' || hasObservableConsequence(impact)))) {
    inclusion = {
      included: true,
      reportKind: 'planned_action',
      reason: `Planned public-impact action (${incidentClass}) included with scheduled status.`,
    };
  } else if (
    STANDALONE_RESOLUTION_RE.test(resolutionText) ||
    REOPENING_RE.test(normText) ||
    targetedLifecycle
  ) {
    inclusion = {
      included: true,
      reportKind: 'current_incident',
      reason: 'Explicit lifecycle update (resolution or reopening) included for incident tracking.',
    };
  } else if (incidentClass === 'unknown' && !hasObservableConsequence(impact)) {
    if (POLICY_NEWS_RE.test(normText)) {
      inclusion = {
        included: false,
        reportKind: 'general_policy',
        reason: 'General policy or political coverage without an active public-safety incident.',
      };
    } else {
      inclusion = {
        included: false,
        reportKind: 'unrelated',
        reason: 'No public-safety incident or observable disruption detected.',
      };
    }
  } else if (POLICY_NEWS_RE.test(normText) && !hasObservableConsequence(impact) && authority !== 'official') {
    inclusion = {
      included: false,
      reportKind: 'general_policy',
      reason: 'Policy discussion mentioning safety topics without observable public impact.',
    };
  } else {
    inclusion = {
      included: true,
      reportKind: 'current_incident',
      reason: `Active ${incidentClass} incident with observable public-safety impact.`,
    };
  }

  // Keep explicit evidence, historical exclusions and lifecycle handling intact.
  if (validTitle && !report.reportKindHint && decision &&
      !['historical_reference', 'correction', 'denial'].includes(inclusion.reportKind)) {
    if (decision === 'none') {
      inclusion = { included: false, reportKind: 'unrelated', reason: 'Both classifiers excluded this report.' };
    } else if (!inclusion.included) {
      inclusion = { included: true, reportKind: 'current_incident', reason: 'Both classifiers identified a current incident.' };
    }
  }

  const effectiveKind: ReportKind = inclusion.included
    ? inclusion.reportKind
    : inclusion.reportKind === 'unrelated'
      ? 'general_policy'
      : inclusion.reportKind;

  const severity = inclusion.included
    ? deriveSeverity(incidentClass, impact, effectiveKind, normText, false)
    : 'unknown';

  const lifecycleSignal = inclusion.included
    ? detectLifecycleSignal(report, effectiveKind, resolutionText)
    : null;

  return {
    reportId,
    inclusion,
    incidentClass,
    severity,
    authority,
    publisherFamily,
    isLowConfidenceSignal: false,
    impact,
    localizedText,
    lifecycleSignal,
    ...(syndicatedFrom ? { syndicatedFrom } : {}),
  };
}

export function computeCorroboration(
  reports: readonly RawIncidentReport[],
  classified: readonly ClassifiedReport[],
): { readonly corroboration: CorroborationSummary; readonly confidence: IncidentConfidence } {
  if (reports.length === 0) {
    return {
      corroboration: {
        independentFamilyCount: 0,
        totalReportCount: 0,
        families: [],
        hasOfficialConfirmation: false,
        hasLowConfidenceOnly: false,
      },
      confidence: 'low_unverified',
    };
  }

  const classifiedById = new Map<string, ClassifiedReport>();
  for (const c of classified) classifiedById.set(c.reportId, c);

  const nonLowConfidenceReports: RawIncidentReport[] = [];
  let hasOfficialConfirmation = false;
  for (const r of reports) {
    const c = classifiedById.get(asReportId(r.reportId));
    if (c?.lifecycleSignal === 'withdrawn' || c?.inclusion.reportKind === 'denial') continue;
    if (c?.authority === 'official') hasOfficialConfirmation = true;
    if (!c?.isLowConfidenceSignal) nonLowConfidenceReports.push(r);
  }

  if (nonLowConfidenceReports.length === 0) {
    const lowFamilies = [
      ...new Set(classified.map((c) => c.publisherFamily)),
    ].sort() as PublisherFamilyId[];
    return {
      corroboration: {
        independentFamilyCount: 0,
        totalReportCount: reports.length,
        families: lowFamilies,
        hasOfficialConfirmation: false,
        hasLowConfidenceOnly: classified.every((c) => c.isLowConfidenceSignal),
      },
      confidence: 'low_unverified',
    };
  }

  // Collapse syndicated copies across publisher-families, wire reprints,
  // explicit syndicationKey, and shared copy shingles.
  const syndicationInputs = nonLowConfidenceReports.map((r) => ({
    report: r,
    source: r.source,
    title: r.translatedTitle || r.title,
    snippet: r.translatedSummary || r.summary || '',
  }));

  const baseFamilyOf = (item: (typeof syndicationInputs)[number]): string => {
    const c = classifiedById.get(asReportId(item.report.reportId));
    if (c?.syndicatedFrom) return c.syndicatedFrom;
    return c?.publisherFamily ?? incidentPublisherFamily(item.report);
  };

  const wireAware = wireAwareFamilyFor(syndicationInputs, baseFamilyOf);
  const syndication = detectSyndication(syndicationInputs, wireAware, ({ report }) => {
    if ((report.language !== 'fr' && report.language !== 'en') || !report.title.trim()) return undefined;
    // Keep short copies subject to the same publisher and reprint guards as longer text.
    return JSON.stringify([incidentHeadlineKey(report.title, report.language), normalizeIncidentText(report.summary ?? '')]);
  });

  // Merge syndication families transitively so a family sharing a syndicationKey with
  // another family cannot re-enter as an independent source via a differently worded copy.
  const parent = new Map<string, string>();
  const findRoot = (fam: string): string => {
    let cur = fam;
    while (parent.has(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let node = fam;
    while (parent.has(node) && parent.get(node) !== cur) {
      const next = parent.get(node)!;
      parent.set(node, cur);
      node = next;
    }
    return cur;
  };
  const unionFamilies = (a: string, b: string): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra === rb) return;
    if (ra < rb) parent.set(rb, ra);
    else parent.set(ra, rb);
  };

  const domainOwner = new Map<string, string>();
  const keyOwner = new Map<string, string>();
  const itemFamilies: string[] = [];
  for (const item of syndicationInputs) {
    const synFam = syndication.familyOf(item) || baseFamilyOf(item);
    if (synFam && !parent.has(synFam)) parent.set(synFam, synFam);
    // Alternating verified and unverified labels on one article domain must
    // not count the configured feed and the verified owner independently.
    const domain = articleFamily(item.report);
    if (domain && synFam) {
      const prior = domainOwner.get(domain);
      if (prior) unionFamilies(prior, synFam);
      else domainOwner.set(domain, synFam);
    }
    const synKey = item.report.syndicationKey?.trim();
    if (synKey && synFam) {
      const existing = keyOwner.get(synKey);
      if (existing) {
        unionFamilies(existing, synFam);
      } else {
        keyOwner.set(synKey, synFam);
      }
    }
    if (synFam) itemFamilies.push(synFam);
  }

  const resolvedFamilies = new Set<PublisherFamilyId>();
  for (const fam of itemFamilies) {
    resolvedFamilies.add(asPublisherFamilyId(findRoot(fam)));
  }

  const families = [...resolvedFamilies].sort() as PublisherFamilyId[];
  const independentFamilyCount = families.length;

  let confidence: IncidentConfidence;
  if (hasOfficialConfirmation) {
    confidence = 'confirmed';
  } else if (independentFamilyCount >= 2) {
    confidence = 'corroborated';
  } else {
    confidence = 'single_source';
  }

  return {
    corroboration: {
      independentFamilyCount,
      totalReportCount: reports.length,
      families,
      hasOfficialConfirmation,
      hasLowConfidenceOnly: false,
    },
    confidence,
  };
}

export interface ClassificationFixture {
  readonly report: RawIncidentReport;
  readonly expectedIncluded: boolean;
  readonly expectedClass: IncidentClass;
  readonly highImpact?: boolean;
}

export interface CategoryMetrics {
  readonly category: IncidentClass;
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly precision: number;
  readonly recall: number;
}

export interface ClassificationEvaluation {
  readonly total: number;
  readonly inclusionAccuracy: number;
  readonly byCategory: Readonly<Record<string, CategoryMetrics>>;
  readonly highImpactMisses: readonly string[];
}

export function evaluateClassificationFixtures(
  fixtures: readonly ClassificationFixture[],
  nowMs?: number,
): ClassificationEvaluation {
  let inclusionCorrect = 0;
  const counts = new Map<IncidentClass, { tp: number; fp: number; fn: number }>();
  const ensure = (cat: IncidentClass) => {
    let entry = counts.get(cat);
    if (!entry) {
      entry = { tp: 0, fp: 0, fn: 0 };
      counts.set(cat, entry);
    }
    return entry;
  };
  const highImpactMisses: string[] = [];

  for (const fixture of fixtures) {
    const result = classifyReport(fixture.report, nowMs);
    if (result.inclusion.included === fixture.expectedIncluded) {
      inclusionCorrect += 1;
    }
    if (fixture.expectedIncluded && !result.inclusion.included && fixture.highImpact) {
      highImpactMisses.push(fixture.report.reportId);
    }
    if (fixture.expectedIncluded) {
      const expectedBucket = ensure(fixture.expectedClass);
      if (result.inclusion.included && result.incidentClass === fixture.expectedClass) {
        expectedBucket.tp += 1;
      } else {
        expectedBucket.fn += 1;
        if (result.inclusion.included) {
          ensure(result.incidentClass).fp += 1;
        }
      }
    } else if (result.inclusion.included) {
      ensure(result.incidentClass).fp += 1;
    }
  }

  const byCategory: Record<string, CategoryMetrics> = {};
  for (const [category, { tp, fp, fn }] of counts) {
    const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
    const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
    byCategory[category] = { category, tp, fp, fn, precision, recall };
  }

  return {
    total: fixtures.length,
    inclusionAccuracy: fixtures.length === 0 ? 0 : inclusionCorrect / fixtures.length,
    byCategory,
    highImpactMisses,
  };
}
