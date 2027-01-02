import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { classifyReport } from '../server/worldmonitor/incidents/classify.ts';

function classify(title: string, summary = '') {
  return classifyReport({
    reportId: 'fr', language: 'fr', source: 'Presse locale',
    publishedAt: Date.UTC(2026, 11, 15), title, summary,
  });
}

it('recognizes independent French accounts of violence without requiring fusillade', () => {
  for (const title of [
    'Des coups de feu tirés dans le 10e arrondissement de Paris',
    'Un homme ouvre le feu en pleine rue',
    'Ce que l’on sait sur l’homme qui a ouvert le feu à Paris',
    'Un policier touché par balle à Paris',
    'Paris. Un policier blessé par balle, le tireur se suicide',
    'Il blesse un policier par balle et se suicide',
    'Une vidéo montre les tirs au fusil contre des policiers',
    'Braquage d’une bijouterie à Saint-Genis-Laval',
    'Un septuagénaire braqué, violenté et séquestré',
    'Une surveillante tuée à l’arme blanche',
    'Une surveillante tuée de plusieurs coups de couteau',
    'Trois pompiers et un policier agressés à une station de tram',
    'Rennes : un étudiant agressé dans la rue',
    'Lille : une lycéenne agressée par un individu',
    'Nantes : une lycéenne vient d’être agressée dans la rue',
    'Nantes : la présidente de l’université agressée en plein centre-ville',
  ]) {
    const result = classify(title);
    assert.equal(result.inclusion.reportKind, 'current_incident', title);
    assert.equal(result.incidentClass, 'security_threat', title);
  }
});

it('ignores negated assault claims without discarding separate events', () => {
  for (const phrase of ['n’a pas été', 'n’a jamais été', 'nie avoir été', 'ne serait pas', 'n’est pas', 'affirme ne pas avoir été',
    'n’a pas été violemment', 'n’a jamais été physiquement']) {
    const result = classify('Nantes : la présidente ' + phrase + ' agressée en centre-ville');
    assert.equal(result.inclusion.included, false, phrase);
  }
  for (const title of ['Nantes : personne n’a été agressée dans la rue', 'Nantes : aucune femme n’a été agressée dans la rue']) {
    assert.equal(classify(title).inclusion.included, false, title);
  }
  assert.equal(classify('Nantes : elle n’a pas été agressée dans la rue mais une femme a été agressée').incidentClass, 'security_threat');
});

it('does not report advice or past testimony as a current street assault', () => {
  for (const title of [
    'Nantes : que faire si vous êtes agressé dans la rue ?',
    'Nantes : des cours de self-défense pour ne plus avoir peur d’être agressée dans la rue',
    'Lyon : agressé dans la rue en 2023, il attend toujours son indemnisation',
    'Strasbourg : agressée dans la rue il y a un an, elle raconte son combat',
  ]) assert.equal(classify(title).inclusion.included, false, title);
});

it('keeps a current attack when the suspect faces an imminent hearing', () => {
  for (const title of [
    'Attaque au couteau à Nantes : trois blessés, le suspect sera jugé lundi',
    'Attaque au couteau ce matin à Nantes : le suspect sera jugé en janvier',
    'Attaque au couteau cette nuit à Nantes : trois blessés, le suspect sera jugé en janvier',
    'Attaque au couteau la nuit dernière à Nantes : le suspect sera jugé en janvier',
    'Nantes : le suspect sera jugé en janvier après l’attaque au couteau de la nuit dernière',
    'Nantes : le suspect sera jugé en janvier pour l’incendie survenu hier soir dans un immeuble',
    'Attaque au couteau hier soir à Nantes : le suspect sera jugé en janvier',
    'Nantes : hier soir, une attaque au couteau a fait trois blessés, le suspect sera jugé en janvier',
    'Hier à Nantes, une attaque au couteau a fait trois blessés : le suspect sera jugé en janvier',
    'Attaque au couteau à Nantes hier soir : le suspect sera jugé en janvier',
    'Incendie dans un immeuble à Nantes : 3 morts, le suspect sera jugé en comparution immédiate',
  ]) assert.equal(classify(title).inclusion.reportKind, 'current_incident', title);
  assert.equal(classify('Coups de feu à Nantes : un homme sera jugé en 2027').inclusion.reportKind, 'historical_reference');
  assert.equal(classify('Coups de feu à Nantes : il sera jugé en janvier, a annoncé hier le parquet').inclusion.reportKind, 'historical_reference');
  assert.equal(classify('Nantes : hier le parquet annonce que le suspect sera jugé en janvier pour l’attaque au couteau').inclusion.reportKind, 'historical_reference');
  assert.equal(classify('Nantes : il sera jugé en janvier pour l’attaque au couteau, a annoncé le parquet la nuit dernière').inclusion.reportKind, 'historical_reference');
  assert.equal(classify('Saint-Étienne. Projet d’attentat pendant les Jeux olympiques : le suspect sera jugé en janvier',
    'Il sera jugé en janvier à Paris.').inclusion.reportKind, 'historical_reference');
});

