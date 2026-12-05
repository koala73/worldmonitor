# Claude query fan-out and citation audits

Dated output of `scripts/seo-aeo-fanout-audit.mjs`.

While `answerrank/` tracks weekly mention and citation rates across model variants,
it discards the search queries the model wrote and the external URLs it cited.
This directory records **how Claude searches before it recommends**:

- **First-query brand injection:** which competitor or brand names Claude inserts
  into its first web search even though the buyer never typed them.
- **Query fan-out modifiers:** which search modifiers (`2026`, `comparison`/`vs`,
  `pricing`/`free`, `api`/`mcp`, `best`/`top`) Claude appends.
- **Three separate outcomes:** named (`mentioned`), `worldmonitor.app` linked
  (`cited`), and named first in the post-search answer (`first_named`, an
  answer-order heuristic rather than an LLM endorsement judge), plus
  `cited_not_first_named` pages that already rank in retrieval while a
  competitor is named ahead of World Monitor. Truncated or unresolved
  `pause_turn` runs are recorded as `incomplete` and excluded from visibility
  denominators.
- **Third-party citation outreach queue:** external non-competitor URLs cited on
  missed prompts, classified by owner type (`editorial_or_other`, `community`,
  `video`, `directory`, `institutional`).

## Why `anthropic-api` is the default backend

Running local `claude -p` while authenticated with an `@worldmonitor.app` account
can leak account-domain affiliation into answers (Claude explicitly notes the
user's email domain and biases toward World Monitor). The default
`--backend anthropic-api` mode calls the Anthropic Messages API directly with the
native `web_search_20250305` tool and a neutral system prompt, eliminating OAuth
identity leakage.

The optional `--backend claude-cli` mode reproduces local `claude -p --output-format stream-json`
probing in an isolated temporary directory and forwards `--model` (while rejecting
`--max-searches`, because the CLI does not enforce a search cap and records
`maxSearches: null` / uncapped). Note two backend differences:

1. **Citation counts are not comparable across backends:** `claude-cli` counts
   only URLs printed verbatim in the final answer text, whereas `anthropic-api`
   also reads structured citation metadata. A page cited without an inline URL
   can appear as `cited` / `cited_not_first_named` in an API run and be missed
   in a CLI run.
2. **Affiliation detection is a heuristic:** `affiliationBiasRuns` matches a
   fixed phrase regex (`AFFILIATION_LEAK_RE`). A count of `0` means no tracked
   disclosure phrase matched; it does **not** prove identity isolation or the
   absence of affiliation bias. Committed snapshots under this directory should
   come from `anthropic-api` and must have `affiliationBiasRuns === 0` (checked
   by `tests/seo-aeo-fanout-audit.test.mjs`).

## Running it

Needs `ANTHROPIC_API_KEY` in the environment or `.env.local` (loaded through
`loadEnvFile()`):

```bash
# Full 24-prompt buyer set (from answerrank/inputs/queries.json), 3 runs each
node scripts/seo-aeo-fanout-audit.mjs --live --reps 3

# 25-prompt target-audience cohort (15 product-answer + 10 expertise-answer)
node scripts/seo-aeo-fanout-audit.mjs --live \
  --queries docs/research/seo-ai-visibility/fanout/audience-25/queries.json \
  --dir docs/research/seo-ai-visibility/fanout/audience-25 \
  --reps 2 --max-searches 3 --concurrency 4

# Targeted subset
node scripts/seo-aeo-fanout-audit.mjs --live --ids t02,t05,t13,t16,t17,t18 --reps 3

# Offline fixture replay
node scripts/seo-aeo-fanout-audit.mjs --fixtures <runs.json> --date 2026-12-05
```
