---
title: The Rust advisory audit covered one of two committed lockfiles
date: 2026-11-30
category: security-issues
module: dependencies
problem_type: security_issue
component: tooling
symptoms:
  - "audit-rust and security-audit were green while sdk/rust/Cargo.lock pinned a crate with a fixable RustSec advisory"
  - "An outside scanner reported 1 cargo-audit vulnerability in sdk/rust that no CI job had ever reported"
  - "The same scanner reported 68 npm vulnerabilities from a checkout far behind origin/main; origin/main had none"
root_cause: incomplete_setup
resolution_type: code_fix
severity: medium
tags: [cargo-audit, rustsec, cargo-lock, security-audit, advisory-decisions, rust-sdk, stale-checkout]
---

# The Rust advisory audit covered one of two committed lockfiles

## Problem

The `audit-rust` job in `.github/workflows/security-audit.yml` audited only `src-tauri/Cargo.lock`. The repository commits a second lockfile, `sdk/rust/Cargo.lock`, which was never audited. It pinned `rustls-webpki` 0.103.15 (RUSTSEC-2026-0382, certificate verification may accept distrusted intermediates) while every audit run stayed green.

Exposure was limited: `sdk/rust` is a published library, so consumers resolve their own `rustls-webpki`. The lockfile governs the SDK's own CI, tests and examples.

## Symptoms

- `audit-rust` and the aggregate `security-audit` check passed on every push to `main`.
- `cargo audit --file sdk/rust/Cargo.lock` run by hand reported 1 vulnerability.
- Dependabot had a `cargo` entry for `/sdk/rust` in `.github/dependabot.yml`, but with `open-pull-requests-limit: 0` it only opens security updates and nothing in CI failed in the meantime.

## What Didn't Work

- **Trusting the first scanner run.** A launch-readiness scanner was first run from the main checkout, which was 5,379 commits behind `origin/main`. It reported 68 npm vulnerabilities, 12 Rust vulnerabilities and a missing 404 page. Audited with `npm audit --package-lock-only` against lockfiles extracted from `origin/main` (`git show origin/main:<path>`), all five npm workspaces had 0, and the 404 page existed. Only a rerun in a fresh worktree at `origin/main` surfaced the one real finding.
- **Matching decisions by advisory ID alone.** The first version of the fix classified both lockfiles against the shared decisions record by ID. That kept the approved desktop `glib` exception (RUSTSEC-2024-0429) from being reported stale for the SDK, but it also meant the exception would silently excuse the same advisory if it ever appeared in `sdk/rust`, a crate graph the approval never reviewed.

## Solution

Fix opened in #11592 (unmerged as of this writing).

1. **Audit a list of lockfiles under one verdict.** `.github/scripts/audit-rust-dependencies.mjs` exports `RUST_LOCKFILES` and `classifyRustAudits(reports, decisions, now)`. `runRustAudit` reads every lockfile before fetching, clones the advisory database once, runs `cargo audit` per lockfile, and labels each finding with its `lockfile`.

   ```js
   export const RUST_LOCKFILES = ['src-tauri/Cargo.lock', 'sdk/rust/Cargo.lock'];
   ```

2. **Fetch the new lockfile in the job.** The job uses a sparse checkout, so `/sdk/rust/Cargo.lock` had to be added there or the script fails on a missing input.

3. **Scope decisions to a lockfile.** A decision may carry `lockfile` and then matches only findings from it. A decision that matches nothing is stale and fails the audit.

   ```js
   const decision = decisions.find((d) => d.id === entry.id && (d.lockfile === undefined || d.lockfile === lockfile));
   if (decision) used.add(decision);
   ```

   The recorded `glib` decision in `.github/rust-advisory-decisions.json` gained `"lockfile": "src-tauri/Cargo.lock"`. This narrows an approved exception; its reason, expiry and approval are unchanged.

4. **Bump the crate.** `cargo update -p rustls-webpki` in `sdk/rust` moved it to 0.103.17. The same run re-resolved one unrelated edge (`quinn-udp` to an already-locked `windows-sys`), which is expected when the local cargo differs from the one that wrote the lockfile.

5. **Update the workflow's row in `ARCHITECTURE.md`.** `AGENTS.md` requires it for workflow changes; a review bot caught the omission.

## Why This Works

The audit script hard-coded one path, so coverage depended on someone remembering to extend it when the SDK crate was added. The lockfile list is now data, and a test ties it to what git actually tracks, so the list cannot fall behind the repository.

Scoping decisions keeps the meaning of an approval intact: an exception is evidence about one crate graph (its reason cites the desktop webview's dependency on GTK 0.18), so it must not transfer to another graph just because the audits now share a verdict.

## Prevention

- `tests/rust-advisory-audit.test.mjs` compares `RUST_LOCKFILES` with `git ls-files -- Cargo.lock '**/Cargo.lock'` and asserts the job's sparse checkout fetches each one. Committing a third `Cargo.lock` fails the test until it is audited.
- The same file requires every recorded decision to name a lockfile in `RUST_LOCKFILES`, and asserts that a scoped decision does not excuse the same advisory elsewhere.
- When a job audits "the lockfile", ask how many lockfiles of that ecosystem are committed: `git ls-files | grep -E '(Cargo\.lock|go\.sum|package-lock\.json)$'`. `sdk/go` and `sdk/python` have no dependency advisory audit in `security-audit.yml` as of this writing.
- Before acting on any scanner report, check how far the scanned checkout is from `origin/main` (`git fetch origin main && git rev-list --count HEAD..FETCH_HEAD`; comparing against the commit just fetched avoids a stale remote-tracking ref, which also reports zero). Rerun in a fresh worktree if it is not zero.
- Prove a coverage test bites: with `RUST_LOCKFILES` reduced to the desktop lockfile, the coverage test and the CLI test both fail.

## Related Issues

- #11592: the fix.
- #9595: earlier desktop-lockfile bump for RUSTSEC-2026-0386, from when the audit covered only `src-tauri`.
- `docs/security/dependency-dispositions-2026-09-08.md`: how the advisory decisions record was introduced.
