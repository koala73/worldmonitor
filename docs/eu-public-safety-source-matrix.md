---
title: EU Public Safety Source Matrix (France Pilot)
noindex: true
---

# EU Public Safety Source Matrix (France Pilot)

Tracking issue: #12533 (parent epic #12530).

This document records the existing France and EU source inventory, regional and incident-class coverage gaps, field-level licensing and redistribution posture, working and rejected source evaluations from live probes (2026-12-14), and the reusable EU onboarding checklist for subsequent country waves.

## Existing France and EU Baseline Inventory

Prior to #12533, `scripts/shared/news-catalog.json` contained 14 France-origin or France-focused feeds in `full/europe` plus two EU-level structured hazard feeds:

- **National French general news (13):** France 24 (en), France 24 Français (fr), Le Monde (en), Le Monde à la une (fr), Le Monde International (fr), Franceinfo (fr), Libération (fr), Le Figaro (fr), L'Express (fr), Le Nouvel Obs (fr), Courrier international (fr), RFI (fr), TV5Monde Info (fr).
- **Local/micro-regional (1):** Monaco-Matin (`nicematin.com/monaco/rss`, Monaco focus).
- **EU structured hazard feeds (2):** GDACS (`www.gdacs.org`, global/EU natural disasters via `scripts/seed-natural-events.mjs`), Copernicus Climate / Sentinel (`scripts/seed-climate-news.mjs`, orbital sensors).

### Baseline Gaps by French Region and Incident Class

| Dimension | Baseline Coverage | Gap Identified |
| --- | --- | --- |
| Île-de-France / Paris metro | National desks only | Missing local public-safety and police/justice stream |
| Bretagne, Normandie, Pays de la Loire | None | No regional daily or local public-service feed |
| Nouvelle-Aquitaine | None | No regional daily |
| Occitanie | None | No regional daily |
| Auvergne-Rhône-Alpes | None | No regional daily |
| Grand Est | None | No regional daily |
| Provence-Alpes-Côte d'Azur (PACA) | Monaco vertical only | Missing PACA regional feed |
| Hauts-de-France, Centre-Val de Loire, Bourgogne-Franche-Comté, Corse, DROM-COM | None | Remains uncovered after Wave 1 (see Uncovered Regions) |
| Cyber / critical infrastructure advisories | US CISA, AU ACSC only | Missing French national CSIRT (CERT-FR / ANSSI) |
| Civil protection & emergency coordination | GDACS only | Missing EU Commission DG ECHO / ERCC notices and national flood vigilance |
| Prefecture / police / transport / utility feeds | None | Most official portals lack open RSS, sit behind Cloudflare WAF challenges, or require API keys |

## Source Evaluation Matrix (Field-Level Rights and Probe Results)

All sources below were probed live on 2026-12-14 with `User-Agent: WorldMonitor/1.0 (+https://www.worldmonitor.app)`. Publisher headquarters or feed origin country is recorded only as source metadata and is **never** treated as an event location (`eventLocation` remains `null` at ingestion).

### Approved and Integrated Sources

