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

it('distinguishes harbour and building fires from forest fires', () => {
  for (const title of [
    'Hyères. Plusieurs bateaux détruits par les flammes dans le port',
    'Un incendie ravage trois bateaux à Hyères',
    'Hyères : plusieurs bateaux ont brûlé cette nuit',
    'Un feu ravage le garage d’une maison',
    'Une voiture dévorée par les flammes en centre-ville',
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