it('excludes business closures without suppressing emergency closures', () => {
  assert.equal(classify('Fermeture définitive de la plus grosse association de Saint-Laurent-du-Var',
    'Fermeture des huit sites après la liquidation judiciaire prononcée par le tribunal de Grasse.').inclusion.included, false);
  assert.equal(classify('Rhône. Fermeture « brutale » d’Eurocast Lyon : 90 emplois seront supprimés',
    'Un plan social avec la fermeture du site.').inclusion.included, false);
  assert.equal(classify('Fermeture du site après une fuite de gaz : 90 emplois menacés',
    'Les salariés ont été évacués.').inclusion.included, true);
  const outage = 'Fermeture du site après une panne : 90 emplois seront supprimés';
  const jobs = 'Fermeture du site : 90 emplois seront supprimés';
  assert.equal(classify(jobs + ', le responsable sera jugé en janvier').inclusion.reportKind, 'historical_reference');
  assert.equal(classify(jobs, 'Le tribunal est près des écoles. Les usines sont fermées.').inclusion.included, false);
  assert.equal(classify(jobs, 'Les écoles du quartier sont fermées').inclusion.included, true);
  for (const summary of ['Les écoles de Nantes sont fermées', 'L’hôpital de Nantes est fermé',
    'Les écoles de La Rochelle sont fermées', 'L’hôpital d’Angers est fermé']) {
    assert.equal(classify(jobs, summary).inclusion.included, true, summary);
  }
  assert.equal(classify(jobs, 'Le site est sans électricité').inclusion.included, true);
  assert.equal(classify(outage).inclusion.included, true);
  for (const title of [outage, jobs]) {
    const result = classify(title, 'Le site est privé de courant.');
    assert.deepEqual(result.impact.disruptedServices, ['power']);
    assert.equal(result.inclusion.included, true, title);
  }
});

it('excludes court dates and proposed openings without losing current incidents', () => {
  assert.equal(classify('Attentat déjoué à Saint-Étienne : trois hommes seront jugés en 2027 à Paris').inclusion.reportKind, 'historical_reference');
  assert.equal(classify('Lyon. Et si l’Office du tourisme revenait dans le quartier ? Ce projet pourrait voir le jour', 'Il pourrait ouvrir au musée Gadagne').inclusion.included, false);
  assert.equal(classify('Lyon. Incendie au musée : un projet de réouverture pourrait voir le jour').inclusion.included, true);
  const evacuation = classify('Lyon. Le musée pourrait ouvrir ses portes demain après l’intervention des pompiers',
    'Un incendie a nécessité l’évacuation de 50 personnes ce matin.');
  assert.equal(evacuation.impact.evacuation, 'ordered');
  assert.equal(evacuation.inclusion.reportKind, 'current_incident');
  const proposal = 'Lyon. Ce projet pourrait voir le jour au musée';
  const history = 'Le bâtiment avait été évacué en 2024 après un incendie.';
  for (const past of ['Le bâtiment a été évacué ce matin du 15 décembre 2024.',
    'Le musée a été évacué puis reconstruit en 2024.',
    'Le musée a été évacué, puis il a été reconstruit en 2024.',
    'Les salles ont été évacuées, ensuite elles ont été entièrement rénovées en 2024.',
    'Le musée ouvert depuis le 15 décembre 2020 a été évacué le 15 décembre 2024.',
    'Le musée a été évacué puis entièrement reconstruit en 2024.',
    'La salle a été évacuée avant d’être rénovée en 2024.',
    'La salle a été évacuée avant d’être entièrement rénovée en 2024.',
    'Le musée érigé en 1921 a été évacué puis reconstruit le 15 décembre 2024.',
    'Le musée agrandi en 2023 a été évacué ce matin du 15 décembre 2024.',
    'En 2024, le musée a été évacué ce matin après un incendie.']) {
    assert.equal(classify(proposal, past).inclusion.included, false, past);
  }
  assert.equal(classify(proposal, 'Le musée inauguré le 15 décembre 2024 a été évacué en urgence ce matin.').impact.evacuation, 'ordered');
  for (const summary of [
    'Le musée agrandi en 2024 a été évacué ce matin.',
    'Le musée reconstruit en 2024 a été évacué ce matin.',
    'Le musée érigé en 1921 a été évacué ce matin.',
    'Le musée ouvert depuis le 15 décembre 2024 a été évacué ce matin.',
    'Le musée a été évacué ce matin, puis ils ont rejoint une salle ouverte depuis le 15 décembre 2024.',
    'Le musée a été évacué ce matin, puis les visiteurs ont été accueillis dans une salle rénovée en 2024.',
    'Le musée a été évacué ce matin, puis les visiteurs ont été accueillis dans une salle entièrement rénovée en 2024.',
    'Évacuation du musée construit en 1921 ce matin.',
    'La salle reconstruite le 15 décembre 2024 a été évacuée ce matin.',
  ]) {
    const current = classify(proposal, summary);
    assert.equal(current.impact.evacuation, 'ordered', summary);
    assert.equal(current.inclusion.reportKind, 'current_incident', summary);
  }
  assert.equal(classify(proposal, history).inclusion.included, false);
  assert.equal(classify(proposal, 'En 2024, un incendie a nécessité l’évacuation de 50 personnes.').inclusion.included, false);
  assert.equal(classify(proposal, 'Le bâtiment avait été évacué après un incendie.').inclusion.included, false);
  assert.equal(classify(proposal, 'Il y a dix ans, 50 personnes ont été évacuées du bâtiment.').inclusion.included, false);
  assert.equal(classify('Lyon. L’ancien hôtel pourrait ouvrir ses portes en janvier', 'Le bâtiment avait été évacué après un incendie.').inclusion.included, false);
  assert.equal(classify(proposal, history + ' Ce matin, 50 personnes ont été évacuées.').inclusion.included, true);
  for (const timing of ['ce matin', 'en urgence ce matin', 'par les pompiers ce soir']) {
    const current = classify(proposal, 'Le bâtiment construit en 2024 a été évacué ' + timing + '.');
    assert.equal(current.inclusion.reportKind, 'current_incident', timing);
    assert.equal(current.impact.evacuation, 'ordered', timing);
  }
  assert.equal(classify('Lyon. Ce projet pourrait voir le jour au musée',
    'Un point touristique pourrait ouvrir ses portes à la suite de l’incendie').inclusion.included, false);
});

