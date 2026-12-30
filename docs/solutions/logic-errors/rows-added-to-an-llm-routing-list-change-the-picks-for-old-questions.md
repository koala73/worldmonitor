---
title: Rows added to an LLM routing list change the picks for old questions
date: 2026-12-08
category: logic-errors
module: chat-analyst
problem_type: logic_error
component: assistant
symptoms:
  - "After twelve tools were appended to the WM Analyst data router's table, a question none of them covers picked a second, older tool in 8 of 8 routing runs"
  - "Pick accuracy against the expected tool stayed at 100%, while the answers to that question went from 3 of 4 answered to 0 of 4"
root_cause: logic_error
resolution_type: code_fix
severity: medium
related_components: [testing_framework]
tags: [analyst, data-router, llm-routing, tool-list, position, eval-harness]
---

# Rows added to an LLM routing list change the picks for old questions

## Problem

Issue #12114 appended twelve tools to `ANALYST_DATA_TOOLS`, the list the WM
Analyst routing model picks from. No catalog line of an existing tool changed.
The battery's pick accuracy held in the full pass: every old question still
picked its expected tool.

One old question got worse anyway. "Are there more US tankers and AWACS in the
air than usual?" picked `get_military_posture` alone on the base branch, 8 of 8
runs. On the branch it picked `get_temporal_anomalies` as well, 8 of 8 runs, and
in one of three answer runs it picked that tool alone. The anomalies block holds one
worldwide count of military flights. The answers then led with "No" from that
count, and the judge moved the question from 3 of 4 answered to 0 of 4.

## Root cause

`get_temporal_anomalies` was the last row of the list on the base branch. With
twelve rows after it, the same routing model at the same settings picked it for
a question it had not picked it for before. Its catalog line names "military
flights", so it was always a near match. Where a row sits in the list decides
whether a near match gets picked.

Two things hid it:

- The battery scores a pick as a hit when the expected tool is among the picks.
  An extra pick is still a hit.
- The paired answer run compared verdict totals. One question moving by three
  answers sits inside the sampling noise of 149 questions.

## Fix

The row moved back to the end of the list. The question picks
`get_military_posture` alone again, 8 of 8 runs, and the three questions written
for the anomalies tool still pick it. A test pins the order and says to route
that question again before listing a tool after it.

Rewording the row in place was tried first: "Worldwide totals only, not one
country, one theater or one type of aircraft or ship". It picked the right tool
2 of 3 times and the wrong tool alone once, so it was dropped.

## How to catch it next time

When a change adds rows to a list a model picks from:

1. Route every existing question on both branches and diff the picks per
   question, not the accuracy totals. A question whose picks differ in every
   pass is a change the new rows caused.
2. For each such question, read the block the extra pick loads and the answers
   written with it.
3. Repeat a suspect question 8 times on each branch. Routing at temperature 0 is
   close to deterministic, so 8 of 8 against 0 of 8 is a clean signal where a
   verdict table is not.

`scripts/eval-analyst-battery.mts --mode route --filter '^<id>$' --root <checkout>`
routes one question on one checkout.
