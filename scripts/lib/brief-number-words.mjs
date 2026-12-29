// Spelled cardinals and the nearby count/event role of a number, used by the
// brief translation number check. Conservative: an article that is also "one"
// is not a count, and a lone English "one" is a count only in a person-count
// construction that is not a speech act.

const PERSON = 'person';
const PERSON_KINDS = new Set([
  PERSON, 'man', 'woman', 'child', 'soldier', 'civilian', 'victim', 'official',
  'hostage', 'worker', 'officer', 'passenger', 'resident', 'protester',
  'militant', 'fighter', 'guard', 'police', 'student', 'patient', 'refugee',
  'migrant', 'prisoner', 'detainee', 'crew', 'pilot',
]);

const SPEECH_VERBS = new Set([
  'said', 'says', 'say', 'told', 'tells', 'tell', 'described', 'describes',
  'describe', 'reported', 'reports', 'report', 'announced', 'announces',
  'announce', 'stated', 'states', 'added', 'adds', 'noted', 'notes',
  'claimed', 'claims', 'warned', 'warns', 'asked', 'asks',
]);

const COUNT_NOUNS = new Set([
  'person', 'people', 'man', 'men', 'woman', 'women', 'child', 'children',
  'soldier', 'soldiers', 'civilian', 'civilians', 'victim', 'victims',
  'hostage', 'hostages', 'worker', 'workers', 'officer', 'officers',
  'passenger', 'passengers', 'resident', 'residents', 'protester', 'protesters',
  'militant', 'militants', 'fighter', 'fighters', 'guard', 'guards',
  'student', 'students', 'patient', 'patients', 'refugee', 'refugees',
  'migrant', 'migrants', 'prisoner', 'prisoners', 'detainee', 'detainees',
  'crew', 'pilot', 'pilots', 'fatality', 'fatalities', 'death', 'deaths',
  'body', 'bodies',
]);

