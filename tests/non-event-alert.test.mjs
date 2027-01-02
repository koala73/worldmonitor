import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isNonEventAlertHeadline } from '../shared/non-event-alert.js';

const NON_EVENTS = [
  ['Afternoon recap: Israel kills 9 in Gaza, threatens to displace 1 million', undefined],
  ['Daily_Brief: More than 40 #RSF drone strikes kill 19 civilians in #Sudan’s #Blue_Nile State - Addis Standard', undefined],
  ['Morning brief: Ukraine war latest', undefined],
  ['Weekly roundup: Middle East clashes', undefined],
  ['Deadly strikes on Ukraine as NATO meets | Morning News Bulletin 3 December 2026 - SBS', undefined],
  ['Strikes rock Kyiv – Evening News Roundup', undefined],
  ['Watch: Israeli attack on residential building in Gaza City wounds children - Middle East Eye', undefined],
  ['VIDEO: Missiles strike warehouse in Odesa', undefined],
  ['Video shows aftermath of deadly air strike at Myanmar wedding venue', undefined],
  ['Footage captures smoke rising over refinery after strike', undefined],
  ['Moment missile hits central Kyiv', undefined],
  ['Moment after missile hits Kyiv', undefined],
  ['The moment explosion rocks Beirut port', undefined],
  ['Hormuz turns into war zone: 69 US drones lost, 15 ships hit despite US protection. Is America losing its grip on the strait?', undefined],
  ['Explosions on two tankers—is the Strait of Hormuz becoming increasingly dangerous? - The Business Standard', undefined],
  ['Is Russia about to send a nuclear weapon into space? - video', undefined],
  ['The attack on the Slavyansk Oil Refinery: what is known? - Цензор.НЕТ', undefined, 'Цензор.НЕТ'],
  ['The attack on the Slavyansk Oil Refinery: what is known? - Цензор.НЕТ', undefined, ['Цензор.НЕТ', 'Ukraine Google News']],
  ['two-oil-tankers-hit-sea-mines-strait-of-hormuz-catch-fire-iran-frees-vessels Archives - TV ONE USA', undefined],
  ['Strait of Hormuz Archives - Shipping Daily', undefined],
  ['WATCH LIVE: White House press briefing on Middle East', undefined],
  ['Opinion: Iran blockade risks global recession', undefined],
  ['Analysis: Why the ceasefire talks collapsed', undefined],
  ['Explainer: What closing the Strait of Hormuz means for oil', undefined],
  ['Nuclear escalation looms over Europe', 'https://example.com/opinion/nuclear-escalation'],
  ['Chernobyl meltdown: 40 years ago today', undefined],
  ['On this day in 1986: Chernobyl reactor explodes', undefined],
  ['CBS News Radio flashback: D-Day, Invasion of Normandy in 1944', undefined],
  ['40th anniversary of the Chernobyl disaster', undefined],
  ['40th anniversary of the Chernobyl reactor explosion', undefined],
  ['Remembering the victims of the 2005 London bombings', undefined],
  ['Remembering the victims killed in the 2005 London bombings', undefined],
  ['Special report: remembering the victims of the 2005 London bombings', undefined],
  ['20th anniversary of the 2005 London bombings', undefined],
  ['10 years after the Paris attacks', undefined],
  ['Ukraine marks 4th anniversary of Russian invasion', undefined],
  // An index of earlier coverage, sent to 62 subscribers as critical on 2026-12-30.
  ['Catch up on the AP’s coverage of the US airstrikes on Cuba - AP News', undefined, 'AP News'],
  ['Catch up on the AP’s coverage of the US airstrikes on Cuba', undefined, 'Winnipeg Free Press'],
  ['What we know so far about US strikes on Cuba - Reuters', undefined, 'Reuters'],
  ['Here\'s what to know about the US military strikes on Cuba', undefined],
  ['Here’s what we know about the strike on Havana', undefined],
  ['Everything We Know About the US Attack on Cuba', undefined],
  ['What to Know About the U.S. Military Strike on Cuba', undefined],
  ['UN Security Council holds emergency meeting after US strikes on Cuba - as it happened - Reuters', undefined, 'Reuters'],
  ['Trump says ‘no immediate’ Iran plan – as it happened', undefined],
  // A toll update under ten is a follow-up to a strike already reported (#12375).
  ['Death toll in Israel strike on tents sheltering Gaza displaced people rises to two - Middle East Eye', undefined, 'Middle East Eye'],
  ['Death toll from Israeli strike on Gaza apartment rises to four - Middle East Eye', undefined, 'Middle East Eye'],
  ['Death toll from Russian attacks in Rivne region rises to two', undefined],
  ['Death toll from Russian strike on Izium rises to three, 21 injured', undefined],
  ['Death toll from Russian strike on outskirts of Vinnytsia rises to three, with 13 injured', undefined],
  ['Death toll from Russian attack in Dymer rises to four \u2013 Zelensky', undefined],
  ['Injury toll from strike on central Zaporizhzhia rises to six', undefined],
  ['Update: Death toll in Kherson shelling climbs to 5', undefined],
  ['Breaking: Death toll in Kyiv strike rises to four', undefined],
  ['Kyiv attack death toll rises to two', undefined],
  ['Death toll in Kherson shelling rises to four, local official, rescuers say', undefined],
  ['Death toll rises to two in Kherson', undefined],
  ['Death toll in Kherson shelling rises to four, Ukrainian emergency service says', undefined],
  ['Death toll from Gaza strike rises to three, Gaza health ministry says', undefined],
  ['Death toll from Odesa port strike reaches nine, governor says', undefined],
  // Daily retail bullion/fuel rate-sheet boilerplate (#audit).
  ['Silver Rate Today in Koderma (02 Jan 2027) - Kotak Neo', undefined, 'Kotak Neo'],
  ['Gold Rate Today in Mumbai (02 Jan 2027)', undefined],
  ['Gold price today in Mumbai hits Rs 90,000 per 10 grams', undefined],
  ['24K Gold Price Today in Delhi - Goodreturns', undefined],
];

