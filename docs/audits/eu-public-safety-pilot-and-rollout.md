# EU Public Safety France Pilot Validation and EU-27 Rollout Registry (#12543)

Parent epic: #12530. Built on the frozen seven-day benchmark evaluator from #12531 (`scripts/lib/eu-public-safety-benchmark.mjs`).

All verification in this document is reproducible offline from sanitized synthetic fixtures with zero customer identifiers, credentials, or private logs. Post-deploy live seven-day production evidence is tracked separately in `pending_post_deploy` evidence slots and is never fabricated.

Re-run the full pilot validation and EU-27 rollout verification locally with:

```bash
node scripts/eu-public-safety-rollout.mjs
```

## 1. France Public Safety Pilot Validation Harness

Implementation: `scripts/lib/eu-public-safety-pilot.mjs` and `tests/fixtures/eu-public-safety-rollout/france-pilot-fixture.json`.

### Matched-Input Synthetic Fixture Evaluation (FR, Wave 0)

| Split | Recall | Precision | Duplicate rate | Locality accuracy | Gate verdict |
| --- | --- | --- | --- | --- | --- |
| Dev (candidate) | 13/15 (86.7%) | 13/13 (100.0%) | 0/13 (0.0%) | 13/13 (100.0%) | `pass` |
| Holdout (candidate, disjoint 15-event set) | 13/15 (86.7%) | 13/13 (100.0%) | 0/13 (0.0%) | 13/13 (100.0%) | `pass` |

