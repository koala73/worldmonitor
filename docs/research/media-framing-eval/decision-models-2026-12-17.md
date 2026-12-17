# Decision models on the media-framing judged set: NO-GO

Measured 2026-12-17 for #8336. Reproduce offline, with no key:

```bash
node scripts/eval-framing-decision.mjs
```

## Question

Can a typed-decision model replace the batched LLM that labels a headline's stance toward a subject country (`classifyFramingBatch` in `scripts/seed-media-framing.mjs`, `deepseek/deepseek-v4.1-flash`, 25 headlines a call)?

## Method

- Judged set: `headlines.jsonl`, 150 hand-labelled headlines in English, French, Spanish, Portuguese, Russian, German and Turkish. 114 are neutral, 19 critical, 14 favorable, 3 hostile.
- The question, arms, runs and verdict were frozen in commit `666c251fe2` and posted on #8336 before any decision model answered a row. They live in `scripts/lib/framing-decision-eval.mjs`.
- Candidates answer one (headline, subject country) per request through OpenRouter Decisions, one attempt, 4 second timeout.
- GO needs the arm's worst run to beat the incumbent's best macro-F1 (favorable, neutral, critical) and to hold the incumbent's worst false-slant and missed-slant counts.

## Result

| Run | Accuracy | Macro-F1 | False slant (of 114) | Missed slant (of 36) | Hostile caught (of 3) |
| --- | --- | --- | --- | --- | --- |
| incumbent-1 | 86.7% | 0.800 | 17 | 3 | 3 |
| incumbent-2 | 88.7% | 0.833 | 15 | 2 | 3 |
| jev-1 (`typesafe/jev-1.14`) | 86.7% | 0.786 | 14 | 5 | 2 |
| jev-2 | 88.0% | 0.802 | 12 | 5 | 2 |
| gemini-1 (`google/gemini-decision-2`) | 80.0% | 0.466 | 0 | 27 | 0 |
| gemini-2 | 80.0% | 0.466 | 0 | 27 | 0 |

- **Jev, the primary arm: NO-GO.** It did not beat the incumbent's macro-F1 and it missed more slanted headlines (5 against 2 to 3). It raised fewer false slants (12 to 14 against 15 to 17). The two are within the incumbent's own run-to-run spread on accuracy.
- **Gemini Decision 2, diagnostic: NO-GO.** With this question it labelled almost every headline neutral: no false slant, 27 of 36 slanted headlines missed, no hostile headline caught. The question says "most headlines are neutral", which is the incumbent's wording; whether a different question would change this is untested, and this set can no longer test it.
- Every request was answered. Median latency was 276 to 283 ms for Jev and 309 to 325 ms for Gemini.
- Cost: $0.0036 per 150 for Jev and $0.0045 for Gemini, about $0.024 and $0.030 per 1,000 pairs.

## Limits

- The incumbent's prompt was written against this set (#11534), so the set is in-sample for the incumbent only.
- 36 slanted rows is a small sample, and `hostile` has 3.
- The candidates have now read this set. A revised question needs new judged headlines.
