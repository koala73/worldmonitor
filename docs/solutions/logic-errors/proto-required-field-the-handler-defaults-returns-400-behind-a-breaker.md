---
title: A proto-required field the handler defaults made every flight-number lookup return "No results"
date: 2027-01-02
category: logic-errors
module: Aviation flight status
problem_type: logic_error
component: frontend_stimulus
symptoms:
  - "Airline Intelligence Track tab showed \"No results\" for every flight number, including airborne flights such as EY63"
  - "The server logged no handler errors, and the handler's own default for the missing field never ran"
  - "A direct RPC call without the optional-looking field returned 400 with a validation violation"
root_cause: missing_validation
resolution_type: code_fix
severity: high
tags: [sebuf, proto, buf-validate, request-validation, circuit-breaker, aviation, flight-status]
---

# A proto-required field the handler defaults made every flight-number lookup return "No results"

## Problem

`GetFlightStatusRequest.date` was marked `(buf.validate.field).required = true` in `proto/worldmonitor/aviation/v1/get_flight_status.proto`. The handler (`server/worldmonitor/aviation/v1/get-flight-status.ts`) treats it as optional: `const date = req.date || new Date().toISOString().slice(0, 10);`. The dashboard never sent a date.

Three layers each behaved correctly in isolation and together hid the failure for five months:

1. The generated sebuf client drops empty strings from GET query params (`if (req.date != null && req.date !== "") params.set("date", ...)` in `src/generated/client/worldmonitor/aviation/v1/service_client.ts`). Sending `date: ''` is the same as not sending it.
2. Generated request validation (`src/generated/server/request_validation.ts`, enforced through `server/request-validator.ts`, added 2026-08-01) rejects a missing required field with 400 before the handler runs. So the handler's `|| today` default was unreachable.
3. The browser circuit breaker in `src/services/aviation/index.ts` turns any thrown error into its fallback, an empty list. The panel rendered the 400 as "No results for EY63".

## Root cause

The proto contract said "required" while the handler and callers said "optional with a default". Before request validation existed, the handler's default made the mismatch harmless. Turning on validation made the proto the source of truth, and the proto was wrong.

## Solution

PR #13330 (pending merge at time of writing):

- The proto field is now `(buf.validate.field).ignore = IGNORE_IF_ZERO_VALUE` with `string.len = 10`, so an absent date passes and a malformed one is still rejected. Regenerated with `make generate`.
- `fetchFlightStatus` resolves today's UTC date on the client, puts it in the cache key (a dateless key would serve yesterday's answer after midnight), and caches only `source === 'aviationstack'` answers so a budget or error response is not pinned.
- `tests/flight-status-optional-date.test.mts` drives the generated client through `createAviationServiceRoutes` with the generated validator and asserts a dateless lookup reaches the handler, a malformed date is rejected, and `flightNumber` stays required.

## Prevention

- A field the handler defaults must not be `required` in the proto. Use `ignore = IGNORE_IF_ZERO_VALUE` plus the format rule. When adding `required`, grep the handler for `req.<field> ||` or `?? ` defaults and the browser callers for whether they send it.
- When a panel shows "No results" or an empty list, do not trust it: client breakers swallow 4xx into the fallback. Probe the RPC directly with the exact params the client sends (after the generated client drops empty strings) and read the status code. (auto memory [claude])
- A sweep at fix time found `getFlightStatus.date` was the only required field that the handler defaults and callers omit; recheck this when adding validation rules to existing RPCs.