- **Pipeline decision (synthetic fixture):** `go` (dev and holdout pass frozen Wave 0 thresholds, no baseline regression, no hard failures, provider-outage and client-disconnect recovery fixtures pass, zero false merges, sanitization clean).
- **Production rollout decision:** `inconclusive` (`widerRolloutAllowed: false`). Pre-deploy synthetic runs cannot authorize production activation.
- **Pending live evidence slots:**
  - `deploymentVersion`: `pending_post_deploy`
  - `scheduledRuns`: `pending_post_deploy` (requires prospective 7-day UTC window after #12533, #12535, #12538, and #12540 deploy)
  - `consumerOutput`: `pending_post_deploy` (API response, signed webhook delivery, and map rendering verification)

### Decision Rules

- **`rollback`**: Triggered by any hard failure (`unverified_promoted_as_confirmed`, `stale_or_failed_not_distinguished_from_empty`, `holdout_set_contaminated`, `missing_timestamp_share_exceeds_limit`, `invalid_timestamp_share_exceeds_limit`), primary-metric regression against baseline (a drop greater than 0.05 in recall, precision or locality accuracy, or a duplicate rate increase greater than 0.05), or recovery/evidence failure on an active deployment (regardless of `evidenceMode`).
- **`hold`**: Triggered when observed sample size is sufficient and no rollback condition fired, but a frozen threshold, holdout gate, recovery check, false-merge check, false-precise-pin check (`false_precise_pins_detected`, including `locality` pins), or evidence-slot validation failed (non-active deployment). A `hold` decision is never downgraded to `inconclusive` by synthetic evidence mode or pending live evidence slots.
- **`inconclusive`**: Triggered by insufficient samples (`thin_sample`), unobserved window > 10% (`inconclusive_unobserved`), or stepping down an otherwise `go` decision when pre-deploy synthetic evidence mode or pending live evidence slots remain.
- **`go`**: Requires `evidenceMode: "live_production"`, all three separate live evidence slots verified, dev and holdout gates passing, recovery checks passing, zero false merges, zero false precise pins, no regression, and sanitized evidence.

### France Pilot Source Set (Wave 0)

- **Inventoried Wave 0 sources (10, live verification pending):** `CERT-FR`, `EU Civil Protection`, `ICI (France Bleu)`, `Ouest-France`, `Sud Ouest`, `La Dépêche du Midi`, `Le Progrès`, `Dernières Nouvelles d'Alsace`, `Nice-Matin`, and `BFMTV Police-Justice`.
- **Deferred / excluded sources:** `Météo-France Vigilance CAP`, `Bison Futé / DIR Highway Closures`, and `Préfectures RSS` (tracked in `FR.knownGaps` and `FR.remainingExclusions`).

## 2. Wave 2 Country Inventories (DE, IT, ES, BE, NL)

Canonical registry: `tests/fixtures/eu-public-safety-rollout/eu27-rollout-registry.json`.

| Country | Primary / minority languages | Official & regional sources | Polling | Activation state | Rollback control | Follow-up owner / issue |
| --- | --- | --- | ---: | --- | --- | --- |
| `DE` | `de` / `da, hsb, dsb, frr, nds` | BBK NINA/MoWaS, Autobahn GmbH, Länder Police (syndication review pending) | 5m | `shadow` | `eu_public_safety_country_de` | `eu-wave2-de-owner` / #12533 |
| `IT` | `it` / `de, fr, sl, lld, sc` | Protezione Civile, CCISS/ANAS, Provincia Autonoma di Bolzano | 10m | `shadow` | `eu_public_safety_country_it` | `eu-wave2-it-owner` / #12533 |
| `ES` | `es` / `ca, eu, gl, oc` | DGT DATEX II, AEMET CAP, Proteccio Civil Catalunya / 112 | 5m | `shadow` | `eu_public_safety_country_es` | `eu-wave2-es-owner` / #12533 |
| `BE` | `nl, fr, de` / `wa, vls` | NCCN / BE-Alert, Vlaams Verkeerscentrum & Wallonie PEREX | 10m | `shadow` | `eu_public_safety_country_be` | `eu-wave2-be-owner` / #12535 |
| `NL` | `nl` / `fy, nds, li` | NL-Alert / Crisis.nl, NDW DATEX II, Veiligheidsregios | 5m | `shadow` | `eu_public_safety_country_nl` | `eu-wave2-nl-owner` / #12543 |

Per-country gate isolation is enforced in `scripts/lib/eu-public-safety-rollout.mjs`: no country inherits a pass from an EU aggregate average, France regression blocks wider activation, and rolling back any single country leaves all other 26 members unchanged.

## 3. EU-27 Full Rollout Registry and Operational Controls

- **Membership union:** Exactly 27 distinct EU member records (`1` France pilot + `5` Wave 2 expansion + `21` remaining EU-27: `AT, BG, HR, CY, CZ, DK, EE, FI, GR, HU, IE, LV, LT, LU, MT, PL, PT, RO, SK, SI, SE`). Nonmembers (`CH`, `NO`, `GB`, etc.) are rejected from the registry and excluded from EU-wide queries.
- **Grouping by readiness and language:** Remaining 21 countries carry explicit `sourceReadinessTier` (`tier_1_ready`, `tier_2_structured_available`, `tier_3_adapter_needed`) and `languageSupportTier` (`native_supported`, `multilingual_regional`, `translation_assisted`, `cyrillic_translation_needed`, `greek_translation_needed`).
- **Cross-border deduplication and outage isolation:** `queryEuIncidents` collapses cross-border reports (by `crossBorderKey` or category + time + 50 km proximity) into a single incident with sorted `affectedCountries`, supports deterministic cursor pagination, and isolates single-country outages (`degradedCountries` reported separately from `validEmptyCountries` while healthy countries continue serving).
- **Monitoring, rollback, and recurring benchmark cadence:** Global monitoring owner `eu-public-safety-oncall`, per-country feature flags (`eu_public_safety_country_<cc>`) with independent rollback procedures, and a 7-day recurring benchmark cadence. Public coverage metadata updates require verified scheduled ingestion, API delivery and webhook delivery in production. Record the release in `deploymentVersion`, the UTC deployment instant in `deployedAtUtc`, the completed post-deployment scoring week in `sevenDayWindowUtc` (YYYY-MM-DD/YYYY-MM-DD, end exclusive), and a passing `liveGateVerdict`. Staging an active country reruns the gates against the current registry and requires France approval.