| Source | Category / Class | URL | Probe (2026-12-14) | Lang | Geographic Scope | Access & License | Attribution Required | Permitted Storage | Commercial Redistribution by Field |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **CERT-FR** | Official national CSIRT (ANSSI) | `https://www.cert.cyber.gouv.fr/feed/` | HTTP 200, 40 items, dated `2026-12-14` | `fr` | `FR` | Open RSS; Licence Ouverte / Etalab v2.0 | Credit CERT-FR (ANSSI) + canonical link | Metadata + permitted excerpt (up to 7 days) | Title: yes; Snippet (up to 320 chars): yes; Canonical URL: yes; Source time: yes; Scope: yes; Full text: no |
| **EU Civil Protection** | Official EU DG ECHO / ERCC | `https://civil-protection-humanitarian-aid.ec.europa.eu/node/2/rss_en` | HTTP 200, 30 items, dated `2026-12-11` | `en` | `EU` | Open RSS; EC Decision 2011/833/EU (CC BY 4.0) | Credit European Commission DG ECHO + canonical link | Metadata + permitted excerpt (up to 7 days) | Title: yes; Snippet (up to 320 chars): yes; Canonical URL: yes; Source time: yes; Scope: yes; Full text: no |
| **ICI (France Bleu)** | Public-service local radio network | `https://www.ici.fr/rss/a-la-une.xml` | HTTP 200, 43 items, dated `2026-12-14` (`+0100`) | `fr` | `FR` | Open RSS; publisher metadata terms | Credit ICI (France Bleu) + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |
| **Ouest-France** | Regional press | `https://www.ouest-france.fr/rss/une` | HTTP 200, 10 items, dated `2026-12-14` (`GMT`) | `fr` | `FR-BRE`, `FR-PDL`, `FR-NOR` | Open RSS; publisher metadata terms | Credit Ouest-France + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |
| **Sud Ouest** | Regional press | `https://www.sudouest.fr/essentiel/rss.xml` | HTTP 200, 20 items, dated `2026-12-14` (`+0100`) | `fr` | `FR-NAQ` | Open RSS; publisher metadata terms | Credit Sud Ouest + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |
| **La Dépêche du Midi** | Regional press | `https://www.ladepeche.fr/rss.xml` | HTTP 200, 100 items, dated `2026-12-14` (`+0100`) | `fr` | `FR-OCC` | Open RSS; publisher metadata terms | Credit La Dépêche du Midi + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |
| **Le Progrès** | Regional press | `https://www.leprogres.fr/rss` | HTTP 200, 20 items, dated `2026-12-14` (`GMT`) | `fr` | `FR-ARA` | Open RSS; publisher metadata terms | Credit Le Progrès + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |
| **Dernières Nouvelles d'Alsace** | Regional press | `https://www.dna.fr/rss` | HTTP 200, 20 items, dated `2026-12-14` (`GMT`) | `fr` | `FR-GES` | Open RSS; publisher metadata terms | Credit Dernières Nouvelles d'Alsace + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |
| **Nice-Matin** | Regional press | `https://www.nicematin.com/rss` | HTTP 200, 50 items, dated `2026-12-14` (`+0100`) | `fr` | `FR-PAC` | Open RSS; publisher metadata terms | Credit Nice-Matin + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |
| **BFMTV Police-Justice** | National public safety vertical | `https://www.bfmtv.com/rss/police-justice/` | HTTP 200, 30 items, dated `2026-12-14` (`GMT`) | `fr` | `FR` | Open RSS; publisher metadata terms | Credit BFMTV Police-Justice + canonical link | Headline, URL, timestamp, short excerpt (7 days) | Title: yes; Snippet: restricted (metadata/excerpt only); Canonical URL: yes; Source time: yes; Full text: no |

### France security coverage and intake review (2026-12-15)

The French `security_threat` filter includes all six regional papers, ICI, BFMTV Police-Justice and CERT-FR. Le Progrès supplied the only located French security record in the production audit. The shared EU Civil Protection feed does not cover this class.

The scheduled checkpoint records successful fetches separately from accepted reports. In the audit, ICI and BFMTV had 90 and 45 retained reports respectively, with zero incidents created by either source. Continuous feeds with a recent successful check and no usable content are stale. A quiet official notice feed can remain healthy. The unfiltered source view uses the latest accepted publication. For each class, the reader uses the newest eligible located evidence in the country from that publisher. It excludes revoked records, tombstones and low-confidence signals. Class freshness cannot establish completeness.