const ONE_SKIP_AFTER = /^(?:of|another|another's|another’s|and|or|to|in|out|dozen|half|point)\b/i;
const ONE_AUXILIARIES = new Set(['has', 'have', 'had', 'was', 'were', 'is', 'are', 'been', 'being']);
const SPEECH_ADVERBS = new Set([
  'reportedly', 'allegedly', 'later', 'earlier', 'publicly', 'briefly', 'also',
  'separately', 'repeatedly', 'privately',
]);

/** Event and entity stems, scoped to the language being read. */
const ROLE_EVENTS = {
  en: {
    death: ['killed', 'killing', 'kill', 'kills', 'dead', 'died', 'dies', 'death', 'deaths', 'fatality', 'fatalities', 'slain'],
    injury: ['injured', 'injuring', 'injures', 'injury', 'injuries', 'wounded', 'wounding', 'wounds', 'hurt'],
    missing: ['missing'], arrested: ['arrested', 'detained'], displaced: ['displaced', 'evacuated'],
    rescued: ['pulled', 'rescued', 'saved'],
  },
  de: {
    death: ['getötet', 'tötet', 'tötete', 'töteten', 'tote', 'toten', 'toter', 'gestorben'],
    injury: ['verletzt', 'verletzte', 'verletzten', 'verletzter', 'verwundet', 'verwundete', 'verwundeten', 'verwundeter', 'schwerverletzt', 'schwerverletzte', 'schwerverletzten', 'schwerverletzter'],
    missing: ['vermisst'], arrested: ['festgenommen'], displaced: ['vertrieben'],
    rescued: ['gerettet'],
  },
  fr: {
    death: ['tué', 'tués', 'tuée', 'tuées', 'mort', 'morts', 'morte', 'mortes'],
    injury: ['blessé', 'blessés', 'blessée', 'blessées'],
    missing: ['disparu'], arrested: ['arrêté'], displaced: ['évacué'],
    rescued: ['sauvé'],
  },
  es: {
    death: ['muerto', 'muertos', 'muerta', 'muertas', 'mató', 'mataron'],
    injury: ['herido', 'heridos', 'herida', 'heridas'],
    missing: ['desaparecido'], arrested: ['detenido'],
  },
  it: {
    death: ['ucciso', 'uccisi', 'uccisa', 'uccise', 'morto', 'morti'],
    injury: ['ferito', 'feriti', 'ferita', 'ferite'],
  },
  pt: {
    death: ['morto', 'mortos', 'morta', 'mortas'],
    injury: ['ferido', 'feridos', 'ferida', 'feridas'],
  },
  ro: { death: ['mort', 'morți', 'ucis', 'uciși'], injury: ['rănit', 'răniți'] },
  nl: { death: ['dood', 'doden', 'gedood', 'dodelijk'], injury: ['gewond', 'gewonden'] },
  sv: { death: ['död', 'döda', 'dödade'], injury: ['skadad', 'skadade'] },
  pl: { death: ['zabity', 'zabici', 'zabitych', 'zginął', 'zginęli', 'śmierć'], injury: ['ranny', 'ranni', 'rannych'] },
  cs: { death: ['zabiti', 'mrtví', 'mrtvých', 'zemřel'], injury: ['zraněn', 'zranění', 'zraněných'] },
  hr: { death: ['poginuli', 'poginuo', 'mrtvi', 'ubijeni'], injury: ['ozlijeđeni', 'ozlijeđen'] },
  ru: {
    death: ['убит', 'убиты', 'убитых', 'погиб', 'погибли', 'погибших', 'мертв'],
    injury: ['ранен', 'ранены', 'раненых', 'пострадал', 'пострадали'],
  },
  uk: {
    death: ['вбитий', 'вбиті', 'загинув', 'загинули', 'загиблих'],
    injury: ['поранений', 'поранені', 'поранених'],
  },
  bg: { death: ['убит', 'убити', 'загинали', 'мъртви'], injury: ['ранен', 'ранени'] },
  el: { death: ['σκοτώθηκαν', 'νεκροί', 'νεκρός', 'θάνατοι'], injury: ['τραυματίες', 'τραυματίας', 'τραυματίστηκαν'] },
  hu: { death: ['meghalt', 'meghaltak', 'halott', 'halottak'], injury: ['megsérült', 'sérült', 'sérültek'] },
  tr: { death: ['öldü', 'öldürüldü', 'ölü', 'ölüler'], injury: ['yaralı', 'yaralandı', 'yaralandılar'] },
  ar: {
    death: ['قتل', 'قتلى', 'قتيل', 'مقتل', 'توفي', 'وفاة'],
    injury: ['مصاب', 'مصابين', 'جرحى', 'جريح', 'أصيب', 'إصابة'],
    missing: ['مفقود'], arrested: ['اعتقل'], displaced: ['نزوح'],
  },
  fa: { death: ['کشته', 'جان باخت'], injury: ['زخمی', 'مجروح'] },
  zh: {
    death: ['死亡', '丧生', '遇难', '身亡', '死去', '被杀'],
    injury: ['受伤', '伤者'], missing: ['失踪'], arrested: ['逮捕'], displaced: ['疏散'],
    rescued: ['救出'],
  },
  'zh-TW': {
    death: ['死亡', '喪生', '遇難', '身亡', '死去', '被殺'],
    injury: ['受傷', '傷者'], missing: ['失蹤'], arrested: ['逮捕'], displaced: ['疏散'],
    rescued: ['救出'],
  },
  ja: {
    death: ['死亡した', '死亡し', '死亡', '亡くなった', '殺害'],
    injury: ['負傷した', '負傷', 'けが', '怪我'], missing: ['失踪した', '失踪'],
    rescued: ['救出された', '救出'],
  },
  ko: {
    death: ['사망', '숨졌', '숨진', '사망자'], injury: ['부상', '다쳤', '다친'],
    missing: ['실종'],
  },
  th: { death: ['เสียชีวิต', 'เสียขีวิต', 'ตาย'], injury: ['บาดเจ็บ'] },
  vi: { death: ['thiệt mạng', 'tử vong', 'chết'], injury: ['bị thương', 'thương'] },
  hi: { death: ['मारे', 'मारा', 'मौत', 'मृत्यु'], injury: ['घायल'] },
  sw: { death: ['waliuawa', 'amekufa', 'kufa', 'waliokufa'], injury: ['walijeruhiwa', 'jeruhi'] },
};

const ROLE_ENTITIES = {
  en: {
    man: ['man', 'men'], woman: ['woman', 'women'], child: ['child', 'children'],
    soldier: ['soldier', 'soldiers'], civilian: ['civilian', 'civilians'],
    official: ['official', 'officials', 'spokesman', 'minister', 'witness', 'analyst'],
    victim: ['victim', 'victims'], person: ['person', 'people', 'persons', 'human', 'humans'],
  },
  de: {
    man: ['mann', 'mannes'], woman: ['frau', 'frauen'], child: ['kind', 'kinder'],
    soldier: ['soldat', 'soldaten'], civilian: ['zivilist'], victim: ['opfer'],
    person: ['person', 'personen', 'mensch', 'menschen'],
  },
  fr: {
    man: ['homme'], woman: ['femme'], child: ['enfant', 'enfants'],
    soldier: ['soldat'], victim: ['victime'], person: ['personne', 'personnes', 'gens'],
  },
  es: { man: ['hombre'], woman: ['mujer'], child: ['niño', 'niños'], soldier: ['soldado'], person: ['persona', 'personas', 'gente'] },
  it: { man: ['uomo'], woman: ['donna'], child: ['bambino'], person: ['persona', 'persone'] },
  pt: { man: ['homem'], person: ['pessoa', 'pessoas'] },
  pl: { man: ['mężczyzna'] },
  ru: { person: ['человек', 'человека', 'людей', 'люди'] },
  uk: { person: ['особа', 'людей'] },
  ar: {
    man: ['رجل'], woman: ['امرأة'], child: ['طفل', 'أطفال'], soldier: ['جندي', 'جنود'],
    civilian: ['مدني'], official: ['مسؤول'], victim: ['ضحية'], person: ['شخص', 'أشخاص', 'ناس'],
  },
  fa: { person: ['نفر', 'افراد'] },
  zh: { man: ['男'], woman: ['女'], child: ['儿童', '孩'], soldier: ['士兵'], civilian: ['平民'], official: ['官员'], person: ['人', '名'] },
  'zh-TW': { man: ['男'], woman: ['女'], child: ['兒童', '孩'], soldier: ['士兵'], civilian: ['平民'], official: ['官員'], person: ['人', '名'] },
  ja: { man: ['男性', '男'], woman: ['女性', '女'], child: ['子供', '子ども'], soldier: ['兵士'], civilian: ['民間人'], official: ['当局者'], victim: ['被害者'], person: ['人', '名'] },
  ko: { man: ['남자'], woman: ['여자'], child: ['아이'], soldier: ['군인'], civilian: ['민간인'], official: ['관계자'], person: ['명', '사람'] },
  th: { man: ['ชาย'], woman: ['หญิง'], child: ['เด็ก'], soldier: ['ทหาร'], civilian: ['พลเรือน'], official: ['เจ้าหน้าที่'], victim: ['เหยื่อ'], person: ['คน'] },
  vi: { person: ['người'] },
  hi: { person: ['व्यक्ति', 'लोग'] },
  sw: { person: ['mtu', 'watu'] },
};

const CJK_LANGS = new Set(['zh', 'zh-TW', 'ja', 'ko']);
const CJK_COUNTER_RE = /^(?:人|名|个|個|位|件|艘|架|辆|輛)/u;
const KO_COUNTER_RE = /^\s*(?:명|사람|개|대|척)/u;
const PERSON_COUNTERS = {
  ja: /^\s*(?:人|名)/u,
  ko: /^\s*(?:명|사람)/u,
  zh: /^\s*(?:人|名|位)/u,
  'zh-TW': /^\s*(?:人|名|位)/u,
  th: /^\s*คน/u,
};

const looseFold = (text) => text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
// Lower-casing Turkish İ leaves a combining dot (i̇ki), which is not a mark of the word.
const strictFold = (text) => text.normalize('NFC').toLowerCase().replace(/\u0307/g, '');
// In these languages a mark tells number words from ordinary ones: Hindi से is
// not सौ (100), Vietnamese bay (fly) is not bảy (7), Croatian što is not sto (100),
// Turkish ön (front) is not on (10) and uç (tip) is not üç (3).
const STRICT_LANGS = new Set(['hi', 'vi', 'hr', 'cs', 'pl', 'th', 'tr']);
const foldFor = (lang) => (STRICT_LANGS.has(lang) ? strictFold : looseFold);
const fold = looseFold;

function addForms(map, value, forms, f) {
  for (const form of forms) {
    if (!form) continue;
    map.set(f(form), value);
  }
}

function latinSpec({
  lang, units, teens = [], tens, hundred, scales, joins, oneArticles = [], extra = {},
}) {
  const f = foldFor(lang);
  const map = new Map();
  const list = (forms) => (Array.isArray(forms) ? forms : [forms]);
  units.forEach((forms, i) => addForms(map, i, list(forms), f));
  teens.forEach((forms, i) => addForms(map, i + 10, list(forms), f));
  tens.forEach((forms, i) => addForms(map, (i + 2) * 10, list(forms), f));
  addForms(map, 100, list(hundred), f);
  for (const [forms, value] of scales) addForms(map, value, list(forms), f);
  for (const [form, value] of Object.entries(extra)) map.set(f(form), value);
  return {
    lang,
    fold: f,
    map,
    joins: new Set(joins.map(f)),
    oneArticles: new Set(oneArticles.map(f)),
    scales: new Map(scales.flatMap(([forms, value]) => list(forms).map((form) => [f(form), value]))),
  };
}

function germanCompounds(map) {
  const unit = ['', 'ein', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun'];
  const tens = ['', '', 'zwanzig', 'dreißig', 'vierzig', 'fünfzig', 'sechzig', 'siebzig', 'achtzig', 'neunzig'];
  for (let t = 2; t <= 9; t += 1) {
    for (let u = 1; u <= 9; u += 1) {
      map.set(fold(`${unit[u]}und${tens[t]}`), t * 10 + u);
      if (t === 3) map.set(fold(`${unit[u]}unddreissig`), 30 + u);
      if (u === 5) map.set(fold(`funfund${tens[t]}`), t * 10 + 5);
    }
  }
}

function frenchCompounds(map) {
  const units = ['', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf'];
  for (let u = 1; u <= 9; u += 1) {
    map.set(fold(`soixante-${units[u]}`), 60 + u);
    map.set(fold(`soixante${units[u]}`), 60 + u);
    map.set(fold(`quatre-vingt-${units[u]}`), 80 + u);
    map.set(fold(`quatrevingt${units[u]}`), 80 + u);
  }
  map.set(fold('soixante-dix'), 70);
  map.set(fold('soixante-et-onze'), 71);
  const teens = ['dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize'];
  teens.forEach((w, i) => {
    map.set(fold(`soixante-${w}`), 70 + i);
    map.set(fold(`quatre-vingt-${w}`), 90 + i);
  });
  map.set(fold('quatre-vingts'), 80);
  map.set(fold('quatre-vingt'), 80);
}

const SPECS = {};

SPECS.de = latinSpec({
  lang: 'de',
  units: [['null'], ['eins', 'eine', 'einer', 'eines', 'einem', 'einen'], ['zwei'], ['drei'], ['vier'], ['fünf', 'funf'], ['sechs'], ['sieben'], ['acht'], ['neun']],
  teens: ['zehn', 'elf', ['zwölf', 'zwoelf'], 'dreizehn', 'vierzehn', 'fünfzehn', 'sechzehn', 'siebzehn', 'achtzehn', 'neunzehn'],
  tens: ['zwanzig', ['dreißig', 'dreissig'], 'vierzig', 'fünfzig', 'sechzig', 'siebzig', 'achtzig', 'neunzig'],
  hundred: ['hundert', 'einhundert'],
  scales: [[['tausend'], 1e3], [['million', 'millionen'], 1e6], [['milliarde', 'milliarden'], 1e9], [['billion', 'billionen'], 1e12]],
  joins: ['und'],
  oneArticles: ['eine', 'einer', 'eines', 'einem', 'einen', 'ein'],
});
germanCompounds(SPECS.de.map);
SPECS.de.map.set(fold('ein'), 1);

SPECS.nl = latinSpec({
  lang: 'nl',
  units: ['nul', ['een'], 'twee', 'drie', 'vier', 'vijf', 'zes', 'zeven', 'acht', 'negen'],
  teens: ['tien', 'elf', 'twaalf', 'dertien', 'veertien', 'vijftien', 'zestien', 'zeventien', 'achttien', 'negentien'],
  tens: ['twintig', 'dertig', 'veertig', 'vijftig', 'zestig', 'zeventig', 'tachtig', 'negentig'],
  hundred: ['honderd'],
  scales: [[['duizend'], 1e3], [['miljoen'], 1e6], [['miljard'], 1e9]],
  joins: ['en'],
  oneArticles: ['een'],
});

SPECS.sv = latinSpec({
  lang: 'sv',
  units: ['noll', ['en', 'ett'], 'två', 'tre', 'fyra', 'fem', 'sex', 'sju', 'åtta', 'nio'],
  teens: ['tio', 'elva', 'tolv', 'tretton', 'fjorton', 'femton', 'sexton', 'sjutton', 'arton', 'nitton'],
  tens: ['tjugo', 'trettio', 'fyrtio', 'femtio', 'sextio', 'sjuttio', 'åttio', 'nittio'],
  hundred: ['hundra', 'etthundra'],
  scales: [[['tusen'], 1e3], [['miljon', 'miljoner'], 1e6], [['miljard', 'miljarder'], 1e9]],
  joins: [],
  oneArticles: ['en', 'ett'],
});

SPECS.fr = latinSpec({
  lang: 'fr',
  units: [['zéro'], ['un', 'une'], ['deux'], ['trois'], ['quatre'], ['cinq'], ['six'], ['sept'], ['huit'], ['neuf']],
  teens: ['dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize', ['dix-sept', 'dixsept'], ['dix-huit', 'dixhuit'], ['dix-neuf', 'dixneuf']],
  tens: ['vingt', 'trente', 'quarante', 'cinquante', 'soixante'],
  hundred: ['cent', 'cents'],
  scales: [[['mille'], 1e3], [['million', 'millions'], 1e6], [['milliard', 'milliards'], 1e9]],
  joins: ['et'],
  oneArticles: ['un', 'une'],
});
frenchCompounds(SPECS.fr.map);

SPECS.es = latinSpec({
  lang: 'es',
  units: ['cero', ['uno', 'un', 'una'], 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve'],
  teens: ['diez', 'once', 'doce', 'trece', 'catorce', 'quince', ['dieciséis', 'dieciseis'], 'diecisiete', 'dieciocho', 'diecinueve'],
  tens: ['veinte', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'],
  hundred: ['cien', 'ciento'],
  scales: [[['mil'], 1e3], [['millón', 'millon', 'millones'], 1e6], [['millardo'], 1e9]],
  joins: ['y'],
  oneArticles: ['un', 'uno', 'una'],
  extra: {
    veintiuno: 21, veintiún: 21, veintiun: 21, veintidós: 22, veintidos: 22, veintitrés: 23, veintitres: 23,
    veinticuatro: 24, veinticinco: 25, veintiséis: 26, veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29,
  },
});

SPECS.it = latinSpec({
  lang: 'it',
  units: ['zero', ['uno', 'un', 'una'], 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'],
  teens: ['dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove'],
  tens: ['venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'],
  hundred: ['cento'],
  scales: [[['mila', 'mille'], 1e3], [['milione', 'milioni'], 1e6], [['miliardo', 'miliardi'], 1e9]],
  joins: [],
  oneArticles: ['un', 'uno', 'una'],
});
{
  const units = ['', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'];
  const tens = ['', '', 'venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'];
  for (let t = 2; t <= 9; t += 1) {
    for (let u = 1; u <= 9; u += 1) {
      const stem = u === 1 || u === 8 ? tens[t].slice(0, -1) : tens[t];
      SPECS.it.map.set(fold(`${stem}${units[u]}`), t * 10 + u);
    }
  }
}

SPECS.pt = latinSpec({
  lang: 'pt',
  units: ['zero', ['um', 'uma'], ['dois', 'duas'], ['três', 'tres'], 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove'],
  teens: ['dez', 'onze', 'doze', 'treze', ['catorze', 'quatorze'], 'quinze', ['dezesseis', 'dezasseis'], 'dezessete', 'dezoito', 'dezenove'],
  tens: ['vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'],
  hundred: ['cem', 'cento'],
  scales: [[['mil'], 1e3], [['milhão', 'milhao', 'milhões', 'milhoes'], 1e6], [['bilhão', 'bilhao', 'bilhões'], 1e9]],
  joins: ['e'],
  oneArticles: ['um', 'uma'],
});

SPECS.ro = latinSpec({
  lang: 'ro',
  units: ['zero', ['unu', 'un', 'o'], ['doi', 'două', 'doua'], 'trei', 'patru', 'cinci', ['șase', 'sase'], ['șapte', 'sapte'], 'opt', ['nouă', 'noua']],
  teens: ['zece', 'unsprezece', 'doisprezece', 'treisprezece', 'paisprezece', 'cincisprezece', 'șaisprezece', 'șaptesprezece', 'optsprezece', 'nouăsprezece'],
  tens: ['douăzeci', 'treizeci', 'patruzeci', 'cincizeci', 'șaizeci', 'șaptezeci', 'optzeci', 'nouăzeci'],
  hundred: ['sută', 'suta'],
  scales: [[['mie', 'mii'], 1e3], [['milion', 'milioane'], 1e6], [['miliard', 'miliarde'], 1e9]],
  joins: ['și', 'si', 'de'],
  oneArticles: ['un', 'o', 'unu'],
});

SPECS.pl = latinSpec({
  lang: 'pl',
  units: ['zero', ['jeden', 'jedna', 'jedno'], ['dwa', 'dwie'], 'trzy', 'cztery', 'pięć', 'sześć', 'siedem', 'osiem', 'dziewięć'],
  teens: ['dziesięć', 'jedenaście', 'dwanaście', 'trzynaście', 'czternaście', 'piętnaście', 'szesnaście', 'siedemnaście', 'osiemnaście', 'dziewiętnaście'],
  tens: ['dwadzieścia', 'trzydzieści', 'czterdzieści', 'pięćdziesiąt', 'sześćdziesiąt', 'siedemdziesiąt', 'osiemdziesiąt', 'dziewięćdziesiąt'],
  hundred: ['sto'],
  scales: [[['tysiąc', 'tysiące', 'tysięcy'], 1e3], [['milion', 'miliony', 'milionów'], 1e6], [['miliard', 'miliardy'], 1e9]],
  joins: [],
  oneArticles: [],
});

SPECS.cs = latinSpec({
  lang: 'cs',
  units: ['nula', ['jeden', 'jedna', 'jedno'], ['dva', 'dvě', 'dve'], ['tři', 'tri'], ['čtyři', 'ctyri'], ['pět', 'pet'], ['šest', 'sest'], 'sedm', 'osm', ['devět', 'devet']],
  teens: ['deset', 'jedenáct', 'dvanáct', 'třináct', 'čtrnáct', 'patnáct', 'šestnáct', 'sedmnáct', 'osmnáct', 'devatenáct'],
  tens: ['dvacet', 'třicet', 'čtyřicet', 'padesát', 'šedesát', 'sedmdesát', 'osmdesát', 'devadesát'],
  hundred: ['sto'],
  scales: [[['tisíc', 'tisíce'], 1e3], [['milion', 'miliony', 'milión'], 1e6], [['miliarda', 'miliardy'], 1e9]],
  joins: [],
  oneArticles: [],
});

SPECS.hr = latinSpec({
  lang: 'hr',
  units: ['nula', ['jedan', 'jedna', 'jedno'], ['dva', 'dvije'], 'tri', ['četiri', 'cetiri'], 'pet', ['šest', 'sest'], 'sedam', 'osam', 'devet'],
  teens: ['deset', 'jedanaest', 'dvanaest', 'trinaest', 'četrnaest', 'petnaest', 'šesnaest', 'sedamnaest', 'osamnaest', 'devetnaest'],
  tens: ['dvadeset', 'trideset', 'četrdeset', 'pedeset', 'šezdeset', 'sedamdeset', 'osamdeset', 'devedeset'],
  hundred: ['sto'],
  scales: [[['tisuća', 'tisuće', 'tisuću'], 1e3], [['milijun', 'milijuna'], 1e6], [['milijarda', 'milijarde'], 1e9]],
  joins: [],
  oneArticles: [],
});

SPECS.hu = latinSpec({
  lang: 'hu',
  units: ['nulla', 'egy', ['kettő', 'ketto', 'két', 'ket'], ['három', 'harom'], ['négy', 'negy'], ['öt', 'ot'], 'hat', ['hét', 'het'], 'nyolc', 'kilenc'],
  teens: [['tíz', 'tiz'], 'tizenegy', 'tizenkettő', 'tizenhárom', 'tizennégy', 'tizenöt', 'tizenhat', 'tizenhét', 'tizennyolc', 'tizenkilenc'],
  tens: [['húsz', 'husz'], 'harminc', 'negyven', 'ötven', 'hatvan', 'hetven', 'nyolcvan', 'kilencven'],
  hundred: ['száz', 'szaz'],
  scales: [[['ezer'], 1e3], [['millió', 'millio'], 1e6], [['milliárd', 'milliard'], 1e9]],
  joins: [],
  oneArticles: ['egy'],
});

SPECS.tr = latinSpec({
  lang: 'tr',
  units: ['sıfır', 'bir', 'iki', 'üç', 'dört', 'beş', 'altı', 'yedi', 'sekiz', 'dokuz'],
  teens: [],
  tens: [],
  hundred: 'yüz',
  scales: [[['bin'], 1e3], [['milyon'], 1e6], [['milyar'], 1e9]],
  joins: [],
  oneArticles: ['bir'],
});
[['on', 10], ['yirmi', 20], ['otuz', 30], ['kırk', 40], ['elli', 50], ['altmış', 60], ['yetmiş', 70], ['seksen', 80], ['doksan', 90]]
  .forEach(([w, n]) => SPECS.tr.map.set(SPECS.tr.fold(w), n));

SPECS.vi = latinSpec({
  lang: 'vi',
  units: ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'],
  teens: [],
  tens: [],
  hundred: ['trăm'],
  scales: [[['nghìn', 'ngàn'], 1e3], [['triệu'], 1e6], [['tỷ', 'tỉ'], 1e9]],
  joins: ['lẻ'],
  oneArticles: ['một'],
  // lăm is five after a ten (hai mươi lăm, 25).
  extra: { mười: 10, lăm: 5 },
});
// mươi makes the unit before it a ten: hai mươi is 20. After it, mốt is one
// and tư is four (hai mươi mốt, 21); alone they are other words (thứ tư, Wednesday).
SPECS.vi.tenWord = 'mươi';
SPECS.vi.afterTen = { mốt: 1, tư: 4 };
// thứ makes an ordinal: thứ ba is Tuesday, not three.
SPECS.vi.ordinalBefore = /(?:^|[^\p{L}])thứ\s+$/iu;

SPECS.sw = latinSpec({
  lang: 'sw',
  units: ['sifuri', 'moja', 'mbili', 'tatu', 'nne', 'tano', 'sita', 'saba', 'nane', 'tisa'],
  teens: [],
  tens: [],
  hundred: ['mia'],
  scales: [[['elfu'], 1e3], [['milioni'], 1e6], [['bilioni'], 1e9]],
  joins: ['na'],
  oneArticles: [],
});
['ishirini', 'thelathini', 'arobaini', 'hamsini', 'sitini', 'sabini', 'themanini', 'tisini']
  .forEach((w, i) => SPECS.sw.map.set(fold(w), (i + 2) * 10));
SPECS.sw.map.set(fold('kumi'), 10);

function slavicCyrillic(lang, units, teens, tens, hundred, scales) {
  return latinSpec({ lang, units, teens, tens, hundred, scales, joins: ['и', 'і', 'й'], oneArticles: [] });
}

SPECS.ru = slavicCyrillic(
  'ru',
  ['ноль', ['один', 'одна', 'одно'], ['два', 'две'], 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'],
  ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'],
  ['двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'],
  ['сто'],
  [[['тысяча', 'тысячи', 'тысяч'], 1e3], [['миллион', 'миллиона', 'миллионов'], 1e6], [['миллиард', 'миллиарда', 'миллиардов'], 1e9]],
);
SPECS.uk = slavicCyrillic(
  'uk',
  ['нуль', ['один', 'одна', 'одне'], ['два', 'дві'], 'три', 'чотири', ['пʼять', "п'ять"], 'шість', 'сім', 'вісім', ['девʼять', "дев'ять"]],
  ['десять', 'одинадцять', 'дванадцять', 'тринадцять', 'чотирнадцять', 'пʼятнадцять', 'шістнадцять', 'сімнадцять', 'вісімнадцять', 'девʼятнадцять'],
  ['двадцять', 'тридцять', 'сорок', 'пʼятдесят', 'шістдесят', 'сімдесят', 'вісімдесят', 'девʼяносто'],
  ['сто'],
  [[['тисяча', 'тисячі', 'тисяч'], 1e3], [['мільйон', 'мільйона', 'мільйонів'], 1e6], [['мільярд'], 1e9]],
);
SPECS.bg = slavicCyrillic(
  'bg',
  ['нула', ['един', 'една', 'едно'], ['два', 'две'], 'три', 'четири', 'пет', 'шест', 'седем', 'осем', 'девет'],
  ['десет', 'единадесет', 'дванадесет', 'тринадесет', 'четиринадесет', 'петнадесет', 'шестнадесет', 'седемнадесет', 'осемнадесет', 'деветнадесет'],
  ['двадесет', 'тридесет', 'четиридесет', 'петдесет', 'шестдесет', 'седемдесет', 'осемдесет', 'деветдесет'],
  ['сто'],
  [[['хиляда', 'хиляди'], 1e3], [['милион', 'милиона'], 1e6], [['милиард'], 1e9]],
);

SPECS.el = latinSpec({
  lang: 'el',
  units: ['μηδέν', ['ένα', 'ένας', 'μία', 'μια'], ['δύο', 'δυο'], ['τρία', 'τρεις'], ['τέσσερα', 'τέσσερις'], 'πέντε', 'έξι', ['επτά', 'εφτά'], ['οκτώ', 'οχτώ'], ['εννέα', 'εννιά']],
  teens: ['δέκα', 'έντεκα', 'δώδεκα', 'δεκατρία', 'δεκατέσσερα', 'δεκαπέντε', 'δεκαέξι', 'δεκαεπτά', 'δεκαοκτώ', 'δεκαεννέα'],
  tens: ['είκοσι', 'τριάντα', 'σαράντα', 'πενήντα', 'εξήντα', 'εβδομήντα', 'ογδόντα', 'ενενήντα'],
  hundred: ['εκατό'],
  scales: [[['χίλια', 'χιλιάδες'], 1e3], [['εκατομμύριο', 'εκατομμύρια'], 1e6], [['δισεκατομμύριο'], 1e9]],
  joins: ['και'],
  oneArticles: ['ένα', 'ένας', 'μία', 'μια'],
});
SPECS.el.map.set(fold('τρία'), 3);
SPECS.el.map.set(fold('τρεις'), 3);

function arabicLike(units, tens, hundred, scales, joins, oneArticles) {
  const spec = latinSpec({ lang: 'ar', units, teens: [], tens, hundred, scales, joins, oneArticles });
  // 11-19
  const teenUnits = units.slice(1, 10);
  teenUnits.forEach((forms, i) => {
    for (const form of (Array.isArray(forms) ? forms : [forms])) {
      spec.map.set(fold(`${form} عشر`), i + 11);
      spec.map.set(fold(`${form}عشر`), i + 11);
    }
  });
  spec.map.set(fold('عشر'), 10);
  spec.map.set(fold('عشرة'), 10);
  return spec;
}

SPECS.ar = arabicLike(
  [
    ['صفر'],
    ['واحد', 'واحدة', 'أحد', 'احد', 'إحدى', 'احدى'],
    ['اثنان', 'اثنين', 'اثنتان', 'اثنتين', 'اثنا'],
    ['ثلاثة', 'ثلاث'],
    ['أربعة', 'اربعة', 'أربع', 'اربع'],
    ['خمسة', 'خمس'],
    ['ستة', 'ست'],
    ['سبعة', 'سبع'],
    ['ثمانية', 'ثماني', 'ثمان'],
    ['تسعة', 'تسع'],
  ],
  [
    ['عشرون', 'عشرين'],
    ['ثلاثون', 'ثلاثين'],
    ['أربعون', 'اربعون', 'أربعين', 'اربعين'],
    ['خمسون', 'خمسين'],
    ['ستون', 'ستين'],
    ['سبعون', 'سبعين'],
    ['ثمانون', 'ثمانين'],
    ['تسعون', 'تسعين'],
  ],
  ['مئة', 'مائة', 'مئه'],
  [[['ألف', 'الف', 'آلاف', 'الاف'], 1e3], [['مليون', 'ملايين'], 1e6], [['مليار', 'مليارات'], 1e9]],
  ['و'],
  [],
);

// Units that count only in a compound: the ordinals of السابعة والأربعين (47th) and
// الثانية عشرة (12th), alone a rank or "second", and the "two" of اثني عشر (twelve),
// alone spelled like "ethnic".
const AR_ORDINAL_UNITS = new Map([
  'حادي', 'ثاني', 'ثالث', 'رابع', 'خامس', 'سادس', 'سابع', 'ثامن', 'تاسع',
].flatMap((form, i) => [[fold(form), i + 1], [fold(`${form}ة`), i + 1]]));
const AR_TWELVE_RE = /^[وفبلك]?اثن(?:ي|تا|تي)$/u;

/** The unit at token i when it starts such a compound: its value, and whether it is an ordinal. */
function arabicCompoundUnit(text, tokens, i) {
  const word = fold(tokens[i].word);
  const twelve = AR_TWELVE_RE.test(word);
  const value = twelve ? 2 : AR_ORDINAL_UNITS.get(word.replace(/^[وفبلك]?ال/u, ''));
  const next = value && tokens[i + 1];
  if (!next || !/^\s+$/u.test(text.slice(tokens[i].end, next.start))) return undefined;
  const nextWord = fold(next.word);
  const ten = SPECS.ar.map.get(nextWord.replace(/^وال/u, ''));
  const joins = nextWord.startsWith('وال') ? !twelve && ten >= 20 && ten < 100 : ten === 10;
  return joins ? { value, ordinal: !twelve } : undefined;
}

SPECS.fa = latinSpec({
  lang: 'fa',
  units: [
    ['صفر'], ['یک', 'يه'], ['دو'], ['سه'], ['چهار'], ['پنج'], ['شش'], ['هفت'], ['هشت'], ['نه'],
  ],
  teens: ['ده', 'یازده', 'دوازده', 'سیزده', 'چهارده', 'پانزده', 'شانزده', 'هفده', 'هجده', 'نوزده'],
  tens: ['بیست', 'سی', 'چهل', 'پنجاه', 'شصت', 'هفتاد', 'هشتاد', 'نود'],
  hundred: ['صد', 'یکصد'],
  scales: [[['هزار'], 1e3], [['میلیون'], 1e6], [['میلیارد'], 1e9]],
  joins: ['و'],
  oneArticles: ['یک'],
});

const HI_1_100 = [
  '', 'एक', 'दो', 'तीन', 'चार', 'पाँच', 'छह', 'सात', 'आठ', 'नौ', 'दस',
  'ग्यारह', 'बारह', 'तेरह', 'चौदह', 'पंद्रह', 'सोलह', 'सत्रह', 'अठारह', 'उन्नीस', 'बीस',
  'इक्कीस', 'बाईस', 'तेईस', 'चौबीस', 'पच्चीस', 'छब्बीस', 'सत्ताईस', 'अट्ठाईस', 'उनतीस', 'तीस',
  'इकतीस', 'बत्तीस', 'तैंतीस', 'चौंतीस', 'पैंतीस', 'छत्तीस', 'सैंतीस', 'अड़तीस', 'उनतालीस', 'चालीस',
  'इकतालीस', 'बयालीस', 'तैंतालीस', 'चौवालीस', 'पैंतालीस', 'छियालीस', 'सैंतालीस', 'अड़तालीस', 'उनचास', 'पचास',
  'इक्यावन', 'बावन', 'तिरेपन', 'चौवन', 'पचपन', 'छप्पन', 'सत्तावन', 'अट्ठावन', 'उनसठ', 'साठ',
  'इकसठ', 'बासठ', 'तिरेसठ', 'चौंसठ', 'पैंसठ', 'छियासठ', 'सड़सठ', 'अड़सठ', 'उनहत्तर', 'सत्तर',
  'इकहत्तर', 'बहत्तर', 'तिहत्तर', 'चौहत्तर', 'पचहत्तर', 'छिहत्तर', 'सतहत्तर', 'अठहत्तर', 'उनासी', 'अस्सी',
  'इक्यासी', 'बयासी', 'तिरासी', 'चौरासी', 'पचासी', 'छियासी', 'सत्तासी', 'अट्ठासी', 'नवासी', 'नब्बे',
  'इक्यानवे', 'बानवे', 'तिरानवे', 'चौरानवे', 'पचानवे', 'छियानवे', 'सत्तानवे', 'अट्ठानवे', 'निन्यानवे', 'सौ',
];
SPECS.hi = latinSpec({
  lang: 'hi',
  units: [], teens: [], tens: [], hundred: ['सौ'],
  scales: [[['हज़ार', 'हजार'], 1e3], [['लाख'], 1e5], [['करोड़', 'करोड'], 1e7]],
  joins: [], oneArticles: [],
});
HI_1_100.forEach((w, i) => { if (w) SPECS.hi.map.set(SPECS.hi.fold(w), i); });
SPECS.hi.map.set(SPECS.hi.fold('पांच'), 5);

SPECS.th = latinSpec({
  lang: 'th',
  units: ['ศูนย์', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า'],
  teens: [],
  tens: [],
  hundred: ['ร้อย'],
  scales: [[['พัน'], 1e3], [['หมื่น'], 1e4], [['แสน'], 1e5], [['ล้าน'], 1e6]],
  joins: [],
  oneArticles: [],
});
SPECS.th.map.set(SPECS.th.fold('สิบ'), 10);
SPECS.th.map.set(SPECS.th.fold('ยี่สิบ'), 20);
SPECS.th.map.set(SPECS.th.fold('เอ็ด'), 1);

const CJK_DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9, 영: 0,
};
const CJK_SCALES = { 十: 10, 십: 10, 百: 100, 백: 100, 千: 1e3, 천: 1e3, 万: 1e4, 萬: 1e4, 만: 1e4, 亿: 1e8, 億: 1e8, 억: 1e8, 兆: 1e12, 조: 1e12 };

function tokenizeLatin(text) {
  const tokens = [];
  const re = /\p{L}[\p{L}\p{M}'’'-]+|\p{L}/gu;
  for (const m of text.matchAll(re)) tokens.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  return tokens;
}

function parseCjkNumber(run) {
  // A run with no scale is positional: 二五 is 25 and 二〇二六 is 2026.
  // Consecutive pairs such as 一二 are approximations, not one count.
  if (![...run].some((ch) => ch in CJK_SCALES)) {
    const digits = [...run];
    if (!digits.length || digits.some((ch) => !(ch in CJK_DIGITS))) return null;
    if (digits.length === 2 && digits.every((ch) => CJK_DIGITS[ch] > 0)
      && Math.abs(CJK_DIGITS[digits[0]] - CJK_DIGITS[digits[1]]) === 1) return null;
    return Number(digits.map((ch) => CJK_DIGITS[ch]).join(''));
  }
  // Keep completed 万/億/兆 groups in `total`. Multiplying the running sum
  // again on a later large scale turned 一億二千万 into 1,000,020,010,000.
  let total = 0;
  let section = 0;
  let current = 0;
  let seen = false;
  for (const ch of run) {
    if (ch in CJK_DIGITS) {
      current = CJK_DIGITS[ch];
      seen = true;
    } else if (ch in CJK_SCALES) {
      const scale = CJK_SCALES[ch];
      // A bare scale means one (万 stands for ten thousand), but a zero coefficient after a
      // finished small scale must stay zero (二千 + 万 = 2000万, not 2001万).
      const coeff = current || (section ? 0 : 1);
      if (scale >= 1e4) {
        section = (section + coeff) * scale;
        total += section;
        section = 0;
        current = 0;
      } else {
        section += coeff * scale;
        current = 0;
      }
      seen = true;
    } else return null;
  }
  return seen ? total + section + current : null;
}

function extractCjk(text, lang) {
  const out = [];
  const re = lang === 'ko'
    ? /[영일이삼사오육칠팔구십백천만억조]+/gu
    : /[零〇一二两兩三四五六七八九十百千万萬亿億兆]+/gu;
  for (const m of text.matchAll(re)) {
    const raw = m[0];
    const after = text.slice(m.index + raw.length);
    const before = text.slice(Math.max(0, m.index - 1), m.index);
    // Scale characters attached to a digit (300万) are read by the digit parser.
    if (/^\d$/.test(before) && /^[万萬亿億千百兆조만억천백]+$/.test(raw)) continue;
    // 三月 is March, not three.
    if (/^[月월]$/u.test(after) && raw.length <= 2) continue;
    // Korean number syllables also spell ordinary words (사이 in 밤사이, 구조 in 구조됐다).
    // A run must be a whole Hangul token, or be followed by a counter.
    if (lang === 'ko') {
      const prev = text[m.index - 1] ?? '';
      const next = text[m.index + raw.length] ?? '';
      if (/[가-힣]/u.test(prev)) continue;
      const counted = KO_COUNTER_RE.test(after) || PERSON_COUNTERS.ko.test(after);
      if (/[가-힣]/u.test(next) && !counted) continue;
      const hasScale = /[십백천만억조]/u.test(raw);
      if (!hasScale && !counted) continue;
    }
    // 数十人 and 几百 are "dozens" and "hundreds", not ten and a hundred.
    if (lang !== 'ko' && /[数數几幾]$/u.test(text.slice(0, m.index))) continue;
    // A run of scales alone is often a word: 十分 is "very", 千万 is "be sure to".
    // It is a count before a counter (十人) or a unit of time (十分钟, 百年).
    if (lang !== 'ko' && [...raw].every((ch) => ch in CJK_SCALES)
      && !PERSON_COUNTERS[lang]?.test(after) && !CJK_COUNTER_RE.test(after) && !CJK_DURATION_RE.test(after)) continue;
    // Lone 一/일 is usually not a count unless a person counter follows.
    if ((raw === '一' || raw === '일') && !PERSON_COUNTERS[lang]?.test(after)) continue;
    // A lone CJK digit needs a counter; compounds such as 七十 do not.
    if (lang !== 'ko' && raw.length === 1 && CJK_DIGITS[raw] > 0 && CJK_DIGITS[raw] < 10
      && !PERSON_COUNTERS[lang]?.test(after) && !CJK_COUNTER_RE.test(after)) continue;
    const value = parseCjkNumber(raw);
    if (value == null || value === 0) continue;
    if (/\d\s*$/.test(text.slice(0, m.index))) continue;
    out.push({ value, start: m.index, end: m.index + raw.length, spelled: true });
  }
  return out;
}

const CJK_DURATION_RE = /^(?:分钟|分鐘|分間|年|天|日|小时|小時|時間|岁|歲|歳)/u;

const THAI_FORMS = [
  'ศูนย์', 'หนึ่ง', 'สอง', 'สาม', 'สี่', 'ห้า', 'หก', 'เจ็ด', 'แปด', 'เก้า',
  'สิบ', 'ยี่สิบ', 'เอ็ด', 'ร้อย', 'พัน', 'หมื่น', 'แสน', 'ล้าน',
].sort((a, b) => b.length - a.length);

function thaiValue(form) {
  return SPECS.th.map.get(SPECS.th.fold(form));
}

const THAI_COUNTER_RE = /^(?:คน|ชั่วโมง|ราย|นาย|ศพ)/u;

function thaiRunEnds(text, end) {
  const rest = text.slice(end);
  // A finished number may end the text, meet punctuation, or take a counter.
  // A following Thai letter means the match was only a prefix (สี่ vs สถานการณ์).
  return !rest || /^[\s\d\p{P}\p{S}]/u.test(rest) || THAI_COUNTER_RE.test(rest);
}

function extractThai(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const hit = THAI_FORMS.find((w) => text.startsWith(w, i));
    if (!hit) { i += 1; continue; }
    // Thai writes no spaces, so a number must start a token, be a compound of
    // several number words (สิบสอง), or take a counter (สองคน). The run is parsed
    // first: deciding on its first word alone read สิบสอง (12) as สอง (2).
    const bounded = i === 0 || /[\s\d]/.test(text[i - 1]);
    // Parse a Thai run: units, tens, สิบ, เอ็ด, and a remainder after ร้อย/พัน.
    let j = i;
    let forms = 0;
    let total = 0;
    let current = 0;
    let last = '';
    let scale = 0;
    while (j < text.length) {
      const next = THAI_FORMS.find((w) => text.startsWith(w, j));
      if (!next) break;
      const n = thaiValue(next);
      if (n == null) break;
      // Thai writes 30-90 as unit + สิบ (สามสิบ), and 11 as สิบเอ็ด.
      if (n === 10) {
        if (last === 'unit' && current >= 2 && current <= 9) { current *= 10; last = 'ten'; }
        else if (last === 'scale' || !last) { current = 10; last = 'ten'; }
        else break;
      } else if (n >= 20 && n < 100 && n % 10 === 0) { current += n; last = 'ten'; }
      else if (n < 10) {
        if (last === 'ten' || last === 'scale' || !last) { current += n; last = 'unit'; }
        else break;
      } else if (n >= 100) {
        // พัน then ล้าน is one billion: multiply the finished section.
        // A smaller following scale stays a remainder (พัน then ร้อย).
        if (last === 'scale' && current === 0 && n > scale) total *= n;
        else total += (current || 1) * n;
        current = 0;
        last = 'scale';
        scale = n;
      } else break;
      j += next.length;
      forms += 1;
    }
    const value = total + current;
    const counted = THAI_COUNTER_RE.test(text.slice(j));
    // Forms are matched in the original text, so start/end already index it.
    if (j > i && value > 0 && (bounded || forms >= 2 || counted) && thaiRunEnds(text, j)) {
      out.push({ value, start: i, end: j, spelled: true });
      i = j;
    } else i += 1;
  }
  return out;
}

function tokenValue(spec, token) {
  const folded = spec.fold(token.word.replace(/[-'’]/g, ''));
  if (spec.map.has(folded)) return spec.map.get(folded);
  const hyphen = spec.fold(token.word);
  if (spec.map.has(hyphen)) return spec.map.get(hyphen);
  // Arabic accusative alef and attached و/ف/ب/ل/ك/ال. Fold first so tanween is gone.
  const acc = folded.replace(/ا$/u, '');
  if (acc !== folded && spec.map.has(acc)) return spec.map.get(acc);
  // Weekdays are not counts: الأحد is Sunday, and الاثنين is Monday ("the two").
  const weekday = folded.replace(/^[وفبلك]/u, '');
  if (/^(?:ال)?(?:أحد|احد|اثنين|إثنين|ثلاثاء|أربعاء|اربعاء|خميس|جمعة|سبت)$/u.test(weekday)
    && /ال/u.test(weekday)) return undefined;
  const noAl = folded.replace(/^ال/u, '');
  if (noAl !== folded && spec.map.has(noAl)) return spec.map.get(noAl);
  const proclitic = folded.replace(/^[وفبلك]/u, '');
  if (proclitic !== folded && spec.map.has(proclitic)) return spec.map.get(proclitic);
  const procliticAl = proclitic.replace(/^ال/u, '');
  if (procliticAl !== folded && spec.map.has(procliticAl)) return spec.map.get(procliticAl);
  const procliticAcc = proclitic.replace(/ا$/u, '');
  if (procliticAcc !== folded && spec.map.has(procliticAcc)) return spec.map.get(procliticAcc);
  return undefined;
}

/** Joined number words form one compound only for tens/teens, hundreds, or scales. */
function canJoinCompound(prev, next) {
  if (prev == null || next == null) return false;
  if (prev >= 100 || next >= 100) return true;
  const unit = (n) => n >= 1 && n <= 9;
  const teenBase = (n) => n === 10;
  const tens = (n) => n >= 20 && n < 100 && n % 10 === 0;
  // French counts 71-79 and 91-99 from sixty and eighty: soixante et onze.
  const frenchTeen = (prev === 60 || prev === 80) && next >= 10 && next <= 19;
  return frenchTeen
    || (unit(prev) && (tens(next) || teenBase(next)))
    || (unit(next) && (tens(prev) || teenBase(prev)));
}

// Each form counts only when `after` matches the text after it and `notBefore`
// does not match the text before it. Keys are folded (Romanian nouă folds to noua).
const AMBIGUOUS = {
  // neuf is also "new" (un quartier neuf).
  fr: { neuf: { after: /^\s+(?!(?:de|du|des|et|à|au|aux|en|dans|pour|par|sur|avec|qui|que|ou)(?!\p{L}))\p{L}/iu } },
  // yüz is also "face" (yüz yüze).
  tr: { yüz: { after: /^\s+(?!yüz)\p{L}/iu } },
  // نه is also "no".
  fa: { نه: { after: /^\s*(?:نفر|تن)(?!\p{L})/u } },
  // nouă is also "new" (o nouă explozie, noua lege).
  ro: { noua: { after: /^\s+\p{L}/u, notBefore: /(?:^|[^\p{L}])(?:o|un|a|al|cea|cel|cele|această|acesta|aceasta)\s+$/iu } },
  // venti is also "winds" (forti venti).
  it: { venti: { after: /^\s+\p{L}/u, notBefore: /(?:^|[^\p{L}])(?:forti|deboli|freddi|caldi|violenti|i|dei|dai|ai|nei|sui|coi|questi|quei)\s+$/iu } },
  // hét is also "week" (a hét végén, egy hét).
  hu: { het: { notBefore: /(?:^|[^\p{L}])(?:a|e|ez|az|egy|jövő|múlt|előző|következő|minden)\s+$/iu } },
};

/**
 * The few words before `at`. The checks that read it look back a word or two,
 * so a bounded tail keeps a long text linear. A partial first word is dropped.
 */
function beforeToken(text, at) {
  if (at <= 48) return text.slice(0, at);
  return text.slice(at - 48, at).replace(/^\S*\s/u, ' ');
}

function extractLatin(text, spec) {
  const tokens = tokenizeLatin(text);
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const compound = spec.lang === 'ar' ? arabicCompoundUnit(text, tokens, i) : undefined;
    const first = compound?.value ?? tokenValue(spec, tokens[i]);
    if (first == null) continue;
    if (spec.ordinalBefore?.test(beforeToken(text, tokens[i].start))) continue;
    // Article "one" is not a count.
    if (first === 1 && spec.oneArticles.has(spec.fold(tokens[i].word)) && tokenValue(spec, tokens[i + 1] ?? { word: '' }) == null) {
      continue;
    }
    let value = 0;
    let current = 0;
    let end = i;
    let usedScale = 1;
    let saw = false;
    let lastNum = null;
    let pendingJoin = false;
    for (let j = i; j < tokens.length; j += 1) {
      const between = j === i ? '' : text.slice(tokens[j - 1].end, tokens[j].start);
      const foldedTok = spec.fold(tokens[j].word);
      const procliticJoin = [...spec.joins].some((join) => {
        if (!foldedTok.startsWith(join)) return false;
        const rest = foldedTok.slice(join.length).replace(/^ال/u, '');
        return spec.map.has(rest) || spec.map.has(foldedTok.slice(join.length));
      });
      if (j > i && !/^[\s-]*$/.test(between) && !spec.joins.has(foldedTok) && !procliticJoin) break;
      if (j > i && spec.joins.has(foldedTok)) { pendingJoin = true; continue; }
      if (j > i && foldedTok === spec.tenWord && lastNum >= 1 && lastNum <= 9) {
        current += lastNum * 9;
        lastNum *= 10;
        end = j;
        continue;
      }
      const afterTen = lastNum >= 20 && lastNum < 100 && lastNum % 10 === 0 ? spec.afterTen?.[foldedTok] : undefined;
      const n = (j === i ? compound?.value : afterTen) ?? tokenValue(spec, tokens[j]);
      if (n == null) break;
      // Joined or not, two number words are one number only as a compound:
      // Vietnamese "năm năm" is five years, not ten.
      if (j > i && lastNum != null && !canJoinCompound(lastNum, n)) break;
      pendingJoin = false;
      if (n >= 1e3) {
        // "mil millones" / "mila miliardi": a larger scale multiplies the smaller one.
        if (usedScale > 1 && n > usedScale && current === 0 && value > 0) value *= n;
        else {
          current = (current || 1) * n;
          value += current;
        }
        current = 0;
        usedScale = n;
      } else if (n === 100) {
        current = (current || 1) * 100;
      } else {
        current += n;
      }
      saw = true;
      lastNum = n;
      end = j;
    }
    if (!saw) continue;
    value += current;
    // Zero is also "not" (Vietnamese không) and never stands in for a count.
    if (value === 0) {
      i = end;
      continue;
    }
    // Skip a lone article that survived.
    if (value === 1 && spec.oneArticles.has(spec.fold(tokens[i].word)) && end === i) {
      i = end;
      continue;
    }
    // A word that is also an ordinary word counts only where a count stands:
    // French "neuf" is also "new", Turkish "yüz" also "face", Persian "نه" also "no".
    const ambiguous = end === i && AMBIGUOUS[spec.lang]?.[spec.fold(tokens[i].word)];
    if (ambiguous && ((ambiguous.after && !ambiguous.after.test(text.slice(tokens[i].end)))
      || ambiguous.notBefore?.test(beforeToken(text, tokens[i].start)))) {
      i = end;
      continue;
    }
    // A bare scale word ("mil", "milioni", "mii") belongs to a neighbouring digit.
    if (value >= 1e3 && end === i && spec.scales.has(spec.fold(tokens[i].word))) {
      i = end;
      continue;
    }
    // "3 mil millones" / "3 mila miliardi": the scale phrase belongs to the digit.
    if (/\d\s*$/.test(beforeToken(text, tokens[i].start))) {
      i = end;
      continue;
    }
    // "واحدة من" is "one of", not a count.
    if (value === 1 && /^\s*من(?!\p{L})/u.test(text.slice(tokens[end].end))) {
      i = end;
      continue;
    }
    // "آن واحد", "يوم واحد", "مليون واحد": not a count of one.
    if (value === 1 && /(?:^|[^\p{L}])(?:يوم|أسبوع|شهر|عام|ساعة|سنة|ليلة|آن|وقت|ألف|مليون|مليار)\s+$/u.test(beforeToken(text, tokens[i].start))) {
      i = end;
      continue;
    }
    // "جنديين اثنين" is one dual, already read by WORD_NUMBERS.
    if (value === 2 && /(?:ين|ان)\s*$/u.test(beforeToken(text, tokens[i].start))) {
      i = end;
      continue;
    }
    out.push({
      value,
      start: tokens[i].start,
      end: tokens[end].end,
      spelled: true,
      scaled: usedScale >= 1e3,
      ordinal: compound?.ordinal === true,
    });
    i = end;
  }
  return out;
}

function isRoleLetter(ch) {
  return Boolean(ch && /[\p{L}\p{M}]/u.test(ch));
}

function roleBoundary(folded, at, len, lang) {
  if (isRoleLetter(folded[at + len])) return false;
  const before = folded[at - 1];
  if (!isRoleLetter(before)) return true;
  if (lang !== 'ar' && lang !== 'fa') return false;
  if ('وفبلك'.includes(before)) return !isRoleLetter(folded[at - 2]);
  return folded.slice(Math.max(0, at - 2), at) === 'ال' && !isRoleLetter(folded[at - 3]);
}

function foldMap(text, f) {
  let folded = '';
  const origAt = [];
  for (let i = 0; i < text.length; ) {
    const ch = String.fromCodePoint(text.codePointAt(i));
    const piece = f(ch);
    for (let k = 0; k < piece.length; k += 1) origAt.push(i);
    folded += piece;
    i += ch.length;
  }
  origAt.push(text.length);
  return { folded, origAt };
}

function spanDist(abs, absEnd, span) {
  if (absEnd <= span.start) return span.start - absEnd;
  if (abs >= span.end) return abs - span.end;
  return 0;
}

export const EN_UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
export const EN_TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const EN_COUNT_WORDS = new Set([...EN_UNITS, ...EN_TENS, 'hundred', 'thousand', 'million', 'billion']);

/** Where the text's counts sit, digits and number words. Compute once per text and pass to roleOf. */
export function countSpans(text, lang) {
  const spans = [...text.matchAll(/\d+/g)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  if (lang === 'en') {
    const words = englishWords(text);
    for (const [k, w] of words.entries()) {
      // "A man was killed and two were injured": the article counts the man,
      // so "killed" is his role, not the role of the two.
      if ((w.word === 'a' || w.word === 'an') && COUNT_NOUNS.has(words[k + 1]?.word)) {
        spans.push({ start: w.start, end: w.end });
        continue;
      }
      if (!EN_COUNT_WORDS.has(w.word)) continue;
      // "One of them" is not a count, so it must not own the following label.
      if (w.word === 'one' && !isCountedOne(text, w.start, w.end, words)) continue;
      spans.push({ start: w.start, end: w.end });
    }
    return spans;
  }
  for (const n of spelledWithoutRoles(text, lang)) spans.push({ start: n.start, end: n.end });
  // "Ein Mann wurde getötet und zwei wurden verletzt": the article counts the man.
  const spec = SPECS[lang];
  const nouns = new Set(Object.values(ROLE_ENTITIES[lang] ?? {}).flat().map((stem) => spec?.fold(stem)));
  if (spec?.oneArticles.size && nouns.size) {
    const tokens = tokenizeLatin(text);
    tokens.forEach((t, k) => {
      if (spec.oneArticles.has(spec.fold(t.word)) && nouns.has(spec.fold(tokens[k + 1]?.word ?? ''))) {
        spans.push({ start: t.start, end: t.end });
      }
    });
  }
  return spans;
}

function nearestLabel(text, start, end, lang, tables, spans) {
  // A short window: the counted noun or verb sits next to the number.
  // A wider window lets the other casualty in "2 killed and 3 injured" leak across.
  const table = tables[lang];
  if (!table) return undefined;
  let windowStart = Math.max(0, start - 18);
  let windowEnd = Math.min(text.length, end + 18);
  // Finish a word the window cut would otherwise truncate ("injured").
  while (windowStart > 0 && isRoleLetter(text[windowStart - 1]) && isRoleLetter(text[windowStart])) windowStart -= 1;
  while (windowEnd < text.length && isRoleLetter(text[windowEnd - 1]) && isRoleLetter(text[windowEnd])) windowEnd += 1;
  const slice = text.slice(windowStart, windowEnd);
  // Distances use original indexes. NFKD expands Hangul, so folded offsets run long.
  const f = foldFor(lang);
  const { folded, origAt } = foldMap(slice, f);
  const spaced = !CJK_LANGS.has(lang) && lang !== 'th';
  // Thai puts the role before its count: เสียชีวิต 4 บาดเจ็บ 11.
  const labelLeads = lang === 'th';
  let best = null;
  for (const [label, stems] of Object.entries(table)) {
    for (const stem of stems) {
      const needle = f(stem.trim());
      if (!needle) continue;
      let from = 0;
      while (from < folded.length) {
        const at = folded.indexOf(needle, from);
        if (at < 0) break;
        // Spaced languages match whole words, so French "dit" is not English "additional".
        // Arabic and Persian may attach و/ف/ب/ل/ك or ال to the stem (وإصابة).
        if (spaced && !roleBoundary(folded, at, needle.length, lang)) {
          from = at + 1;
          continue;
        }
        const origStart = origAt[at] ?? 0;
        const origEnd = origAt[Math.min(at + needle.length, origAt.length - 1)] ?? slice.length;
        const abs = windowStart + origStart;
        const absEnd = windowStart + origEnd;
        const after = abs >= end;
        const dist = absEnd <= start ? start - absEnd : after ? abs - end : 0;
        // A compound count is several word spans ("two hundred"). Those spans
        // still belong to the number whose role is being read.
        const sameCount = (span) => span.start >= start && span.end <= end;
        // A label between two counts belongs to the count in its own clause.
        // A role that leads the next count (死亡3, إصابة 3) stays with that count.
        // A role that follows the previous count (7人死亡, killed and) stays there.
        const before = spans.filter((span) => span.end <= abs).sort((a, b) => b.end - a.end)[0];
        const next = spans.filter((span) => span.start >= absEnd).sort((a, b) => a.start - b.start)[0];
        if (before && next) {
          const clauseBreak = /[,，、;；]/;
          const gap = (from, to) => text.slice(from, to);
          const immediate = (part) => /^[\s人名명]*$/u.test(part) || /^\s*คน\s*$/u.test(part);
          // A following clock is not the count a casualty role belongs to.
          const timeCount = (span) => /^(?::\d{2}|\s*(?:[ap]\.?m\.?|uhr)\b)/i.test(text.slice(span.end));
          // Approximation words may bridge only when the role starts a clause.
          // "killed around 3" stays with the earlier count; "ومقتل نحو 3" leads 3.
          const clauseStart = /(?:^|[,，、;；]|\b(?:and|und|or|oder|et)\s+|[وف]\s*)$/iu.test(text.slice(0, abs));
          const leads = (part) => {
            if (timeCount(next)) return false;
            if (immediate(part)) return true;
            return clauseStart && immediate(part.replace(/نحو|حوالي|قرابة|أكثر\s+من|ما\s+لا\s+يقل\s+عن|nearly|about|around|over|approximately|almost|roughly/giu, ' '));
          };
          const beforeBroken = clauseBreak.test(gap(before.end, abs));
          const afterBroken = clauseBreak.test(gap(absEnd, next.start));
          const leadsNext = leads(gap(absEnd, next.start));
          const followsPrev = immediate(gap(before.end, abs));
          let owner = before;
          if (labelLeads) owner = timeCount(next) ? before : next;
          else if (afterBroken && !beforeBroken) owner = before;
          else if (leadsNext && (beforeBroken || !followsPrev)) owner = next;
          if (!sameCount(owner)) {
            from = at + needle.length;
            continue;
          }
        } else if (spans.some((span) => !sameCount(span) && spanDist(abs, absEnd, span) < dist)) {
          from = at + needle.length;
          continue;
        }
        // Prefer the role that follows the number ("3 killed", "3 Tote", "3人死亡"),
        // or precedes it in Thai, and one in the number's own clause:
        // "Keine Toten, 3 Menschen wurden verletzt" counts the injured.
        const between = after ? text.slice(end, abs) : text.slice(absEnd, start);
        const rank = dist * 2 + (after === labelLeads ? 1 : 0) + (/[,，、;；.。:]/u.test(between) ? 100 : 0);
        if (!best || rank < best.rank || (rank === best.rank && needle.length > best.len)) {
          best = { label, dist, rank, len: needle.length };
        }
        from = at + needle.length;
      }
    }
  }
  return best && best.dist <= 18 ? best.label : undefined;
}

export function roleOf(text, start, end, lang, spans = countSpans(text, lang)) {
  return {
    event: nearestLabel(text, start, end, lang, ROLE_EVENTS, spans),
    entity: nearestLabel(text, start, end, lang, ROLE_ENTITIES, spans),
  };
}

export function rolesCompatible(a, b) {
  if (a?.event && b?.event && a.event !== b.event) return false;
  if (a?.entity && b?.entity && a.entity !== b.entity) {
    const personA = PERSON_KINDS.has(a.entity);
    const personB = PERSON_KINDS.has(b.entity);
    if (!(personA && personB && (a.entity === PERSON || b.entity === PERSON))) return false;
  }
  return true;
}

function englishWords(source) {
  return [...source.matchAll(/[A-Za-z]+(?:'[A-Za-z]+)?/g)].map((m) => ({
    word: m[0].toLowerCase().replace(/['’]s$/, ''),
    start: m.index,
    end: m.index + m[0].length,
  }));
}

/** Both numbers name a role (an event or a counted entity), and the roles do not conflict. */
export function rolesAgree(a, b) {
  return Boolean((a.event || a.entity) && (b.event || b.entity)) && rolesCompatible(a, b);
}

/** Whether a lone English "one" is a person or casualty count, not a pronoun or a speaker. */
export function isCountedOne(source, start, end, words = englishWords(source)) {
  const i = words.findIndex((w) => w.start === start || (w.start <= start && w.end >= end));
  if (i < 0) return false;
  const prev = words[i - 1]?.word;
  const next = words[i + 1]?.word;
  const next2 = words[i + 2]?.word;
  if (prev === 'no' || prev === 'every' || next === 'another' || (prev === 'one' && words[i].word === 'another')) return false;
  if (next && ONE_SKIP_AFTER.test(next)) return false;
  // "One man described" / "one man has described" is a speaker, not a casualty count.
  if (next && COUNT_NOUNS.has(next)) {
    let k = i + 2;
    while (words[k] && (ONE_AUXILIARIES.has(words[k].word) || SPEECH_ADVERBS.has(words[k].word))) k += 1;
    return !(words[k] && SPEECH_VERBS.has(words[k].word));
  }
  if (next === 'of') return false;
  if (['killed', 'dead', 'died', 'injured', 'wounded', 'hurt', 'missing'].includes(next)) return true;
  if (['killing', 'injuring', 'kills', 'injures', 'wounds'].includes(prev) || ['killed', 'wounded'].includes(prev)) return true;
  if (next2 && COUNT_NOUNS.has(next2) && ['more', 'other', 'additional'].includes(next)) return true;
  return false;
}

export function personCounterAfter(text, end, lang) {
  const re = PERSON_COUNTERS[lang];
  return Boolean(re && re.test(text.slice(end)));
}

function spelledWithoutRoles(text, lang) {
  if (!text || !lang || lang === 'en') return [];
  if (CJK_LANGS.has(lang)) return extractCjk(text, lang);
  if (lang === 'th') return extractThai(text);
  const spec = SPECS[lang];
  if (!spec) return [];
  const found = extractLatin(text, spec);
  // Vietnamese "năm" is both 5 and "year".
  return lang === 'vi' ? found.filter((n) => keepViNumber(text, n, spec)) : found;
}

export function extractSpelledNumbers(text, lang) {
  const found = spelledWithoutRoles(text, lang);
  const spans = countSpans(text, lang);
  return found.map((n) => ({ ...n, ...roleOf(text, n.start, n.end, lang, spans) }));
}

function keepViNumber(text, n, spec) {
  const word = spec.fold(text.slice(n.start, n.end));
  if (word !== 'năm') return true;
  const after = text.slice(n.end);
  const next = spec.fold((after.match(/^\s*(\p{L}+)/u) || [])[1] || '');
  if (['người', 'mươi', 'trăm', 'nghìn', 'ngàn', 'triệu', 'tỷ', 'tỉ'].includes(next)) return true;
  if (/^\s*\d/.test(after)) return true;
  const before = text.slice(0, n.start);
  const prev = spec.fold((before.match(/(\p{L}+)\s*$/u) || [])[1] || '');
  if (spec.map.has(prev) || /\d\s*$/.test(before)) return true;
  return false;
}

export { PERSON_COUNTERS };
