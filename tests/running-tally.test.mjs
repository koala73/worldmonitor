// Headlines from the relay score log, 2026-11-20 to 2026-11-27. The running
// totals were labelled critical and one reached 26 realtime subscribers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { isRunningTally } from '../shared/running-tally.js';

const RUNNING_TOTALS = [
  '17 Children Martyred in Gaza This Month',
  'Israeli strikes kill 17 children in Gaza this month',
  'Israeli strikes kill 16 schoolchildren so far this month, Gaza ministry says',
  '25 civilians killed in Sudan over the past month',
  '40 killed in clashes in one month',
  'Gaza death toll rises to 74,736 as Israeli aggression continues',
  'Gaza death toll exceeds 74,000',
  'Gaza death toll rises to 1,671',
  'Number of martyrs in war on Gaza rises to 74742',
  'Death toll in Israel’s genocidal war on Gaza rises to 74,746',
  'Fast-moving Ebola outbreak reaches 12,000 cases as authorities struggle to contain the spread of the disease',
  'Russia fired 165 missiles at Ukraine this week, including North Korean ballistic weapons — Zelenskyy',
  'Russia launches approximately 2,700 drones, nearly 1,460 glide bombs, and 165 missiles at Ukraine in one week – Zelensky',
  'fars | Deputy FM: Over 4,300 Children Killed, 5,571 Injured in 15 Years of Saudi-Led War on Yemen',
  'Leaked data suggests 500,000 Russian soldiers killed since start of Ukraine invasion',
  'Iran fires 500 missiles this month in a bid to attack Israel',
  'Iran launches 200 drones this week in an effort to strike bases',
  'Israeli shelling kills 200 in Gaza so far this month',
  'Russian bombardment kills 150 civilians this month',
  '200 killed in Israeli bombardment this month',
  'Almost 1,700 Palestinians, including 360 children, killed during Gaza ceasefire - TASS',
  'Over 2,500 civilians killed during Sudan conflict',
  '200 freed prisoners killed in Sudan over the past month',
  '200 freed Palestinian prisoners killed in Sudan over the past month',
  '50 released hostages killed in airstrikes this month',
  'Russian attacks on Kyiv kill 19, injure about 160 over past three days',
  'Russian strikes on Kyiv kill 19 over the last 3 days',
  '16 terrorists killed in multiple Balochistan IBOs over past 3 days: ISPR',
  '25 civilians killed in Sudan over the past few days',
  'Russian strikes kill 19 in Kyiv in the past couple of days',
  'Russian strikes kill 19 in Kyiv over past several days',
  '19 killed in Kyiv over three days',
  '19 killed in three days of Russian strikes on Kyiv',
  '30 killed during three days of clashes in Sudan',
  'Two days of Russian attacks on Kyiv leave 14 dead and 96 injured',
  'Ukraine: Two days of Russian attacks on Kyiv leave 14 dead',
  'Past three days of Russian strikes on Kyiv leave 19 dead',
  'Three Tankers Attacked in Two Days in Strait of Hormuz Crisis - The Maritime Executive',
  'Russia fires 200 drones at Ukraine in two days',
  'Russian attacks on Kyiv kill 19, injure about 160 over past 72 hours',
  '25 killed in Gaza in the past 72 hours',
  '25 civilians killed in Russian drone and missile attacks on Kyiv over past three days',
  'Over the past three days, Russian attacks on Kyiv killed 19 and injured 160',
  'Gaza death toll over past three days reaches 40',
  '10 strikes over past three days',
  'At least 10 strikes over past three days',
  'Amid ongoing clashes, 25 civilians killed in Sudan over the past three days',
  'Two days of Russian attacks on Kyiv claim 14 lives',
  'Two days of Russian attacks on Kyiv raise death toll to 40',
  '200 drones fired over past three days',
  '19 killed in Kyiv over past three days; UN calls emergency meeting',
  '[Nearly 1,000 Civilians Killed Monthly in Sudan',
  'Nearly 1,000 civilians killed monthly in Sudan',
  'Nearly 1,000 civilians die monthly in Sudan',
  '1,000 civilians killed per month in Sudan',
  '1,000 civilians killed a month in Sudan',
  '1,000 civilians killed every month in Sudan',
  '1,000 civilians killed each month in Sudan',
  'Sudan war kills nearly 1,000 civilians monthly',
  'Sudan war continues to kill 1,000 civilians monthly',
  'Sudan war kills 1,000 civilians a month',
  'Hundreds of civilians killed weekly in Darfur',
  'UN: 100 children killed daily in Gaza',
  '50 civilians killed per day in Sudan',
  '50 civilians killed every day in Sudan',
  'Over 10,000 civilians killed annually in conflict',
  'Russia launches 500 drones a week at Ukraine',
  'Monthly death toll in Sudan nears 1,000',
  "Sudan's monthly civilian death toll hits 1,000",
  'Weekly civilian casualties in Darfur top 200',
  'Annual death toll in Sudan war exceeds 12,000',
  'Sudan war averaging 50 civilian deaths a day',
  'An average of 50 civilians killed a day in Sudan',
  '50 civilians killed on average a day in Sudan',
  'Nearly 1,000 civilians killed in a month in Sudan',
  '200 civilians killed in a week of Russian strikes on Kyiv',
  '1,000 civilians killed in a month of fighting in Darfur',
  'Nearly 1,000 civilians killed over a month in Sudan',
  '200 civilians killed over three months in Darfur',
  '400 civilians killed within a month in Sudan',
  '1,000 civilians killed over the course of a month in Sudan',
  'Nearly 1,000 civilians killed in Sudan in November',
  'Nearly 1,000 civilians killed in Sudan in Nov.',
  'UN: 1,000 civilians killed in Nov. in Sudan',
  'UN: 1,000 civilians killed in Sudan during the month of March',
  'Over 12,000 civilians killed in Sudan in 2025',
  'Every month, nearly 1,000 civilians are killed in Sudan',
  'In November, 1,000 civilians were killed in Sudan',
  'In Nov., 1,000 civilians were killed in Sudan',
  'Monthly, nearly 1,000 civilians are killed in Sudan',
];

