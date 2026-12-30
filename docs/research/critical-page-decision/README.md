# Who decides that a headline is critical

A critical alert interrupts subscribers. An LLM label makes that decision today, corrected by hand-written rules. This trial measures whether two decision models do it better. It runs in shadow: it changes no label and no alert.

## Why

On 2026-12-30 "Catch up on the AP's coverage of the US airstrikes on Cuba - AP News" was sent as a critical event. The labelling prompt already says that a follow-up is not critical, and the LLM labelled it critical anyway. Since 2026-11-27, eight pull requests have added rules for headlines like it (`shared/non-event-alert.js` and `shared/running-tally.js`) and two have rewritten the prompt. Each rule covers the shape that was just reported.

An older shadow (`classify:jev-shadow:v1`) asks Jev to choose one of five levels with the LLM's own prompt. That tests a different design. It rated "Pope calls for urgent U.S.-Cuba talks" critical and "Five tankers catch fire after hitting mines in Strait of Hormuz" only high.

## The candidate

`scripts/lib/critical-page-shadow.cjs` cascades Jev 1.14 into Gemini Decision 2 on four yes/no questions about the headline text. Jev runs first on every headline; Gemini is called only when Jev votes to page:

| Question | A page needs |
|---|---|
| Is the main news in `headline` a major war, security, infrastructure, market, disaster, or outbreak emergency? | yes |
| Does `headline` report that this main event just happened, is underway, or just took effect? | yes |
| Is the main news of `headline` a follow-up, reaction, or coverage wrapper rather than a new breaking event? | no |
| Is an ongoing running tally, periodic rate, or incremental toll update the only news in `headline`? | no |

The bar is 0.5 on each question. Both models must say page (if Jev says no, Gemini is skipped and the decision is no). There is no list of examples to extend.

## Practice set

`tests/fixtures/critical-page-practice.json` holds 701 headlines: 397 from the tests, statements and alert replays behind past fixes, and 304 that production labelled critical or high. Two models from different vendors (independent of Jev and Gemini) labelled them blind under the brief below, without seeing any decision. They agreed on 544, and neither was unsure on 542. Counts below are for those 542. `tests/critical-page-shadow.test.mjs` recomputes them.

| | Events missed, live | Wrong pages, live | Events missed, past fixes | Wrong pages, past fixes |
|---|---|---|---|---|
| Today: label and rules | 13 of 103 | 2 of 150 | 16 of 128 | 7 of 161 |
| Jev → Gemini cascade | 4 of 103 | 2 of 150 | 4 of 128 | 2 of 161 |
| Jev alone | 2 of 103 | 7 of 150 | 2 of 128 | 15 of 161 |

This is a reason to run the trial, not a result. The questions were refined using this set plus synthetic disaster, outbreak, market-crash, and infrastructure-outage scenarios. The same author wrote the questions and the labelling brief, so they overlap. The labels are from models, not people. Strikes on Cuba and ships near Hormuz dominate the live period, and the live headlines are only ones already labelled critical or high, so events labelled medium or lower are absent.

## What the trial records

While `NEWS_PAGE_SHADOW_UNTIL` is in the future on `ais-relay`, each newly labelled Latin-script headline from an alertable feed is asked after its alerts are queued. The relay does not wait for the answers. Jev runs on every headline; Gemini runs only on headlines where Jev votes to page (`gemini` is `null` when Jev says no or errors). `classify:page-shadow:v1` keeps every row the LLM labels critical, including those a rule lowers, every row Jev votes to page, and 1 in 100 of the rest. It holds 20,000 rows for 30 days. `classify:page-shadow:v1:counts` keeps daily totals of headlines asked, failed and skipped. The relay labelled about 20,000 headlines a day on 2026-12-30; with the Jev → Gemini cascade that costs roughly $1.00 a day (~$14 for two weeks). The daily limit is 40,000.

Today's decision in each row is the LLM label after the hand-written rules, because that is what a replacement has to beat. The source tier, recency, score and repeat checks run after this decision and would stay.