it('keeps a venue closed today when the report says it could open later', () => {
  for (const [title, summary] of [
    ['Paris. Le musée du Louvre pourrait ouvrir ses portes cet après-midi', 'Le musée est fermé depuis ce matin.'],
    ['Paris. Le musée du Louvre pourrait ouvrir ses portes cet après-midi', 'Le musée est touché par une grève du personnel.'],
    ['Nantes. Le musée pourrait ouvrir ses portes mercredi après une panne', 'Le bâtiment est privé de courant.'],
  ]) assert.equal(classify(title, summary).inclusion.reportKind, 'current_incident', summary);
  for (const summary of ['Le musée est fermé depuis 2019.', 'En 2024, une grève avait touché le musée.']) {
    assert.equal(classify('Paris. Le musée du Louvre pourrait ouvrir ses portes en janvier', summary).inclusion.included, false, summary);
  }
});

it('distinguishes harbour and building fires from forest fires and industrial fires', () => {
  for (const title of [
    'Hyères. Plusieurs bateaux détruits par les flammes dans le port',
    'Un incendie ravage trois bateaux à Hyères',
    'Hyères : plusieurs bateaux ont brûlé cette nuit',
    'Un feu ravage le garage d’une maison',
    'Une voiture dévorée par les flammes en centre-ville',
  ]) {
    assert.equal(classify(title).incidentClass, 'fire', title);
  }
  for (const title of [
    'Un incendie ravage une usine à Lyon',
    'Incendie dans un entrepôt à Lille',
    'Incendie dans une raffinerie près de Marseille',
  ]) {
    assert.equal(classify(title).incidentClass, 'industrial_accident', title);
  }
  assert.equal(classify('Incendie de forêt à Hyères').incidentClass, 'hazard_weather');
  assert.equal(classify('Incendie dans un immeuble, 30 habitants évacués').impact.evacuation, 'ordered');
  assert.equal(classify('Évacuation d’un lycée à Nice').inclusion.included, true);
});

it('connects disruption to the affected transport service', () => {
  for (const [title, service] of [
    ['Le trafic ferroviaire très fortement perturbé entre Nice et Monaco', 'rail'],
    ['Métros et funiculaires encore perturbés ce mardi', 'rail'],
    ['Lyon. Le tram T6 coupé', 'rail'],
    ['La route départementale fermée après un accident', 'road'],
    ['Guémar. Jusqu’à 10 km de bouchons sur la RD83 après un accident', 'road'],
    ["Blotzheim. Deux blessés légers et plus de six kilomètres de bouchon après une collision sur l'A35", 'road'],
    ['Deux avions entrent en collision à l’aéroport', 'air'],
  ] as const) {
    const result = classify(title);
    assert.equal(result.incidentClass, 'transport_disruption', title);
    assert.deepEqual(result.impact.disruptedServices, [service], title);
  }
});

it('rejects background stories even when the excerpt contains incident cues', () => {
  for (const [title, summary] of [
    ['Strasbourg. Grève pour une « prime canicule »', 'Les agents de la mairie réclament une prime.'],
    ['Tempête politique à la mairie de Nice'],
    ['Une avalanche de critiques après le débat'],
    ['Séisme électoral à Paris'],
    ['Météo : une tempête annoncée pour demain'],
    ['Risque de canicule la semaine prochaine'],
    ['Bretagne. Condamné à trois ans de prison', 'Une fusillade avait fait 2 blessés.'],
    ['Il écope de cinq ans de prison ferme après un braquage'],
    ['$content.TitleNoTags', 'Fusillade à Paris'],
    ['Procès en appel de l’attentat à la basilique de Nice'],
    ['Procès du braquage de la bijouterie'],
    ['Deux policiers jugés pour violences', 'Des coups de feu avaient été tirés.'],
    ['Ain. Un an après l’incendie industriel, les familles témoignent'],
    ['Ain. Le 15 décembre 2025, une explosion frappe la ville', 'Un immeuble évacué.'],
    ['Victime d’un malaise, une personne évacuée par hélicoptère'],
    ['Un hôtel fermé administrativement par la mairie'],
    ['Loire. La station de Chalmazel ouvre dès samedi', 'La station va ouvrir sa saison après avoir frôlé la fermeture définitive.'],
    ['Une explosion des prix des péages'],
    ['Un feu vert pour le projet du port'],
    ['…', 'Fusillade à Paris'],
    ['', 'Incendie industriel à Lyon'],
  ] as const) {
    assert.equal(classify(title, summary).inclusion.included, false, title);
  }
  assert.equal(classify('Prison de Lille-Annœullin bloquée après un incendie', 'Mobilisation syndicale').incidentClass, 'civil_unrest');
  const warning = classify('Vigilance orange : tempête prévue demain');
  assert.equal(warning.incidentClass, 'hazard_weather');
  assert.equal(warning.inclusion.included, true);
  assert.equal(classify('Strasbourg. Grève des trains pour la prime canicule').incidentClass, 'transport_disruption');
});

it('retains observed storm impacts when recovery is forecast', () => {
  const storm = classify('Tempête à Nice : un mort, reprise du trafic prévue demain');
  assert.equal(storm.inclusion.reportKind, 'current_incident');
  assert.equal(storm.incidentClass, 'hazard_weather');
  assert.equal(storm.lifecycleSignal, 'active');
});

it('retains a current road closure when only the reopening is forecast', () => {
  const closure = classify('Tempête à Nice : fermeture de l’autoroute, réouverture prévue demain');
  assert.equal(closure.inclusion.reportKind, 'current_incident');
  assert.equal(closure.lifecycleSignal, 'active');
  assert.equal(classify('Tempête à Nice : fermeture envisagée de l’autoroute, réouverture prévue vendredi').inclusion.included, false);
  assert.equal(classify('Tempête prévue demain : fermeture de l’autoroute envisagée').inclusion.included, false);
});

it('retains a school evacuation after a medical incident', () => {
  const school = classify('Un lycée évacué à Nice après un malaise');
  assert.equal(school.inclusion.reportKind, 'current_incident');
  assert.equal(school.impact.evacuation, 'ordered');
});