const BREAKING_EVENTS = [
  // A recap phrase inside a report that names its own event is left to the classifier.
  ['US launches strike on Cuba: What we know', undefined],
  ['Iran attacks US base in Kuwait; here\'s what to know about the strike', undefined],
  ['Russian troops catch up on retreating column, killing 40', undefined],
  ['Witness describes missile strike on Kyiv as it happened, 12 dead', undefined],
  ['Trump announces first strike on Cuba, vows more if Havana retaliates', undefined],
  ['Inferno engulfs gas tanker in strait of Hormuz after reported strike – video - The Guardian', 'https://www.theguardian.com/world/video/2026/nov/28/tanker'],
  ['Saudi-led coalition strikes Houthi targets as the Iran-backed group vows to hit key ports', 'https://www.cnbc.com/2026/11/29/saudi-houthi-strikes.html'],
  ['Myanmar military airstrikes on wedding and market kill at least 30', 'https://www.theguardian.com/world/2026/nov/28/myanmar'],
  ['Russian strikes kill 14 in Kyiv overnight', 'https://example.com/world/strike?utm_source=/opinion/promo#/opinion/footer'],
  ['Iran closes Strait of Hormuz', 'https://www.reuters.com/world/middle-east/iran-hormuz'],
  ['Russian missile strike kills 20 in Kyiv on war anniversary', 'https://www.reuters.com/world/europe/kyiv-strike'],
  ['Russian missile strike kills 20 in Kyiv on invasion anniversary', 'https://www.reuters.com/world/europe/kyiv-strike-2'],
  ['Russia pounds Kharkiv power grid on war anniversary', 'https://www.reuters.com/world/europe/kharkiv-grid'],
  ['Russia shells Kherson on anniversary of liberation, killing 4', 'https://www.reuters.com/world/europe/kherson-shelling'],
  ['Gunmen storm church in Kaduna, killing 30, on anniversary of massacre', 'https://www.reuters.com/world/africa/kaduna-church'],
  ['Ukraine marks 4th anniversary of invasion as Russia pounds Kharkiv', 'https://www.reuters.com/world/europe/ukraine-anniversary-kharkiv'],
  ['Remembering the victims as Russian strikes kill 20 in Kyiv', 'https://www.reuters.com/world/europe/kyiv-remembrance-strike'],
  ['10 years after Paris attacks, gunmen kill 20 in a new assault', 'https://www.reuters.com/world/europe/paris-new-assault'],
  ['Israel launches strikes on Beirut on war anniversary', 'https://www.reuters.com/world/middle-east/beirut-strike'],
  ['Russia attacks Odesa infrastructure, destroying Ukrainian grain on Holodomor Remembrance Day', 'https://kyivindependent.com/odesa'],
  ['Pentagon briefing says surface-to-air missiles intercepted drones over Red Sea', 'https://apnews.com/article/red-sea-drones'],
  ['Iran war live: Tanker on fire in Hormuz as fighting in Yemen continues', 'https://www.aljazeera.com/news/liveblog/iran-war'],
  ['‘Not an accident’: Russian missiles hit Poland as Ukraine’s allies wrap first major postwar force drill', 'https://www.defensenews.com/2026/12/01/poland'],
  ['Can the ceasefire hold? - Russia launches 100 missiles at Kyiv', 'https://example.com/world/kyiv-strikes'],
  ['Can the ceasefire hold? - Russia strikes Kyiv', 'https://example.com/world/kyiv-strikes-2'],
  ['Can the ceasefire hold? - Russia bombs Kyiv', 'https://example.com/world/kyiv-bombs'],
  ['Can the ceasefire hold? - Iran attacks US base today', 'https://example.com/world/iran-base'],
  ['Can the ceasefire hold? - Iran Attacks US Base Today', 'https://example.com/world/iran-base-tc'],
  ['Will Iran retaliate? - US bombs Fordow, AP', 'https://example.com/world/fordow'],
  ['Will Iran retaliate? - US Bombs Fordow, AP', 'https://example.com/world/fordow-tc'],
  ['Can the truce hold? - Houthis sink tanker', 'https://example.com/world/hormuz-sink'],
  ['Who hit the tanker? Iran strikes second vessel in Hormuz', 'https://example.com/world/hormuz'],
  ['Moment of truth: Russia invades Moldova', 'https://example.com/world/moldova'],
  ['Moments after ceasefire takes effect, rockets hit border', 'https://example.com/world/border-rockets'],
  ['Missile hits Kyiv at moment of diplomatic visit', 'https://example.com/world/kyiv-moment'],
  // A toll of ten or more, a toll that is not the headline's opening claim,
  // and a toll joined to a new event stay with the classifier (#12375).
  ["Death toll from Russian strike on apartment building in Kyiv region's Dymer rises to 11", undefined],
  ["Death toll in Nigeria's Plateau attacks rises to 80, local official, youth group say - Reuters", undefined, 'Reuters'],
  ['Death toll from RSF assault on El Fasher rises to 1,500', undefined],
  ['Death toll after Myanmar earthquake rises to 2,000', undefined],
  ['Death toll from Kharkiv strike rises to 9,000', undefined],
  ['Death toll from Odesa strike rises to nine as second wave of drones hits port', undefined],
  ['Death toll from Kharkiv strike rises to five; Russia launches new missile barrage', undefined],
  ['Death toll from Kharkiv strike rises to five after fresh shelling overnight', undefined],
  ['Russia strikes Kyiv again as death toll from Monday attack rises to five', undefined],
  ['New strike on Gaza school kills two, raising death toll to nine', undefined],
  ['Civilian death toll hits five-year high in Sudan', undefined],
  ['Death toll rises to two dozen in Kyiv strike', undefined],
  ['Gold price surges past $3,000 after US strikes on Iran', undefined],
  ['Silver jumps after mine strike kills 4 in Peru', undefined],
  ['Gold price today in Mumbai after port strike', undefined],
  ['Gold price today in Mumbai amid refinery blast', undefined],
  // Only an attribution, an injury count, a place or the outlet may follow the
  // count. Anything else can be a development of its own.
  ['Death toll in Gaza strike rises to two as ceasefire collapses', undefined],
  // A claim before the toll, or a new attack named in it, is not a follow-up.
  ['Russia invades Moldova: Death toll rises to two', undefined],
  ['Death toll from new strike on Gaza school rises to two', undefined],
  ['New strike death toll rises to two', undefined],
  // The count that decides is the opening toll's own.
  ['Death toll rises to 12, injury toll climbs to nine', undefined],
  ['Death toll at 12 as injury toll climbs to nine', undefined],
  // The toll's subject is one incident, not a clause that reports another.
  ['Death toll in Kyiv strike as Russia invades Moldova rises to two', undefined],
  ['Death toll from Israeli strike that also destroyed Gaza hospital rises to two', undefined],
  ['Death toll in Gaza strike amid ceasefire collapse rises to two', undefined],
  ['Death toll in Kyiv strike during Russian mobilisation rises to two', undefined],
  ['Death toll in Gaza strike following ceasefire collapse rises to two', undefined],
  ['Death toll in Gaza strike after truce talks fail rises to two', undefined],
  ['Death toll in Gaza strike, Hezbollah leader assassination rises to two', undefined],
  ['Death toll from Kyiv strike and Odesa port explosion rises to two', undefined],
  ['Death toll in Gaza strike with truce talks suspended rises to two', undefined],
  // An attribution is a role with known modifiers, not any words before one.
  ['Death toll rises to two, gunmen kidnap governor', undefined],
  ['Death toll rises to two, Putin sacks defence minister', undefined],
  ['Death toll in Kyiv strike rises to four as Russia declares general mobilisation', undefined],
  ['Death toll in Gaza strike rises to two, truce talks collapse', undefined],
  ['Death toll in Kyiv strike rises to four, fresh strike kills governor', undefined],
  ['Death toll in Gaza strike rises to two, ceasefire over, officials say', undefined],
  ['Death Toll In Gaza Strike Rises To Two - Truce Talks Collapse', undefined, 'Gulf News'],
  ['Death toll in Beirut blast rises to three with government set to resign', undefined],
  ['Death toll in Kyiv strike rises to four as rescuers pull bodies from rubble', undefined],
  ['Israeli strike on Gaza kills two, wounds several others - Middle East Eye', undefined, 'Middle East Eye'],
];

