# Which decider sets a headline's level

Every headline in the digest gets a level: critical, high, medium, low or info. Two deciders produce one. The keyword rules in `shared/threat-keyword-classifier.ts` run when the digest is built. The LLM label arrives later from the relay. When both exist, three text rules can still overrule the LLM. This audit records each time that happens, so the owner can decide whether to keep each rule.

It changes no level, no ranking and no alert.

## Why

After #13285 the keyword rules still get headlines wrong (#13305), and the fixes have each been another rule. Two questions cannot be answered from what production stores today:

- How often does a text rule change the level the LLM gave, and to which headlines? (#13303)
- How often does the dashboard show a critical or high badge that only the keyword rules decided? (#13302)

A build on 2027-01-02 at 08:17 UTC showed 9 of 103 headlines the LLM labelled critical or high at medium, and 21 of 88 critical badges with no label. That is one build. The audit turns it into a daily count with the headlines attached.

## The rules being measured

All three run in `enrichWithAiCache` in `server/worldmonitor/news/v1/list-feed-digest.ts`, before scoring and before the 20-per-category limit.

| Rule | What it does | Row kind |
|---|---|---|
| Keyword cap | The LLM may raise a headline at most two levels above its keyword level, except an LLM `critical` label, which is kept for both keyword `info` and `low` (#13303): push alerts start from the LLM label, the two blind labellers of `tests/fixtures/critical-page-practice.json` judged `info`+`critical` worth a critical page 110 to 11, and keeping `low`+`critical` too keeps the cap monotonic. An LLM `high` on a keyword `info` headline is still capped at medium; the page votes do not measure whether a headline deserves `high` | `cap` |
| Keyword 0.9 lock | A keyword match with confidence 0.9 or more keeps its level and ignores the LLM | `lock` |
| Retrospective regex | A headline the text marks as a look back is forced to info | `hist` |

Two more kinds give context. `promo` is a headline the diplomacy rule raised to high. `kw` is a served headline with a critical or high keyword level and no label, published more than 6 hours earlier, which is past the window in which the relay asks the LLM. `llm` is a headline the LLM labelled critical or high that no rule changed; it is the denominator.

A row's kind names the rule that fired, not what the reader saw. The diplomacy promotion runs after the three rules, so a headline the cap took from high to medium can be raised back to high. Its row is still `cap`, with `a` equal to `l`. A reader of the hash compares `a` with `l` before counting a row as a case for its rule.

## What is recorded

Only the full English digest is recorded, and only for a build the digest gate accepts. A build that is discarded writes nothing.

`news:decision-audit:v1:full:<UTC day>` is a Redis hash with one field per headline per day, named `<kind>:<title hash>`. The title hash is the story's: several outlets carrying one story share it and produce one row. The field is written once, on the first build that sees the headline in that state, and kept 21 days. Each value holds:

| Field | Meaning |
|---|---|
| `t`, `s`, `p` | Headline (first 160 characters), source, publication time |
| `at` | When the row was written |
| `kw`, `kc` | Keyword level and confidence |
| `l`, `lt` | LLM level and the time the relay wrote the label; null without a label |
| `a` | Level shown |
| `sv` | 1 when the headline was among the 20 served for its category |
| `cf` | For `cap`, `lock` and `hist`: 1 when the headline would have been served at the LLM's level. The level it is scored at is the LLM's, raised by the diplomacy promotion where that would have applied. It is ranked as the category is: by score, then by publication time when scores tie, then by the order the headlines came in |

A row is often written before its headline ranks high enough to be served. A `served:<kind>:<title hash>` field marks the first build that served an overridden headline and holds the level it was served at. The reader merges it into `sv`. The marker carries the kind because two outlets can share a story hash and take different rules.

`news:decision-audit:v1:full:<UTC day>:counts` holds `builds`, and `fresh:<5|15|30|60>:<labelled|unlabelled>`: served headlines under an hour old, by age in minutes and by whether a label had landed. These are sightings, so a headline is counted once per build that served it.

A day holds at most 8,000 fields. A day in January 2027 has about 2,000 headlines in scope. Each build sends at most 400 new fields. An instance reads the day's field names once before its first write and skips the ones already stored, so a new instance adds the fields the others have not reached instead of sending the same first 400 again. If that read fails, the next build tries it again.

A build whose response deadline has passed writes nothing. Otherwise its counters are sent ahead of its rows and not atomically with them. If the row write fails, the counters can still be stored. The failed build's rows are not kept for a retry: a later build sends a missing row only when it sees the same headline under the same rule again on that UTC day. A headline that has left the feed by then stays unrecorded, without a warning. A day on which every row write fails has builds and no headline, which the readout reports as red.

## What the daily readout shows

The `headline-decisions` section of the daily readout email (`convex/readouts/specs/headlineDecisions.ts`) reads the previous UTC day:

- Counts for each rule, how many cap cases reached the dashboard, and how many were left out of their category because of the cap. A rule row shown at the LLM's level is counted under the diplomacy promotion that raised it, not under the rule, and a cap case first served at the LLM's level is not counted as having reached the dashboard.
- Every cap, lock and retrospective case as a list with both levels, the source and the time. Ten per list, newest first; cap cases the LLM labelled critical come first.
- How many headlines sent as a critical alert the keyword cap or the retrospective rule held below high on the dashboard, and separately how many a rule held below high that the dashboard never showed that day. The level is the one in the first build that served the headline. A headline the LLM itself lowered after the alert has no row and is not counted. This joins to `shadow:score-log:v5` on the headline, counting only alerts that were delivered from the full edition.
- The vote of the two decision models from the page trial (`docs/research/critical-page-decision/README.md`) on the same headline, where the trial recorded one.
- The share of served headlines under 15 minutes old that had no label yet.
- A total for each rule across the recorded days the readout keeps, at most the last 21, and a table of the last 7 days.

The section is marked for action after 14 recorded days, when the owner reviews the cases. It turns red if the digest stops recording after it had started, or if it counted builds and recorded no headline. The first recorded day is kept for as long as the section runs, so an outage stays red however long it lasts. It turns amber if a day reaches its row limit, or if the alert log or the trial log was not read or only partly read. A partly read log makes a sent alert look unsent and a vote look missing, so the email marks those figures and the running totals say how many days were affected. The alert log is partly read when it hits its row limit or holds unreadable rows. The trial log is read newest first, and is partly read when the read stops before reaching a row older than the day.

## Reading the numbers

The counts compare deciders. They do not say which one was right. The lists are there so a person can read the headlines.

The decision models see a headline only after the LLM labels it, and the trial keeps a row only when the LLM says critical, a model votes to page, or the headline falls in its 1 in 100 sample. A lock or retrospective case with no vote therefore has no record, and the review table counts only page votes for those two rules.

A headline is counted once, on the first day it was recorded, in the state the first build saw. The digest serves a headline for up to 96 hours, so the same story is recorded on several days; the readout reads the field names of the four days before and leaves out a row that one of them already holds. The daily counts therefore add up to distinct headlines. A label that lands later does not change a row, and a headline first recorded one day and first served the next is counted as not served. A headline that moves from one kind to another, for example from `kw` to `cap` when its label lands, is counted once under each.

The join to sent alerts is the exception: it uses every row of the day, so an alert sent yesterday for a headline first recorded the day before is still counted.

## How it is checked

The script that writes the rows runs in the tests in a Lua VM against a hash (`tests/news-decision-audit.test.mts`), and was run once against Redis 8.10 on 2027-01-02: rows are stored once, the first value is kept, the expiry is set, and the day limit holds. The rows count as written only when Redis returns the script's number; otherwise the next build sends them again.

No test runs a whole digest build. The tests cover each step and pin where the build calls the recorder. The first recorded day is the end-to-end check: the readout turns red if builds are counted and no headline is recorded.

## What this version leaves out

- The other editions (tech, finance, commodity, happy) and the other languages.
- When each alert was sent, and whether a subscriber received it.
- What the dashboard rendered for a given visitor.
- Anything recorded inside the relay. The label time comes from the stored label.
- A verdict. Nothing here removes a rule. That is the owner's decision after reading the cases.