it('distinguishes future reopening language from confirmed recovery', () => {
  for (const forecast of [
    'autoroute réouverte demain', 'demain la route sera réouverte', 'reprise du trafic envisagée',
    'reprise normale espérée', 'reprise du trafic programmée', 'reprise du trafic reportée',
    'road reopened tomorrow', 'road will be reopened', 'traffic resumed tomorrow',
  ]) {
    const result = classify('Tempête à Nice : fermeture de l’autoroute, ' + forecast);
    assert.equal(result.inclusion.reportKind, 'current_incident', forecast);
    assert.equal(result.lifecycleSignal, 'active', forecast);
  }
  for (const actual of ['autoroute réouverte', 'reprise du trafic', 'road reopened', 'traffic resumed']) {
    assert.equal(classify('Tempête à Nice : ' + actual).lifecycleSignal, 'resolved', actual);
  }
});

it('rejects future French trial dates with day numbers, quizzes, recaps, callouts, and memorials', () => {
  for (const [title, summary] of [
    ['Paris. Cyberattaque contre les francs-maçons : le hacker présumé sera jugé le 8 janvier prochain', 'Arrêté en novembre, un homme de 22 ans sera jugé en janvier.'],
    ['Grenoble : blessé par balles après un refus d’obtempérer, l’automobiliste sera jugé le 16 février 2027', 'Blessé à l’épaule par des tirs policiers.'],
    ['Le président du BHV sera jugé le 20 septembre 2027 pour travail dissimulé', 'Après la fermeture des BHV de Paris ce dimanche.'],
    ['QUIZ - Avez-vous bien suivi l\'actualité en 2026 ?', 'Marquée par les canicules, les incendies et l\'attentat raciste dans les Yvelines.'],
    ['Quiz. Canicule, sécurité routière, justice... Avez-vous bien suivi l\'année 2026 dans la Loire ?', 'De la fermeture de la station à un été caniculaire.'],
    ['Cinéma : blockbuster, canicule... les Français ont davantage fréquenté les salles en 2026', 'Avec 180 millions d\'entrées en France.'],
    ['Tempête Eric : trajets annulés, retards, galères de correspondances… Votre voyage en train est-il perturbé ? Racontez-nous', 'La tempête Eric entraîne des modifications.'],
    ['Une panne d’électricité, des spectateurs bloqués : un spectacle rend hommage aux métiers de l’ombre du théâtre à La Garde', 'Fred Radix revient sur scène.'],
    ['Un hommage rendu à Lunel-Viel pour la fillette décédée dans un accident de manège à La Grande-Motte', 'Un temps de recueillement sera organisé samedi.'],
    ['Incendie de Crans-Montana : absence de certaines familles... Que sait-on de la cérémonie d\'hommage aux victimes ?', 'Une cérémonie de commémoration se tiendra le 1er janvier 2027.'],
    ['Paris : cérémonie d’hommage aux victimes de la fusillade', ''],
    ['Cinéma : un blockbuster sur une prise d’otage en tête du box-office à Paris', ''],
    ['Cinéma : un film sur une terrible fusillade en tête du box-office à Lyon', ''],
    ['Ce matin, le parquet annonce que l\'homme qui a ouvert le feu sera jugé le 8 janvier', ''],
  ] as const) {
    assert.equal(classify(title, summary).inclusion.included, false, title);
  }
  // Active emergencies targeting a ceremony or cinema, or reporting a fresh event today alongside a trial date, stay included.
  for (const title of [
    'Incendie dans un cinéma à Lyon : 200 spectateurs évacués',
    'Cinéma : incendie à Lyon, 200 spectateurs évacués',
    'Cinéma : incendie dans une salle à Lyon, 200 spectateurs évacués',
    'Incendie lors de la projection d\'un blockbuster à Lyon : 200 spectateurs évacués',
    'Cinéma : un spectateur visé par des coups de couteau à Lyon',
    'Cinéma : un vigile agressé à l\'arme blanche à Lyon',
    'Cinéma : la projection d’un film sur Elvis finit en fusillade à Lyon',
    'Cinéma : projection du documentaire sur Gaza sous alerte à la bombe à Lyon',
    'Alerte à la bombe lors d\'une cérémonie d\'hommage à Paris',
    'Alerte à la bombe à la cérémonie d\'hommage à Paris : 200 personnes évacuées',
    'Une fusillade éclate au cours de la cérémonie d’hommage à Paris',
    'Un hommage aux victimes interrompu par une fusillade à Paris',
    'Incendie lors d’une cérémonie d’hommage à Lyon : une salle en flammes',
    'Fuite de gaz pendant une cérémonie d’hommage à Lyon : 50 personnes hospitalisées',
    'Fusillade à Paris ce matin : le suspect sera jugé le 8 janvier prochain',
    'Paris : un homme ouvre le feu ce matin, il sera jugé le 8 janvier prochain',
    'Paris : ce matin, un homme ouvre le feu, il sera jugé le 8 janvier prochain',
  ]) {
    assert.equal(classify(title).inclusion.included, true, title);
  }
  assert.equal(
    classify('Alerte à la bombe à la cérémonie d\'hommage à Paris : 200 personnes évacuées').incidentClass,
    'security_threat',
  );
});

