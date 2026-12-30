---
title: A ZIP byte budget does not bound what a document parser allocates
date: 2026-12-04
category: security-issues
module: seeders
problem_type: security_issue
component: background_job
severity: medium
symptoms:
  - "A 2 KB XLSX whose <hyperlink ref> spans A1:Z100000 added about 540 MB of heap inside a 100 MB inflated-byte guard"
  - "2.5M defined names in a 265 KB XLSX added about 1.2 GB of heap inside the same guard"
  - "scripts/lib/food-prices-adapters/mcba.mjs capped its archive at 20 MB and 100 entries, then ran XLSX.read in the seeder process; a 6 KB entry named .xls added about 270 MB"
  - "scripts/seed-cii-structural-prior.mjs ran XLSX.read on the World Bank WGI download with no guard at all; a 6 KB release with a hyperlink range added about 350 MB"
root_cause: missing_validation
resolution_type: code_fix
related_components: [food-prices, cii-structural-prior]
tags: [sheetjs, xlsx, xls, biff, zip-bomb, allocation-bomb, heap-cap, child-process, cwe-400, cwe-789]
---

# A ZIP byte budget does not bound what a document parser allocates

## Problem

Seeders parse spreadsheets downloaded from third-party sites with SheetJS (`@e965/xlsx`). The guards in place counted bytes: how large the archive is, how much it inflates to, how many rows `sheetRows` keeps. None of those bound the heap. SheetJS allocates per element it reads, and some elements expand to many objects.

PR #11709 bounded the XLSX and DOCX readers it touched by running the parse in a child process with a heap and time cap (`readXlsxWorkbook` in `scripts/_xlsx-utils.mjs`, `callBounded` in `scripts/_zip-expansion.mjs`). Two readers still called `XLSX.read` in the seeder process. Issue #11719 tracked them:

- `readMercadoArchive` (`scripts/lib/food-prices-adapters/mcba.mjs`) reads legacy `.xls` reports from a Mercado Central ZIP.
- `readTaiwanPrior` (`scripts/seed-cii-structural-prior.mjs`) reads the World Bank WGI bulk `.xlsx`.

## Measurements

All heap figures come from a fresh process: `heapUsed` after the parse minus `heapUsed` before it.

| Input | Read options | Input size | Heap added |
|---|---|---|---|
| XLSX, `<hyperlink ref="A1:Z100000">` | defaults | 2 KB | about 540 MB (#11709) |
| XLSX, 2.5M `<definedName>` | defaults | 265 KB | about 1.2 GB (#11709) |
| XLSX named `.xls`, `<hyperlink ref="A1:Z60000">` | Mercado: `codepage: 28591, sheetRows: 2001` | 5.7 KB | 268 MB |
| XLSX, `<hyperlink ref="A1:Z60000">` in `pv` | WGI: `sheets: ['pv']` | 5.8 KB | 352 MB |
| BIFF8 `.xls`, 300k shared strings | Mercado options | 7.9 MB | 163 MB |
| Live Mercado archives (BIFF4, Nov and Dec 2026) | Mercado options | 49 to 566 KB | under 64 MB |
| Live WGI 2026 release | WGI options | 11 MB, inflates to 72.9 MB | under 64 MB |

Three points the table shows:

- **`sheetRows` limits what is kept, not what is built.** SheetJS creates a cell for every cell a hyperlink range spans before it applies the row limit. The BIFF shared-string table is workbook-wide, so `sheetRows` never touches it either.
- **`sheets: [...]` does not help when the bomb is in the sheet you asked for.**
- **The file extension does not pick the parser.** `XLSX.read` detects the format from the content. A `.xls` filter on archive entries does not keep the XLSX parser out. The live Mercado files are raw BIFF4 streams (they start with `09 00 04 00`), not CFB containers. A "must be CFB" check would have rejected every real file.

The archive's own size checks were sound for what they claimed. fflate's `unzipSync` preallocates each entry at its declared size and truncates output to it, so summing `originalSize` in the `filter` callback bounds the unzip. Bounding the parse needs a separate guard.

## What Didn't Work

**Counting structures before the parse.** Each count bounds one element type (cells, names, styles, relationships). SheetJS also finds parts through content types and relationships, not fixed paths. #11709 found that every per-structure cap left another structure uncounted.

**Shape checks after the parse.** `readMercadoArchive` checked the sheet's range and sheet count after `XLSX.read` returned. By then the allocation had already happened.

## Solution

Run the whole parse in a child process capped with `--max-old-space-size` and a wall-time `SIGKILL`, and parse in the seeder only after the child succeeds, or return the child's result.

- **WGI** (an XLSX): `readTaiwanPrior` now calls `readXlsxWorkbook(buffer, { sheets: ['pv'], cellDates: false })`. That adds the bounded ZIP walk (100 MB default) and the capped child parse (256 MB, 60 s) before the parse in the seeder process. `cellDates: false` keeps the old raw-value behaviour. `readXlsxWorkbook` defaults to `true`.
- **Mercado** (legacy `.xls`): `readXlsxWorkbook` assumes an XLSX ZIP, so the reader moved behind `callBounded`. The public `readMercadoArchive(bytes, limits)` runs the exported `decodeMercadoArchive` in the child: unzip, every `.xls` parse, and the existing shape checks. The structured-cloned observations come back. That is one spawn per archive, and the seeder process never inflates or parses anything from it.

Both readers take an optional limits object so tests can set a 64 MB cap.

The new import edges required `scripts/_xlsx-utils.mjs` in `seed-bundle-static-ref-heavy` and `scripts/_zip-expansion.mjs` in `seed-bundle-macro` `watchPatterns` (`scripts/railway-services.json`). `tests/railway-deploy-closure.test.mjs` enforces this, but `npm run test:related` does not select it.

## Verification

- `tests/seed-cii-structural-prior.test.mjs` and `tests/food-prices-batches-4-5.test.mjs` each feed the hyperlink bomb at a 64 MB cap and expect the cap's error message (`workbook parse exceeded 64 MB of heap`, `document parse exceeded 64 MB of heap`). Each also parses the real fixture at 64 MB as a positive control.
- Mutation check: against the in-process readers, the WGI test fails with `Missing expected exception`, because the bomb's `pv` row is valid and the old reader returns it. The Mercado test fails because the old reader throws `Mercado Central XLS columns changed` instead of the cap error. Matching on the message is what makes the test fail when the child is bypassed. A bare `assert.throws` would pass.
- Live: the four Mercado archives (FRUTAS and HORTALIZA, November and December 2026) give output deep-equal to the in-process reader, at 181 to 320 ms per archive including the spawn (18 to 76 ms before). The WGI release still yields `pv: 0.9986706999999999` for 2025 in about 2.8 s (0.8 s before), at the default cap and at 64 MB.

## Prevention

- Run any parse of a downloaded document through `readXlsxWorkbook` (XLSX) or `callBounded` (any other reader). A byte cap belongs in front of the parse, not in place of the heap cap.
- A regression test for a bounded reader must assert the cap's message, and the bomb must stay valid enough that the unbounded reader would not fail some other way.
- Keep `XLSX.read` out of seeder processes except right after a capped child has parsed the same bytes with the same options.