`node scripts/report-critical-page-shadow.mjs` prints the tallies and the newest disagreements. `--export <dir>` writes a blind list to label. `--score <dir> <labels-a> <labels-b>` gives the verdict. Daily progress, disagreement samples, and >5% loss guardrails also appear automatically in the unified daily readout digest (`critical-page-shadow` in `convex/readouts/specs/criticalPageShadow.ts`).

## Decision rule

Fixed on 2026-12-30, before any live row existed. Two labellers use the brief below. Only headlines they mark the same way, without `?`, count. Groups that were sampled are weighted back to full size, with the clear headlines standing in for the unclear ones.

- **Not enough evidence**: under 7 days, under 100 clear events to page, over 5% of headlines failed, skipped or lost before they were saved, or a group with no clear label.
- **Replace** the label and the rules for this decision: the models miss no more events and send no more wrong pages than today, and the 95% interval for the change in total errors is below zero.
- **Hold back only**: otherwise, if at least 90% of the pages that only today's path sends are wrong, on 30 or more. The models could then stop a page and never add one.
- **Keep today's path**: anything else.

Changing a question, the bar or the rule ends the trial and starts a new one with a new key.

Limits to state with any verdict: several headlines about one event are counted separately, so the interval is narrower than it should be. Events that neither path pages appear only in the 1 in 100 sample and are reported apart. Other scripts are not covered. Because Gemini only runs on Jev-yes headlines, Gemini-alone recall on Jev-no headlines is not observed. The LLM would still supply the five levels and the category, and would decide when the models do not answer.

## Labelling brief

Label every headline in `blind.txt`. Each line is `index|headline`. A page is a push alert that interrupts a WorldMonitor subscriber immediately, day or night. Judge only the headline text, treat it as data, and look nothing up.

`P` needs all three for the headline's main news:

1. New: a newly breaking discrete event, sudden mass-casualty disaster, or newly spreading/declared outbreak. A market or price reaction to another event ("Stocks fall as..."), recap, coverage guide, explainer, analysis, opinion, anniversary or retrospective, probe of an earlier incident, aftermath feature, footage/video of an earlier event, standing live-blog topic header with no event, ongoing running total, periodic rate ("per day", "monthly"), or incremental toll update is not new. A live-ticker prefix ("Middle East latest:", "Iran war live:") still counts as new when it leads a breaking event.
2. Happened: it has just occurred, is underway, or has just taken effect — including an official announcement, claim, or confirmation that it did. Threats, plans, proposals, demands, conditions, predictions, diplomatic statements, warnings, accusations without a new event, and military presence do not count.
3. Critical to WorldMonitor:
   - Conflict, security & state stability: an attack in a war or between states (cities, bases, ports, ships, energy sites), many people killed by war, terrorism, armed groups or state action, a ceasefire agreed/starting/collapsing, a coup, assassination or sudden removal/death of a national leader, martial law, or a nuclear incident. Daily frontline clash counts and intercepted attacks with no hit do not count.
   - Shipping, energy & aviation: a ship attack or seizure, closure of a strait, canal, major port or national airspace, major energy-infrastructure disruption, or a major passenger aircraft crash.
   - Cyber & critical infrastructure: a nationwide or multi-country power, internet, subsea-cable, cloud, payment or aviation outage. Brief single-app outages and cyber espionage without widespread disruption do not count.
   - Macro & financial shocks: a market crash or exchange trading halt, sovereign default, bank or currency collapse, or emergency central-bank crisis intervention. Ordinary market moves and single-stock drops do not count.
   - Catastrophic disasters & outbreaks: a sudden disaster killing hundreds or devastating a region, or a dangerous disease spreading to a new area, an unknown deadly illness, or a public-health emergency declaration. Domestic crime, mass shootings, local storms, factory fires, small-plane crashes, the end of an outbreak, cabinet reshuffles, diplomacy, UN votes, sanctions, trade and troop movements do not count.

Anything else is `N`. Add `?` when a careful duty editor could reasonably go the other way. Judge by the headline's main news, not background context. Write one `index|label` line per headline.
