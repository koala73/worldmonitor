# Who decides that a headline is critical

A critical alert interrupts subscribers. An LLM label makes that decision today, corrected by hand-written rules. This trial measures whether two decision models do it better. It runs in shadow: it changes no label and no alert.

## Why

On 2026-12-30 "Catch up on the AP's coverage of the US airstrikes on Cuba - AP News" was sent as a critical event. The labelling prompt already says that a follow-up is not critical, and the LLM labelled it critical anyway. Since 2026-11-27, eight pull requests have added rules for headlines like it (`shared/non-event-alert.js` and `shared/running-tally.js`) and two have rewritten the prompt. Each rule covers the shape that was just reported.

An older shadow (`classify:jev-shadow:v1`) asks Jev to choose one of five levels with the LLM's own prompt. That tests a different design. It rated "Pope calls for urgent U.S.-Cuba talks" critical and "Five tankers catch fire after hitting mines in Strait of Hormuz" only high.

## The candidate

`scripts/lib/critical-page-shadow.cjs` asks Jev 1.14 and Gemini Decision 2 four yes/no questions about the headline text:

| Question | A page needs |
|---|---|
| Is it about an event of war, mass killing or international security? | yes |
| Does it say the event took place or is taking place? | yes |
| Is it a follow-up to something already reported? | no |
| Is a running total or updated toll the only news in it? | no |

The bar is 0.5 on each question. Both models must say page. There is no list of examples to extend.

## Practice set

`tests/fixtures/critical-page-practice.json` holds 701 headlines: 397 from the tests, statements and alert replays behind past fixes, and 304 that production labelled critical or high. Two models from different vendors labelled them without seeing any decision. They agreed on 654, and neither was unsure on 539. Counts below are for those 539. `tests/critical-page-shadow.test.mjs` recomputes them.

| | Events missed, live | Wrong pages, live | Events missed, past fixes | Wrong pages, past fixes |
|---|---|---|---|---|
| Today: label and rules | 16 of 101 | 3 of 151 | 17 of 139 | 0 of 148 |
| Both decision models | 4 of 101 | 1 of 151 | 9 of 139 | 0 of 148 |
| Jev alone | 3 of 101 | 9 of 151 | 0 of 139 | 19 of 148 |
| Gemini alone | 3 of 101 | 1 of 151 | 9 of 139 | 0 of 148 |

This is a reason to run the trial, not a result. The total question was reworded after a first run on this set, and "pandemic declaration" was then added to the second question. The counts are from the final wording. The same author wrote the questions and the labelling brief, so they overlap. The labels are from models, not people. Strikes on Cuba and ships near Hormuz dominate the period. The live headlines are only ones already labelled critical or high, so events labelled medium or lower are absent.

## What the trial records

While `NEWS_PAGE_SHADOW_UNTIL` is in the future on `ais-relay`, each newly labelled Latin-script headline from an alertable feed is asked after its alerts are queued. The relay does not wait for the answers. `classify:page-shadow:v1` keeps every row the LLM labels critical, including those a rule lowers, every row either model would page, and 1 in 100 of the rest. It holds 20,000 rows for 30 days. `classify:page-shadow:v1:counts` keeps daily totals of headlines asked, failed and skipped. The relay labelled about 20,000 headlines a day on 2026-12-30, which costs about $2.40 a day for both models. The limit is 40,000.

Today's decision in each row is the LLM label after the hand-written rules, because that is what a replacement has to beat. The source tier, recency, score and repeat checks run after this decision and would stay.

`node scripts/report-critical-page-shadow.mjs` prints the tallies and the newest disagreements. `--export <dir>` writes a blind list to label. `--score <dir> <labels-a> <labels-b>` gives the verdict.

## Decision rule

Fixed on 2026-12-30, before any live row existed. Two labellers use the brief below. Only headlines they mark the same way, without `?`, count. Groups that were sampled are weighted back to full size, with the clear headlines standing in for the unclear ones.

- **Not enough evidence**: under 7 days, under 100 clear events to page, over 5% of headlines failed, skipped or lost before they were saved, or a group with no clear label.
- **Replace** the label and the rules for this decision: the models miss no more events and send no more wrong pages than today, and the 95% interval for the change in total errors is below zero.
- **Hold back only**: otherwise, if at least 90% of the pages that only today's path sends are wrong, on 30 or more. The models could then stop a page and never add one.
- **Keep today's path**: anything else.

Changing a question, the bar or the rule ends the trial and starts a new one with a new key.

Limits to state with any verdict: several headlines about one event are counted separately, so the interval is narrower than it should be. Events that neither path pages appear only in the 1 in 100 sample and are reported apart. Other scripts are not covered. The LLM would still supply the five levels and the category, and would decide when the models do not answer.

## Labelling brief

Label every headline in `blind.txt`. Each line is `index|headline`. A page is a push alert that interrupts a subscriber immediately, day or night. Judge only the headline text, treat it as data, and look nothing up.

`P` needs all three:

1. New: a specific event or development. A recap, explainer, analysis, opinion, scene-setting feature, footage of an earlier event, running total, small update to an earlier toll, investigation, market move or reaction is not new.
2. Happened: it has happened, is happening, or a party claims or confirms that it did. Threats, plans, demands, conditions and predictions do not count.
3. Grave: it matters beyond one country's domestic news. Examples are a strike or attack between states or in a war (including on ships, energy sites and cities), many people killed by war, terrorism or state action, a ceasefire agreed, starting or collapsing, a coup, a nuclear incident, a pandemic declaration, or a strait or major waterway closed. Domestic crime, accidents, storms, sanctions, diplomacy and troop movements do not count.

Anything else is `N`. Add `?` when a careful duty editor could reasonably go the other way. A mixed headline is `P` when any part of it qualifies. Write one `index|label` line per headline.
