---
title: A reader of an on-demand cache cell loads only when someone else warmed it
date: 2026-12-08
category: logic-errors
module: chat-analyst
problem_type: logic_error
component: assistant
symptoms:
  - "A WM Analyst dataset block built from a news digest key renders in every test and fixture run, then reports its headlines as not loaded on most live questions"
  - "A block built from the live instability score row loads for ten minutes after someone opens the dashboard and is empty otherwise"
root_cause: wrong_api
resolution_type: code_fix
severity: medium
related_components: [database, testing_framework]
tags: [analyst, redis, ttl, on-demand-cache, last-good, eval-harness]
---

# A reader of an on-demand cache cell loads only when someone else warmed it

## Problem

Issue #12114 gave the WM Analyst data router a good-news block and a hotspot
escalation block. Each read one Redis key. Both keys are cache cells that an
RPC handler writes when a user asks for the data, with a short life:

- `news:digest:v1:happy:en` lives 15 minutes.
- `risk:scores:sebuf:v14` lives 10 minutes.

A seeder does not write either one. The analyst is a second reader, and it
never calls the handler, so it sees the cell only while another user keeps it
warm.

## Symptoms

- Route runs against production Redis printed `goodNews(partial)` for the
  good-news questions. The block said its headlines were not loaded.
- The renderer tests passed, and so did a harness that rendered blocks from
  payload dumps taken an hour earlier.

## What didn't work

Rendering the block from a saved payload proved the wording and nothing about
loading. A dump has no expiry. The harness reported a full block for a key
that no longer existed.

## Solution

Read the row that the handler itself falls back to, behind the short cell:

- Good news reads `news:digest:v1:happy:en`, then
  `news:digest:lastgood:v1:happy:en`. The last-good row wraps the digest in
  `data` and carries `acceptedAt`. The block applies the same six hour limit
  the digest endpoint applies (`LASTGOOD_MAX_AGE_MS`), and says so when the
  snapshot is older.
- Hotspot levels read `CII_RISK_SCORE_CACHE_KEYS.live`, then `.stale`, which
  is the row the rest of the analyst context already reads.

The loader takes a list of keys for one payload and stops at the first that
exists, so the fallback costs a second read only on a miss.

## Why this works

The handler's own fallback row is the durable copy by design. Reading it gives
the analyst what a user of the endpoint would get at the same moment, with the
same age limit.

## Prevention

- Before a second reader takes a Redis key, find its writer and its TTL. A key
  a seeder writes on a schedule is safe to read alone. A key a handler writes
  on request needs the handler's fallback row behind it, or the handler.
- Check the TTL on the live key (`TTL <key>` through a read-only client), not
  only the payload.
- Judge loading on a live read. A fixture or a payload dump proves rendering
  only. `scripts/eval-analyst-battery.mts --mode route` prints
  `<block>(partial)` when a part did not load.