it('avoids false substring context tokens and resident-city pins in French reports', async () => {
  const { geolocateReport } = await import('../server/worldmonitor/incidents/geolocate.ts');
  const publishedAt = Date.UTC(2026, 11, 31);
  const tgv = geolocateReport({
    reportId: 'tgv-paris-toulon',
    source: 'La Dépêche du Midi',
    language: 'fr',
    title: '"Toilettes inaccessibles", "le chauffeur est parti"... Le TGV part à 18 h de Paris, ses passagers arrivent à 6 h le lendemain à Toulon',
    summary: 'Un TGV Paris-Toulon a été bloqué à cause d\'un problème technique entre Le Creusot et Mâcon, causant huit heures de retard pour ses 500 passagers.',
    url: 'https://www.ladepeche.fr/test',
    publishedAt,
    ingestedAt: publishedAt,
  });
  assert.equal(tgv.countryCode, 'FR');
  assert.equal(tgv.label, 'Paris');

  const parisTx = geolocateReport({
    reportId: 'paris-tx',
    source: 'Local News',
    language: 'en',
    title: 'Severe storm knocks out power in Paris, TX',
    summary: 'Northeast Texas crews respond across Lamar County.',
    url: 'https://example.com/paris-tx',
    publishedAt,
    ingestedAt: publishedAt,
  });
  assert.equal(parisTx.countryCode, 'US');
  assert.equal(parisTx.label, 'Paris, Texas');

  const gex = geolocateReport({
    reportId: 'ain-pays-de-gex',
    source: 'Le Progrès',
    language: 'fr',
    title: 'Ain. Un jeune homme poignardé parce qu’il est Suisse ? Cinq jeunes écroués après une agression dans le Pays de Gex',
    summary: 'Le 15 décembre dernier, à Saint-Genis-Pouilly, dans le pays de Gex, un jeune homme résidant à Genève avait été accosté dans une rue.',
    url: 'https://www.leprogres.fr/test',
    publishedAt,
    ingestedAt: publishedAt,
  });
  assert.equal(gex.precision, 'unknown');
  assert.notEqual(gex.countryCode, 'CH');

  const elidedRegion = geolocateReport({
    reportId: 'lyon-originaire-idf',
    source: 'Le Progrès',
    language: 'fr',
    title: 'Un homme poignardé à Lyon, originaire d’Île-de-France',
    summary: 'Un suspect originaire d’Occitanie a été interpellé.',
    url: 'https://www.leprogres.fr/test-2',
    publishedAt,
    ingestedAt: publishedAt,
  });
  assert.equal(elidedRegion.precision, 'locality');
  assert.equal(elidedRegion.countryCode, 'FR');
  assert.equal(elidedRegion.label, 'Lyon');

  const atHome = geolocateReport({
    reportId: 'lyon-domicile',
    source: 'Le Progrès',
    language: 'fr',
    title: 'Un homme domicilié à Lyon poignardé à son domicile',
    summary: '',
    url: 'https://www.leprogres.fr/test-3',
    publishedAt,
    ingestedAt: publishedAt,
  });
  assert.equal(atHome.precision, 'locality');
  assert.equal(atHome.countryCode, 'FR');
  assert.equal(atHome.label, 'Lyon');
});