describe('isNonEventAlertHeadline', () => {
  for (const [title, link, publisher] of NON_EVENTS) {
    it(`flags non-event: ${title.slice(0, 70)}`, () => {
      assert.equal(isNonEventAlertHeadline(title, link, publisher), true);
    });
  }

  for (const [title, link, publisher] of BREAKING_EVENTS) {
    it(`keeps breaking event: ${title.slice(0, 70)}`, () => {
      assert.equal(isNonEventAlertHeadline(title, link, publisher), false);
    });
  }

  it('rejects non-strings and empty titles', () => {
    assert.equal(isNonEventAlertHeadline(undefined), false);
    assert.equal(isNonEventAlertHeadline(null), false);
    assert.equal(isNonEventAlertHeadline('   '), false);
  });

  it('does not judge a toll update by a title cut short', () => {
    const attributions = ', regional governor says'.repeat(9);
    const fill = 300 - `Death toll from Russian strike on Kiv rises to two, 18 injured${attributions}`.length;
    const whole = `Death toll from Russian strike on K${'y'.repeat(fill)}iv rises to two, 18 injured${attributions}`;
    assert.equal(whole.length, 300);
    assert.equal(isNonEventAlertHeadline(whole), true, 'a toll update that fits is matched');
    assert.equal(isNonEventAlertHeadline(`${whole}; Russia invades Moldova`), false, 'the part past 300 characters is not read');
  });

  it('stays linear on long crafted inputs', () => {
    const started = performance.now();
    isNonEventAlertHeadline(`${'word-'.repeat(10_000)}end`);
    assert.ok(performance.now() - started < 50, 'crafted headline must not stall the relay');
  });
});