The scheduled collector also reads [Le Progrès](https://www.leprogres.fr/faits-divers-justice/rss) and [DNA](https://www.dna.fr/faits-divers-justice/rss) local justice sections. Each returned 20 items on 15 December. Each section shares its existing publisher's attribution, rights, canonical report IDs, storage cap and 100-item collection limit. The last-run summary reports individual feed failures and rejection counts by reason. A working sibling can still contribute.

#### Commune reference data

The producer uses a 2026-12-15 snapshot of the French government’s [API Découpage administratif](https://geo.api.gouv.fr/decoupage-administratif/communes), Licence Ouverte / Open Licence 2.0. It includes 34,875 communes across 101 departments. To refresh, inspect the export before regenerating and review the diff.

```sh
curl -fLsS -A WorldMonitor/1.0 'https://geo.api.gouv.fr/communes?fields=nom,code,departement,centre,surface,region,mairie&format=json&geometry=centre' -o communes.json
node scripts/generate-france-communes.mjs < communes.json
```

The worker uses INSEE identifiers and approximate centres. The uncertainty radius is the equivalent-area diameter rounded up in kilometres with a 5 km floor. If town hall lies outside this estimate, the worker uses the town hall point and increases the radius to include the original centre. The estimate does not bound the commune. Names shared by multiple communes need department evidence. Reference data alone does not extend news coverage.

Before recommending France, use an independent seven-day holdout and the hard gates in `tests/fixtures/eu-public-safety-benchmark/benchmark-spec.json`. Require at least 70% recall, 80% precision and 80% locality accuracy, at most 15% duplicates, median delay at most 30 minutes and p95 at most two hours. Keep publication, ingestion, API visibility and receiver timestamps separate. Development replays cannot certify these thresholds.

Direct RSS checks with the repository feed validator found no additional source that passed both access and redistribution checks.

| Candidate | Probe | Decision |
| --- | --- | --- |
| [Franceinfo](https://www.franceinfo.fr/titres.rss) | 30 RSS items | [Terms §8.1](https://www.franceinfo.fr/cgu.html) grant personal and private use. No separate commercial RSS grant verified. Keep out of incident intake. |
| [Libération](https://www.liberation.fr/arc/outboundfeeds/rss-all/?outputType=xml) | 50 RSS items | [Legal notice](https://www.liberation.fr/mentions-legales/) returned HTTP 403. The attribution ledger marks this feed for terms review. Keep out of incident intake pending confirmation. |
| Ministère de l'Intérieur and Préfecture d'Île-de-France | Both HTTP 403 | The endpoints listed below remain inaccessible. |
| Préfecture de Police (Paris) | HTML, zero RSS items | No usable feed at the listed endpoint. |
| CERT-FR | 40 RSS items | Already registered. |

### Structured Official Candidates (Deferred to Dedicated Seeders)

| Source | Class | Endpoint | Probe (2026-12-14) | License & Blocker / Next Step |
| --- | --- | --- | --- | --- |
| **Vigicrues** | Civil protection / flood vigilance | `https://www.vigicrues.gouv.fr/services/1/InfoVigiCru.geojson` | HTTP 200 GeoJSON (2.2 MB) | Licence Ouverte / Etalab v2.0. Structured polygon GeoJSON rather than RSS; deferred to a dedicated natural-events/flood seeder so RSS ingestion stays uniform. |
| **Météo-France Vigilance API** | Civil protection / severe weather | `https://public-api.meteofrance.fr/public/DPVigilance/v1/cartevigilance/encours` | HTTP 401 Unauthorized | Licence Ouverte / Etalab v2.0, but requires a registered API token from `portail-api.meteofrance.fr`. Legacy XML endpoint (`vigilance.meteofrance.fr/data/NXFR34_LFPW_.xml`) returns HTTP 404. |

### Rejected Sources (Empirical Failure or Gate Violation)

| Source | Class | Probed URL | Probe Result (2026-12-14) | Rejection Reason |
| --- | --- | --- | --- | --- |
| **Europol Newsroom** | Cross-border EU policing | `https://www.europol.europa.eu/rss.xml` | HTTP 200, 10 items, 0 `<pubDate>` tags | Undated RSS items fail the strict publication date gate (`parseRssXml`); channel also lacks item timestamps. Re-evaluate if Europol adds `<pubDate>` / `<dc:date>`. |
| **Le Parisien** | Île-de-France regional press | `https://feeds.leparisien.fr/leparisien/rss` | HTTP 200, 100 items, 0 `<pubDate>` tags | Undated RSS items fail the strict publication date gate; host also splits `feeds.leparisien.fr` vs `www.leparisien.fr`. |
| **Ministère de l'Intérieur** | National policing / civil security | `https://www.interieur.gouv.fr/rss/actualites.xml` | HTTP 403 (`Attention Required! \| Cloudflare`) | Blocked by Cloudflare bot challenge on automated fetches. |
| **Préfecture d'Île-de-France** | Regional prefecture | `https://www.prefectures-regions.gouv.fr/ile-de-france/rss/flux/actualites` | HTTP 403 (`Attention Required! \| Cloudflare`) | Blocked by Cloudflare bot challenge. |
| **Préfecture de Police (Paris)** | Metropolitan police prefecture | `https://www.prefecturedepolice.interieur.gouv.fr/rss.xml` | HTTP 200 HTML (229 bytes, 0 items) | Not a valid RSS/Atom feed. |
| **Préfectures Bouches-du-Rhône / Rhône** | Departmental prefectures | `https://www.bouches-du-rhone.gouv.fr/syndication/flux/rss_feed`, `https://www.rhone.gouv.fr/syndication/flux/rss_feed` | HTTP 404 | Deprecated EZPublish syndication endpoints. |
| **Bison Futé** | National road traffic | `https://www.bison-fute.gouv.fr/rss/evenements.xml` | HTTP 404 | Feed endpoint retired; real-time DATEX II requires separate structured adapter. |
| **SNCF / RATP** | Rail & metro transport operators | `https://www.sncf.com/fr/rss`, `https://www.ratp.fr/rss` | SNCF: HTTP 200 HTML (0 items); RATP: HTTP 403 Cloudflare | No open RSS disruption feed; requires Navitia / Île-de-France Mobilités PRIM API key. |
| **RTE / Enedis** | Electricity grid utilities | `https://www.rte-france.com/rss.xml`, `https://www.enedis.fr/rss.xml` | RTE: HTTP 200 HTML (0 items); Enedis: HTTP 404 | No open RSS outage feed; RTE API requires OAuth registration. |
| **Ministère de l'Europe et des Affaires étrangères** | Travel / security advisories | `https://www.diplomatie.gouv.fr/spip.php?page=backend-fd&id_rubrique=531` | Fetch error (connection/TLS failure) | Endpoint unreachable during probe. |
| **ANSM** | Health / safety alerts | `https://ansm.sante.fr/rss/actualites` | HTTP 200, 1 item (855 bytes) | Sparse stub feed; insufficient incident cadence. |
| **La Voix du Nord / La Provence / Corse-Matin / Le Télégramme / La Montagne / La Nouvelle République / L'Est Républicain** | Regional press | Multiple probed RSS paths | HTTP 403 Cloudflare, 404, or connection error | Unavailable via standard unauthenticated RSS fetch. |

## Uncovered Regions (France Wave 1 Residual Gaps)

The following French regions still lack dedicated regional press or prefecture RSS coverage and are tracked for Wave 2 (API-key / structured adapters or publisher partnerships):

- **Hauts-de-France** (`FR-HDF`): `lavoixdunord.fr/rss` returned 404; covered only indirectly by ICI (France Bleu) and national feeds.
- **Centre-Val de Loire** (`FR-CVL`): `lanouvellerepublique.fr/rss` returned 403; covered only by ICI (France Bleu).
- **Bourgogne-Franche-Comté** (`FR-BFC`): `estrepublicain.fr/rss` failed connection; covered only by ICI (France Bleu).
- **Corse** (`FR-20R`): `corsematin.com/rss.xml` returned 404.
- **DROM-COM (Outre-mer)** (`FR-GP`, `FR-MQ`, `FR-GF`, `FR-RE`, `FR-YT`): no dedicated Outre-mer prefecture or regional daily RSS onboarded yet.
- **Transport and utility real-time disruptions**: SNCF/IDFM PRIM, Bison Futé DATEX II, RTE/Enedis require authenticated structured adapters rather than RSS.

## Reusable EU Source Onboarding Checklist

For every subsequent EU member state (26 remaining countries):

1. **Probe before cataloguing:** verify HTTP 200, non-HTML XML/Atom/GeoJSON body, at least 5 dated items with valid RFC 2822 or ISO-8601 timestamps, and canonical article hosts matching the publisher family.
2. **Record field-level rights:** classify license (e.g. Etalab/CC BY 4.0 vs publisher metadata-only), required attribution string, snippet allowance (`snippetAllowed`), retention ceiling (`retentionDays`), and commercial redistribution posture by field.
3. **Wire catalog + guards atomically:** add to `scripts/shared/news-catalog.json`, `scripts/shared/source-tiers.json`, `scripts/shared/outlet-profile.json`, `scripts/shared/rss-allowed-domains.json`, `api/_rss-allowed-domains.js`, `scripts/shared/publisher-families.js`, `scripts/source-attribution.mjs` (bump `PROVIDER_IDENTITY_REVIEW.sha256`), `scripts/source-origin.mjs` (for non-ccTLD hosts), and `docs/data-sources/news-and-feed-aggregation.mdx`.
4. **Regenerate derived artifacts:** run `node scripts/source-attribution.mjs --write`, `npm run generate`, and `node scripts/generate-source-provenance-declarations.mjs`.
5. **Preserve provenance without conflating publisher address with event location:** register `geographicScope` in `shared/eu-public-safety-sources.ts` and keep `eventLocation: null` at ingestion.
6. **Verify with fixtures and separate live run evidence:** pass fixture tests (accents/encoding, local DST, missing dates, corrections, malformed XML, downtime) locally, and record post-deploy scheduled-run counts and health separately.

## Storage prerequisites

Both ingestion paths require Redis 7.4 or an equivalent service with Lua and hash field expiry (`HPEXPIREAT`). Verify support before activation. The writers reject storage when they cannot enforce each report's publication-based deadline. The 4 MiB daily budget is divided equally among registered sources. Check `storageBudgetRejected` in the scheduled summary and search digest logs for `[report-retention] source budget exceeded`. Digest capture does not update scheduled counters. A zero count on the next run does not establish recovery. Archive reads remain `partial` for affected queries until the missing revision or a newer publication is stored, or the report expires.
