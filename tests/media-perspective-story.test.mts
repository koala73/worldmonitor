import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { buildStoryPerspectives, outletGroupFor } from '../src/services/media-perspective-story.ts';
import type { ClusteredEvent, NewsItem } from '../src/types/index.ts';

function item(source: string, title: string, extra: Partial<NewsItem> = {}): NewsItem {
  return { source, title, link: `https://example.test/${encodeURIComponent(source)}`, pubDate: new Date('2026-11-29T10:00:00Z'), isAlert: false, ...extra };
}

function cluster(id: string, items: NewsItem[], lastUpdated = '2026-11-29T12:00:00Z'): ClusteredEvent {
  return {
    id,
    primaryTitle: items[0]!.title,
    primarySource: items[0]!.source,
    primaryLink: items[0]!.link,
    sourceCount: items.length,
    uniquePublisherCount: new Set(items.map((i) => i.source)).size,
    topSources: [],
    allItems: items,
    firstSeen: new Date('2026-11-29T09:00:00Z'),
    lastUpdated: new Date(lastUpdated),
    isAlert: false,
  };
}

const strikeStory = cluster('strike', [
  item('Reuters', 'Ukraine says drones struck Russian oil refinery near Saratov'),
  item('AP News', 'Drones struck a Russian oil refinery near Saratov, Ukraine says'),
  item('BBC World', 'Ukraine drone attack hits Russian oil refinery in Saratov'),
  item('Reuters', 'Saratov refinery fire after Ukraine drone strike, Reuters reports'),
  item('TASS', 'Kyiv regime terrorist attack thwarted, air defences destroy enemy UAVs'),
]);

const tradeStory = cluster('trade', [
  item('Kuwait News Agency', 'Kuwait joins Gulf trade talks on shipping tariffs'),
  item('Reuters', 'Gulf states open trade talks on shipping tariffs in Doha'),
  item('White House', 'Statement on Gulf shipping tariff talks'),
], '2026-11-29T11:00:00Z');

const thinStory = cluster('thin', [
  item('Reuters', 'Small local story'),
  item('Reuters World', 'Small local story, second edition'),
]);