it('rejects French sports demonstration, farm ferme collisions, editorials, roundups, retrospectives, and far-future maintenance while keeping live emergencies', () => {
  // English "demonstration" still classifies as civil_unrest, while French "démonstration" does not.
  assert.equal(classify('Paris Basketball : nouvelle démonstration du leader parisien face à Strasbourg').inclusion.included, false);
  assert.equal(classifyReport({
    reportId: 'en-demo', language: 'en', source: 'Local News',
    publishedAt: Date.UTC(2026, 11, 15), title: 'Large demonstration blocks downtown streets in Portland',
  }).incidentClass, 'civil_unrest');
  assert.equal(classify('Manifestation à Paris : affrontements avec la police').incidentClass, 'civil_unrest');

  // Unaccented "ferme" (farm) does not trigger closure disruption, while real closures and farm fires stay included.
  assert.equal(classify(
    '« Jusqu’à 2 200 litres pour nettoyer la salle de traite » : comment cette ferme expérimentale a réduit sa consommation d’eau',
    'La ferme expérimentale de la Blanche Maison, à Pont-Hébert (Manche), économise 700 litres d’eau.',
  ).inclusion.included, false);
  assert.equal(classify('Un incendie ravage une ferme expérimentale à Pont-Hébert').incidentClass, 'fire');
  assert.equal(classify('La ferme ferme ses portes après une fuite de gaz à Pont-Hébert').inclusion.included, true);

  // Editorial columns, cartoons, non-recent testimonies, faits-divers roundups, fundraising appeals,
  // gardening advice, podcast concepts, weather previews, commercial/renovation closures, and
  // far-future scheduled maintenance are excluded.
  for (const [title, summary] of [
    ['EDITO. Incendie de Crans-Montana : on avait dit plus jamais ça', 'Le drame ravive le souvenir de 1970.'],
    ['Le dessin de Chaunu : la tempête Éric souffle sur la France', ''],
    ['TÉMOIGNAGE. "Le pare-chocs était arraché" : Thibaut est mort à 20 ans sur le périphérique de Toulouse, sa famille se bat pour que l\'enquête reprenne', ''],
    ['TÉMOIGNAGE. La fusillade de 2025 racontée aujourd’hui', ''],
    ['Sud Alsace. Accident, effraction : les faits divers du 30 décembre', 'Pfetterhouse : accident de la route.'],
    ['Région de Colmar. Feu de poubelle, le conduit prend feu : les faits divers de ce jeudi', ''],
    ['Schillersdorf. Incendie de la rue des Puits : un appel aux dons lancé au profit des victimes', ''],
    ['Comment protéger son jardin et son potager de la tempête ? Voici dix conseils à appliquer pour préserver les plantations des vents violents', ''],
    ['Comment protéger son école d’une inondation ?', ''],
    ['"La première soirée était complète en moins d\'une heure" : crimes, espionnage, braquage… c\'est quoi ce nouveau concept de soirées "podcast dans la vraie vie" à Toulouse ?', ''],
    ['Eurométropole de Strasbourg. Pénurie de foin après la canicule : les écuries s’adaptent pour nourrir leurs chevaux', ''],
    ['Tempête Eric : rafales jusqu’à 130 km/h, « intensités pluvieuses »… À quoi s’attendre pour le Nouvel an ?', ''],
    ['Tempête à Lyon : à quoi s’attendre ?', ''],
    ['Tempête attendue : une panne électrique pourrait toucher le réseau demain', ''],
    ['Tempête attendue demain à Lyon', 'Aucun blessé n’est à déplorer.'],
    ['Tempête attendue demain à Lyon', 'Les habitants ne sont pas privés de courant.'],
    ['Tempête à Lyon : à quoi s’attendre ?', 'Demain, l’école sera fermée.'],
    ['Tempête politique : le gouvernement en panne d’inspiration', ''],
    ['Tempête : le pont sera fermé la semaine prochaine', ''],
    ['Tempête : une fermeture du pont est envisagée pour demain', ''],
    ['Météo : vers une tempête en France au Nouvel An ?', ''],
    ['Cet hôtel de luxe azuréen, célèbre pour ses statues, se refait une beauté intérieure et change d’identité', 'Depuis octobre, l’AC Hotel Nice est fermé. Il est en train de rénover son intérieur.'],
    ['La fermeture de la Maison du Goût de Nice laisse les producteurs sur le carreau', 'La mairie argue que les boutiques sont déficitaires.'],
    ['« Ils sont dans l’œil du cyclone » : derrière la fermeture du célèbre BHV à Paris, la crise du modèle des grands magasins', ''],
    ['Paris. Shein, loyers impayés, circulation… Comment en est-on arrivé à la fermeture du BHV ?', 'Aucune offre de reprise n’a été jugée suffisante par le tribunal.'],
    ['Travaux SNCF : le trafic ferroviaire entre Nice et Monaco sera interrompu entre octobre et novembre 2027', 'Pour permettre des travaux de modernisation de deux ponts-rails.'],
    ['Travaux SNCF : le trafic ferroviaire sera interrompu entre février et mars 2028', 'Travaux programmés sur la ligne.'],
    ['Guerre en Ukraine. Le cessez-le-feu du Nouvel An tient difficilement, Kiev déplore six civils tués', 'Six civils tués dans des bombardements.'],
    ['Guerre en Ukraine : un incendie ravage un immeuble à Kiev après des frappes russes', ''],
    ['Guerre au Moyen-Orient : Les États-Unis et Israël frappent l’Iran, qui riposte… Le point sur la nuit', 'Plusieurs morts signalés après des frappes.'],
    ['Bande de Gaza : au moins 13 morts dont deux enfants dans de nouvelles frappes israéliennes', ''],
    ['En Colombie, au moins 29 morts dans un bombardement de l’armée contre des narcotrafiquants', ''],
    ['Les violences s’intensifient dans le nord-ouest du Pakistan, 30 combattants ont été tués d’après l’armée', ''],
  ] as const) {
    assert.equal(classify(title, summary).inclusion.included, false, title);
  }

  // Court follow-ups and multi-month retrospectives classify as historical_reference (non-overridable by consensus).
  for (const [title, summary] of [
    ['Soupçonné d’être lié à une cyberattaque contre l\'hôpital de Perpignan, un hacker présumé de 22 ans bientôt jugé à Paris', ''],
    ['Après la chute d’un salarié sur un chantier, l\'ancien patron confronté à ses manquements au tribunal', ''],
    ['Tribunal : il sera jugé en mai pour la fusillade', ''],
    ['Il sera jugé en mai pour une alerte à la bombe au palais de justice de Paris', ''],
    ['Rachida Dati, Marine Le Pen, Cédric Jubillar, Nicolas Sarkozy… Les grands procès et les décisions de justice attendues en 2027', 'Procès de l’incendie mortel d’un gîte en Alsace.'],
    ['« On se sent plus en sécurité » : à Nice, le soulagement prudent des habitants des Moulins, six mois après la dernière fusillade meurtrière', ''],
    ['Six mois après la fusillade, les témoins parlent aujourd’hui', ''],
    ['Trois mois à la rue après un incendie dans leur immeuble : une mère enceinte et ses enfants ont enfin retrouvé un logement', ''],
  ] as const) {
    const result = classify(title, summary);
    assert.equal(result.inclusion.included, false, title);
    assert.equal(result.inclusion.reportKind, 'historical_reference', title);
  }

  // Live emergencies in similar phrasing stay included.
  for (const [title, summary] of [
    ['TÉMOIGNAGE. Incendie ce matin dans un immeuble à Lyon : 20 habitants évacués', ''],
    ['TÉMOIGNAGE. Fuite de gaz en cours à Lyon : 20 habitants évacués', ''],
    ['TÉMOIGNAGE. Fuite de gaz détectée ce matin à Lyon : 20 habitants évacués', ''],
    ['Attaque au couteau ce matin à Nantes : le suspect bientôt jugé', ''],
    ['Un homme ouvre le feu au tribunal de Paris', ''],
    ['Le tribunal de Paris évacué ce matin : un prévenu doit comparaître pour vol', ''],
    ['Le tribunal de Paris sous alerte à la bombe ce matin : un prévenu doit comparaître pour vol', ''],
    ['Fuite de gaz détectée ce matin au tribunal de Lyon où un prévenu doit comparaître pour vol', ''],
    ['Six mois après la fusillade, une nouvelle fusillade éclate à Nice', ''],
    ['Six mois après l’incendie, fuite de gaz en cours à Nice : une école évacuée', ''],
    ['Six mois après l’incendie, fuite de gaz détectée ce matin à Lyon', ''],
    ['Six mois après l\'incendie, une école évacuée pour une fuite de gaz ce matin à Lyon', ''],
    ['Vigilance orange tempête Éric : comment protéger sa maison ?', ''],
    ['Tempête à Lyon : comment protéger sa maison ?', 'La panne électrique interrompt le service des trains depuis ce matin.'],
    ['Tempête à Lyon : comment protéger sa maison ?', 'L’école a fermé ses portes ce matin.'],
    ['Tempête à Lyon : comment protéger son école ?', 'L’école de Lyon est fermée depuis ce matin.'],
    ['Tempête à Lyon : à quoi s’attendre ?', 'L’école a fermé ses portes ce matin.'],
    ['Tempête à Lyon : à quoi s’attendre ?', 'L’école a fermé ses portes ce matin, les vents devraient se renforcer demain.'],
    ['Tempête à Nice : pont fermé, à quoi s’attendre pour la suite ?', ''],
    ['Tempête : le pont est fermé, à quoi s’attendre ?', ''],
    ['Tempête : le pont est fermé, les vents vont se renforcer, réouverture prévue demain', ''],
    ['Après une canicule, 2 000 foyers sans électricité à Lyon', ''],
    ['Incendie lors d’une soirée murder party à Lyon : 40 personnes évacuées', ''],
    ['Écoles insalubres à Lyon : la mairie en ferme deux', ''],
    ['École insalubre à Lyon : la mairie la ferme', ''],
    ['Cette école, la mairie la ferme', ''],
    ['Un hôpital déficitaire ferme son service des urgences à Nice', 'L’hôpital de Nice est fermé aux urgences.'],
    ['À Nice, la mairie ferme une école pour travaux de rénovation', ''],
    ['Fermeture de la mairie de Nice pour travaux de rénovation', 'Les services municipaux sont suspendus.'],
    ['Effondrement d’un pont à Lyon : route coupée, des travaux de reconstruction seront menés entre octobre et novembre 2027', ''],
    ['La SNCF annonce l’interruption du trafic ferroviaire entre Nice et Monaco en janvier et entre octobre et novembre 2027', 'Pour permettre des travaux de modernisation, le trafic ferroviaire sera interrompu.'],
    ['Travaux SNCF : le trafic ferroviaire sera interrompu en octobre 2027', 'Une première interruption est prévue demain pour les travaux.'],
    ['Travaux SNCF : le trafic ferroviaire sera interrompu entre février et mars 2028', 'Une panne de signalisation interrompt déjà le trafic ferroviaire depuis ce matin entre Lyon et Dijon.'],
    ['Travaux SNCF : le trafic ferroviaire sera interrompu du 10 au 20 janvier 2027', 'Pour permettre des travaux sur la voie.'],
    ['Travaux : le pont sera fermé à partir de lundi et jusqu’en juin 2027', ''],
    ['Travaux : la route sera coupée dès lundi jusqu’en mars 2027', ''],
    ['Travaux : la ligne sera coupée jusqu’en mars 2027', ''],
    ['Manifestation pour un cessez-le-feu à Paris : heurts avec la police', ''],
    ['Manifestations pour le cessez-le-feu à Paris : affrontements avec la police', ''],
    ['Grève pour le cessez-le-feu à Paris : trafic ferroviaire interrompu', ''],
    ['Alerte à la bombe à Lyon lors d’une conférence sur les frappes israéliennes', ''],
    ['Les grands procès interrompus par une alerte à la bombe au palais de justice de Paris', ''],
    ['Une évacuation pour une alerte à la bombe au tribunal de Paris interrompt le procès : un homme bientôt jugé', ''],
    ['Guerre des gangs à Marseille : un homme blessé par balle', ''],
    ['Guerre dans les quartiers nord de Marseille : un homme blessé par balle', ''],
    ['Opération de police contre des narcotrafiquants à Marseille : des coups de feu échangés', ''],
    ['Opération de police contre des djihadistes à Marseille : des coups de feu échangés', ''],
  ] as const) {
    assert.equal(classify(title, summary).inclusion.included, true, title);
  }

  // Cross-year ranges ("de décembre à janvier 2027") infer December 2026 when published in November 2026.
  for (const title of [
    'Travaux SNCF : le trafic ferroviaire sera interrompu de décembre à janvier 2027',
    'Travaux SNCF : le trafic ferroviaire sera interrompu entre décembre et janvier 2027',
  ]) {
    const result = classifyReport({
      reportId: 'nov-range', language: 'fr', source: 'Presse locale',
      publishedAt: Date.UTC(2026, 10, 20), title, summary: 'Pour permettre des travaux.',
    });
    assert.equal(result.inclusion.included, true, title);
  }
});

