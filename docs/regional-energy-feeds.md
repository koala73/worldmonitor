# Regional energy feeds

`get-country-energy-profile?country_code=BD` now includes `regionalEnergyFeeds`.
The same field serves NG, ZA, AR, GE, BR, VN, KZ, PE, PG, FJ, GT, QA, ZM, GH,
BF, ZW, PH, TL, CO and UY. Other countries return an empty list. Existing energy fields keep their meaning. No card or import-risk score
is added.

| Source | Country | Observations | Poll interval |
| --- | --- | --- | --- |
| PGCB | BD | Hourly generation by fuel; India and Nepal imports (MW) | 1 hour |
| Petrobangla | BD | Daily total gas, regasified LNG (MMcfd), LNG share of supply (%) | 1 day |
| NISO | NG | Dated daily peak (MW), generated/sent-out energy (MWh), frequency at peak (Hz) | 6 hours |
| Eskom | ZA | Hourly contracted demand and renewable generation (MW); weekly average unplanned outages (MW) | 1 day |
| CAMMESA | AR | National SADI actual demand, supply, fuel generation and imports (MW) | 1 hour |
| GSE | GE | Monthly generation, consumption and signed net exchange by border (GWh) | 1 day |
| ONS | BR | National SIN load, generation by fuel and signed interchange (MW) | 12 hours |
| ANP | BR | Monthly petroleum-product imports/exports (m3); national weekly retail prices, preserving each product's unit | 1 day |
| EVN | VN | Daily peak (MW), energy produced and imported, energy by source (mln kWh); dispatch by source at the midday trough and evening peak (MW) | 6 hours |
| KOREM | KZ | Daily generation and consumption (mln kWh), latest peak consumption (MW); day-ahead price (KZT/kWh) and traded volume (thousand kWh) by zone | 6 hours |
| COES | PE | Half-hourly SEIN executed demand and its daily and weekly schedules (MW) | 1 hour |
| ICCC | PG | Monthly Port Moresby retail prices, unsubsidised prices and subsidy components (PGK/l) | 12 hours |
| FCCC | FJ | Monthly approved retail fuel prices by schedule (FJD/l) and LPG prices by schedule and pack size | 12 hours |
| MEM | GT | Daily average prices monitored in Guatemala City: gasolines and diesel (GTQ/gal), LPG (GTQ per 25 lb cylinder and per lb); bunker, AvGas and Jet A-1 (GTQ/gal) | 12 hours |
| QatarEnergy | QA | Monthly retail prices for premium and super gasoline and diesel (QAR/l), newest eight months served | 12 hours |
| ERB | ZM | Monthly uniform pump price and wholesale price to marketers for petrol, diesel and kerosene (ZMW/l) | 12 hours |
| NPA | GH | Average, lowest and highest ex-pump price across licensed marketers for petrol grades, diesel, kerosene and marine gas oil (GHS/l) and LPG (GHS/kg); ex-pump price floors for the two-week window in effect and up to three earlier ones the page lists (same units) | 12 hours |
| SONABHY | BF | Retail prices fixed by joint order in Ouagadougou and Bobo-Dioulasso: super, diesel, kerosene and DDO (XOF/l), butane by cylinder size | 1 day |
| ZERA | ZW | Current petrol E20, diesel D50 and LPG prices in USD and ZWG; electricity tariff for the first 50 units | 12 hours |
| DOE | PH | Weekly Metro Manila monitoring by city: common price, lowest and highest pump price per product (PHP/l) | 12 hours |
| ANP | TL | Lowest and highest listed petrol and diesel price per municipality and nationally, from the station listing (USD/l) | 1 day |
| CREG | CO | Regulated regular gasoline and diesel prices by main city and their published average (COP/gal), newest three price changes | 12 hours |
| URSEA | UY | Maximum pump prices set by the Executive (UYU/l; LPG UYU/kg), the PMIT maximum wholesale price, and URSEA's reference retail and import parity prices | 12 hours |
| FuelWatch | AU (Western Australia only) | Median pump price across stations on the newest day for ULP, PULP, 98 RON and diesel (AUD/l) | 12 hours |
| Secretaría de Energía | AR | Median daytime pump price across stations for super and premium gasoline and grade 2 and grade 3 diesel (ARS/l) | 12 hours |
| MOEA Energy Administration (oil111) | TW | Weekly national and county survey means for 92, 95 and 98 unleaded and super diesel (TWD/l); monthly 20 kg LPG cylinder means (TWD/20kg) | 1 day |
| EMS | RS | Hourly system load: today's provisional operational values and the newest consolidated day (MW) | 1 hour |
| NOS BiH | BA | Hourly actual production and consumption for yesterday and today (MW) | 1 hour |
| MEPSO | MK | Daily metered output by source (hydro, thermal, gas, wind, solar), energy delivered to consumers and net cross-border flow (MWh) | 6 hours |
| Osinergmin | PE | Retail-distributor (minorista) midpoint price medians for Diesel B5 S-50, Diesel B5 and industrial fuel oils No. 6 and No. 500 (PEN/gal) | 12 hours |
| ANRE | JP | Weekly service-station cash averages, including tax, for high-octane, regular and diesel (JPY/l) and kerosene store and delivery prices (JPY per 18 l), by prefecture, bureau and nationally | 1 day |