const NEW_EVENTS = [
  'WHO declares pandemic as outbreak reaches 12,000 cases',
  'Israeli strike kills 17 in Gaza',
  'Israeli strike kills 17 at school rebuilt last month',
  'Israeli strike kills 17 at Gaza school rebuilt last year',
  'Israeli shelling kills 17 at Gaza school rebuilt this year',
  'Israeli strike on Gaza school kills 17 at shelter rebuilt this year',
  'Israeli strike on Gaza shelter kills 17 this week',
  'Russian missile strike in Kyiv kills 14 at plant opened this month',
  '17 killed in Israeli airstrike on school rebuilt in the past month',
  'Israeli forces kill 17 in a single airstrike this week',
  'Russian forces kill 14 in an overnight missile strike this week',
  '17 killed in a single Israeli airstrike this month',
  '17 killed in a single bombardment this month',
  "Death toll from Russian strike on apartment building in Kyiv region's Dymer rises to 11",
  'Death toll from Russian attack in Dymer rises to four – Zelensky',
  '16 killed, 10 injured in W. Kordofan shelter drone strike',
  'Israeli strikes kill at least 16 Palestinians across Gaza over past day',
  'Russian attacks kill 12, injure 82 across Ukraine over past day as country reels from mass overnight strike',
  'Gaza’s health ministry says 19 Palestinians killed by Israeli attacks in 48 hours',
  'Iran attacks 60 ships in eight weeks as new strike on bulker reported',
  'Iran attacks 64 ships in eight weeks as multiple vessels are hit in same incident',
  'Putin’s prized bridge to occupied Crimea has been hit for the third time this week',
  'COP31 climate talks collapse without a deal over fossil fuels, 1st time in 17 years',
  'Deadliest attack on Kyiv since 2022 kills 31',
  'Iran closes Strait of Hormuz',
  'Russia launches 500 drones and 40 missiles at Ukraine in largest attack this year',
  'Iran fires missiles at Israel in most serious escalation since October 7',
  'Army seizes power in Burkina Faso, second coup in three years',
  'Third Russian strike on Kyiv in two weeks kills 14',
  'Death toll from RSF assault on El Fasher rises to 1,500',
  'Death toll in RSF assault on El Fasher rises to 1,500',
  'Death toll after Myanmar earthquake rises to 2,000',
  'Israel and Hamas agree ceasefire after war that killed 70,000 since October 7',
  'Gaza ceasefire collapses after 1,700 killed during Gaza ceasefire',
  'Gaza ceasefire extended after 1,700 killed during truce',
  '1,700 killed during truce as ceasefire collapses',
  '1,700 killed during war as ceasefire announced',
  '15 civilians killed during Gaza ceasefire in overnight strike',
  '1,200 civilians killed during Gaza ceasefire in overnight strike',
  'Hamas releases 1,000 prisoners taken during war',
  'Hamas releases 1,000 prisoners wounded during war',
  'Hamas released 1,000 prisoners wounded during war',
  '1,000 wounded prisoners freed in Gaza this month',
  'Russia frees 1,200 Ukrainians abducted during invasion in prisoner swap',
  'Earthquake leaves 1,200 dead during Gaza ceasefire',
  'Magnitude 7.2 earthquake in Myanmar kills 1,200 during civil war',
  '1,200 dead after earthquake during Gaza ceasefire',
  'Second tanker carrying Indian seafarers attacked in Hormuz in two days',
  'Third Russian strike on Kyiv in two days kills 14',
  'A third straight day of Russian daylight strikes kills 4 in Kyiv - AP News',
  'Russian strike on Kyiv shopping mall kills four, after days of deadly attacks - Reuters',
  'Russian drones hit Kyiv mall after two days of Russian attacks',
  'Israel launches ground operation after three days of airstrikes',
  'Niger: Bandits kill 52 in two-day attack',
  'Russia strikes Kyiv killing 10 as NATO summit begins in three days',
  'Russia bombs Kyiv, killing 10, ahead of NATO summit in three days',
  'Russia strikes Kyiv; NATO to deploy 200 troops in three days',
  'Russian drones hit Kyiv after lull in attacks over past three days',
  'Russian drones hit Kyiv after 10 strikes over past three days',
  'Russian drones hit Kyiv after at least 10 strikes over past three days',
  'Russian drones hit Kyiv after 1,200 strikes over past three days',
  'Russia launches fresh strikes on Kyiv, killing 5, after firing 200 drones in three days',
  'Russian drones hit Kyiv after Gaza death toll over past three days reaches 40',
  'Two days of Russian attacks on Kyiv prompt NATO to enter the war',
  'Two days of Russian attacks on Kyiv prompt Ukraine to fire 20 missiles at Moscow',
  'Over the past three days, 3 NATO countries joined the war',
  'Rebels claim 3 cities in two days',
  'US leaves 2 bases in three days',
  'Israel launches ground operation; 200 drones fired over past three days',
  'Russia will launch 200 missiles at Ukraine in three days',
  'Over the past three days, Iran warned it will launch 200 missiles tomorrow',
  'Over the past three days, Iran threatened to launch 200 missiles',
  'Israel bombs Beirut during three days of national mourning',
  'Israel bombs Beirut in three days of national mourning',
  'Israel fires 20 missiles in three days of national mourning after attacks',
  'Two days of national mourning after attacks leave 10 dead in stampede',
  'IRGC reports three oil tanker explosions in Strait of Hormuz in one day',
  '50 killed in march on capital',
  '5 killed in strike on Daily News headquarters',
  'Russian strikes kill 14 at bridge repaired a month ago',
  'Russian strikes kill 14 at power plant built in 2024',
  '14 killed in strike a month after ceasefire',
  'First strike in a month kills 5 in Kyiv',
  'Deadliest attack in November kills 30 in Kharkiv',
  'Israel launches ground operation after 1,000 killed monthly in Sudan',
  'Russia strikes Kyiv; 1,000 civilians killed monthly in Sudan',
  'Russia will launch 500 drones monthly at Ukraine',
  'Russia bombs Kyiv, killing 10, ahead of NATO summit in November',
  'Daily Mail reports 10 killed in overnight strike',
  'Gunmen kill 50 at a weekly market in Nigeria',
  '50 civilians killed at weekly market in Sudan',
  'Russian forces kill 14 at bridge repaired over a month ago',
  'Russia launches 500 drones in June 12 attack on Ukraine',
  '50 killed in January 6 attacks',
  '50 civilians die in Israeli airstrike in November',
  'Gunmen kill 50 at a month-old refugee camp',
  'Israel fires 20 missiles during a week of national mourning',
  'Israel fires 20 missiles during two weeks of national mourning',
  'Israel fires 20 missiles in one week of national mourning',
  'Gunmen kill 50 at a cattle market held every week in Nigeria',
  'Gunmen kill 30 at a bus station used every day',
  'Hajj stampede: annual pilgrimage deaths rise to 1,400',
  'Shelling kills 20 in Khartoum, as daily casualties rise',
  'Shelling kills 20 in Khartoum as weekly death toll rises',
  '50 killed at a village shelled daily in Sudan',
  'Gunmen kill 50 at a camp barely a month old',
  '17 killed by an Israeli airstrike in November',
  '17 killed from the Israeli airstrike in November',
  '40 killed in shelling of a town under siege for a month',
  '40 killed in shelling of a town besieged for a month',
  '40 killed at hospital shut for a year',
  'Iran to launch 500 missiles at Israel in December',
  '50 civilians die in an earthquake in November',
];

