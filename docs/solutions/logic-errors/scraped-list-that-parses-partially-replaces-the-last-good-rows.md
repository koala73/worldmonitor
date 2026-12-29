---
title: "A scraped list that parses partially replaces the last good rows, and a fallback hides a broken primary"
module: sanctions seeder (scripts/_us-restricted-sanctions.mjs)
date: 2026-12-21
category: logic-errors
problem_type: logic_error
component: background_job
severity: high
symptoms:
  - "Removing one of the three tables from the DHS UFLPA page published 153 or 188 of 190 companies with error null and health ok"
  - "A 1260H notice saying a company is no longer designated was read as a designation, so the company stayed listed"
  - "With any deadline that was not a round number of milliseconds, the DHS page was skipped and the older notice was used, with no failure reported"
root_cause: missing_validation
resolution_type: code_fix
related_components:
  - service_object
  - testing_framework
tags: [sanctions, scraper, last-good, retention, fallback, abortsignal, partial-list, seeder]
---

# A scraped list that parses partially replaces the last good rows, and a fallback hides a broken primary

## Problem

PR #12860 (unmerged as of this writing) replaces a machine-readable feed with parsers for four agency web pages. The first version matched production row for row and passed 30 tests. Reviewers then changed the pages in small, realistic ways and got wrong lists published as good ones.

## Why the existing guards did not help

- `selectSanctionsSourceSnapshot` keeps the last good rows only when a source returns an error. A shorter list with `error: null` replaces them and restarts the 30-day retention.
- The 5% removal guard in `scripts/_sanctions-changes.mjs` holds only the change feed. Screening still gets the short list.
- A minimum row count catches an empty page, not a missing table. One DHS table holds 1% of the rows.

So the parser is the only place that can reject a partial list.

## Solution

Make the parser account for everything it reads, and fail when the meaning is unclear:

- Check the exact set of tables and their headers. Split on opening tags so an omitted closing tag cannot drop a row, then compare the row and cell counts with the raw tag counts.
- Require wording that is recognised as an addition or a removal. Never let unrecognised wording default to one of them.
- Limit the text after an extracted name to known phrases, so a second company there fails instead of disappearing.
- Accept an older fallback document only when it gives the same names and aliases as the held rows.

## The fallback hid a broken primary

`AbortSignal.timeout()` throws a range error for a fraction such as `10936.4`. The DHS request used 40% of the remaining time, and the `catch` that starts the fallback treated the throw like any page failure. Tests used the default budget, where 40% is a whole number, so they passed.

A test for a primary with a fallback must assert which source produced the rows, not only that rows came back. It should also use an uneven deadline, as production does.

## Prevention

- Replay every past document the publisher still serves, not only today's. The stricter rules passed on today's pages but rejected two valid past UFLPA notices until they were corrected.
- For each page, test the removal of each section separately. A test named "missing a table" removed all three tables and hid the partial case.
- Review the fix as well as the feature. The second review of this change found five more cases in the first round of fixes.
- The regression tests are in `tests/sanctions-us-restricted.test.mjs`.

## Related

- [A degraded tick overwrote the stale fallback with weaker coverage](stale-fallback-key-overwritten-by-weaker-coverage-payload.md)
- [A country list that advertises a country its endpoints refuse](../integration-issues/dtm-country-list-advertises-a-country-its-endpoints-refuse.md), the opposite case, where failing the whole run was wrong
