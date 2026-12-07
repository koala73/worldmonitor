---
title: Reachability tools miss namespace access, so prove dead-code deletions with a full before/after snapshot
date: 2026-12-07
category: tooling-decisions
module: dead-code-sweep
problem_type: tooling_decision
component: development_workflow
severity: medium
applies_when:
  - "Deleting exports or files that knip (or any import-graph tool) reports as unused"
  - "Claiming a deletion changes no behavior"
  - "Comparing Vite or esbuild output before and after a refactor"
tags: [knip, dead-code, reachability, rollup, esbuild, vite, tree-shaking, behavior-proof]
---

# Reachability tools miss namespace access, so prove dead-code deletions with a full before/after snapshot

## Context

PR #12096 removed code no production entry point reaches. Knip 6.53 in production mode found the candidates, and a second knip pass with the test globs added separated "dead everywhere" from "used only by tests". Exports knip reported unused in *both* passes were pruned. The fast per-batch checks (`tsc`, focused tests) stayed green. The full before/after snapshot then showed data-suite failures rise from 2 to 91.

## Guidance

- **Knip's "unused even with tests" is not proof.** Tests reach exports through a dynamically imported namespace (`const mod = await import('../src/services/browser-key-session.ts'); mod.clearBrowserKeySession(...)`, `store.setProKey(...)`), which knip does not count as a use. Other tests read source text or enumerate files. Before deleting a knip-unused export, run `git grep -w <name> -- tests e2e` and keep any name a test mentions. In #12096 that rule restored 21 names across 15 files.
- **A module absent from every build can still be load-bearing for a test contract.** `tests/bootstrap.test.mjs` asserts every bootstrap key has a hydration consumer in `src/`. `src/services/china-policy-events.ts` was in no Rollup module set, yet it is the declared consumer of the `chinaPolicyEvents` key. Deleting it means also dropping the key, and that changes the public bootstrap response.
- **An i18n key with no literal `t('a.b.c')` call can still be live.** `SearchModal` builds each search tip's example as ``t(`${key}Example`)``, so a literal-key scan marked six `commands.tips.*Example` keys unused, and the full test suite passed without them. A review caught that the search tips would render raw key names. Before dropping a key, match it against every template literal and helper that composes keys (`` `${prefix}.leaf` ``, `` `${key}Suffix` ``, `lookupLabel('ns', value)`). `tests/locale-keys-resolvable.test.mjs` now checks the tip keys.
- **Stage deletions before running the data suite.** Some tests enumerate files with `git ls-files`, so unstaged deletions surface as ENOENT failures that have nothing to do with the code.
- **Record the snapshot before the first deletion**, and compare it with the final tree: exit codes, per-file test counts from the `run-data-tests.mjs --timings` JSONL, vitest JSON for dom and convex, esbuild bundles of every server entry, and Rollup `this.getModuleIds()` for every Vite build. Per-batch fast checks did not catch the regression; the full snapshot did.

## Comparing build output

- **esbuild minified hashes change from renaming alone.** Removing an export elsewhere shifts the minifier's identifier choices. 37 of 40 changed server bundles were byte-identical when built unminified with `// path` comments stripped. Compare unminified.
- **Rollup keeps every export of a dynamically imported module.** `correlation.ts` is loaded with `await import(...)`, so its never-called `analyzeCorrelations` shipped in production. A pruned export can shrink the bundle even though nothing called it. That is a real change in what ships, but not in runtime behavior.
- **Normalize Vite output before diffing.** Strip content hashes from file names and references, and strip Sentry debug-ID UUIDs. Those IDs are derived from chunk content, so one changed byte rewrites them in every chunk. Without both steps, 347 of 897 files looked changed; after them, only the intended CSS, locale and dead-export differences remained. Same-named chunks (several `index-*.js`) must be compared as content sets.
- **Record the commit the baseline snapshot was taken at, rebuild the baseline from a checkout of that commit, and confirm it reproduces the recorded hashes** before trusting a comparison. A checkout of the current `HEAD` already contains the deletions. The Vite build here is deterministic. Give the checkout a copy-on-write clone of `node_modules` (`cp -cR`), not a symlink.

## Applicability

Any deletion sweep driven by an import-graph tool in this repo: knip, ts-prune, or a custom Rollup module-set check. The import graph is necessary but not sufficient; the test suite and the build output are the proof.