it('classifies French and English road crashes as traffic_accident and non-industrial fires as fire without false positives', () => {
  const classifyEn = (title: string, summary = '') => classifyReport({
    reportId: 'en-cls',
    source: 'Local News',
    authority: 'local_media',
    language: 'en',
    title,
    summary,
    publishedAt: Date.UTC(2026, 11, 15, 10),
    ingestedAt: Date.UTC(2026, 11, 15, 10),
  });

  // French and English non-industrial fires -> fire.
  for (const [title, summary] of [
    ['Métropole de Lyon. Un incendie endommage une maison individuelle à Saint-Germain-au-Mont-d’Or', ''],
    ['Une maison ravagée par les flammes au sud de Toulouse', 'Les flammes ont été attisées par la tempête Eric.'],
    ['Un « feu d’habitation » se déclenche dans le centre-ville de Vallauris', ''],
    ['Feu d’habitation à Lyon', ''],
    ['Feu de voiture à Lyon', ''],
    ['Feu de maison à Nice', ''],
    ['Feu de garage à Lille', ''],
    ['Feu de bateaux à Hyères', ''],
    ['Métropole de Lyon. Quatre véhicules incendiés à Rillieux-la-Pape', ''],
    ['Bastien, un sapeur-pompier de 29 ans, a perdu la vie en tentant d’éteindre un violent incendie', ''],
  ] as const) {
    assert.equal(classify(title, summary).incidentClass, 'fire', title);
    assert.equal(classify(title, summary).inclusion.included, true, title);
  }
  for (const title of [
    'Firefighters battle porch fire in Brattleboro',
    'Allegheny County house fire',
    'Fire at Texas home kills 2',
    'Fire destroys 16-car garage in St. Paul',
    'Fire reported at church building in South Charleston',
    '1 dead, dog rescued after New Year\'s Eve fire in Tacoma, WA',
    '18-wheeler fire shuts down I-20 WB in Anniston',
  ]) {
    assert.equal(classifyEn(title).incidentClass, 'fire', title);
    assert.equal(classifyEn(title).inclusion.included, true, title);
  }

  // Industrial/hazmat/utility/wildfire/unrest fires keep their specific classes, and responder titles never trigger industrial_accident.
  assert.equal(classifyEn('Oil tank catches fire above boiler at Nippon Dynawave plant in Longview').incidentClass, 'industrial_accident');
  assert.equal(classifyEn('Two hospitalized after carbon monoxide emergency in Shelton').incidentClass, 'industrial_accident');
  assert.equal(classifyEn('Massive fire at chemical plant in Baton Rouge').incidentClass, 'industrial_accident');
  assert.equal(classifyEn('Firefighters battle fire at factory in Lyon').incidentClass, 'industrial_accident');
  assert.equal(classify('Feu d’entrepôt à Lyon').incidentClass, 'industrial_accident');
  assert.equal(classifyEn('Fire chief visits factory in Lyon').inclusion.included, false);
  assert.equal(classifyEn('Wildfire destroys 20 homes in California').incidentClass, 'hazard_weather');
  assert.equal(classifyEn('Power outage hits 12,000 homes after substation fire').incidentClass, 'infrastructure_outage');
  assert.equal(classify('Colmar. Voitures brûlées, policiers caillassés et gaz lacrymogène : une nuit du Nouvel An agitée').incidentClass, 'civil_unrest');

  // Fire responders, gunfire, and idioms never classify as fire.
  for (const title of [
    'Fire crews conduct water rescue in Lompoc',
    'Fire department shares winter fire safety tips',
    'City council under fire over transit budget',
    'Police investigate shots fired near mall',
  ]) {
    assert.notEqual(classifyEn(title).incidentClass, 'fire', title);
  }

  // French and English road crashes -> traffic_accident.
  for (const title of [
    'Accident de la route en Tarn-et-Garonne : un jeune homme évacué par hélicoptère après une sortie de route',
    'Trente blessés dont quatre graves dans un double carambolage sur l\'A64',
    'Haut-Rhin. A36 : un piéton mortellement percuté par un camion',
    'Jura. Une joggeuse renversée par une voiture à Lons-le-Saunier',
    'Ostheim. Accident sur la RD83 entre Strasbourg et Colmar, des perturbations sur la route',
    'Un automobiliste de 70 ans désincarcéré après un accident près de Grasse',
    'Un bus transportant neuf passagers et son conducteur accidenté dans la Sarthe',
    'Saint-Étienne. Il percute une borne incendie près de la gare de Châteaucreux',
    'Rosenau. Un véhicule heurte un poteau électrique : quatre blessés',
    'Ceyssac. Il ne voit pas le tracteur tourné et emboutit la remorque',
  ]) {
    assert.equal(classify(title).incidentClass, 'traffic_accident', title);
  }
  for (const title of [
    'Man killed after being hit by vehicle in Muskegon',
    '2 killed in Smith County crash',
    'Bus driver strikes pedestrian in downtown Chicago',
    '4 hospitalized after wrong-way crash on I-43 in Milwaukee',
    '2 dead after multi-vehicle crash in Thurston County, WA',
    'Pedestrian dies, struck by vehicle in West St. Paul',
    'Tuscaloosa man hit, killed by vehicle in Sumter County',
    'Bus carrying 32 passengers overturns, catches fire on I-65 in Barren County',
    'Woman hospitalized after car ends up on train tracks in Worcester',
    'Two cars collide in Dallas, leaving 2 injured',
    '4 injured after fiery crash on I-10 in Chandler',
  ]) {
    assert.equal(classifyEn(title).incidentClass, 'traffic_accident', title);
  }

  // Highway closures and major crash queues stay transport_disruption, and non-traffic accidents/idioms never classify as traffic_accident.
  for (const title of [
    'Énorme carambolage dans les Pyrénées-Atlantiques : 10 blessés graves, fermeture de l\'autoroute',
    'Carambolage à Lyon : 10 kilomètres de bouchons',
  ]) {
    assert.equal(classify(title).incidentClass, 'transport_disruption', title);
  }
  for (const title of [
    'Une fillette de 6 ans meurt après un accident de manège dans l’Hérault',
    'Deux hommes gravement blessés après un accident de chasse',
    'Un ouvrier grièvement blessé dans un accident du travail à Lyon',
    'Collision évitée de justesse : un Airbus A220 de Delta et un jet d\'affaires frôlent l\'accident',
    'La réforme se heurte à un mur au Sénat',
    'Une femme renverse la vapeur en finale de tennis',
  ]) {
    assert.notEqual(classify(title).incidentClass, 'traffic_accident', title);
  }
  for (const title of [
    'Small plane crashes near airport, killing 2',
    'Stock market crash wipes out tech gains',
    'Amtrak train collision injures 5',
    '2 dead after collision between two trains near Lyon',
    'Two pilots injured in midair collision',
    'Skier dies in collision on slopes',
    'Bus driver hits lottery jackpot',
    'Bus driver strikes deal with city',
  ]) {
    assert.notEqual(classifyEn(title).incidentClass, 'traffic_accident', title);
  }
  assert.equal(classifyEn('Bus driver hits lottery jackpot').inclusion.included, false);
  assert.equal(classifyEn('Bus driver strikes deal with city').inclusion.included, false);
});