describe('media perspective story view', () => {
  const stories = buildStoryPerspectives([thinStory, tradeStory, strikeStory]);
  const strike = stories.find((story) => story.id === 'strike')!;

  it('keeps only stories covered by three or more distinct outlets, most covered first', () => {
    assert.deepEqual(stories.map((story) => story.id), ['strike', 'trade']);
    assert.equal(strike.publisherCount, 4, 'two Reuters items are one outlet');
  });

  it('groups outlets by state affiliation first, then by outlet type', () => {
    assert.equal(outletGroupFor('TASS'), 'state');
    assert.equal(outletGroupFor('Bernama'), 'state', 'a state-owned newsroom with no independence charter stays state-affiliated');
    assert.equal(outletGroupFor('Reuters'), 'wire');
    assert.equal(outletGroupFor('State Dept'), 'official', 'a government source is the state itself, not a state-affiliated outlet');
    assert.deepEqual(
      strike.covered.map((coverage) => [coverage.group.id, coverage.outlets]),
      [['state', ['TASS']], ['wire', ['Reuters', 'AP News']], ['mainstream', ['BBC World']]],
    );
  });

  it('groups state-funded broadcasters with an independence charter with other public broadcasters, not with state media', () => {
    for (const outlet of ['CBC News', 'Radio-Canada', 'DW News', 'France 24', 'RFI', 'Al Jazeera', 'BBC World', 'NPR News']) {
      assert.equal(outletGroupFor(outlet), 'mainstream', outlet);
    }
  });

  it('lists groups that covered other current stories but not this one', () => {
    assert.deepEqual(strike.notCovered.map((group) => group.id), ['official']);
    const trade = stories.find((story) => story.id === 'trade')!;
    assert.deepEqual(trade.notCovered.map((group) => group.id), ['mainstream']);
  });

  it('flags the headline whose wording no other outlet used', () => {
    assert.deepEqual(strike.divergent.map((headline) => headline.outlet), ['TASS']);
    assert.ok(strike.divergent[0]!.terms.includes('terrorist'));
    assert.ok(strike.divergent[0]!.terms.length <= 4);
  });

  it('does not compare headlines across languages', () => {
    const mixed = cluster('mixed', [
      item('Reuters', 'Earthquake shakes central Japan, no tsunami warning'),
      item('AP News', 'Strong earthquake shakes central Japan'),
      item('BBC World', '日本中部で強い地震、津波の心配なし', { lang: 'ja' }),
    ]);
    assert.deepEqual(buildStoryPerspectives([mixed])[0]!.divergent, [], 'only two outlets share the main language');
  });

  it('reads an outlet\'s language from its feed when the item carries none', () => {
    const digest = cluster('digest', [
      item('Reuters', 'Earthquake shakes central Japan, no tsunami warning'),
      item('AP News', 'Strong earthquake shakes central Japan, no tsunami'),
      item('BBC World', 'Earthquake in central Japan, no tsunami warning issued'),
      item('Le Monde International', 'Un séisme secoue le centre du Japon, pas d\'alerte', { publisher: 'Le Monde' }),
    ]);
    assert.deepEqual(buildStoryPerspectives([digest])[0]!.divergent, [], 'the French headline is not compared with English ones');
  });

  it('compares a newsroom\'s main-language edition when its other edition represents it', () => {
    const story = cluster('editions', [
      item('BBC Mundo', 'Terremoto sacude el centro de Japón', { lang: 'es' }),
      item('BBC World', 'Earthquake shakes central Japan, no tsunami warning'),
      item('Reuters', 'Earthquake shakes central Japan, no tsunami warning'),
      item('TASS', 'Kremlin offers rescue brigades after Tokyo tremor devastation'),
    ]);
    assert.deepEqual(buildStoryPerspectives([story])[0]!.divergent.map((headline) => headline.outlet), ['TASS']);
  });

  it('counts several editions of one newsroom as one outlet', () => {
    const bbcOnly = cluster('bbc', [
      item('Reuters', 'Flooding closes ports along the Bangladesh coast'),
      item('BBC World', 'Flooding closes ports along the Bangladesh coast'),
      item('BBC Asia', 'Bangladesh coast ports shut by flooding'),
    ]);
    assert.deepEqual(buildStoryPerspectives([bbcOnly]), [], 'BBC World and BBC Asia are one outlet, so only two outlets covered it');
  });

  it('counts each publisher a topic feed carries as its own outlet', () => {
    const topic = cluster('topic', [
      item('Google News Iran', 'Iran expands uranium enrichment after IAEA vote', { publisher: 'Reuters' }),
      item('Google News Iran', 'Iran expands enrichment as talks stall', { publisher: 'AP News' }),
      item('Google News Iran', 'Iran answers IAEA censure with new centrifuges', { publisher: 'The Guardian' }),
    ]);
    assert.equal(buildStoryPerspectives([topic])[0]?.publisherCount, 3);
  });

  it('ignores the publisher credit a topic feed appends to each headline', () => {
    const topic = cluster('credits', [
      item('Google News Iran', 'Iran expands uranium enrichment after IAEA censure vote - Reuters', { publisher: 'Reuters' }),
      item('Google News Iran', 'Iran expands uranium enrichment after IAEA censure vote - BBC News', { publisher: 'BBC News' }),
      item('Google News Iran', 'Iran expands uranium enrichment after IAEA censure, officials - The Associated Press', { publisher: 'The Associated Press', originPublisher: 'AP News' }),
    ]);
    assert.deepEqual(buildStoryPerspectives([topic])[0]!.divergent, []);
  });

  it('groups an outlet whose name is an object prototype key as other', () => {
    const odd = cluster('odd', [
      item('Reuters', 'Port strike halts container traffic in Rotterdam'),
      item('AP News', 'Port strike halts container traffic in Rotterdam'),
      item('Google News', 'Port strike halts container traffic in Rotterdam', { publisher: 'constructor' }),
    ]);
    const story = buildStoryPerspectives([odd])[0]!;
    assert.deepEqual(story.covered.find((coverage) => coverage.group.id === 'other')?.outlets, ['constructor']);
  });

  it('does not report a group as missing when only a merged edition carried it', () => {
    const story = cluster('editions', [
      item('BBC World', 'Flooding closes ports along the Bangladesh coast'),
      item('BBC Asia', 'Flooding closes ports along the Bangladesh coast'),
      item('Reuters', 'Flooding closes ports along the Bangladesh coast'),
      item('AP News', 'Bangladesh coast ports shut by flooding'),
    ]);
    const [perspective] = buildStoryPerspectives([story]);
    assert.deepEqual(perspective!.notCovered.map((group) => group.id), []);
  });

  it('represents a newsroom by its reviewed edition whatever the item order', () => {
    const story = cluster('order', [
      item('BBC Asia', 'Flooding closes ports along the Bangladesh coast'),
      item('BBC World', 'Flooding closes ports along the Bangladesh coast'),
      item('Reuters', 'Flooding closes ports along the Bangladesh coast'),
      item('AP News', 'Bangladesh coast ports shut by flooding'),
    ]);
    const [perspective] = buildStoryPerspectives([story]);
    assert.deepEqual(perspective!.covered.find((coverage) => coverage.group.id === 'mainstream')?.outlets, ['BBC World']);
  });

  describe('shared wording', () => {
    const wordingOf = (items: NewsItem[]) => buildStoryPerspectives([cluster('wording', items)])[0]!.sharedWording;

    it('counts a run a wire also used as wire copy, with the outlets that used it', () => {
      const wording = wordingOf([
        item('Reuters', 'Flooding closes ports along the Bangladesh coast as cyclone nears'),
        item('BBC World', 'Flooding closes ports along the Bangladesh coast, officials say'),
        item('Al Jazeera', 'Bangladesh braces as storm nears'),
      ]);
      assert.deepEqual(wording, [
        { kind: 'wire', phrase: 'Flooding closes ports along the Bangladesh coast', outlets: ['Reuters', 'BBC World'] },
      ]);
    });

    it('counts a run whose headlines credit a wire as wire copy when the wire item is absent', () => {
      const wording = wordingOf([
        item('The Hindu', 'Flooding closes ports along the Bangladesh coast - Reuters'),
        item('Dawn', 'Flooding closes ports along the Bangladesh coast'),
        item('Al Jazeera', 'Bangladesh braces as storm nears'),
      ]);
      assert.deepEqual(wording.map((entry) => [entry.kind, entry.outlets]), [['wire', ['The Hindu', 'Dawn']]]);
    });

    it('lists a run shared by unrelated newsrooms, none of them a wire, separately', () => {
      const wording = wordingOf([
        item('BBC World', 'Opposition leader detained after rally in the capital overnight'),
        item('CNN World', 'Opposition leader detained after rally in the capital, police say'),
        item('Reuters', 'Police hold opposition figure following protest'),
      ]);
      assert.deepEqual(wording, [
        { kind: 'unrelated', phrase: 'Opposition leader detained after rally in the capital', outlets: ['BBC World', 'CNN World'] },
      ]);
    });

    it('ignores runs shorter than five words or made of filler words', () => {
      assert.deepEqual(wordingOf([
        item('BBC World', 'Ceasefire talks resume in Cairo today'),
        item('CNN World', 'Ceasefire talks resume in Cairo with hostages on agenda'),
        item('Reuters', 'Mediators meet again over Gaza truce'),
      ]).length, 1, 'six shared words count');
      assert.deepEqual(wordingOf([
        item('BBC World', 'Ceasefire talks resume as mediators gather'),
        item('CNN World', 'Ceasefire talks resume after a pause'),
        item('Reuters', 'Mediators meet again over Gaza truce'),
      ]), [], 'three shared words do not');
      assert.deepEqual(wordingOf([
        item('BBC World', 'What we know so far about it and the blast'),
        item('CNN World', 'Port blast: what we know so far about it'),
        item('Reuters', 'Explosion rocks port district'),
      ]), [], 'a run of filler words does not');
    });

    it('does not match a newsroom with its own editions', () => {
      assert.deepEqual(wordingOf([
        item('BBC World', 'Flooding closes ports along the Bangladesh coast'),
        item('BBC Asia', 'Flooding closes ports along the Bangladesh coast'),
        item('CNN World', 'Bangladesh storm shuts harbours'),
        item('Al Jazeera', 'Cyclone approaches Bangladesh'),
      ]), []);
    });

    it('does not compare headlines across languages', () => {
      assert.deepEqual(wordingOf([
        item('BBC World', 'Earthquake shakes central Japan, no tsunami warning issued'),
        item('CNN World', 'Strong earthquake jolts Japan'),
        item('Reuters', 'Japan quake: officials assess damage'),
        item('Le Monde', 'Earthquake shakes central Japan, no tsunami warning issued', { lang: 'fr' }),
      ]), []);
    });

    it('finds a valid run when a filler run of the same length comes first', () => {
      const wording = wordingOf([
        item('BBC World', 'What we know so far: rescue crews search damaged buildings'),
        item('CNN World', 'Rescue crews search damaged buildings: what we know so far'),
        item('Al Jazeera', 'Quake toll rises overnight'),
      ]);
      assert.deepEqual(wording.map((entry) => [entry.kind, entry.phrase.toLowerCase(), entry.outlets]), [
        ['unrelated', 'rescue crews search damaged buildings', ['BBC World', 'CNN World']],
      ]);
    });

    it('does not count a wire credit as a shared word', () => {
      assert.deepEqual(wordingOf([
        item('BBC World', 'Flooding closes Bangladesh ports - Reuters'),
        item('CNN World', 'Flooding closes Bangladesh ports - Reuters'),
        item('Al Jazeera', 'Cyclone nears Bangladesh'),
      ]), [], 'four headline words plus a credit');
      assert.deepEqual(wordingOf([
        item('BBC World', 'Flooding closes ports along the Bangladesh coast - Reuters'),
        item('CNN World', 'Flooding closes ports along the Bangladesh coast - Reuters'),
        item('Al Jazeera', 'Cyclone nears Bangladesh'),
      ]).map((entry) => [entry.kind, entry.phrase]), [['wire', 'Flooding closes ports along the Bangladesh coast']]);
    });

    it('treats an "AP" credit as a wire credit', () => {
      assert.deepEqual(wordingOf([
        item('BBC World', 'Flooding closes Bangladesh ports - AP'),
        item('CNN World', 'Flooding closes Bangladesh ports - AP'),
        item('Al Jazeera', 'Cyclone nears Bangladesh'),
      ]), [], 'four headline words plus an AP credit');
      assert.deepEqual(wordingOf([
        item('BBC World', 'Flooding closes ports along the Bangladesh coast - AP'),
        item('CNN World', 'Flooding closes ports along the Bangladesh coast'),
        item('Al Jazeera', 'Cyclone nears Bangladesh'),
      ]).map((entry) => [entry.kind, entry.phrase]), [['wire', 'Flooding closes ports along the Bangladesh coast']]);
    });

    it('keeps the wire credit of a repeated headline whichever copy comes first', () => {
      const phrase = 'Flooding closes ports along the Bangladesh coast';
      for (const [first, second] of [[phrase, `${phrase} - Reuters`], [`${phrase} - Reuters`, phrase]]) {
        const wording = wordingOf([
          item('BBC World', first!),
          item('BBC World', second!),
          item('CNN World', phrase),
          item('Al Jazeera', 'Cyclone nears Bangladesh'),
        ]);
        assert.deepEqual(wording.map((entry) => [entry.kind, entry.outlets]), [['wire', ['BBC World', 'CNN World']]], first);
      }
    });

    it('keeps a wire credit that sits before the outlet suffix', () => {
      const wording = wordingOf([
        item('The Hindu', 'Flooding closes ports along the Bangladesh coast - Reuters - The Hindu'),
        item('Dawn', 'Flooding closes ports along the Bangladesh coast'),
        item('Al Jazeera', 'Cyclone nears Bangladesh'),
      ]);
      assert.deepEqual(wording.map((entry) => [entry.kind, entry.phrase]), [['wire', 'Flooding closes ports along the Bangladesh coast']]);
    });

    it('shows the phrase the most newsrooms share even when no pair has it as their longest run', () => {
      const p = 'Rescue crews search damaged buildings';
      const x = 'officials order evacuation of all coastal towns';
      const y = 'emergency shelters open across severely flooded districts';
      const z = 'hospitals prepare extra beds for injured residents';
      const wording = wordingOf([
        item('BBC World', `${p}: ${x}; ${y}`),
        item('CNN World', `${p}: ${x}; ${z}`),
        item('Al Jazeera', `${p}: ${y}; ${z}`),
      ]);
      assert.deepEqual(wording.map((entry) => [entry.phrase, entry.outlets.length]), [[p, 3]]);
    });

    it('keeps vowel signs inside words, so the phrase matches the headline', () => {
      const first = 'बाढ़ के कारण बांग्लादेश के तट पर बंदरगाह बंद';
      const wording = wordingOf([
        item('BBC World', first, { lang: 'hi' }),
        item('CNN World', `${first}, अधिकारियों ने कहा`, { lang: 'hi' }),
        item('Al Jazeera', 'चक्रवात से पहले तैयारी तेज', { lang: 'hi' }),
      ]);
      assert.equal(wording.length, 1);
      assert.ok(first.includes(wording[0]!.phrase), wording[0]!.phrase);
    });

    it('compares a main-language pair even when the third outlet writes in another language', () => {
      const wording = wordingOf([
        item('Reuters', 'Flooding closes ports along the Bangladesh coast'),
        item('BBC World', 'Flooding closes ports along the Bangladesh coast'),
        item('Le Monde', 'Les inondations ferment les ports du Bangladesh', { lang: 'fr' }),
      ]);
      assert.deepEqual(wording.map((entry) => [entry.kind, entry.outlets]), [['wire', ['Reuters', 'BBC World']]]);
    });

    it('compares only the first 40 headlines of a story, so a large story stays cheap', () => {
      const filler = Array.from({ length: 40 }, (_, i) => item(`Desk ${i}`, `Local report ${i} on regional ${i} events`));
      const shared = [
        item('BBC World', 'Flooding closes ports along the Bangladesh coast'),
        item('CNN World', 'Flooding closes ports along the Bangladesh coast'),
      ];
      assert.equal(wordingOf([...shared, ...filler]).length, 1, 'within the first 40');
      assert.deepEqual(wordingOf([...filler, ...shared]), [], 'after the first 40');
    });
  });
});