describe('isRunningTally', () => {
  for (const title of RUNNING_TOTALS) {
    it(`a running total: ${title.slice(0, 70)}`, () => assert.equal(isRunningTally(title), true));
  }
  for (const title of NEW_EVENTS) {
    it(`a new event: ${title.slice(0, 70)}`, () => assert.equal(isRunningTally(title), false));
  }
  it('stays fast on a long run of digits and commas', () => {
    const started = performance.now();
    isRunningTally(`Death toll rises to ${'1,'.repeat(32_000)}1`);
    assert.ok(performance.now() - started < 50, 'a crafted headline must not stall the relay');
  });
  // Safari before 16.4 (iOS 15) has no lookbehind and throws when the module
  // builds such a pattern, so the dashboard's breaking-news alerts never load
  // (WORLDMONITOR-1HP).
  it('builds no lookbehind pattern, which Safari before 16.4 rejects', async () => {
    const source = readFileSync(new URL('../shared/running-tally.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\(\?<[=!]/);
    const NativeRegExp = globalThis.RegExp;
    globalThis.RegExp = new Proxy(NativeRegExp, {
      construct(target, args) {
        const pattern = args[0] instanceof NativeRegExp ? args[0].source : String(args[0]);
        if (/\(\?<[=!]/.test(pattern)) throw new SyntaxError('Invalid regular expression: invalid group specifier name');
        return Reflect.construct(target, args);
      },
    });
    try {
      const fresh = await import(`../shared/running-tally.js?safari15=${Date.now()}`);
      assert.equal(fresh.isRunningTally('Russian attacks on Kyiv kill 19, injure about 160 over past three days'), true);
    } finally {
      globalThis.RegExp = NativeRegExp;
    }
  });
  it('is false for a value that is not a string', () => {
    assert.equal(isRunningTally(undefined), false);
    assert.equal(isRunningTally(null), false);
  });
});