These are bounded source slices, not a mirror of every provider dataset. PGCB's
demand and load-shedding cells are commented out in the source and are omitted.
NISO's hourly GenCo details, CAMMESA regional/marginal-cost data and ONS plant
and reservoir datasets are outside this initial path.

Batch 2 (#9893) adds VN, KZ, PE, PG, FJ and GT. Jamaica's Petrojam, also listed
in that issue, returns HTTP 403 to every request, including `robots.txt`, and is
not collected.

Batch 3 (#10051) adds the fuel-price regulators of QA, ZM, GH, BF, ZW, PH, TL,
CO and UY. Their parsers live in `scripts/lib/regional-fuel-feeds.mjs`. Two
sources from that issue are not collected: Kenya's EPRA pump-price page timed
out on every connection on 2026-11-02, directly and through the US relay
(Cloudflare 522 from the origin), and Honduras's SEN publishes its weekly price
cards only as images. Kenya still timed out on 2026-11-26.

Peru's Osinergmin SCOP daily retail-distributor register (#11559) publishes each
registered distributor's minimum and maximum prices in soles per gallon
(`PEN/gal`), not station pump prices. The file is semicolon-separated with space-padded cells (~27
MB for ~1,300 rows) and includes a few service-station rows; the parser keeps
only `DISTRIBUIDORES MINORISTAS DE COMBUSTIBLE LIQUIDOS` rows, retains each
distributor's newest registration per product, and publishes the midpoint median
over registrations within 30 days of the newest registration in Peru time
(UTC-5). Fewer than 10 Diesel B5 S-50 distributors, a changed unit, missing
columns, or more than 5% unreadable rows fail the run. The fuel-price panel
shows the Diesel B5 S-50 distributor median converted to PEN/l under "Peru
(distributor)" for 14 days after its date (gasoline is omitted).

Japan's weekly service-station survey (#12569) is published by the Agency for
Natural Resources and Energy (ANRE) under the Public Data License 1.0, which
requires attribution. The results page labels the newest detail workbook with its
publication month and day; the file name has carried no date since 16 Dec 2026. The history file and the monthly kerosene,
industrial diesel, fuel-oil and wholesale workbooks on the same page are not
read. Prices are cash averages at service stations, including consumption tax.
The Monday survey is published on Wednesday at 14:00 JST, with a Thursday
exception listed on the page, so the seeder checks once a day and keeps a
survey for 21 days. The fuel-price panel shows the national regular and diesel
averages converted from JPY/l to US$/L. High-octane, kerosene and the prefecture and bureau rows stay
on the country energy profile in the survey's own units. Kerosene is priced per 18 litres.

The issue's three Western Balkan grid feeds follow the fuel-price batch. All
three operators publish local clock hours (Central European Time, UTC+1 in
winter and UTC+2 in summer), so the parsers place hours through the
`Europe/Belgrade` zone and publish UTC hour starts. On the DST change days a
wall-clock hour that the change skips or repeats is dropped. NOS BiH labels
its spring change day by wall clock (23 rows, no `02:00`) and prints only 23
rows for the 25-hour autumn day; the repeated `02:00` row is dropped there.
Whole-day tables that cannot say which hour shifted skip the day: EMS's
realised load sums or nets it into one slot (6,429 MW on 25 October 2026), and
a MEPSO report then has 23 or 25 hour columns.

- **EMS** (`transparency.ems.rs`) serves today's hourly load as operational
  values a little over an hour behind, and the realised hourly load once the day
  is consolidated. From local midnight until that morning, yesterday has
  neither. Both come from `aload/get_results.php`. The feed publishes today's values as
  `demand` with area `provisional` and the newest consolidated day as plain
  `demand`, so the hours after local midnight still have a series. The content
  budget is three days: just after midnight the newest hour is the end of the
  consolidated day two days back, and three days back when that day was a DST
  change day. The responses lead with PHP notices, which are stripped. A
  consolidated day is the realised load and an unlabelled signed row that the
  page does not display; only the realised load is read.
  The two parts are read separately. When one fails, including when today has no
  hours four hours into the local day, the feed publishes the other and keeps the failed
  part's hours from the previous snapshot. Kept live hours are dropped once the
  newest started more than five hours ago. Health reports `EMS_LIVE_FAILED` or
  `EMS_REALISED_FAILED` and warns on the third run in a row with a failed part.
  The run fails only when neither part can be read or nothing is left to publish.
- **NOS BiH** (`www.nosbih.ba`) returns the production page's table inside JSON
  from a WordPress AJAX POST. Hours are labelled by their end (`01:00` is the
  first hour, `00:00` the last). The feed reads actual production and
  consumption for yesterday and today; planned values are not read. Its server
  sends the AJAX response with neither a length nor chunking and ends the body
  only by closing the connection, so the seeder sends `Connection: close` to
  that host.
- **MEPSO** (`www.mepso.com.mk`) links a daily metered report per day from its
  home page, about three days late. A link under the report folder that does
  not follow the report name fails the run. The seeder reads the newest PDF and
  publishes each source's daily total, the energy delivered to directly
  connected consumers and distribution systems, and the signed net
  cross-border flow (inflow less outflow, so positive is a net import). The
  gross inflow and outflow include transit, so they are not published as
  imports and exports. Each row's total must equal its 24 hourly figures, and
  delivered energy must equal generation plus net inflow less losses, plus
  energy taken from distribution-connected plants (within 15% of delivered
  energy); otherwise the run fails. A report covering a DST change day is
  skipped for the one before it. The content budget is seven days.

EMS and MEPSO state all rights reserved and NOS BiH shows only a copyright
footer; reuse of all three was cleared by the WorldMonitor owner on 2026-11-26,
and the registry records both.

The third batch publishes retail prices rather than grid observations, so most
of its feeds carry `publishesAhead`: a monthly or weekly price is dated from its first day
and the seeder serves the previous release until that day starts locally.
ERB posts each month's build-up the evening before; URSEA announces maximum
prices two days ahead and reference prices about a week ahead; CREG keeps
every change on one page, so its future table simply waits. ERB prices are
published per cubic metre and divided by 1,000 for ZMW per litre. The NPA
ex-pump workbook keeps one sheet per publication day (hundreds of sheets), so
the seeder streams only its first sheet; its summary rows (average, minimum,
maximum across marketers) are the observations, not the per-company rows.
The portal that replaced the NPA's old site lacks the October 2026 listings.
While its newest listing is older than the saved prices, the seeder keeps the
saved rows with their own dates. Each run also reads the price floors from the
data block of the industry-data page. They are `fuel.price_floor`, never a
retail price: a floor is the least a marketer may charge and excludes marketer
and dealer margins. The site labels every floor per litre, but the NPA's signed
notices say "GHS/Lt or Kg", so LPG is published per kilogram. A floor counts as
recent for 20 days from the start of its two-week window. If the floors cannot
be read, a usable listing still publishes without them. While the listing is
older than the saved prices, unreadable floors or no window in effect fail the
run, and the saved snapshot stays. The floors set this feed's content age, so health can be OK while the retail rows are old; the
country page marks those rows on their own dates.
SONABHY's page reads its tariffs from a Strapi CMS on a third-party host; the
seeder reads the page's Nuxt state to confirm the CMS address before reading
it, and a changed address fails the run. Burkina Faso prices are set by joint
order and hold until the next one, so that feed's content budget is 400 days.
ZERA prints each price in USD and ZWG; the ZWG series carries `in ZWG` in its
area. The DOE sheet names each product's lowest, highest and common price per
city; `#N/A` common prices are omitted. ANP's station listing has no national
price, so the feed publishes the lowest and highest listed price per
municipality and overall, and Timor-Leste is not a row in the fuel-price panel.
The fuel-price panel reads QA, ZM, GH, BF, ZW, PH, CO and UY from these feeds
through `REGIONAL_FUEL_SOURCES` in `scripts/seed-fuel-prices.mjs`, with
fallback FX rates for ZMW, GHS, XOF and UYU.

Western Australia's pump prices (#10838) come from FuelWatch's "Historic Fuel
Prices" dataset, which data.wa.gov.au lists under CC BY 4.0. The dataset is one
CSV per month on FuelWatch's Azure blob store
(`historical-reports/FuelWatchRetail-MM-YYYY.csv`), rewritten each night with the
previous day's station prices. The seeder reads this month's file in Perth time
(UTC+8). It falls back to last month's file when this month's is missing (HTTP
404), empty or has no complete day yet, which happens before a new month's
first day is added. Each station appears once per product per day, in cents
per litre. The feed publishes the median across stations on the newest
complete day that is not after today in Perth, converted to AUD/l. A day is
complete when ULP and diesel each have at least 400 stations; a partly written
newest day therefore falls back to the day before. Changed columns, more than 5%
unreadable rows (a bad price or date, or a row with the wrong number of cells),
or no complete day in either file fails the run, and last-good data is kept. PULP and 98 RON are omitted when
their sample is thinner. Brand diesel, LPG and E85 are not collected. The
FuelWatch RSS feed is not used: it carries "All Rights Reserved", and no
FuelWatch page grants its reuse. FuelWatch covers Western Australia only, so the
fuel-price panel names the row "Australia (Western Australia)" and shows the ULP
and diesel medians for 5 days after their date. Credit: FuelWatch, Government of
Western Australia.

Argentina's pump prices (#11154) come from the Secretaría de Energía's
Resolution 314/2016 dataset (CC-BY-4.0): a CSV of each station's latest declared
price per product and tariff. A station keeps its row after it stops declaring,
so the file reaches back to 2017. The feed takes daytime rows, keeps each
station's newest declaration per product, and publishes the median over
stations that declared within 30 days of the newest declaration in the file.
A station whose price has held for more than 30 days drops out of that window,
so the median leans toward stations that repriced recently. In the 2024-02-06
file, about 3,490 of the 4,191 stations with a super gasoline row fell inside it. The observation date is that newest declaration's day in Argentina (UTC-3).
Fewer than 200 stations for super gasoline or grade 2 diesel, a renamed product
or tariff code, or more than 5% unreadable rows (a bad price or date, or a row
with the wrong number of cells) fails the run, and last-good data
is kept. CNG is priced per cubic metre and is not collected. The
fuel-price panel shows the super and grade 2 medians for 14 days after their
date, and only with a live ARS quote: the peso moves too fast for the static
shared fallback rate. The parser was built from the 2024-02-06 Internet
Archive capture of the same file.

The feed is parked (`parkedIssue` in `scripts/shared/regional-energy-feeds.json`):
it has no bundle section and no health entry, and the country profile does not
list it. Its host, `datos.energia.gob.ar`, has not answered from any vantage
tested on 2026-11-23, 2026-11-26 and 2026-11-27. On 2026-11-27, every
regional bundle tick logged a TCP connect timeout to port 443. Ports 80 and 443
also timed out from another Railway service and from a laptop, while
`apis.datos.gob.ar` answered at once from that same Railway service. Cloudflare
returned 522 for the Secretaría's `se.gob.ar` hosts, which means its edge
cannot reach that origin either. The national catalogue, `datos.gob.ar`, links
its download back to the same host, and no mirror was found. To re-land the feed, first get a 200 for the
CSV from the Railway region. Then restore its section in
`scripts/seed-bundle-regional-energy.mjs` and its `regionalEnergySearg` health
entries, and remove `parkedIssue`.

Taiwan's county surveys (#10113) come from the MOEA Energy Administration's
oil111 site, whose open-data declaration licenses its data for free reuse with
attribution. The seeder posts the site's own form for each survey: the weekly
county averages for 92, 95 and 98 unleaded and super diesel, and the monthly
20 kg LPG cylinder averages. Each county row splits its survey into plain,
offshore and mountain stations. The feed publishes each county's mean weighted
by surveyed stations, and the national mean weighted the same way, which equals
the fuel-price panel's Taiwan price. A county with no surveyed station for a
grade is omitted. Weekly prices are dated to the survey week's last day and LPG
to the first of its month. A changed title, week, county name or survey group,
a missing station count, a repeated county, an implausible group or mean price,
a future survey, or fewer than 15 counties fails the run.
The fuel-price panel keeps reading Taiwan's weekly national price directly.

Since 2026-10-31 MEM's pages, sitemaps and REST API answer automated clients
with a Cloudflare challenge. The seeder does not request them. It reads only the
upload files those pages link to, which MEM serves normally, and its robots file
allows the WorldMonitor User-Agent (`use=reference`). WordPress gives each
re-upload of the daily workbook within a month the next suffix
(`Precios-Promedio-Nacionales-Diarios-2026-3.xlsx`). The seeder probes this
month's and last month's upload folders with HEAD requests and reads the
highest suffix. Only a 404 counts as absent; a challenge or outage fails the run
and retains last-good data. Despite the file name, the workbook's prices are
averages monitored in Guatemala City, and the feed labels them that way. Bunker,
AvGas and Jet A-1 are published as `fuel.price`, not retail prices. The
exchange-rate column is not read. The workbook notes a temporary Q8.00/gal
diesel and Q5.00/gal gasoline support from 28 April to 5 July 2026, and a tax
exemption from 1 October 2026 (Decreto 22-2026); the prices include both.
Uploads can be about two weeks apart, so the content budget is 21 days.

EVN reports rooftop solar as both a sales estimate and
a terminal estimate; each is kept with its basis in the area. EVN usually
skips its Saturday post and publishes the Friday and Saturday bulletins
together on Sunday, so Thursday's bulletin stays newest until then and the
content budget runs to Monday 00:00 UTC (96 hours).
KOREM's peak is the portal's latest daily consumption maximum. ICCC and FCCC
state all rights reserved, and FCCC's robots file signals `use=reference`; the
registry records that text.

KOREM, COES, ICCC and FCCC publish ahead of the period they describe: day-ahead
auction results, schedules for later today and price releases dated from their
effective day. These feeds carry `publishesAhead` in the registry and publish
only periods already in effect. For ICCC and FCCC, the seeder reads the newest
release first and falls back to the previous one, at most three, while the
newest is not yet in effect. Every other feed still rejects a future period as
a parser fault. KOREM, ICCC and FCCC dates are local calendar days, so their
registry `utcOffsetMin` (UTC+5, UTC+10 and UTC+12) sets when a date starts, in
the seeder and in the profile reader. A Fiji release for 1 November is served
from 12:00Z on 31 October. COES uses absolute timestamps. Seed content age uses
the same local start and ignores items that had not started when the run began,
because health treats a future newest item as stale content. COES schedules extend to the next hour, so the feed's newest
item can stay current after executed demand stops; the per-series `stale` flag
still marks the executed series.

Each feed includes provider attribution, licence text, artifact URLs, fetch time,
source observation time and up to eight observations per metric/area series.
The API returns fetch and observation instants as Unix epoch milliseconds, or
zero when unavailable. Reporting periods retain their source calendar format.
Licences remain unconfirmed where no data licence was established. Public access
does not establish reuse rights. The registry is
`scripts/shared/regional-energy-feeds.json`.

Observations retain source dates and units. Zero is an observed value; missing
data has no observation. Eskom zero demand and entirely zero renewable rows are
placeholders; solar zeroes alongside observed generation are retained. Signed
exchange is retained without a risk label. Monthly periods use month end for
age checks; daily periods use the source calendar day. Hourly periods use UTC.

Feed status is `available`, `partial`, `stale`, `unavailable` (no seed) or `error`.
Fresh fetch time cannot make old observations current. Status uses the latest
observation in each series; individual observations also carry `stale`.
ANP weekly prices and Eskom weekly outages have 21-day content budgets. A series
budget is keyed by metric, or by metric and unit where one metric mixes
cadences: Taiwan's monthly LPG survey (`fuel.retail_price|TWD/20kg`) has 62 days
beside the weekly prices' 21. Other budgets are in the registry. Optional feed failures do not discard peer feeds or
the existing profile. Core profile-cache failures retain their existing HTTP 503.

## Collection and activation

Each `scripts/seed-regional-energy-<id>.mjs` supports `--dry-run`. This fetches and
parses public sources without loading credentials or writing Redis. Normal runs
use the standard seed envelope, content metadata, lock and last-good retention
under `energy:regional:<id>:v1`, with metadata
`seed-meta:energy:regional-<id>`. Health registers these as standalone keys.
After canonical data and freshness metadata publish, the worker sets a durable
`seed-activated:energy:regional-<id>` marker without a TTL. Before that first
publication, health treats the absent key as on-demand. After activation,
missing or stale data stays strict, even after its cache TTL expires.
The MCP headline energy tool does not yet expose the regional series; the
omission is recorded in its parity exclusions.

The `seed-bundle-regional-energy` service owns every regional writer. It runs every
fifteen minutes, and each feed keeps its own interval gate. The daily
`seed-bundle-energy-sources` service is unchanged, so a failing regional host
retries only on this service's ticks.

The bundle counts one failure per failed child, including timeouts. Retries
inside that child count once. After failures 1–3 the next tick can retry.
After failures 4–8 the bundle waits one hour, then three hours after each
later failure. A completed publication, a new build or a new source version
resets the count. A skipped tick logs `status=BACKOFF` with the count and
next eligible time. It does not update the failure record or freshness clocks.

Hourly feeds and feeds without a completed snapshot retry on every due tick.
The bundle resumes those frequent checks at least one tick before the earliest
fetch, content or series deadline. Expired data stays subject to normal health
checks. Budget pressure can still defer an eligible feed.

Every tick has a 570-second budget. Each regional child has a 120-second
lifecycle deadline, including an 80-second fetch deadline and forty-second
publish/cleanup reserve. Four timeout-plus-grace reservations and concurrent
freshness preflight total 540 seconds, so a lead group of four can run even
when all four time out. A durable leased turn rotates the lead group by four
members per completed tick, so every feed leads within `ceil(members / 4)`
completed ticks. A failed completed tick
still advances the turn. An interrupted tick keeps its turn for replay after
the fifteen-minute lease expires. Redis outages or an already-held scheduler
lease defer the tick without advancing its turn.

The service was provisioned on 2026-10-31 (Railway service
`441a7f0d-b3a7-464a-8328-9638c00c226c`, 2 vCPU and 2 GB). Health stays soft for
each feed until its first successful publication writes the activation marker.
Slow or failed sources retain last-good data.
After an authorized rollout, confirm the Railway service, schedule and image commit,
then observe two natural scheduling rotations and at least one daily run. Check logs for
`Regional-Energy-` and `regional-`, health metadata/record counts, and the profile
for each of BD, NG, ZA, AR, GE, BR, VN, KZ, PE, PG, FJ, GT, QA, ZM, GH, BF, ZW, PH, TL, CO and UY. Require source-dated values and valid
attribution; do not count a green build or a fresh fetch alone as acceptance.
Monthly feeds need a later natural publication to prove report rollover.

On repeated HTTP/parser failures or non-advancing observations, retain last-good
data, inspect the linked provider artifact, and mark the rollout unaccepted.
The deploying operator owns validation. Roll back the regional service image and schedule together if publication fails. Do not clear caches to conceal failures.

## Bangladesh certificate chains

On 2026-10-29 both Bangladesh hosts omitted an intermediate certificate. The
host-scoped undici agents add the public issuing intermediate to Node's normal
trust store. Certificate and hostname verification remain enabled. No private
key, new root CA or global TLS override is used.

The PEM files were obtained from the leaf certificates' Authority Information
Access URLs:

- `http://crt.sectigo.com/SSL2BUYEMEARSADomainValidationSecureServerCA.crt` (PGCB).
- `http://crt.sectigo.com/SectigoPublicServerAuthenticationCADVR36.crt` (Petrobangla).

Their issuer signatures were verified against Node's bundled root CAs before
use, independently of the download transport. Regression tests pin fingerprints
and verify the same signatures. If a provider changes issuer, inspect the new
chain and replace the public intermediate only after verification.
