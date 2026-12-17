# Decision models on country attribution: GO, on model-judged labels

Measured 2026-12-17 for #8336. Reproduce offline, with no key:

```bash
node scripts/eval-country-decision.mjs          # scores and verdict
node scripts/eval-country-decision.mjs --rows   # every row an arm got wrong or missed
```

## Question

Does a typed-decision model name the country a headline is about better than the two matchers the repo has: `isCountryHeadline` (the country panel, 23 countries) and `mentionsCountry` (every country)?

## Method

- Judged set: `tests/fixtures/country-attribution-judged.json`, 200 alert headlines (severity high or critical, Latin script, deduplicated by title) drawn with a fixed seed from the production importance score log. Two model annotators (Claude Fable 5.2, GPT-5.5) labelled them blind from one rubric, before any arm was scored. They list the same countries on 194 rows. No person labelled the set.
- The questions, arms, runs and verdict were frozen in commit `feeb31ab57` and posted on #8336 before any decision model answered a row. They live in `scripts/lib/country-decision-eval.mjs`.
- A decision model cannot choose among 249 options in one question. Each headline takes two requests through OpenRouter Decisions: the UN M49 leaf region (22 options plus none), then the country inside it. One attempt each, 4 second timeout.
- A country either annotator listed is accepted. A row needs an answer only when the annotators share a country.
- GO needs the arm's worst run, in both universes, to get more rows correct than that universe's matcher with no more rows wrong.

## Result

| Arm | Correct, 23 panel countries | Wrong | Missed | Correct, all 249 | Wrong | Missed |
| --- | --- | --- | --- | --- | --- | --- |
| `isCountryHeadline` | 176 | 5 | 19 | 143 | 5 | 52 |
| `mentionsCountry` | 168 | 8 | 24 | 161 | 10 | 29 |
| jev-1 (`typesafe/jev-1.14`) | 196 | 3 | 1 | 196 | 3 | 1 |
| jev-2 | 195 | 3 | 2 | 194 | 4 | 2 |
| gemini-1 (`google/gemini-decision-2`) | 200 | 0 | 0 | 200 | 0 | 0 |
| gemini-2 | 200 | 0 | 0 | 200 | 0 | 0 |

- **Jev, the primary arm: GO.** Its worst run is 195 against the panel matcher's 176 and 194 against the mention matcher's 161, with fewer wrong rows than either.
- **Gemini Decision 2, diagnostic: GO.** Both runs match the annotators on all 200 rows, and the two runs give the same answer on every row. Jev's two runs agree on 197.
- Jev's errors are the rubric's exclusions: it gave GB for a UKMTO report, UA for a post by the Kyiv Independent account and US for an energy brief naming none. It gave no country for "Mertz vows to step up measures against Russia's shadow fleet".
- The matchers mostly miss rather than err. They need the country's name or an alias in the headline, so "Bengal mine explosion" and "UDM councillor and wife slain" get no country.
- Every request was answered. A headline took a median of 569 to 585 ms for Jev and 548 to 566 ms for Gemini, both requests together.
- Cost for 200 headlines: $0.0194 for Jev and $0.0313 for Gemini, about $0.10 and $0.16 per 1,000 headlines. The region question lists every country and is most of it: about 1,200 input tokens a request for Jev and 820 for Gemini.

A stricter reading, computed after the runs and not part of the rule: the answer must be the country an annotator listed first. Jev matches on 187 to 190 rows and Gemini on 192.

## Limits

- The questions were written from the rubric, and the rubric was written while reading the set. Its exclusions name cases that are in it: UKMTO is in 4 headlines, "Kyiv Independent posted" in 1, "Iran-backed" in 1 and "S-400" in 2. The matchers got no such help. The gap is wider than this can explain: counting every wrong matcher row as correct gives 181 and 171, against Jev's worst runs of 195 and 194. A set drawn after the questions were fixed would remove the doubt.
- The labels come from two models. A person should check the rows before anything ships on this result, starting with the 6 the annotators split on.
- Two scoring choices favour the decision models, both stated before the runs. A decision model gives one country and is right when either annotator listed it, while a matcher is wrong for any extra country it returns. In the panel universe a listed answer outside the 23 countries is not a miss.
- The set is alert-severity headlines in Latin script, nearly all English. It says nothing about other scripts, which #8336 already excludes for Jev, or about low-severity headlines.
- The candidates have now read this set. A revised question needs new judged headlines.
- This measured the answer only. Nothing writes a country to `story:track:v1`, and no caller exists.
