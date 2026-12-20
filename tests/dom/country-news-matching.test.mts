import { describe, expect, it } from 'vitest';

import { CountryIntelManager } from '@/app/country-intel';
import { countryTermIndex } from '../../shared/country-headline-match';

describe('country brief news matching', () => {
  it('recognizes French demonym headlines for France', () => {
    expect(
      CountryIntelManager.isCountryHeadline('French unions announce a national protest', 'France', 'FR'),
    ).toBe(true);
  });

  it('recognizes the common US and U.S. headline forms', () => {
    expect(
      CountryIntelManager.isCountryHeadline('US announces new sanctions package', 'United States', 'US'),
    ).toBe(true);
    expect(
      CountryIntelManager.isCountryHeadline('U.S. announces new sanctions package', 'United States', 'us'),
    ).toBe(true);
  });

  it('does not treat the lowercase pronoun us as the US country code', () => {
    expect(
      CountryIntelManager.isCountryHeadline('Officials ask us to remain calm', 'United States', 'US'),
    ).toBe(false);
  });

  it('does not treat US as a country boundary inside an uppercase word', () => {
    const title = 'USD rises as China cuts rates';

    expect(CountryIntelManager.isCountryHeadline(title, 'United States', 'US')).toBe(false);
    expect(CountryIntelManager.isCountryHeadline(title, 'China', 'CN')).toBe(true);
  });

  it('keeps the first-country-mentioned rule for multi-country headlines', () => {
    expect(
      CountryIntelManager.isCountryHeadline('Iran considers latest US proposal', 'United States', 'US'),
    ).toBe(false);
    expect(
      CountryIntelManager.isCountryHeadline('US sends latest proposal to Iran', 'United States', 'US'),
    ).toBe(true);
  });

  // The display name ICU gives these countries never appears in a headline
  // ("Congo - Kinshasa"), so their briefs reported no coverage.
  it.each([
    ['CD', 'Congo - Kinshasa', "WHO boss again visits Ebola-hit DRC as violence hinders response"],
    ['CD', 'Congo - Kinshasa', 'Dr Tedros Returns to DR Congo to Call for Peace as Ebola Spreads'],
    ['CG', 'Congo - Brazzaville', "Republic of Congo's president reelected to fifth term"],
    ['MM', 'Myanmar (Burma)', 'Burmese military airstrikes destroy Catholic church'],
    ['MM', 'Myanmar (Burma)', 'Myanmar junta extends state of emergency'],
    ['BA', 'Bosnia & Herzegovina', 'Bosnian prosecution starts investigation into banned referendum'],
    ['CI', 'Côte d’Ivoire', "Côte d'Ivoire signs cocoa agreement"],
    ['CI', 'Côte d’Ivoire', 'Ivory Coast raises cocoa price'],
    ['PS', 'Palestinian Territories', 'Security Council briefing on the situation in Gaza'],
    ['SD', 'Sudan', 'Sudanese mothers despair as hungry children die'],
    ['JO', 'Jordan', 'Jordan Executes Three Men Over Church Attack'],
    ['JO', 'Jordan', 'Jordan Water Project Points to a Different Model of Foreign Assistance'],
    ['TD', 'Chad', 'Chad Army Accused Of Torture In Gold-Rich Area'],
  ])('matches %s under the names headlines use: %s', (code, country, title) => {
    expect(CountryIntelManager.isCountryHeadline(title, country, code)).toBe(true);
  });

  it.each([
    ['SD', 'Sudan', 'Going days without food: Inside South Sudan’s hunger crisis'],
    ['CG', 'Congo - Brazzaville', 'Democratic Republic of the Congo declares new Ebola zone'],
    ['JO', 'Jordan', 'Historic Michael Jordan basketball card sells for record $5.55 million'],
    ['TD', 'Chad', '‘Chad Powers’ Renewed for Third and Final Season at Hulu'],
    ['NL', 'Netherlands', 'Zendaya Reveals the “Ongoing Battle” Between Her and Tom Holland'],
    ['TT', 'Trinidad & Tobago', 'Trinidad Chambliss throws 26-yard touchdown'],
  ])('does not give %s a headline about something else', (code, country, title) => {
    expect(CountryIntelManager.isCountryHeadline(title, country, code)).toBe(false);
  });

  it('keeps the first-country-mentioned rule for names ICU spells differently', () => {
    expect(CountryIntelManager.isCountryHeadline('China signs mining deal with DR Congo', 'Congo - Kinshasa', 'CD')).toBe(false);
    expect(CountryIntelManager.isCountryHeadline('DR Congo signs mining deal with China', 'Congo - Kinshasa', 'CD')).toBe(true);
    // A demonym later in the title does not hide the unaccented name that leads it.
    expect(CountryIntelManager.isCountryHeadline("Cote d'Ivoire ports shut as Iran sanctions hit Ivorian exporters", 'Côte d’Ivoire', 'CI')).toBe(true);
    // Both positions are offsets into the same title, whatever spacing precedes them.
    expect(CountryIntelManager.isCountryHeadline("    US/Cote d'Ivoire trade talks", 'Côte d’Ivoire', 'CI')).toBe(false);
    // "polish" the verb is not a mention of Poland.
    expect(CountryIntelManager.isCountryHeadline('Officials polish US deal before Poland visit', 'Poland', 'PL')).toBe(false);
    expect(CountryIntelManager.isCountryHeadline('Polish officials sign US deal', 'Poland', 'PL')).toBe(true);
  });

  it.each([
    ['SD', 'Sudan', 'South Sudanese ask US officials to meet Sudanese delegates'],
    ['IE', 'Ireland', 'Northern Irish ask US officials to meet Irish delegates'],
    ['GN', 'Guinea', 'Guinea-Bissau asks US to mediate with Guinea'],
    ['NE', 'Niger', 'Niger Delta oil pleases US firms leaving Niger'],
  ])('does not count a neighbour\'s name as the first mention of %s', (code, country, title) => {
    expect(CountryIntelManager.isCountryHeadline(title, country, code)).toBe(false);
    expect(CountryIntelManager.isCountryHeadline(`${country} asks US officials for talks`, country, code)).toBe(true);
  });

  it.each([
    'Crisis in the South: Sudanese flee fighting',
    'Floods hit the South, Sudanese officials say',
  ])('keeps "%s", where punctuation splits the neighbour\'s name', (title) => {
    expect(CountryIntelManager.isCountryHeadline(title, 'Sudan', 'SD')).toBe(true);
  });

  it.each([
    ['JO', 'Jordan', 'Michael Jordan meets Iranian envoy; Jordanian firms say', false],
    ['TD', 'Chad', 'Chad Powers visits US as Chadian troops return', false],
    ['JO', 'Jordan', 'Michael Jordan shoes land as Jordan, US sign deal', true],
    ['TD', 'Chad', "Chad's army meets US envoy", true],
  ])('does not count a person as the first mention of %s: "%s, %s"', (code, country, title, expected) => {
    expect(CountryIntelManager.isCountryHeadline(title, country, code)).toBe(expected);
  });

  it('keeps positions aligned after a letter that grows when lowercased', () => {
    expect(CountryIntelManager.isCountryHeadline('İİİ UAE Poland', 'Poland', 'PL')).toBe(false);
    expect(CountryIntelManager.isCountryHeadline('İİİ uk Poland', 'Poland', 'PL')).toBe(false);
    expect(CountryIntelManager.isCountryHeadline('TÜRKİYE raises rates', 'Türkiye', 'TR')).toBe(true);
    expect(countryTermIndex('TÜRKİYE raises rates', 'TÜRKİYE')).toBe(0);
  });

  it.each(['Trinidad&Tobago', 'Trinidad & Tobago', 'Trinidad and Tobago'])('reads "%s" as the country name', (name) => {
    expect(CountryIntelManager.isCountryHeadline(`${name} extends state of emergency`, 'Trinidad & Tobago', 'TT')).toBe(true);
  });
});
