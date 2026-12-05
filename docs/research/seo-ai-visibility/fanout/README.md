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
  (`cited`), and ordered first (`top_pick`), plus `cited_not_top_pick` pages that
  already rank in retrieval yet lose the recommendation.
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
probing in an isolated temporary directory and flags any affiliation disclosure in
`affiliationBiasRuns`. Committed snapshots under this directory must have
`affiliationBiasRuns === 0` (enforced by `tests/seo-aeo-fanout-audit.test.mjs`).

## Running it

Needs `ANTHROPIC_API_KEY` in the environment or `.env.local` (loaded through
`loadEnvFile()`):

```bash
# Full 24-prompt buyer set (from answerrank/inputs/queries.json), 3 runs each
node scripts/seo-aeo-fanout-audit.mjs --live --reps 3

# Targeted subset
node scripts/seo-aeo-fanout-audit.mjs --live --ids t02,t05,t13,t16,t17,t18 --reps 3

# Offline fixture replay
node scripts/seo-aeo-fanout-audit.mjs --fixtures <runs.json> --date 2026-12-05
```
